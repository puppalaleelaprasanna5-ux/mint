import { describe, expect, it, vi } from "vitest";
import { explainFinancialHealth } from "@/server/ai/fundamentals-explain";
import { MockAIProvider } from "@/server/ai/providers/mock";
import type { FundamentalsInstrumentRef, CompanyFundamentals } from "@/lib/fundamentals/types";
import { MockFundamentalsProvider } from "@/server/fundamentals/providers/mock";
import { FundamentalsError, type FundamentalsProvider } from "@/server/fundamentals/provider";
import { notFound } from "@/server/http";
import {
  fundamentalsAnalysisFor,
  type FundamentalsInstrumentDetail,
} from "./fundamentals-analysis";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const ID = "c123456789012345678901234";
const REF: FundamentalsInstrumentRef = { symbol: "TCS", market: "NSE", type: "EQUITY", currency: "INR" };
const INSTRUMENT: FundamentalsInstrumentDetail = {
  id: ID,
  symbol: "TCS",
  name: "Tata Consultancy Services",
  type: "EQUITY",
  currency: "INR",
  market: { code: "NSE" },
};

function providerStub(
  fetchFundamentals: FundamentalsProvider["fetchFundamentals"],
  origin: "real" | "mock" = "real",
): FundamentalsProvider {
  return {
    id: "stub-fundamentals",
    name: "Stub fundamentals",
    origin,
    status: () => ({ id: "stub-fundamentals", name: "Stub fundamentals", origin, configured: true, missingEnv: [], notes: [] }),
    supports: () => true,
    fetchFundamentals,
  };
}

function dependencies(provider: FundamentalsProvider | null = new MockFundamentalsProvider({ asOf: () => NOW })) {
  return {
    getInstrument: vi.fn(async () => INSTRUMENT),
    createProvider: () => provider,
    now: () => NOW,
  };
}

