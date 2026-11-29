import "server-only";
import {
  findUngroundedFundamentalClaims,
  findProhibitedFinancialClaims,
} from "@/lib/ai/fundamentals-schema";
import {
  researchReportAIResponseSchema,
  type ResearchReportAIResponse,
} from "@/lib/ai/research-report-schema";
import {
  findPolicyViolations,
} from "@/lib/ai/schema";
import {
  researchReportGenerationContextFor,
  type ResearchPeriod,
} from "@/lib/ai/research-report-context";
import {
  type ResearchCompleteness,
  type ResearchEvidence,
  type ResearchOrigin,
  type ResearchSection,
  type StockResearchReport,
} from "@/lib/research-report/schema";
import {
  deriveResearchReportOrigin,
  validateResearchReport,
} from "@/lib/research-report/validate";
import { AIError, type AIErrorKind, type AIProvider } from "./types";
import { DEFAULT_AI_TIMEOUT_MS, parseAIOutput } from "./explain";

const MAX_CONTEXT_CHARS = 250_000;

export type ResearchReportGenerationResult =
  | {
      status: "ok";
      report: StockResearchReport;
      provider: string;
      isMock: boolean;
      generatedAt: string;
      disclaimer: string;
    }
  | { status: "disabled"; reason: string }
  | { status: "error"; code: AIErrorKind; reason: string; provider: string };

export interface GenerateResearchReportOptions {
  timeoutMs?: number;
  now?: () => Date;
}

function safeReason(code: AIErrorKind): string {
  switch (code) {
    case "NOT_CONFIGURED":
      return "The configured AI provider is not available.";
    case "TIMEOUT":
      return "Research report generation timed out.";
    case "RATE_LIMITED":
      return "The AI provider is rate limited; try again later.";
    case "POLICY_VIOLATION":
      return "The generated interpretation was withheld because it did not meet Mint's content policy.";
    case "INSUFFICIENT_DATA":
      return "There is not enough validated evidence to generate a research report.";
    case "INVALID_INPUT":
      return "The aggregated research evidence is invalid or too large to process safely.";
    case "INVALID_RESPONSE":
      return "The AI response did not pass report validation.";
    case "PROVIDER_ERROR":
      return "The AI provider failed to generate a research report.";
  }
}

function aiOrigin(isMock: boolean): Exclude<ResearchOrigin, "mixed" | "unavailable"> {
  return isMock ? "simulated" : "real";
}

function safeId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._:-]/g, "-").replace(/-+/g, "-").slice(0, 60) || "unknown";
}

function periodKey(period: ResearchPeriod): string {
  return `${period.type}:${period.fiscalYear}:${period.fiscalQuarter ?? "annual"}:${period.periodStart}:${period.periodEnd}:${period.filedAt ?? "unfiled"}`;
}

