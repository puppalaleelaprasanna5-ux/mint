import { z } from "zod";

const evidenceId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/);
const interpretation = z.object({
  text: z.string().trim().min(1).max(1000),
  evidenceIds: z.array(evidenceId).min(1).max(100),
}).strict();

export const researchReportAIResponseSchema = z.object({
  companyOverview: interpretation.nullable(),
  technicalAnalysis: interpretation.nullable(),
  fundamentalAnalysis: z.array(interpretation).max(100),
  financialHealth: z.array(interpretation).max(100),
  risksAndOpportunities: z.array(z.object({
    kind: z.enum(["risk", "opportunity"]),
    ...interpretation.shape,
  }).strict()).max(50),
  overallConclusion: interpretation.nullable(),
}).strict();

export type ResearchReportAIResponse = z.infer<typeof researchReportAIResponseSchema>;
