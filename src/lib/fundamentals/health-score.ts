import type {
  FinancialGrowthCalculation,
  FinancialGrowthData,
  PeriodFinancialGrowth,
} from "./growth";
import type {
  FinancialRatioCalculation,
  FinancialRatioData,
  PeriodFinancialRatios,
  RatioValue,
} from "./ratios";
import type { FundamentalsProvenance, FiscalPeriod, SourceFiling } from "./types";

export type FinancialHealthCategoryName = "profitability" | "liquidity" | "leverage" | "efficiency" | "growth";

export interface FinancialHealthCategoryScore {
  score: number | null;
  metric: string | null;
  value: number | null;
  reason: string | null;
  explanation: string;
}

export interface FinancialHealthCoverage {
  scoredCategories: number;
  totalCategories: 5;
  ratio: number;
}

export interface FinancialHealthConfidence {
  level: "high" | "moderate" | "low" | "insufficient";
  explanation: string;
}

export interface FinancialHealthSources {
  ratios: SourceFiling[] | null;
  growth: SourceFiling[] | null;
  growthComparison: PeriodFinancialGrowth["comparison"];
}

export interface PeriodFinancialHealth {
  period: FiscalPeriod;
  sources: FinancialHealthSources;
  categories: Record<FinancialHealthCategoryName, FinancialHealthCategoryScore>;
  overallScore: number | null;
  overallExplanation: string;
  coverage: FinancialHealthCoverage;
  confidence: FinancialHealthConfidence;
  methodology: string[];
  limitations: string[];
}

export interface FinancialHealthData {
  symbol: FinancialRatioData["symbol"];
  market: FinancialRatioData["market"];
  currency: FinancialRatioData["currency"];
  fiscalYearEnd: FinancialRatioData["fiscalYearEnd"];
  provenance: FundamentalsProvenance;
  annual: PeriodFinancialHealth[];
  quarterly: PeriodFinancialHealth[];
}

export type FinancialHealthCalculation =
  | { valid: true; data: FinancialHealthData }
  | { valid: false; reason: string };

type ScoreBand = {
  matches: (value: number) => boolean;
  score: number;
  description: string;
};

interface MetricCandidate {
  metric: string;
  value: number | null;
  reason: string | null;
  unit: "percent" | "multiple";
  bands: readonly ScoreBand[];
}

const MARGIN_BANDS: readonly ScoreBand[] = [
  { matches: (value) => value <= 0, score: 0, description: "<=0%" },
  { matches: (value) => value < 0.05, score: 25, description: ">0% to <5%" },
  { matches: (value) => value < 0.1, score: 50, description: "5% to <10%" },
  { matches: (value) => value < 0.2, score: 75, description: "10% to <20%" },
  { matches: () => true, score: 100, description: ">=20%" },
];

const GROSS_MARGIN_BANDS: readonly ScoreBand[] = [
  { matches: (value) => value <= 0, score: 0, description: "<=0%" },
  { matches: (value) => value < 0.1, score: 25, description: ">0% to <10%" },
  { matches: (value) => value < 0.2, score: 50, description: "10% to <20%" },
  { matches: (value) => value < 0.4, score: 75, description: "20% to <40%" },
  { matches: () => true, score: 100, description: ">=40%" },
];

const RETURN_BANDS: readonly ScoreBand[] = [
  { matches: (value) => value <= 0, score: 0, description: "<=0%" },
  { matches: (value) => value < 0.02, score: 25, description: ">0% to <2%" },
  { matches: (value) => value < 0.05, score: 50, description: "2% to <5%" },
  { matches: (value) => value < 0.1, score: 75, description: "5% to <10%" },
  { matches: () => true, score: 100, description: ">=10%" },
];

const CURRENT_RATIO_BANDS: readonly ScoreBand[] = [
  { matches: (value) => value < 0.75, score: 0, description: "<0.75x" },
  { matches: (value) => value < 1, score: 25, description: "0.75x to <1x" },
  { matches: (value) => value < 1.25, score: 50, description: "1x to <1.25x" },
  { matches: (value) => value < 2, score: 75, description: "1.25x to <2x" },
  { matches: () => true, score: 100, description: ">=2x" },
];

const QUICK_RATIO_BANDS: readonly ScoreBand[] = [
  { matches: (value) => value < 0.5, score: 0, description: "<0.5x" },
  { matches: (value) => value < 0.75, score: 25, description: "0.5x to <0.75x" },
  { matches: (value) => value < 1, score: 50, description: "0.75x to <1x" },
  { matches: (value) => value < 1.5, score: 75, description: "1x to <1.5x" },
  { matches: () => true, score: 100, description: ">=1.5x" },
];

