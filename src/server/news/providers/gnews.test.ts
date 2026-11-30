import { describe, expect, it, vi } from "vitest";
import type { NewsSearchRequest } from "@/lib/news/schema";
import { NewsProviderError, validateNewsProviderArticles } from "../provider";
import { GNEWS_FREE_DAILY_REQUEST_LIMIT, GNewsProvider } from "./gnews";

const NOW = new Date("2026-11-29T14:00:00.000Z");
const instrument = (region: "IN" | "US", companyName: string): NewsSearchRequest["instruments"][number] => ({
  instrumentId: `mint-${companyName.toLowerCase().replace(/\s+/g, "-")}`,
  symbol: region === "IN" ? "RELIANCE" : "AAPL",
  companyName,
  market: region === "IN" ? "NSE" : "NASDAQ",
  region,
});
const request = (region: "IN" | "US" = "US", over: Partial<NewsSearchRequest> = {}): NewsSearchRequest => ({
  regions: [region],
  instruments: [instrument(region, region === "IN" ? "Reliance Industries" : "Apple Inc.")],
  publishedAfter: null,
  publishedBefore: null,
  limit: 20,
  ...over,
});
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const article = (over: Record<string, unknown> = {}) => ({
  title: "Company announces quarterly results",
  description: "The company reported its quarterly results.",
  content: "This full article text must not be stored.",
  url: "https://publisher.example.com/story/1?utm_source=gnews",
  publishedAt: "2026-11-29T01:00:00.000Z",
  language: "en",
  source: { name: "Example Publisher", url: "https://publisher.example.com", country: "us" },
  ...over,
});
const providerFor = (fetch: ReturnType<typeof vi.fn>, now = NOW) =>
  new GNewsProvider({
    apiKey: "test-secret-key",
    fetch: fetch as never,
    now: () => now,
  });

