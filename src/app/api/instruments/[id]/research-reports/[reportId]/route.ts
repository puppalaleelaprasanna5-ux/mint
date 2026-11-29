import { badRequest, ok, route } from "@/server/http";
import { getResearchReportForInstrument } from "@/server/services/research-reports";
import { mintInstrumentIdSchema } from "@/server/services/fundamentals-analysis";

type Ctx = { params: Promise<{ id: string; reportId: string }> };

/** GET /api/instruments/:id/research-reports/:reportId — retrieve a validated stored report. */
export const GET = route(async (_request: Request, ctx: Ctx) => {
  const { id, reportId } = await ctx.params;
  const parsedId = mintInstrumentIdSchema.safeParse(id);
  if (!parsedId.success) throw badRequest("A valid Mint instrument identifier is required.");

  const result = await getResearchReportForInstrument(parsedId.data, reportId);
  return ok(result, { headers: { "Cache-Control": "no-store" } });
});
