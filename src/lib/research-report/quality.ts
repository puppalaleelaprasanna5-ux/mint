import {
  findProhibitedFinancialClaims,
  findUngroundedFundamentalClaims,
} from "@/lib/ai/fundamentals-schema";
import { findPolicyViolations } from "@/lib/ai/schema";
import { z } from "zod";
import {
  stockResearchReportSchema,
  type ResearchCompleteness,
  type ResearchEvidence,
  type ResearchSection,
  type StockResearchReport,
} from "./schema";
import { validateResearchReport } from "./validate";

type ReportSectionName = keyof StockResearchReport["sections"];
type Severity = "info" | "warning" | "error";
type QualityConflictKind = "source_disagreement" | "analysis_disagreement" | "context_mismatch" | "contradictory_values";

export interface ResearchQualityFinding {
  code: string;
  severity: Severity;
  path: string;
  message: string;
  evidenceIds: string[];
}

export interface ResearchQualityConflict {
  id: string;
  kind: QualityConflictKind;
  evidenceIds: string[];
  description: string;
  detectedBy: "aggregation" | "verification";
}

interface LocatedEvidence {
  evidence: ResearchEvidence;
  section: ReportSectionName | "risksAndOpportunities" | "overallConclusion";
  path: string;
}

interface SectionEvidenceCoverage {
  available: number;
  expected: number;
  ratio: number | null;
}

export interface ResearchReportQualitySummary {
  reportValid: boolean;
  evidenceCoverage: {
    available: number;
    expected: number;
    ratio: number | null;
    sections: Record<ReportSectionName, SectionEvidenceCoverage>;
  };
  citationCoverage: {
    interpretations: number;
    citedInterpretations: number;
    verifiedInterpretations: number;
    uncitedInterpretations: number;
    totalCitations: number;
    validCitations: number;
    ratio: number | null;
  };
  dataFreshness: {
    current: number;
    stale: number;
    unknown: number;
    staleEvidenceIds: string[];
    unknownEvidenceIds: string[];
  };
  completeness: {
    complete: number;
    partial: number;
    empty: number;
    unknown: number;
    averageReportedRatio: number | null;
  };
  simulatedEvidenceIds: string[];
  simulatedFactEvidenceIds: string[];
  unavailableEvidenceIds: string[];
  unresolvedConflicts: ResearchQualityConflict[];
  qualityWarnings: ResearchQualityFinding[];
  factualAccuracyNote: string;
}

const countSchema = z.number().int().nonnegative();
const ratioSchema = z.number().finite().min(0).max(1).nullable();
const evidenceCoverageSchema = z.object({
  available: countSchema,
  expected: countSchema,
  ratio: ratioSchema,
}).strict();

export const researchReportQualitySummarySchema = z.object({
  reportValid: z.boolean(),
  evidenceCoverage: z.object({
    available: countSchema,
    expected: countSchema,
    ratio: ratioSchema,
    sections: z.object({
      companyOverview: evidenceCoverageSchema,
      technicalAnalysis: evidenceCoverageSchema,
      fundamentalAnalysis: evidenceCoverageSchema,
      financialHealth: evidenceCoverageSchema,
      newsAndSentiment: evidenceCoverageSchema,
      risksAndOpportunities: evidenceCoverageSchema,
    }).strict(),
  }).strict(),
  citationCoverage: z.object({
    interpretations: countSchema,
    citedInterpretations: countSchema,
    verifiedInterpretations: countSchema,
    uncitedInterpretations: countSchema,
    totalCitations: countSchema,
    validCitations: countSchema,
    ratio: ratioSchema,
  }).strict(),
  dataFreshness: z.object({
    current: countSchema,
    stale: countSchema,
    unknown: countSchema,
    staleEvidenceIds: z.array(z.string()),
    unknownEvidenceIds: z.array(z.string()),
  }).strict(),
  completeness: z.object({
    complete: countSchema,
    partial: countSchema,
    empty: countSchema,
    unknown: countSchema,
    averageReportedRatio: ratioSchema,
  }).strict(),
  simulatedEvidenceIds: z.array(z.string()),
  simulatedFactEvidenceIds: z.array(z.string()),
  unavailableEvidenceIds: z.array(z.string()),
  unresolvedConflicts: z.array(z.object({
    id: z.string(),
    kind: z.enum(["source_disagreement", "analysis_disagreement", "context_mismatch", "contradictory_values"]),
    evidenceIds: z.array(z.string()),
    description: z.string(),
    detectedBy: z.enum(["aggregation", "verification"]),
  }).strict()),
  qualityWarnings: z.array(z.object({
    code: z.string(),
    severity: z.enum(["info", "warning", "error"]),
    path: z.string(),
    message: z.string(),
    evidenceIds: z.array(z.string()),
  }).strict()),
  factualAccuracyNote: z.string(),
}).strict();

