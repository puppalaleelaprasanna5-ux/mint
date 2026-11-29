import { describe, expect, it } from "vitest";
import { calculateFinancialGrowth } from "./growth";
import { calculateFinancialHealth } from "./health-score";
import { calculateFinancialRatios } from "./ratios";
import type { FinancialGrowthData } from "./growth";
import type { FinancialRatioData, RatioValue } from "./ratios";
import { validateFundamentals } from "./validate";
import type { CompanyFundamentals, FinancialStatementSet } from "./types";

const NOW = new Date("2026-11-27T12:00:00Z");

function set(
  type: "annual" | "quarterly",
  fiscalYear: number,
  fiscalQuarter: 1 | 2 | 3 | 4 | null,
  periodStart: string,
  periodEnd: string,
  accessionNumber: string,
): FinancialStatementSet {
  return {
    period: { type, fiscalYear, fiscalQuarter, periodStart, periodEnd, filedAt: null },
    income: {
      revenue: 1200, costOfRevenue: 700, grossProfit: 500, operatingExpenses: 260, operatingIncome: 240, interestExpense: 20,
      pretaxIncome: 220, incomeTax: 52, netIncome: 168, epsBasic: 2.4, epsDiluted: 2.35, sharesBasic: 70, sharesDiluted: 71,
    },
    balance: {
      cashAndEquivalents: 50, shortTermInvestments: 20, totalCurrentAssets: 300, totalAssets: 2000, totalCurrentLiabilities: 250,
      totalDebt: null, totalLiabilities: 1200, totalEquity: 800, sharesOutstanding: 70,
    },
    cashFlow: null,
    sources: [{ accessionNumber, form: type === "annual" ? "10-K" : "10-Q", filedAt: periodEnd }],
  };
}

function company(overrides: Partial<CompanyFundamentals> = {}): CompanyFundamentals {
  const priorAnnual = set("annual", 2025, null, "2024-04-01", "2025-03-31", "0000320193-25-000026");
  priorAnnual.income = { ...priorAnnual.income!, revenue: 1000, operatingIncome: 200, netIncome: 140, epsBasic: 2, epsDiluted: 1.95 };
  const priorQuarter = set("quarterly", 2025, 2, "2024-07-01", "2024-09-30", "0000320193-25-000027");
  priorQuarter.income = { ...priorQuarter.income!, revenue: 1000, operatingIncome: 200, netIncome: 140, epsBasic: 2, epsDiluted: 1.95 };
  return {
    symbol: "TCS",
    market: "NSE",
    currency: "INR",
    fiscalYearEnd: "03-31",
    annual: [
      priorAnnual,
      set("annual", 2026, null, "2025-04-01", "2026-03-31", "0000320193-26-000026"),
    ],
    quarterly: [
      priorQuarter,
      set("quarterly", 2026, 2, "2025-07-01", "2025-09-30", "0000320193-26-000027"),
    ],
    provenance: { source: "test-provider", origin: "real", fetchedAt: NOW.toISOString() },
    ...overrides,
  };
}

function calculations(input: unknown = company()) {
  const validation = validateFundamentals(input, { expectedCurrency: "INR", now: NOW });
  return {
    ratios: calculateFinancialRatios(validation),
    growth: calculateFinancialGrowth(validation),
  };
}

function score(input: unknown = company()) {
  const output = calculations(input);
  const result = calculateFinancialHealth(output.ratios, output.growth);
  if (!result.valid) throw new Error(result.reason);
  return result.data;
}

function scoreAfter(change: (ratios: FinancialRatioData, growth: FinancialGrowthData) => void) {
  const output = calculations();
  if (!output.ratios.valid || !output.growth.valid) throw new Error("Test fixture did not validate.");
  change(output.ratios.data, output.growth.data);
  const result = calculateFinancialHealth(output.ratios, output.growth);
  if (!result.valid) throw new Error(result.reason);
  return result.data.annual[0];
}

function ratioValue(value: number | null, reason: string | null = value === null ? "Not reported." : null): RatioValue {
  return { value, reason };
}

