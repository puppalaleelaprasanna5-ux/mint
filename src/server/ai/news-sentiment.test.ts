import { afterEach, describe, expect, it, vi } from "vitest";
import { newsArticleSchema, type NewsArticle } from "@/lib/news/schema";
import type { NewsSentimentExplanationContext } from "@/lib/ai/news-sentiment-context";
import { matchNewsArticleToInstruments, type NewsArticleInstrumentMatch, type NewsMatchingInstrument } from "@/server/news/matching";
import { AIError, type AIProvider, type GenerateOptions } from "./types";
import { MockAIProvider } from "./providers/mock";
import { GroqProvider } from "./providers/groq";
import { analyzeNewsSentiment } from "./news-sentiment";

const KEY = "gsk_TESTKEY1234567890abcdefghijklmnopqrstuvwxyz0123456789";

function article(overrides: Partial<NewsArticle> = {}): NewsArticle {
  return newsArticleSchema.parse({
    title: "Acme Corporation update",
    summary: "The company reported strong revenue growth.",
    publisher: { name: "Example Publisher", url: "https://news.example/publisher" },
    originalUrl: "https://news.example/article/acme",
    author: null,
    publishedAt: "2025-03-01T10:00:00Z",
    updatedAt: null,
    relatedInstruments: [],
    regions: ["US"],
    language: "en",
    provenance: { providerId: "gnews", origin: "real", retrievedAt: "2025-03-01T11:00:00Z" },
    ...overrides,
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
  inputArticle: NewsArticle = article(),
  inputInstrument: NewsMatchingInstrument = instrument(),
): NewsArticleInstrumentMatch {
  const [match] = matchNewsArticleToInstruments(inputArticle, [inputInstrument]);
  if (!match) throw new Error("Expected one instrument match");
  return match;
}

function aiProvider(
  response: unknown,
  options: { isMock?: boolean; implementation?: AIProvider["generateNewsSentiment"] } = {},
): AIProvider {
  return {
    id: "test",
    name: "Test AI",
    status: () => ({ id: "test", name: "Test AI", configured: true, missingEnv: [], isMock: options.isMock ?? false, notes: [] }),
    generateStockExplanation: async () => ({}),
    generateNewsSentiment: options.implementation ?? (async () => response),
  };
}

function analyzedResponse(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    status: "analyzed",
    sentiment: "positive",
    confidence: 0.72,
    explanation: "The wording has a positive tone.",
    supportingPhrases: ["strong revenue growth"],
    affectedAreas: ["revenue"],
    ...overrides,
  };
}

function groqCompletion(content: string): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { content }, finish_reason: "stop" }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

afterEach(() => vi.restoreAllMocks());

