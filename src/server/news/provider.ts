import type { RegionCode } from "@/lib/types";
import { newsArticleListSchema, type NewsArticle, type NewsSearchRequest } from "@/lib/news/schema";
import { deduplicateNewsArticles } from "./dedupe";

export type NewsOrigin = "real" | "mock";

export type NewsProviderErrorKind =
  | "NOT_CONFIGURED"
  | "INVALID_REQUEST"
  | "INVALID_RESPONSE"
  | "UNAUTHORIZED"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "ABORTED"
  | "NETWORK"
  | "PROVIDER_ERROR";

export class NewsProviderError extends Error {
  constructor(
    public readonly provider: string,
    public readonly kind: NewsProviderErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "NewsProviderError";
  }
}

export interface NewsProviderStatus {
  id: string;
  name: string;
  regions: RegionCode[];
  origin: NewsOrigin | null;
  configured: boolean;
  missingEnv: string[];
  notes: string[];
}

/** Provider adapters return normalized but untrusted article data; validate it before use. */
export interface NewsProvider {
  readonly id: string;
  readonly name: string;
  readonly regions: readonly RegionCode[];
  readonly origin: NewsOrigin;
  status(): NewsProviderStatus;
  supports(request: NewsSearchRequest): boolean;
  fetchArticles(request: NewsSearchRequest, options: { signal: AbortSignal }): Promise<NewsArticle[]>;
}

export function validateNewsProviderArticles(
  provider: Pick<NewsProvider, "id" | "origin" | "regions">,
  input: unknown,
): NewsArticle[] {
  const parsed = newsArticleListSchema.safeParse(input);
  if (!parsed.success) {
    throw new NewsProviderError(provider.id, "INVALID_RESPONSE", "News provider returned invalid article data.");
  }

  const supportedRegions = new Set(provider.regions);
  const hasInconsistentProvenance = parsed.data.some((article) =>
    article.provenance.providerId !== provider.id ||
    article.provenance.origin !== provider.origin ||
    article.regions.some((region) => !supportedRegions.has(region)),
  );
  if (hasInconsistentProvenance) {
    throw new NewsProviderError(
      provider.id,
      "INVALID_RESPONSE",
      "News provider article provenance or market region did not match the provider.",
    );
  }

  return deduplicateNewsArticles(parsed.data);
}
