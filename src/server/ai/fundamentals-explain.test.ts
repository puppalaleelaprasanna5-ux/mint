import { afterEach, describe, expect, it, vi } from "vitest";
import { calculateFinancialGrowth } from "@/lib/fundamentals/growth";
import { calculateFinancialHealth } from "@/lib/fundamentals/health-score";
import { calculateFinancialRatios } from "@/lib/fundamentals/ratios";
import { validateFundamentals } from "@/lib/fundamentals/validate";
import type { CompanyFundamentals, FinancialStatementSet } from "@/lib/fundamentals/types";
import type { FinancialHealthExplanationContext } from "@/lib/ai/fundamentals-context";
import type { FinancialHealthAIInterpretation } from "@/lib/ai/fundamentals-schema";
import { MockAIProvider, mockFinancialHealthExplanation } from "./providers/mock";
import { explainFinancialHealth } from "./fundamentals-explain";
import { AIError, type AIProvider } from "./types";
import { financialHealthExplanationSchema } from "@/lib/ai/fundamentals-schema";
import { GroqProvider } from "./providers/groq";

const NOW = new Date("2026-11-27T12:00:00Z");
const TARGET_PERIOD = { type: "annual" as const, periodEnd: "2026-03-31" };

function set(
  fiscalYear: number,
  periodStart: string,
  periodEnd: string,
  accessionNumber: string,
  overrides: Partial<FinancialStatementSet> = {},
): FinancialStatementSet {
  return {
    period: { type: "annual", fiscalYear, fiscalQuarter: null, periodStart, periodEnd, filedAt: null },
    income: {
      revenue: 1200, costOfRevenue: 700, grossProfit: 500, operatingExpenses: 260, operatingIncome: 240, interestExpense: 20,
      pretaxIncome: 220, incomeTax: 52, netIncome: 168, epsBasic: 2.4, epsDiluted: 2.35, sharesBasic: 70, sharesDiluted: 71,
    },
    balance: {
      cashAndEquivalents: 50, shortTermInvestments: 20, totalCurrentAssets: 300, totalAssets: 2000, totalCurrentLiabilities: 250,
      totalDebt: null, totalLiabilities: 1200, totalEquity: 800, sharesOutstanding: 70,
    },
    cashFlow: null,
    sources: [{ accessionNumber, form: "10-K", filedAt: periodEnd }],
    ...overrides,
  };
}

function company(overrides: Partial<CompanyFundamentals> = {}): CompanyFundamentals {
  const prior = set(2025, "2024-04-01", "2025-03-31", "0000320193-25-000026");
  prior.income = { ...prior.income!, revenue: 1000, operatingIncome: 200, netIncome: 140, epsBasic: 2, epsDiluted: 1.95 };
  return {
    symbol: "TCS",
    market: "NSE",
    currency: "INR",
    fiscalYearEnd: "03-31",
    annual: [prior, set(2026, "2025-04-01", "2026-03-31", "0000320193-26-000026")],
    quarterly: [],
    provenance: { source: "test-provider", origin: "real", fetchedAt: NOW.toISOString() },
    ...overrides,
  };
}

function healthFor(input: unknown = company()) {
  const validation = validateFundamentals(input, { expectedCurrency: "INR", now: NOW });
  const ratios = calculateFinancialRatios(validation);
  const growth = calculateFinancialGrowth(validation);
  const health = calculateFinancialHealth(ratios, growth);
  if (!health.valid) throw new Error(health.reason);
  return health;
}

function response(context: FinancialHealthExplanationContext): FinancialHealthAIInterpretation {
  return mockFinancialHealthExplanation(context);
}

function stub(
  generate: (context: FinancialHealthExplanationContext, options: { signal: AbortSignal }) => Promise<unknown>,
  isMock = false,
): AIProvider {
  return {
    id: "stub",
    name: "Stub AI",
    status: () => ({ id: "stub", name: "Stub AI", configured: true, missingEnv: [], isMock, notes: [] }),
    generateStockExplanation: async () => ({}),
    generateFinancialHealthExplanation: generate,
  };
}

afterEach(() => vi.restoreAllMocks());

