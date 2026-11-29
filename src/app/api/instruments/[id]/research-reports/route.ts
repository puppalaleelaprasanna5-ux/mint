import { z } from "zod";
import { badRequest, ok, readJson, route } from "@/server/http";
import {
  generateAndStoreResearchReport,
  listResearchReportsForInstrument,
} from "@/server/services/research-reports";
import { mintInstrumentIdSchema } from "@/server/services/fundamentals-analysis";

type Ctx = { params: Promise<{ id: string }> };
const emptyBodySchema = z.object({}).strict();

/** GET /api/instruments/:id/research-reports?limit=20 — list validated report history. */
export const GET = route(async (request: Request, ctx: Ctx) => {
  const { id } = await ctx.params;
  const parsedId = mintInstrumentIdSchema.safeParse(id);
  if (!parsedId.success) throw badRequest("A valid Mint instrument identifier is required.");

  const params = new URL(request.url).searchParams;
  const limits = params.getAll("limit");
  if (limits.length > 1 || [...params.keys()].some((key) => key !== "limit")) {
    throw badRequest("Provide only one limit query parameter.");
  }
  const limit = limits.length === 0 ? 20 : Number(limits[0]);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw badRequest("limit must be an integer from 1 to 50.");
  }

  const result = await listResearchReportsForInstrument(parsedId.data, limit);
  return ok(result, { headers: { "Cache-Control": "no-store" } });
});

/** POST /api/instruments/:id/research-reports — aggregate, generate, verify, then persist. */
export const POST = route(async (request: Request, ctx: Ctx) => {
  const { id } = await ctx.params;
  const parsedId = mintInstrumentIdSchema.safeParse(id);
  if (!parsedId.success) throw badRequest("A valid Mint instrument identifier is required.");
  if (request.body !== null) emptyBodySchema.parse(await readJson(request));

  const result = await generateAndStoreResearchReport(parsedId.data, {
    idempotencyKey: request.headers.get("Idempotency-Key") ?? undefined,
  });
  return ok(result, {
    status: result.reused ? 200 : 201,
    headers: { "Cache-Control": "no-store" },
  });
});
