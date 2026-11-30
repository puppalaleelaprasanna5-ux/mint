import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { instrumentNewsArticleSchema } from "@/lib/news/api-schema";
import { NewsArticleCard } from "./news-article-card";

function makeArticle(overrides: Record<string, unknown> = {}) {
  return instrumentNewsArticleSchema.parse({
    id: "article-1",
    title: "Example company announces results",
    summary: "A short provider-supplied description.",
    publisher: { name: "Example Publisher", url: "https://publisher.example.com" },
    originalUrl: "https://publisher.example.com/article/1",
    author: null,
    publishedAt: "2026-03-01T10:00:00.000Z",
    updatedAt: null,
    regions: ["IN"],
    language: "en",
    provenance: { providerId: "mock-news", origin: "mock", retrievedAt: "2026-03-01T11:00:00.000Z" },
    freshness: { status: "fresh", ageMs: 60_000 },
    matching: {
      classification: "exact-name",
      evidence: [{ type: "exact-name", term: "Example Company" }],
    },
    relatedInstruments: [{
      id: "instrument-1",
      symbol: "EXM",
      name: "Example Company",
      market: "NSE",
      region: "IN",
      classification: "exact-name",
    }],
    sentiment: {
      status: "ok",
      label: "positive",
      confidence: 0.8,
      interpretation: {
        status: "analyzed",
        sentiment: "positive",
        confidence: 0.8,
        explanation: "The supplied description reports positive results.",
        supportingPhrases: ["announces results"],
        affectedAreas: ["profitability"],
      },
      provider: "mock-ai",
      isMock: true,
      generatedAt: "2026-03-01T11:00:00.000Z",
    },
    financialEvents: {
      status: "no-significant-event",
      events: [],
      provider: "mock-ai",
      isMock: true,
      generatedAt: "2026-03-01T11:00:00.000Z",
    },
    ...overrides,
  });
}

describe("NewsArticleCard", () => {
  it("preserves source links and visibly distinguishes simulated provider and AI output", () => {
    const markup = renderToStaticMarkup(createElement(NewsArticleCard, { article: makeArticle() }));

    expect(markup).toContain("SIMULATED");
    expect(markup).toContain('href="https://publisher.example.com/article/1"');
    expect(markup).toContain("Example Publisher");
    expect(markup).toContain("AI sentiment interpretation · simulated");
    expect(markup).toContain("not verified facts, a price prediction, or investment advice");
  });

  it("shows unknown origin, missing dates, and missing summaries without filling them in", () => {
    const markup = renderToStaticMarkup(createElement(NewsArticleCard, {
      article: makeArticle({
        summary: null,
        publishedAt: null,
        provenance: {
          providerId: "legacy",
          origin: "unknown",
          retrievedAt: "2026-03-01T11:00:00.000Z",
        },
        sentiment: {
          status: "insufficient-evidence",
          label: null,
          confidence: null,
          interpretation: {
            status: "insufficient-evidence",
            sentiment: null,
            confidence: null,
            explanation: "The supplied text does not support a sentiment assessment.",
            supportingPhrases: [],
            affectedAreas: [],
          },
          provider: null,
          isMock: null,
          generatedAt: null,
        },
        matching: { classification: "search-matched", evidence: [{ type: "search-matched", term: "EXM" }] },
        relatedInstruments: [],
      }),
    }));

    expect(markup).toContain("ORIGIN UNKNOWN");
    expect(markup).toContain("Publication date unavailable");
    expect(markup).toContain("No article summary was provided by the source.");
    expect(markup).toContain("search matched");
  });
});
