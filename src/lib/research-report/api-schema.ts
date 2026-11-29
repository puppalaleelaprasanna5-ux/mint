import { z } from "zod";
import { researchReportQualitySummarySchema } from "./quality";
import { stockResearchReportSchema } from "./schema";

const originSchema = z.enum(["real", "simulated", "mixed", "unavailable"]);
const ratioSchema = z.number().finite().min(0).max(1).nullable();
const evidenceCoverageSchema = z.object({
  available: z.number().int().nonnegative(),
  expected: z.number().int().nonnegative(),
  ratio: ratioSchema,
}).strict();

const citationCoverageSchema = z.object({
  interpretations: z.number().int().nonnegative(),
  citedInterpretations: z.number().int().nonnegative(),
  verifiedInterpretations: z.number().int().nonnegative(),
  uncitedInterpretations: z.number().int().nonnegative(),
  totalCitations: z.number().int().nonnegative(),
  validCitations: z.number().int().nonnegative(),
  ratio: ratioSchema,
}).strict();

const completenessSchema = z.object({
  complete: z.number().int().nonnegative(),
  partial: z.number().int().nonnegative(),
  empty: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
  averageReportedRatio: ratioSchema,
}).strict();

export const storedResearchReportSchema = z.object({
  id: z.string().min(1),
  reportId: z.string().min(1),
  reportVersion: z.number().int().positive(),
  createdAt: z.string().datetime(),
  origin: originSchema,
  report: stockResearchReportSchema,
  quality: researchReportQualitySummarySchema,
}).strict().superRefine((stored, context) => {
  if (stored.reportId !== stored.report.reportId) {
    context.addIssue({ code: "custom", path: ["reportId"], message: "Stored report identifier does not match the report." });
  }
  if (stored.reportVersion !== stored.report.schemaVersion) {
    context.addIssue({ code: "custom", path: ["reportVersion"], message: "Stored report version does not match the report." });
  }
  if (stored.origin !== stored.report.provenance.origin) {
    context.addIssue({ code: "custom", path: ["origin"], message: "Stored report origin does not match the report." });
  }
});

export const researchReportListItemSchema = z.object({
  id: z.string().min(1),
  reportId: z.string().min(1),
  reportVersion: z.number().int().positive(),
  createdAt: z.string().datetime(),
  origin: originSchema,
  instrument: stockResearchReportSchema.shape.instrument,
  quality: z.object({
    reportValid: z.literal(true),
    evidenceCoverage: z.object({
      available: z.number().int().nonnegative(),
      expected: z.number().int().nonnegative(),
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
    citationCoverage: citationCoverageSchema,
    dataFreshness: z.object({
      current: z.number().int().nonnegative(),
      stale: z.number().int().nonnegative(),
      unknown: z.number().int().nonnegative(),
    }).strict(),
    completeness: completenessSchema,
    unresolvedConflictCount: z.number().int().nonnegative(),
    warningCount: z.number().int().nonnegative(),
  }).strict(),
}).strict();

export const researchReportHistoryResponseSchema = z.object({
  data: z.object({
    reports: z.array(researchReportListItemSchema),
    limit: z.number().int().min(1).max(50),
  }).strict(),
}).strict().superRefine((response, context) => {
  const ids = response.data.reports.map((report) => report.reportId);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: "custom", path: ["data", "reports"], message: "Report history contains duplicate identifiers." });
  }
});

export const storedResearchReportResponseSchema = z.object({
  data: storedResearchReportSchema,
}).strict();

export const generateResearchReportResponseSchema = z.object({
  data: z.object({
    report: storedResearchReportSchema,
    reused: z.boolean(),
  }).strict(),
}).strict();

export type StoredResearchReportDTO = z.infer<typeof storedResearchReportSchema>;
export type ResearchReportListItemDTO = z.infer<typeof researchReportListItemSchema>;
