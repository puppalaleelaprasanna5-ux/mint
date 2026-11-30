import { instrumentNewsRefreshInputSchema } from "@/lib/news/api-schema";
import { badRequest, ok, readJson, route } from "@/server/http";
import { parseNewsListQuery } from "@/server/news/request-validation";
import {
  listNewsForInstrument,
  refreshNewsForInstrument,
} from "@/server/services/news";
import { mintInstrumentIdSchema } from "@/server/services/fundamentals-analysis";

type Ctx = { params: Promise<{ id: string }> };

function parseInstrumentId(id: string): string {
  const parsed = mintInstrumentIdSchema.safeParse(id);
  if (!parsed.success) throw badRequest("A valid Mint instrument identifier is required.");
  return parsed.data;
}

/** GET /api/instruments/:id/news — retrieve validated stored news and analysis. */
export const GET = route(async (request: Request, ctx: Ctx) => {
  const { id } = await ctx.params;
  const instrumentId = parseInstrumentId(id);
  const filters = parseNewsListQuery(new URL(request.url).searchParams);
  const result = await listNewsForInstrument(instrumentId, filters);
  return ok(result, { headers: { "Cache-Control": "no-store" } });
});

/** POST /api/instruments/:id/news — fetch, match, analyze, and persist provider news. */
export const POST = route(async (request: Request, ctx: Ctx) => {
  const { id } = await ctx.params;
  const instrumentId = parseInstrumentId(id);
  const rawBody = request.body === null ? {} : await readJson(request);
  const parsedBody = instrumentNewsRefreshInputSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    throw badRequest("News refresh options are invalid.", parsedBody.error.issues);
  }
  const result = await refreshNewsForInstrument(instrumentId, parsedBody.data);
  return ok(result, { headers: { "Cache-Control": "no-store" } });
});