const CASH_RATIO_BANDS: readonly ScoreBand[] = [
  { matches: (value) => value < 0.1, score: 0, description: "<0.1x" },
  { matches: (value) => value < 0.2, score: 25, description: "0.1x to <0.2x" },
  { matches: (value) => value < 0.5, score: 50, description: "0.2x to <0.5x" },
  { matches: (value) => value < 1, score: 75, description: "0.5x to <1x" },
  { matches: () => true, score: 100, description: ">=1x" },
];

const LEVERAGE_BANDS: readonly ScoreBand[] = [
  { matches: (value) => value < 0, score: 0, description: "negative liabilities-to-equity" },
  { matches: (value) => value < 0.5, score: 100, description: "<0.5x" },
  { matches: (value) => value < 1, score: 80, description: "0.5x to <1x" },
  { matches: (value) => value < 2, score: 60, description: "1x to <2x" },
  { matches: (value) => value < 3, score: 30, description: "2x to <3x" },
  { matches: () => true, score: 0, description: ">=3x" },
];

const ASSET_TURNOVER_BANDS: readonly ScoreBand[] = [
  { matches: (value) => value < 0, score: 0, description: "negative asset turnover" },
  { matches: (value) => value < 0.5, score: 25, description: "0x to <0.5x" },
  { matches: (value) => value < 1, score: 50, description: "0.5x to <1x" },
  { matches: (value) => value < 1.5, score: 75, description: "1x to <1.5x" },
  { matches: () => true, score: 100, description: ">=1.5x" },
];

const GROWTH_BANDS: readonly ScoreBand[] = [
  { matches: (value) => value < -0.1, score: 0, description: "<-10%" },
  { matches: (value) => value < 0, score: 25, description: "-10% to <0%" },
  { matches: (value) => value < 0.05, score: 50, description: "0% to <5%" },
  { matches: (value) => value < 0.1, score: 75, description: "5% to <10%" },
  { matches: () => true, score: 100, description: ">=10%" },
];

const LIMITATIONS = [
  "Thresholds are universal heuristics, not industry-calibrated; scores should not be used to compare companies across industries.",
  "This is a deterministic data summary, not an investment recommendation, credit rating, or price prediction.",
  "Coverage confidence describes only how many categories have usable metrics; it is not statistical confidence.",
];

const METHODOLOGY = [
  "Each category scores only its first available metric: profitability prefers operating margin, net margin, gross margin, ROA, then ROE; liquidity prefers current, quick, then cash ratio; leverage uses liabilities-to-equity; efficiency uses asset turnover; growth prefers revenue, operating profit, net income, then EPS growth.",
  "The overall score is the unweighted mean of scored categories. Unavailable categories are excluded, not scored as zero.",
  "Each category explanation identifies the selected metric, its threshold band, and the score assigned by that band.",
];

function formatValue(value: number, unit: MetricCandidate["unit"]): string {
  if (unit === "percent") return `${(value * 100).toFixed(2)}%`;
  return `${value.toFixed(2)}x`;
}

function unavailableCategory(reason: string): FinancialHealthCategoryScore {
  return {
    score: null,
    metric: null,
    value: null,
    reason,
    explanation: `Not scored: ${reason} Missing metrics are excluded, not treated as zero.`,
  };
}

function scoreMetric(candidate: MetricCandidate): FinancialHealthCategoryScore {
  if (candidate.value === null) return unavailableCategory(candidate.reason ?? `${candidate.metric} is unavailable.`);
  if (!Number.isFinite(candidate.value)) return unavailableCategory(`${candidate.metric} is not finite.`);

  const band = candidate.bands.find((item) => item.matches(candidate.value as number));
  if (!band) return unavailableCategory(`${candidate.metric} does not match a scoring band.`);

  const formatted = formatValue(candidate.value, candidate.unit);
  return {
    score: band.score,
    metric: candidate.metric,
    value: candidate.value,
    reason: null,
    explanation: `${candidate.metric} is ${formatted}; its ${band.description} band scores ${band.score}/100.`,
  };
}

function selectedMetric(
  candidates: MetricCandidate[],
  category: string,
): FinancialHealthCategoryScore {
  // Use one priority-selected signal per category so related metrics are not counted repeatedly.
  const available = candidates.find((candidate) => candidate.value !== null);
  if (available) return scoreMetric(available);

  const reasons = candidates
    .map((candidate) => candidate.reason)
    .filter((reason): reason is string => reason !== null);
  return unavailableCategory(reasons.length
    ? `${category} metrics are unavailable. ${reasons.join(" ")}`
    : `No validated ${category.toLowerCase()} metric is available.`);
}

