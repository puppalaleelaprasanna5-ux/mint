import { afterEach, describe, expect, it, vi } from "vitest";
import { newsArticleSchema, type NewsArticle } from "@/lib/news/schema";
import type { VerifiedNewsArticleContext } from "@/lib/ai/verified-news-context";
import { matchNewsArticleToInstruments, type NewsArticleInstrumentMatch, type NewsMatchingInstrument } from "@/server/news/matching";
import { AIError, type AIProvider, type GenerateOptions } from "./types";
import { MockAIProvider } from "./providers/mock";
import { GroqProvider } from "./providers/groq";
import { detectNewsFinancialEvents } from "./news-financial-events";

const KEY = "gsk_EVENTTEST1234567890abcdefghijklmnopqrstuvwxyz0123456789";

function article(summary: string | null, title = "Acme Corporation update", extras: Partial<NewsArticle> = {}): NewsArticle {
  return newsArticleSchema.parse({
    title,
    summary,
    publisher: { name: "Example Publisher", url: "https://news.example/publisher" },
    originalUrl: "https://news.example/article/acme",
    author: null,
    publishedAt: "2026-03-15T10:00:00Z",
    updatedAt: null,
    relatedInstruments: [],
    regions: ["US"],
    language: "en",
    provenance: { providerId: "gnews", origin: "real", retrievedAt: "2026-03-15T11:00:00Z" },
    ...extras,
  });
}

function instrument(overrides: Partial<NewsMatchingInstrument> = {}): NewsMatchingInstrument {
  return {
    instrumentId: "acme-us",
    symbol: "ACME",
    companyName: "Acme Corporation",
    market: "NASDAQ",
    region: "US",
    ...overrides,
  };
}

function matchFor(
  inputArticle: NewsArticle = article("The company reported quarterly earnings results."),
  inputInstrument: NewsMatchingInstrument = instrument(),
): NewsArticleInstrumentMatch {
  const [match] = matchNewsArticleToInstruments(inputArticle, [inputInstrument]);
  if (!match) throw new Error("Expected one instrument match");
  return match;
}

function aiProvider(
  response: unknown,
  options: { isMock?: boolean; implementation?: AIProvider["generateFinancialEvents"] } = {},
): AIProvider {
  return {
    id: "test",
    name: "Test AI",
    status: () => ({ id: "test", name: "Test AI", configured: true, missingEnv: [], isMock: options.isMock ?? false, notes: [] }),
    generateStockExplanation: async () => ({}),
    generateFinancialEvents: options.implementation ?? (async () => response),
  };
}

function candidate(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    category: "earnings-results",
    impact: "uncertain",
    confidence: 0.8,
    supportingPhrases: ["quarterly earnings results"],
    eventDate: null,
    ...overrides,
  };
}

function response(...events: Record<string, unknown>[]) {
  return { status: "events-detected", events };
}

function groqCompletion(content: string): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { content }, finish_reason: "stop" }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

afterEach(() => vi.restoreAllMocks());

