import { describe, expect, it } from "vitest";
import { newsArticleSchema, newsSearchRequestSchema } from "./schema";

function validArticle() {
  return {
    title: "Company publishes annual results",
    summary: "A short provider-supplied summary.",
    publisher: { name: "Example Publisher", url: "https://publisher.example.com" },
    originalUrl: "https://publisher.example.com/article/1?utm_source=feed",
    author: "A. Writer",
    publishedAt: "2026-01-15T09:30:00.000Z",
    updatedAt: "2026-01-15T10:00:00+00:00",
    relatedInstruments: [
      { instrumentId: "mint-1", symbol: "tcs", companyName: "Tata Consultancy Services", market: "nse", region: "IN" as const },
      { instrumentId: null, symbol: "AAPL", market: "NASDAQ", region: "US" as const },
    ],
    regions: ["IN", "US"] as const,
    language: "en-IN",
    provenance: {
      providerId: "example-news",
      origin: "real" as const,
      retrievedAt: "2026-01-15T10:05:00.000Z",
    },
  };
}

describe("news article schema", () => {
  it("validates source, multi-market instruments, and separate publication and retrieval times", () => {
    const parsed = newsArticleSchema.parse(validArticle());

    expect(parsed.relatedInstruments.map((instrument) => instrument.symbol)).toEqual(["TCS", "AAPL"]);
    expect(parsed.relatedInstruments[0].companyName).toBe("Tata Consultancy Services");
    expect(parsed.originalUrl).toContain("utm_source=feed");
    expect(parsed.publishedAt).not.toBe(parsed.provenance.retrievedAt);
    expect(parsed.publisher.name).toBe("Example Publisher");
  });

  it("represents missing metadata explicitly without inventing publication information", () => {
    const incomplete: Record<string, unknown> = validArticle();
    for (const field of ["summary", "author", "publishedAt", "updatedAt", "language", "relatedInstruments"]) {
      delete incomplete[field];
    }
    const parsed = newsArticleSchema.parse(incomplete);

    expect(parsed).toMatchObject({
      summary: null,
      author: null,
      publishedAt: null,
      updatedAt: null,
      language: null,
      relatedInstruments: [],
    });
  });

  it.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "https://user:password@publisher.example.com/article/1",
  ])("rejects unsafe article URL %s", (originalUrl) => {
    expect(newsArticleSchema.safeParse({ ...validArticle(), originalUrl }).success).toBe(false);
  });

  it.each([
    "2026-02-30T09:30:00.000Z",
    "yesterday",
  ])("rejects invalid publication timestamp %s", (publishedAt) => {
    expect(newsArticleSchema.safeParse({ ...validArticle(), publishedAt }).success).toBe(false);
  });

  it("rejects updated times before publication and untrusted unknown fields", () => {
    expect(newsArticleSchema.safeParse({
      ...validArticle(),
      updatedAt: "2026-01-14T09:30:00.000Z",
    }).success).toBe(false);
    expect(newsArticleSchema.safeParse({ ...validArticle(), fullText: "article body" }).success).toBe(false);
  });

  it("requires valid publisher attribution and provider retrieval provenance", () => {
    expect(newsArticleSchema.safeParse({
      ...validArticle(),
      publisher: { name: " ", url: null },
    }).success).toBe(false);
    expect(newsArticleSchema.safeParse({
      ...validArticle(),
      provenance: { providerId: " ", origin: "real", retrievedAt: "invalid" },
    }).success).toBe(false);
  });

  it("bounds short descriptions and checks related-instrument market context", () => {
    expect(newsArticleSchema.safeParse({
      ...validArticle(),
      summary: "s".repeat(501),
    }).success).toBe(false);
    expect(newsArticleSchema.safeParse({
      ...validArticle(),
      regions: ["IN"],
    }).success).toBe(false);
  });

  it("validates news search ranges and prevents instruments outside selected regions", () => {
    const base = { regions: ["IN"], instruments: [], limit: 10 };
    expect(newsSearchRequestSchema.safeParse({
      ...base,
      publishedAfter: "2026-02-01T00:00:00Z",
      publishedBefore: "2026-01-01T00:00:00Z",
    }).success).toBe(false);
    expect(newsSearchRequestSchema.safeParse({
      ...base,
      instruments: [{ instrumentId: null, symbol: "AAPL", market: "NASDAQ", region: "US" }],
    }).success).toBe(false);
  });

  it("accepts explicit search-match status without implying verified company relevance", () => {
    const parsed = newsArticleSchema.parse({ ...validArticle(), matchStatus: "search-matched" });
    expect(parsed.matchStatus).toBe("search-matched");
  });
});
