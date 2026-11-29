import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, connection: vi.fn(async () => {}) };
});

vi.mock("@/server/services/research-reports", () => ({
  generateAndStoreResearchReport: vi.fn(),
  listResearchReportsForInstrument: vi.fn(),
}));

import { GET, POST } from "./route";
import {
  generateAndStoreResearchReport,
  listResearchReportsForInstrument,
  type StoredResearchReport,
} from "@/server/services/research-reports";

const ID = "c123456789012345678901234";
const storedReport = {} as StoredResearchReport;
const context = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("/api/instruments/:id/research-reports", () => {
  it("generates and returns a newly persisted report using the standard envelope", async () => {
    const result = { report: storedReport, reused: false };
    vi.mocked(generateAndStoreResearchReport).mockResolvedValue(result);

    const response = await POST(new Request(`http://localhost/api/instruments/${ID}/research-reports`, {
      method: "POST",
      headers: { "Idempotency-Key": "request-key-0001" },
    }), context(ID));

    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ data: result });
    expect(generateAndStoreResearchReport).toHaveBeenCalledWith(ID, { idempotencyKey: "request-key-0001" });
  });

  it("returns 200 for a repeated idempotent request", async () => {
    vi.mocked(generateAndStoreResearchReport).mockResolvedValue({ report: storedReport, reused: true });

    const response = await POST(new Request(`http://localhost/api/instruments/${ID}/research-reports`, { method: "POST" }), context(ID));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { reused: true } });
  });

  it("lists previous reports with a validated bounded limit", async () => {
    vi.mocked(listResearchReportsForInstrument).mockResolvedValue({ reports: [], limit: 12 });

    const response = await GET(new Request(`http://localhost/api/instruments/${ID}/research-reports?limit=12`), context(ID));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { reports: [], limit: 12 } });
    expect(listResearchReportsForInstrument).toHaveBeenCalledWith(ID, 12);
  });

  it.each([
    ["invalid Mint instrument id", "http://localhost/api/instruments/invalid/research-reports", "invalid"],
    ["duplicate limit", `http://localhost/api/instruments/${ID}/research-reports?limit=2&limit=3`, ID],
    ["unknown query parameter", `http://localhost/api/instruments/${ID}/research-reports?offset=2`, ID],
    ["out-of-range limit", `http://localhost/api/instruments/${ID}/research-reports?limit=51`, ID],
  ])("rejects %s", async (_label, url, id) => {
    const response = await GET(new Request(url), context(id));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    expect(listResearchReportsForInstrument).not.toHaveBeenCalled();
  });

  it("rejects invalid post bodies and instrument ids before generation", async () => {
    const invalidBody = await POST(new Request(`http://localhost/api/instruments/${ID}/research-reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{\"unexpected\":true}",
    }), context(ID));
    const invalidId = await POST(new Request("http://localhost/api/instruments/invalid/research-reports", {
      method: "POST",
    }), context("invalid"));

    expect(invalidBody.status).toBe(400);
    expect(invalidId.status).toBe(400);
    expect(generateAndStoreResearchReport).not.toHaveBeenCalled();
  });

  it("uses a safe generic response for unexpected service errors", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(generateAndStoreResearchReport).mockRejectedValue(new Error("private provider token"));

    const response = await POST(new Request(`http://localhost/api/instruments/${ID}/research-reports`, { method: "POST" }), context(ID));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: { code: "INTERNAL_ERROR", message: "Something went wrong" },
    });
    expect(errorLog).toHaveBeenCalledTimes(1);
    errorLog.mockRestore();
  });
});
