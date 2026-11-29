import { describe, expect, it } from "vitest";
import { calculateFinancialGrowth } from "./growth";
import { validateFundamentals } from "./validate";
import type { CompanyFundamentals, FinancialStatementSet } from "./types";

const NOW = new Date("2026-11-27T12:00:00Z");

function set(
  type: "annual" | "quarterly",
  fiscalYear: number,
  fiscalQuarter: 1 | 2 | 3 | 4 | null,
  periodStart: string,
  periodEnd: string,
  overrides: Partial<FinancialStatementSet> = {},
): FinancialStatementSet {
  return {
    period: { type, fiscalYear, fiscalQuarter, periodStart, periodEnd, filedAt: null },
    income: {
      revenue: 1000, costOfRevenue: 600, grossProfit: 400, operatingExpenses: 200, operatingIncome: 200, interestExpense: 10,
      pretaxIncome: 190, incomeTax: 50, netIncome: 140, epsBasic: 1.5, epsDiluted: 1.4, sharesBasic: 100, sharesDiluted: 101,
    },
    balance: null,
    cashFlow: null,
    ...overrides,
  };
}

function company(overrides: Partial<CompanyFundamentals> = {}): CompanyFundamentals {
  return {
    symbol: "TCS",
    market: "NSE",
    currency: "INR",
    fiscalYearEnd: "03-31",
    annual: [
      set("annual", 2025, null, "2024-04-01", "2025-03-31"),
      set("annual", 2026, null, "2025-04-01", "2026-03-31"),
    ],
    quarterly: [
      set("quarterly", 2025, 2, "2024-07-01", "2024-09-30"),
      set("quarterly", 2026, 2, "2025-07-01", "2025-09-30"),
    ],
    provenance: { source: "test-provider", origin: "real", fetchedAt: NOW.toISOString() },
    ...overrides,
  };
}

function calculate(input: unknown) {
  return calculateFinancialGrowth(validateFundamentals(input, { expectedCurrency: "INR", now: NOW }));
}

function validData(input: unknown = company()) {
  const result = calculate(input);
  if (!result.valid) throw new Error(result.reason);
  return result.data;
}