const SECTION_NAMES: ReportSectionName[] = [
  "companyOverview",
  "technicalAnalysis",
  "fundamentalAnalysis",
  "financialHealth",
  "newsAndSentiment",
  "risksAndOpportunities",
];

const FACT_SECTION_NAMES: ReportSectionName[] = [
  "companyOverview",
  "technicalAnalysis",
  "fundamentalAnalysis",
  "financialHealth",
  "newsAndSentiment",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function locatedEvidence(report: StockResearchReport): LocatedEvidence[] {
  const found: LocatedEvidence[] = [];
  for (const sectionName of FACT_SECTION_NAMES) {
    const section = report.sections[sectionName] as ResearchSection;
    section.facts.forEach((evidence, index) => found.push({
      evidence,
      section: sectionName,
      path: `sections.${sectionName}.facts.${index}`,
    }));
    section.interpretations.forEach((evidence, index) => found.push({
      evidence,
      section: sectionName,
      path: `sections.${sectionName}.interpretations.${index}`,
    }));
  }
  report.sections.risksAndOpportunities.items.forEach((item, index) => found.push({
    evidence: item.interpretation,
    section: "risksAndOpportunities",
    path: `sections.risksAndOpportunities.items.${index}.interpretation`,
  }));
  found.push({ evidence: report.overallConclusion, section: "overallConclusion", path: "overallConclusion" });
  return found;
}

function factualEvidence(report: StockResearchReport): LocatedEvidence[] {
  return locatedEvidence(report).filter(({ evidence, section }) =>
    section !== "overallConclusion" &&
    section !== "risksAndOpportunities" &&
    evidence.classification !== "ai_interpretation",
  );
}

function aiInterpretations(report: StockResearchReport): LocatedEvidence[] {
  return locatedEvidence(report).filter(({ evidence }) =>
    evidence.classification === "ai_interpretation" && evidence.availability === "available",
  );
}

function periodKey(period: ResearchEvidence["provenance"]["reportingPeriod"]): string {
  return period ? JSON.stringify(period) : "unscoped";
}

function samePeriod(
  left: ResearchEvidence["provenance"]["reportingPeriod"],
  right: ResearchEvidence["provenance"]["reportingPeriod"],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function expectedFreshness(cited: LocatedEvidence[]): ResearchEvidence["provenance"]["freshness"] | null {
  const freshness = cited.map(({ evidence }) => evidence.provenance.freshness);
  if (freshness.length === 0) return null;
  const stale = freshness
    .filter((value) => value.status === "stale")
    .sort((left, right) => (right.ageDays ?? -1) - (left.ageDays ?? -1))[0];
  if (stale) return stale;
  if (freshness.some((value) => value.status === "unknown")) {
    return { status: "unknown", asOfDate: null, ageDays: null };
  }
  return freshness.sort((left, right) => (right.ageDays ?? -1) - (left.ageDays ?? -1))[0];
}

function expectedCompleteness(cited: LocatedEvidence[]): ResearchCompleteness | null {
  const values = cited
    .map(({ evidence }) => evidence.provenance.completeness)
    .filter((value): value is ResearchCompleteness => value !== undefined);
  if (values.length === 0) return null;
  const canonical = JSON.stringify(values[0]);
  return values.every((value) => JSON.stringify(value) === canonical)
    ? values[0]
    : { status: "unknown", ratio: null, present: null, expected: null };
}

function newSummary(): ResearchReportQualitySummary {
  const sections = Object.fromEntries(SECTION_NAMES.map((section) => [section, {
    available: 0,
    expected: 0,
    ratio: null,
  }])) as Record<ReportSectionName, SectionEvidenceCoverage>;
  return {
    reportValid: false,
    evidenceCoverage: { available: 0, expected: 0, ratio: null, sections },
    citationCoverage: {
      interpretations: 0,
      citedInterpretations: 0,
      verifiedInterpretations: 0,
      uncitedInterpretations: 0,
      totalCitations: 0,
      validCitations: 0,
      ratio: null,
    },
    dataFreshness: { current: 0, stale: 0, unknown: 0, staleEvidenceIds: [], unknownEvidenceIds: [] },
    completeness: { complete: 0, partial: 0, empty: 0, unknown: 0, averageReportedRatio: null },
    simulatedEvidenceIds: [],
    simulatedFactEvidenceIds: [],
    unavailableEvidenceIds: [],
    unresolvedConflicts: [],
    qualityWarnings: [],
    factualAccuracyNote: "Citation and policy checks establish traceability, not factual accuracy or report reliability.",
  };
}

function addFinding(
  summary: ResearchReportQualitySummary,
  finding: ResearchQualityFinding,
): void {
  const key = `${finding.code}|${finding.path}|${finding.evidenceIds.join(",")}|${finding.message}`;
  if (!summary.qualityWarnings.some((existing) =>
    `${existing.code}|${existing.path}|${existing.evidenceIds.join(",")}|${existing.message}` === key,
  )) summary.qualityWarnings.push(finding);
}

function addValidationFindings(
  summary: ResearchReportQualitySummary,
  issues: Array<{ path: string; message: string }>,
): void {
  for (const issue of issues) {
    const code = /unsafe|recommendation|prediction/i.test(issue.message)
      ? "unsafe_claim"
      : /unsupported figures|source references|ungrounded/i.test(issue.message)
        ? "unsupported_claim"
        : /data-quality identifiers/i.test(issue.message)
          ? "quality_metadata_mismatch"
          : /source|supporting evidence/i.test(issue.message)
            ? "invalid_evidence_reference"
            : "invalid_report";
    addFinding(summary, {
      code,
      severity: "error",
      path: issue.path,
      message: issue.message,
      evidenceIds: [],
    });
  }
}

function missingSectionFindings(input: unknown): ResearchQualityFinding[] {
  if (!isRecord(input)) return [];
  const sections = input.sections;
  if (!isRecord(sections)) {
    return SECTION_NAMES.map((name) => ({
      code: "missing_section",
      severity: "error" as const,
      path: `sections.${name}`,
      message: `The ${name} report section is missing.`,
      evidenceIds: [],
    }));
  }
  return SECTION_NAMES
    .filter((name) => !(name in sections))
    .map((name) => ({
      code: "missing_section",
      severity: "error" as const,
      path: `sections.${name}`,
      message: `The ${name} report section is missing.`,
      evidenceIds: [],
    }));
}

function citationFindings(
  report: StockResearchReport,
  summary: ResearchReportQualitySummary,
): void {
  const facts = factualEvidence(report);
  const factById = new Map(facts.map((entry) => [entry.evidence.id, entry]));
  const sourceById = new Map(report.sources.map((source) => [source.id, source]));
  const interpretations = aiInterpretations(report);
  const coverage = summary.citationCoverage;
  coverage.interpretations = interpretations.length;
  coverage.totalCitations = interpretations.reduce((total, entry) => total + entry.evidence.basedOn.length, 0);

  for (const located of interpretations) {
    const { evidence, section, path } = located;
    let hasCitationError = false;
    if (evidence.basedOn.length > 0) coverage.citedInterpretations++;
    else {
      coverage.uncitedInterpretations++;
      hasCitationError = true;
      addFinding(summary, {
        code: "uncited_interpretation",
        severity: "error",
        path: `${path}.basedOn`,
        message: "An available factual AI interpretation has no evidence citations.",
        evidenceIds: [evidence.id],
      });
    }

    if (new Set(evidence.basedOn).size !== evidence.basedOn.length) {
      hasCitationError = true;
      addFinding(summary, {
        code: "duplicate_citation",
        severity: "error",
        path: `${path}.basedOn`,
        message: "The interpretation repeats one or more evidence citations.",
        evidenceIds: [evidence.id],
      });
    }

    const cited: LocatedEvidence[] = [];
    for (const evidenceId of evidence.basedOn) {
      const supporting = factById.get(evidenceId);
      if (!supporting || supporting.evidence.availability !== "available") {
        hasCitationError = true;
        addFinding(summary, {
          code: "invalid_citation",
          severity: "error",
          path: `${path}.basedOn`,
          message: "A citation does not resolve to available factual evidence in the report.",
          evidenceIds: [evidence.id, evidenceId],
        });
        continue;
      }
      if (section !== "risksAndOpportunities" && section !== "overallConclusion" && supporting.section !== section) {
        hasCitationError = true;
        addFinding(summary, {
          code: "wrong_section_citation",
          severity: "error",
          path: `${path}.basedOn`,
          message: `The citation belongs to ${supporting.section}, not ${section}.`,
          evidenceIds: [evidence.id, evidenceId],
        });
        continue;
      }
      const sourceIds = [
        ...(supporting.evidence.provenance.sourceId ? [supporting.evidence.provenance.sourceId] : []),
        ...(supporting.evidence.provenance.relatedSourceIds ?? []),
      ];
      const sourcesValid = sourceIds.length > 0 && sourceIds.every((sourceId) => {
        const source = sourceById.get(sourceId);
        return source !== undefined && source.origin === supporting.evidence.provenance.origin;
      });
      if (!sourcesValid) {
        hasCitationError = true;
        addFinding(summary, {
          code: "invalid_fact_source",
          severity: "error",
          path: `${path}.basedOn`,
          message: "A cited fact has missing or inconsistent source provenance.",
          evidenceIds: [evidence.id, evidenceId],
        });
        continue;
      }
      cited.push(supporting);
      coverage.validCitations++;
    }

    const periods = new Map<string, ResearchEvidence["provenance"]["reportingPeriod"]>();
    for (const supporting of cited) {
      const period = supporting.evidence.provenance.reportingPeriod;
      periods.set(periodKey(period), period);
    }
    if (periods.size === 1) {
      const expected = [...periods.values()][0];
      if (!samePeriod(evidence.provenance.reportingPeriod, expected)) {
        hasCitationError = true;
        addFinding(summary, {
          code: "reporting_period_mismatch",
          severity: "error",
          path: `${path}.provenance.reportingPeriod`,
          message: "The interpretation reporting period does not match its cited evidence.",
          evidenceIds: [evidence.id, ...cited.map((entry) => entry.evidence.id)],
        });
      }
    } else if (periods.size > 1) {
      if (section === "overallConclusion" && evidence.provenance.reportingPeriod === null) {
        addFinding(summary, {
          code: "multiple_reporting_periods",
          severity: "warning",
          path: path,
          message: "The conclusion cites multiple reporting contexts; inspect each cited fact separately.",
          evidenceIds: [evidence.id, ...cited.map((entry) => entry.evidence.id)],
        });
      } else {
        hasCitationError = true;
        addFinding(summary, {
          code: "mixed_reporting_periods",
          severity: "error",
          path: `${path}.basedOn`,
          message: "The interpretation combines distinct reporting periods.",
          evidenceIds: [evidence.id, ...cited.map((entry) => entry.evidence.id)],
        });
      }
    }

    const currencies = new Set(cited
      .map((entry) => entry.evidence.provenance.currency)
      .filter((currency): currency is string => currency !== null));
    const expectedCurrency = currencies.size === 1 ? [...currencies][0] : null;
    if (currencies.size > 1 || evidence.provenance.currency !== expectedCurrency) {
      hasCitationError = true;
      addFinding(summary, {
        code: "currency_mismatch",
        severity: "error",
        path: `${path}.provenance.currency`,
        message: "The interpretation currency does not match its cited evidence.",
        evidenceIds: [evidence.id, ...cited.map((entry) => entry.evidence.id)],
      });
    }

    const freshness = expectedFreshness(cited);
    if (freshness && JSON.stringify(evidence.provenance.freshness) !== JSON.stringify(freshness)) {
      hasCitationError = true;
      addFinding(summary, {
        code: "freshness_mismatch",
        severity: "error",
        path: `${path}.provenance.freshness`,
        message: "The interpretation freshness does not reflect its cited evidence.",
        evidenceIds: [evidence.id, ...cited.map((entry) => entry.evidence.id)],
      });
    }

    const completeness = expectedCompleteness(cited);
    if (completeness && JSON.stringify(evidence.provenance.completeness) !== JSON.stringify(completeness)) {
      hasCitationError = true;
      addFinding(summary, {
        code: "completeness_mismatch",
        severity: "error",
        path: `${path}.provenance.completeness`,
        message: "The interpretation completeness does not reflect its cited evidence.",
        evidenceIds: [evidence.id, ...cited.map((entry) => entry.evidence.id)],
      });
    }

    if (!findingsForInterpretationAreSafe(evidence)) {
      hasCitationError = true;
      addFinding(summary, {
        code: "unsafe_claim",
        severity: "error",
        path,
        message: "The interpretation contains an unsafe, unsupported, or unattributed claim.",
        evidenceIds: [evidence.id],
      });
    }

    if (!hasCitationError) coverage.verifiedInterpretations++;
  }

  coverage.ratio = coverage.interpretations === 0
    ? null
    : coverage.verifiedInterpretations / coverage.interpretations;
}

function findingsForInterpretationAreSafe(evidence: ResearchEvidence): boolean {
  if (typeof evidence.value !== "string") return false;
  const text = evidence.value;
  return findPolicyViolations(text).length === 0 &&
    findProhibitedFinancialClaims(text).length === 0 &&
    findUngroundedFundamentalClaims(text).length === 0 &&
    !/\b(?:according to|as reported by|reported by|provided by)\s+[A-Z][A-Za-z0-9&.-]+/i.test(text) &&
    !/\b(?:because|due to|caused by|resulted from|led to)\b/i.test(text);
}

function detectConflictingValues(
  facts: LocatedEvidence[],
  summary: ResearchReportQualitySummary,
): void {
  const groups = new Map<string, LocatedEvidence[]>();
  for (const entry of facts) {
    const { evidence } = entry;
    if (evidence.availability !== "available" || typeof evidence.value !== "number") continue;
    const key = [
      evidence.label.trim().toLowerCase().replace(/\s+/g, " "),
      evidence.unit ?? "no-unit",
      evidence.provenance.currency ?? "no-currency",
      periodKey(evidence.provenance.reportingPeriod),
    ].join("|");
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }

  for (const [key, group] of groups) {
    const values = new Set(group.map((entry) => entry.evidence.value));
    if (values.size < 2) continue;
    const evidenceIds = group.map((entry) => entry.evidence.id).sort();
    const conflict: ResearchQualityConflict = {
      id: `verification:contradictory:${key}`,
      kind: "contradictory_values",
      evidenceIds,
      description: `Different values are reported for the same measure, period, currency, and unit (${group.map((entry) => entry.evidence.value).join(", ")}).`,
      detectedBy: "verification",
    };
    summary.unresolvedConflicts.push(conflict);
    addFinding(summary, {
      code: "conflicting_values",
      severity: "error",
      path: "sections",
      message: conflict.description,
      evidenceIds,
    });
  }
}

function detectOpposingGrowthSignals(report: StockResearchReport, summary: ResearchReportQualitySummary): void {
  const groups = new Map<string, { positive: string[]; negative: string[] }>();
  for (const fact of report.sections.fundamentalAnalysis.facts) {
    if (fact.availability !== "available" ||
      fact.classification !== "calculated_metric" ||
      typeof fact.value !== "number" ||
      !/\bgrowth\b/i.test(fact.label) ||
      fact.provenance.reportingPeriod === null) continue;
    const key = `${periodKey(fact.provenance.reportingPeriod)}|${fact.provenance.currency ?? "no-currency"}`;
    const group = groups.get(key) ?? { positive: [], negative: [] };
    if (fact.value > 0) group.positive.push(fact.id);
    if (fact.value < 0) group.negative.push(fact.id);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.positive.length === 0 || group.negative.length === 0) continue;
    const evidenceIds = [...group.positive, ...group.negative].sort();
    addFinding(summary, {
      code: "opposing_financial_signals",
      severity: "warning",
      path: "sections.fundamentalAnalysis",
      message: "Growth metrics point in different directions for the same reporting period; this is a mixed signal, not necessarily a data error.",
      evidenceIds,
    });
  }
}

function addReportWarnings(report: StockResearchReport, summary: ResearchReportQualitySummary): void {
  const facts = factualEvidence(report);
  const allEvidence = locatedEvidence(report);
  const staleIds = facts.filter(({ evidence }) => evidence.provenance.freshness.status === "stale")
    .map(({ evidence }) => evidence.id).sort();
  const unknownFreshnessIds = facts.filter(({ evidence }) => evidence.provenance.freshness.status === "unknown")
    .map(({ evidence }) => evidence.id).sort();
  const simulatedFactIds = facts.filter(({ evidence }) => evidence.provenance.origin === "simulated")
    .map(({ evidence }) => evidence.id).sort();
  const simulatedInterpretationIds = allEvidence
    .filter(({ evidence }) => evidence.classification === "ai_interpretation" && evidence.availability === "available" &&
      evidence.provenance.origin === "simulated")
    .map(({ evidence }) => evidence.id).sort();
  const incompleteIds = facts.filter(({ evidence }) =>
    evidence.provenance.completeness?.status === "partial" || evidence.provenance.completeness?.status === "empty",
  ).map(({ evidence }) => evidence.id).sort();
  const unavailableIds = facts.filter(({ evidence }) => evidence.availability === "unavailable")
    .map(({ evidence }) => evidence.id).sort();

  summary.dataFreshness.staleEvidenceIds = staleIds;
  summary.dataFreshness.unknownEvidenceIds = unknownFreshnessIds;
  summary.dataFreshness.stale = staleIds.length;
  summary.dataFreshness.unknown = unknownFreshnessIds.length;
  summary.dataFreshness.current = facts.length - staleIds.length - unknownFreshnessIds.length;
  summary.simulatedFactEvidenceIds = simulatedFactIds;
  summary.simulatedEvidenceIds = [...new Set([...simulatedFactIds, ...simulatedInterpretationIds])].sort();
  summary.unavailableEvidenceIds = unavailableIds;

  const completenessRatios: number[] = [];
  for (const { evidence } of facts) {
    const completeness = evidence.provenance.completeness;
    if (!completeness) {
      summary.completeness.unknown++;
      continue;
    }
    summary.completeness[completeness.status]++;
    if (completeness.ratio !== null) completenessRatios.push(completeness.ratio);
  }
  summary.completeness.averageReportedRatio = completenessRatios.length
    ? completenessRatios.reduce((sum, ratio) => sum + ratio, 0) / completenessRatios.length
    : null;

  if (staleIds.length) addFinding(summary, {
    code: "stale_data",
    severity: "warning",
    path: "dataFreshness",
    message: "Some factual evidence is marked stale; review its as-of dates before relying on it.",
    evidenceIds: staleIds,
  });
  if (unknownFreshnessIds.length) addFinding(summary, {
    code: "unknown_freshness",
    severity: "warning",
    path: "dataFreshness",
    message: "Freshness could not be established for some factual evidence.",
    evidenceIds: unknownFreshnessIds,
  });
  if (simulatedFactIds.length || simulatedInterpretationIds.length) addFinding(summary, {
    code: "simulated_evidence",
    severity: "warning",
    path: "provenance",
    message: "The report contains simulated evidence or simulated AI interpretations; these are not real-provider facts.",
    evidenceIds: [...simulatedFactIds, ...simulatedInterpretationIds].sort(),
  });
  if (incompleteIds.length) addFinding(summary, {
    code: "incomplete_evidence",
    severity: "warning",
    path: "completeness",
    message: "Some factual evidence is partial or empty; unavailable fields must not be interpreted as zero.",
    evidenceIds: incompleteIds,
  });
  if (unavailableIds.length) addFinding(summary, {
    code: "unavailable_evidence",
    severity: "warning",
    path: "evidenceCoverage",
    message: "Some requested evidence is explicitly unavailable.",
    evidenceIds: unavailableIds,
  });

  for (const sectionName of FACT_SECTION_NAMES) {
    const section = report.sections[sectionName];
    if (section.status === "unavailable") addFinding(summary, {
      code: "section_unavailable",
      severity: sectionName === "newsAndSentiment" ? "info" : "warning",
      path: `sections.${sectionName}`,
      message: section.unavailableReason ?? "This report section is unavailable.",
      evidenceIds: [],
    });
  }
  if (report.sections.risksAndOpportunities.status === "unavailable") addFinding(summary, {
    code: "section_unavailable",
    severity: "warning",
    path: "sections.risksAndOpportunities",
    message: report.sections.risksAndOpportunities.unavailableReason ?? "Risk and opportunity analysis is unavailable.",
    evidenceIds: [],
  });
  if (report.overallConclusion.availability === "unavailable") addFinding(summary, {
    code: "conclusion_unavailable",
    severity: "warning",
    path: "overallConclusion",
    message: report.overallConclusion.unavailableReason ?? "The overall conclusion is unavailable.",
    evidenceIds: [],
  });
}

function newsIntelligenceFindings(report: StockResearchReport, summary: ResearchReportQualitySummary): void {
  const section = report.sections.newsAndSentiment;
  const articleFacts = section.facts.filter((fact) =>
    fact.classification === "verified_fact" &&
    fact.availability === "available" &&
    /^news:[^:]+:headline$/.test(fact.id),
  );
  if (articleFacts.length === 0) return;
  const availableArticleIds = new Set(articleFacts.map((fact) => fact.id));

  for (const fact of section.facts) {
    if (fact.classification !== "ai_analysis" || fact.availability !== "available") continue;
    const citesArticle = fact.basedOn.some((id) => availableArticleIds.has(id));
    if (!citesArticle || fact.provenance.sourceId === null) {
      addFinding(summary, {
        code: "news_analysis_unlinked",
        severity: "error",
        path: "sections.newsAndSentiment",
        message: "A stored news analysis item is missing a verified article citation or source provenance.",
        evidenceIds: [fact.id],
      });
    }
  }

  const staleArticleIds = articleFacts
    .filter((fact) => fact.provenance.freshness.status === "stale")
    .map((fact) => fact.id)
    .sort();
  const simulatedArticleIds = articleFacts
    .filter((fact) => fact.provenance.origin === "simulated")
    .map((fact) => fact.id)
    .sort();
  if (staleArticleIds.length) {
    addFinding(summary, {
      code: "stale_news",
      severity: "warning",
      path: "sections.newsAndSentiment",
      message: "Some included news articles are stale; confirm they still reflect the current situation.",
      evidenceIds: staleArticleIds,
    });
  }
  addFinding(summary, {
    code: "news_intelligence_included",
    severity: "info",
    path: "sections.newsAndSentiment",
    message: `The report includes ${articleFacts.length} verified company news article${articleFacts.length === 1 ? "" : "s"}` +
      `${simulatedArticleIds.length ? `, ${simulatedArticleIds.length} simulated` : ""}` +
      `${staleArticleIds.length ? `, ${staleArticleIds.length} stale` : ""}. News items are AI-assisted summaries of article text, not independently verified facts.`,
    evidenceIds: articleFacts.map((fact) => fact.id),
  });
}

function calculateCoverage(report: StockResearchReport, summary: ResearchReportQualitySummary): void {
  for (const sectionName of FACT_SECTION_NAMES) {
    const section = report.sections[sectionName] as ResearchSection;
    const expected = section.facts.filter((fact) => fact.classification !== "ai_interpretation").length;
    const available = section.facts.filter((fact) =>
      fact.classification !== "ai_interpretation" && fact.availability === "available",
    ).length;
    summary.evidenceCoverage.sections[sectionName] = {
      available,
      expected,
      ratio: expected === 0 ? null : available / expected,
    };
    summary.evidenceCoverage.expected += expected;
    summary.evidenceCoverage.available += available;
  }
  summary.evidenceCoverage.sections.risksAndOpportunities = {
    available: 0,
    expected: 0,
    ratio: null,
  };
  summary.evidenceCoverage.ratio = summary.evidenceCoverage.expected === 0
    ? null
    : summary.evidenceCoverage.available / summary.evidenceCoverage.expected;
}

function addExplicitConflicts(report: StockResearchReport, summary: ResearchReportQualitySummary): void {
  for (const conflict of report.dataQuality?.conflicts ?? []) {
    summary.unresolvedConflicts.push({ ...conflict, detectedBy: "aggregation" });
    addFinding(summary, {
      code: "unresolved_conflict",
      severity: "warning",
      path: "dataQuality.conflicts",
      message: conflict.description,
      evidenceIds: conflict.evidenceIds,
    });
  }
}

function rawAvailableAIInterpretations(input: unknown): Array<{
  evidence: Record<string, unknown>;
  path: string;
}> {
  if (!isRecord(input)) return [];
  const found: Array<{ evidence: Record<string, unknown>; path: string }> = [];
  const sections = isRecord(input.sections) ? input.sections : null;
  if (sections) {
    for (const sectionName of FACT_SECTION_NAMES) {
      const section = sections[sectionName];
      if (!isRecord(section) || !Array.isArray(section.interpretations)) continue;
      section.interpretations.forEach((value, index) => {
        if (isRecord(value) && value.classification === "ai_interpretation" && value.availability === "available") {
          found.push({ evidence: value, path: `sections.${sectionName}.interpretations.${index}` });
        }
      });
    }
    const insights = sections.risksAndOpportunities;
    if (isRecord(insights) && Array.isArray(insights.items)) {
      insights.items.forEach((value, index) => {
        if (!isRecord(value) || !isRecord(value.interpretation)) return;
        const evidence = value.interpretation;
        if (evidence.classification === "ai_interpretation" && evidence.availability === "available") {
          found.push({ evidence, path: `sections.risksAndOpportunities.items.${index}.interpretation` });
        }
      });
    }
  }
  if (isRecord(input.overallConclusion) &&
    input.overallConclusion.classification === "ai_interpretation" &&
    input.overallConclusion.availability === "available") {
    found.push({ evidence: input.overallConclusion, path: "overallConclusion" });
  }
  return found;
}

function inspectRawAIInterpretations(input: unknown, summary: ResearchReportQualitySummary): void {
  const raw = rawAvailableAIInterpretations(input);
  const coverage = summary.citationCoverage;
  coverage.interpretations = raw.length;
  coverage.uncitedInterpretations = 0;
  coverage.citedInterpretations = 0;
  coverage.totalCitations = 0;
  for (const { evidence, path } of raw) {
    const ids = Array.isArray(evidence.basedOn)
      ? evidence.basedOn.filter((id): id is string => typeof id === "string")
      : [];
    coverage.totalCitations += ids.length;
    if (ids.length > 0) {
      coverage.citedInterpretations++;
      addFinding(summary, {
        code: "unverified_citation",
        severity: "error",
        path: `${path}.basedOn`,
        message: "Citations cannot be verified because the report failed schema validation.",
        evidenceIds: typeof evidence.id === "string" ? [evidence.id, ...ids] : ids,
      });
    } else {
      coverage.uncitedInterpretations++;
      addFinding(summary, {
        code: "uncited_interpretation",
        severity: "error",
        path: `${path}.basedOn`,
        message: "An available factual AI interpretation has no evidence citations.",
        evidenceIds: typeof evidence.id === "string" ? [evidence.id] : [],
      });
    }
    if (typeof evidence.value === "string" &&
      (findPolicyViolations(evidence.value).length > 0 ||
        findProhibitedFinancialClaims(evidence.value).length > 0 ||
        findUngroundedFundamentalClaims(evidence.value).length > 0 ||
        /\b(?:according to|as reported by|reported by|provided by)\s+[A-Z][A-Za-z0-9&.-]+/i.test(evidence.value) ||
        /\b(?:because|due to|caused by|resulted from|led to)\b/i.test(evidence.value))) {
      addFinding(summary, {
        code: "unsafe_claim",
        severity: "error",
        path,
        message: "The interpretation contains an unsafe, unsupported, or unattributed claim.",
        evidenceIds: typeof evidence.id === "string" ? [evidence.id] : [],
      });
    }
  }
  coverage.verifiedInterpretations = 0;
  coverage.validCitations = 0;
  coverage.ratio = raw.length === 0 ? null : 0;
}

export function verifyResearchReportQuality(input: unknown): ResearchReportQualitySummary {
  const summary = newSummary();
  const parsed = stockResearchReportSchema.safeParse(input);
  if (!parsed.success) {
    for (const finding of missingSectionFindings(input)) addFinding(summary, finding);
    inspectRawAIInterpretations(input, summary);
    addFinding(summary, {
      code: "invalid_report_schema",
      severity: "error",
      path: "root",
      message: "The report does not match the research-report schema.",
      evidenceIds: [],
    });
    return summary;
  }

  const report = parsed.data;
  const validation = validateResearchReport(report);
  addValidationFindings(summary, validation.valid ? [] : validation.issues);
  calculateCoverage(report, summary);
  addReportWarnings(report, summary);
  citationFindings(report, summary);
  addExplicitConflicts(report, summary);
  detectConflictingValues(factualEvidence(report), summary);
  detectOpposingGrowthSignals(report, summary);
  newsIntelligenceFindings(report, summary);

  summary.reportValid = validation.valid &&
    !summary.qualityWarnings.some((finding) => finding.severity === "error");
  return summary;
}