function samePeriod(a: ResearchPeriod | null, b: ResearchPeriod | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function availableFacts(section: ResearchSection): ResearchEvidence[] {
  return section.facts.filter((fact) =>
    fact.availability === "available" && fact.classification !== "ai_interpretation",
  );
}

function evidenceForReport(report: StockResearchReport): Map<string, ResearchEvidence> {
  const evidence = new Map<string, ResearchEvidence>();
  for (const section of Object.values(report.sections)) {
    if ("facts" in section) {
      for (const fact of section.facts) {
        if (fact.availability === "available" && fact.classification !== "ai_interpretation") {
          evidence.set(fact.id, fact);
        }
      }
    }
  }
  return evidence;
}

function validateCitations(
  item: { text: string; evidenceIds: string[] },
  evidenceById: Map<string, ResearchEvidence>,
  requiredPeriod?: ResearchPeriod,
  allowedEvidenceIds?: Set<string>,
  allowMixedPeriods = false,
): ResearchEvidence[] {
  if (new Set(item.evidenceIds).size !== item.evidenceIds.length) {
    throw new AIError("INVALID_RESPONSE", "AI response repeated a citation.");
  }
  const cited = item.evidenceIds.map((id) => {
    const fact = evidenceById.get(id);
    if (!fact) throw new AIError("INVALID_RESPONSE", "AI response cited evidence that is missing or unavailable.");
    if (allowedEvidenceIds && !allowedEvidenceIds.has(id)) {
      throw new AIError("INVALID_RESPONSE", "AI response cited evidence outside its report section.");
    }
    return fact;
  });
  if (requiredPeriod && cited.some((fact) => !samePeriod(fact.provenance.reportingPeriod, requiredPeriod))) {
    throw new AIError("INVALID_RESPONSE", "AI response mixed reporting periods.");
  }
  if (!requiredPeriod && !allowMixedPeriods) {
    const periods = new Set(cited.map((fact) =>
      fact.provenance.reportingPeriod ? JSON.stringify(fact.provenance.reportingPeriod) : "unscoped",
    ));
    if (periods.size > 1) throw new AIError("INVALID_RESPONSE", "AI response mixed reporting periods.");
  }
  const currencies = new Set(cited.map((fact) => fact.provenance.currency).filter((value): value is string => value !== null));
  if (currencies.size > 1) throw new AIError("INVALID_RESPONSE", "AI response mixed currencies.");

  const policyViolation = findPolicyViolations(item.text)[0];
  if (policyViolation) throw new AIError("POLICY_VIOLATION", "AI response contained unsafe financial advice or predictions.");
  const prohibitedClaim = findProhibitedFinancialClaims(item.text)[0];
  if (prohibitedClaim) throw new AIError("POLICY_VIOLATION", "AI response contained an unsupported financial recommendation or prediction.");
  const unsupportedClaim = findUngroundedFundamentalClaims(item.text)[0];
  if (unsupportedClaim) throw new AIError("POLICY_VIOLATION", "AI response contained an unsupported figure or source claim.");
  if (/\b(?:according to|as reported by|reported by|provided by)\s+[A-Z][A-Za-z0-9&.-]+/i.test(item.text)) {
    throw new AIError("POLICY_VIOLATION", "AI response attributed a claim to an unsupported source.");
  }
  if (/\b(?:because|due to|caused by|resulted from|led to)\b/i.test(item.text)) {
    throw new AIError("POLICY_VIOLATION", "AI response asserted an unsupported cause.");
  }
  return cited;
}

function groupByPeriod(section: ResearchSection): Map<string, { period: ResearchPeriod; facts: ResearchEvidence[] }> {
  const groups = new Map<string, { period: ResearchPeriod; facts: ResearchEvidence[] }>();
  for (const fact of availableFacts(section)) {
    const period = fact.provenance.reportingPeriod;
    if (!period) continue;
    const key = periodKey(period);
    const group = groups.get(key);
    if (group) group.facts.push(fact);
    else groups.set(key, { period, facts: [fact] });
  }
  return groups;
}

function validateRequiredCoverage(
  response: ResearchReportAIResponse,
  report: StockResearchReport,
  evidenceById: Map<string, ResearchEvidence>,
): void {
  const sectionEvidenceIds = (section: ResearchSection) => new Set(availableFacts(section).map((fact) => fact.id));
  const companySupported = availableFacts(report.sections.companyOverview).length > 0;
  if (companySupported !== (response.companyOverview !== null)) {
    throw new AIError("INVALID_RESPONSE", "AI response omitted or invented the company overview.");
  }
  if (response.companyOverview) {
    validateCitations(response.companyOverview, evidenceById, undefined, sectionEvidenceIds(report.sections.companyOverview));
  }

  const technicalSupported = availableFacts(report.sections.technicalAnalysis).length > 0;
  if (technicalSupported !== (response.technicalAnalysis !== null)) {
    throw new AIError("INVALID_RESPONSE", "AI response omitted or invented the technical analysis.");
  }
  if (response.technicalAnalysis) {
    validateCitations(response.technicalAnalysis, evidenceById, undefined, sectionEvidenceIds(report.sections.technicalAnalysis));
  }

  for (const [sectionName, section, interpretations] of [
    ["fundamental analysis", report.sections.fundamentalAnalysis, response.fundamentalAnalysis],
    ["financial health", report.sections.financialHealth, response.financialHealth],
  ] as const) {
    const expected = groupByPeriod(section);
    const received = new Set<string>();
    for (const interpretation of interpretations) {
      const cited = validateCitations(interpretation, evidenceById, undefined, sectionEvidenceIds(section));
      const period = cited[0]?.provenance.reportingPeriod;
      if (!period || cited.some((fact) => !samePeriod(fact.provenance.reportingPeriod, period))) {
        throw new AIError("INVALID_RESPONSE", `AI response did not keep ${sectionName} within one reporting period.`);
      }
      const key = periodKey(period);
      if (!expected.has(key) || received.has(key)) {
        throw new AIError("INVALID_RESPONSE", `AI response cited an unsupported or duplicate ${sectionName} period.`);
      }
      received.add(key);
    }
    if (received.size !== expected.size || [...expected.keys()].some((key) => !received.has(key))) {
      throw new AIError("INVALID_RESPONSE", `AI response omitted a supported ${sectionName} period.`);
    }
  }

  for (const insight of response.risksAndOpportunities) validateCitations(insight, evidenceById);

  const hasAvailableEvidence = evidenceById.size > 0;
  if (hasAvailableEvidence !== (response.overallConclusion !== null)) {
    throw new AIError("INVALID_RESPONSE", "AI response omitted or invented the overall conclusion.");
  }
  if (response.overallConclusion) validateCitations(response.overallConclusion, evidenceById, undefined, undefined, true);
}

function completenessFor(cited: ResearchEvidence[]): ResearchCompleteness {
  const values = cited.map((fact) => fact.provenance.completeness).filter((value): value is ResearchCompleteness => value !== undefined);
  if (values.length === 0) return { status: "unknown", ratio: null, present: null, expected: null };
  const canonical = JSON.stringify(values[0]);
  if (values.every((value) => JSON.stringify(value) === canonical)) return structuredClone(values[0]);
  return { status: "unknown", ratio: null, present: null, expected: null };
}

function freshnessFor(cited: ResearchEvidence[]): ResearchEvidence["provenance"]["freshness"] {
  const freshness = cited.map((fact) => fact.provenance.freshness);
  const stale = freshness.filter((value) => value.status === "stale").sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1))[0];
  if (stale) return structuredClone(stale);
  if (freshness.some((value) => value.status === "unknown")) {
    return { status: "unknown", asOfDate: null, ageDays: null };
  }
  return structuredClone(freshness.sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1))[0]);
}

