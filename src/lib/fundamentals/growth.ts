import type { FundamentalsValidation } from "./validate";
import type {
  CompanyFundamentals,
  FinancialStatementSet,
  FiscalPeriod,
  FundamentalsProvenance,
  SourceFiling,
} from "./types";

export interface GrowthValue {
  /** Growth is a decimal (e.g. 0.1 = 10%). */
  value: number | null;
  /** Null when growth was calculated. */
  reason: string | null;
}

export interface EpsGrowthValue extends GrowthValue {
  basis: "basic" | "diluted" | null;
}

export interface PriorPeriodContext {
  period: FiscalPeriod;
  sources?: SourceFiling[];
}

export interface PeriodFinancialGrowth {
  period: FiscalPeriod;
  sources?: SourceFiling[];
  comparison: PriorPeriodContext | null;
  revenueGrowth: GrowthValue;
  operatingProfitGrowth: GrowthValue;
  netIncomeGrowth: GrowthValue;
  epsGrowth: EpsGrowthValue;
}

export interface FinancialGrowthData {
  symbol: CompanyFundamentals["symbol"];
  market: CompanyFundamentals["market"];
  currency: CompanyFundamentals["currency"];
  fiscalYearEnd: CompanyFundamentals["fiscalYearEnd"];
  provenance: FundamentalsProvenance;
  annual: PeriodFinancialGrowth[];
  quarterly: PeriodFinancialGrowth[];
  notes?: string[];
}

export type FinancialGrowthCalculation =
  | { valid: true; data: FinancialGrowthData }
  | { valid: false; reason: string };

type PriorPeriodMatch =
  | { set: FinancialStatementSet; reason: null }
  | { set: null; reason: string };

function unavailable(reason: string): GrowthValue {
  return { value: null, reason };
}

function emptyEps(reason: string, basis: EpsGrowthValue["basis"] = null): EpsGrowthValue {
  return { ...unavailable(reason), basis };
}

function growth(current: number | null, previous: number | null, metric: string): GrowthValue {
  if (current === null) return unavailable(`${metric} is not reported for the current period.`);
  if (previous === null) return unavailable(`${metric} is not reported for the prior-year period.`);
  if (previous === 0) return unavailable(`${metric} growth is undefined because the prior-year value is zero.`);
  if (previous < 0) return unavailable(`${metric} growth is not comparable because the prior-year value is negative.`);

  const value = current / previous - 1;
  return Number.isFinite(value)
    ? { value, reason: null }
    : unavailable(`${metric} growth is outside the supported numeric range.`);
}

function sameMonthAndDay(a: string, b: string): boolean {
  return a.slice(5) === b.slice(5);
}

function findPriorPeriod(current: FinancialStatementSet, candidates: FinancialStatementSet[]): PriorPeriodMatch {
  const period = current.period;
  const priorYearCandidates = candidates.filter((candidate) =>
    candidate.period.fiscalYear === period.fiscalYear - 1 &&
    (period.type === "annual" || candidate.period.fiscalQuarter === period.fiscalQuarter),
  );

  if (priorYearCandidates.length === 0) {
    return {
      set: null,
      reason: period.type === "annual"
        ? "No annual period from the prior fiscal year is available."
        : "No equivalent quarter from the prior fiscal year is available.",
    };
  }

  const matchingBoundaries = priorYearCandidates.filter((candidate) =>
    sameMonthAndDay(candidate.period.periodStart, period.periodStart) &&
    sameMonthAndDay(candidate.period.periodEnd, period.periodEnd),
  );
  if (matchingBoundaries.length === 1) return { set: matchingBoundaries[0], reason: null };
  if (matchingBoundaries.length > 1) {
    return { set: null, reason: "More than one prior-year period has matching reporting boundaries." };
  }

  return { set: null, reason: "The prior-year period has different reporting boundaries, so growth is not comparable." };
}

function copiedContext(set: FinancialStatementSet): PriorPeriodContext {
  return {
    period: { ...set.period },
    ...(set.sources ? { sources: set.sources.map((source) => ({ ...source })) } : {}),
  };
}

function metricGrowth(
  current: FinancialStatementSet,
  prior: PriorPeriodMatch,
  field: "revenue" | "operatingIncome" | "netIncome",
  label: string,
): GrowthValue {
  if (!prior.set) return unavailable(prior.reason);
  return growth(current.income?.[field] ?? null, prior.set.income?.[field] ?? null, label);
}

function epsGrowth(current: FinancialStatementSet, prior: PriorPeriodMatch): EpsGrowthValue {
  if (!prior.set) return emptyEps(prior.reason);

  const currentIncome = current.income;
  const priorIncome = prior.set.income;
  const basis = currentIncome?.epsBasic !== null && currentIncome?.epsBasic !== undefined &&
      priorIncome?.epsBasic !== null && priorIncome?.epsBasic !== undefined
    ? "basic"
    : currentIncome?.epsDiluted !== null && currentIncome?.epsDiluted !== undefined &&
        priorIncome?.epsDiluted !== null && priorIncome?.epsDiluted !== undefined
      ? "diluted"
      : null;

  if (!basis) return emptyEps("Comparable basic or diluted EPS is not reported for both periods.");
  const values = growth(currentIncome?.[basis === "basic" ? "epsBasic" : "epsDiluted"] ?? null,
    priorIncome?.[basis === "basic" ? "epsBasic" : "epsDiluted"] ?? null, `${basis === "basic" ? "Basic" : "Diluted"} EPS`);
  return { ...values, basis };
}

function calculatePeriod(current: FinancialStatementSet, candidates: FinancialStatementSet[]): PeriodFinancialGrowth {
  const prior = findPriorPeriod(current, candidates);
  return {
    ...copiedContext(current),
    comparison: prior.set ? copiedContext(prior.set) : null,
    revenueGrowth: metricGrowth(current, prior, "revenue", "Revenue"),
    operatingProfitGrowth: metricGrowth(current, prior, "operatingIncome", "Operating profit"),
    netIncomeGrowth: metricGrowth(current, prior, "netIncome", "Net income"),
    epsGrowth: epsGrowth(current, prior),
  };
}

/**
 * Calculate year-over-year growth from validated statements. Annual periods only match annual
 * periods; quarterly periods only match the same fiscal quarter from the preceding fiscal year.
 */
export function calculateFinancialGrowth(validation: FundamentalsValidation): FinancialGrowthCalculation {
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
      annual: data.annual.map((current) => calculatePeriod(current, data.annual)),
      quarterly: data.quarterly.map((current) => calculatePeriod(current, data.quarterly)),
      ...(data.notes ? { notes: [...data.notes] } : {}),
    },
  };
}
