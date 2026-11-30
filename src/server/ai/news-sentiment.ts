import "server-only";
import type {
  NewsSentimentExplanationContext,
  VerifiedNewsMatchClassification,
} from "@/lib/ai/news-sentiment-context";
import {
  NEWS_SENTIMENT_DISCLAIMER,
  newsSentimentAIResponseSchema,
  type NewsSentimentAIResponse,
  type NewsSentimentArea,
} from "@/lib/ai/news-sentiment-schema";
import {
  findProhibitedFinancialClaims,
  findUngroundedFundamentalClaims,
} from "@/lib/ai/fundamentals-schema";
import { findPolicyViolations } from "@/lib/ai/schema";
import { newsArticleSchema, newsInstrumentReferenceSchema, type NewsArticle } from "@/lib/news/schema";
import type { NewsArticleInstrumentMatch, NewsMatchClassification } from "@/server/news/matching";
import { AIError, type AIErrorKind, type AIProvider } from "./types";
import { DEFAULT_AI_TIMEOUT_MS, parseAIOutput } from "./explain";

const VERIFIED_MATCHES = new Set(["exact-name", "exact-symbol", "alias-match"]);
const MINIMUM_ARTICLE_TEXT_LENGTH = 20;

const AREA_TERMS: Partial<Record<NewsSentimentArea, RegExp>> = {
  revenue: /\b(?:revenue|sales|turnover|orders?|bookings?)\b/i,
  profitability: /\b(?:profits?|profitability|loss(?:es)?|margin|earnings|income|ebitda|eps)\b/i,
  operations: /\b(?:operations?|production|manufactur\w*|factory|plant|supply|delivery|shipment|outage|capacity|product|service)\b/i,
  regulation: /\b(?:regulat\w*|law|legal|lawsuit|court|approval|ban|compliance|fine|penalt\w*|tax|antitrust|investigation)\b/i,
  management: /\b(?:management|ceo|cfo|chief|executive|board|director|appoint\w*|resign\w*|leadership|founder)\b/i,
  "market-position": /\b(?:market share|compet\w*|rank|leader|position|launch|customer|brand|pricing)\b/i,
};

function isVerifiedMatch(classification: NewsMatchClassification): classification is VerifiedNewsMatchClassification {
  return VERIFIED_MATCHES.has(classification);
}

type AnalyzedResponse = Extract<NewsSentimentAIResponse, { status: "analyzed" }>;
type InsufficientResponse = Extract<NewsSentimentAIResponse, { status: "insufficient-evidence" }>;

export type NewsSentimentInterpretation =
  | ({ kind: "ai_interpretation" } & AnalyzedResponse)
  | ({ kind: "ai_interpretation" } & InsufficientResponse);

interface NewsSentimentResultBase {
  article: NewsArticle;
  instrument: NewsArticleInstrumentMatch["instrument"];
  matchingClassification: NewsMatchClassification;
}

export type NewsSentimentAnalysisResult =
  | (NewsSentimentResultBase & {
      status: "ok";
      interpretation: Extract<NewsSentimentInterpretation, { status: "analyzed" }>;
      provider: string;
      isMock: boolean;
      generatedAt: string;
      disclaimer: string;
    })
  | (NewsSentimentResultBase & {
      status: "insufficient-evidence";
      interpretation: NewsSentimentInterpretation | null;
      reason: string;
      provider: string | null;
      isMock: boolean | null;
      generatedAt: string | null;
      disclaimer: string;
    })
  | (NewsSentimentResultBase & {
      status: "not-analyzed" | "disabled";
      interpretation: null;
      reason: string;
      disclaimer: string;
    })
  | (NewsSentimentResultBase & {
      status: "error";
      interpretation: null;
      code: AIErrorKind;
      reason: string;
      provider: string;
    });

export interface AnalyzeNewsSentimentOptions {
  timeoutMs?: number;
  now?: () => Date;
}

function sourceText(article: NewsArticle): string {
  return [article.title, article.summary ?? ""].filter(Boolean).join("\n");
}

function base(match: NewsArticleInstrumentMatch): NewsSentimentResultBase {
  return {
    article: match.article,
    instrument: match.instrument,
    matchingClassification: match.classification,
  };
}

function safeReason(code: AIErrorKind): string {
  switch (code) {
    case "NOT_CONFIGURED":
      return "The AI provider is not configured.";
    case "TIMEOUT":
      return "The AI provider did not respond in time.";
    case "RATE_LIMITED":
      return "The AI provider is rate-limited. Try again later.";
    case "INVALID_RESPONSE":
      return "The AI provider returned an invalid or unsupported response.";
    case "POLICY_VIOLATION":
      return "The AI response did not meet Mint's safety requirements.";
    case "INSUFFICIENT_DATA":
      return "There is not enough article text to analyze.";
    case "INVALID_INPUT":
      return "The article or instrument data is invalid.";
    case "PROVIDER_ERROR":
      return "The AI provider failed unexpectedly.";
  }
}