function interpretationEvidence(
  id: string,
  label: string,
  item: { text: string; evidenceIds: string[] },
  cited: ResearchEvidence[],
  sourceId: string,
  origin: "real" | "simulated",
  generatedAt: string,
): ResearchEvidence {
  const first = cited[0];
  const reportingPeriod = cited.every((fact) => samePeriod(fact.provenance.reportingPeriod, first.provenance.reportingPeriod))
    ? structuredClone(first.provenance.reportingPeriod)
    : null;
  const currencies = new Set(cited.map((fact) => fact.provenance.currency).filter((value): value is string => value !== null));
  return {
    id,
    label,
    classification: "ai_interpretation",
    availability: "available",
    value: item.text,
    unit: null,
    unavailableReason: null,
    provenance: {
      sourceId,
      relatedSourceIds: [],
      timestamp: generatedAt,
      reportingPeriod,
      currency: currencies.size === 1 ? [...currencies][0] : null,
      freshness: freshnessFor(cited),
      completeness: completenessFor(cited),
      origin,
    },
    basedOn: [...item.evidenceIds],
  };
}

function allReportEvidence(report: StockResearchReport): ResearchEvidence[] {
  const all: ResearchEvidence[] = [];
  for (const section of Object.values(report.sections)) {
    if ("facts" in section) all.push(...section.facts, ...section.interpretations);
    else all.push(...section.items.map((item) => item.interpretation));
  }
  all.push(report.overallConclusion);
  return all;
}

