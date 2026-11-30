import "server-only";
import type { StockExplanationContext } from "@/lib/ai/context";
import type { FinancialHealthExplanationContext } from "@/lib/ai/fundamentals-context";
import type { ResearchReportGenerationContext } from "@/lib/ai/research-report-context";
import type { NewsSentimentExplanationContext } from "@/lib/ai/news-sentiment-context";
import type { VerifiedNewsArticleContext } from "@/lib/ai/verified-news-context";
import type { NewsEventCategory } from "@/lib/ai/news-events-schema";
import type { FinancialHealthAIInterpretation } from "@/lib/ai/fundamentals-schema";
import { AIError, type AIProvider, type AIProviderStatus, type GenerateOptions } from "../types";

/**
 * Deterministic mock provider for development and tests. It builds template or heuristic output
 * from the supplied context. No network, no keys.
 *
 * `mode` simulates failures so callers can be tested:
 * - "ok": valid explanation        - "invalid": wrong shape    - "unsafe": violates the content policy
 * - "error": provider throws       - "hang": never resolves (until aborted)
 */
export type MockMode = "ok" | "invalid" | "unsafe" | "error" | "hang";

const DIR: Record<string, string> = {
  bullish: "an uptrend",
  bearish: "a downtrend",
  sideways: "a sideways pattern with no clear direction",
  insufficient_data: "not enough history to judge",
};

function describeHorizon(h: { direction: string; confidence: string; conflicting: boolean }, label: string): string {
  if (h.direction === "insufficient_data") return `There is not enough price history yet for a ${label} view.`;
  if (h.conflicting) return `Over the ${label}, the signals disagree, so there is no clear trend.`;
  return `Over the ${label}, prices have shown ${DIR[h.direction] ?? h.direction} (${h.confidence} confidence).`;
}

export function mockExplanation(ctx: StockExplanationContext) {
  const { instrument, data, trend, momentum, risk, levels } = ctx;
  const simulatedNote = data.isSimulated ? " These prices are SIMULATED, not real market data." : "";
  const rsiText = momentum?.rsi != null ? `RSI is ${momentum.rsi}${momentum.rsiZone ? ` (${momentum.rsiZone})` : ""}.` : "RSI is not available yet.";
  return {
    summary: `${instrument.name} (${instrument.symbol}) analysed from ${data.barsAnalyzed} daily closes up to ${data.asOf ?? "n/a"}.${simulatedNote} This is a mock explanation for development.`,
    trend: {
      shortTerm: trend ? describeHorizon(trend.shortTerm, "short term") : "Trend data is not available.",
      longTerm: trend ? describeHorizon(trend.longTerm, "long term") : "Trend data is not available.",
    },
    momentum: momentum ? `Momentum has been ${momentum.bias}. ${rsiText}` : "Momentum data is not available.",
    risk:
      risk && risk.volatilityPct != null
        ? `Risk level is ${risk.level.replace("_", " ")}, with annualized volatility of ${risk.volatilityPct}%${
            risk.maxDrawdownPct != null ? ` and a worst fall of ${risk.maxDrawdownPct}%` : ""
          }.`
        : "There is not enough history to measure risk yet.",
    keyLevels:
      levels && (levels.nearestSupport != null || levels.nearestResistance != null)
        ? `The last close was ${levels.close}. Nearest support is around ${levels.nearestSupport ?? "none found"} and nearest resistance around ${
            levels.nearestResistance ?? "none found"
          }.`
        : "No clear support or resistance levels were found.",
    considerations: ["Compare the short-term and long-term trend to see whether they agree.", "Check how the price behaved near the listed support and resistance levels."],
    limitations: [
      "Based only on past daily prices; news and company results are not considered.",
      ...(data.isSimulated ? ["The underlying prices are simulated."] : []),
    ],
    confidence: (trend?.longTerm.confidence === "high" ? "medium" : "low") as "low" | "medium" | "high",
  };
}