function ratioCandidate(metric: string, value: RatioValue, unit: MetricCandidate["unit"], bands: readonly ScoreBand[]): MetricCandidate {
  return { metric, value: value.value, reason: value.reason, unit, bands };
}

function profitabilityScore(period: PeriodFinancialRatios): FinancialHealthCategoryScore {
  return selectedMetric([
    ratioCandidate("Operating profit margin", period.profitability.operatingProfitMargin, "percent", MARGIN_BANDS),
    ratioCandidate("Net profit margin", period.profitability.netProfitMargin, "percent", MARGIN_BANDS),
    ratioCandidate("Gross profit margin", period.profitability.grossProfitMargin, "percent", GROSS_MARGIN_BANDS),
    ratioCandidate("Return on assets", period.profitability.returnOnAssets, "percent", RETURN_BANDS),
    ratioCandidate("Return on equity", period.profitability.returnOnEquity, "percent", MARGIN_BANDS),
  ], "Profitability");
}

function liquidityScore(period: PeriodFinancialRatios): FinancialHealthCategoryScore {
  return selectedMetric([
    ratioCandidate("Current ratio", period.liquidity.currentRatio, "multiple", CURRENT_RATIO_BANDS),
    ratioCandidate("Quick ratio", period.liquidity.quickRatio, "multiple", QUICK_RATIO_BANDS),
    ratioCandidate("Cash ratio", period.liquidity.cashRatio, "multiple", CASH_RATIO_BANDS),
  ], "Liquidity");
}

function leverageScore(period: PeriodFinancialRatios): FinancialHealthCategoryScore {
  return scoreMetric(ratioCandidate("Liabilities-to-equity ratio", period.leverage.liabilitiesToEquity, "multiple", LEVERAGE_BANDS));
}

function efficiencyScore(period: PeriodFinancialRatios): FinancialHealthCategoryScore {
  return scoreMetric(ratioCandidate("Asset turnover", period.efficiency.assetTurnover, "multiple", ASSET_TURNOVER_BANDS));
}

function growthScore(period: PeriodFinancialGrowth | null, mismatchReason?: string): FinancialHealthCategoryScore {
  if (!period) {
    return unavailableCategory(mismatchReason ?? "No growth metrics match this exact reporting period.");
  }
  if (mismatchReason) return unavailableCategory(mismatchReason);

  const epsMetric = period.epsGrowth.basis
    ? `${period.epsGrowth.basis === "basic" ? "Basic" : "Diluted"} EPS growth`
    : "EPS growth";
  return selectedMetric([
    { metric: "Revenue growth", value: period.revenueGrowth.value, reason: period.revenueGrowth.reason, unit: "percent", bands: GROWTH_BANDS },
    { metric: "Operating profit growth", value: period.operatingProfitGrowth.value, reason: period.operatingProfitGrowth.reason, unit: "percent", bands: GROWTH_BANDS },
    { metric: "Net income growth", value: period.netIncomeGrowth.value, reason: period.netIncomeGrowth.reason, unit: "percent", bands: GROWTH_BANDS },
    { metric: epsMetric, value: period.epsGrowth.value, reason: period.epsGrowth.reason, unit: "percent", bands: GROWTH_BANDS },
  ], "Growth");
}

function samePeriod(a: FiscalPeriod, b: FiscalPeriod): boolean {
  return a.type === b.type &&
    a.fiscalYear === b.fiscalYear &&
    a.fiscalQuarter === b.fiscalQuarter &&
    a.periodStart === b.periodStart &&
    a.periodEnd === b.periodEnd &&
    a.filedAt === b.filedAt;
}

function sameSources(a?: SourceFiling[], b?: SourceFiling[]): boolean {
  if (!a || !b) return a === b;
  if (a.length !== b.length) return false;
  return a.every((source, index) =>
    source.accessionNumber === b[index].accessionNumber &&
    source.form === b[index].form &&
    source.filedAt === b[index].filedAt,
  );
}

function sameCompanyContext(ratios: FinancialRatioData, growth: FinancialGrowthData): boolean {
  return ratios.symbol === growth.symbol &&
    ratios.market === growth.market &&
    ratios.currency === growth.currency &&
    ratios.fiscalYearEnd === growth.fiscalYearEnd &&
    ratios.provenance.source === growth.provenance.source &&
    ratios.provenance.origin === growth.provenance.origin &&
    ratios.provenance.fetchedAt === growth.provenance.fetchedAt;
}

function categorySet(period: PeriodFinancialRatios, growth: PeriodFinancialGrowth | null, growthMismatch?: string) {
  return {
    profitability: profitabilityScore(period),
    liquidity: liquidityScore(period),
    leverage: leverageScore(period),
    efficiency: efficiencyScore(period),
    growth: growthScore(growth, growthMismatch),
  };
}

