import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FundamentalsAnalysisDependencies, FundamentalsInstrumentDetail } from "./fundamentals-analysis";
import { fundamentalsAnalysisFor } from "./fundamentals-analysis";
import { FundamentalsDashboardView } from "@/components/fundamentals/fundamentals-dashboard";
import { explainFinancialHealth } from "@/server/ai/fundamentals-explain";
import { MockAIProvider } from "@/server/ai/providers/mock";
import type { FundamentalsProvider } from "@/server/fundamentals/provider";
import { resetSecFinancialsCache, SecFinancialsProvider } from "@/server/fundamentals/providers/sec-financials";
import { resetSecEdgarState, SecEdgarProvider } from "@/server/fundamentals/providers/sec-edgar";
import { UpstoxFundamentalsProvider, resetUpstoxFundamentalsCache } from "@/server/fundamentals/providers/upstox";
import factsFixture from "@/server/fundamentals/providers/__fixtures__/sec-companyfacts-aapl.json";
import submissionsFixture from "@/server/fundamentals/providers/__fixtures__/sec-submissions-aapl.json";
import tickersFixture from "@/server/fundamentals/providers/__fixtures__/sec-company-tickers-exchange.json";
import upstoxResponses from "@/server/fundamentals/providers/__fixtures__/upstox-fundamentals-responses.json";