function updateDataQuality(report: StockResearchReport): void {
  const evidence = allReportEvidence(report);
  report.dataQuality = {
    staleEvidenceIds: evidence.filter((item) => item.provenance.freshness.status === "stale").map((item) => item.id).sort(),
    simulatedEvidenceIds: evidence.filter((item) => item.provenance.origin === "simulated").map((item) => item.id).sort(),
    incompleteEvidenceIds: evidence
      .filter((item) => item.provenance.completeness?.status === "partial" || item.provenance.completeness?.status === "empty")
      .map((item) => item.id)
      .sort(),
    conflicts: report.dataQuality?.conflicts ?? [],
  };
  report.provenance.origin = deriveResearchReportOrigin(report);
}

function expectedPeriodInterpretations(section: ResearchSection): number {
  return groupByPeriod(section).size;
}

function makeError(code: AIErrorKind, provider: string): ResearchReportGenerationResult {
  return { status: "error", code, reason: safeReason(code), provider };
}

export async function generateResearchReport(
  provider: AIProvider | null,
  aggregatedEvidence: unknown,
  { timeoutMs = DEFAULT_AI_TIMEOUT_MS, now = () => new Date() }: GenerateResearchReportOptions = {},
): Promise<ResearchReportGenerationResult> {
  const validatedInput = validateResearchReport(aggregatedEvidence);
  if (!validatedInput.valid) return makeError("INVALID_INPUT", provider?.id ?? "none");
  if (!provider) return { status: "disabled", reason: "AI explanations are turned off (set AI_PROVIDER to enable)." };

  const providerId = safeId(provider.id);
  const evidenceById = evidenceForReport(validatedInput.report);
  if (evidenceById.size === 0) return makeError("INSUFFICIENT_DATA", providerId);
  if (expectedPeriodInterpretations(validatedInput.report.sections.fundamentalAnalysis) > 100 ||
    expectedPeriodInterpretations(validatedInput.report.sections.financialHealth) > 100) {
    return makeError("INVALID_INPUT", providerId);
  }

  let status: ReturnType<AIProvider["status"]>;
  try {
    status = provider.status();
  } catch {
    return makeError("PROVIDER_ERROR", providerId);
  }
  if (!status.configured) return makeError("NOT_CONFIGURED", providerId);
  const generate = provider.generateResearchReport;
  if (!generate) return makeError("PROVIDER_ERROR", providerId);

  const context = researchReportGenerationContextFor(validatedInput.report);
  if (JSON.stringify(context).length > MAX_CONTEXT_CHARS) return makeError("INVALID_INPUT", providerId);

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AIError("TIMEOUT", "Research report generation timed out."));
    }, timeoutMs);
  });

  try {
    const raw = await Promise.race([
      Promise.resolve().then(() => generate.call(provider, structuredClone(context), { signal: controller.signal })),
      timeout,
    ]);
    const parsed = researchReportAIResponseSchema.safeParse(parseAIOutput(raw));
    if (!parsed.success) throw new AIError("INVALID_RESPONSE", "AI response did not match the report interpretation schema.");
    validateRequiredCoverage(parsed.data, validatedInput.report, evidenceById);

    const generatedAt = now().toISOString();
    const origin = aiOrigin(status.isMock);
    const sourceId = `ai:${providerId}:${origin}`;
    const report = structuredClone(validatedInput.report);
    const source = {
      id: sourceId,
      name: status.isMock ? "Mock AI report generator" : `${providerId} AI report generator`.slice(0, 160),
      url: null,
      origin,
      reference: "AI-generated interpretations",
      publishedAt: generatedAt.slice(0, 10),
    } as const;
    const existingSource = report.sources.find((item) => item.id === sourceId);
    if (existingSource && (existingSource.origin !== source.origin || existingSource.name !== source.name)) {
      throw new AIError("INVALID_INPUT", "AI provider source metadata conflicts with the report.");
    }
    if (!existingSource) report.sources.push(source);
    report.generatedAt = generatedAt;

    const addInterpretation = (
      id: string,
      label: string,
      item: { text: string; evidenceIds: string[] },
      period?: ResearchPeriod,
      allowMixedPeriods = false,
    ) => {
      const cited = validateCitations(item, evidenceById, period, undefined, allowMixedPeriods);
      return interpretationEvidence(id, label, item, cited, sourceId, origin, generatedAt);
    };

    report.sections.companyOverview.interpretations = parsed.data.companyOverview
      ? [addInterpretation("ai:company-overview", "AI company overview", parsed.data.companyOverview)]
      : [];
    report.sections.technicalAnalysis.interpretations = parsed.data.technicalAnalysis
      ? [addInterpretation("ai:technical-analysis", "AI technical analysis", parsed.data.technicalAnalysis)]
      : [];

    report.sections.fundamentalAnalysis.interpretations = parsed.data.fundamentalAnalysis.map((item) => {
      const cited = validateCitations(item, evidenceById);
      const period = cited[0].provenance.reportingPeriod;
      if (!period) throw new AIError("INVALID_RESPONSE", "A fundamental interpretation is missing its reporting period.");
      return addInterpretation(`ai:fundamental:${periodKey(period)}`, "AI fundamental analysis", item, period);
    });

    report.sections.financialHealth.interpretations = parsed.data.financialHealth.map((item) => {
      const cited = validateCitations(item, evidenceById);
      const period = cited[0].provenance.reportingPeriod;
      if (!period) throw new AIError("INVALID_RESPONSE", "A financial-health interpretation is missing its reporting period.");
      return addInterpretation(`ai:health:${periodKey(period)}`, "AI financial health", item, period);
    });

    const insights = parsed.data.risksAndOpportunities.map((item, index) => {
      const interpretation = addInterpretation(
        `ai:insight:${index + 1}`,
        `AI ${item.kind}`,
        item,
      );
      return { id: `insight:${index + 1}`, kind: item.kind, interpretation };
    });
    const conflictingEvidenceIds = new Set((report.dataQuality?.conflicts ?? [])
      .flatMap((conflict) => conflict.evidenceIds));
    const insightsNeedCaveat = insights.some((item) =>
      item.interpretation.provenance.origin === "simulated" ||
      item.interpretation.provenance.freshness.status === "stale" ||
      item.interpretation.provenance.completeness?.status === "partial" ||
      item.interpretation.provenance.completeness?.status === "empty" ||
      item.interpretation.basedOn.some((id) => conflictingEvidenceIds.has(id)),
    );
    report.sections.risksAndOpportunities = insights.length
      ? {
          status: insightsNeedCaveat ? "partial" : "available",
          items: insights,
          unavailableReason: insightsNeedCaveat
            ? "Interpretations rely on simulated, stale, incomplete, or conflicting evidence."
            : null,
        }
      : {
          status: "unavailable",
          items: [],
          unavailableReason: "No specific risks or opportunities are supported by the supplied evidence.",
        };

    report.overallConclusion = parsed.data.overallConclusion
      ? addInterpretation("ai:overall-conclusion", "AI overall research conclusion", parsed.data.overallConclusion, undefined, true)
      : structuredClone(validatedInput.report.overallConclusion);
    updateDataQuality(report);

    const validation = validateResearchReport(report);
    if (!validation.valid) throw new AIError("INVALID_RESPONSE", "Generated report failed final validation.");

    return {
      status: "ok",
      report: validation.report,
      provider: providerId,
      isMock: status.isMock,
      generatedAt,
      disclaimer: "AI-generated interpretations are separate from supplied facts and calculations. This is not a prediction or investment advice.",
    };
  } catch (error) {
    const code = error instanceof AIError ? error.kind : "PROVIDER_ERROR";
    return makeError(code, providerId);
  } finally {
    clearTimeout(timer);
  }
}