describe("calculateFinancialHealth", () => {
  it("scores each category from a representative metric and preserves provenance and filings", () => {
    const result = score();
    const annual = result.annual[0];

    expect(annual.categories).toMatchObject({
      profitability: { score: 100, metric: "Operating profit margin", value: 0.2 },
      liquidity: { score: 50, metric: "Current ratio", value: 1.2 },
      leverage: { score: 60, metric: "Liabilities-to-equity ratio", value: 1.5 },
      efficiency: { score: 50, metric: "Asset turnover", value: 0.6 },
      growth: { score: 100, metric: "Revenue growth" },
    });
    expect(annual.categories.growth.value).toBeCloseTo(0.2);
    expect(annual.overallScore).toBe(72);
    expect(annual.coverage).toEqual({ scoredCategories: 5, totalCategories: 5, ratio: 1 });
    expect(annual.confidence.level).toBe("high");
    expect(annual.overallExplanation).toMatch(/equal-weight average/);
    expect(annual.sources).toMatchObject({
      ratios: [{ accessionNumber: "0000320193-26-000026" }],
      growth: [{ accessionNumber: "0000320193-26-000026" }],
      growthComparison: { sources: [{ accessionNumber: "0000320193-25-000026" }] },
    });
    expect(result).toMatchObject({
      symbol: "TCS",
      market: "NSE",
      currency: "INR",
      provenance: { source: "test-provider", origin: "real", fetchedAt: NOW.toISOString() },
    });
    expect(annual.limitations.join(" ")).toMatch(/not industry-calibrated/);
    expect(annual.limitations.join(" ")).toMatch(/not an investment recommendation/);
  });

  it("does not double-count related metrics within a category", () => {
    const annual = scoreAfter((ratios, growth) => {
      const current = ratios.annual[0];
      current.profitability.grossProfitMargin = ratioValue(0.9);
      current.profitability.operatingProfitMargin = ratioValue(0.1);
      current.profitability.netProfitMargin = ratioValue(0.5);
      current.profitability.returnOnAssets = ratioValue(0.5);
      current.profitability.returnOnEquity = ratioValue(0.5);
      current.liquidity.currentRatio = ratioValue(1.2);
      current.liquidity.quickRatio = ratioValue(2);
      current.liquidity.cashRatio = ratioValue(2);
      growth.annual[0].revenueGrowth = { value: 0.02, reason: null };
      growth.annual[0].operatingProfitGrowth = { value: 0.5, reason: null };
      growth.annual[0].netIncomeGrowth = { value: 0.5, reason: null };
      growth.annual[0].epsGrowth = { value: 0.5, reason: null, basis: "basic" };
    });

    expect(annual.categories.profitability).toMatchObject({ metric: "Operating profit margin", score: 75 });
    expect(annual.categories.liquidity).toMatchObject({ metric: "Current ratio", score: 50 });
    expect(annual.categories.growth).toMatchObject({ metric: "Revenue growth", score: 50 });
  });

  it("uses available alternatives without scoring unavailable metrics as zero", () => {
    const annual = scoreAfter((ratios, growth) => {
      const current = ratios.annual[0];
      current.profitability.operatingProfitMargin = ratioValue(null, "Operating margin unavailable.");
      current.profitability.netProfitMargin = ratioValue(0.08);
      current.liquidity.currentRatio = ratioValue(null, "Current ratio unavailable.");
      current.liquidity.quickRatio = ratioValue(null, "Quick ratio unavailable.");
      current.liquidity.cashRatio = ratioValue(0.6);
      growth.annual[0].revenueGrowth = { value: null, reason: "Revenue growth unavailable." };
      growth.annual[0].operatingProfitGrowth = { value: 0.07, reason: null };
    });

    expect(annual.categories.profitability).toMatchObject({ metric: "Net profit margin", score: 50 });
    expect(annual.categories.liquidity).toMatchObject({ metric: "Cash ratio", score: 75 });
    expect(annual.categories.growth).toMatchObject({ metric: "Operating profit growth", score: 75 });
  });

  it("excludes missing categories from the overall score and reports low coverage", () => {
    const annual = scoreAfter((ratios, growth) => {
      const current = ratios.annual[0];
      current.profitability.operatingProfitMargin = ratioValue(null);
      current.profitability.netProfitMargin = ratioValue(null);
      current.profitability.grossProfitMargin = ratioValue(null);
      current.profitability.returnOnAssets = ratioValue(null);
      current.profitability.returnOnEquity = ratioValue(null);
      current.liquidity.currentRatio = ratioValue(null);
      current.liquidity.quickRatio = ratioValue(null);
      current.liquidity.cashRatio = ratioValue(null);
      current.efficiency.assetTurnover = ratioValue(null);
      growth.annual[0].revenueGrowth = { value: null, reason: "No revenue growth." };
      growth.annual[0].operatingProfitGrowth = { value: null, reason: "No operating profit growth." };
      growth.annual[0].netIncomeGrowth = { value: null, reason: "No net income growth." };
      growth.annual[0].epsGrowth = { value: null, reason: "No EPS growth.", basis: null };
    });

    expect(annual.categories.profitability.score).toBeNull();
    expect(annual.categories.profitability.reason).toMatch(/unavailable/);
    expect(annual.categories.liquidity.score).toBeNull();
    expect(annual.categories.efficiency.score).toBeNull();
    expect(annual.categories.growth.score).toBeNull();
    expect(annual.categories.leverage.score).toBe(60);
    expect(annual.overallScore).toBe(60);
    expect(annual.coverage).toEqual({ scoredCategories: 1, totalCategories: 5, ratio: 0.2 });
    expect(annual.confidence.level).toBe("low");
    expect(annual.overallExplanation).toMatch(/4 unavailable categories were excluded/);
  });

  it("reports moderate coverage when three categories are available", () => {
    const annual = scoreAfter((ratios, growth) => {
      ratios.annual[0].liquidity.currentRatio = ratioValue(null);
      ratios.annual[0].liquidity.quickRatio = ratioValue(null);
      ratios.annual[0].liquidity.cashRatio = ratioValue(null);
      growth.annual[0].revenueGrowth = { value: null, reason: "Unavailable." };
      growth.annual[0].operatingProfitGrowth = { value: null, reason: "Unavailable." };
      growth.annual[0].netIncomeGrowth = { value: null, reason: "Unavailable." };
      growth.annual[0].epsGrowth = { value: null, reason: "Unavailable.", basis: null };
    });

    expect(annual.coverage.scoredCategories).toBe(3);
    expect(annual.confidence.level).toBe("moderate");
  });

  it("returns no overall score when all category metrics are unavailable", () => {
    const annual = scoreAfter((ratios, growth) => {
      const current = ratios.annual[0];
      current.profitability.operatingProfitMargin = ratioValue(null);
      current.profitability.netProfitMargin = ratioValue(null);
      current.profitability.grossProfitMargin = ratioValue(null);
      current.profitability.returnOnAssets = ratioValue(null);
      current.profitability.returnOnEquity = ratioValue(null);
      current.liquidity.currentRatio = ratioValue(null);
      current.liquidity.quickRatio = ratioValue(null);
      current.liquidity.cashRatio = ratioValue(null);
      current.leverage.liabilitiesToEquity = ratioValue(null);
      current.efficiency.assetTurnover = ratioValue(null);
      growth.annual[0].revenueGrowth = { value: null, reason: "Unavailable." };
      growth.annual[0].operatingProfitGrowth = { value: null, reason: "Unavailable." };
      growth.annual[0].netIncomeGrowth = { value: null, reason: "Unavailable." };
      growth.annual[0].epsGrowth = { value: null, reason: "Unavailable.", basis: null };
    });

    expect(annual.overallScore).toBeNull();
    expect(annual.coverage.scoredCategories).toBe(0);
    expect(annual.confidence.level).toBe("insufficient");
    expect(annual.overallExplanation).toMatch(/missing categories are not counted as zero/);
  });

  it.each([
    [0, 0],
    [0.0499, 25],
    [0.05, 50],
    [0.1, 75],
    [0.2, 100],
  ])("applies profitability boundaries at %s", (value, expected) => {
    const annual = scoreAfter((ratios) => {
      ratios.annual[0].profitability.operatingProfitMargin = ratioValue(value);
    });
    expect(annual.categories.profitability.score).toBe(expected);
  });

  it.each([
    [0.74, 0],
    [0.75, 25],
    [1, 50],
    [1.25, 75],
    [2, 100],
  ])("applies liquidity boundaries at %s", (value, expected) => {
    const annual = scoreAfter((ratios) => {
      ratios.annual[0].liquidity.currentRatio = ratioValue(value);
    });
    expect(annual.categories.liquidity.score).toBe(expected);
  });

  it.each([
    [-0.1, 0],
    [0, 100],
    [0.5, 80],
    [1, 60],
    [2, 30],
    [3, 0],
  ])("applies leverage boundaries at %s", (value, expected) => {
    const annual = scoreAfter((ratios) => {
      ratios.annual[0].leverage.liabilitiesToEquity = ratioValue(value);
    });
    expect(annual.categories.leverage.score).toBe(expected);
  });

  it.each([
    [-0.1, 0],
    [0, 25],
    [0.5, 50],
    [1, 75],
    [1.5, 100],
  ])("applies efficiency boundaries at %s", (value, expected) => {
    const annual = scoreAfter((ratios) => {
      ratios.annual[0].efficiency.assetTurnover = ratioValue(value);
    });
    expect(annual.categories.efficiency.score).toBe(expected);
  });

  it.each([
    [-0.1, 25],
    [0, 50],
    [0.05, 75],
    [0.1, 100],
  ])("applies growth boundaries at %s", (value, expected) => {
    const annual = scoreAfter((_ratios, growth) => {
      growth.annual[0].revenueGrowth = { value, reason: null };
    });
    expect(annual.categories.growth.score).toBe(expected);
  });

  it("does not use quarterly growth to fill a missing annual period", () => {
    const output = calculations();
    if (!output.ratios.valid || !output.growth.valid) throw new Error("Test fixture did not validate.");
    output.growth.data.annual = [];
    const result = calculateFinancialHealth(output.ratios, output.growth);
    expect(result.valid).toBe(true);
    if (!result.valid) return;

    expect(result.data.annual[0].categories.growth.score).toBeNull();
    expect(result.data.annual[0].categories.growth.reason).toMatch(/No growth metrics match/);
    expect(result.data.quarterly[0].categories.growth.score).not.toBeNull();
  });

  it("does not pair growth metrics when the exact reporting period differs", () => {
    const output = calculations();
    if (!output.ratios.valid || !output.growth.valid) throw new Error("Test fixture did not validate.");
    output.ratios.data.annual[0].period.periodEnd = "2026-03-30";
    const result = calculateFinancialHealth(output.ratios, output.growth);
    expect(result.valid).toBe(true);
    if (!result.valid) return;

    expect(result.data.annual[0].categories.growth.score).toBeNull();
    expect(result.data.annual[0].categories.growth.reason).toMatch(/No growth metrics match this exact reporting period/);
  });

  it("does not score growth when source filings differ, but preserves both sources", () => {
    const output = calculations();
    if (!output.ratios.valid || !output.growth.valid) throw new Error("Test fixture did not validate.");
    output.growth.data.annual[0].sources![0].form = "20-F";
    const result = calculateFinancialHealth(output.ratios, output.growth);
    expect(result.valid).toBe(true);
    if (!result.valid) return;

    const annual = result.data.annual[0];
    expect(annual.categories.growth.score).toBeNull();
    expect(annual.categories.growth.reason).toMatch(/different source filings/);
    expect(annual.sources.ratios?.[0].form).toBe("10-K");
    expect(annual.sources.growth?.[0].form).toBe("20-F");
  });

  it("rejects invalid calculations and mismatched company provenance", () => {
    const output = calculations();
    if (!output.ratios.valid || !output.growth.valid) throw new Error("Test fixture did not validate.");

    expect(calculateFinancialHealth({ valid: false, reason: "bad ratios" }, output.growth)).toEqual({
      valid: false,
      reason: "Ratio calculations are invalid: bad ratios",
    });
    expect(calculateFinancialHealth(output.ratios, { valid: false, reason: "bad growth" })).toEqual({
      valid: false,
      reason: "Growth calculations are invalid: bad growth",
    });

    output.growth.data.currency = "USD";
    expect(calculateFinancialHealth(output.ratios, output.growth)).toEqual({
      valid: false,
      reason: expect.stringMatching(/different company, currency, provider, or fetch provenance/),
    });
  });
});
