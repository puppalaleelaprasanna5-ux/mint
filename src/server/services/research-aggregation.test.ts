import { describe, expect, it, vi } from "vitest";
import type { UnifiedFundamentalsResponse } from "@/lib/fundamentals/api";
import type { CompanyFundamentals } from "@/lib/fundamentals/types";
import { validateResearchReport } from "@/lib/research-report/validate";
import { verifyResearchReportQuality } from "@/lib/research-report/quality";
import {
  instrumentNewsArticleSchema,
  type InstrumentNewsArticle,
} from "@/lib/news/api-schema";
import type { BarsResponseDTO, InstrumentWithQuoteDTO } from "@/lib/types";
import { MockFundamentalsProvider } from "@/server/fundamentals/providers/mock";
import { fundamentalsAnalysisFor } from "./fundamentals-analysis";
import { researchDataAggregationFor, type ResearchAggregationDependencies } from "./research-aggregation";

vi.mock("./prices", () => ({ getDailyBars: vi.fn() }));
vi.mock("./instruments", () => ({ getInstrumentWithQuote: vi.fn() }));
vi.mock("./markets", () => ({ getBenchmark: vi.fn() }));

const NOW = new Date("2026-11-29T10:00:00.000Z");
const ID = "c123456789012345678901234";

function tradingDays(count: number, end = "2026-11-27"): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${end}T00:00:00.000Z`);
  while (dates.length < count) {
    const weekday = cursor.getUTCDay();
    if (weekday !== 0 && weekday !== 6) dates.unshift(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return dates;
}

function makeBars(count = 70, endDate = "2026-11-27"): BarsResponseDTO {
  const dates = tradingDays(count, endDate);
  const bars = dates.map((time, index) => {
    const close = 300 + index * 0.6 + Math.sin(index / 4) * 2;
    return {
      time,
      timestamp: `${time}T10:00:00.000Z`,
      open: close - 0.2,
      high: close + 1,
      low: close - 1,
      close,
      volume: 100_000 + index * 100,
    };
  });
  const latest = bars[bars.length - 1];
  return {
    instrument: {
      id: ID,
      symbol: "TCS",
      name: "Tata Consultancy Services",
      type: "EQUITY",
      currency: "INR",
      sector: "Information Technology",
      market: { code: "NSE", region: "IN", timezone: "Asia/Kolkata" },
    },
    interval: "ONE_DAY",
    bars,
    provenance: {
      source: "fixture-market-feed",
      isSimulated: false,
      asOfTradingDate: latest.time,
      fetchedAt: NOW.toISOString(),
    },
  };
}

function makeInstrument(
  history: BarsResponseDTO,
  options: { quoteOffset?: number; isSimulated?: boolean; quoteSource?: string } = {},
): InstrumentWithQuoteDTO {
  const latest = history.bars[history.bars.length - 1];
  const previous = history.bars[history.bars.length - 2];
  const last = latest.close + (options.quoteOffset ?? 0);
  const simulated = options.isSimulated ?? false;
  return {
    ...history.instrument,
    quote: history.bars.length > 1 ? {
      last,
      previousClose: previous.close,
      change: last - previous.close,
      changePercent: ((last - previous.close) / previous.close) * 100,
      volume: latest.volume,
      provenance: {
        source: options.quoteSource ?? "fixture-market-feed",
        isSimulated: simulated,
        asOfTradingDate: latest.time,
        fetchedAt: NOW.toISOString(),
      },
    } : null,
  };
}

async function fundamentalsResponse(
  options: { omitSomeFields?: boolean } = {},
): Promise<UnifiedFundamentalsResponse> {
  const instrument = {
    id: ID,
    symbol: "TCS",
    name: "Tata Consultancy Services",
    type: "EQUITY" as const,
    currency: "INR",
    market: { code: "NSE" },
  };
  const explain = vi.fn(async () => ({
    status: "disabled" as const,
    reason: "AI generation is disabled in this fixture.",
  }));
  return fundamentalsAnalysisFor(ID, {
    getInstrument: async () => instrument,
    createProvider: () => new MockFundamentalsProvider({ asOf: () => NOW, ...options }),
    now: () => NOW,
    explain,
  });
}

function dependencies(
  instrument: InstrumentWithQuoteDTO,
  history: BarsResponseDTO,
  fundamentals: UnifiedFundamentalsResponse,
  now: Date = NOW,
  override: Partial<ResearchAggregationDependencies> = {},
): ResearchAggregationDependencies {
  return {
    getInstrument: async () => instrument,
    getBars: async () => history,
    getBenchmark: async () => null,
    getFundamentals: async () => fundamentals,
    getNews: async () => ({ instrumentId: ID, articles: [], total: 0 }),
    now: () => now,
    ...override,
  };
}

function newsArticle(overrides: Record<string, unknown> = {}): InstrumentNewsArticle {
  return instrumentNewsArticleSchema.parse({
    id: "news-article-1",
    title: "Tata Consultancy Services reports revenue growth",
    summary: "TCS announces strong quarterly revenue and new contracts.",
    publisher: { name: "Example Publisher", url: "https://publisher.example.com" },
    originalUrl: "https://publisher.example.com/news/tcs-1",
    author: "Example Author",
    publishedAt: "2026-11-28T10:00:00.000Z",
    updatedAt: null,
    regions: ["IN"],
    language: "en",
    provenance: { providerId: "test-news", origin: "real", retrievedAt: "2026-11-29T09:00:00.000Z" },
    freshness: { status: "fresh", ageMs: 0 },
    matching: {
      classification: "exact-name",
      evidence: [{ type: "exact-name", term: "Tata Consultancy Services" }],
    },
    relatedInstruments: [{
      id: ID,
      symbol: "TCS",
      name: "Tata Consultancy Services",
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
        explanation: "The supplied wording is positive.",
        supportingPhrases: ["revenue growth"],
        affectedAreas: [],
      },
      provider: "Mock AI",
      isMock: false,
      generatedAt: "2026-11-29T09:00:00.000Z",
    },
    financialEvents: {
      status: "events-detected",
      events: [{
        category: "revenue-profit-change",
        title: "Revenue or profit change",
        description: "The article reports revenue growth.",
        impact: "potentially-positive",
        confidence: 0.7,
        supportingPhrases: ["revenue growth"],
        eventDate: null,
        affectedInstrument: {
          instrumentId: ID,
          symbol: "TCS",
          companyName: "Tata Consultancy Services",
          market: "NSE",
          region: "IN",
        },
      }],
      provider: "Mock AI",
      isMock: false,
      generatedAt: "2026-11-29T09:00:00.000Z",
    },
    ...overrides,
  });
}

async function successfulFundamentals(): Promise<UnifiedFundamentalsResponse> {
  const result = await fundamentalsResponse();
  if (result.status !== "ok" || result.fundamentals.status !== "ok" || result.calculations?.status !== "ok") {
    throw new Error("The deterministic mock fundamentals fixture should be valid.");
  }
  return result;
}

describe("researchDataAggregationFor", () => {
  it("aggregates validated instrument, market, technical, risk, statement, ratio, growth, and health evidence without AI", async () => {
    const history = makeBars();
    const instrument = makeInstrument(history);
    const fundamentals = await successfulFundamentals();
    const report = await researchDataAggregationFor(ID, dependencies(instrument, history, fundamentals));

    expect(validateResearchReport(report)).toMatchObject({ valid: true });
    expect(report.instrument).toMatchObject({ symbol: "TCS", market: "NSE", currency: "INR" });
    expect(report.sections.companyOverview.status).toBe("available");
    expect(report.sections.technicalAnalysis.facts.map((fact) => fact.id)).toContain("technical:rsi14");
    expect(report.sections.technicalAnalysis.facts.map((fact) => fact.id)).toContain("risk:maximum-drawdown");
    expect(report.sections.fundamentalAnalysis.facts.map((fact) => fact.id)).toContain("fundamental:ratio:annual:2026-03-31:netProfitMargin");
    expect(report.sections.fundamentalAnalysis.facts.map((fact) => fact.id)).toContain("fundamental:growth:quarterly:2026-09-30:revenueGrowth");
    expect(report.sections.financialHealth.facts.some((fact) => fact.id.startsWith("health:annual:"))).toBe(true);
    expect(report.sections.newsAndSentiment.status).toBe("unavailable");
    expect(report.sections.risksAndOpportunities.status).toBe("unavailable");
    expect(report.overallConclusion.availability).toBe("unavailable");
    expect(report.provenance.origin).toBe("mixed");
    expect(report.dataQuality?.simulatedEvidenceIds.length).toBeGreaterThan(0);
    expect(JSON.stringify(report)).not.toContain("AI generation is disabled");
  });

  it("preserves filing identifiers and keeps annual, quarterly, and prior-year growth evidence aligned", async () => {
    const history = makeBars();
    const instrument = makeInstrument(history);
    const fundamentals = await successfulFundamentals();
    if (fundamentals.fundamentals.status !== "ok") throw new Error("Expected validated fundamentals.");
    const data = fundamentals.fundamentals.data as CompanyFundamentals;
    const annual = data.annual.find((set) => set.period.periodEnd === "2026-03-31");
    if (!annual) throw new Error("Expected annual mock period.");
    annual.sources = [{
      accessionNumber: "0001234567-26-000001",
      form: "10-K",
      filedAt: "2026-05-30",
    }];

    const report = await researchDataAggregationFor(ID, dependencies(instrument, history, fundamentals));
    const annualRevenue = report.sections.fundamentalAnalysis.facts.find((fact) =>
      fact.id === "financial:annual:2026-03-31:income:revenue",
    );
    expect(annualRevenue?.provenance.relatedSourceIds).toContain("filing:0001234567-26-000001:simulated");
    expect(report.sources).toContainEqual(expect.objectContaining({
      reference: "10-K 0001234567-26-000001",
      publishedAt: "2026-05-30",
    }));

    const quarterlyGrowth = report.sections.fundamentalAnalysis.facts.find((fact) =>
      fact.id === "fundamental:growth:quarterly:2026-09-30:revenueGrowth",
    );
    expect(quarterlyGrowth?.provenance.reportingPeriod?.type).toBe("quarterly");
    expect(quarterlyGrowth?.basedOn.some((id) => id.startsWith("financial:quarterly:"))).toBe(true);
    expect(quarterlyGrowth?.basedOn.some((id) => id.startsWith("financial:annual:"))).toBe(false);
  });

  it("keeps partial financial fields and incomplete indicator history explicitly unavailable", async () => {
    const history = makeBars(10);
    const instrument = makeInstrument(history);
    const fundamentals = await fundamentalsResponse({ omitSomeFields: true });
    const report = await researchDataAggregationFor(ID, dependencies(instrument, history, fundamentals));

    expect(report.sections.fundamentalAnalysis.status).toBe("partial");
    const unavailableBalanceField = report.sections.fundamentalAnalysis.facts.find((fact) =>
      fact.availability === "unavailable" && fact.id.includes(":balance:"),
    );
    expect(unavailableBalanceField).toMatchObject({
      availability: "unavailable",
      provenance: { origin: "simulated" },
    });
    expect(unavailableBalanceField?.provenance.sourceId).toBeTruthy();
    expect(report.sections.technicalAnalysis.facts).toContainEqual(expect.objectContaining({
      id: "technical:sma200",
      availability: "unavailable",
      value: null,
    }));
    expect(report.dataQuality?.incompleteEvidenceIds).toContain("technical:sma200");
    expect(report.sections.technicalAnalysis.facts.some((fact) => fact.value === 0)).toBe(true);
    expect(validateResearchReport(report).valid).toBe(true);
  });

  it("marks missing fundamentals providers and leaves their metrics unavailable", async () => {
    const history = makeBars();
    const instrument = makeInstrument(history);
    const missing: UnifiedFundamentalsResponse = {
      status: "disabled",
      instrument: {
        id: ID,
        symbol: "TCS",
        name: "Tata Consultancy Services",
        type: "EQUITY",
        currency: "INR",
        market: { code: "NSE" },
      },
      fundamentals: { status: "disabled", reason: "provider disabled" },
      calculations: null,
      ai: { period: null, result: { status: "unavailable", reason: "no data" } },
    };
    const report = await researchDataAggregationFor(ID, dependencies(instrument, history, missing));

    expect(report.sections.fundamentalAnalysis).toMatchObject({ status: "unavailable" });
    expect(report.sections.financialHealth.facts[0]).toMatchObject({ availability: "unavailable", value: null });
    expect(validateResearchReport(report).valid).toBe(true);
  });

  it("detects currency context conflicts and excludes financial statements instead of mixing currencies", async () => {
    const history = makeBars();
    const instrument = makeInstrument(history);
    const fundamentals = await successfulFundamentals();
    if (fundamentals.fundamentals.status !== "ok") throw new Error("Expected validated fundamentals.");
    fundamentals.fundamentals.data.currency = "USD";

    const report = await researchDataAggregationFor(ID, dependencies(instrument, history, fundamentals));

    expect(report.dataQuality?.conflicts).toContainEqual(expect.objectContaining({ kind: "context_mismatch" }));
    expect(report.sections.fundamentalAnalysis.facts).toContainEqual(expect.objectContaining({
      id: "fundamental:reported-currency",
      value: "USD",
      provenance: expect.objectContaining({ currency: "USD" }),
    }));
    const unavailableStatements = report.sections.fundamentalAnalysis.facts.find((fact) =>
      fact.id === "fundamental:statements",
    );
    expect(unavailableStatements).toMatchObject({
      availability: "unavailable",
      provenance: { origin: "simulated" },
    });
    expect(unavailableStatements?.provenance.sourceId).toBeTruthy();
    expect(report.sections.fundamentalAnalysis.facts.some((fact) => fact.id.startsWith("financial:"))).toBe(false);
    expect(validateResearchReport(report).valid).toBe(true);
  });

  it("flags stale and simulated market/fundamental evidence without relabeling it as real", async () => {
    const oldHistory = makeBars(70, "2026-03-02");
    if (oldHistory.provenance) oldHistory.provenance.isSimulated = true;
    const instrument = makeInstrument(oldHistory, { isSimulated: true });
    const fundamentals = await successfulFundamentals();
    const now = new Date("2028-06-01T10:00:00.000Z");
    const report = await researchDataAggregationFor(ID, dependencies(instrument, oldHistory, fundamentals, now));

    expect(report.dataQuality?.staleEvidenceIds).toContain("market:latest-bar:close");
    expect(report.dataQuality?.simulatedEvidenceIds).toContain("market:latest-bar:close");
    expect(report.sections.technicalAnalysis.facts.find((fact) => fact.id === "market:latest-bar:close")?.provenance.origin)
      .toBe("simulated");
    expect(report.sections.fundamentalAnalysis.facts.some((fact) =>
      fact.provenance.freshness.status === "stale",
    )).toBe(true);
    expect(validateResearchReport(report).valid).toBe(true);
  });

  it("detects same-date quote and bar source disagreement while preserving both values", async () => {
    const history = makeBars();
    const instrument = makeInstrument(history, { quoteOffset: 3, quoteSource: "alternate-quote-provider" });
    const report = await researchDataAggregationFor(
      ID,
      dependencies(instrument, history, await successfulFundamentals()),
    );

    expect(report.dataQuality?.conflicts).toContainEqual(expect.objectContaining({
      id: "conflict:market-quote-bar",
      kind: "source_disagreement",
      evidenceIds: ["market:quote:last", "market:latest-bar:close"],
    }));
    expect(report.sections.technicalAnalysis.facts.find((fact) => fact.id === "market:quote:last")?.value)
      .not.toBe(report.sections.technicalAnalysis.facts.find((fact) => fact.id === "market:latest-bar:close")?.value);
    expect(validateResearchReport(report).valid).toBe(true);
  });

  it("rejects malformed instrument IDs before loading data", async () => {
    const getInstrument = vi.fn();
    await expect(researchDataAggregationFor("invalid", { getInstrument })).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
    });
    expect(getInstrument).not.toHaveBeenCalled();
  });

  it("integrates verified company news with article facts, sentiment, events, and provenance", async () => {
    const history = makeBars();
    const instrument = makeInstrument(history);
    const fundamentals = await successfulFundamentals();
    const report = await researchDataAggregationFor(ID, dependencies(instrument, history, fundamentals, NOW, {
      getNews: async () => ({ instrumentId: ID, articles: [newsArticle()], total: 1 }),
    }));

    const news = report.sections.newsAndSentiment;
    expect(news.status).toBe("available");
    const headline = news.facts.find((fact) => fact.id.endsWith(":headline"));
    expect(headline).toMatchObject({
      classification: "verified_fact",
      value: "Tata Consultancy Services reports revenue growth",
      provenance: { origin: "real", freshness: { status: "current" } },
    });
    const sentimentFact = news.facts.find((fact) => fact.id.endsWith(":sentiment"));
    expect(sentimentFact?.classification).toBe("ai_analysis");
    expect(sentimentFact?.basedOn).toEqual([headline?.id]);
    expect(news.facts.some((fact) => fact.id.includes(":event:"))).toBe(true);
    const note = news.interpretations.find((item) => item.id.endsWith(":sentiment-note"));
    expect(note).toMatchObject({ classification: "ai_interpretation", availability: "available" });
    expect(note?.basedOn).toEqual([sentimentFact?.id]);
    expect(report.sources.some((source) => source.url === "https://publisher.example.com/news/tcs-1")).toBe(true);

    const validation = validateResearchReport(report);
    expect(validation.valid).toBe(true);
    const quality = verifyResearchReportQuality(report);
    expect(quality.qualityWarnings.some((finding) => finding.code === "news_intelligence_included")).toBe(true);
    expect(quality.qualityWarnings.some((finding) => finding.severity === "error")).toBe(false);
  });

  it("excludes ambiguous, unmatched, and search-only matches from verified news evidence", async () => {
    const history = makeBars();
    const instrument = makeInstrument(history);
    const fundamentals = await successfulFundamentals();
    const excluded = (["ambiguous", "unmatched", "search-matched"] as const).map((classification, index) =>
      newsArticle({
        id: `news-${classification}`,
        originalUrl: `https://publisher.example.com/news/${classification}-${index}`,
        matching: { classification, evidence: [{ type: "search-matched", term: "shares" }] },
        relatedInstruments: [{
          id: ID, symbol: "TCS", name: "Tata Consultancy Services", market: "NSE", region: "IN", classification,
        }],
      }),
    );
    const report = await researchDataAggregationFor(ID, dependencies(instrument, history, fundamentals, NOW, {
      getNews: async () => ({ instrumentId: ID, articles: excluded, total: excluded.length }),
    }));

    expect(report.sections.newsAndSentiment.status).toBe("unavailable");
    expect(report.sections.newsAndSentiment.facts.every((fact) => fact.id === "news:unavailable")).toBe(true);
    expect(validateResearchReport(report).valid).toBe(true);
  });

  it("marks simulated news and flags stale articles without relabeling them", async () => {
    const history = makeBars();
    const instrument = makeInstrument(history);
    const fundamentals = await successfulFundamentals();
    const simulatedStale = newsArticle({
      provenance: { providerId: "mint-mock-news", origin: "mock", retrievedAt: "2026-01-02T09:00:00.000Z" },
      publishedAt: "2026-01-01T10:00:00.000Z",
      freshness: { status: "stale", ageMs: 1_000 * 60 * 60 * 24 * 300 },
      sentiment: {
        status: "ok", label: "positive", confidence: 0.8,
        interpretation: {
          status: "analyzed", sentiment: "positive", confidence: 0.8,
          explanation: "The supplied wording is positive.", supportingPhrases: ["revenue growth"], affectedAreas: [],
        },
        provider: "Mock AI", isMock: true, generatedAt: "2026-01-02T09:00:00.000Z",
      },
      financialEvents: { status: "no-significant-event", events: [], provider: "Mock AI", isMock: true, generatedAt: "2026-01-02T09:00:00.000Z" },
    });
    const report = await researchDataAggregationFor(ID, dependencies(instrument, history, fundamentals, NOW, {
      getNews: async () => ({ instrumentId: ID, articles: [simulatedStale], total: 1 }),
    }));

    const headline = report.sections.newsAndSentiment.facts.find((fact) => fact.id.endsWith(":headline"));
    expect(headline?.provenance.origin).toBe("simulated");
    expect(headline?.provenance.freshness.status).toBe("stale");
    expect(report.dataQuality?.simulatedEvidenceIds).toContain(headline?.id);
    expect(report.dataQuality?.staleEvidenceIds).toContain(headline?.id);
    expect(validateResearchReport(report).valid).toBe(true);
  });

  it("deduplicates repeated news and preserves a successful stage when the other AI stage fails", async () => {
    const history = makeBars();
    const instrument = makeInstrument(history);
    const fundamentals = await successfulFundamentals();
    const duplicate = newsArticle({ id: "news-duplicate", originalUrl: "https://publisher.example.com/news/tcs-1?utm_source=x" });
    const failedSentiment = newsArticle({
      id: "news-failed-sentiment",
      originalUrl: "https://publisher.example.com/news/tcs-2",
      title: "Tata Consultancy Services announces a new partnership",
      summary: "TCS signs a multi-year partnership agreement.",
      sentiment: {
        status: "error", label: null, confidence: null, interpretation: null,
        provider: "Mock AI", isMock: false, generatedAt: null,
      },
    });
    const report = await researchDataAggregationFor(ID, dependencies(instrument, history, fundamentals, NOW, {
      getNews: async () => ({ instrumentId: ID, articles: [newsArticle(), duplicate, failedSentiment], total: 3 }),
    }));

    const headlines = report.sections.newsAndSentiment.facts.filter((fact) => fact.id.endsWith(":headline"));
    expect(headlines).toHaveLength(2);
    const failedNote = report.sections.newsAndSentiment.interpretations.find((item) =>
      item.availability === "unavailable" && item.id.endsWith(":sentiment-note"),
    );
    expect(failedNote?.classification).toBe("ai_interpretation");
    expect(report.sections.newsAndSentiment.status).toBe("partial");
    expect(validateResearchReport(report).valid).toBe(true);
  });
});