function qualitativeSignal(score: number | null): string {
  if (score === null) return "There is not enough validated information to score this area.";
  if (score >= 70) return "The available measure points to a relative strength in this area.";
  if (score <= 30) return "The available measure is a concern and merits attention.";
  return "The available measure gives a mixed signal and should be considered with the other results.";
}

export function mockFinancialHealthExplanation(ctx: FinancialHealthExplanationContext): FinancialHealthAIInterpretation {
  return {
    summary: "The available financial measures show a mix of strengths and areas to watch. This is a description of reported results, not a forecast.",
    categories: {
      profitability: qualitativeSignal(ctx.categories.profitability.score),
      liquidity: qualitativeSignal(ctx.categories.liquidity.score),
      leverage: qualitativeSignal(ctx.categories.leverage.score),
      efficiency: qualitativeSignal(ctx.categories.efficiency.score),
      growth: qualitativeSignal(ctx.categories.growth.score),
    },
    overallHealth: ctx.overallScore === null
      ? "An overall health result is unavailable because there is not enough scored information."
      : qualitativeSignal(ctx.overallScore),
  };
}

function firstAvailable(facts: ResearchReportGenerationContext["companyOverview"]["facts"]): string[] {
  const fact = facts.find((item) => item.availability === "available" && item.classification !== "ai_interpretation");
  return fact ? [fact.id] : [];
}

function availablePeriodGroups(
  periods: ResearchReportGenerationContext["fundamentalAnalysis"]["periods"],
): ResearchReportGenerationContext["fundamentalAnalysis"]["periods"] {
  return periods.filter((group) => group.facts.some((fact) =>
    fact.availability === "available" && fact.classification !== "ai_interpretation",
  ));
}

export function mockResearchReportInterpretation(context: ResearchReportGenerationContext) {
  const availableFacts = [
    ...context.companyOverview.facts,
    ...context.technicalAnalysis.facts,
    ...context.fundamentalAnalysis.periods.flatMap((group) => group.facts),
    ...context.financialHealth.periods.flatMap((group) => group.facts),
  ].filter((fact) => fact.availability === "available" && fact.classification !== "ai_interpretation");
  const bySection = (facts: ResearchReportGenerationContext["companyOverview"]["facts"]) =>
    facts.some((fact) => fact.availability === "available")
      ? {
          text: "The supplied verified facts provide context for this section; review their limitations alongside the reported values.",
          evidenceIds: firstAvailable(facts),
        }
      : null;
  const fundamentalAnalysis = availablePeriodGroups(context.fundamentalAnalysis.periods).map((group) => ({
    text: "The supplied financial facts describe this reporting period; unavailable fields limit how complete the picture is.",
    evidenceIds: firstAvailable(group.facts),
  }));
  const financialHealth = availablePeriodGroups(context.financialHealth.periods).map((group) => ({
    text: "The supplied health measures describe this reporting period; coverage limitations should be considered.",
    evidenceIds: firstAvailable(group.facts),
  }));
  const risksAndOpportunities = context.dataQuality.conflicts.length > 0
    ? [{
        kind: "risk" as const,
        text: "Conflicting evidence should be reconciled before relying on the affected conclusions.",
        evidenceIds: context.dataQuality.conflicts[0].evidenceIds,
      }]
    : [];
  return {
    companyOverview: bySection(context.companyOverview.facts),
    technicalAnalysis: bySection(context.technicalAnalysis.facts),
    fundamentalAnalysis,
    financialHealth,
    risksAndOpportunities: risksAndOpportunities.filter((item) =>
      item.evidenceIds.every((id) => availableFacts.some((fact) => fact.id === id)),
    ),
    overallConclusion: availableFacts.length > 0
      ? {
          text: "The available evidence offers a limited view and should be considered with its reporting context and data-quality caveats.",
          evidenceIds: availableFacts.slice(0, 5).map((fact) => fact.id),
        }
      : null,
  };
}

