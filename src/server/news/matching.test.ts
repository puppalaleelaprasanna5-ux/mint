import { describe, expect, it } from "vitest";
import { newsArticleSchema, type NewsArticle } from "@/lib/news/schema";
import { matchNewsArticleToInstruments, type NewsMatchingInstrument } from "./matching";

const instrument = (
  symbol: string,
  companyName?: string,
  market = "NASDAQ",
  region: "IN" | "US" = "US",
  extra: Partial<NewsMatchingInstrument> = {},
): NewsMatchingInstrument => ({
  instrumentId: `id-${region}-${market}-${symbol}`,
  symbol,
  ...(companyName ? { companyName } : {}),
  market,
  region,
  ...extra,
});

const article = (overrides: Partial<NewsArticle> = {}): NewsArticle => newsArticleSchema.parse({
  title: "Market update",
  summary: null,
  publisher: { name: "Example Publisher", url: "https://publisher.example.com" },
  originalUrl: "https://publisher.example.com/news/1",
  author: null,
  publishedAt: null,
  updatedAt: null,
  relatedInstruments: [],
  regions: ["US"],
  language: "en",
  provenance: {
    providerId: "example-news",
    origin: "real",
    retrievedAt: "2026-11-29T12:00:00.000Z",
  },
  ...overrides,
});