const NOW = new Date("2026-11-28T12:00:00.000Z");
const ID = "c123456789012345678901234";
const SEC_INSTRUMENT: FundamentalsInstrumentDetail = {
  id: ID,
  symbol: "AAPL",
  name: "Apple Inc.",
  type: "EQUITY",
  currency: "USD",
  market: { code: "NASDAQ" },
};
const UPSTOX_INSTRUMENT: FundamentalsInstrumentDetail = {
  id: ID,
  symbol: "TCS",
  name: "Tata Consultancy Services",
  type: "EQUITY",
  currency: "INR",
  market: { code: "NSE" },
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

function analysisDependencies(
  instrument: FundamentalsInstrumentDetail,
  provider: FundamentalsProvider | null,
) {
  return {
    getInstrument: vi.fn(async () => instrument),
    createProvider: () => provider,
    now: () => NOW,
    explain: async (health: Parameters<typeof explainFinancialHealth>[1], period: Parameters<typeof explainFinancialHealth>[2]) =>
      explainFinancialHealth(new MockAIProvider(), health, period),
  } satisfies FundamentalsAnalysisDependencies;
}

function renderDashboard(
  result: Awaited<ReturnType<typeof fundamentalsAnalysisFor>>,
  periodType: "annual" | "quarterly",
  periodEnd: string,
): string {
  return renderToStaticMarkup(createElement(FundamentalsDashboardView, {
    response: result,
    periodType,
    periodEnd,
    onPeriodTypeChange: () => {},
    onPeriodEndChange: () => {},
  }));
}

beforeEach(() => {
  resetSecEdgarState();
  resetSecFinancialsCache();
  resetUpstoxFundamentalsCache();
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unmocked network request attempted."); }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetSecEdgarState();
  resetSecFinancialsCache();
  resetUpstoxFundamentalsCache();
});

describe("fundamentals provider-to-dashboard integration", () => {
  it("carries SEC fixture filings through validation, metrics, selected-period AI facts, API, and dashboard", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url === "https://www.sec.gov/files/company_tickers_exchange.json") return json(tickersFixture);
      if (url === "https://data.sec.gov/submissions/CIK0000320193.json") return json(submissionsFixture);
      if (url === "https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json") return json(factsFixture);
      throw new Error(`Unexpected mocked SEC URL: ${url}`);
    });
    const lookup = new SecEdgarProvider({ userAgent: "Mint integration test ops@mint.test", fetch });
    const provider = new SecFinancialsProvider(lookup);
    const period = { type: "annual" as const, periodEnd: "2026-09-26" };

    const result = await fundamentalsAnalysisFor(ID, analysisDependencies(SEC_INSTRUMENT, provider), { period });

    expect(result.status).toBe("ok");
    if (result.fundamentals.status !== "ok" || result.calculations?.status !== "ok" || result.ai.result.status !== "ok") {
      throw new Error("SEC fixture should produce a complete successful analysis response.");
    }
    const statement = result.fundamentals.data.annual.find((item) => item.period.periodEnd === period.periodEnd);
    expect(statement?.period.filedAt).toBe("2026-11-03");
    expect(statement?.sources).toContainEqual({
      accessionNumber: "0000320193-26-000026",
      form: "10-K",
      filedAt: "2026-11-03",
    });
    expect(result.fundamentals.data.currency).toBe("USD");
    expect(result.fundamentals.origin).toBe("real");
    expect(result.fundamentals.freshness.latestPeriodEnd).toBe("2026-09-26");
    expect(result.calculations.ratios.annual.find((item) => item.period.periodEnd === period.periodEnd)?.sources)
      .toContainEqual(expect.objectContaining({ accessionNumber: "0000320193-26-000026" }));
    expect(result.calculations.growth.annual.every((item) => item.period.type === "annual")).toBe(true);
    expect(result.calculations.health.annual.find((item) => item.period.periodEnd === period.periodEnd)?.sources.ratios)
      .toContainEqual(expect.objectContaining({ accessionNumber: "0000320193-26-000026" }));
    expect(result.ai.period).toEqual(period);
    expect(result.ai.result.facts.period.periodEnd).toBe(period.periodEnd);

    const markup = renderDashboard(result, "annual", period.periodEnd);
    expect(markup).toContain("REAL");
    expect(markup).toContain("sec-edgar-xbrl");
    expect(markup).toContain("Source filings (1)");
    expect(markup).toContain("0000320193-26-000026");
    expect(markup).toContain("Explains annual period");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps Upstox quarterly income separate, converts crores, and leaves unsupported statements unavailable end to end", async () => {
    const calls: string[] = [];
    const fetch = vi.fn(async (url: string) => {
      calls.push(url);
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/income-statement")) {
        return json(parsed.searchParams.get("time_period") === "quarterly"
          ? upstoxResponses.quarterlyIncome
          : upstoxResponses.annualIncome);
      }
      if (parsed.pathname.endsWith("/balance-sheet")) return json(upstoxResponses.balance);
      if (parsed.pathname.endsWith("/cash-flow")) return json(upstoxResponses.cashFlow);
      throw new Error(`Unexpected mocked Upstox URL: ${url}`);
    });
    const provider = new UpstoxFundamentalsProvider({
      accessToken: "fixture-only-token",
      statementType: "consolidated",
      resolveIsin: async () => ({ isin: "INE467B01029", source: "verified test fixture" }),
      fetch,
      now: () => NOW.getTime(),
    });
    const period = { type: "quarterly" as const, periodEnd: "2026-06-30" };

    const result = await fundamentalsAnalysisFor(ID, analysisDependencies(UPSTOX_INSTRUMENT, provider), { period });

    expect(result.status).toBe("ok");
    if (result.fundamentals.status !== "ok" || result.calculations?.status !== "ok" || result.ai.result.status !== "ok") {
      throw new Error("Upstox fixture should produce a successful analysis response.");
    }
    const annual = result.fundamentals.data.annual.find((item) => item.period.periodEnd === "2026-03-31");
    const quarter = result.fundamentals.data.quarterly.find((item) => item.period.periodEnd === period.periodEnd);
    expect(result.fundamentals.origin).toBe("real");
    expect(result.fundamentals.data.currency).toBe("INR");
    expect(annual?.income?.revenue).toBe(12_000_000_000);
    expect(quarter?.period).toMatchObject({ type: "quarterly", fiscalYear: 2027, fiscalQuarter: 1 });
    expect(quarter?.income).toMatchObject({ revenue: 3_200_000_000, operatingIncome: 700_000_000, netIncome: 480_000_000 });
    expect(quarter?.balance).toBeNull();
    expect(quarter?.cashFlow).toBeNull();
    expect(result.fundamentals.completeness.completeness).toBe("partial");
    expect(result.calculations.growth.quarterly.find((item) => item.period.periodEnd === period.periodEnd)?.revenueGrowth.value)
      .toBeCloseTo(320 / 280 - 1);
    expect(result.calculations.growth.annual.every((item) => item.period.type === "annual")).toBe(true);
    expect(result.calculations.health.quarterly.find((item) => item.period.periodEnd === period.periodEnd)?.period.type)
      .toBe("quarterly");
    expect(result.ai.period).toEqual(period);
    expect(result.ai.result.facts.period.periodEnd).toBe(period.periodEnd);
    expect(JSON.stringify(result)).not.toContain("fixture-only-token");

    const markup = renderDashboard(result, "quarterly", period.periodEnd);
    expect(markup).toContain("REAL");
    expect(markup).toContain("upstox-fundamentals");
    expect(markup).toContain("Source filing references unavailable from this provider");
    expect(markup).toContain("Balance sheet");
    expect(markup).toContain("Cash flow");
    expect(markup).toContain("Statement not provided");
    expect(markup).toContain("Explains quarterly period");
    expect(calls).toHaveLength(4);
  });
});
