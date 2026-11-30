import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { newsArticleSchema, type NewsArticle } from "@/lib/news/schema";
import type { NewsArticleInstrumentMatch } from "@/server/news/matching";
import { createNewsProvider } from "@/server/news/registry";
import { NewsProviderError, type NewsProvider } from "@/server/news/provider";
import { GNewsProvider } from "@/server/news/providers/gnews";
import { createAIProvider } from "@/server/ai/registry";
import type { NewsSentimentAnalysisResult } from "@/server/ai/news-sentiment";
import type { NewsFinancialEventsResult } from "@/server/ai/news-financial-events";
import { createPrismaClient, type Db } from "@/server/prisma-factory";
import {
  listNewsEventsForInstrument,
  listNewsForInstrument,
  refreshNewsForInstrument,
  type NewsServiceDependencies,
} from "./news";

const RELIANCE_ID = "c123456789012345678901234";
const TCS_ID = "c223456789012345678901234";
const APPLE_ID = "c323456789012345678901234";
const ON_ID = "c423456789012345678901234";
const NOW = new Date("2026-01-16T12:00:00.000Z");
const PROVIDER_ID = "test-news";
const MIGRATION_NAME = "20261130094500_news_intelligence";

let directory: string;
let database: Db;
let nseMarketId: string;
let nasdaqMarketId: string;

function article(
  overrides: Partial<NewsArticle> = {},
): NewsArticle {
  return newsArticleSchema.parse({
    title: "Reliance Industries reports revenue growth",
    summary: "Reliance Industries announces revenue growth and quarterly results.",
    publisher: { name: "Example Publisher", url: "https://publisher.example.com" },
    originalUrl: "https://publisher.example.com/news/reliance-1",
    author: "Example Author",
    publishedAt: "2026-01-15T10:00:00.000Z",
    updatedAt: null,
    relatedInstruments: [{ instrumentId: null, symbol: "RELIANCE", companyName: "Reliance Industries", market: "NSE", region: "IN" }],
    regions: ["IN"],
    language: "en",
    provenance: {
      providerId: PROVIDER_ID,
      origin: "real",
      retrievedAt: NOW.toISOString(),
    },
    ...overrides,
  });
}

function providerFor(
  articles: NewsArticle[],
  fetchArticles?: NewsProvider["fetchArticles"],
): NewsProvider & { fetchArticles: ReturnType<typeof vi.fn> } {
  const provider: NewsProvider & { fetchArticles: ReturnType<typeof vi.fn> } = {
    id: PROVIDER_ID,
    name: "Test news provider",
    regions: ["IN", "US"],
    origin: "real",
    status: () => ({
      id: PROVIDER_ID,
      name: "Test news provider",
      regions: ["IN", "US"],
      origin: "real",
      configured: true,
      missingEnv: [],
      notes: [],
    }),
    supports: () => true,
    fetchArticles: vi.fn(fetchArticles ?? (async () => structuredClone(articles))),
  };
  return provider;
}

function successfulSentiment(match: NewsArticleInstrumentMatch): NewsSentimentAnalysisResult {
  return {
    article: match.article,
    instrument: match.instrument,
    matchingClassification: match.classification,
    status: "ok",
    interpretation: {
      kind: "ai_interpretation",
      status: "analyzed",
      sentiment: "positive",
      confidence: 0.75,
      explanation: "The supplied wording is positive.",
      supportingPhrases: [match.article.title.slice(0, 100)],
      affectedAreas: [],
    },
    provider: "Mock AI",
    isMock: true,
    generatedAt: NOW.toISOString(),
    disclaimer: "Mock sentiment; not a prediction.",
  };
}

