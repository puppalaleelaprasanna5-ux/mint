import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadFundamentals } from "../load";
import type { FundamentalsInstrumentRef } from "@/lib/fundamentals/types";
import { FundamentalsError } from "../provider";
import {
  resetUpstoxFundamentalsCache,
  UpstoxFundamentalsProvider,
  UPSTOX_FUNDAMENTALS_SOURCE,
  type ResolveCompanyIsin,
} from "./upstox";

const TCS: FundamentalsInstrumentRef = { symbol: "TCS", market: "NSE", type: "EQUITY", currency: "INR" };
const ISIN = "INE467B01029";
const NOW = new Date("2026-11-28T12:00:00Z");

const annualIncome = {
  status: "success",
  data: {
    type: "consolidated",
    time_period: "yearly",
    units_in: "crore",
    income_statement: [
      { category: "revenue", history: [{ period: "Mar 2025", value: 982671 }, { period: "Mar 2024", value: 917121 }] },
      { category: "operating_profit", history: [{ period: "Mar 2025", value: 106017 }, { period: "Mar 2024", value: 104340 }] },
      { category: "net_profit", history: [{ period: "Mar 2025", value: 80787 }, { period: "Mar 2024", value: 78633 }] },
    ],
    full_statement: [
      { particular: "Operating Expenses", history: [{ period: "Mar 2025", value: 70000 }] },
      { particular: "Profit Before Tax", history: [{ period: "Mar 2025", value: 106017 }] },
      { particular: "Tax", history: [{ period: "Mar 2025", value: 25230 }] },
      { particular: "EPS - Basic", history: [{ period: "Mar 2025", value: 51.47 }] },
      { particular: "EPS - Diluted", history: [{ period: "Mar 2025", value: 51.47 }] },
    ],
  },
};

const quarterlyIncome = {
  status: "success",
  data: {
    type: "consolidated",
    time_period: "quarterly",
    units_in: "crore",
    income_statement: [
      { category: "revenue", history: [{ period: "Sep 2025", value: 65000 }, { period: "Jun 2025", value: 63000 }] },
      { category: "operating_profit", history: [{ period: "Sep 2025", value: 12000 }, { period: "Jun 2025", value: 11500 }] },
      { category: "net_profit", history: [{ period: "Sep 2025", value: 9000 }, { period: "Jun 2025", value: 8500 }] },
    ],
    full_statement: [],
  },
};

const balance = {
  status: "success",
  data: {
    type: "consolidated",
    time_period: "yearly",
    units_in: "crore",
    history: [
      { period: "Mar 2025", total_asset: 1950121, total_liability: 940495 },
      { period: "Mar 2024", total_asset: 1755986, total_liability: 830198 },
    ],
    full_statement: [
      { particular: "Current Assets", history: [{ period: "Mar 2025", value: 499270 }] },
      { particular: "Current Liabilities", history: [{ period: "Mar 2025", value: 453737 }] },
      { particular: "Cash", history: [{ period: "Mar 2025", value: 97225 }] },
    ],
  },
};

const cashFlow = {
  status: "success",
  data: {
    type: "consolidated",
    time_period: "yearly",
    units_in: "crore",
    cash_flow: [
      { category: "operating", history: [{ period: "Mar 2025", value: 178703 }] },
      { category: "investing", history: [{ period: "Mar 2025", value: -137535 }] },
      { category: "financing", history: [{ period: "Mar 2025", value: -31891 }] },
    ],
    full_statement: [
      { particular: "Capital Expenditures", history: [{ period: "Mar 2025", value: -50000 }] },
    ],
  },
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function fakeFetch(overrides: { status?: number; text?: string; annualIncomeBody?: typeof annualIncome } = {}) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (overrides.status) return json({}, overrides.status);
    if (overrides.text !== undefined) return new Response(overrides.text);
    const parsed = new URL(url);
    const type = parsed.searchParams.get("type") ?? "consolidated";
    if (parsed.pathname.endsWith("/income-statement")) {
      const body = parsed.searchParams.get("time_period") === "quarterly"
        ? quarterlyIncome
        : overrides.annualIncomeBody ?? annualIncome;
      return json({ ...body, data: { ...body.data, type } });
    }
    if (parsed.pathname.endsWith("/balance-sheet")) return json({ ...balance, data: { ...balance.data, type } });
    if (parsed.pathname.endsWith("/cash-flow")) return json({ ...cashFlow, data: { ...cashFlow.data, type } });
    return new Response("", { status: 404 });
  });
  return { fetch, calls };
}

function provider(options: {
  accessToken?: string;
  statementType?: "consolidated" | "standalone";
  resolveIsin?: ResolveCompanyIsin;
  fetch?: ReturnType<typeof fakeFetch>["fetch"];
} = {}) {
  return new UpstoxFundamentalsProvider({
    accessToken: options.accessToken ?? "test-token",
    statementType: options.statementType,
    resolveIsin: options.resolveIsin ?? (async () => ({ isin: ISIN, source: "verified test mapping" })),
    fetch: options.fetch,
    now: () => NOW.getTime(),
  });
}

