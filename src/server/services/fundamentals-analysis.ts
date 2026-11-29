import "server-only";
import { z } from "zod";
import type { FundamentalsInstrumentRef } from "@/lib/fundamentals/types";
import type { FundamentalsAIResult, UnifiedFundamentalsResponse } from "@/lib/fundamentals/api";
import { companyFundamentalsSchema, validateFundamentals } from "@/lib/fundamentals/validate";
import { calculateFinancialRatios } from "@/lib/fundamentals/ratios";
import { calculateFinancialGrowth } from "@/lib/fundamentals/growth";
import { calculateFinancialHealth, type FinancialHealthCalculation, type FinancialHealthData } from "@/lib/fundamentals/health-score";
import type { FundamentalAnalysisPeriodType } from "@/lib/ai/fundamentals-context";
import { createFundamentalsProvider } from "@/server/fundamentals/registry";
import { loadFundamentals, type FundamentalsResult } from "@/server/fundamentals/load";
import type { FundamentalsProvider } from "@/server/fundamentals/provider";
import { explainFinancialHealth, type ExplainFinancialHealthOptions } from "@/server/ai/fundamentals-explain";
import { createAIProvider } from "@/server/ai/registry";
import type { FinancialHealthExplanationResult } from "@/server/ai/types";
import { badRequest, HttpError } from "@/server/http";

export const mintInstrumentIdSchema = z.string().regex(/^c[a-z0-9]{24}$/i, "Expected a valid Mint instrument identifier");

export type FundamentalsInstrumentDetail = UnifiedFundamentalsResponse["instrument"];

export interface FundamentalsAnalysisDependencies {
  getInstrument?: (id: string) => Promise<FundamentalsInstrumentDetail>;
  createProvider?: () => FundamentalsProvider | null;
  load?: typeof loadFundamentals;
  explain?: typeof aiFinancialHealthExplanationFor;
  now?: () => Date;
}

export interface FundamentalsAnalysisOptions {
  period?: { type: FundamentalAnalysisPeriodType; periodEnd: string };
}

const jsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExpectedPeriods(data: Record<string, unknown>): boolean {
  return (["annual", "quarterly"] as const).every((type) => {
    const periods = data[type];
    return Array.isArray(periods) && periods.every((item) =>
      isRecord(item) && isRecord(item.period) && item.period.type === type,
    );
  });
}

const calculationSchema = z.object({
  status: z.literal("ok"),
  ratios: z.record(z.string(), jsonValueSchema),
  growth: z.record(z.string(), jsonValueSchema),
  health: z.record(z.string(), jsonValueSchema),
}).strict().superRefine((value, context) => {
  for (const name of ["ratios", "growth", "health"] as const) {
    if (!hasExpectedPeriods(value[name])) {
      context.addIssue({ code: "custom", path: [name], message: "Annual and quarterly results must remain in their matching period collections." });
    }
  }
});

const successfulFundamentalsSchema = z.object({
  status: z.literal("ok"),
  origin: z.enum(["real", "mock"]),
  freshness: z.object({
    freshness: z.enum(["current", "stale", "unknown"]),
    latestPeriodEnd: z.string().nullable(),
    latestPeriodType: z.enum(["annual", "quarterly"]).nullable(),
    ageDays: z.number().finite().nullable(),
  }).strict(),
  completeness: z.object({
    completeness: z.enum(["complete", "partial", "empty"]),
    ratio: z.number().finite().min(0).max(1),
    present: z.number().int().nonnegative(),
    expected: z.number().int().nonnegative(),
  }).strict(),
  label: z.string(),
  explanation: z.string(),
  warnings: z.array(z.object({
    level: z.enum(["error", "warning"]),
    where: z.string(),
    message: z.string(),
  }).strict()),
  data: companyFundamentalsSchema,
}).strict();

const unavailableFundamentalsSchema = z.object({
  status: z.enum(["disabled", "unsupported", "missing", "invalid", "error"]),
  reason: z.string(),
}).strict();

const aiResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    facts: jsonValueSchema,
    explanation: z.object({
      summary: z.string(),
      categories: z.object({
        profitability: z.string(),
        liquidity: z.string(),
        leverage: z.string(),
        efficiency: z.string(),
        growth: z.string(),
      }).strict(),
      overallHealth: z.string(),
      missingMetrics: z.array(z.string()),
      scoringLimitations: z.array(z.string()),
    }).strict(),
    provider: z.string().min(1),
    isMock: z.boolean(),
    generatedAt: z.string().datetime(),
    disclaimer: z.string(),
  }).strict(),
  z.object({ status: z.literal("disabled"), reason: z.string() }).strict(),
  z.object({
    status: z.literal("error"),
    code: z.enum(["NOT_CONFIGURED", "TIMEOUT", "RATE_LIMITED", "INVALID_RESPONSE", "POLICY_VIOLATION", "INSUFFICIENT_DATA", "INVALID_INPUT", "PROVIDER_ERROR"]),
    reason: z.string(),
  }).strict(),
  z.object({ status: z.literal("unavailable"), reason: z.string() }).strict(),
]);

