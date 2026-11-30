import { z } from "zod";

const isCalendarDate = (value: string): boolean => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const dateSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD")
  .refine(isCalendarDate, "Expected a valid calendar date");

const idSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/, "Expected a stable identifier");

export const researchReportingPeriodSchema = z.object({
  type: z.enum(["annual", "quarterly"]),
  fiscalYear: z.number().int().min(1900).max(2100),
  fiscalQuarter: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).nullable(),
  periodStart: dateSchema,
  periodEnd: dateSchema,
  filedAt: dateSchema.nullable(),
}).strict().superRefine((period, context) => {
  if (period.periodStart > period.periodEnd) {
    context.addIssue({ code: "custom", path: ["periodStart"], message: "Reporting period must start on or before it ends." });
  }
  if (period.filedAt && period.filedAt < period.periodEnd) {
    context.addIssue({ code: "custom", path: ["filedAt"], message: "Filing date cannot be before period end." });
  }
  if (period.type === "annual" && period.fiscalQuarter !== null) {
    context.addIssue({ code: "custom", path: ["fiscalQuarter"], message: "Annual periods must not have a quarter." });
  }
  if (period.type === "quarterly" && period.fiscalQuarter === null) {
    context.addIssue({ code: "custom", path: ["fiscalQuarter"], message: "Quarterly periods require a fiscal quarter." });
  }
});

export const researchSourceSchema = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(160),
  url: z.string().url().refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  }, "Source URL must use HTTP or HTTPS").nullable(),
  origin: z.enum(["real", "simulated"]),
  reference: z.string().trim().min(1).max(200).nullable().optional(),
  publishedAt: dateSchema.nullable().optional(),
}).strict();

export const researchCompletenessSchema = z.object({
  status: z.enum(["complete", "partial", "empty", "unknown"]),
  ratio: z.number().finite().min(0).max(1).nullable(),
  present: z.number().int().nonnegative().nullable(),
  expected: z.number().int().nonnegative().nullable(),
}).strict().superRefine((completeness, context) => {
  const { status, ratio, present, expected } = completeness;
  if (status === "unknown") {
    if (ratio !== null || present !== null || expected !== null) {
      context.addIssue({ code: "custom", path: [], message: "Unknown completeness must not claim counts or a ratio." });
    }
    return;
  }
  if (ratio === null || present === null || expected === null) {
    context.addIssue({ code: "custom", path: [], message: "Known completeness requires a ratio and counts." });
    return;
  }
  if (expected > 0 && Math.abs(ratio - present / expected) > 0.0011) {
    context.addIssue({ code: "custom", path: ["ratio"], message: "Completeness ratio does not match its counts." });
  }
  if (status === "complete" && (expected === 0 || present !== expected || ratio !== 1)) {
    context.addIssue({ code: "custom", path: ["status"], message: "Complete data must have all expected values." });
  }
  if (status === "partial" && (expected === 0 || present === 0 || present >= expected)) {
    context.addIssue({ code: "custom", path: ["status"], message: "Partial data must contain some, but not all, expected values." });
  }
  if (status === "empty" && (present !== 0 || ratio !== 0)) {
    context.addIssue({ code: "custom", path: ["status"], message: "Empty data must have no present values." });
  }
});

export const researchEvidenceProvenanceSchema = z.object({
  sourceId: idSchema.nullable(),
  relatedSourceIds: z.array(idSchema).max(25).optional(),
  timestamp: z.string().datetime(),
  reportingPeriod: researchReportingPeriodSchema.nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  freshness: z.object({
    status: z.enum(["current", "stale", "unknown"]),
    asOfDate: dateSchema.nullable(),
    ageDays: z.number().int().nonnegative().nullable(),
  }).strict(),
  completeness: researchCompletenessSchema.optional(),
  origin: z.enum(["real", "simulated", "unavailable"]),
}).strict().superRefine((provenance, context) => {
  const freshness = provenance.freshness;
  if (freshness.status === "unknown" && (freshness.asOfDate !== null || freshness.ageDays !== null)) {
    context.addIssue({ code: "custom", path: ["freshness"], message: "Unknown freshness must not claim an as-of date or age." });
  }
  if (freshness.status !== "unknown" && (freshness.asOfDate === null || freshness.ageDays === null)) {
    context.addIssue({ code: "custom", path: ["freshness"], message: "Current or stale freshness requires an as-of date and age." });
  }
  if ((provenance.origin === "unavailable" && (provenance.sourceId !== null || (provenance.relatedSourceIds?.length ?? 0) > 0)) ||
    (provenance.origin !== "unavailable" && provenance.sourceId === null)) {
    context.addIssue({ code: "custom", path: ["sourceId"], message: "Unavailable origin has no source; real or simulated provenance requires one." });
  }
  const relatedSourceIds = provenance.relatedSourceIds ?? [];
  if (new Set(relatedSourceIds).size !== relatedSourceIds.length ||
    (provenance.sourceId !== null && relatedSourceIds.includes(provenance.sourceId))) {
    context.addIssue({ code: "custom", path: ["relatedSourceIds"], message: "Related source identifiers must be unique and distinct from the primary source." });
  }
});

