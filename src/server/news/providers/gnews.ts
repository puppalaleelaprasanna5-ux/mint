import "server-only";
import { z } from "zod";
import {
  newsArticleListSchema,
  newsSearchRequestSchema,
  type NewsArticle,
  type NewsSearchRequest,
} from "@/lib/news/schema";
import type { RegionCode } from "@/lib/types";
import {
  NewsProviderError,
  validateNewsProviderArticles,
  type NewsProvider,
  type NewsProviderStatus,
} from "../provider";

export const GNEWS_PROVIDER_ID = "gnews";
export const GNEWS_FREE_DAILY_REQUEST_LIMIT = 100;
export const GNEWS_FREE_ARTICLE_LIMIT = 10;
export const GNEWS_FREE_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
export const GNEWS_FREE_DELAY_MS = 12 * 60 * 60 * 1000;

const GNEWS_SEARCH_URL = "https://gnews.io/api/v4/search";
const DEFAULT_TIMEOUT_MS = 10_000;

export type GNewsFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface GNewsProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: GNewsFetch;
  now?: () => Date;
}

interface DailyRequestUsage {
  utcDate: string;
  count: number;
}

let dailyRequestUsage: DailyRequestUsage = { utcDate: "", count: 0 };

function reserveDailyRequest(now: Date): void {
  const utcDate = now.toISOString().slice(0, 10);
  if (dailyRequestUsage.utcDate !== utcDate) {
    dailyRequestUsage = { utcDate, count: 0 };
  }
  if (dailyRequestUsage.count >= GNEWS_FREE_DAILY_REQUEST_LIMIT) {
    throw new NewsProviderError(
      GNEWS_PROVIDER_ID,
      "RATE_LIMITED",
      "GNews free-tier daily request limit reached in this server process; try again after 00:00 UTC.",
    );
  }
  dailyRequestUsage.count++;
}