describe("analyzeNewsSentiment", () => {
  it.each([
    ["positive", "strong revenue growth", ["revenue"]],
    ["negative", "supply disruptions", ["operations"]],
    ["neutral", "the company announced a routine update", []],
    ["mixed", "sales increased while profits declined", ["revenue", "profitability"]],
  ] as const)("validates %s sentiment and keeps evidence separate", async (sentiment, phrase, areas) => {
    const text = sentiment === "negative"
      ? "The company reported supply disruptions at a factory."
      : sentiment === "neutral"
        ? "The company announced a routine update."
        : sentiment === "mixed"
          ? "Sales increased while profits declined."
          : "The company reported strong revenue growth.";
    const match = matchFor(article({ summary: text }));
    const response = analyzedResponse({
      sentiment,
      confidence: 0.5,
      supportingPhrases: [phrase],
      affectedAreas: [...areas],
    });
    const result = await analyzeNewsSentiment(aiProvider(response), match, {
      now: () => new Date("2025-03-02T00:00:00Z"),
    });

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.interpretation).toMatchObject({
      kind: "ai_interpretation",
      status: "analyzed",
      sentiment,
      confidence: 0.5,
      supportingPhrases: [phrase],
      affectedAreas: [...areas],
    });
    expect(result.article).toBe(match.article);
    expect(result.article.provenance).toEqual(match.article.provenance);
    expect(result.matchingClassification).toBe(match.classification);
    expect(result.generatedAt).toBe("2025-03-02T00:00:00.000Z");
    expect(result.disclaimer).toMatch(/stock-price predictions/);
  });

  it("supports verified alias matches for an Indian instrument", async () => {
    const indiaInstrument = instrument({
      instrumentId: "mint-tcs",
      symbol: "TCS",
      companyName: "Tata Consultancy Services",
      aliases: ["Tata Consultancy"],
      market: "NSE",
      region: "IN",
    });
    const indiaArticle = article({
      title: "Tata Consultancy expands operations",
      summary: "The company increased factory capacity.",
      relatedInstruments: [],
      regions: ["IN"],
    });
    const match = matchFor(indiaArticle, indiaInstrument);
    expect(match.classification).toBe("alias-match");
    const result = await analyzeNewsSentiment(aiProvider(analyzedResponse({
      supportingPhrases: ["increased factory capacity"],
      affectedAreas: ["operations"],
    })), match);
    expect(result.status).toBe("ok");
    expect(result.matchingClassification).toBe("alias-match");
  });

  it("supports an exact ticker-symbol match", async () => {
    const match = matchFor(article({
      title: "ACME reports strong revenue growth",
      summary: "The company expanded sales.",
    }));
    expect(match.classification).toBe("exact-symbol");
    const result = await analyzeNewsSentiment(aiProvider(analyzedResponse({
      supportingPhrases: ["strong revenue growth"],
      affectedAreas: ["revenue"],
    })), match);
    expect(result.status).toBe("ok");
    expect(result.matchingClassification).toBe("exact-symbol");
  });

  it("sends only the article title, short description, and verified instrument context", async () => {
    const match = matchFor();
    const original = structuredClone(match);
    const generate = vi.fn(async (context: NewsSentimentExplanationContext, options: GenerateOptions) => {
      expect(context.title).toBe(match.article.title);
      expect(options.signal).toBeInstanceOf(AbortSignal);
      return analyzedResponse();
    });
    const result = await analyzeNewsSentiment(aiProvider({}, { implementation: generate }), match);

    expect(result.status).toBe("ok");
    expect(generate).toHaveBeenCalledOnce();
    expect(generate.mock.calls[0]?.[0]).toEqual({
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
    expect(JSON.stringify(generate.mock.calls[0]?.[0])).not.toMatch(/publisher|originalUrl|provenance|retrievedAt|author/);
    expect(match).toEqual(original);
  });

  it("uses a title alone when the description is missing", async () => {
    const match = matchFor(article({
      title: "Acme Corporation faces a lawsuit",
      summary: null,
    }));
    const result = await analyzeNewsSentiment(aiProvider(analyzedResponse({
      sentiment: "negative",
      supportingPhrases: ["faces a lawsuit"],
      affectedAreas: ["regulation"],
    })), match);
    expect(result.status).toBe("ok");
    if (result.status === "ok") expect(result.interpretation.supportingPhrases).toEqual(["faces a lawsuit"]);
  });

  it("does not call AI for text that is too short and returns explicit insufficient evidence", async () => {
    const match = matchFor(article({
      title: "Mint",
      summary: null,
    }), instrument({ symbol: "MINTX", companyName: "Mint" }));
    expect(match.classification).toBe("exact-name");
    const generate = vi.fn();
    const result = await analyzeNewsSentiment(aiProvider({}, { implementation: generate }), match);
    expect(result).toMatchObject({
      status: "insufficient-evidence",
      interpretation: null,
      reason: expect.stringMatching(/not contain enough text/),
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it("returns an explicit AI insufficient-evidence result", async () => {
    const response = {
      status: "insufficient-evidence",
      sentiment: null,
      confidence: null,
      explanation: "The supplied text does not support a reliable sentiment reading.",
      supportingPhrases: [],
      affectedAreas: [],
    };
    const result = await analyzeNewsSentiment(aiProvider(response), matchFor());
    expect(result).toMatchObject({
      status: "insufficient-evidence",
      interpretation: { kind: "ai_interpretation", status: "insufficient-evidence", sentiment: null, confidence: null },
    });
  });

  it("applies safety checks to insufficient-evidence explanations too", async () => {
    const response = {
      status: "insufficient-evidence",
      sentiment: null,
      confidence: null,
      explanation: "You should buy this stock.",
      supportingPhrases: [],
      affectedAreas: [],
    };
    const result = await analyzeNewsSentiment(aiProvider(response), matchFor());
    expect(result).toMatchObject({ status: "error", code: "POLICY_VIOLATION" });
  });

  it.each([
    ["unmatched", article({ title: "Unrelated market story", summary: null })],
    ["ambiguous", article({ title: "Q reported a factory shutdown", summary: null })],
    ["search-matched", article({
      title: "Unrelated market story with enough text",
      summary: null,
      matchStatus: "search-matched",
      relatedInstruments: [{
        instrumentId: "acme-us",
        symbol: "ACME",
        companyName: "Acme Corporation",
        market: "NASDAQ",
        region: "US",
      }],
    })],
  ] as const)("does not analyze %s matches", async (expectedClassification, inputArticle) => {
    const candidate = expectedClassification === "ambiguous"
      ? instrument({ symbol: "Q", companyName: "Quantum Manufacturing" })
      : instrument();
    const match = matchFor(inputArticle, candidate);
    expect(match.classification).toBe(expectedClassification);
    const generate = vi.fn();
    const result = await analyzeNewsSentiment(aiProvider({}, { implementation: generate }), match);
    expect(result.status).toBe("not-analyzed");
    expect(generate).not.toHaveBeenCalled();
  });

  it.each([
    ["confidence above one", analyzedResponse({ confidence: 1.01 })],
    ["negative confidence", analyzedResponse({ confidence: -0.01 })],
    ["missing evidence", analyzedResponse({ supportingPhrases: [] })],
    ["unsupported evidence", analyzedResponse({ supportingPhrases: ["invented phrase"] })],
    ["unsupported affected area", analyzedResponse({ affectedAreas: ["regulation"] })],
    ["malformed response", { sentiment: "positive" }],
  ])("rejects %s", async (_label, response) => {
    const result = await analyzeNewsSentiment(aiProvider(response), matchFor());
    expect(result).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });
  });

  it("accepts inclusive confidence bounds", async () => {
    for (const confidence of [0, 1]) {
      const result = await analyzeNewsSentiment(aiProvider(analyzedResponse({ confidence })), matchFor());
      expect(result.status).toBe("ok");
    }
  });

  it.each([
    "You should buy now.",
    "The stock will rise next month.",
    "The company could increase profits next quarter.",
    "The company reported five important developments.",
  ])("withholds unsafe or ungrounded explanation: %s", async (explanation) => {
    const result = await analyzeNewsSentiment(aiProvider(analyzedResponse({ explanation })), matchFor());
    expect(result).toMatchObject({ status: "error", code: "POLICY_VIOLATION" });
    if (result.status === "error") expect(result.reason).not.toContain(explanation);
  });

  it("returns disabled without invoking AI when no provider is configured", async () => {
    const result = await analyzeNewsSentiment(null, matchFor());
    expect(result).toMatchObject({ status: "disabled", interpretation: null });
  });

  it.each([
    ["invalid", "INVALID_RESPONSE"],
    ["unsafe", "POLICY_VIOLATION"],
    ["error", "PROVIDER_ERROR"],
  ] as const)("reuses mock provider mode %s", async (mode, code) => {
    const result = await analyzeNewsSentiment(new MockAIProvider(mode), matchFor());
    expect(result).toMatchObject({ status: "error", code });
  });

  it("times out and aborts a hanging provider", async () => {
    let aborted = false;
    const provider = aiProvider({}, {
      implementation: (_context, { signal }) => new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new AIError("TIMEOUT", "aborted"));
        }, { once: true });
      }),
    });
    const result = await analyzeNewsSentiment(provider, matchFor(), { timeoutMs: 20 });
    expect(result).toMatchObject({ status: "error", code: "TIMEOUT" });
    expect(aborted).toBe(true);
  });

  it("maps provider exceptions to a safe error without leaking internal details", async () => {
    const secret = "internal-host.example:443 secret-token";
    const result = await analyzeNewsSentiment(aiProvider({}, {
      implementation: async () => { throw new Error(secret); },
    }), matchFor());
    expect(result).toMatchObject({ status: "error", code: "PROVIDER_ERROR" });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("does not allow a provider to mutate the article or the validation context", async () => {
    const match = matchFor();
    const before = structuredClone(match);
    const result = await analyzeNewsSentiment(aiProvider({}, {
      implementation: async (context) => {
        context.title = "Injected title";
        context.instrument.symbol = "EVIL";
        return analyzedResponse();
      },
    }), match);
    expect(result.status).toBe("ok");
    expect(match).toEqual(before);
  });

  it("returns safe failure when the selected AI provider lacks sentiment support", async () => {
    const provider: AIProvider = {
      id: "old",
      name: "Existing provider",
      status: () => ({ id: "old", name: "Existing provider", configured: true, missingEnv: [], isMock: false, notes: [] }),
      generateStockExplanation: async () => ({}),
    };
    const result = await analyzeNewsSentiment(provider, matchFor());
    expect(result).toMatchObject({ status: "error", code: "PROVIDER_ERROR" });
  });
});