describe("detectNewsFinancialEvents", () => {
  it.each([
    ["earnings results", "quarterly earnings results announced", "earnings-results", "quarterly earnings results"],
    ["revenue changes", "Revenue increased following new orders.", "revenue-profit-change", "Revenue increased"],
    ["mergers and acquisitions", "Acme agreed to an acquisition", "merger-acquisition", "agreed to an acquisition"],
    ["fundraising", "Acme raised capital for expansion.", "fundraising-investment", "raised capital"],
    ["dividends", "Acme announced a dividend", "dividend-announcement", "announced a dividend"],
    ["stock splits", "Acme announced a stock split", "stock-split", "announced a stock split"],
    ["contracts and partnerships", "Acme signed a major partnership.", "contract-partnership", "signed a major partnership"],
    ["product launches", "Acme launched a new product.", "product-launch", "launched a new product"],
    ["business expansions", "Acme expands into a new market.", "business-expansion", "expands into a new market"],
    ["debt and credit changes", "Acme's credit rating was downgraded.", "debt-credit-change", "credit rating was downgraded"],
    ["layoffs", "Acme announced layoffs.", "layoffs", "announced layoffs"],
    ["operational disruptions", "Acme halted production after an outage.", "operational-disruption", "halted production"],
    ["regulatory actions", "The regulator issued a penalty", "regulatory-action", "regulator issued a penalty"],
    ["legal proceedings", "Acme faces a lawsuit", "legal-proceeding", "faces a lawsuit"],
    ["leadership changes", "Acme appointed a new chief executive", "leadership-change", "appointed a new chief executive"],
    ["other corporate developments", "Acme announced a strategic review.", "other-corporate-development", "announced a strategic review"],
  ] as const)("extracts %s with evidence and the matched instrument", async (_label, summary, category, phrase) => {
    const match = matchFor(article(summary));
    const result = await detectNewsFinancialEvents(aiProvider(response(candidate({
      category,
      supportingPhrases: [phrase],
    }))), match, { now: () => new Date("2026-03-16T00:00:00Z") });

    expect(result.status).toBe("events-detected");
    if (result.status !== "events-detected") return;
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      category,
      title: expect.any(String),
      description: `Article reports: "${phrase}".`,
      supportingPhrases: [phrase],
      eventDate: null,
      affectedInstrument: {
        instrumentId: "acme-us",
        companyName: "Acme Corporation",
        symbol: "ACME",
        market: "NASDAQ",
        region: "US",
      },
    });
    expect(result.article).toBe(match.article);
    expect(result.article.provenance).toEqual(match.article.provenance);
    expect(result.matchingClassification).toBe(match.classification);
    expect(result.generatedAt).toBe("2026-03-16T00:00:00.000Z");
    expect(result.disclaimer).toMatch(/not factual verification/);
  });

  it("supports multiple distinct events in one article", async () => {
    const match = matchFor(article("Acme reported quarterly earnings results and announced a dividend."));
    const result = await detectNewsFinancialEvents(aiProvider(response(
      candidate({
        supportingPhrases: ["quarterly earnings results"],
      }),
      candidate({
        category: "dividend-announcement",
        supportingPhrases: ["announced a dividend"],
      }),
    )), match);
    expect(result.status).toBe("events-detected");
    if (result.status === "events-detected") {
      expect(result.events.map((event) => event.category)).toEqual(["earnings-results", "dividend-announcement"]);
    }
  });

  it.each([
    ["exact symbol", article(null, "ACME announced a dividend"), instrument()],
    ["verified alias", article(null, "Blue Harbor Group announced a dividend"), instrument({ aliases: ["Blue Harbor Group"] })],
  ] as const)("accepts %s matches", async (label, inputArticle, inputInstrument) => {
    const match = matchFor(inputArticle, inputInstrument);
    expect(match.classification).toBe(label === "exact symbol" ? "exact-symbol" : "alias-match");
    const result = await detectNewsFinancialEvents(aiProvider(response(candidate({
      category: "dividend-announcement",
      supportingPhrases: ["announced a dividend"],
    }))), match);
    expect(result.status).toBe("events-detected");
  });

  it("accepts only literal, valid ISO event dates found in the article text", async () => {
    const match = matchFor(article("The acquisition was announced on 2026-03-15."));
    const valid = await detectNewsFinancialEvents(aiProvider(response(candidate({
      category: "merger-acquisition",
      supportingPhrases: ["acquisition was announced on 2026-03-15"],
      eventDate: "2026-03-15",
    }))), match);
    expect(valid.status).toBe("events-detected");
    if (valid.status === "events-detected") expect(valid.events[0]?.eventDate).toBe("2026-03-15");

    const unmentioned = await detectNewsFinancialEvents(aiProvider(response(candidate({
      category: "merger-acquisition",
      supportingPhrases: ["acquisition was announced"],
      eventDate: "2026-03-14",
    }))), match);
    expect(unmentioned).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });

    const publicationTimeOnly = matchFor(article("Acme announced an acquisition.", "Acme Corporation acquisition update"));
    const substituted = await detectNewsFinancialEvents(aiProvider(response(candidate({
      category: "merger-acquisition",
      supportingPhrases: ["announced an acquisition"],
      eventDate: "2026-03-15",
    }))), publicationTimeOnly);
    expect(substituted).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });
  });

  it.each([
    ["malformed date", "2026-3-15", "The acquisition was announced on 2026-3-15."],
    ["impossible date", "2026-02-30", "The acquisition was announced on 2026-02-30."],
  ])("rejects an %s", async (_label, eventDate, summary) => {
    const match = matchFor(article(summary));
    const result = await detectNewsFinancialEvents(aiProvider(response(candidate({
      category: "merger-acquisition",
      supportingPhrases: [summary],
      eventDate,
    }))), match);
    expect(result).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });
  });

  it.each([
    ["confidence above one", candidate({ confidence: 1.01 }), "INVALID_RESPONSE"],
    ["negative confidence", candidate({ confidence: -0.01 }), "INVALID_RESPONSE"],
    ["invalid impact classification", candidate({ impact: "neutral" }), "INVALID_RESPONSE"],
    ["unsupported category", candidate({ category: "dividend-announcement" }), "INVALID_RESPONSE"],
    ["unsupported evidence", candidate({ supportingPhrases: ["invented announcement"] }), "INVALID_RESPONSE"],
    ["model-authored description", candidate({ description: "The company raised an unsupported amount." }), "INVALID_RESPONSE"],
    ["unknown category", candidate({ category: "earnings" }), "INVALID_RESPONSE"],
    ["malformed response", { status: "events-detected", events: [{ title: "Missing fields" }] }, "INVALID_RESPONSE"],
  ])("rejects %s output", async (_label, output, expectedCode) => {
    const result = await detectNewsFinancialEvents(aiProvider(
      output && "status" in output ? output : response(output),
    ), matchFor());
    expect(result).toMatchObject({ status: "error", code: expectedCode });
  });

  it("accepts confidence values at both bounds", async () => {
    for (const confidence of [0, 1]) {
      const result = await detectNewsFinancialEvents(aiProvider(response(candidate({ confidence }))), matchFor());
      expect(result.status).toBe("events-detected");
    }
  });

  it.each(["potentially-positive", "potentially-negative", "mixed", "uncertain"] as const)(
    "supports %s impact classification",
    async (impact) => {
      const result = await detectNewsFinancialEvents(aiProvider(response(candidate({ impact }))), matchFor());
      expect(result.status).toBe("events-detected");
      if (result.status === "events-detected") expect(result.events[0]?.impact).toBe(impact);
    },
  );

  it("rejects model-authored recommendations and price predictions", async () => {
    const result = await detectNewsFinancialEvents(aiProvider(response(candidate({
      description: "You should buy now because the price will rise.",
    }))), matchFor());
    expect(result).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });
  });

  it("returns no-significant-event when the model finds no material event", async () => {
    const result = await detectNewsFinancialEvents(aiProvider({
      status: "no-significant-event",
    }), matchFor(article("Acme shared a routine company update.")));
    expect(result).toMatchObject({ status: "no-significant-event", isMock: false });
  });

  it("returns insufficient evidence for short input without calling AI", async () => {
    const match = matchFor(article(null, "Mint"), instrument({
      instrumentId: "mint",
      symbol: "MINTX",
      companyName: "Mint",
    }));
    expect(match.classification).toBe("exact-name");
    const generate = vi.fn();
    const result = await detectNewsFinancialEvents(aiProvider({}, { implementation: generate }), match);
    expect(result).toMatchObject({ status: "insufficient-evidence", reason: expect.stringMatching(/not contain enough text/) });
    expect(generate).not.toHaveBeenCalled();
  });

  it("preserves an AI insufficient-evidence response", async () => {
    const result = await detectNewsFinancialEvents(aiProvider({
      status: "insufficient-evidence",
    }), matchFor());
    expect(result).toMatchObject({ status: "insufficient-evidence", provider: "Test AI" });
  });

  it.each([
    ["unmatched", article("Unrelated market story.", "Another company reports results")],
    ["ambiguous", article("A manufacturing site reported a shutdown.", "Q reports a shutdown")],
    ["search-matched", article("An unrelated company reports results.", "Market news story", {
      matchStatus: "search-matched",
      relatedInstruments: [{
        instrumentId: "acme-us",
        symbol: "ACME",
        companyName: "Acme Corporation",
        market: "NASDAQ",
        region: "US",
      }],
    })],
  ] as const)("does not analyze %s matches", async (classification, inputArticle) => {
    const candidateInstrument = classification === "ambiguous"
      ? instrument({ symbol: "Q", companyName: "Quantum Manufacturing" })
      : instrument();
    const match = matchFor(inputArticle, candidateInstrument);
    expect(match.classification).toBe(classification);
    const generate = vi.fn();
    const result = await detectNewsFinancialEvents(aiProvider({}, { implementation: generate }), match);
    expect(result.status).toBe("not-analyzed");
    expect(generate).not.toHaveBeenCalled();
  });

  it("returns disabled without a provider and supports deterministic mock output", async () => {
    const match = matchFor();
    expect(await detectNewsFinancialEvents(null, match)).toMatchObject({ status: "disabled" });

    const mock = await detectNewsFinancialEvents(new MockAIProvider(), match);
    expect(mock).toMatchObject({ status: "events-detected", isMock: true, provider: "Mock AI (development)" });
  });

  it("fails safely when the configured provider does not implement event generation", async () => {
    const provider: AIProvider = {
      id: "legacy",
      name: "Legacy provider",
      status: () => ({ id: "legacy", name: "Legacy provider", configured: true, missingEnv: [], isMock: false, notes: [] }),
      generateStockExplanation: async () => ({}),
    };
    const result = await detectNewsFinancialEvents(provider, matchFor());
    expect(result).toMatchObject({ status: "error", code: "PROVIDER_ERROR" });
  });

  it.each([
    ["invalid", "INVALID_RESPONSE"],
    ["unsafe", "INVALID_RESPONSE"],
    ["error", "PROVIDER_ERROR"],
  ] as const)("handles mock provider mode %s", async (mode, code) => {
    const result = await detectNewsFinancialEvents(new MockAIProvider(mode), matchFor());
    expect(result).toMatchObject({ status: "error", code });
  });

  it("times out and aborts a hanging provider", async () => {
    let aborted = false;
    const provider = aiProvider({}, {
      implementation: (_context: VerifiedNewsArticleContext, { signal }: GenerateOptions) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new AIError("TIMEOUT", "aborted"));
          }, { once: true });
        }),
    });
    const result = await detectNewsFinancialEvents(provider, matchFor(), { timeoutMs: 20 });
    expect(result).toMatchObject({ status: "error", code: "TIMEOUT" });
    expect(aborted).toBe(true);
  });

  it("does not pass publisher, URL, or provenance to the AI and keeps the original article", async () => {
    const match = matchFor();
    const original = structuredClone(match);
    const generate = vi.fn(async (context: VerifiedNewsArticleContext) => {
      expect(context).toEqual({
        title: match.article.title,
        description: match.article.summary,
        instrument: {
          companyName: "Acme Corporation",
          symbol: "ACME",
          market: "NASDAQ",
          region: "US",
        },
        matchingClassification: "exact-name",
      });
      return response(candidate());
    });
    const result = await detectNewsFinancialEvents(aiProvider({}, { implementation: generate }), match);
    expect(result.status).toBe("events-detected");
    expect(JSON.stringify(generate.mock.calls[0]?.[0])).not.toMatch(/publisher|originalUrl|provenance|retrievedAt/);
    expect(match).toEqual(original);
    expect(result.article).toBe(match.article);
  });
});

