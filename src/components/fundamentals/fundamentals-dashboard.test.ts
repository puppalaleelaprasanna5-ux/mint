import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FundamentalsDashboard, FundamentalsDashboardView } from "./fundamentals-dashboard";
import { validateFundamentals } from "@/lib/fundamentals/validate";
import { calculateFinancialRatios } from "@/lib/fundamentals/ratios";
import { calculateFinancialGrowth } from "@/lib/fundamentals/growth";
import { calculateFinancialHealth } from "@/lib/fundamentals/health-score";
import { assessCompleteness, assessFreshness, describeFundamentals, fundamentalsLabel } from "@/lib/fundamentals/status";
import type { CompanyFundamentals, FinancialStatementSet } from "@/lib/fundamentals/types";
import type { UnifiedFundamentalsResponse } from "@/lib/fundamentals/api";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const ANNUAL_END = "2026-03-31";
const QUARTER_END = "2026-06-30";

function statement(
  type: "annual" | "quarterly",
  periodStart: string,
  periodEnd: string,
  overrides: Partial<FinancialStatementSet> = {},
): FinancialStatementSet {
  return {
    period: {
      type,
      fiscalYear: type === "annual" ? 2026 : 2027,
      fiscalQuarter: type === "annual" ? null : 1,
      periodStart,
      periodEnd,
      filedAt: null,
    },
    income: {
      revenue: 1_000_000_000,
      costOfRevenue: 400_000_000,
      grossProfit: 600_000_000,
      operatingExpenses: 200_000_000,
      operatingIncome: 400_000_000,
      interestExpense: null,
      pretaxIncome: 350_000_000,
      incomeTax: 100_000_000,
      netIncome: 250_000_000,
      epsBasic: null,
      epsDiluted: null,
      sharesBasic: 100_000_000,
      sharesDiluted: 100_000_000,
    },
    balance: type === "annual"
      ? {
          cashAndEquivalents: 50_000_000,
          shortTermInvestments: 10_000_000,
          totalCurrentAssets: 500_000_000,
          totalAssets: 800_000_000,
          totalCurrentLiabilities: 300_000_000,
          totalDebt: 100_000_000,
          totalLiabilities: 400_000_000,
          totalEquity: 400_000_000,
          sharesOutstanding: 100_000_000,
        }
      : null,
    cashFlow: type === "annual"
      ? {
          operatingCashFlow: 120_000_000,
          capitalExpenditure: -30_000_000,
          investingCashFlow: -40_000_000,
          financingCashFlow: -10_000_000,
          dividendsPaid: -20_000_000,
          shareRepurchases: null,
        }
      : null,
    ...overrides,
  };
}

function response(origin: "real" | "mock" = "real"): UnifiedFundamentalsResponse {
  const annualStatement = statement("annual", "2025-04-01", ANNUAL_END);
  annualStatement.sources = [{ accessionNumber: "0000320193-26-000026", form: "10-K", filedAt: "2026-05-01" }];
  const company: CompanyFundamentals = {
    symbol: "TCS",
    market: "NSE",
    currency: "INR",
    fiscalYearEnd: "03-31",
    annual: [annualStatement],
    quarterly: [statement("quarterly", "2026-04-01", QUARTER_END)],
    provenance: { source: "test-fundamentals", origin, fetchedAt: NOW.toISOString() },
    notes: ["Quarterly balance sheets and cash-flow statements are not supplied by this test provider."],
  };
  const validation = validateFundamentals(company, { expectedCurrency: "INR", now: NOW });
  const ratios = calculateFinancialRatios(validation);
  const growth = calculateFinancialGrowth(validation);
  const health = calculateFinancialHealth(ratios, growth);
  if (!ratios.valid || !growth.valid || !health.valid) throw new Error("The UI fixture must have valid calculations.");
  const freshness = assessFreshness(company, NOW);
  const completeness = assessCompleteness(company);

  return {
    status: "ok",
    instrument: {
      id: "c123456789012345678901234",
      symbol: "TCS",
      name: "Tata Consultancy Services",
      type: "EQUITY",
      currency: "INR",
      market: { code: "NSE" },
    },
    fundamentals: {
      status: "ok",
      origin,
      freshness,
      completeness,
      label: fundamentalsLabel(origin, freshness.freshness),
      explanation: describeFundamentals(origin, freshness, completeness),
      warnings: [],
      data: company,
    },
    calculations: { status: "ok", ratios: ratios.data, growth: growth.data, health: health.data },
    ai: {
      period: { type: "annual", periodEnd: ANNUAL_END },
      result: { status: "disabled", reason: "AI explanations are turned off." },
    },
  };
}