describe("Groq news sentiment transport", () => {
  it("sends only approved text in JSON mode and never includes credentials in the prompt", async () => {
    const fetch = vi.fn(async () => groqCompletion(JSON.stringify(analyzedResponse())));
    const provider = new GroqProvider({ apiKey: KEY, fetch });
    const result = await analyzeNewsSentiment(provider, matchFor());
    expect(result.status).toBe("ok");

    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(init.headers).toEqual({ "Content-Type": "application/json", Authorization: `Bearer ${KEY}` });
    const requestBody = JSON.parse(init.body as string);
    const userPrompt = requestBody.messages[1].content as string;
    expect(requestBody.response_format).toEqual({ type: "json_object" });
    expect(userPrompt).toContain(matchFor().article.title);
    expect(userPrompt).not.toMatch(/originalUrl|publisher|provenance|retrievedAt|author/);
    expect(init.body).not.toContain(KEY);
  });

  it("handles Groq timeouts and provider errors without exposing credentials", async () => {
    const timeoutProvider = new GroqProvider({
      apiKey: KEY,
      fetch: async () => { throw new DOMException("request timed out", "TimeoutError"); },
    });
    const timeout = await analyzeNewsSentiment(timeoutProvider, matchFor());
    expect(timeout).toMatchObject({ status: "error", code: "TIMEOUT" });
    expect(JSON.stringify(timeout)).not.toContain(KEY);

    const failedProvider = new GroqProvider({
      apiKey: KEY,
      fetch: async () => new Response(JSON.stringify({
        error: { type: "api_error", message: `provider failure ${KEY}` },
      }), { status: 503 }),
    });
    const failure = await analyzeNewsSentiment(failedProvider, matchFor());
    expect(failure).toMatchObject({ status: "error", code: "PROVIDER_ERROR" });
    expect(JSON.stringify(failure)).not.toContain(KEY);
  });
});