const responseSchema = z.object({
  status: z.enum(["ok", "disabled", "unsupported", "missing", "invalid", "error"]),
  instrument: z.object({
    id: mintInstrumentIdSchema,
    symbol: z.string().min(1).max(20),
    name: z.string().min(1),
    type: z.enum(["EQUITY", "INDEX", "ETF"]),
    currency: z.string().regex(/^[A-Z]{3}$/),
    market: z.object({ code: z.string().min(1).max(10) }).strict(),
  }).strict(),
  fundamentals: z.union([successfulFundamentalsSchema, unavailableFundamentalsSchema]),
  calculations: z.union([
    calculationSchema,
    z.object({ status: z.literal("error"), reason: z.string() }).strict(),
    z.null(),
  ]),
  ai: z.object({
    period: z.object({
      type: z.enum(["annual", "quarterly"]),
      periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    }).strict().nullable(),
    result: aiResultSchema,
  }).strict(),
}).strict().superRefine((response, context) => {
  if (response.status !== response.fundamentals.status) {
    context.addIssue({ code: "custom", path: ["status"], message: "Response and fundamentals statuses must agree." });
  }
  if (response.status !== "ok" && response.calculations !== null) {
    context.addIssue({ code: "custom", path: ["calculations"], message: "Unavailable fundamentals cannot include calculated metrics." });
  }
  if (response.fundamentals.status === "ok") {
    if (response.fundamentals.data.symbol !== response.instrument.symbol ||
      response.fundamentals.data.market !== response.instrument.market.code ||
      response.fundamentals.data.currency !== response.instrument.currency ||
      response.fundamentals.data.provenance.origin !== response.fundamentals.origin) {
      context.addIssue({ code: "custom", path: ["fundamentals", "data"], message: "Financial data must match instrument identity and origin." });
    }
    const expectedLabel = response.fundamentals.origin === "mock" ? "MOCK ·" : "REAL ·";
    if (!response.fundamentals.label.startsWith(expectedLabel)) {
      context.addIssue({ code: "custom", path: ["fundamentals", "label"], message: "Financial data must remain clearly labeled by origin." });
    }
  }
});

function safeFundamentalsReason(result: Exclude<FundamentalsResult, { status: "ok" }>): string {
  switch (result.status) {
    case "disabled":
      return "Fundamentals are unavailable because no provider is configured.";
    case "unsupported":
      return "The configured provider does not support financial statements for this instrument.";
    case "missing":
      return /verified.*isin|isin.*verified/i.test(result.reason)
        ? "No verified company ISIN is available for this instrument; the provider was not queried."
        : "No financial statements are available for this instrument.";
    case "invalid":
      return "Provider data failed financial statement validation and was not included.";
    case "error":
      return "The fundamentals provider could not complete the request.";
  }
}

function safeAIResult(result: FinancialHealthExplanationResult): FundamentalsAIResult {
  if (result.status === "ok") return result;
  if (result.status === "disabled") return { status: "disabled", reason: "AI explanations are turned off." };
  return {
    status: "error",
    code: result.code,
    reason: "The AI explanation is unavailable; deterministic financial results remain available.",
  };
}

function latestScoredPeriod(
  health: FinancialHealthData,
  freshness: Extract<FundamentalsResult, { status: "ok" }>["freshness"],
): { type: FundamentalAnalysisPeriodType; periodEnd: string } | null {
  if (!freshness.latestPeriodType || !freshness.latestPeriodEnd) return null;
  const period = health[freshness.latestPeriodType].find((item) => item.period.periodEnd === freshness.latestPeriodEnd);
  return period
    ? { type: period.period.type, periodEnd: period.period.periodEnd }
    : null;
}

function selectedScoredPeriod(
  health: FinancialHealthData,
  selected: FundamentalsAnalysisOptions["period"],
): { type: FundamentalAnalysisPeriodType; periodEnd: string } | null {
  if (!selected) return null;
  const matches = health[selected.type].filter((item) => item.period.periodEnd === selected.periodEnd);
  return matches.length === 1
    ? { type: matches[0].period.type, periodEnd: matches[0].period.periodEnd }
    : null;
}

function hasCredentialText(value: unknown): boolean {
  if (typeof value === "string") return /(?:gsk_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{12,})/i.test(value);
  if (Array.isArray(value)) return value.some(hasCredentialText);
  if (isRecord(value)) return Object.values(value).some(hasCredentialText);
  return false;
}

