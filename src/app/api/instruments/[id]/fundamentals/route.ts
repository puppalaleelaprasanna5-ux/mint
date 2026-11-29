import { z } from "zod";
import { badRequest, ok, route } from "@/server/http";
import { fundamentalsAnalysisFor, mintInstrumentIdSchema } from "@/server/services/fundamentals-analysis";

const selectedPeriodDateSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  });

const selectedPeriodSchema = z.object({
  periodType: z.enum(["annual", "quarterly"]),
  periodEnd: selectedPeriodDateSchema,
}).strict();

/** GET /api/instruments/:id/fundamentals — validated statements, metrics, scores, and optional AI context. */
export const GET = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { id } = await ctx.params;
  const parsedId = mintInstrumentIdSchema.safeParse(id);
  if (!parsedId.success) throw badRequest("A valid Mint instrument identifier is required.");

  const searchParams = new URL(request.url).searchParams;
  const periodType = searchParams.getAll("periodType");
  const periodEnd = searchParams.getAll("periodEnd");
  if (periodType.length > 1 || periodEnd.length > 1 || periodType.length !== periodEnd.length) {
    throw badRequest("Provide one reporting period type and end date together.");
  }
  if (periodType.length === 0) return ok(await fundamentalsAnalysisFor(parsedId.data));

  const selected = selectedPeriodSchema.safeParse({ periodType: periodType[0], periodEnd: periodEnd[0] });
  if (!selected.success) throw badRequest("The requested reporting period is invalid.");
  return ok(await fundamentalsAnalysisFor(parsedId.data, {}, {
    period: { type: selected.data.periodType, periodEnd: selected.data.periodEnd },
  }));
});
