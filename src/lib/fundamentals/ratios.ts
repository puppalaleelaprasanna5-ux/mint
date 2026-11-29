import type { FundamentalsValidation } from "./validate";
import type {
  CompanyFundamentals,
  FinancialStatementSet,
  FiscalPeriod,
  FundamentalsProvenance,
  SourceFiling,
} from "./types";

export interface RatioValue {
  /** Ratios and margins are decimals (e.g. 0.25 = 25%); turnover is expressed in times. */
  value: number | null;
  /** Null when the ratio was calculated. */
  reason: string | null;
}

export interface PeriodFinancialRatios {
  period: FiscalPeriod;
  sources?: SourceFiling[];
  profitability: {
    grossProfitMargin: RatioValue;
    operatingProfitMargin: RatioValue;
    netProfitMargin: RatioValue;
    returnOnAssets: RatioValue;
    returnOnEquity: RatioValue;
  };
  liquidity: {
    currentRatio: RatioValue;
    quickRatio: RatioValue;
    cashRatio: RatioValue;
  };
  efficiency: {
    assetTurnover: RatioValue;
  };
  leverage: {
    liabilitiesToEquity: RatioValue;
  };
}

export interface FinancialRatioData {
  symbol: CompanyFundamentals["symbol"];
  market: CompanyFundamentals["market"];
  currency: CompanyFundamentals["currency"];
  fiscalYearEnd: CompanyFundamentals["fiscalYearEnd"];
  provenance: FundamentalsProvenance;
  annual: PeriodFinancialRatios[];
  quarterly: PeriodFinancialRatios[];
  notes?: string[];
}

export type FinancialRatioCalculation =
  | { valid: true; data: FinancialRatioData }
  | { valid: false; reason: string };

function unavailable(reason: string): RatioValue {
  return { value: null, reason };
}

function ratio(numerator: number | null, numeratorName: string, denominator: number | null, denominatorName: string): RatioValue {
  if (numerator === null) return unavailable(`${numeratorName} is not reported for this period.`);
  if (denominator === null) return unavailable(`${denominatorName} is not reported for this period.`);
  if (denominator === 0) return unavailable(`${denominatorName} is zero for this period.`);

  const value = numerator / denominator;
  return Number.isFinite(value)
    ? { value, reason: null }
    : unavailable(`The ${numeratorName.toLowerCase()} to ${denominatorName.toLowerCase()} calculation is outside the supported numeric range.`);
}

function cashRatio(set: FinancialStatementSet): RatioValue {
  const balance = set.balance;
  if (!balance) return unavailable("Balance sheet is not available for this period.");
  if (balance.cashAndEquivalents === null) return unavailable("Cash and equivalents are not reported for this period.");
  if (balance.shortTermInvestments === null) return unavailable("Short-term investments are not reported for this period.");
  if (balance.totalCurrentLiabilities === null) return unavailable("Current liabilities are not reported for this period.");

  const cashAndInvestments = balance.cashAndEquivalents + balance.shortTermInvestments;
  if (!Number.isFinite(cashAndInvestments)) return unavailable("Cash and short-term investments cannot be combined within the supported numeric range.");
  return ratio(cashAndInvestments, "Cash and short-term investments", balance.totalCurrentLiabilities, "Current liabilities");
}

function calculatePeriod(set: FinancialStatementSet): PeriodFinancialRatios {
  const income = set.income;
  const balance = set.balance;

  return {
    period: { ...set.period },
    ...(set.sources ? { sources: set.sources.map((source) => ({ ...source })) } : {}),
    profitability: {
      grossProfitMargin: ratio(income?.grossProfit ?? null, "Gross profit", income?.revenue ?? null, "Revenue"),
      operatingProfitMargin: ratio(income?.operatingIncome ?? null, "Operating income", income?.revenue ?? null, "Revenue"),
      netProfitMargin: ratio(income?.netIncome ?? null, "Net income", income?.revenue ?? null, "Revenue"),
      // Mint has period-end balance-sheet values, not average balances, for these periods.
      returnOnAssets: ratio(income?.netIncome ?? null, "Net income", balance?.totalAssets ?? null, "Total assets"),
      returnOnEquity: ratio(income?.netIncome ?? null, "Net income", balance?.totalEquity ?? null, "Total equity"),
    },
    liquidity: {
      currentRatio: ratio(balance?.totalCurrentAssets ?? null, "Current assets", balance?.totalCurrentLiabilities ?? null, "Current liabilities"),
      quickRatio: unavailable("Quick ratio cannot be calculated because Mint's fundamentals schema does not include inventory or receivables."),
      cashRatio: cashRatio(set),
    },
    efficiency: {
      assetTurnover: ratio(income?.revenue ?? null, "Revenue", balance?.totalAssets ?? null, "Total assets"),
    },
    leverage: {
      liabilitiesToEquity: ratio(balance?.totalLiabilities ?? null, "Total liabilities", balance?.totalEquity ?? null, "Total equity"),
    },
  };
}

/**
 * Calculate deterministic ratios from the validated fundamentals result. Annual and quarterly
 * statement sets are processed independently; no values are combined across reporting periods.
 */
export function calculateFinancialRatios(validation: FundamentalsValidation): FinancialRatioCalculation {
  if (!validation.valid || !validation.data) {
    const issue = validation.issues.find((item) => item.level === "error");
    return {
      valid: false,
      reason: issue
        ? `Fundamentals data did not pass validation: ${issue.where}: ${issue.message}`
        : "Fundamentals data did not pass validation.",
    };
  }

  const data = validation.data;
  return {
    valid: true,
    data: {
      symbol: data.symbol,
      market: data.market,
      currency: data.currency,
      fiscalYearEnd: data.fiscalYearEnd,
      provenance: { ...data.provenance },
      annual: data.annual.map(calculatePeriod),
      quarterly: data.quarterly.map(calculatePeriod),
      ...(data.notes ? { notes: [...data.notes] } : {}),
    },
  };
}