describe("GNewsProvider", () => {
  it("reports server-side configuration without exposing credentials", () => {
    expect(new GNewsProvider().status()).toMatchObject({
      id: "gnews",
      origin: "real",
      configured: false,
      missingEnv: ["GNEWS_API_KEY"],
    });
    const configured = new GNewsProvider({ apiKey: "private-token" });
    expect(configured.status().configured).toBe(true);
    expect(JSON.stringify(configured.status())).not.toContain("private-token");
  });

  it.each([
    ["IN" as const, "Reliance Industries", "RELIANCE"],
    ["US" as const, "Apple Inc.", "AAPL"],
  ])("searches %s company name and symbol without treating publisher country as instrument region", async (region, name, symbol) => {
    const fetch = vi.fn(async (input: string) => {
      expect(new URL(input).searchParams.get("apikey")).toBe("test-secret-key");
      return response({ articles: [article()] });
    });
    const provider = providerFor(fetch);
    const results = await provider.fetchArticles(request(region, {
      instruments: [instrument(region, name)],
    }), { signal: new AbortController().signal });

    const [url] = fetch.mock.calls[0] as [string];
    const parsedUrl = new URL(url);
    expect(parsedUrl.pathname).toBe("/api/v4/search");
    expect(parsedUrl.searchParams.get("q")).toContain(name);
    expect(parsedUrl.searchParams.get("q")).toContain(symbol);
    expect(parsedUrl.searchParams.has("country")).toBe(false);
    expect(parsedUrl.searchParams.get("max")).toBe("10");
    expect(parsedUrl.searchParams.get("truncate")).toBe("content");
    expect(parsedUrl.searchParams.get("to")).toBe("2026-11-29T02:00:00.000Z");
    expect(parsedUrl.searchParams.get("from")).toBe("2026-10-30T14:00:00.000Z");
    expect(results[0]).toMatchObject({
      title: "Company announces quarterly results",
      summary: "The company reported its quarterly results.",
      publisher: { name: "Example Publisher", url: "https://publisher.example.com" },
      originalUrl: "https://publisher.example.com/story/1?utm_source=gnews",
      publishedAt: "2026-11-29T01:00:00.000Z",
      updatedAt: null,
      matchStatus: "search-matched",
      regions: [region],
      relatedInstruments: [{ symbol, companyName: name }],
      provenance: { providerId: "gnews", origin: "real", retrievedAt: NOW.toISOString() },
    });
    expect(results[0]).not.toHaveProperty("content");
    expect(validateNewsProviderArticles(provider, results)).toEqual(results);
  });

  it("preserves missing optional metadata as null and never invents publication time", async () => {
    const fetch = vi.fn(async () => response({
      articles: [article({
        description: null,
        publishedAt: null,
        language: null,
        source: { name: "Example Publisher" },
      })],
    }));
    const results = await providerFor(fetch).fetchArticles(request("IN"), {
      signal: new AbortController().signal,
    });

    expect(results[0]).toMatchObject({
      summary: null,
      publishedAt: null,
      updatedAt: null,
      language: null,
      publisher: { name: "Example Publisher", url: null },
      provenance: { retrievedAt: NOW.toISOString() },
    });
  });

  it("deduplicates duplicate URLs while retaining the original publisher URL", async () => {
    const fetch = vi.fn(async () => response({
      articles: [
        article(),
        article({
          title: "Duplicate provider copy",
          url: "https://publisher.example.com/story/1?utm_medium=email",
        }),
      ],
    }));
    const results = await providerFor(fetch).fetchArticles(request(), {
      signal: new AbortController().signal,
    });

    expect(results).toHaveLength(1);
    expect(results[0].originalUrl).toContain("utm_source=gnews");
  });

  it.each([
    null,
    { data: [] },
    { articles: [null] },
    { articles: [{ title: "Missing URL", source: { name: "Publisher" } }] },
    { articles: [article({ publishedAt: "not-a-date" })] },
  ])("rejects malformed GNews response %#", async (body) => {
    const fetch = vi.fn(async () => response(body));
    await expect(providerFor(fetch).fetchArticles(request(), {
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ kind: "INVALID_RESPONSE" });
  });

  it("maps authentication failures and rate limits without echoing response details or credentials", async () => {
    const key = "do-not-leak-this-key";
    const unauthorized = new GNewsProvider({
      apiKey: key,
      fetch: vi.fn(async () => response({ errors: [`invalid key ${key}`] }, 401)) as never,
      now: () => NOW,
    });
    const authError = await unauthorized.fetchArticles(request(), {
      signal: new AbortController().signal,
    }).catch((error: unknown) => error);
    expect(authError).toMatchObject({ kind: "UNAUTHORIZED" });
    expect((authError as Error).message).not.toContain(key);

    const rateLimited = new GNewsProvider({
      apiKey: key,
      fetch: vi.fn(async () => response({ message: "daily quota exceeded" }, 403)) as never,
      now: () => new Date("2026-11-30T14:00:00.000Z"),
    });
    await expect(rateLimited.fetchArticles(request(), { signal: new AbortController().signal }))
      .rejects.toMatchObject({ kind: "RATE_LIMITED" });

    const http429 = new GNewsProvider({
      apiKey: key,
      fetch: vi.fn(async () => response({}, 429)) as never,
      now: () => new Date("2026-12-01T14:00:00.000Z"),
    });
    await expect(http429.fetchArticles(request(), { signal: new AbortController().signal }))
      .rejects.toMatchObject({ kind: "RATE_LIMITED" });
  });

  it("maps provider outages without returning the credential-bearing request URL", async () => {
    const key = "outage-secret";
    let requestUrl = "";
    const provider = new GNewsProvider({
      apiKey: key,
      fetch: vi.fn(async (input: string) => {
        requestUrl = input;
        return response({ message: input }, 503);
      }) as never,
      now: () => new Date("2026-12-04T14:00:00.000Z"),
    });
    const error = await provider.fetchArticles(request(), { signal: new AbortController().signal })
      .catch((reason: unknown) => reason);

    expect(error).toMatchObject({ kind: "PROVIDER_ERROR" });
    expect((error as Error).message).not.toContain(key);
    expect((error as Error).message).not.toContain(requestUrl);
  });

  it("handles timeouts, caller aborts, and network failures explicitly", async () => {
    const timeout = new GNewsProvider({
      apiKey: "timeout-test",
      fetch: vi.fn(async () => { throw new DOMException("timeout", "TimeoutError"); }) as never,
      now: () => new Date("2026-12-02T14:00:00.000Z"),
    });
    await expect(timeout.fetchArticles(request(), { signal: new AbortController().signal }))
      .rejects.toMatchObject({ kind: "TIMEOUT" });

    const aborted = new AbortController();
    aborted.abort();
    const fetch = vi.fn();
    await expect(new GNewsProvider({ apiKey: "abort-test", fetch: fetch as never })
      .fetchArticles(request(), { signal: aborted.signal })).rejects.toMatchObject({ kind: "ABORTED" });
    expect(fetch).not.toHaveBeenCalled();

    const network = new GNewsProvider({
      apiKey: "network-test",
      fetch: vi.fn(async () => { throw new Error("offline"); }) as never,
      now: () => new Date("2026-12-03T14:00:00.000Z"),
    });
    const error = await network.fetchArticles(request(), { signal: new AbortController().signal })
      .catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(NewsProviderError);
    expect(error).toMatchObject({ kind: "NETWORK" });
    expect((error as Error).message).not.toContain("network-test");
  });

  it("enforces the 30-day lookback and 12-hour freshness window", async () => {
    const fetch = vi.fn(async () => response({ articles: [] }));
    const provider = providerFor(fetch);
    await expect(provider.fetchArticles(request("US", {
      publishedAfter: "2026-10-29T13:59:59.999Z",
    }), { signal: new AbortController().signal })).rejects.toMatchObject({ kind: "INVALID_REQUEST" });

    const recent = await provider.fetchArticles(request("US", {
      publishedAfter: "2026-11-29T03:00:00.000Z",
    }), { signal: new AbortController().signal });
    expect(recent).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects mixed-region, empty, and oversized text searches", async () => {
    const provider = new GNewsProvider({ apiKey: "invalid-request-test", fetch: vi.fn() as never });
    expect(provider.supports(request("IN", {
      regions: ["IN", "US"],
      instruments: [instrument("IN", "Reliance Industries"), instrument("US", "Apple Inc.")],
    }))).toBe(false);
    expect(provider.supports(request("US", { instruments: [] }))).toBe(false);
    expect(provider.supports(request("US", { instruments: [instrument("US", "x".repeat(190))] }))).toBe(false);
    await expect(provider.fetchArticles(request("IN", {
      regions: ["IN", "US"],
      instruments: [instrument("IN", "Reliance Industries"), instrument("US", "Apple Inc.")],
    }), { signal: new AbortController().signal })).rejects.toMatchObject({ kind: "INVALID_REQUEST" });
  });

  it("stops after the free tier's 100 daily requests within this server process", async () => {
    const now = new Date("2026-12-20T14:00:00.000Z");
    const fetch = vi.fn(async () => response({ articles: [] }));
    const provider = new GNewsProvider({ apiKey: "daily-limit-test", fetch: fetch as never, now: () => now });
    for (let index = 0; index < GNEWS_FREE_DAILY_REQUEST_LIMIT; index++) {
      await provider.fetchArticles(request(), { signal: new AbortController().signal });
    }
    await expect(provider.fetchArticles(request(), { signal: new AbortController().signal }))
      .rejects.toMatchObject({ kind: "RATE_LIMITED" });
    expect(fetch).toHaveBeenCalledTimes(GNEWS_FREE_DAILY_REQUEST_LIMIT);
  });
});