const valueSchema = z.union([
  z.string().trim().min(1).max(4000),
  z.number().finite(),
  z.boolean(),
]);

export const researchEvidenceSchema = z.object({
  id: idSchema,
  label: z.string().trim().min(1).max(160),
  classification: z.enum(["verified_fact", "calculated_metric", "ai_analysis", "ai_interpretation"]),
  availability: z.enum(["available", "unavailable"]),
  value: valueSchema.nullable(),
  unit: z.string().trim().min(1).max(40).nullable(),
  unavailableReason: z.string().trim().min(1).max(500).nullable(),
  provenance: researchEvidenceProvenanceSchema,
  basedOn: z.array(idSchema).max(100),
}).strict().superRefine((evidence, context) => {
  if (evidence.availability === "available") {
    if (evidence.value === null) {
      context.addIssue({ code: "custom", path: ["value"], message: "Available evidence requires a value." });
    }
    if (evidence.unavailableReason !== null) {
      context.addIssue({ code: "custom", path: ["unavailableReason"], message: "Available evidence must not have an unavailable reason." });
    }
    if (evidence.provenance.origin === "unavailable") {
      context.addIssue({ code: "custom", path: ["provenance", "origin"], message: "Available evidence requires real or simulated provenance." });
    }
  } else {
    if (evidence.value !== null) {
      context.addIssue({ code: "custom", path: ["value"], message: "Unavailable evidence must not contain a value." });
    }
    if (evidence.unavailableReason === null) {
      context.addIssue({ code: "custom", path: ["unavailableReason"], message: "Unavailable evidence requires an explicit reason." });
    }
    if (evidence.basedOn.length > 0) {
      context.addIssue({ code: "custom", path: ["basedOn"], message: "Unavailable evidence cannot cite supporting evidence." });
    }
  }

  if (evidence.classification === "ai_interpretation" || evidence.classification === "ai_analysis") {
    if (typeof evidence.value !== "string" && evidence.availability === "available") {
      context.addIssue({ code: "custom", path: ["value"], message: "AI interpretations must be text." });
    }
    if (evidence.availability === "available" && evidence.basedOn.length === 0) {
      context.addIssue({ code: "custom", path: ["basedOn"], message: "AI interpretations must cite supporting evidence." });
    }
  } else if (evidence.classification === "verified_fact" && evidence.basedOn.length > 0) {
    context.addIssue({ code: "custom", path: ["basedOn"], message: "Verified facts are source evidence and cannot depend on report claims." });
  } else if (evidence.classification === "calculated_metric" && evidence.availability === "available" && evidence.basedOn.length === 0) {
    context.addIssue({ code: "custom", path: ["basedOn"], message: "Calculated metrics must cite their source evidence." });
  }
});

export const researchSectionSchema = z.object({
  status: z.enum(["available", "partial", "unavailable"]),
  facts: z.array(researchEvidenceSchema).max(10_000),
  interpretations: z.array(researchEvidenceSchema).max(100),
  unavailableReason: z.string().trim().min(1).max(500).nullable(),
}).strict().superRefine((section, context) => {
  section.facts.forEach((fact, index) => {
    if (fact.classification === "ai_interpretation") {
      context.addIssue({ code: "custom", path: ["facts", index, "classification"], message: "AI interpretations belong in the interpretations list." });
    }
  });
  section.interpretations.forEach((interpretation, index) => {
    if (interpretation.classification !== "ai_interpretation") {
      context.addIssue({ code: "custom", path: ["interpretations", index, "classification"], message: "Interpretations must be explicitly classified as AI interpretations." });
    }
  });

  const evidence = [...section.facts, ...section.interpretations];
  const hasAvailable = evidence.some((item) => item.availability === "available");
  const hasUnavailable = evidence.some((item) => item.availability === "unavailable");
  if (section.status === "available" && (!hasAvailable || section.unavailableReason !== null)) {
    context.addIssue({ code: "custom", path: ["status"], message: "Available sections require evidence and must not have an unavailable reason." });
  }
  if (section.status === "partial" && (!hasAvailable || !hasUnavailable || section.unavailableReason === null)) {
    context.addIssue({ code: "custom", path: ["status"], message: "Partial sections require available and unavailable evidence plus a reason." });
  }
  if (section.status === "unavailable" && (hasAvailable || section.unavailableReason === null)) {
    context.addIssue({ code: "custom", path: ["status"], message: "Unavailable sections require a reason and cannot claim available evidence." });
  }
});

