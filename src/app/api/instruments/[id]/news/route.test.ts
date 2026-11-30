import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, connection: vi.fn(async () => {}) };
});

vi.mock("@/server/services/news", () => ({
  listNewsForInstrument: vi.fn(),
  refreshNewsForInstrument: vi.fn(),
}));

import { GET, POST } from "./route";
import { badRequest } from "@/server/http";
import { listNewsForInstrument, refreshNewsForInstrument } from "@/server/services/news";

const ID = "c123456789012345678901234";
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const emptyNews = { instrumentId: ID, articles: [], total: 0 };

beforeEach(() => vi.clearAllMocks());

describe("/api/instruments/:id/news", () => {
  it("lists stored news using validated filters and the standard response envelope", async () => {
    vi.mocked(listNewsForInstrument).mockResolvedValue(emptyNews);
    const response = await GET(new Request(
      `http://localhost/api/instruments/${ID}/news?from=2026-01-01&to=2026-01-31&sentiment=positive&limit=5`,
    ), context(ID));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: emptyNews });
    expect(listNewsForInstrument).toHaveBeenCalledWith(ID, {
      from: "2026-01-01",
      to: "2026-01-31",
      sentiment: "positive",
      limit: 5,
    });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it.each([
    ["invalid instrument id", "http://localhost/api/instruments/not-valid/news"],
    ["unknown filter", `http://localhost/api/instruments/${ID}/news?debug=true`],
    ["duplicate filter", `http://localhost/api/instruments/${ID}/news?limit=1&limit=2`],
    ["invalid date", `http://localhost/api/instruments/${ID}/news?from=2026-02-31`],
    ["invalid sentiment", `http://localhost/api/instruments/${ID}/news?sentiment=buy`],
  ])("rejects %s before reading stored news", async (_label, url) => {
    const response = await GET(new Request(url), context(url.includes(ID) ? ID : "not-valid"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    expect(listNewsForInstrument).not.toHaveBeenCalled();
  });

  it("refreshes with a validated empty request body", async () => {
    vi.mocked(refreshNewsForInstrument).mockResolvedValue({
      provider: {
        id: "mint-mock-news",
        name: "Mint simulated news",
        regions: ["IN", "US"],
        origin: "mock",
        configured: true,
        missingEnv: [],
        notes: [],
      },
      articlesFetched: 0,
      relationshipsUpdated: 0,
      refreshedAt: "2026-01-16T12:00:00.000Z",
      news: emptyNews,
    });
    const response = await POST(new Request(`http://localhost/api/instruments/${ID}/news`, { method: "POST" }), context(ID));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { articlesFetched: 0, news: emptyNews } });
    expect(refreshNewsForInstrument).toHaveBeenCalledWith(ID, { limit: 20 });
  });

  it("rejects malformed or unsupported refresh bodies without calling the service", async () => {
    const malformed = await POST(new Request(`http://localhost/api/instruments/${ID}/news`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    }), context(ID));
    const unsupported = await POST(new Request(`http://localhost/api/instruments/${ID}/news`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit: 10, provider: "unexpected" }),
    }), context(ID));

    expect(malformed.status).toBe(400);
    expect(unsupported.status).toBe(400);
    expect(refreshNewsForInstrument).not.toHaveBeenCalled();
  });

  it("keeps safe provider errors in the standard API error shape", async () => {
    vi.mocked(refreshNewsForInstrument).mockRejectedValue(badRequest("safe error"));
    const response = await POST(new Request(`http://localhost/api/instruments/${ID}/news`, { method: "POST" }), context(ID));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST", message: "safe error" } });
  });
});
