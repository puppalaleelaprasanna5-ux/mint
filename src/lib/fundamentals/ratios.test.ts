import { describe, expect, it } from "vitest";
import { calculateFinancialRatios } from "./ratios";
import { validateFundamentals } from "./validate";
import type { CompanyFundamentals, FinancialStatementSet } from "./types";

const NOW = new Date("2026-11-27T12:00:00Z");

function set(type: "annual" | "quarterly", periodEnd: string, overrides: Partial<FinancialStatementSet> = {}): FinancialStatementSet {
  const quarterly = type === "quarterly";
  const end = new Date(`${periodEnd}T00:00:00Z`);
  const year = end.getUTCFullYear();
  const month = end.getUTCMonth() + 1;
  const previousPeriodEnd = new Date(Date.UTC(year, month - (quarterly ? 3 : 12), 0));
  const periodStart = new Date(previousPeriodEnd.getTime() + 86_400_000).toISOString().slice(0, 10);
  const period: FinancialStatementSet["period"] = {
    type,
    fiscalYear: quarterly && month > 3 ? year + 1 : year,
    fiscalQuarter: quarterly ? (Math.floor(((month - 4 + 12) % 12) / 3) + 1) as 1 | 2 | 3 | 4 : null,
    periodStart,
    periodEnd,
    filedAt: null,
  };
  return {
    period,
    income: {
      revenue: 1000, costOfRevenue: 600, grossProfit: 400, operatingExpenses: 200, operatingIncome: 200, interestExpense: 10,
      pretaxIncome: 190, incomeTax: 50, netIncome: 140, epsBasic: 1.4, epsDiluted: 1.38, sharesBasic: 100, sharesDiluted: 101,
    },
    balance: {
      cashAndEquivalents: 50, shortTermInvestments: 20, totalCurrentAssets: 300, totalAssets: 2000, totalCurrentLiabilities: 250,
      totalDebt: null, totalLiabilities: 1200, totalEquity: 800, sharesOutstanding: 100,
    },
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
    annual: [set("annual", "2025-03-31"), set("annual", "2026-03-31")],
    quarterly: [set("quarterly", "2026-09-30")],
    provenance: { source: "test-provider", origin: "real", fetchedAt: NOW.toISOString() },
    ...overrides,
  };
}

function calculate(input: unknown) {
  return calculateFinancialRatios(validateFundamentals(input, { expectedCurrency: "INR", now: NOW }));
}

function validData(input: unknown = company()) {
  const result = calculate(input);
  if (!result.valid) throw new Error(result.reason);
  return result.data;
}

