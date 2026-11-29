import type { FinancialHealthExplanationFacts } from "@/lib/ai/fundamentals-context";
import type { FinancialHealthAIInterpretation } from "@/lib/ai/fundamentals-schema";
import type { FinancialGrowthData } from "./growth";
import type { FinancialHealthData } from "./health-score";
import type { FinancialRatioData } from "./ratios";
import type {
  CompanyFundamentals,
  FundamentalsInstrumentRef,
  FundamentalsProvenance,
} from "./types";
import type { CompletenessInfo, FreshnessInfo } from "./status";

export type FundamentalsAPIStatus = "ok" | "disabled" | "unsupported" | "missing" | "invalid" | "error";
export type FundamentalsAPIUnavailableStatus = Exclude<FundamentalsAPIStatus, "ok">;

export interface FundamentalsAPIInstrument {
  id: string;
  symbol: string;
  name: string;
  type: FundamentalsInstrumentRef["type"];
  currency: string;
  market: { code: string };
}

export interface FundamentalsAIExplanation extends FinancialHealthAIInterpretation {
  missingMetrics: string[];
  scoringLimitations: string[];
}

export type FundamentalsAIResult =
  | {
      status: "ok";
      facts: FinancialHealthExplanationFacts;
      explanation: FundamentalsAIExplanation;
      provider: string;
      isMock: boolean;
      generatedAt: string;
      disclaimer: string;
    }
  | { status: "disabled"; reason: string }
  | {
      status: "error";
      code: "NOT_CONFIGURED" | "TIMEOUT" | "RATE_LIMITED" | "INVALID_RESPONSE" | "POLICY_VIOLATION" | "INSUFFICIENT_DATA" | "INVALID_INPUT" | "PROVIDER_ERROR";
      reason: string;
    }
  | { status: "unavailable"; reason: string };

export type UnifiedFundamentalsResponse = {
  status: FundamentalsAPIStatus;
  instrument: FundamentalsAPIInstrument;
  fundamentals:
    | {
        status: "ok";
        origin: FundamentalsProvenance["origin"];
        freshness: FreshnessInfo;
        completeness: CompletenessInfo;
        label: string;
        explanation: string;
        warnings: { level: "error" | "warning"; where: string; message: string }[];
        data: CompanyFundamentals;
      }
    | { status: FundamentalsAPIUnavailableStatus; reason: string };
  calculations:
    | {
        status: "ok";
        ratios: FinancialRatioData;
        growth: FinancialGrowthData;
        health: FinancialHealthData;
      }
    | { status: "error"; reason: string }
    | null;
  ai: {
    period: { type: "annual" | "quarterly"; periodEnd: string } | null;
    result: FundamentalsAIResult;
  };
};