describe("matchNewsArticleToInstruments", () => {
  it("recognizes exact company names with case and punctuation differences", () => {
    const story = article({ title: "RELIANCE INDUSTRIES: New investment announced", regions: ["IN"] });
    const results = matchNewsArticleToInstruments(story, [
      instrument("RELIANCE", "Reliance Industries", "NSE", "IN"),
      instrument("TCS", "Tata Consultancy Services", "NSE", "IN"),
    ]);

    expect(results.map((result) => result.classification)).toEqual(["exact-name", "unmatched"]);
    expect(results[0].article).toBe(story);
    expect(results[0].article.provenance).toBe(story.provenance);
  });

  it("recognizes case-insensitive exact ticker matches with word boundaries", () => {
    const story = article({ title: "tcs shares rose after earnings", regions: ["IN"] });
    const [match] = matchNewsArticleToInstruments(story, [
      instrument("TCS", "Tata Consultancy Services", "NSE", "IN"),
    ]);
    const [falsePositive] = matchNewsArticleToInstruments(
      article({ title: "ATCS announces a product launch", regions: ["IN"] }),
      [instrument("TCS", "Tata Consultancy Services", "NSE", "IN")],
    );

    expect(match.classification).toBe("exact-symbol");
    expect(match.evidence).toContainEqual({ type: "exact-symbol", term: "TCS" });
    expect(falsePositive.classification).toBe("unmatched");
  });

  it("uses supplied aliases only when they identify a single candidate", () => {
    const story = article({ title: "Facebook shares moved higher" });
    const [match] = matchNewsArticleToInstruments(story, [
      instrument("META", "Meta Platforms", "NASDAQ", "US", { aliases: ["Facebook", "FB"] }),
    ]);

    expect(match.classification).toBe("alias-match");
    expect(match.evidence).toContainEqual({ type: "alias-match", term: "Facebook" });
  });

  it("marks common-word and short symbols ambiguous rather than treating ordinary prose as a match", () => {
    const [short] = matchNewsArticleToInstruments(
      article({ title: "Shares are on the move today" }),
      [instrument("ON", "ON Semiconductor")],
    );
    const [commonWord] = matchNewsArticleToInstruments(
      article({ title: "CAT sales grew this quarter" }),
      [instrument("CAT", "Caterpillar")],
    );

    expect(short.classification).toBe("ambiguous");
    expect(commonWord.classification).toBe("ambiguous");
  });

  it("treats common one-word company names as ambiguous without corroborating evidence", () => {
    const [match] = matchNewsArticleToInstruments(
      article({ title: "Apple harvest outlook improves" }),
      [instrument("AAPL", "Apple")],
    );

    expect(match.classification).toBe("ambiguous");
    expect(match.evidence).toContainEqual({ type: "exact-name", term: "Apple" });
  });

  it("marks a ticker shared by multiple candidates ambiguous", () => {
    const story = article({ title: "ABC shares jump on earnings" });
    const results = matchNewsArticleToInstruments(story, [
      instrument("ABC", "Alpha Beta Corp", "NYSE", "US"),
      instrument("ABC", "Another Business Company", "NASDAQ", "US"),
    ]);

    expect(results.map((result) => result.classification)).toEqual(["ambiguous", "ambiguous"]);
  });

  it("returns unmatched when names or symbols are absent from article text", () => {
    const story = article({ title: "Global markets close mixed", summary: null, regions: ["IN"] });
    const [match] = matchNewsArticleToInstruments(story, [
      instrument("TCS", undefined, "NSE", "IN"),
    ]);

    expect(match.classification).toBe("unmatched");
    expect(match.evidence).toEqual([]);
  });

  it("uses GNews search metadata only as a weak search-matched classification", () => {
    const target = instrument("AAPL", "Apple", "NASDAQ", "US");
    const story = article({
      title: "Technology stocks see mixed trading",
      matchStatus: "search-matched",
      relatedInstruments: [target],
    });
    const [match] = matchNewsArticleToInstruments(story, [target]);

    expect(match.classification).toBe("search-matched");
    expect(match.evidence).toContainEqual({ type: "search-matched", term: "example-news" });
  });

  it("does not apply provider search metadata to a different instrument", () => {
    const apple = instrument("AAPL", "Apple", "NASDAQ", "US");
    const microsoft = instrument("MSFT", "Microsoft", "NASDAQ", "US");
    const story = article({
      title: "Technology stocks see mixed trading",
      matchStatus: "search-matched",
      relatedInstruments: [apple],
    });
    const results = matchNewsArticleToInstruments(story, [apple, microsoft]);

    expect(results.map((result) => result.classification)).toEqual(["search-matched", "unmatched"]);
  });

  it("deduplicates repeated evidence and duplicate candidates while retaining stronger article evidence", () => {
    const target = instrument("TCS", "Tata Consultancy Services", "NSE", "IN");
    const story = article({
      title: "Tata Consultancy Services (TCS) reports growth",
      summary: "Tata Consultancy Services reported results for TCS.",
      matchStatus: "search-matched",
      relatedInstruments: [target],
      regions: ["IN"],
    });
    const results = matchNewsArticleToInstruments(story, [target, { ...target }]);

    expect(results).toHaveLength(1);
    expect(results[0].classification).toBe("exact-name");
    expect(results[0].evidence).toEqual([
      { type: "exact-name", term: "Tata Consultancy Services" },
      { type: "exact-symbol", term: "TCS" },
      { type: "search-matched", term: "example-news" },
    ]);
    expect(results[0].article).toBe(story);
  });

  it("marks conflicting duplicate instrument metadata ambiguous when it matches", () => {
    const first = instrument("TCS", "Tata Consultancy Services", "NSE", "IN");
    const conflicting = { ...first, companyName: "Different Company" };
    const story = article({
      title: "Tata Consultancy Services reports results",
      regions: ["IN"],
    });
    const [match] = matchNewsArticleToInstruments(story, [first, conflicting]);

    expect(match.classification).toBe("ambiguous");
  });

  it("marks colliding aliases ambiguous", () => {
    const story = article({ title: "Facebook shares moved higher" });
    const results = matchNewsArticleToInstruments(story, [
      instrument("META", "Meta Platforms", "NASDAQ", "US", { aliases: ["Facebook"] }),
      instrument("FB", "First Bank", "NYSE", "US", { aliases: ["Facebook"] }),
    ]);

    expect(results.map((result) => result.classification)).toEqual(["ambiguous", "ambiguous"]);
  });

  it("does not match an instrument from a different article market region", () => {
    const story = article({ title: "Microsoft reports earnings", regions: ["US"] });
    const results = matchNewsArticleToInstruments(story, [
      instrument("MSFT", "Microsoft", "NASDAQ", "US"),
      instrument("MSFT", "Microsoft", "NSE", "IN"),
    ]);

    expect(results.map((result) => result.classification)).toEqual(["exact-name", "unmatched"]);
  });
});
