import { describe, expect, it } from "vitest";
import { canonicalizeNewsUrl, deduplicateNewsArticles, newsArticleFingerprint } from "./dedupe";
import { newsArticleSchema, type NewsArticle } from "@/lib/news/schema";

function article(overrides: Partial<NewsArticle> = {}): NewsArticle {
  return newsArticleSchema.parse({
    title: "Example company announces results",
    summary: "Revenue increased during the reported period.",
    publisher: { name: "First Publisher", url: null },
    originalUrl: "https://news.example.com/story/one?utm_source=feed&id=7",
    author: null,
    publishedAt: "2026-01-15T09:30:00.000Z",
    updatedAt: null,
    relatedInstruments: [],
    regions: ["IN"],
    language: null,
    provenance: {
      providerId: "provider-one",
      origin: "real",
      retrievedAt: "2026-01-15T10:00:00.000Z",
    },
    ...overrides,
  });
}

describe("news deduplication", () => {
  it("canonicalizes tracking parameters without changing the original URL", () => {
    const original = article();
    const duplicateUrl = "https://news.example.com/story/one/?id=7&fbclid=tracking";

    expect(canonicalizeNewsUrl(original.originalUrl)).toBe(canonicalizeNewsUrl(duplicateUrl));
    expect(deduplicateNewsArticles([original, article({
      originalUrl: duplicateUrl,
      title: "Different title from a URL duplicate",
      summary: "A separate summary.",
    })])).toEqual([original]);
    expect(original.originalUrl).toContain("utm_source=feed");
  });

  it("deduplicates equivalent normalized content across source URLs and preserves the first attribution", () => {
    const first = article();
    const syndicated = article({
      title: "  EXAMPLE company announces results ",
      summary: "Revenue increased during the reported period!",
      publisher: { name: "Second Publisher", url: "https://second.example.com" },
      originalUrl: "https://second.example.com/story/two",
      provenance: {
        providerId: "provider-two",
        origin: "real",
        retrievedAt: "2026-01-15T10:10:00.000Z",
      },
    });

    expect(newsArticleFingerprint(first)).toBe(newsArticleFingerprint(syndicated));
    expect(deduplicateNewsArticles([first, syndicated])).toEqual([first]);
  });

  it("keeps articles with materially different summaries and does not mutate input", () => {
    const first = article();
    const different = article({
      originalUrl: "https://news.example.com/story/two",
      summary: "The company reported a loss for the period.",
    });
    const input = [first, different];

    expect(deduplicateNewsArticles(input)).toEqual(input);
    expect(input).toHaveLength(2);
  });

  it("does not fingerprint missing-summary headlines across different publishers as duplicates", () => {
    const first = article({ summary: null });
    const otherPublisher = article({
      summary: null,
      publisher: { name: "Other Publisher", url: null },
      originalUrl: "https://other.example.com/story",
    });

    expect(deduplicateNewsArticles([first, otherPublisher])).toHaveLength(2);
  });
});