function successfulEvents(match: NewsArticleInstrumentMatch): NewsFinancialEventsResult {
  if (!`${match.article.title}\n${match.article.summary ?? ""}`.toLowerCase().includes("revenue growth")) {
    return {
      article: match.article,
      instrument: match.instrument,
      matchingClassification: match.classification,
      status: "no-significant-event",
      reason: "No significant event was present in the supplied test text.",
      provider: "Mock AI",
      isMock: true,
      generatedAt: NOW.toISOString(),
      disclaimer: "Mock event extraction; not a prediction.",
    };
  }
  const event = {
    category: "revenue-profit-change" as const,
    title: "Revenue or profit change",
    description: 'Article reports: "revenue growth".',
    impact: "potentially-positive" as const,
    confidence: 0.7,
    supportingPhrases: ["revenue growth"],
    eventDate: null,
    affectedInstrument: {
      instrumentId: match.instrument.instrumentId,
      symbol: match.instrument.symbol,
      companyName: match.instrument.companyName,
      market: match.instrument.market,
      region: match.instrument.region,
    },
  };
  return {
    article: match.article,
    instrument: match.instrument,
    matchingClassification: match.classification,
    status: "events-detected",
    events: [event],
    provider: "Mock AI",
    isMock: true,
    generatedAt: NOW.toISOString(),
    disclaimer: "Mock event extraction; not a prediction.",
  };
}

function dependencies(
  provider: NewsProvider,
  overrides: Partial<NewsServiceDependencies> = {},
): NewsServiceDependencies & {
  analyzeSentiment: NonNullable<NewsServiceDependencies["analyzeSentiment"]>;
  detectEvents: NonNullable<NewsServiceDependencies["detectEvents"]>;
} {
  return {
    db: database,
    createNewsProvider: () => ({ provider, status: provider.status() }),
    createAIProvider: () => ({
      provider: null,
      status: {
        id: "none",
        name: "AI disabled",
        configured: false,
        missingEnv: ["AI_PROVIDER"],
        isMock: false,
        notes: [],
      },
    }),
    analyzeSentiment: vi.fn(async (_aiProvider, match) => successfulSentiment(match)),
    detectEvents: vi.fn(async (_aiProvider, match) => successfulEvents(match)),
    now: () => NOW,
    ...overrides,
  };
}

async function seedInstrument(
  id: string,
  symbol: string,
  name: string,
  marketId: string,
  currency: string,
): Promise<void> {
  await database.instrument.create({
    data: { id, symbol, name, type: "EQUITY", currency, marketId },
  });
}

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "mint-news-test-"));
  const file = join(directory, "test.db");
  const rawDatabase = new Database(file);
  const migrationsDir = join(process.cwd(), "prisma", "migrations");
  for (const migration of readdirSync(migrationsDir).filter((entry) => /^\d+_/.test(entry)).sort()) {
    rawDatabase.exec(readFileSync(join(migrationsDir, migration, "migration.sql"), "utf8"));
  }
  rawDatabase.close();
  database = createPrismaClient(`file:${file}`);

  const nse = await database.market.create({
    data: {
      code: "NSE",
      mic: "XNSE",
      name: "National Stock Exchange",
      region: "IN",
      countryCode: "IN",
      timezone: "Asia/Kolkata",
      currency: "INR",
      openTime: "09:15",
      closeTime: "15:30",
    },
  });
  const nasdaq = await database.market.create({
    data: {
      code: "NASDAQ",
      mic: "XNAS",
      name: "NASDAQ",
      region: "US",
      countryCode: "US",
      timezone: "America/New_York",
      currency: "USD",
      openTime: "09:30",
      closeTime: "16:00",
    },
  });
  nseMarketId = nse.id;
  nasdaqMarketId = nasdaq.id;
  await seedInstrument(RELIANCE_ID, "RELIANCE", "Reliance Industries", nseMarketId, "INR");
  await seedInstrument(TCS_ID, "TCS", "Tata Consultancy Services", nseMarketId, "INR");
  await seedInstrument(APPLE_ID, "AAPL", "Apple Inc.", nasdaqMarketId, "USD");
  await seedInstrument(ON_ID, "ON", "ON Semiconductor", nasdaqMarketId, "USD");
});