export const riskOpportunitySchema = z.object({
  id: idSchema,
  kind: z.enum(["risk", "opportunity"]),
  interpretation: researchEvidenceSchema,
}).strict().superRefine((insight, context) => {
  if (insight.interpretation.classification !== "ai_interpretation") {
    context.addIssue({ code: "custom", path: ["interpretation", "classification"], message: "Risks and opportunities must be marked as AI interpretations." });
  }
  if (insight.interpretation.availability !== "available") {
    context.addIssue({ code: "custom", path: ["interpretation", "availability"], message: "Unavailable insights should be omitted, not represented as claims." });
  }
});

export const researchInsightsSchema = z.object({
  status: z.enum(["available", "partial", "unavailable"]),
  items: z.array(riskOpportunitySchema).max(50),
  unavailableReason: z.string().trim().min(1).max(500).nullable(),
}).strict().superRefine((section, context) => {
  if (section.status === "available" && (section.items.length === 0 || section.unavailableReason !== null)) {
    context.addIssue({ code: "custom", path: ["status"], message: "Available insights require items and must not have an unavailable reason." });
  }
  if (section.status === "partial" && (section.items.length === 0 || section.unavailableReason === null)) {
    context.addIssue({ code: "custom", path: ["status"], message: "Partial insights require items and a reason." });
  }
  if (section.status === "unavailable" && (section.items.length > 0 || section.unavailableReason === null)) {
    context.addIssue({ code: "custom", path: ["status"], message: "Unavailable insights require a reason and cannot contain claims." });
  }
});

export const researchDataQualitySchema = z.object({
  staleEvidenceIds: z.array(idSchema).max(10_000),
  simulatedEvidenceIds: z.array(idSchema).max(10_000),
  incompleteEvidenceIds: z.array(idSchema).max(10_000),
  conflicts: z.array(z.object({
    id: idSchema,
    kind: z.enum(["source_disagreement", "analysis_disagreement", "context_mismatch"]),
    evidenceIds: z.array(idSchema).min(2).max(100),
    description: z.string().trim().min(1).max(500),
  }).strict()).max(500),
}).strict();

export const stockResearchReportSchema = z.object({
  schemaVersion: z.literal(1),
  reportId: idSchema,
  generatedAt: z.string().datetime(),
  instrument: z.object({
    id: z.string().trim().min(1).max(64),
    symbol: z.string().trim().min(1).max(20),
    name: z.string().trim().min(1).max(160),
    type: z.enum(["EQUITY", "INDEX", "ETF"]),
    market: z.string().trim().min(1).max(10),
    currency: z.string().regex(/^[A-Z]{3}$/),
  }).strict(),
  provenance: z.object({
    origin: z.enum(["real", "simulated", "mixed", "unavailable"]),
  }).strict(),
  sources: z.array(researchSourceSchema).max(10_000),
  sections: z.object({
    companyOverview: researchSectionSchema,
    technicalAnalysis: researchSectionSchema,
    fundamentalAnalysis: researchSectionSchema,
    financialHealth: researchSectionSchema,
    newsAndSentiment: researchSectionSchema,
    risksAndOpportunities: researchInsightsSchema,
  }).strict(),
  overallConclusion: researchEvidenceSchema,
  dataQuality: researchDataQualitySchema.optional(),
}).strict();

export type ResearchOrigin = z.infer<typeof stockResearchReportSchema>["provenance"]["origin"];
export type ResearchSource = z.infer<typeof researchSourceSchema>;
export type ResearchEvidence = z.infer<typeof researchEvidenceSchema>;
export type ResearchCompleteness = z.infer<typeof researchCompletenessSchema>;
export type ResearchDataQuality = z.infer<typeof researchDataQualitySchema>;
export type ResearchSection = z.infer<typeof researchSectionSchema>;
export type ResearchInsight = z.infer<typeof riskOpportunitySchema>;
export type StockResearchReport = z.infer<typeof stockResearchReportSchema>;