function queryFor(request: NewsSearchRequest): string {
  const groups = request.instruments.map((instrument) => {
    const terms = [instrument.companyName, instrument.symbol]
      .filter((term): term is string => Boolean(term))
      .map((term) => term.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const uniqueTerms = [...new Set(terms)];
    return uniqueTerms.length > 1
      ? `(${uniqueTerms.map((term) => `"${term}"`).join(" OR ")})`
      : `"${uniqueTerms[0]}"`;
  });
  return groups.join(" OR ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(
  value: unknown,
  field: string,
  providerId: string,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new NewsProviderError(providerId, "INVALID_RESPONSE", `GNews returned invalid ${field} metadata.`);
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function optionalTimestamp(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const parsed = z.string().datetime({ offset: true }).safeParse(value);
  if (!parsed.success) {
    throw new NewsProviderError(GNEWS_PROVIDER_ID, "INVALID_RESPONSE", "GNews returned an invalid publication timestamp.");
  }
  return new Date(parsed.data).toISOString();
}

function parseArticles(
  body: unknown,
  request: NewsSearchRequest,
  retrievedAt: string,
): NewsArticle[] {
  if (!isRecord(body) || !Array.isArray(body.articles)) {
    throw new NewsProviderError(GNEWS_PROVIDER_ID, "INVALID_RESPONSE", "GNews returned an unexpected response shape.");
  }

  const articles: unknown[] = body.articles.slice(0, Math.min(request.limit, GNEWS_FREE_ARTICLE_LIMIT));
  return articles.map((item) => {
    if (!isRecord(item) || typeof item.title !== "string" || !item.title.trim() ||
      typeof item.url !== "string" || !item.url.trim() ||
      !isRecord(item.source) || typeof item.source.name !== "string" || !item.source.name.trim()) {
      throw new NewsProviderError(
        GNEWS_PROVIDER_ID,
        "INVALID_RESPONSE",
        "GNews returned an article without a title, original URL, or publisher.",
      );
    }

    const description = optionalString(item.description, "description", GNEWS_PROVIDER_ID);
    const sourceUrl = optionalString(item.source.url, "publisher URL", GNEWS_PROVIDER_ID);
    const language = optionalString(item.language, "language", GNEWS_PROVIDER_ID);

    return {
      title: item.title,
      summary: description ? description.slice(0, 500) : null,
      publisher: { name: item.source.name, url: sourceUrl },
      originalUrl: item.url,
      author: null,
      publishedAt: optionalTimestamp(item.publishedAt),
      updatedAt: null,
      matchStatus: "search-matched" as const,
      relatedInstruments: request.instruments,
      regions: request.regions,
      language,
      provenance: {
        providerId: GNEWS_PROVIDER_ID,
        origin: "real" as const,
        retrievedAt,
      },
    };
  });
}

function isQuotaMessage(text: string): boolean {
  return /\b(quota|daily limit|requests per day|rate limit|limit reached|exceeded)\b|maximum.{0,30}requests|requests.{0,30}(?:limit|maximum)/i.test(text);
}

export class GNewsProvider implements NewsProvider {
  readonly id = GNEWS_PROVIDER_ID;
  readonly name = "GNews";
  readonly regions: readonly RegionCode[] = ["IN", "US"];
  readonly origin = "real" as const;

  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: GNewsFetch;
  private readonly now: () => Date;

  constructor(config: GNewsProviderConfig = {}) {
    this.apiKey = config.apiKey?.trim() || undefined;
    this.baseUrl = (config.baseUrl ?? GNEWS_SEARCH_URL).replace(/\/$/, "");
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init));
    this.now = config.now ?? (() => new Date());
  }

  status(): NewsProviderStatus {
    return {
      id: this.id,
      name: this.name,
      regions: [...this.regions],
      origin: this.origin,
      configured: Boolean(this.apiKey),
      missingEnv: this.apiKey ? [] : ["GNEWS_API_KEY"],
      notes: [
        "Searches company names and ticker symbols; results are search-matched, not verified company matches.",
        "GNews Free is for personal and other non-commercial use; commercial use requires a paid plan.",
        "Free-tier safeguards: at most 100 requests per UTC day per server process, 10 articles per request, a 12-hour delay, and a 30-day lookback.",
        "GNews country filtering is not used because it identifies publisher location, not the listed company market.",
        "Only the provider description and article metadata are retained; article content is ignored.",
      ],
    };
  }

  supports(request: NewsSearchRequest): boolean {
    const parsed = newsSearchRequestSchema.safeParse(request);
    if (!parsed.success || parsed.data.regions.length !== 1 || parsed.data.instruments.length === 0) return false;
    if (!parsed.data.regions.every((region) => this.regions.includes(region))) return false;
    if (!parsed.data.instruments.every((instrument) => instrument.region === parsed.data.regions[0])) return false;
    const query = queryFor(parsed.data);
    return query.length > 0 && query.length <= 200;
  }

  async fetchArticles(
    input: NewsSearchRequest,
    options: { signal: AbortSignal },
  ): Promise<NewsArticle[]> {
    const parsedRequest = newsSearchRequestSchema.safeParse(input);
    if (!parsedRequest.success) {
      throw new NewsProviderError(this.id, "INVALID_REQUEST", "The GNews search request is invalid.");
    }
    const request = parsedRequest.data;
    if (!this.supports(request)) {
      throw new NewsProviderError(
        this.id,
        "INVALID_REQUEST",
        "GNews needs instruments from exactly one supported region and a search query of at most 200 characters.",
      );
    }
    if (!this.apiKey) {
      throw new NewsProviderError(this.id, "NOT_CONFIGURED", "GNEWS_API_KEY is not set.");
    }
    if (options.signal.aborted) {
      throw new NewsProviderError(this.id, "ABORTED", "News request was cancelled.");
    }

    const now = this.now();
    const nowMs = now.getTime();
    if (!Number.isFinite(nowMs)) {
      throw new NewsProviderError(this.id, "INVALID_REQUEST", "The GNews request clock is invalid.");
    }

    const oldestAvailable = nowMs - GNEWS_FREE_LOOKBACK_MS;
    const latestAvailable = nowMs - GNEWS_FREE_DELAY_MS;
    const requestedAfter = request.publishedAfter ? Date.parse(request.publishedAfter) : oldestAvailable;
    const requestedBefore = request.publishedBefore ? Date.parse(request.publishedBefore) : latestAvailable;

    if (requestedAfter < oldestAvailable) {
      throw new NewsProviderError(
        this.id,
        "INVALID_REQUEST",
        "The GNews free tier only supports the last 30 days; narrow the requested publication range.",
      );
    }
    if (requestedBefore < oldestAvailable || requestedAfter > latestAvailable) return [];

    const toMs = Math.min(requestedBefore, latestAvailable);
    if (requestedAfter > toMs) return [];

    reserveDailyRequest(now);

    const params = new URLSearchParams({
      q: queryFor(request),
      from: new Date(requestedAfter).toISOString(),
      to: new Date(toMs).toISOString(),
      max: String(Math.min(request.limit, GNEWS_FREE_ARTICLE_LIMIT)),
      sortby: "relevance",
      in: "title,description",
      truncate: "content",
      apikey: this.apiKey,
    });
    const url = `${this.baseUrl}?${params.toString()}`;
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const abortFromCaller = () => controller.abort();
    options.signal.addEventListener("abort", abortFromCaller, { once: true });

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
          cache: "no-store",
        });
      } catch (error) {
        if (options.signal.aborted) {
          throw new NewsProviderError(this.id, "ABORTED", "News request was cancelled.");
        }
        if (timedOut || (error instanceof Error && error.name === "TimeoutError")) {
          throw new NewsProviderError(this.id, "TIMEOUT", "GNews request timed out.");
        }
        if (error instanceof Error && error.name === "AbortError") {
          throw new NewsProviderError(this.id, "ABORTED", "News request was cancelled.");
        }
        throw new NewsProviderError(this.id, "NETWORK", "Network error contacting GNews.");
      }

      let text: string;
      try {
        text = await response.text();
      } catch {
        if (options.signal.aborted) {
          throw new NewsProviderError(this.id, "ABORTED", "News request was cancelled.");
        }
        if (timedOut) {
          throw new NewsProviderError(this.id, "TIMEOUT", "GNews request timed out.");
        }
        throw new NewsProviderError(this.id, "NETWORK", "Could not read the GNews response.");
      }

      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }

      if (!response.ok) {
        const safeBodyText = typeof body === "string" ? body : JSON.stringify(body ?? "");
        if (response.status === 401) {
          throw new NewsProviderError(this.id, "UNAUTHORIZED", "GNews rejected the API key; check GNEWS_API_KEY.");
        }
        if (response.status === 429 || (response.status === 403 && isQuotaMessage(safeBodyText))) {
          throw new NewsProviderError(this.id, "RATE_LIMITED", "GNews request quota or rate limit reached; try again later.");
        }
        if (response.status === 400) {
          throw new NewsProviderError(this.id, "INVALID_REQUEST", "GNews rejected the search parameters.");
        }
        throw new NewsProviderError(this.id, "PROVIDER_ERROR", `GNews request failed (HTTP ${response.status}).`);
      }
      if (body === null) {
        throw new NewsProviderError(this.id, "INVALID_RESPONSE", "GNews returned a non-JSON response.");
      }
      if (options.signal.aborted) {
        throw new NewsProviderError(this.id, "ABORTED", "News request was cancelled.");
      }

      const retrievedAt = this.now().toISOString();
      const normalized = parseArticles(body, request, retrievedAt);
      const validated = newsArticleListSchema.safeParse(normalized);
      if (!validated.success) {
        throw new NewsProviderError(this.id, "INVALID_RESPONSE", "GNews returned invalid article metadata.");
      }
      return validateNewsProviderArticles(this, validated.data);
    } finally {
      clearTimeout(timeout);
      options.signal.removeEventListener("abort", abortFromCaller);
    }
  }
}