beforeEach(() => {
  resetUpstoxFundamentalsCache();
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Real network call attempted in test"); }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetUpstoxFundamentalsCache();
});

describe("UpstoxFundamentalsProvider", () => {
  it("uses the documented endpoints with the selected statement basis and bearer token", async () => {
    const mocked = fakeFetch();
    await provider({ fetch: mocked.fetch }).fetchFundamentals(TCS, { signal: new AbortController().signal });

    expect(mocked.calls).toHaveLength(4);
    expect(mocked.calls.map(({ url }) => new URL(url).pathname)).toEqual([
      `/v2/fundamentals/${ISIN}/income-statement`,
      `/v2/fundamentals/${ISIN}/income-statement`,
      `/v2/fundamentals/${ISIN}/balance-sheet`,
      `/v2/fundamentals/${ISIN}/cash-flow`,
    ]);
    expect(new URL(mocked.calls[0].url).searchParams.toString()).toBe("type=consolidated&time_period=yearly&fs=true");
    expect(new URL(mocked.calls[1].url).searchParams.toString()).toBe("type=consolidated&time_period=quarterly&fs=true");
    expect(new URL(mocked.calls[2].url).searchParams.toString()).toBe("type=consolidated&fs=true");
    expect(mocked.calls[0].init?.headers).toEqual({ Accept: "application/json", Authorization: "Bearer test-token" });
    expect(mocked.calls[0].url).not.toContain("test-token");
  });

  it("normalizes annual statements to whole rupees and leaves unreported figures null", async () => {
    const mocked = fakeFetch();
    const result = await loadFundamentals(provider({ fetch: mocked.fetch }), TCS, { now: NOW });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    expect(result.data.provenance).toEqual({ source: UPSTOX_FUNDAMENTALS_SOURCE, origin: "real", fetchedAt: NOW.toISOString() });
    expect(result.data.fiscalYearEnd).toBe("03-31");
    expect(result.data.annual[0].period).toEqual({
      type: "annual",
      fiscalYear: 2025,
      fiscalQuarter: null,
      periodStart: "2024-04-01",
      periodEnd: "2025-03-31",
      filedAt: null,
    });
    expect(result.data.annual[0].income).toMatchObject({
      revenue: 9_826_710_000_000,
      operatingIncome: 1_060_170_000_000,
      netIncome: 807_870_000_000,
      operatingExpenses: 700_000_000_000,
      incomeTax: 252_300_000_000,
      epsBasic: 51.47,
      costOfRevenue: null,
      sharesBasic: null,
    });
    expect(result.data.annual[0].balance).toMatchObject({
      totalAssets: 19_501_210_000_000,
      totalLiabilities: 9_404_950_000_000,
      totalCurrentAssets: 4_992_700_000_000,
      cashAndEquivalents: 972_250_000_000,
      totalEquity: null,
    });
    expect(result.data.annual[0].cashFlow).toMatchObject({
      operatingCashFlow: 1_787_030_000_000,
      capitalExpenditure: -500_000_000_000,
      investingCashFlow: -1_375_350_000_000,
      financingCashFlow: -318_910_000_000,
      dividendsPaid: null,
    });
    expect(result.data.annual[0].sources).toBeUndefined();
    expect(result.data.notes?.join(" ")).toMatch(/filedAt is null/);
  });

  it("rounds fractional crore values to whole rupees", async () => {
    const annualIncomeWithFraction = structuredClone(annualIncome);
    annualIncomeWithFraction.data.income_statement[0].history[0].value = 1.23456789;
    const mocked = fakeFetch({ annualIncomeBody: annualIncomeWithFraction });
    const result = await loadFundamentals(provider({ fetch: mocked.fetch }), TCS, { now: NOW });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.data.annual[0].income?.revenue).toBe(12_345_679);
    expect(Number.isInteger(result.data.annual[0].income?.revenue)).toBe(true);
  });

  it("keeps quarterly income summaries separate and does not invent quarterly balance sheets or cash flows", async () => {
    const mocked = fakeFetch();
    const result = await loadFundamentals(provider({ fetch: mocked.fetch }), TCS, { now: NOW });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;

    expect(result.data.quarterly[0].period).toEqual({
      type: "quarterly",
      fiscalYear: 2026,
      fiscalQuarter: 2,
      periodStart: "2025-07-01",
      periodEnd: "2025-09-30",
      filedAt: null,
    });
    expect(result.data.quarterly[0].income).toMatchObject({
      revenue: 650_000_000_000,
      operatingIncome: 120_000_000_000,
      netIncome: 90_000_000_000,
      pretaxIncome: null,
      epsBasic: null,
    });
    expect(result.data.quarterly[0].balance).toBeNull();
    expect(result.data.quarterly[0].cashFlow).toBeNull();
    expect(result.data.quarterly.every((item) => item.period.type === "quarterly")).toBe(true);
    expect(result.data.annual.every((item) => item.period.type === "annual")).toBe(true);
  });

  it("supports standalone selection and checks the provider response matches it", async () => {
    const mocked = fakeFetch();
    const standalone = provider({ fetch: mocked.fetch, statementType: "standalone" });
    const result = await standalone.fetchFundamentals(TCS, { signal: new AbortController().signal });
    expect(result).not.toBeNull();
    expect(mocked.calls.every(({ url }) => new URL(url).searchParams.get("type") === "standalone")).toBe(true);

    resetUpstoxFundamentalsCache();
    const mismatched = fakeFetch();
    mismatched.fetch.mockImplementation(async (url: string) => {
      if (url.includes("/income-statement")) return json(annualIncome);
      return json({ ...balance, data: { ...balance.data, type: "consolidated" } });
    });
    await expect(provider({ fetch: mismatched.fetch, statementType: "standalone" }).fetchFundamentals(TCS, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ kind: "INVALID_RESPONSE" });
  });

  it("does not call Upstox when no verified ISIN is available", async () => {
    const mocked = fakeFetch();
    const result = await provider({ fetch: mocked.fetch, resolveIsin: async () => null })
      .fetchFundamentals(TCS, { signal: new AbortController().signal });
    expect(result).toMatchObject({ missing: true, reason: expect.stringMatching(/no verified Indian company ISIN/) });
    expect(mocked.fetch).not.toHaveBeenCalled();
  });

  it("rejects malformed or non-Indian ISIN mappings without making a request", async () => {
    const mocked = fakeFetch();
    const result = await provider({ fetch: mocked.fetch, resolveIsin: async () => ({ isin: "TCS", source: "unverified" }) })
      .fetchFundamentals(TCS, { signal: new AbortController().signal });
    expect(result).toMatchObject({ missing: true });
    expect(mocked.fetch).not.toHaveBeenCalled();
  });

  it("caches normalized results by ISIN and statement basis", async () => {
    const mocked = fakeFetch();
    const p = provider({ fetch: mocked.fetch });
    const signal = new AbortController().signal;
    await p.fetchFundamentals(TCS, { signal });
    await p.fetchFundamentals(TCS, { signal });
    expect(mocked.fetch).toHaveBeenCalledTimes(4);
  });

  it("reports missing credentials without exposing secrets or calling the network", async () => {
    const mocked = fakeFetch();
    const p = provider({ accessToken: "   ", fetch: mocked.fetch });
    expect(p.status()).toMatchObject({ configured: false, missingEnv: ["UPSTOX_ACCESS_TOKEN"] });
    expect(JSON.stringify(p.status())).not.toContain("test-token");
    await expect(p.fetchFundamentals(TCS, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ kind: "NOT_CONFIGURED" });
    expect(mocked.fetch).not.toHaveBeenCalled();
  });

  it("keeps configured credentials out of provider serialization", () => {
    const p = provider({ accessToken: "private-token" });
    expect(JSON.stringify(p)).not.toContain("private-token");
    expect(JSON.stringify(p.status())).not.toContain("private-token");
  });

  it.each([
    [401, "FORBIDDEN"],
    [403, "FORBIDDEN"],
    [429, "RATE_LIMITED"],
    [503, "PROVIDER_ERROR"],
  ] as const)("maps HTTP %s to a credential-safe error", async (status, kind) => {
    const mocked = fakeFetch({ status });
    const p = provider({ accessToken: "private-token", fetch: mocked.fetch });
    const error = await p.fetchFundamentals(TCS, { signal: new AbortController().signal }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FundamentalsError);
    expect(error).toMatchObject({ kind });
    expect((error as Error).message).not.toContain("private-token");
  });

  it("rejects malformed JSON and unexpected response shapes", async () => {
    const badJson = fakeFetch({ text: "not-json" });
    await expect(provider({ fetch: badJson.fetch }).fetchFundamentals(TCS, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ kind: "INVALID_RESPONSE" });
    resetUpstoxFundamentalsCache();

    const badShape = vi.fn(async () => json({ status: "error", data: {} }));
    await expect(provider({ fetch: badShape }).fetchFundamentals(TCS, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ kind: "INVALID_RESPONSE" });
  });

  it("maps network failures and timeouts", async () => {
    const network = vi.fn(async () => { throw new TypeError("fetch failed"); });
    await expect(provider({ fetch: network }).fetchFundamentals(TCS, { signal: new AbortController().signal }))
      .rejects.toMatchObject({ kind: "PROVIDER_ERROR" });
    resetUpstoxFundamentalsCache();

    const hanging = vi.fn((_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))),
    );
    const p = new UpstoxFundamentalsProvider({
      accessToken: "test-token",
      resolveIsin: async () => ({ isin: ISIN, source: "verified test mapping" }),
      fetch: hanging,
      timeoutMs: 20,
    });
    await expect(p.fetchFundamentals(TCS, { signal: new AbortController().signal })).rejects.toMatchObject({ kind: "TIMEOUT" });
  });
});
