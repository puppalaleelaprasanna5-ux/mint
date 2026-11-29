import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, connection: vi.fn(async () => {}) };
});

vi.mock("@/server/services/fundamentals-analysis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/services/fundamentals-analysis")>();
  return { ...actual, fundamentalsAnalysisFor: vi.fn() };
});

import { GET } from "./route";
import { notFound } from "@/server/http";
import { fundamentalsAnalysisFor } from "@/server/services/fundamentals-analysis";
import type { UnifiedFundamentalsResponse } from "@/lib/fundamentals/api";

const ID = "c123456789012345678901234";
const responseData: UnifiedFundamentalsResponse = {
  status: "disabled",
  instrument: {
    id: ID,
    symbol: "TCS",
    name: "Tata Consultancy Services",
    type: "EQUITY",
    currency: "INR",
    market: { code: "NSE" },
  },
  fundamentals: { status: "disabled", reason: "Fundamentals are unavailable because no provider is configured." },
  calculations: null,
  ai: { period: null, result: { status: "unavailable", reason: "Validated financial statements are unavailable." } },
};

const context = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => vi.clearAllMocks());

describe("GET /api/instruments/:id/fundamentals", () => {
  it("uses the standard data envelope for a valid instrument request", async () => {
    vi.mocked(fundamentalsAnalysisFor).mockResolvedValue(responseData);

    const response = await GET(new Request(`http://localhost/api/instruments/${ID}/fundamentals`), context(ID));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: responseData });
    expect(fundamentalsAnalysisFor).toHaveBeenCalledWith(ID);
  });

  it("returns a standard bad-request response for an invalid Mint id", async () => {
    const response = await GET(new Request("http://localhost/api/instruments/invalid/fundamentals"), context("invalid"));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    expect(fundamentalsAnalysisFor).not.toHaveBeenCalled();
  });

  it("accepts a selected reporting period for period-matched AI context", async () => {
    vi.mocked(fundamentalsAnalysisFor).mockResolvedValue(responseData);
    const selectedPeriod = { type: "quarterly" as const, periodEnd: "2026-09-30" };

    const response = await GET(new Request(
      `http://localhost/api/instruments/${ID}/fundamentals?periodType=${selectedPeriod.type}&periodEnd=${selectedPeriod.periodEnd}`,
    ), context(ID));

    expect(response.status).toBe(200);
    expect(fundamentalsAnalysisFor).toHaveBeenCalledWith(ID, {}, { period: selectedPeriod });
  });

  it.each([
    ["missing end date", "?periodType=annual"],
    ["unknown frequency", "?periodType=monthly&periodEnd=2026-03-31"],
    ["impossible date", "?periodType=annual&periodEnd=2026-02-31"],
    ["duplicate query parameter", "?periodType=annual&periodType=quarterly&periodEnd=2026-03-31"],
  ])("rejects malformed selected-period query: %s", async (_label, query) => {
    const response = await GET(new Request(
      `http://localhost/api/instruments/${ID}/fundamentals${query}`,
    ), context(ID));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    expect(fundamentalsAnalysisFor).not.toHaveBeenCalled();
  });

  it("returns the standard not-found response for an unknown instrument", async () => {
    vi.mocked(fundamentalsAnalysisFor).mockRejectedValue(notFound("Instrument"));

    const response = await GET(new Request(`http://localhost/api/instruments/${ID}/fundamentals`), context(ID));

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "NOT_FOUND", message: "Instrument not found" } });
  });
});