describe("calculateFinancialGrowth", () => {
  it("calculates YoY growth for matching annual periods and equivalent quarters", () => {
    const baseAnnual = set("annual", 2025, null, "2024-04-01", "2025-03-31");
    const baseQuarter = set("quarterly", 2025, 2, "2024-07-01", "2024-09-30");
    const input = company({
      annual: [
        { ...baseAnnual, sources: [{ accessionNumber: "0000320193-25-000026", form: "10-K", filedAt: "2025-05-01" }] },
        set("annual", 2026, null, "2025-04-01", "2026-03-31", {
          income: {
            ...set("annual", 2026, null, "2025-04-01", "2026-03-31").income!,
            revenue: 1200, operatingIncome: 250, netIncome: 160, epsBasic: 1.8, epsDiluted: 1.68,
          },
          sources: [{ accessionNumber: "0000320193-26-000026", form: "10-K", filedAt: "2026-05-01" }],
        }),
      ],
      quarterly: [
        { ...baseQuarter, income: { ...baseQuarter.income!, revenue: 400, operatingIncome: 80, netIncome: 40, epsBasic: 0.4 } },
        set("quarterly", 2026, 2, "2025-07-01", "2025-09-30", {
          income: { ...baseQuarter.income!, revenue: 500, operatingIncome: 100, netIncome: 60, epsBasic: 0.6 },
        }),
      ],
    });
    const result = calculate(input);
    expect(result.valid).toBe(true);
    if (!result.valid) return;

    expect(result.data.annual[0]).toMatchObject({
      period: input.annual[1].period,
      sources: input.annual[1].sources,
      comparison: { period: input.annual[0].period, sources: input.annual[0].sources },
      revenueGrowth: { reason: null },
      operatingProfitGrowth: { reason: null },
      netIncomeGrowth: { reason: null },
      epsGrowth: { reason: null, basis: "basic" },
    });
    expect(result.data.annual[0].revenueGrowth.value).toBeCloseTo(0.2);
    expect(result.data.annual[0].operatingProfitGrowth.value).toBeCloseTo(0.25);
    expect(result.data.annual[0].netIncomeGrowth.value).toBeCloseTo(160 / 140 - 1);
    expect(result.data.annual[0].epsGrowth.value).toBeCloseTo(0.2);
    expect(result.data.quarterly[0].revenueGrowth).toEqual({ value: 0.25, reason: null });
    expect(result.data.quarterly[0].operatingProfitGrowth).toEqual({ value: 0.25, reason: null });
    expect(result.data.quarterly[0].netIncomeGrowth).toEqual({ value: 0.5, reason: null });
    expect(result.data.quarterly[0].epsGrowth.value).toBeCloseTo(0.5);
    expect(result.data.quarterly[0].epsGrowth).toMatchObject({ reason: null, basis: "basic" });
    expect(result.data).toMatchObject({
      symbol: "TCS",
      market: "NSE",
      currency: "INR",
      fiscalYearEnd: "03-31",
      provenance: input.provenance,
    });
  });

  it("returns explicit reasons for missing prior periods, statements, and values", () => {
    const annual = set("annual", 2026, null, "2025-04-01", "2026-03-31", {
      income: { ...set("annual", 2026, null, "2025-04-01", "2026-03-31").income!, revenue: null, operatingIncome: null, epsBasic: null, epsDiluted: null },
    });
    const result = validData(company({
      annual: [annual],
      quarterly: [set("quarterly", 2026, 2, "2025-07-01", "2025-09-30", { income: null })],
    }));

    expect(result.annual[0].revenueGrowth).toEqual({ value: null, reason: "No annual period from the prior fiscal year is available." });
    expect(result.annual[0].epsGrowth.reason).toMatch(/No annual period/);
    expect(result.quarterly[0].revenueGrowth).toEqual({ value: null, reason: "No equivalent quarter from the prior fiscal year is available." });
    expect(result.annual[0].comparison).toBeNull();

    const withPrior = validData(company({
      annual: [
        set("annual", 2025, null, "2024-04-01", "2025-03-31", { income: null }),
        annual,
      ],
      quarterly: [],
    }));
    expect(withPrior.annual[0].revenueGrowth).toEqual({ value: null, reason: "Revenue is not reported for the current period." });
    expect(withPrior.annual[0].operatingProfitGrowth).toEqual({ value: null, reason: "Operating profit is not reported for the current period." });
    expect(withPrior.annual[0].netIncomeGrowth).toEqual({ value: null, reason: "Net income is not reported for the prior-year period." });
    expect(withPrior.annual[0].epsGrowth.reason).toMatch(/Comparable basic or diluted EPS/);
    expect(withPrior.annual[0].comparison).not.toBeNull();
  });

  it("handles zero and negative prior values without misleading growth", () => {
    const previous = set("annual", 2025, null, "2024-04-01", "2025-03-31", {
      income: { ...set("annual", 2025, null, "2024-04-01", "2025-03-31").income!, revenue: 0, operatingIncome: -10, netIncome: -20, epsBasic: -0.2, epsDiluted: -0.2 },
    });
    const current = set("annual", 2026, null, "2025-04-01", "2026-03-31", {
      income: { ...set("annual", 2026, null, "2025-04-01", "2026-03-31").income!, revenue: 100, operatingIncome: 20, netIncome: 40, epsBasic: 0.4, epsDiluted: 0.4 },
    });
    const result = validData(company({ annual: [previous, current], quarterly: [] })).annual[0];

    expect(result.revenueGrowth).toEqual({ value: null, reason: "Revenue growth is undefined because the prior-year value is zero." });
    expect(result.operatingProfitGrowth).toEqual({ value: null, reason: "Operating profit growth is not comparable because the prior-year value is negative." });
    expect(result.netIncomeGrowth.reason).toMatch(/prior-year value is negative/);
    expect(result.epsGrowth).toEqual({
      value: null,
      reason: "Basic EPS growth is not comparable because the prior-year value is negative.",
      basis: "basic",
    });
  });

  it("calculates losses against a positive prior value without clamping", () => {
    const previous = set("annual", 2025, null, "2024-04-01", "2025-03-31");
    const current = set("annual", 2026, null, "2025-04-01", "2026-03-31", {
      income: { ...set("annual", 2026, null, "2025-04-01", "2026-03-31").income!, revenue: -100, netIncome: -70, epsBasic: -0.3 },
    });
    const result = validData(company({ annual: [previous, current], quarterly: [] })).annual[0];

    expect(result.revenueGrowth.value).toBe(-1.1);
    expect(result.netIncomeGrowth.value).toBe(-1.5);
    expect(result.epsGrowth.value).toBe(-1.2);
  });

  it("uses a consistent diluted EPS pair when basic EPS is unavailable", () => {
    const previous = set("annual", 2025, null, "2024-04-01", "2025-03-31", {
      income: { ...set("annual", 2025, null, "2024-04-01", "2025-03-31").income!, epsBasic: null, epsDiluted: 1 },
    });
    const current = set("annual", 2026, null, "2025-04-01", "2026-03-31", {
      income: { ...set("annual", 2026, null, "2025-04-01", "2026-03-31").income!, epsBasic: null, epsDiluted: 1.25 },
    });
    const result = validData(company({ annual: [previous, current], quarterly: [] })).annual[0];

    expect(result.epsGrowth).toEqual({ value: 0.25, reason: null, basis: "diluted" });
  });

  it("does not mix basic and diluted EPS when no single basis is reported in both periods", () => {
    const previous = set("annual", 2025, null, "2024-04-01", "2025-03-31", {
      income: { ...set("annual", 2025, null, "2024-04-01", "2025-03-31").income!, epsBasic: null, epsDiluted: 1 },
    });
    const current = set("annual", 2026, null, "2025-04-01", "2026-03-31", {
      income: { ...set("annual", 2026, null, "2025-04-01", "2026-03-31").income!, epsBasic: 1.25, epsDiluted: null },
    });
    const result = validData(company({ annual: [previous, current], quarterly: [] })).annual[0];

    expect(result.epsGrowth).toEqual({
      value: null,
      reason: "Comparable basic or diluted EPS is not reported for both periods.",
      basis: null,
    });
  });

  it("refuses to compare periods with changed reporting boundaries", () => {
    const previous = set("quarterly", 2025, 2, "2024-07-01", "2024-09-30");
    const changedBoundaries = set("quarterly", 2026, 2, "2025-08-01", "2025-10-31");
    const result = validData(company({ annual: [], quarterly: [previous, changedBoundaries] })).quarterly[0];

    expect(result.comparison).toBeNull();
    expect(result.revenueGrowth).toEqual({
      value: null,
      reason: "The prior-year period has different reporting boundaries, so growth is not comparable.",
    });
    expect(result.epsGrowth.reason).toMatch(/different reporting boundaries/);
  });

  it("does not use a quarterly period as an annual comparison or vice versa", () => {
    const annual = set("annual", 2026, null, "2025-04-01", "2026-03-31");
    const quarter = set("quarterly", 2025, 4, "2025-01-01", "2025-03-31");
    const result = validData(company({ annual: [annual], quarterly: [quarter] }));

    expect(result.annual[0].comparison).toBeNull();
    expect(result.annual[0].revenueGrowth.reason).toMatch(/No annual period/);
    expect(result.quarterly[0].comparison).toBeNull();
    expect(result.quarterly[0].revenueGrowth.reason).toMatch(/No equivalent quarter/);
  });

  it("rejects fundamentals that did not pass validation", () => {
    const result = calculate(company({ currency: "USD" }));
    expect(result).toMatchObject({ valid: false, reason: expect.stringMatching(/did not pass validation: currency/) });
  });
});