export async function fundamentalsAnalysisFor(
  instrumentId: string,
  dependencies: FundamentalsAnalysisDependencies = {},
  options: FundamentalsAnalysisOptions = {},
): Promise<UnifiedFundamentalsResponse> {
  const parsedId = mintInstrumentIdSchema.safeParse(instrumentId);
  if (!parsedId.success) throw badRequest("A valid Mint instrument identifier is required.");

  const getInstrument = dependencies.getInstrument ?? (async (id: string) => {
    const { getInstrumentDetail } = await import("@/server/services/instruments");
    return getInstrumentDetail(id);
  });
  const instrument = await getInstrument(parsedId.data);
  const publicInstrument: FundamentalsInstrumentDetail = {
    id: instrument.id,
    symbol: instrument.symbol,
    name: instrument.name,
    type: instrument.type,
    currency: instrument.currency,
    market: { code: instrument.market.code },
  };
  const ref: FundamentalsInstrumentRef = {
    symbol: instrument.symbol,
    market: instrument.market.code,
    type: instrument.type,
    currency: instrument.currency,
  };
  const now = dependencies.now?.() ?? new Date();
  let fundamentals: FundamentalsResult;
  if (instrument.type !== "EQUITY") {
    fundamentals = { status: "unsupported", reason: "Only equity instruments have company financial statements." };
  } else {
    const provider = (dependencies.createProvider ?? (() => createFundamentalsProvider().provider))();
    const load = dependencies.load ?? loadFundamentals;
    fundamentals = await load(provider, ref, { now });
  }

  let response: UnifiedFundamentalsResponse;
  if (fundamentals.status !== "ok") {
    response = {
      status: fundamentals.status,
      instrument: publicInstrument,
      fundamentals: { status: fundamentals.status, reason: safeFundamentalsReason(fundamentals) },
      calculations: null,
      ai: {
        period: null,
        result: { status: "unavailable", reason: "Validated financial statements are unavailable." },
      },
    };
  } else {
    const validation = validateFundamentals(fundamentals.data, {
      expectedCurrency: instrument.currency,
      now,
    });
    const ratios = calculateFinancialRatios(validation);
    const growth = calculateFinancialGrowth(validation);
    const health = calculateFinancialHealth(ratios, growth);

    if (!validation.valid || !ratios.valid || !growth.valid || !health.valid) {
      response = {
        status: "ok",
        instrument: publicInstrument,
        fundamentals: {
          status: "ok",
          origin: fundamentals.origin,
          freshness: fundamentals.freshness,
          completeness: fundamentals.completeness,
          label: fundamentals.label,
          explanation: fundamentals.explanation,
          warnings: fundamentals.warnings,
          data: fundamentals.data,
        },
        calculations: { status: "error", reason: "Financial metrics could not be calculated from validated statements." },
        ai: {
          period: null,
          result: { status: "unavailable", reason: "Health scoring is unavailable for these statements." },
        },
      };
    } else {
      const period = options.period
        ? selectedScoredPeriod(health.data, options.period)
        : latestScoredPeriod(health.data, fundamentals.freshness);
      let ai: FinancialHealthExplanationResult | null = null;
      if (period) {
        try {
          ai = await (dependencies.explain ?? aiFinancialHealthExplanationFor)(health, period);
        } catch {
          ai = { status: "error", code: "PROVIDER_ERROR", reason: "AI explanation failed.", provider: "unknown" };
        }
      }
      response = {
        status: "ok",
        instrument: publicInstrument,
        fundamentals: {
          status: "ok",
          origin: fundamentals.origin,
          freshness: fundamentals.freshness,
          completeness: fundamentals.completeness,
          label: fundamentals.label,
          explanation: fundamentals.explanation,
          warnings: fundamentals.warnings,
          data: fundamentals.data,
        },
        calculations: {
          status: "ok",
          ratios: ratios.data,
          growth: growth.data,
          health: health.data,
        },
        ai: {
          period,
          result: ai
            ? safeAIResult(ai)
            : {
                status: "unavailable",
                reason: options.period
                  ? "No scored reporting period matches the requested period."
                  : "No scored reporting period is available for an AI explanation.",
              },
        },
      };
    }
  }

  const checked = responseSchema.safeParse(response);
  if (!checked.success || hasCredentialText(response)) {
    throw new HttpError(500, "INVALID_RESPONSE", "The financial analysis response could not be validated.");
  }
  return response;
}

/** Adds an optional AI interpretation after deterministic fundamentals and health scoring complete. */
export async function aiFinancialHealthExplanationFor(
  health: FinancialHealthCalculation,
  period: { type: FundamentalAnalysisPeriodType; periodEnd: string },
  options: ExplainFinancialHealthOptions = {},
): Promise<FinancialHealthExplanationResult> {
  try {
    const { provider, status } = createAIProvider();
    if (!provider) return { status: "disabled", reason: status.notes[0] ?? "AI explanations are turned off." };
    return await explainFinancialHealth(provider, health, period, options);
  } catch (err) {
    console.error("[ai] financial explanation setup failed", err instanceof Error ? err.message : err);
    return { status: "error", code: "PROVIDER_ERROR", reason: "AI financial interpretation could not be prepared.", provider: "unknown" };
  }
}
