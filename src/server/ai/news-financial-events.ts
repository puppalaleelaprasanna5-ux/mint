import "server-only";
import {
  NEWS_FINANCIAL_EVENTS_DISCLAIMER,
  newsFinancialEventSchema,
  newsFinancialEventsAIResponseSchema,
  type NewsFinancialEvent,
  type NewsEventCategory,
  type NewsFinancialEventsAIResponse,
} from "@/lib/ai/news-events-schema";
import type {
  VerifiedNewsArticleContext,
  VerifiedNewsMatchClassification,
} from "@/lib/ai/verified-news-context";
import {
  newsArticleSchema,
  newsInstrumentReferenceSchema,
  type NewsArticle,
  type NewsInstrumentReference,
} from "@/lib/news/schema";
import type { NewsArticleInstrumentMatch, NewsMatchClassification } from "@/server/news/matching";
import { AIError, type AIErrorKind, type AIProvider } from "./types";
import { DEFAULT_AI_TIMEOUT_MS, parseAIOutput } from "./explain";

const VERIFIED_MATCHES = new Set(["exact-name", "exact-symbol", "alias-match"]);
const MINIMUM_ARTICLE_TEXT_LENGTH = 20;

const EVENT_TITLES: Record<NewsEventCategory, string> = {
  "earnings-results": "Earnings results",
  "revenue-profit-change": "Revenue or profit change",
  "merger-acquisition": "Merger or acquisition",
  "fundraising-investment": "Fundraising or investment",
  "dividend-announcement": "Dividend announcement",
  "stock-split": "Stock split",
  "leadership-change": "Leadership change",
  "regulatory-action": "Regulatory action",
  "legal-proceeding": "Legal proceeding",
  "contract-partnership": "Contract or partnership",
  "product-launch": "Product launch",
  "business-expansion": "Business expansion",
  "debt-credit-change": "Debt or credit change",
  layoffs: "Layoffs",
  "operational-disruption": "Operational disruption",
  "other-corporate-development": "Other corporate development",
};

const CATEGORY_EVIDENCE: Record<NewsEventCategory, RegExp> = {
  "earnings-results": /\b(?:earnings?(?:\s+(?:results?|reports?))?|quarterly results|annual results|financial (?:results?|performance))\b/i,
  "revenue-profit-change": /\b(?:revenue|sales|profits?|loss(?:es)?|margin|income)\b/i,
  "merger-acquisition": /\b(?:merger|acquisitions?|takeover|buyout)\b/i,
  "fundraising-investment": /\b(?:fundrais\w*|funding|investment|invested|capital raised|rais(?:e|es|ed|ing) (?:funds?|capital|financing|investment))\b/i,
  "dividend-announcement": /\bdividends?\b/i,
  "stock-split": /\b(?:stock|share) split\b/i,
  "leadership-change": /\b(?:appoint\w*|resign\w*|steps? down|chief executive|ceo|cfo|leadership|board)\b/i,
  "regulatory-action": /\b(?:regulat\w*|regulatory action|approved|approval|penalt\w*|fine|sanction|ban|compliance)\b/i,
  "legal-proceeding": /\b(?:lawsuit|litigation|court case|sued|legal proceeding|settlement)\b/i,
  "contract-partnership": /\b(?:contract|partnership|partner\w*|agreement|collaborat\w*)\b/i,
  "product-launch": /\b(?:product launch|launch\w* (?:a )?(?:new )?product|unveil\w* (?:a )?(?:new )?product|introduc\w* (?:a )?(?:new )?product)\b/i,
  "business-expansion": /\b(?:expansion|expands?|new facility|new market|open\w* (?:a )?(?:new )?(?:plant|facility|office|market))\b/i,
  "debt-credit-change": /\b(?:debt|default|credit rating|downgrad\w*|upgrad\w*|bond|loan)\b/i,
  layoffs: /\b(?:layoffs?|job cuts?|redundan\w*)\b/i,
  "operational-disruption": /\b(?:disruption|outage|shutdown|production halt|halt\w* production|supply chain disruption|recall|strike)\b/i,
  "other-corporate-development": /\b(?:restructur\w*|strategic review|corporate reorganization)\b/i,
};

