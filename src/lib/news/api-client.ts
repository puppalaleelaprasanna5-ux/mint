import { z } from "zod";
import { instrumentNewsListSchema } from "./api-schema";
import type { InstrumentNewsList } from "./api-schema";
import type { RegionCode } from "@/lib/types";

const instrumentOptionSchema = z.object({
  id: z.string().min(1),
  symbol: z.string().min(1),
  name: z.string().min(1),
  type: z.literal("EQUITY"),
  market: z.object({
    code: z.string().min(1),
    region: z.enum(["IN", "US"]),
  }).passthrough(),
}).passthrough();

const instrumentOptionsResponseSchema = z.object({
  data: z.array(instrumentOptionSchema),
}).passthrough();

const providerStatusSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  regions: z.array(z.enum(["IN", "US"])),
  origin: z.enum(["real", "mock"]).nullable(),
  configured: z.boolean(),
  missingEnv: z.array(z.string()),
  notes: z.array(z.string()),
}).strict();

const refreshResponseSchema = z.object({
  provider: providerStatusSchema,
  articlesFetched: z.number().int().nonnegative(),
  relationshipsUpdated: z.number().int().nonnegative(),
  refreshedAt: z.string().datetime({ offset: true }),
  news: instrumentNewsListSchema,
}).strict();

export type NewsInstrumentOption = z.infer<typeof instrumentOptionSchema>;
export type NewsRequestFilters = {
  from?: string;
  to?: string;
  limit?: number;
  sentiment?: "positive" | "negative" | "neutral" | "mixed";
};

type Fetcher = typeof fetch;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function responseBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error("The news service returned invalid JSON.");
  }
}

function apiError(response: Response, body: unknown): Error {
  if (isRecord(body) && isRecord(body.error) && typeof body.error.message === "string") {
    return new Error(body.error.message);
  }
  if (response.status === 404) return new Error("This instrument could not be found.");
  if (response.status === 429) return new Error("The news provider rate limit has been reached. Try again later.");
  return new Error("News could not be loaded. Please try again.");
}

function dataEnvelope(body: unknown): unknown {
  return isRecord(body) ? body.data : undefined;
}

function queryString(filters: NewsRequestFilters): string {
  const params = new URLSearchParams({ limit: String(filters.limit ?? 100) });
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);
  if (filters.sentiment) params.set("sentiment", filters.sentiment);
  return params.toString();
}

export async function fetchNewsInstruments(
  region: RegionCode,
  fetcher: Fetcher = fetch,
  signal?: AbortSignal,
): Promise<NewsInstrumentOption[]> {
  let response: Response;
  try {
    response = await fetcher(`/api/instruments?region=${region}&type=EQUITY&limit=100`, {
      cache: "no-store",
      signal,
    });
  } catch {
    throw new Error("Companies could not be loaded. Check your connection and try again.");
  }
  const body = await responseBody(response);
  if (!response.ok) throw apiError(response, body);
  const parsed = instrumentOptionsResponseSchema.safeParse(body);
  if (!parsed.success) throw new Error("The instrument list did not match the expected format.");
  return parsed.data.data;
}

export async function fetchInstrumentNews(
  instrumentId: string,
  filters: NewsRequestFilters = {},
  fetcher: Fetcher = fetch,
  signal?: AbortSignal,
): Promise<InstrumentNewsList> {
  let response: Response;
  try {
    response = await fetcher(
      `/api/instruments/${encodeURIComponent(instrumentId)}/news?${queryString(filters)}`,
      { cache: "no-store", signal },
    );
  } catch {
    throw new Error("News could not be loaded. Check your connection and try again.");
  }
  const body = await responseBody(response);
  if (!response.ok) throw apiError(response, body);
  const parsed = instrumentNewsListSchema.safeParse(dataEnvelope(body));
  if (!parsed.success) throw new Error("The news response did not match the expected format.");
  if (parsed.data.instrumentId !== instrumentId) {
    throw new Error("The news response did not match the requested company.");
  }
  return parsed.data;
}

export async function refreshInstrumentNews(
  instrumentId: string,
  filters: NewsRequestFilters = {},
  fetcher: Fetcher = fetch,
  signal?: AbortSignal,
): Promise<{ news: InstrumentNewsList; articlesFetched: number; refreshedAt: string }> {
  let response: Response;
  try {
    response = await fetcher(`/api/instruments/${encodeURIComponent(instrumentId)}/news`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(filters),
      cache: "no-store",
      signal,
    });
  } catch {
    throw new Error("News refresh failed. Check your connection and try again.");
  }
  const body = await responseBody(response);
  if (!response.ok) throw apiError(response, body);
  const parsed = refreshResponseSchema.safeParse(dataEnvelope(body));
  if (!parsed.success) throw new Error("The news refresh response did not match the expected format.");
  if (parsed.data.news.instrumentId !== instrumentId) {
    throw new Error("The news refresh response did not match the requested company.");
  }
  return {
    news: parsed.data.news,
    articlesFetched: parsed.data.articlesFetched,
    refreshedAt: parsed.data.refreshedAt,
  };
}