afterAll(async () => {
  await database?.$disconnect();
  rmSync(directory, { recursive: true, force: true });
});

beforeEach(async () => {
  await database.newsArticle.deleteMany();
});

describe("news integration service", () => {
  it("persists validated article metadata, matching, sentiment, and events independently", async () => {
    const newsProvider = providerFor([article()]);
    const deps = dependencies(newsProvider);
    const result = await refreshNewsForInstrument(RELIANCE_ID, {}, deps);

    expect(result.articlesFetched).toBe(1);
    expect(result.relationshipsUpdated).toBe(1);
    expect(result.news.articles[0]).toMatchObject({
      title: "Reliance Industries reports revenue growth",
      summary: "Reliance Industries announces revenue growth and quarterly results.",
      publisher: { name: "Example Publisher", url: "https://publisher.example.com" },
      author: "Example Author",
      provenance: { providerId: PROVIDER_ID, origin: "real", retrievedAt: NOW.toISOString() },
      matching: { classification: "exact-name" },
      sentiment: { status: "ok", label: "positive", confidence: 0.75, isMock: true },
      financialEvents: { status: "events-detected", isMock: true },
    });
    expect(result.news.articles[0].financialEvents.events[0].supportingPhrases).toEqual(["revenue growth"]);
    expect(await database.newsArticle.count()).toBe(1);
    expect(await database.newsArticleAnalysis.count()).toBe(1);
    expect(await listNewsEventsForInstrument(RELIANCE_ID, {}, deps)).toMatchObject({
      events: [{ analysisStatus: "events-detected", events: [{ category: "revenue-profit-change" }] }],
    });
    expect(deps.analyzeSentiment).toHaveBeenCalledTimes(1);
    expect(deps.detectEvents).toHaveBeenCalledTimes(1);
  });

  it("preserves missing publication time and keeps it distinct from retrieval time", async () => {
    const appleArticle = article({
      title: "AAPL simulated bulletin without a publication date",
      summary: null,
      originalUrl: "https://publisher.example.com/news/aapl-1",
      author: null,
      publishedAt: null,
      regions: ["US"],
      relatedInstruments: [{ instrumentId: null, symbol: "AAPL", companyName: "Apple Inc.", market: "NASDAQ", region: "US" }],
      provenance: { providerId: PROVIDER_ID, origin: "real", retrievedAt: NOW.toISOString() },
    });
    const result = await refreshNewsForInstrument(APPLE_ID, {}, dependencies(providerFor([appleArticle])));

    expect(result.news.articles[0].publishedAt).toBeNull();
    expect(result.news.articles[0].provenance.retrievedAt).toBe(NOW.toISOString());
    expect(result.news.articles[0].freshness).toEqual({ status: "fresh", ageMs: 0 });
  });

  it("preserves justified relationships to multiple instruments", async () => {
    const multiCompanyArticle = article({
      title: "Reliance Industries and Tata Consultancy Services report revenue growth",
      summary: "Both companies announce revenue growth and quarterly results.",
      relatedInstruments: [
        { instrumentId: null, symbol: "RELIANCE", companyName: "Reliance Industries", market: "NSE", region: "IN" },
        { instrumentId: null, symbol: "TCS", companyName: "Tata Consultancy Services", market: "NSE", region: "IN" },
      ],
    });
    const result = await refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(providerFor([multiCompanyArticle])));
    const row = await database.newsArticle.findFirst({ include: { instruments: true } });

    expect(row?.instruments).toHaveLength(2);
    expect(result.news.articles[0].relatedInstruments.map((item) => item.id).sort()).toEqual([RELIANCE_ID, TCS_ID].sort());
    expect(await database.newsArticleAnalysis.count()).toBe(2);
  });

  it("deduplicates across canonical URLs while preserving the original publisher URL", async () => {
    const original = article({
      originalUrl: "https://publisher.example.com/story/1?utm_source=first",
    });
    const firstProvider = providerFor([original]);
    await refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(firstProvider));

    const duplicate = article({
      originalUrl: "https://publisher.example.com/story/1?utm_medium=second",
      provenance: { providerId: PROVIDER_ID, origin: "real", retrievedAt: "2026-01-16T13:00:00.000Z" },
    });
    await refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(providerFor([duplicate]), {
      now: () => new Date("2026-01-16T13:00:00.000Z"),
    }));

    const stored = await database.newsArticle.findMany();
    expect(stored).toHaveLength(1);
    expect(stored[0].url).toBe(original.originalUrl);
    expect(stored[0].fetchedAt.toISOString()).toBe(NOW.toISOString());
    expect(stored[0].lastFetchedAt.toISOString()).toBe("2026-01-16T13:00:00.000Z");
    expect(await database.newsArticleInstrument.count()).toBe(1);
  });

  it("uses the stable content fingerprint when duplicate publisher URLs differ", async () => {
    const first = article({ originalUrl: "https://publisher.example.com/source/story-1" });
    await refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(providerFor([first])));
    const syndicated = article({ originalUrl: "https://another.example.com/syndicated/story-1" });
    await refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(providerFor([syndicated])));

    const stored = await database.newsArticle.findMany();
    expect(stored).toHaveLength(1);
    expect(stored[0].url).toBe(first.originalUrl);
    expect(await database.newsArticleInstrument.count()).toBe(1);
  });

  it("stores search-matched articles but never analyzes them as verified company news", async () => {
    const searchOnly = article({
      title: "Market commentary discusses broad technology shares",
      summary: "The update does not identify a company.",
      matchStatus: "search-matched",
    });
    const deps = dependencies(providerFor([searchOnly]));
    const result = await refreshNewsForInstrument(RELIANCE_ID, {}, deps);

    expect(result.news.articles[0].matching.classification).toBe("search-matched");
    expect(result.news.articles[0].sentiment.status).toBe("not-analyzed");
    expect(result.news.articles[0].financialEvents.status).toBe("not-analyzed");
    expect(deps.analyzeSentiment).not.toHaveBeenCalled();
    expect(deps.detectEvents).not.toHaveBeenCalled();
  });

  it("does not analyze ambiguous ticker matches", async () => {
    const ambiguous = article({
      title: "Shares are on the move today",
      summary: "Market participants discuss the latest session.",
      originalUrl: "https://publisher.example.com/news/ambiguous-on",
      publishedAt: null,
      regions: ["US"],
      relatedInstruments: [{ instrumentId: null, symbol: "ON", companyName: "ON Semiconductor", market: "NASDAQ", region: "US" }],
    });
    const deps = dependencies(providerFor([ambiguous]));
    const result = await refreshNewsForInstrument(ON_ID, {}, deps);

    expect(result.news.articles[0].matching.classification).toBe("ambiguous");
    expect(result.news.articles[0].sentiment.status).toBe("not-analyzed");
    expect(result.news.articles[0].financialEvents.status).toBe("not-analyzed");
    expect(deps.analyzeSentiment).not.toHaveBeenCalled();
    expect(deps.detectEvents).not.toHaveBeenCalled();
  });

  it("keeps articles when one AI stage fails and does not rerun a successful stage", async () => {
    const analyzeSentiment = vi.fn()
      .mockRejectedValueOnce(new Error("private provider failure"))
      .mockImplementation(async (_provider, match) => successfulSentiment(match));
    const detectEvents = vi.fn(async (_provider, match) => successfulEvents(match));
    const deps = dependencies(providerFor([article()]), { analyzeSentiment, detectEvents });

    const first = await refreshNewsForInstrument(RELIANCE_ID, {}, deps);
    expect(first.news.articles[0].sentiment.status).toBe("error");
    expect(first.news.articles[0].financialEvents.status).toBe("events-detected");
    expect(await database.newsArticle.count()).toBe(1);

    const second = await refreshNewsForInstrument(RELIANCE_ID, {}, deps);
    expect(second.news.articles[0].sentiment.status).toBe("ok");
    expect(second.news.articles[0].financialEvents.status).toBe("events-detected");
    expect(analyzeSentiment).toHaveBeenCalledTimes(2);
    expect(detectEvents).toHaveBeenCalledTimes(1);
  });

  it("preserves successful sentiment when financial-event detection fails", async () => {
    const analyzeSentiment = vi.fn(async (_provider, match) => successfulSentiment(match));
    const detectEvents = vi.fn()
      .mockRejectedValueOnce(new Error("private event failure"))
      .mockImplementation(async (_provider, match) => successfulEvents(match));
    const deps = dependencies(providerFor([article()]), { analyzeSentiment, detectEvents });

    const first = await refreshNewsForInstrument(RELIANCE_ID, {}, deps);
    expect(first.news.articles[0].sentiment.status).toBe("ok");
    expect(first.news.articles[0].financialEvents.status).toBe("error");

    const second = await refreshNewsForInstrument(RELIANCE_ID, {}, deps);
    expect(second.news.articles[0].sentiment.status).toBe("ok");
    expect(second.news.articles[0].financialEvents.status).toBe("events-detected");
    expect(analyzeSentiment).toHaveBeenCalledTimes(1);
    expect(detectEvents).toHaveBeenCalledTimes(2);
  });

  it("runs the mock provider end to end and preserves SIMULATED provenance", async () => {
    const result = await refreshNewsForInstrument(RELIANCE_ID, {}, {
      db: database,
      createNewsProvider: () => createNewsProvider({ NEWS_PROVIDER: "mock" }),
      createAIProvider: () => createAIProvider({ AI_PROVIDER: "mock" }),
      now: () => new Date("2026-01-15T13:00:00.000Z"),
    });

    expect(result.provider.origin).toBe("mock");
    expect(result.news.articles[0]).toMatchObject({
      provenance: { providerId: "mint-mock-news", origin: "mock" },
      matching: { classification: "exact-symbol" },
      sentiment: { status: "ok", isMock: true },
    });
    expect(JSON.stringify(result)).toContain('"origin":"mock"');
  });

  it("integrates GNews using only mocked HTTP and redacts its API credential", async () => {
    const key = "test-only-gnews-key";
    const fetch = vi.fn(async (input: string) => {
      expect(new URL(input).searchParams.get("apikey")).toBe(key);
      return new Response(JSON.stringify({
        articles: [{
          title: "Reliance Industries reports revenue growth",
          description: "Reliance Industries announces quarterly results and revenue growth.",
          content: "This full article text must not be stored.",
          url: "https://publisher.example.com/news/gnews-1",
          publishedAt: "2026-01-15T10:00:00.000Z",
          source: { name: "GNews Publisher", url: "https://publisher.example.com" },
        }],
      }), { status: 200 });
    });
    const gnews = new GNewsProvider({
      apiKey: key,
      fetch: fetch as never,
      now: () => NOW,
    });
    const result = await refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(gnews));
    const serialized = JSON.stringify(result);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.news.articles[0]).toMatchObject({
      title: "Reliance Industries reports revenue growth",
      publisher: { name: "GNews Publisher" },
      provenance: { providerId: "gnews", origin: "real" },
      matching: { classification: "exact-name" },
    });
    expect(serialized).not.toContain(key);
    expect(serialized).not.toContain("This full article text must not be stored.");
  });

  it("maps provider rate limits and outages to safe API errors", async () => {
    const rateLimited = providerFor([], async () => {
      throw new NewsProviderError(PROVIDER_ID, "RATE_LIMITED", "Quota is exhausted.");
    });
    await expect(refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(rateLimited)))
      .rejects.toMatchObject({ status: 429, code: "NEWS_RATE_LIMITED" });

    const offline = providerFor([], async () => {
      throw new NewsProviderError(PROVIDER_ID, "NETWORK", "A private network error.");
    });
    const error = await refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(offline)).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ status: 503, code: "NEWS_PROVIDER_UNAVAILABLE" });
    expect((error as Error).message).not.toContain("private network error");
    expect(await database.newsArticle.count()).toBe(0);
  });

  it("redacts GNews authentication details from persisted/API-facing failures", async () => {
    const key = "test-only-credential-to-redact";
    const gnews = new GNewsProvider({
      apiKey: key,
      fetch: vi.fn(async () => new Response(JSON.stringify({ error: `invalid key ${key}` }), { status: 401 })) as never,
      now: () => NOW,
    });
    const error = await refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(gnews)).catch((reason: unknown) => reason);

    expect(error).toMatchObject({ status: 503, code: "NEWS_PROVIDER_UNAVAILABLE" });
    expect((error as Error).message).not.toContain(key);
    expect(JSON.stringify(gnews.status())).not.toContain(key);
  });

  it("coalesces concurrent identical refreshes and avoids duplicate AI work", async () => {
    let releaseFetch: ((value: NewsArticle[]) => void) | undefined;
    const delayedFetch = vi.fn(() => new Promise<NewsArticle[]>((resolve) => {
      releaseFetch = resolve;
    }));
    const newsProvider = providerFor([article()], delayedFetch);
    const deps = dependencies(newsProvider);
    const first = refreshNewsForInstrument(RELIANCE_ID, {}, deps);
    const second = refreshNewsForInstrument(RELIANCE_ID, {}, deps);
    await vi.waitFor(() => expect(newsProvider.fetchArticles).toHaveBeenCalledTimes(1));
    releaseFetch?.([article()]);

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toEqual(secondResult);
    expect(newsProvider.fetchArticles).toHaveBeenCalledTimes(1);
    expect(deps.analyzeSentiment).toHaveBeenCalledTimes(1);
    expect(deps.detectEvents).toHaveBeenCalledTimes(1);
    expect(await database.newsArticle.count()).toBe(1);
  });

  it("filters stored articles inclusively by date and sentiment", async () => {
    const sameDay = article({ originalUrl: "https://publisher.example.com/news/same-day" });
    const previousDay = article({
      title: "Reliance Industries reports revenue growth",
      originalUrl: "https://publisher.example.com/news/previous-day",
      publishedAt: "2026-01-14T23:59:59.000Z",
    });
    await refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(providerFor([sameDay, previousDay])));

    const filtered = await listNewsForInstrument(RELIANCE_ID, {
      from: "2026-01-15",
      to: "2026-01-15",
      sentiment: "positive",
    }, { db: database, now: () => NOW });
    expect(filtered.total).toBe(1);
    expect(filtered.articles[0].id).toBeTruthy();
  });

  it("validates service filters and reports missing instruments", async () => {
    await expect(listNewsForInstrument(RELIANCE_ID, { from: "2026-02-31" }, { db: database }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(listNewsForInstrument(RELIANCE_ID, { from: "2026-01-16", to: "2026-01-15" }, { db: database }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(listNewsForInstrument("c999999999999999999999999", {}, { db: database }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("keeps the article if persistence of later analysis fails", async () => {
    await database.$executeRawUnsafe(
      "CREATE TRIGGER reject_news_analysis BEFORE INSERT ON NewsArticleAnalysis BEGIN SELECT RAISE(FAIL, 'test analysis failure'); END",
    );
    try {
      await expect(refreshNewsForInstrument(RELIANCE_ID, {}, dependencies(providerFor([article()]))))
        .rejects.toThrow();
    } finally {
      await database.$executeRawUnsafe("DROP TRIGGER reject_news_analysis");
    }
    expect(await database.newsArticle.count()).toBe(1);
    expect(await database.newsArticleInstrument.count()).toBe(1);
    expect(await database.newsArticleAnalysis.count()).toBe(0);
  });
});

describe("news intelligence migration compatibility", () => {
  it("preserves existing articles and relationships while allowing unknown publication dates", async () => {
    const migrationDirectory = mkdtempSync(join(tmpdir(), "mint-news-migration-test-"));
    const file = join(migrationDirectory, "legacy.db");
    const raw = new Database(file);
    const migrationsDir = join(process.cwd(), "prisma", "migrations");
    for (const migration of readdirSync(migrationsDir)
      .filter((entry) => /^\d+_/.test(entry) && entry < MIGRATION_NAME)
      .sort()) {
      raw.exec(readFileSync(join(migrationsDir, migration, "migration.sql"), "utf8"));
    }

    raw.exec(`
      INSERT INTO "Market" ("id","code","mic","name","region","countryCode","timezone","currency","openTime","closeTime","updatedAt")
      VALUES ('legacy-market','NSE','XNSE','National Stock Exchange','IN','IN','Asia/Kolkata','INR','09:15','15:30','2026-01-16 12:00:00');
      INSERT INTO "Instrument" ("id","marketId","symbol","name","type","currency","updatedAt")
      VALUES ('legacy-instrument','legacy-market','RELIANCE','Reliance Industries','EQUITY','INR','2026-01-16 12:00:00');
      INSERT INTO "NewsArticle" ("id","url","title","summary","publisher","source","region","publishedAt","fetchedAt")
      VALUES ('legacy-article','https://publisher.example.com/legacy','Legacy headline','Short description','Publisher','gnews','IN','2026-01-15 10:00:00','2026-01-16 11:00:00');
      INSERT INTO "NewsArticleInstrument" ("articleId","instrumentId")
      VALUES ('legacy-article','legacy-instrument');
      INSERT INTO "ModelVersion" ("id","name","version","kind")
      VALUES ('legacy-news-model','legacy-news','1','SENTIMENT');
      INSERT INTO "NewsSentiment" ("id","articleId","instrumentId","modelVersionId","label","score","confidence")
      VALUES ('legacy-sentiment','legacy-article','legacy-instrument','legacy-news-model','POSITIVE',0.75,0.8);
    `);
    raw.exec(readFileSync(join(migrationsDir, MIGRATION_NAME, "migration.sql"), "utf8"));

    const stored = raw.prepare('SELECT "id","publishedAt","fetchedAt","lastFetchedAt","origin" FROM "NewsArticle" WHERE "id" = ?')
      .get("legacy-article") as Record<string, unknown>;
    const links = raw.prepare('SELECT count(*) AS total FROM "NewsArticleInstrument" WHERE "articleId" = ?')
      .get("legacy-article") as { total: number };
    const sentiments = raw.prepare('SELECT count(*) AS total FROM "NewsSentiment" WHERE "articleId" = ?')
      .get("legacy-article") as { total: number };
    const foreignKeyErrors = raw.pragma("foreign_key_check") as unknown[];
    expect(stored).toMatchObject({
      id: "legacy-article",
      publishedAt: "2026-01-15 10:00:00",
      fetchedAt: "2026-01-16 11:00:00",
      lastFetchedAt: "2026-01-16 11:00:00",
      origin: null,
    });
    expect(links.total).toBe(1);
    expect(sentiments.total).toBe(1);
    expect(foreignKeyErrors).toEqual([]);
    raw.prepare(`
      INSERT INTO "NewsArticle" ("id","url","title","publisher","source","publishedAt")
      VALUES (?,?,?,?,?,NULL)
    `).run("undated", "https://publisher.example.com/undated", "Undated", "Publisher", "gnews");
    raw.close();
    rmSync(migrationDirectory, { recursive: true, force: true });
  });
});
