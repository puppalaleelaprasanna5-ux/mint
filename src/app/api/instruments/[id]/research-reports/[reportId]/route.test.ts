import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, connection: vi.fn(async () => {}) };
});

vi.mock("@/server/services/research-reports", () => ({
  getResearchReportForInstrument: vi.fn(),
}));

import { GET } from "./route";
import { notFound } from "@/server/http";
import {
  getResearchReportForInstrument,
  type StoredResearchReport,
} from "@/server/services/research-reports";

const ID = "c123456789012345678901234";
const REPORT_ID = "research:c123456789012345678901234:20261129100000000";
const storedReport = {} as StoredResearchReport;
const context = (id: string, reportId: string) => ({ params: Promise.resolve({ id, reportId }) });

beforeEach(() => vi.clearAllMocks());

describe("GET /api/instruments/:id/research-reports/:reportId", () => {
  it("returns a previously stored report in the standard no-store envelope", async () => {
    vi.mocked(getResearchReportForInstrument).mockResolvedValue(storedReport);

    const response = await GET(
      new Request(`http://localhost/api/instruments/${ID}/research-reports/${REPORT_ID}`),
      context(ID, REPORT_ID),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ data: storedReport });
    expect(getResearchReportForInstrument).toHaveBeenCalledWith(ID, REPORT_ID);
  });

  it("rejects malformed instrument and report identifiers", async () => {
    const response = await GET(
      new Request("http://localhost/api/instruments/invalid/research-reports/bad"),
      context("invalid", "bad"),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    expect(getResearchReportForInstrument).not.toHaveBeenCalled();
  });

  it("returns a safe not-found error from the persistence service", async () => {
    vi.mocked(getResearchReportForInstrument).mockRejectedValue(notFound("Research report"));

    const response = await GET(
      new Request(`http://localhost/api/instruments/${ID}/research-reports/${REPORT_ID}`),
      context(ID, REPORT_ID),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});
