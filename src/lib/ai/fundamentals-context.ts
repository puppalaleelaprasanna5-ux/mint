import type { FinancialHealthCalculation, PeriodFinancialHealth } from "@/lib/fundamentals/health-score";
import type { FiscalPeriod, FundamentalsProvenance } from "@/lib/fundamentals/types";

export type FundamentalAnalysisPeriodType = FiscalPeriod["type"];

export interface FinancialHealthExplanationContext {
  symbol: string;
  market: string;
  currency: string;
  period: FiscalPeriod;
  comparisonPeriod: FiscalPeriod | null;
  overallScore: number | null;
  overallExplanation: string;
  categories: PeriodFinancialHealth["categories"];
  coverage: PeriodFinancialHealth["coverage"];
  confidence: PeriodFinancialHealth["confidence"];
  methodology: string[];
  limitations: string[];
}

export interface FinancialHealthExplanationFacts extends FinancialHealthExplanationContext {
  provenance: FundamentalsProvenance;
  sources: PeriodFinancialHealth["sources"];
}

export type FinancialHealthExplanationPreparation =
  | { valid: true; context: FinancialHealthExplanationContext; facts: FinancialHealthExplanationFacts }
  | { valid: false; code: "INVALID_INPUT" | "INSUFFICIENT_DATA"; reason: string };

function isValidPeriodScore(period: PeriodFinancialHealth): boolean {
  const categories = Object.values(period.categories);
  if (categories.some((category) =>
    (category.score !== null && (!Number.isFinite(category.score) || category.score < 0 || category.score > 100)) ||
    (category.value !== null && !Number.isFinite(category.value)) ||
    (category.score === null && !category.reason),
  )) return false;
  return period.overallScore === null ||
    (Number.isFinite(period.overallScore) && period.overallScore >= 0 && period.overallScore <= 100);
}

export function prepareFinancialHealthExplanation(
  calculation: FinancialHealthCalculation,
  periodType: FundamentalAnalysisPeriodType,
  periodEnd: string,
): FinancialHealthExplanationPreparation {
  if (!calculation.valid) return { valid: false, code: "INVALID_INPUT", reason: `Financial health scoring is invalid: ${calculation.reason}` };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(periodEnd)) {
    return { valid: false, code: "INVALID_INPUT", reason: "A reporting period end date in YYYY-MM-DD format is required." };
  }

  const periods = calculation.data[periodType];
  const matches = periods.filter((period) => period.period.periodEnd === periodEnd);
  if (matches.length === 0) return { valid: false, code: "INSUFFICIENT_DATA", reason: "No financial health score is available for that reporting period." };
  if (matches.length > 1) return { valid: false, code: "INVALID_INPUT", reason: "More than one financial health score matches that reporting period." };

  const result = matches[0];
  if (result.period.type !== periodType || !isValidPeriodScore(result)) {
    return { valid: false, code: "INVALID_INPUT", reason: "The financial health result has an invalid reporting context or score." };
  }

  const shared = {
    symbol: calculation.data.symbol,
    market: calculation.data.market,
    currency: calculation.data.currency,
    period: structuredClone(result.period),
    comparisonPeriod: result.sources.growthComparison ? structuredClone(result.sources.growthComparison.period) : null,
    overallScore: result.overallScore,
    overallExplanation: result.overallExplanation,
    categories: structuredClone(result.categories),
    coverage: { ...result.coverage },
    confidence: { ...result.confidence },
    methodology: [...result.methodology],
    limitations: [...result.limitations],
  };
  const context: FinancialHealthExplanationContext = shared;
  const facts: FinancialHealthExplanationFacts = {
    ...shared,
    provenance: { ...calculation.data.provenance },
    sources: structuredClone(result.sources),
  };
  return { valid: true, context, facts };
}
