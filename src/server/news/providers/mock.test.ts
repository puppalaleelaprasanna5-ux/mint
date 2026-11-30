import { describe, expect, it } from "vitest";
import { MockNewsProvider } from "./mock";
import { NewsProviderError, validateNewsProviderArticles } from "../provider";
import type { NewsSearchRequest } from "@/lib/news/schema";

const request = (regions: NewsSearchRequest["regions"], instruments: NewsSearchRequest["instruments"] = []): NewsSearchRequest => ({
  regions,
  instruments,
  publishedAfter: null,
  publishedBefore: null,
  limit: 20,
});

describe("MockNewsProvider", () => {
  it("returns deterministic mock-provenance articles for US and Indian markets", async () => {
    const provider = new MockNewsProvider();
    const signal = new AbortController().signal;
    const first = await provider.fetchArticles(request(["IN", "US"]), { signal });
    const second = await provider.fetchArticles(request(["IN", "US"]), { signal });

    expect(provider.status()).toMatchObject({ origin: "mock", regions: ["IN", "US"], configured: true });
    expect(first).toEqual(second);
    expect(first).toHaveLength(2);
    expect(first.every((article) => article.provenance.origin === "mock")).toBe(true);
    expect(first.every((article) => article.provenance.retrievedAt === "2026-01-15T12:00:00.000Z")).toBe(true);
    expect(first.some((article) => article.publishedAt === null)).toBe(true);
    expect(validateNewsProviderArticles(provider, first)).toEqual(first);
  });

  it("filters by multiple region-specific instrument symbols", async () => {
    const provider = new MockNewsProvider();
    const articles = await provider.fetchArticles(request(["IN", "US"], [
      { instrumentId: null, symbol: "RELIANCE", market: "NSE", region: "IN" },
      { instrumentId: null, symbol: "AAPL", market: "NASDAQ", region: "US" },
    ]), { signal: new AbortController().signal });

    expect(articles.map((article) => article.relatedInstruments[0].symbol)).toEqual(["RELIANCE", "AAPL"]);
  });

  it("does not invent a publication time for an article whose date is unknown", async () => {
    const provider = new MockNewsProvider();
    const articles = await provider.fetchArticles({
      ...request(["US"]),
      publishedAfter: "2026-02-01T00:00:00.000Z",
    }, { signal: new AbortController().signal });

    expect(articles).toHaveLength(1);
    expect(articles[0].publishedAt).toBeNull();
    expect(articles[0].provenance.retrievedAt).toBe("2026-01-15T12:00:00.000Z");
  });

  it("rejects provider output that mislabels its mock origin or identity", () => {
    const provider = new MockNewsProvider();
    const article = {
      title: "Simulated item",
      summary: "This is not real news.",
      publisher: { name: "Mint Simulated News Desk", url: null },
      originalUrl: "https://mint.example.invalid/news/item",
      author: null,
      publishedAt: null,
      updatedAt: null,
      relatedInstruments: [],
      regions: ["IN"],
      language: null,
      provenance: {
        providerId: provider.id,
        origin: "real",
        retrievedAt: "2026-01-15T12:00:00.000Z",
      },
    };

    expect(() => validateNewsProviderArticles(provider, [article])).toThrow(NewsProviderError);
  });

  it("rejects unsupported regions and already-aborted requests", async () => {
    const provider = new MockNewsProvider();
    const aborted = new AbortController();
    aborted.abort();

    await expect(provider.fetchArticles(request(["IN"]), { signal: aborted.signal }))
      .rejects.toMatchObject({ kind: "ABORTED" });
    await expect(provider.fetchArticles(request(["IN", "EU"] as NewsSearchRequest["regions"]), {
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ kind: "INVALID_REQUEST" });
  });
});