function isVerifiedMatch(classification: NewsMatchClassification): classification is VerifiedNewsMatchClassification {
  return VERIFIED_MATCHES.has(classification);
}

type EventsDetectedResponse = Extract<NewsFinancialEventsAIResponse, { status: "events-detected" }>;

interface NewsFinancialEventsResultBase {
  article: NewsArticle;
  instrument: NewsArticleInstrumentMatch["instrument"];
  matchingClassification: NewsMatchClassification;
}

export type NewsFinancialEventsResult =
  | (NewsFinancialEventsResultBase & {
      status: "events-detected";
      events: NewsFinancialEvent[];
      provider: string;
      isMock: boolean;
      generatedAt: string;
      disclaimer: string;
    })
  | (NewsFinancialEventsResultBase & {
      status: "no-significant-event";
      reason: string;
      provider: string;
      isMock: boolean;
      generatedAt: string;
      disclaimer: string;
    })
  | (NewsFinancialEventsResultBase & {
      status: "insufficient-evidence";
      reason: string;
      provider: string | null;
      isMock: boolean | null;
      generatedAt: string | null;
      disclaimer: string;
    })
  | (NewsFinancialEventsResultBase & {
      status: "not-analyzed" | "disabled";
      reason: string;
      disclaimer: string;
    })
  | (NewsFinancialEventsResultBase & {
      status: "error";
      code: AIErrorKind;
      reason: string;
      provider: string;
    });

export interface DetectNewsFinancialEventsOptions {
  timeoutMs?: number;
  now?: () => Date;
}

function sourceText(article: NewsArticle): string {
  return [article.title, article.summary ?? ""].filter(Boolean).join("\n");
}

function base(match: NewsArticleInstrumentMatch): NewsFinancialEventsResultBase {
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
      return "The AI provider returned an invalid or unsupported event response.";
    case "POLICY_VIOLATION":
      return "The event description did not meet Mint's safety requirements.";
    case "INSUFFICIENT_DATA":
      return "There is not enough article text to assess events.";
    case "INVALID_INPUT":
      return "The article or instrument data is invalid.";
    case "PROVIDER_ERROR":
      return "The AI provider failed unexpectedly.";
  }
}

function validateEvents(
  response: EventsDetectedResponse,
  context: VerifiedNewsArticleContext,
  affectedInstrument: NewsInstrumentReference,
): NewsFinancialEvent[] {
  const text = [context.title, context.description ?? ""].join("\n");
  const normalizedText = text.normalize("NFKC").toLowerCase();

  return response.events.map((candidate) => {
    const supportingPhrase = candidate.supportingPhrases[0];
    if (!supportingPhrase) {
      throw new AIError("INVALID_RESPONSE", "An event must include supporting article text.");
    }

    const categoryEvidence = CATEGORY_EVIDENCE[candidate.category];
    if (candidate.supportingPhrases.some((phrase) =>
      !normalizedText.includes(phrase.normalize("NFKC").toLowerCase()),
    )) {
      throw new AIError("INVALID_RESPONSE", "Event evidence must be copied from the supplied article text.");
    }

    if (!candidate.supportingPhrases.some((phrase) => categoryEvidence.test(phrase))) {
      throw new AIError("INVALID_RESPONSE", "An event category was not supported by its evidence phrases.");
    }

    if (candidate.eventDate && !candidate.supportingPhrases.some((phrase) =>
      new RegExp(`(?:^|[^0-9])${candidate.eventDate}(?:$|[^0-9])`).test(phrase),
    )) {
      throw new AIError("INVALID_RESPONSE", "An event date was not stated in its evidence phrases.");
    }

    const parsedEvent = newsFinancialEventSchema.safeParse({
      ...candidate,
      title: EVENT_TITLES[candidate.category],
      description: `Article reports: "${supportingPhrase}".`,
      affectedInstrument,
    });
    if (!parsedEvent.success) {
      throw new AIError("INVALID_RESPONSE", "The event did not pass Mint's output validation.");
    }
    return parsedEvent.data;
  });
}

/**
 * Extracts events only from title/description text for a deterministic company match.
 * Instrument identity and article provenance remain Mint-owned and are never model-generated.
 */
