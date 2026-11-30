import { describe, expect, it } from "vitest";
import { instrumentNewsArticleSchema, type InstrumentNewsArticle } from "./api-schema";
import { filterNewsArticles } from "./dashboard";

function article(overrides: Record<string, unknown> = {}): InstrumentNewsArticle {
  return instrumentNewsArticleSchema.parse({
    id: "article-1",
    title: "Company reports earnings",
    summary: "A brief source summary.",
    publisher: { name: "Example Publisher", url: "https://publisher.example.com" },
    originalUrl: "https://publisher.example.com/article/1",
    author: null,
    publishedAt: "2026-03-01T10:00:00.000Z",
    updatedAt: null,
    regions: ["IN"],
    language: "en",
    provenance: { providerId: "mock-news", origin: "mock", retrievedAt: "2026-03-01T11:00:00.000Z" },
    freshness: { status: "fresh", ageMs: 60_000 },
    matching: { classification: "exact-name", evidence: [{ type: "exact-name", term: "Example Company" }] },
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
        supportingPhrases: ["reports earnings"],
        affectedAreas: ["profitability"],
      },
      provider: "mock-ai",
      isMock: true,
      generatedAt: "2026-03-01T11:00:00.000Z",
    },
    financialEvents: {
      status: "events-detected",
      events: [{
        category: "earnings-results",
        title: "Earnings results",
        description: "The company reported earnings.",
        impact: "potentially-positive",
        confidence: 0.7,
        supportingPhrases: ["reports earnings"],
        eventDate: null,
        affectedInstrument: {
          instrumentId: "instrument-1",
          symbol: "EXM",
          companyName: "Example Company",
          market: "NSE",
          region: "IN",
        },
      }],
      provider: "mock-ai",
      isMock: true,
      generatedAt: "2026-03-01T11:00:00.000Z",
    },
    ...overrides,
  });
}

describe("news dashboard filtering", () => {
  it("filters by sentiment and event category, then sorts newest first with unknown dates last", () => {
    const newest = article({ id: "newest" });
    const older = article({ id: "older", publishedAt: "2026-02-01T10:00:00.000Z" });
    const missingDate = article({ id: "missing-date", publishedAt: null });
    const unrelated = article({
      id: "unrelated",
      sentiment: {
        status: "ok",
        label: "negative",
        confidence: 0.6,
        interpretation: {
          status: "analyzed",
          sentiment: "negative",
          confidence: 0.6,
          explanation: "The supplied description reports a decline.",
          supportingPhrases: ["reports earnings"],
          affectedAreas: [],
        },
        provider: "mock-ai",
        isMock: true,
        generatedAt: "2026-03-01T11:00:00.000Z",
      },
    });

    expect(filterNewsArticles([older, newest, missingDate, unrelated], {
      sentiment: "positive",
      eventCategory: "earnings-results",
    }).map((item) => item.id)).toEqual(["newest", "older", "missing-date"]);
    expect(filterNewsArticles([article()], {
      sentiment: "all",
      eventCategory: "dividend-announcement",
    })).toEqual([]);
  });

  it("does not treat pending or insufficient sentiment as a sentiment match", () => {
    const unclassified = article({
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
    });
    expect(filterNewsArticles([unclassified], {
      sentiment: "neutral",
      eventCategory: "all",
    })).toEqual([]);
  });
});