describe("explainFinancialHealth", () => {
  it("returns qualitative interpretation separately from validated facts and provenance", async () => {
    let received: FinancialHealthExplanationContext | undefined;
    const provider = stub(async (context) => {
      received = context;
      return response(context);
    }, true);
    const health = healthFor();
    const before = structuredClone(health);
    const result = await explainFinancialHealth(provider, health, TARGET_PERIOD);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(financialHealthExplanationSchema.safeParse({
      summary: result.explanation.summary,
      categories: result.explanation.categories,
      overallHealth: result.explanation.overallHealth,
    }).success).toBe(true);
    expect(result).toMatchObject({
      provider: "Stub AI",
      isMock: true,
      facts: {
        symbol: "TCS",
        market: "NSE",
        currency: "INR",
        provenance: { source: "test-provider", origin: "real", fetchedAt: NOW.toISOString() },
        period: { type: "annual", fiscalYear: 2026, periodEnd: "2026-03-31" },
        sources: {
          ratios: [{ accessionNumber: "0000320193-26-000026" }],
          growth: [{ accessionNumber: "0000320193-26-000026" }],
          growthComparison: { sources: [{ accessionNumber: "0000320193-25-000026" }] },
        },
      },
    });
    expect(result.explanation.scoringLimitations.join(" ")).toMatch(/not industry-calibrated/);
    expect(result.explanation.missingMetrics).toEqual([]);
    expect(result.disclaimer).toMatch(/Mint-computed facts/);
    expect(received).toBeDefined();
    expect(received).not.toHaveProperty("provenance");
    expect(received).not.toHaveProperty("sources");
    expect(JSON.stringify(health)).toBe(JSON.stringify(before));
  });

  it("keeps unavailable metrics explicit and replaces AI text for unscored categories", async () => {
    const incomplete = company({
      annual: [
        set(2025, "2024-04-01", "2025-03-31", "0000320193-25-000026", { income: null, balance: null }),
        set(2026, "2025-04-01", "2026-03-31", "0000320193-26-000026", { income: null, balance: null }),
      ],
    });
    const health = healthFor(incomplete);
    const provider = stub(async (context) => ({
      ...response(context),
      categories: {
        profitability: "Profitability is excellent.",
        liquidity: "Liquidity is excellent.",
        leverage: "Leverage is excellent.",
        efficiency: "Efficiency is excellent.",
        growth: "Growth is excellent.",
      },
      overallHealth: "Overall health is excellent.",
    }));
    const result = await explainFinancialHealth(provider, health, TARGET_PERIOD);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.facts.overallScore).toBeNull();
    expect(result.explanation.summary).toMatch(/not enough validated financial information/i);
    expect(result.explanation.overallHealth).toMatch(/not scored/i);
    expect(result.explanation.categories.profitability).toMatch(/Not scored:/);
    expect(result.explanation.missingMetrics).toHaveLength(5);
  });

  it("returns disabled when AI is off without changing health scores", async () => {
    const health = healthFor();
    const before = structuredClone(health);
    expect(await explainFinancialHealth(null, health, TARGET_PERIOD)).toEqual({
      status: "disabled",
      reason: expect.stringMatching(/AI_PROVIDER/),
    });
    expect(health).toEqual(before);
  });

  it("rejects invalid results and missing reporting periods before calling the provider", async () => {
    const generate = vi.fn(async () => ({}));
    const provider = stub(generate);
    const health = healthFor();

    expect(await explainFinancialHealth(provider, { valid: false, reason: "bad score" }, TARGET_PERIOD)).toMatchObject({
      status: "error",
      code: "INVALID_INPUT",
    });
    expect(await explainFinancialHealth(provider, health, { ...TARGET_PERIOD, periodEnd: "2030-03-31" })).toMatchObject({
      status: "error",
      code: "INSUFFICIENT_DATA",
    });
    expect(await explainFinancialHealth(provider, health, { ...TARGET_PERIOD, periodEnd: "bad-date" })).toMatchObject({
      status: "error",
      code: "INVALID_INPUT",
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects providers without the fundamentals explanation capability", async () => {
    const stockOnly: AIProvider = {
      id: "stock-only",
      name: "Stock only",
      status: () => ({ id: "stock-only", name: "Stock only", configured: true, missingEnv: [], isMock: false, notes: [] }),
      generateStockExplanation: async () => ({}),
    };
    expect(await explainFinancialHealth(stockOnly, healthFor(), TARGET_PERIOD)).toMatchObject({
      status: "error",
      code: "PROVIDER_ERROR",
    });
  });

  it("rejects malformed, unsafe, numeric, and source-inventing AI responses", async () => {
    const health = healthFor();
    const valid = response;
    const unsafe = async (context: FinancialHealthExplanationContext) => ({
      ...valid(context),
      overallHealth: "You should buy now because the share price will rise.",
    });
    const numeric = async (context: FinancialHealthExplanationContext) => ({
      ...valid(context),
      summary: "Revenue improved by twenty percent.",
    });
    const source = async (context: FinancialHealthExplanationContext) => ({
      ...valid(context),
      summary: "According to Upstox, the results are strong.",
    });
    const prediction = async (context: FinancialHealthExplanationContext) => ({
      ...valid(context),
      overallHealth: "You should hold this share because profitability will improve.",
    });

    expect(await explainFinancialHealth(stub(async () => ({ bad: true })), health, TARGET_PERIOD)).toMatchObject({
      status: "error",
      code: "INVALID_RESPONSE",
    });
    expect(await explainFinancialHealth(stub(unsafe), health, TARGET_PERIOD)).toMatchObject({
      status: "error",
      code: "POLICY_VIOLATION",
    });
    expect(await explainFinancialHealth(stub(numeric), health, TARGET_PERIOD)).toMatchObject({
      status: "error",
      code: "POLICY_VIOLATION",
      reason: expect.stringMatching(/unverified number/),
    });
    expect(await explainFinancialHealth(stub(source), health, TARGET_PERIOD)).toMatchObject({
      status: "error",
      code: "POLICY_VIOLATION",
      reason: expect.stringMatching(/unverified source information/),
    });
    expect(await explainFinancialHealth(stub(prediction), health, TARGET_PERIOD)).toMatchObject({
      status: "error",
      code: "POLICY_VIOLATION",
    });
  });

  it("accepts JSON text and rejects invalid JSON", async () => {
    const health = healthFor();
    const provider = stub(async (context) => JSON.stringify(response(context)));
    expect((await explainFinancialHealth(provider, health, TARGET_PERIOD)).status).toBe("ok");
    expect(await explainFinancialHealth(stub(async () => "not json"), health, TARGET_PERIOD)).toMatchObject({
      status: "error",
      code: "INVALID_RESPONSE",
      reason: expect.stringMatching(/not valid JSON/),
    });
  });

  it("contains provider errors and timeouts without mutating deterministic scores", async () => {
    const health = healthFor();
    const before = structuredClone(health);
    expect(await explainFinancialHealth(stub(async () => { throw new AIError("PROVIDER_ERROR", "Mock provider failed"); }), health, TARGET_PERIOD)).toMatchObject({
      status: "error",
      code: "PROVIDER_ERROR",
    });

    const hanging = stub((_context, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new AIError("TIMEOUT", "aborted")), { once: true });
    }));
    expect(await explainFinancialHealth(hanging, health, TARGET_PERIOD, { timeoutMs: 20 })).toMatchObject({
      status: "error",
      code: "TIMEOUT",
    });
    expect(health).toEqual(before);
  });

  it.each([
    ["invalid", "INVALID_RESPONSE"],
    ["unsafe", "POLICY_VIOLATION"],
    ["error", "PROVIDER_ERROR"],
  ] as const)("keeps mock provider %s mode contained", async (mode, code) => {
    expect(await explainFinancialHealth(new MockAIProvider(mode), healthFor(), TARGET_PERIOD)).toMatchObject({
      status: "error",
      code,
    });
  });

  it("uses the shared Groq transport with mocked HTTP only", async () => {
    const health = healthFor();
    const output = JSON.stringify({
      summary: "The available financial measures show several strengths alongside areas to watch.",
      categories: {
        profitability: "The available profitability measure points to a relative strength.",
        liquidity: "Liquidity appears balanced based on the available measure.",
        leverage: "The leverage measure is a mixed signal.",
        efficiency: "Efficiency is a relative strength in the supplied results.",
        growth: "Growth is positive in the supplied results.",
      },
      overallHealth: "The overall measures suggest a generally strong financial position.",
    });
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: output }, finish_reason: "stop" }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const result = await explainFinancialHealth(new GroqProvider({ apiKey: "gsk_test_key_1234567890", fetch }), health, TARGET_PERIOD);

    expect(result).toMatchObject({ status: "ok", provider: "Groq", isMock: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.messages[0].content).toMatch(/precomputed financial health analysis/);
    expect(body.messages[0].content).toMatch(/Do NOT include digits/);
  });
});