export async function detectNewsFinancialEvents(
  provider: AIProvider | null,
  match: NewsArticleInstrumentMatch,
  { timeoutMs = DEFAULT_AI_TIMEOUT_MS, now = () => new Date() }: DetectNewsFinancialEventsOptions = {},
): Promise<NewsFinancialEventsResult> {
  const resultBase = base(match);
  let validArticle = false;
  let affectedInstrument: NewsInstrumentReference | null = null;
  try {
    validArticle = newsArticleSchema.safeParse(match.article).success;
    const validInstrument = newsInstrumentReferenceSchema.safeParse({
      instrumentId: match.instrument.instrumentId,
      symbol: match.instrument.symbol,
      companyName: match.instrument.companyName,
      market: match.instrument.market,
      region: match.instrument.region,
    });
    if (validInstrument.success) affectedInstrument = validInstrument.data;
  } catch {
    validArticle = false;
  }
  if (!validArticle || !affectedInstrument) {
    return {
      ...resultBase,
      status: "error",
      code: "INVALID_INPUT",
      reason: safeReason("INVALID_INPUT"),
      provider: "AI provider",
    };
  }

  if (!isVerifiedMatch(match.classification)) {
    return {
      ...resultBase,
      status: "not-analyzed",
      reason: match.classification === "search-matched"
        ? "Provider search metadata alone does not verify company relevance."
        : "The article has no unambiguous company or ticker match.",
      disclaimer: NEWS_FINANCIAL_EVENTS_DISCLAIMER,
    };
  }

  const text = sourceText(match.article);
  if (text.trim().length < MINIMUM_ARTICLE_TEXT_LENGTH) {
    return {
      ...resultBase,
      status: "insufficient-evidence",
      reason: "The title and description do not contain enough text to assess events.",
      provider: null,
      isMock: null,
      generatedAt: null,
      disclaimer: NEWS_FINANCIAL_EVENTS_DISCLAIMER,
    };
  }

  if (!provider) {
    return {
      ...resultBase,
      status: "disabled",
      reason: "AI event detection is turned off (set AI_PROVIDER to enable).",
      disclaimer: NEWS_FINANCIAL_EVENTS_DISCLAIMER,
    };
  }

  const providerName = provider.name;
  const generate = provider.generateFinancialEvents;
  if (!generate) {
    return {
      ...resultBase,
      status: "error",
      code: "PROVIDER_ERROR",
      reason: "The configured AI provider does not support financial event detection.",
      provider: providerName,
    };
  }

  const context: VerifiedNewsArticleContext = {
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
    const parsed = newsFinancialEventsAIResponseSchema.safeParse(parseAIOutput(raw));
    if (!parsed.success) throw new AIError("INVALID_RESPONSE", "The AI response did not match the financial events schema.");

    const providerStatus = provider.status();
    const generatedAt = now().toISOString();
    if (parsed.data.status === "events-detected") {
      const events = validateEvents(parsed.data, context, affectedInstrument);
      return {
        ...resultBase,
        status: "events-detected",
        events,
        provider: providerName,
        isMock: providerStatus.isMock,
        generatedAt,
        disclaimer: NEWS_FINANCIAL_EVENTS_DISCLAIMER,
      };
    }

    if (parsed.data.status === "no-significant-event") {
      return {
        ...resultBase,
        status: "no-significant-event",
        reason: "No significant event was identified in the supplied article text.",
        provider: providerName,
        isMock: providerStatus.isMock,
        generatedAt,
        disclaimer: NEWS_FINANCIAL_EVENTS_DISCLAIMER,
      };
    }

    return {
      ...resultBase,
      status: "insufficient-evidence",
      reason: "The AI could not determine whether the supplied text contains a significant event.",
      provider: providerName,
      isMock: providerStatus.isMock,
      generatedAt,
      disclaimer: NEWS_FINANCIAL_EVENTS_DISCLAIMER,
    };
  } catch (error) {
    const code = error instanceof AIError ? error.kind : "PROVIDER_ERROR";
    return {
      ...resultBase,
      status: "error",
      code,
      reason: safeReason(code),
      provider: providerName,
    };
  } finally {
    clearTimeout(timer);
  }
}