describe("fundamentalsAnalysisFor", () => {
  it("returns validated statements and separate annual/quarterly calculations with provenance", async () => {
    let aiPeriod: { type: "annual" | "quarterly"; periodEnd: string } | undefined;
    const deps = {
      ...dependencies(),
      explain: async (health: Parameters<typeof explainFinancialHealth>[1], period: Parameters<typeof explainFinancialHealth>[2]) => {
        aiPeriod = period;
        return explainFinancialHealth(new MockAIProvider(), health, period);
      },
    };

    const result = await fundamentalsAnalysisFor(ID, deps);

    expect(result.status).toBe("ok");
    if (result.fundamentals.status !== "ok" || result.calculations?.status !== "ok") return;
    expect(result.fundamentals.origin).toBe("mock");
    expect(result.fundamentals.label).toMatch(/^MOCK ·/);
    expect(result.fundamentals.data.provenance.origin).toBe("mock");
    expect(result.fundamentals.data.annual.length).toBeGreaterThan(0);
    expect(result.fundamentals.data.quarterly.length).toBeGreaterThan(0);
    expect(result.calculations.ratios.annual.every((item) => item.period.type === "annual")).toBe(true);
    expect(result.calculations.ratios.quarterly.every((item) => item.period.type === "quarterly")).toBe(true);
    expect(result.calculations.growth.annual.every((item) => item.period.type === "annual")).toBe(true);
    expect(result.calculations.growth.quarterly.every((item) => item.period.type === "quarterly")).toBe(true);
    expect(result.calculations.health.annual.every((item) => item.period.type === "annual")).toBe(true);
    expect(result.calculations.health.quarterly.every((item) => item.period.type === "quarterly")).toBe(true);
    expect(result.calculations.health.provenance).toEqual(result.fundamentals.data.provenance);
    expect(aiPeriod).toEqual({ type: "quarterly", periodEnd: "2026-09-30" });
    expect(result.ai.period).toEqual(aiPeriod);
    expect(result.ai.result).toMatchObject({ status: "ok", isMock: true });
    expect(JSON.stringify(result)).not.toContain("UPSTOX_ACCESS_TOKEN");
  });

  it("uses the requested exact period for AI while preserving deterministic calculations", async () => {
    const selectedPeriod = { type: "annual" as const, periodEnd: "2025-03-31" };
    const explain = vi.fn(async () => ({
      status: "disabled" as const,
      reason: "AI explanations are turned off.",
    }));

    const result = await fundamentalsAnalysisFor(ID, {
      ...dependencies(),
      explain,
    }, { period: selectedPeriod });

    expect(result.status).toBe("ok");
    expect(result.ai.period).toEqual(selectedPeriod);
    expect(explain).toHaveBeenCalledWith(expect.anything(), selectedPeriod);
    expect(result.calculations?.status).toBe("ok");
  });

  it("keeps deterministic metrics when AI rejects or returns an error", async () => {
    const deps = {
      ...dependencies(),
      explain: async () => {
        throw new Error("provider leaked gsk_supersecretkey123");
      },
    };

    const result = await fundamentalsAnalysisFor(ID, deps);

    expect(result.status).toBe("ok");
    expect(result.calculations?.status).toBe("ok");
    expect(result.ai.result).toMatchObject({
      status: "error",
      code: "PROVIDER_ERROR",
      reason: expect.stringMatching(/deterministic financial results remain available/),
    });
    expect(JSON.stringify(result)).not.toContain("supersecret");
  });

  it("returns a clear disabled response without claiming an origin", async () => {
    const result = await fundamentalsAnalysisFor(ID, dependencies(null));

    expect(result).toMatchObject({
      status: "disabled",
      fundamentals: { status: "disabled", reason: expect.stringMatching(/no provider is configured/) },
      calculations: null,
      ai: { period: null, result: { status: "unavailable" } },
    });
    expect(JSON.stringify(result)).not.toMatch(/REAL|MOCK/);
  });

  it("reports unsupported instruments and missing company statements", async () => {
    const index = { ...INSTRUMENT, type: "INDEX" as const };
    const unsupported = await fundamentalsAnalysisFor(ID, {
      ...dependencies(),
      getInstrument: async () => index,
    });
    expect(unsupported).toMatchObject({ status: "unsupported", calculations: null });
    const unsupportedWithProviderOff = await fundamentalsAnalysisFor(ID, {
      ...dependencies(null),
      getInstrument: async () => index,
    });
    expect(unsupportedWithProviderOff.status).toBe("unsupported");

    const missing = await fundamentalsAnalysisFor(ID, {
      ...dependencies(new MockFundamentalsProvider({ asOf: () => NOW })),
      getInstrument: async () => ({ ...INSTRUMENT, symbol: "UNKNOWNCO" }),
    });
    expect(missing).toMatchObject({ status: "missing", calculations: null });
  });

  it("reports missing verified ISINs without leaking provider details", async () => {
    const provider = providerStub(async () => ({
      missing: true,
      reason: "Mint has no verified Indian company ISIN for TCS; token=private-value",
    }));

    const result = await fundamentalsAnalysisFor(ID, dependencies(provider));

    expect(result).toMatchObject({
      status: "missing",
      fundamentals: { reason: expect.stringMatching(/No verified company ISIN/) },
    });
    expect(JSON.stringify(result)).not.toContain("private-value");
  });

  it("rejects output containing credential-like text", async () => {
    const validData = await new MockFundamentalsProvider({ asOf: () => NOW }).fetchFundamentals(REF);
    if (!validData || "missing" in validData) throw new Error("The mock fixture should include fundamentals.");
    const provider = providerStub(async () => ({
      ...validData,
      notes: ["Authorization: Bearer abcdefghijklmnopqrstuvwxyz"],
    }));

    await expect(fundamentalsAnalysisFor(ID, dependencies(provider))).rejects.toMatchObject({
      status: 500,
      code: "INVALID_RESPONSE",
    });
  });

  it("rejects invalid provider data and hides provider exceptions", async () => {
    const validData = await new MockFundamentalsProvider({ asOf: () => NOW }).fetchFundamentals(REF);
    if (!validData || "missing" in validData) throw new Error("The mock fixture should include fundamentals.");
    const invalidData: CompanyFundamentals = { ...validData, currency: "USD" };
    const invalid = providerStub(async () => invalidData);
    const invalidResult = await fundamentalsAnalysisFor(ID, dependencies(invalid));
    expect(invalidResult).toMatchObject({
      status: "invalid",
      fundamentals: { reason: expect.stringMatching(/failed financial statement validation/) },
      calculations: null,
    });

    const failing = providerStub(async () => {
      throw new FundamentalsError("PROVIDER_ERROR", "internal token private-value");
    });
    const failureResult = await fundamentalsAnalysisFor(ID, dependencies(failing));
    expect(failureResult).toMatchObject({
      status: "error",
      fundamentals: { reason: expect.stringMatching(/could not complete/) },
    });
    expect(JSON.stringify(failureResult)).not.toContain("private-value");
  });

  it("validates the instrument id and propagates not-found errors for unknown IDs", async () => {
    const getInstrument = vi.fn(async () => INSTRUMENT);
    await expect(fundamentalsAnalysisFor("not-a-cuid", { ...dependencies(), getInstrument })).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
    });
    expect(getInstrument).not.toHaveBeenCalled();

    await expect(fundamentalsAnalysisFor(ID, {
      ...dependencies(),
      getInstrument: async () => { throw notFound("Instrument"); },
    })).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    });
  });
});
