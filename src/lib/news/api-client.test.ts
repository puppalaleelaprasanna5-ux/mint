import { describe, expect, it, vi } from "vitest";
import {
  fetchInstrumentNews,
  fetchNewsInstruments,
  refreshInstrumentNews,
} from "./api-client";

const emptyNews = { instrumentId: "mint-1", articles: [], total: 0 };

function mockResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("news API client", () => {
  it("loads only equity instruments for the selected market and validates the response", async () => {
    const fetcher = vi.fn(async () => mockResponse({
      data: [{
        id: "mint-1",
        symbol: "EXM",
        name: "Example Company",
        type: "EQUITY",
        market: { code: "NSE", region: "IN" },
        quote: null,
      }],
    }));

    const result = await fetchNewsInstruments("IN", fetcher as typeof fetch);

    expect(result[0].symbol).toBe("EXM");
    expect(fetcher).toHaveBeenCalledWith(
      "/api/instruments?region=IN&type=EQUITY&limit=100",
      expect.objectContaining({ cache: "no-store" }),
    );
    await expect(fetchNewsInstruments(
      "US",
      vi.fn(async () => mockResponse({ data: [{ id: "bad" }] })) as typeof fetch,
    )).rejects.toThrow("instrument list did not match");
  });

  it("validates stored articles and passes date bounds to the existing list endpoint", async () => {
    const fetcher = vi.fn(async () => mockResponse({ data: emptyNews }));

    await expect(fetchInstrumentNews("mint-1", {
      from: "2026-01-01",
      to: "2026-01-31",
      limit: 50,
      sentiment: "positive",
    }, fetcher as typeof fetch)).resolves.toEqual(emptyNews);
    expect(fetcher).toHaveBeenCalledWith(
      "/api/instruments/mint-1/news?limit=50&from=2026-01-01&to=2026-01-31&sentiment=positive",
      expect.objectContaining({ cache: "no-store" }),
    );
    await expect(fetchInstrumentNews(
      "mint-1",
      {},
      vi.fn(async () => mockResponse({ data: { ...emptyNews, articles: [{ title: "invalid" }] } })) as typeof fetch,
    )).rejects.toThrow("news response did not match");
    await expect(fetchInstrumentNews(
      "mint-1",
      {},
      vi.fn(async () => mockResponse({ data: { ...emptyNews, instrumentId: "other-instrument" } })) as typeof fetch,
    )).rejects.toThrow("requested company");
  });

  it("posts refresh options without exposing credentials and validates refresh results", async () => {
    const fetcher = vi.fn(async () => mockResponse({
      data: {
        provider: {
          id: "mock-news",
          name: "Mock News",
          regions: ["IN"],
          origin: "mock",
          configured: true,
          missingEnv: [],
          notes: [],
        },
        articlesFetched: 2,
        relationshipsUpdated: 1,
        refreshedAt: "2026-03-01T11:00:00.000Z",
        news: emptyNews,
      },
    }));

    const result = await refreshInstrumentNews("mint-1", { limit: 10 }, fetcher as typeof fetch);

    expect(result.news).toEqual(emptyNews);
    expect(fetcher).toHaveBeenCalledWith("/api/instruments/mint-1/news", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ limit: 10 }),
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
    }));
    await expect(refreshInstrumentNews(
      "mint-1",
      {},
      vi.fn(async () => mockResponse({ data: { news: emptyNews } })) as typeof fetch,
    )).rejects.toThrow("refresh response did not match");
  });

  it("surfaces public provider errors and network failures without leaking request data", async () => {
    await expect(fetchInstrumentNews(
      "mint-1",
      {},
      vi.fn(async () => mockResponse({
        error: { code: "NEWS_RATE_LIMITED", message: "The news provider rate limit has been reached." },
      }, 429)) as typeof fetch,
    )).rejects.toThrow("rate limit");
    await expect(fetchInstrumentNews(
      "mint-1",
      {},
      vi.fn(async () => { throw new Error("network failure"); }) as typeof fetch,
    )).rejects.toThrow("Check your connection");
  });
});