describe("Groq financial-event transport", () => {
  it("uses mocked HTTP and excludes publisher metadata and credentials from the prompt", async () => {
    const fetch = vi.fn(async () => groqCompletion(JSON.stringify(response(candidate()))));
    const provider = new GroqProvider({ apiKey: KEY, fetch });
    const result = await detectNewsFinancialEvents(provider, matchFor());
    expect(result.status).toBe("events-detected");

    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(init.headers).toEqual({ "Content-Type": "application/json", Authorization: `Bearer ${KEY}` });
    const body = JSON.parse(init.body as string);
    const userPrompt = body.messages[1].content as string;
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(userPrompt).toContain("quarterly earnings results");
    expect(userPrompt).not.toMatch(/originalUrl|publisher|provenance|retrievedAt/);
    expect(init.body).not.toContain(KEY);
  });

  it("handles malformed Groq output, timeouts, and provider failures without leaking credentials", async () => {
    const malformedProvider = new GroqProvider({
      apiKey: KEY,
      fetch: async () => groqCompletion("not JSON"),
    });
    const malformed = await detectNewsFinancialEvents(malformedProvider, matchFor());
    expect(malformed).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });
    expect(JSON.stringify(malformed)).not.toContain(KEY);

    const timeoutProvider = new GroqProvider({
      apiKey: KEY,
      fetch: async () => { throw new DOMException("request timed out", "TimeoutError"); },
    });
    const timeout = await detectNewsFinancialEvents(timeoutProvider, matchFor());
    expect(timeout).toMatchObject({ status: "error", code: "TIMEOUT" });
    expect(JSON.stringify(timeout)).not.toContain(KEY);

    const failedProvider = new GroqProvider({
      apiKey: KEY,
      fetch: async () => new Response(JSON.stringify({
        error: { type: "api_error", message: `provider failure ${KEY}` },
      }), { status: 503 }),
    });
    const failure = await detectNewsFinancialEvents(failedProvider, matchFor());
    expect(failure).toMatchObject({ status: "error", code: "PROVIDER_ERROR" });
    expect(JSON.stringify(failure)).not.toContain(KEY);
  });
});
