import type { NewsArticle, NewsSearchRequest } from "@/lib/news/schema";
import type { NewsProvider, NewsProviderStatus } from "../provider";
import { NewsProviderError } from "../provider";

export const MOCK_NEWS_PROVIDER_ID = "mint-mock-news";
const MOCK_RETRIEVED_AT = "2026-01-15T12:00:00.000Z";

const ARTICLES: NewsArticle[] = [
  {
    title: "Simulated market bulletin for RELIANCE",
    summary: "Mock-only sample data; this does not represent a real news article.",
    publisher: { name: "Mint Simulated News Desk", url: "https://mint.example.invalid/" },
    originalUrl: "https://mint.example.invalid/news/reliance-demo-001",
    author: null,
    publishedAt: "2026-01-15T09:30:00.000Z",
    updatedAt: null,
    relatedInstruments: [{ instrumentId: null, symbol: "RELIANCE", market: "NSE", region: "IN" }],
    regions: ["IN"],
    language: "en-IN",
    provenance: { providerId: MOCK_NEWS_PROVIDER_ID, origin: "mock", retrievedAt: MOCK_RETRIEVED_AT },
  },
  {
    title: "Simulated market bulletin for AAPL",
    summary: null,
    publisher: { name: "Mint Simulated News Desk", url: null },
    originalUrl: "https://mint.example.invalid/news/aapl-demo-001",
    author: null,
    publishedAt: null,
    updatedAt: null,
    relatedInstruments: [{ instrumentId: null, symbol: "AAPL", market: "NASDAQ", region: "US" }],
    regions: ["US"],
    language: null,
    provenance: { providerId: MOCK_NEWS_PROVIDER_ID, origin: "mock", retrievedAt: MOCK_RETRIEVED_AT },
  },
];

export class MockNewsProvider implements NewsProvider {
  readonly id = MOCK_NEWS_PROVIDER_ID;
  readonly name = "Mint simulated news";
  readonly regions = ["IN", "US"] as const;
  readonly origin = "mock" as const;

  status(): NewsProviderStatus {
    return {
      id: this.id,
      name: this.name,
      regions: [...this.regions],
      origin: this.origin,
      configured: true,
      missingEnv: [],
      notes: ["Deterministic placeholder articles only. These are not real news or publisher reporting."],
    };
  }

  supports(request: NewsSearchRequest): boolean {
    return request.regions.every((region) => this.regions.includes(region));
  }

  async fetchArticles(
    request: NewsSearchRequest,
    options: { signal: AbortSignal },
  ): Promise<NewsArticle[]> {
    if (options.signal.aborted) {
      throw new NewsProviderError(this.id, "ABORTED", "News request was cancelled.");
    }
    if (!this.supports(request)) {
      throw new NewsProviderError(this.id, "INVALID_REQUEST", "The mock news provider does not support a requested market.");
    }

    const requestedRegions = new Set(request.regions);
    const requestedInstruments = new Set(
      request.instruments.map((instrument) =>
        `${instrument.region}|${instrument.market}|${instrument.symbol.toUpperCase()}`,
      ),
    );
    const publishedAfter = request.publishedAfter ? Date.parse(request.publishedAfter) : null;
    const publishedBefore = request.publishedBefore ? Date.parse(request.publishedBefore) : null;

    return ARTICLES
      .filter((article) =>
        article.regions.some((region) => requestedRegions.has(region)) &&
        (requestedInstruments.size === 0 || article.relatedInstruments.some((instrument) =>
          requestedInstruments.has(`${instrument.region}|${instrument.market}|${instrument.symbol}`),
        )) &&
        (article.publishedAt === null ||
          ((publishedAfter === null || Date.parse(article.publishedAt) >= publishedAfter) &&
            (publishedBefore === null || Date.parse(article.publishedAt) <= publishedBefore))),
      )
      .slice(0, request.limit)
      .map((article) => structuredClone(article));
  }
}