describe("calculateFinancialRatios", () => {
  it("calculates supported ratios from matching statements and preserves reporting context", () => {
    const input = company({
      annual: [{
        ...set("annual", "2026-03-31"),
        sources: [{ accessionNumber: "0000320193-26-000026", form: "10-K", filedAt: "2026-05-01" }],
      }],
      quarterly: [set("quarterly", "2026-09-30", {
        income: { ...set("quarterly", "2026-09-30").income!, revenue: 500, grossProfit: 150, operatingIncome: 75, netIncome: 50 },
      })],
    });
    const result = calculate(input);
    expect(result.valid).toBe(true);
    if (!result.valid) return;

    expect(result.data.annual[0]).toMatchObject({
      period: input.annual[0].period,
      sources: input.annual[0].sources,
      profitability: {
        grossProfitMargin: { value: 0.4, reason: null },
        operatingProfitMargin: { value: 0.2, reason: null },
        netProfitMargin: { value: 0.14, reason: null },
        returnOnAssets: { value: 0.07, reason: null },
        returnOnEquity: { value: 0.175, reason: null },
      },
      liquidity: {
        currentRatio: { value: 1.2, reason: null },
        quickRatio: { value: null, reason: expect.stringMatching(/inventory or receivables/) },
        cashRatio: { value: 0.28, reason: null },
      },
      efficiency: { assetTurnover: { value: 0.5, reason: null } },
      leverage: { liabilitiesToEquity: { value: 1.5, reason: null } },
    });
    expect(result.data.quarterly[0].profitability.grossProfitMargin.value).toBe(0.3);
    expect(result.data.quarterly[0].efficiency.assetTurnover.value).toBe(0.25);
    expect(result.data).toMatchObject({
      symbol: "TCS",
      market: "NSE",
      currency: "INR",
      provenance: input.provenance,
    });
  });

  it("returns null with a specific reason for missing statements and fields", () => {
    const result = validData(company({
      annual: [set("annual", "2026-03-31", {
        income: { ...set("annual", "2026-03-31").income!, revenue: null },
        balance: { ...set("annual", "2026-03-31").balance!, totalCurrentAssets: null, shortTermInvestments: null },
      })],
      quarterly: [set("quarterly", "2026-09-30", { income: null, balance: null })],
    }));

    expect(result.annual[0].profitability.grossProfitMargin).toEqual({ value: null, reason: "Revenue is not reported for this period." });
    expect(result.annual[0].profitability.returnOnAssets).toEqual({ value: 0.07, reason: null });
    expect(result.annual[0].liquidity.currentRatio).toEqual({ value: null, reason: "Current assets is not reported for this period." });
    expect(result.annual[0].liquidity.cashRatio).toEqual({ value: null, reason: "Short-term investments are not reported for this period." });
    expect(result.quarterly[0].profitability.netProfitMargin.value).toBeNull();
    expect(result.quarterly[0].profitability.netProfitMargin.reason).toMatch(/Net income is not reported/);
    expect(result.quarterly[0].leverage.liabilitiesToEquity.value).toBeNull();
    expect(result.quarterly[0].leverage.liabilitiesToEquity.reason).toMatch(/Total liabilities is not reported/);
  });

  it("does not divide by zero or emit non-finite ratios", () => {
    const base = set("annual", "2026-03-31");
    const result = validData(company({
      annual: [set("annual", "2026-03-31", {
        income: { ...base.income!, revenue: 0 },
        balance: { ...base.balance!, totalAssets: 0, totalEquity: 0, totalCurrentLiabilities: 0 },
      })],
      quarterly: [],
    })).annual[0];

    expect(result.profitability.grossProfitMargin).toEqual({ value: null, reason: "Revenue is zero for this period." });
    expect(result.profitability.returnOnAssets).toEqual({ value: null, reason: "Total assets is zero for this period." });
    expect(result.profitability.returnOnEquity).toEqual({ value: null, reason: "Total equity is zero for this period." });
    expect(result.liquidity.currentRatio).toEqual({ value: null, reason: "Current liabilities is zero for this period." });
    expect(result.liquidity.cashRatio).toEqual({ value: null, reason: "Current liabilities is zero for this period." });
    expect(result.efficiency.assetTurnover).toEqual({ value: null, reason: "Total assets is zero for this period." });
    expect(result.leverage.liabilitiesToEquity).toEqual({ value: null, reason: "Total equity is zero for this period." });
  });

  it("preserves negative reported values and calculates ratios without clamping", () => {
    const base = set("annual", "2026-03-31");
    const result = validData(company({
      annual: [set("annual", "2026-03-31", {
        income: { ...base.income!, revenue: -1000, grossProfit: -400, operatingIncome: -200, netIncome: -140 },
        balance: { ...base.balance!, totalCurrentLiabilities: -250 },
      })],
      quarterly: [],
    }));

    expect(result.annual[0].profitability.grossProfitMargin.value).toBe(0.4);
    expect(result.annual[0].profitability.netProfitMargin.value).toBe(0.14);
    expect(result.annual[0].profitability.returnOnAssets.value).toBe(-0.07);
    expect(result.annual[0].liquidity.currentRatio.value).toBe(-1.2);
    expect(result.annual[0].efficiency.assetTurnover.value).toBe(-0.5);
  });

  it("refuses invalid or mismatched reporting-period data", () => {
    const mismatch = company({ annual: [set("quarterly", "2026-09-30")], quarterly: [] });
    const result = calculate(mismatch);

    expect(result).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/did not pass validation: annual 2026-09-30: listed under annual but typed quarterly/),
    });
  });

  it("keeps annual and quarterly results separate even when their periods overlap", () => {
    const result = validData(company({
      annual: [set("annual", "2026-03-31")],
      quarterly: [set("quarterly", "2026-03-31", {
        income: { ...set("quarterly", "2026-03-31").income!, revenue: 250, grossProfit: 50 },
      })],
    }));

    expect(result.annual).toHaveLength(1);
    expect(result.quarterly).toHaveLength(1);
    expect(result.annual[0].profitability.grossProfitMargin.value).toBe(0.4);
    expect(result.quarterly[0].profitability.grossProfitMargin.value).toBe(0.2);
    expect(result.annual[0].period.type).toBe("annual");
    expect(result.quarterly[0].period.type).toBe("quarterly");
  });
});
