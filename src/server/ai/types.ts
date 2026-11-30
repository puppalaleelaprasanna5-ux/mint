import "server-only";
import type { StockExplanationContext } from "@/lib/ai/context";
import type { StockExplanation } from "@/lib/ai/schema";
import type { FinancialHealthAIInterpretation } from "@/lib/ai/fundamentals-schema";
import type { FinancialHealthExplanationContext, FinancialHealthExplanationFacts } from "@/lib/ai/fundamentals-context";
import type { ResearchReportGenerationContext } from "@/lib/ai/research-report-context";
import type { NewsSentimentExplanationContext } from "@/lib/ai/news-sentiment-context";
import type { VerifiedNewsArticleContext } from "@/lib/ai/verified-news-context";
import type { FundamentalAnalysisPeriodType } from "@/lib/ai/fundamentals-context";
import type { FinancialHealthCalculation } from "@/lib/fundamentals/health-score";
import type { FiscalPeriod } from "@/lib/fundamentals/types";

export type AIErrorKind =
  | "NOT_CONFIGURED"
  | "TIMEOUT"
  | "RATE_LIMITED"
  | "INVALID_RESPONSE"
  | "POLICY_VIOLATION"
  | "INSUFFICIENT_DATA"
  | "INVALID_INPUT"
  | "PROVIDER_ERROR";

/** Errors carry no secrets or raw model output; `message` is safe to log and show. */
export class AIError extends Error {
  constructor(
    public readonly kind: AIErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "AIError";
  }
}

export interface AIProviderStatus {
  id: string;
  name: string;
  configured: boolean;
  /** Environment variable NAMES that are missing (never values). */
  missingEnv: string[];
  isMock: boolean;
  notes: string[];
}

export interface GenerateOptions {
  /** Aborted when Mint's timeout expires; providers should stop work and reject. */
  signal: AbortSignal;
}

/**
 * Provider-independent contract. Implementations return the model's RAW output (parsed JSON or a
 * JSON string). Validation, policy checks and safety post-processing happen centrally in the
 * explanation services, so no provider is trusted to get them right.
 */
export interface AIProvider {
  readonly id: string;
  readonly name: string;
  status(): AIProviderStatus;
  generateStockExplanation(context: StockExplanationContext, options: GenerateOptions): Promise<unknown>;
  generateFinancialHealthExplanation?(
    context: FinancialHealthExplanationContext,
    options: GenerateOptions,
  ): Promise<unknown>;
  generateResearchReport?(
    context: ResearchReportGenerationContext,
    options: GenerateOptions,
  ): Promise<unknown>;
  generateNewsSentiment?(
    context: NewsSentimentExplanationContext,
    options: GenerateOptions,
  ): Promise<unknown>;
  generateFinancialEvents?(
    context: VerifiedNewsArticleContext,
    options: GenerateOptions,
  ): Promise<unknown>;
}

export type ExplanationResult =
  | {
      status: "ok";
      explanation: StockExplanation;
      provider: string;
      isMock: boolean;
      generatedAt: string;
      disclaimer: string;
    }
  | { status: "disabled"; reason: string }
  | { status: "error"; code: AIErrorKind; reason: string; provider: string };

export interface FinancialHealthExplanationRequest {
  health: FinancialHealthCalculation;
  periodType: FundamentalAnalysisPeriodType;
  periodEnd: FiscalPeriod["periodEnd"];
}

export interface FinancialHealthAIExplanation {
  summary: string;
  categories: FinancialHealthAIInterpretation["categories"];
  overallHealth: string;
  missingMetrics: string[];
  scoringLimitations: string[];
}

export type FinancialHealthExplanationResult =
  | {
      status: "ok";
      facts: FinancialHealthExplanationFacts;
      explanation: FinancialHealthAIExplanation;
      provider: string;
      isMock: boolean;
      generatedAt: string;
      disclaimer: string;
    }
  | { status: "disabled"; reason: string }
  | { status: "error"; code: AIErrorKind; reason: string; provider: string };