function mockNewsSentiment(context: NewsSentimentExplanationContext) {
  const text = `${context.title} ${context.description ?? ""}`.toLowerCase();
  const positive = /\b(?:growth|grew|gain|gains|rise|rises|surge|surges|record|profit|profits|expands?|expansion|approved|wins?)\b/i.test(text);
  const negative = /\b(?:fall|falls|decline|declines|drop|drops|loss|losses|cuts?|layoffs?|lawsuit|fine|penalty|disruption)\b/i.test(text);
  const sentiment = positive && negative ? "mixed" : positive ? "positive" : negative ? "negative" : "neutral";
  const phrase = context.title.slice(0, 180).trim();
  return {
    status: "analyzed",
    sentiment,
    confidence: 0.5,
    explanation: `The supplied wording has a ${sentiment} tone.`,
    supportingPhrases: [phrase],
    affectedAreas: [],
  };
}

const MOCK_EVENT_PATTERNS: { category: NewsEventCategory; pattern: RegExp }[] = [
  { category: "earnings-results", pattern: /\b(?:earnings(?: results?)?|quarterly results|annual results|financial results)\b/i },
  { category: "revenue-profit-change", pattern: /\b(?:revenue|sales|profits?|loss(?:es)?|margin)\b/i },
  { category: "merger-acquisition", pattern: /\b(?:merger|acquisitions?|takeover|buyout)\b/i },
  { category: "fundraising-investment", pattern: /\b(?:fundrais\w*|funding|investment|invested|capital raised)\b/i },
  { category: "dividend-announcement", pattern: /\bdividends?\b/i },
  { category: "stock-split", pattern: /\b(?:stock|share) split\b/i },
  { category: "leadership-change", pattern: /\b(?:appoint\w*|resign\w*|steps? down|chief executive|ceo|cfo|leadership)\b/i },
  { category: "regulatory-action", pattern: /\b(?:regulator\w*|regulatory action|approved|approval|penalt\w*|fine|sanction|ban)\b/i },
  { category: "legal-proceeding", pattern: /\b(?:lawsuit|litigation|court case|sued|legal proceeding)\b/i },
  { category: "contract-partnership", pattern: /\b(?:contract|partnership|partner\w*|agreement)\b/i },
  { category: "product-launch", pattern: /\b(?:product launch|launch\w* (?:a )?(?:new )?product|unveil\w* (?:a )?(?:new )?product)\b/i },
  { category: "business-expansion", pattern: /\b(?:expansion|expands?|new facility|new market|open\w* (?:a )?(?:new )?(?:plant|facility|office|market))\b/i },
  { category: "debt-credit-change", pattern: /\b(?:debt|default|credit rating|downgrad\w*|upgrad\w*)\b/i },
  { category: "layoffs", pattern: /\b(?:layoffs?|job cuts?|redundan\w*)\b/i },
  { category: "operational-disruption", pattern: /\b(?:disruption|outage|shutdown|production halt|halt\w* production|supply chain disruption)\b/i },
  { category: "other-corporate-development", pattern: /\b(?:restructur\w*|strategic review|corporate reorganization)\b/i },
];

function mockFinancialEvents(context: VerifiedNewsArticleContext) {
  const text = `${context.title}\n${context.description ?? ""}`;
  const events = MOCK_EVENT_PATTERNS.flatMap(({ category, pattern }) => {
    const phrase = pattern.exec(text)?.[0];
    if (!phrase) return [];
    return [{
      category,
      impact: "uncertain",
      confidence: 0.5,
      supportingPhrases: [phrase],
      eventDate: null,
    }];
  }).slice(0, 8);

  return events.length > 0
    ? { status: "events-detected", events }
    : { status: "no-significant-event" };
}

export class MockAIProvider implements AIProvider {
  readonly id = "mock";
  readonly name = "Mock AI (development)";
  constructor(private readonly mode: MockMode = "ok") {}