function validateGrounding(response: AnalyzedResponse, context: NewsSentimentExplanationContext): void {
  const articleText = [context.title, context.description ?? ""].join("\n");
  const normalizedArticleText = articleText.normalize("NFKC").toLowerCase();

  if (response.supportingPhrases.some((phrase) =>
    !normalizedArticleText.includes(phrase.normalize("NFKC").toLowerCase()),
  )) {
    throw new AIError("INVALID_RESPONSE", "Supporting phrases must be copied from the supplied article text.");
  }

  for (const area of response.affectedAreas) {
    const matcher = AREA_TERMS[area];
    if (matcher && !matcher.test(articleText)) {
      throw new AIError("INVALID_RESPONSE", "An affected area was not supported by the supplied article text.");
    }
  }

  validateExplanation(response.explanation);
}

function validateExplanation(value: string): void {
  const explanation = { explanation: value };
  if (findPolicyViolations(explanation).length > 0 ||
    findProhibitedFinancialClaims(explanation).length > 0 ||
    findUngroundedFundamentalClaims(explanation).length > 0) {
    throw new AIError("POLICY_VIOLATION", "The explanation did not meet Mint's safety requirements.");
  }
}

/**
 * Analyzes only title/description text for a deterministically verified instrument match.
 * The original article and its provenance are returned separately and never passed to the AI.
 */
export async function analyzeNewsSentiment(
  provider: AIProvider | null,
  match: NewsArticleInstrumentMatch,
  { timeoutMs = DEFAULT_AI_TIMEOUT_MS, now = () => new Date() }: AnalyzeNewsSentimentOptions = {},
): Promise<NewsSentimentAnalysisResult> {
  const resultBase = base(match);
  const validArticle = newsArticleSchema.safeParse(match.article);
  const validInstrument = newsInstrumentReferenceSchema.safeParse({
    instrumentId: match.instrument.instrumentId,
    symbol: match.instrument.symbol,
    companyName: match.instrument.companyName,
    market: match.instrument.market,
    region: match.instrument.region,
  });
  if (!validArticle.success || !validInstrument.success) {
    return {
      ...resultBase,
      status: "error",
      interpretation: null,
      code: "INVALID_INPUT",
      reason: safeReason("INVALID_INPUT"),
      provider: provider?.name ?? "AI provider",
    };
  }

  if (!isVerifiedMatch(match.classification)) {
    return {
      ...resultBase,
      status: "not-analyzed",
      interpretation: null,
      reason: match.classification === "search-matched"
        ? "Provider search metadata alone does not verify company relevance."
        : "The article has no unambiguous company or ticker match.",
      disclaimer: NEWS_SENTIMENT_DISCLAIMER,
    };
  }

  const text = sourceText(match.article);
  if (text.trim().length < MINIMUM_ARTICLE_TEXT_LENGTH) {
    return {
      ...resultBase,
      status: "insufficient-evidence",
      interpretation: null,
      reason: "The title and description do not contain enough text for sentiment analysis.",
      provider: null,
      isMock: null,
      generatedAt: null,
      disclaimer: NEWS_SENTIMENT_DISCLAIMER,
    };
  }

  if (!provider) {
    return {
      ...resultBase,
      status: "disabled",
      interpretation: null,
      reason: "AI sentiment analysis is turned off (set AI_PROVIDER to enable).",
      disclaimer: NEWS_SENTIMENT_DISCLAIMER,
    };
  }

  const providerName = provider.name;
  const generate = provider.generateNewsSentiment;
  if (!generate) {
    return {
      ...resultBase,
      status: "error",
      interpretation: null,
      code: "PROVIDER_ERROR",
      reason: "The configured AI provider does not support news sentiment analysis.",
      provider: providerName,
    };
  }

  const context: NewsSentimentExplanationContext = {
    title: match.article.title,
    description: match.article.summary,
    instrument: {
      companyName: match.instrument.companyName ?? null,
      symbol: match.instrument.symbol,
      market: match.instrument.market,
      region: match.instrument.region,
    },
    matchingClassification: match.classification,
  };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AIError("TIMEOUT", "The AI provider did not respond in time."));
    }, timeoutMs);
  });

  try {
    const raw = await Promise.race([
      Promise.resolve().then(() => generate.call(provider, structuredClone(context), { signal: controller.signal })),
      timeout,
    ]);
    const parsed = newsSentimentAIResponseSchema.safeParse(parseAIOutput(raw));
    if (!parsed.success) throw new AIError("INVALID_RESPONSE", "The AI response did not match the news sentiment schema.");

    if (parsed.data.status === "insufficient-evidence") {
      validateExplanation(parsed.data.explanation);
      return {
        ...resultBase,
        status: "insufficient-evidence",
        interpretation: { kind: "ai_interpretation", ...parsed.data },
        reason: "The AI could not determine sentiment from the supplied article text.",
        provider: providerName,
        isMock: provider.status().isMock,
        generatedAt: now().toISOString(),
        disclaimer: NEWS_SENTIMENT_DISCLAIMER,
      };
    }

    validateGrounding(parsed.data, context);
    const providerStatus = provider.status();
    return {
      ...resultBase,
      status: "ok",
      interpretation: { kind: "ai_interpretation", ...parsed.data },
      provider: providerName,
      isMock: providerStatus.isMock,
      generatedAt: now().toISOString(),
      disclaimer: NEWS_SENTIMENT_DISCLAIMER,
    };
  } catch (error) {
    const code = error instanceof AIError ? error.kind : "PROVIDER_ERROR";
    return {
      ...resultBase,
      status: "error",
      interpretation: null,
      code,
      reason: safeReason(code),
      provider: providerName,
    };
  } finally {
    clearTimeout(timer);
  }
}
