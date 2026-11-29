import {
  findPolicyViolations,
} from "@/lib/ai/schema";
import {
  findProhibitedFinancialClaims,
  findUngroundedFundamentalClaims,
} from "@/lib/ai/fundamentals-schema";
import {
  stockResearchReportSchema,
  type ResearchEvidence,
  type ResearchOrigin,
  type StockResearchReport,
} from "./schema";

export interface ResearchReportValidationIssue {
  path: string;
  message: string;
}

export type ResearchReportValidation =
  | { valid: true; report: StockResearchReport; issues: [] }
  | { valid: false; issues: ResearchReportValidationIssue[] };

interface LocatedEvidence {
  path: string;
  evidence: ResearchEvidence;
}

function evidenceInReport(report: StockResearchReport): LocatedEvidence[] {
  const located: LocatedEvidence[] = [];
  for (const [sectionName, section] of Object.entries(report.sections)) {
    if ("facts" in section) {
      section.facts.forEach((evidence, index) => located.push({ path: `sections.${sectionName}.facts.${index}`, evidence }));
      section.interpretations.forEach((evidence, index) => located.push({ path: `sections.${sectionName}.interpretations.${index}`, evidence }));
    } else {
      section.items.forEach((item, index) => located.push({
        path: `sections.${sectionName}.items.${index}.interpretation`,
        evidence: item.interpretation,
      }));
    }
  }
  located.push({ path: "overallConclusion", evidence: report.overallConclusion });
  return located;
}

function expectedOrigin(evidence: LocatedEvidence[]): ResearchOrigin {
  const origins = new Set(
    evidence
      .filter(({ evidence: item }) => item.availability === "available")
      .map(({ evidence: item }) => item.provenance.origin),
  );
  if (origins.size === 0) return "unavailable";
  if (origins.size > 1) return "mixed";
  return origins.has("real") ? "real" : "simulated";
}

export function deriveResearchReportOrigin(report: StockResearchReport): ResearchOrigin {
  return expectedOrigin(evidenceInReport(report));
}

function aiInterpretations(report: StockResearchReport): string[] {
  return evidenceInReport(report)
    .filter(({ evidence }) => evidence.classification === "ai_interpretation" && evidence.availability === "available")
    .flatMap(({ evidence }) => typeof evidence.value === "string" ? [evidence.value] : []);
}

export function validateResearchReport(input: unknown): ResearchReportValidation {
  const parsed = stockResearchReportSchema.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join(".") || "root",
        message: issue.message,
      })),
    };
  }

  const report = parsed.data;
  const located = evidenceInReport(report);
  const issues: ResearchReportValidationIssue[] = [];
  const addIssue = (path: string, message: string) => issues.push({ path, message });
  const sourceById = new Map<string, StockResearchReport["sources"][number]>();
  const evidenceById = new Map<string, LocatedEvidence>();
  const identifiers = new Set<string>();

  for (const [index, source] of report.sources.entries()) {
    if (sourceById.has(source.id)) addIssue(`sources.${index}.id`, `Duplicate source id "${source.id}".`);
    sourceById.set(source.id, source);
  }

  for (const entry of located) {
    const { evidence, path } = entry;
    if (identifiers.has(evidence.id)) addIssue(`${path}.id`, `Duplicate evidence id "${evidence.id}".`);
    identifiers.add(evidence.id);
    evidenceById.set(evidence.id, entry);

    const sourceIds = [
      ...(evidence.provenance.sourceId ? [evidence.provenance.sourceId] : []),
      ...(evidence.provenance.relatedSourceIds ?? []),
    ];
    for (const sourceId of sourceIds) {
      const source = sourceById.get(sourceId);
      if (!source) {
        addIssue(`${path}.provenance.sourceId`, `Source "${sourceId}" is not declared in the report.`);
        continue;
      }
      if (source.origin !== evidence.provenance.origin) {
        addIssue(`${path}.provenance.origin`, "Evidence origin does not match its declared source.");
      }
    }
  }

  for (const entry of located) {
    for (const evidenceId of entry.evidence.basedOn) {
      const supporting = evidenceById.get(evidenceId);
      if (!supporting) {
        addIssue(`${entry.path}.basedOn`, `Supporting evidence "${evidenceId}" is not present in the report.`);
      } else if (supporting.evidence.availability !== "available" ||
        supporting.evidence.classification === "ai_interpretation") {
        addIssue(`${entry.path}.basedOn`, `Supporting evidence "${evidenceId}" is not an available verified fact or calculated metric.`);
      }
    }
  }

  const origin = deriveResearchReportOrigin(report);
  if (report.provenance.origin !== origin) {
    addIssue("provenance.origin", `Report origin must be "${origin}" based on its available supporting evidence.`);
  }

  if (report.dataQuality) {
    const expectedQuality = {
      staleEvidenceIds: located
        .filter(({ evidence }) => evidence.provenance.freshness.status === "stale")
        .map(({ evidence }) => evidence.id)
        .sort(),
      simulatedEvidenceIds: located
        .filter(({ evidence }) => evidence.provenance.origin === "simulated")
        .map(({ evidence }) => evidence.id)
        .sort(),
      incompleteEvidenceIds: located
        .filter(({ evidence }) => evidence.provenance.completeness?.status === "partial" ||
          evidence.provenance.completeness?.status === "empty")
        .map(({ evidence }) => evidence.id)
        .sort(),
    };
    for (const key of Object.keys(expectedQuality) as (keyof typeof expectedQuality)[]) {
      const actual = report.dataQuality[key];
      if (new Set(actual).size !== actual.length ||
        actual.slice().sort().some((id, index) => id !== expectedQuality[key][index]) ||
        actual.length !== expectedQuality[key].length) {
        addIssue(`dataQuality.${key}`, "Data-quality identifiers must exactly match the evidence provenance.");
      }
    }
    const conflictIds = new Set<string>();
    for (const [index, conflict] of report.dataQuality.conflicts.entries()) {
      if (conflictIds.has(conflict.id)) addIssue(`dataQuality.conflicts.${index}.id`, `Duplicate conflict id "${conflict.id}".`);
      conflictIds.add(conflict.id);
      if (new Set(conflict.evidenceIds).size !== conflict.evidenceIds.length) {
        addIssue(`dataQuality.conflicts.${index}.evidenceIds`, "Conflicts must reference distinct evidence.");
      }
      for (const evidenceId of conflict.evidenceIds) {
        if (evidenceById.get(evidenceId)?.evidence.availability !== "available") {
          addIssue(`dataQuality.conflicts.${index}.evidenceIds`, `Conflict evidence "${evidenceId}" must be available in the report.`);
        }
      }
    }
  }

  const interpretations = aiInterpretations(report);
  const policyViolations = findPolicyViolations(interpretations);
  const prohibitedClaims = findProhibitedFinancialClaims(interpretations);
  const ungroundedClaims = findUngroundedFundamentalClaims(interpretations);
  for (const violation of policyViolations) {
    addIssue("sections", `Unsafe AI interpretation: ${violation.reason}.`);
  }
  for (const violation of prohibitedClaims) {
    addIssue("sections", `Unsupported financial recommendation or prediction: ${violation.reason}.`);
  }
  for (const violation of ungroundedClaims) {
    addIssue("sections", `AI interpretation must not add unsupported figures or source references: ${violation.reason}.`);
  }

  return issues.length > 0
    ? { valid: false, issues }
    : { valid: true, report, issues: [] };
}