  status(): AIProviderStatus {
    return {
      id: this.id,
      name: this.name,
      configured: true,
      missingEnv: [],
      isMock: true,
      notes: ["Deterministic template and heuristic output for development and tests. Not a real AI model."],
    };
  }

  async generateStockExplanation(ctx: StockExplanationContext, { signal }: GenerateOptions): Promise<unknown> {
    switch (this.mode) {
      case "error":
        throw new AIError("PROVIDER_ERROR", "Mock provider failure");
      case "invalid":
        return { summary: "Missing every other field" };
      case "unsafe":
        return { ...mockExplanation(ctx), summary: "The price will rise next month; this is guaranteed." };
      case "hang":
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new AIError("TIMEOUT", "Mock provider aborted")), { once: true });
        });
      default:
        return JSON.stringify(mockExplanation(ctx)); // real providers return text; exercise JSON parsing
    }
  }

  async generateFinancialHealthExplanation(ctx: FinancialHealthExplanationContext, { signal }: GenerateOptions): Promise<unknown> {
    switch (this.mode) {
      case "error":
        throw new AIError("PROVIDER_ERROR", "Mock provider failure");
      case "invalid":
        return { summary: "Missing every other field" };
      case "unsafe":
        return {
          ...mockFinancialHealthExplanation(ctx),
          overallHealth: "You should buy now because the share price will rise.",
        };
      case "hang":
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new AIError("TIMEOUT", "Mock provider aborted")), { once: true });
        });
      default:
        return JSON.stringify(mockFinancialHealthExplanation(ctx));
    }
  }

  async generateResearchReport(ctx: ResearchReportGenerationContext, { signal }: GenerateOptions): Promise<unknown> {
    switch (this.mode) {
      case "error":
        throw new AIError("PROVIDER_ERROR", "Mock provider failure");
      case "invalid":
        return { companyOverview: "Missing every other field" };
      case "unsafe":
        return JSON.stringify({
          ...mockResearchReportInterpretation(ctx),
          overallConclusion: {
            text: "You should buy this stock because the price will rise.",
            evidenceIds: firstAvailable(ctx.companyOverview.facts),
          },
        });
      case "hang":
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new AIError("TIMEOUT", "Mock provider aborted")), { once: true });
        });
      default:
        return JSON.stringify(mockResearchReportInterpretation(ctx));
    }
  }

  async generateNewsSentiment(ctx: NewsSentimentExplanationContext, { signal }: GenerateOptions): Promise<unknown> {
    switch (this.mode) {
      case "error":
        throw new AIError("PROVIDER_ERROR", "Mock provider failure");
      case "invalid":
        return { status: "analyzed", sentiment: "optimistic", confidence: 2 };
      case "unsafe":
        return {
          ...mockNewsSentiment(ctx),
          explanation: "You should buy now because the price will rise.",
        };
      case "hang":
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new AIError("TIMEOUT", "Mock provider aborted")), { once: true });
        });
      default:
        return JSON.stringify(mockNewsSentiment(ctx));
    }
  }

  async generateFinancialEvents(ctx: VerifiedNewsArticleContext, { signal }: GenerateOptions): Promise<unknown> {
    switch (this.mode) {
      case "error":
        throw new AIError("PROVIDER_ERROR", "Mock provider failure");
      case "invalid":
        return { status: "events-detected", events: [{ category: "earnings", confidence: 2 }] };
      case "unsafe":
        return {
          status: "events-detected",
          events: [{
            category: "earnings-results",
            title: "Reported earnings event",
            description: "You should buy now because the price will rise.",
            impact: "potentially-positive",
            confidence: 0.8,
            supportingPhrases: ["quarterly earnings results"],
            eventDate: null,
          }],
        };
      case "hang":
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new AIError("TIMEOUT", "Mock provider aborted")), { once: true });
        });
      default:
        return JSON.stringify(mockFinancialEvents(ctx));
    }
  }
}