function render(responseData: UnifiedFundamentalsResponse, periodType: "annual" | "quarterly", periodEnd: string) {
  return renderToStaticMarkup(createElement(FundamentalsDashboardView, {
    response: responseData,
    periodType,
    periodEnd,
    onPeriodTypeChange: () => {},
    onPeriodEndChange: () => {},
  }));
}

describe("FundamentalsDashboard", () => {
  it("renders loading feedback while the API request is pending", () => {
    const markup = renderToStaticMarkup(createElement(FundamentalsDashboard, { instrumentId: "c123456789012345678901234" }));
    expect(markup).toContain("Fundamentals");
    expect(markup).toContain('aria-busy="true"');
  });

  it("renders real provenance, the reporting selector, statements, metrics, scores, and AI status", () => {
    const markup = render(response(), "annual", ANNUAL_END);

    expect(markup).toContain("REAL");
    expect(markup).toContain("test-fundamentals");
    expect(markup).toContain("partial");
    expect(markup).toContain("Annual");
    expect(markup).toContain("Quarterly");
    expect(markup).toContain("FY2026 · Annual");
    expect(markup).toContain("Filing date unavailable");
    expect(markup).toContain("Source filings (1)");
    expect(markup).toContain("0000320193-26-000026");
    expect(markup).toContain("Income statement");
    expect(markup).toContain("Balance sheet");
    expect(markup).toContain("Cash flow");
    expect(markup).toContain("Profitability");
    expect(markup).toContain("Year-over-year growth");
    expect(markup).toContain("Financial health");
    expect(markup).toContain("AI explanations are turned off");
  });

  it("shows missing numbers as unavailable and states when a quarterly statement is absent", () => {
    const annualMarkup = render(response(), "annual", ANNUAL_END);
    expect(annualMarkup).toContain("Interest expense");
    expect(annualMarkup).toContain("Unavailable");

    const quarterlyMarkup = render(response(), "quarterly", QUARTER_END);
    expect(quarterlyMarkup).toContain("FY2027 · Q1");
    expect(quarterlyMarkup).toContain("Statement not provided");
    expect(quarterlyMarkup).not.toContain("No annual or quarterly reporting periods are available");
  });

  it("clearly labels simulated fundamentals", () => {
    const markup = render(response("mock"), "annual", ANNUAL_END);
    expect(markup).toContain("SIMULATED · MOCK");
  });

  it("labels an AI explanation when its period differs from the selected period", () => {
    const markup = render(response(), "quarterly", QUARTER_END);
    expect(markup).toContain("Explains annual period");
    expect(markup).toContain("not the selected period");
  });

  it("handles unsupported and unavailable fundamentals with an explicit empty state", () => {
    const unavailable: UnifiedFundamentalsResponse = {
      status: "unsupported",
      instrument: response().instrument,
      fundamentals: { status: "unsupported", reason: "The configured provider does not cover this instrument." },
      calculations: null,
      ai: { period: null, result: { status: "unavailable", reason: "Validated financial statements are unavailable." } },
    };
    const markup = renderToStaticMarkup(createElement(FundamentalsDashboardView, {
      response: unavailable,
      periodType: "annual",
      periodEnd: "",
      onPeriodTypeChange: () => {},
      onPeriodEndChange: () => {},
    }));
    expect(markup).toContain("Financial statements are not supported");
    expect(markup).toContain("does not cover this instrument");
  });

  it("explains disabled, missing, invalid, and provider-error states", () => {
    const cases = [
      ["disabled", "Fundamentals are turned off"],
      ["missing", "No financial statements available"],
      ["invalid", "Provider data could not be used"],
      ["error", "Fundamentals provider unavailable"],
    ] as const;
    for (const [status, title] of cases) {
      const unavailable: UnifiedFundamentalsResponse = {
        status,
        instrument: response().instrument,
        fundamentals: { status, reason: "A safe provider status message." },
        calculations: null,
        ai: { period: null, result: { status: "unavailable", reason: "Validated financial statements are unavailable." } },
      };
      const markup = renderToStaticMarkup(createElement(FundamentalsDashboardView, {
        response: unavailable,
        periodType: "annual",
        periodEnd: "",
        onPeriodTypeChange: () => {},
        onPeriodEndChange: () => {},
      }));
      expect(markup).toContain(title);
      expect(markup).toContain("A safe provider status message.");
    }
  });
});