function calculateOverall(categories: Record<FinancialHealthCategoryName, FinancialHealthCategoryScore>): {
  score: number | null;
  explanation: string;
  coverage: FinancialHealthCoverage;
  confidence: FinancialHealthConfidence;
} {
  const available = Object.entries(categories).filter(([, category]) => category.score !== null);
  const scoredCategories = available.length;
  const coverage: FinancialHealthCoverage = { scoredCategories, totalCategories: 5, ratio: scoredCategories / 5 };
  const score = scoredCategories
    ? Math.round((available.reduce((total, [, category]) => total + (category.score ?? 0), 0) / scoredCategories) * 100) / 100
    : null;
  const included = available.map(([category]) => category);
  const excluded = 5 - scoredCategories;
  const explanation = score === null
    ? "Not scored: no category has an available validated metric; missing categories are not counted as zero."
    : `Overall score ${score}/100 is the equal-weight average of ${scoredCategories} available categories (${included.join(", ")}); ${excluded} unavailable ${excluded === 1 ? "category was" : "categories were"} excluded.`;
  const level: FinancialHealthConfidence["level"] = scoredCategories === 0
    ? "insufficient"
    : scoredCategories <= 2
      ? "low"
      : scoredCategories <= 4
        ? "moderate"
        : "high";
  const confidence: FinancialHealthConfidence = {
    level,
    explanation: `${scoredCategories}/5 categories are scored (${Math.round(coverage.ratio * 100)}% coverage). Coverage bands are high=5, moderate=3-4, low=1-2, and insufficient=0. This level reflects data coverage only, not the reliability of the provider or predictive certainty.`,
  };

  return { score, explanation, coverage, confidence };
}

function calculatePeriod(
  period: PeriodFinancialRatios,
  growthPeriod: PeriodFinancialGrowth | null,
  growthMismatch?: string,
): PeriodFinancialHealth {
  const categories = categorySet(period, growthPeriod, growthMismatch);
  const overall = calculateOverall(categories);
  return {
    period: { ...period.period },
    sources: {
      ratios: period.sources?.map((source) => ({ ...source })) ?? null,
      growth: growthPeriod?.sources?.map((source) => ({ ...source })) ?? null,
      growthComparison: growthPeriod?.comparison
        ? {
            period: { ...growthPeriod.comparison.period },
            ...(growthPeriod.comparison.sources ? { sources: growthPeriod.comparison.sources.map((source) => ({ ...source })) } : {}),
          }
        : null,
    },
    categories,
    overallScore: overall.score,
    overallExplanation: overall.explanation,
    coverage: overall.coverage,
    confidence: overall.confidence,
    methodology: [...METHODOLOGY],
    limitations: [...LIMITATIONS],
  };
}

function scorePeriods(
  ratios: PeriodFinancialRatios[],
  growth: PeriodFinancialGrowth[],
): PeriodFinancialHealth[] {
  return ratios.map((period) => {
    const matches = growth.filter((candidate) => samePeriod(candidate.period, period.period));
    if (matches.length === 0) return calculatePeriod(period, null);
    if (matches.length > 1) {
      return calculatePeriod(period, null, "More than one growth result matches this reporting period.");
    }

    const growthPeriod = matches[0];
    if (!sameSources(period.sources, growthPeriod.sources)) {
      return calculatePeriod(period, growthPeriod, "Ratio and growth metrics have different source filings for this reporting period.");
    }
    return calculatePeriod(period, growthPeriod);
  });
}

/**
 * Score each period independently from the validated ratio and growth calculator outputs.
 * One representative metric is selected per category; unavailable categories are excluded
 * from the equal-weight overall score rather than treated as zero.
 */
export function calculateFinancialHealth(
  ratios: FinancialRatioCalculation,
  growth: FinancialGrowthCalculation,
): FinancialHealthCalculation {
  if (!ratios.valid) return { valid: false, reason: `Ratio calculations are invalid: ${ratios.reason}` };
  if (!growth.valid) return { valid: false, reason: `Growth calculations are invalid: ${growth.reason}` };
  if (!sameCompanyContext(ratios.data, growth.data)) {
    return { valid: false, reason: "Ratio and growth calculations have different company, currency, provider, or fetch provenance." };
  }

  return {
    valid: true,
    data: {
      symbol: ratios.data.symbol,
      market: ratios.data.market,
      currency: ratios.data.currency,
      fiscalYearEnd: ratios.data.fiscalYearEnd,
      provenance: { ...ratios.data.provenance },
      annual: scorePeriods(ratios.data.annual, growth.data.annual),
      quarterly: scorePeriods(ratios.data.quarterly, growth.data.quarterly),
    },
  };
}
