import { badRequest, ok, route } from "@/server/http";
import { parseNewsListQuery } from "@/server/news/request-validation";
import { listNewsEventsForInstrument } from "@/server/services/news";
import { mintInstrumentIdSchema } from "@/server/services/fundamentals-analysis";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/instruments/:id/news/events — retrieve validated stored financial events. */
export const GET = route(async (request: Request, ctx: Ctx) => {
  const { id } = await ctx.params;
  const parsedId = mintInstrumentIdSchema.safeParse(id);
  if (!parsedId.success) throw badRequest("A valid Mint instrument identifier is required.");
  const filters = parseNewsListQuery(new URL(request.url).searchParams);
  const result = await listNewsEventsForInstrument(parsedId.data, filters);
  return ok(result, { headers: { "Cache-Control": "no-store" } });
});
