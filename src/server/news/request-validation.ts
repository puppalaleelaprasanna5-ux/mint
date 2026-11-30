import { instrumentNewsListQuerySchema } from "@/lib/news/api-schema";
import { badRequest } from "@/server/http";
import type { NewsListFilters } from "@/server/services/news";

const NEWS_QUERY_KEYS = new Set(["from", "to", "sentiment", "limit"]);

export function parseNewsListQuery(params: URLSearchParams): NewsListFilters {
  const raw: Record<string, unknown> = {};
  for (const key of params.keys()) {
    if (!NEWS_QUERY_KEYS.has(key) || key in raw) {
      throw badRequest("Provide only supported news query parameters once each.");
    }
    const value = params.get(key);
    if (value === null) throw badRequest("News query parameters must have values.");
    raw[key] = value;
  }
  if ("limit" in raw) raw.limit = Number(raw.limit);

  const parsed = instrumentNewsListQuerySchema.safeParse(raw);
  if (!parsed.success) throw badRequest("News query parameters are invalid.", parsed.error.issues);
  return parsed.data;
}
