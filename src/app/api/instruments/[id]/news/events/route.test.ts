import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, connection: vi.fn(async () => {}) };
});

vi.mock("@/server/services/news", () => ({
  listNewsEventsForInstrument: vi.fn(),
}));

import { GET } from "./route";
import { listNewsEventsForInstrument } from "@/server/services/news";

const ID = "c123456789012345678901234";
const context = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => vi.clearAllMocks());

describe("/api/instruments/:id/news/events", () => {
  it("lists stored financial events with date and sentiment filters", async () => {
    const data = { instrumentId: ID, events: [] };
    vi.mocked(listNewsEventsForInstrument).mockResolvedValue(data);
    const response = await GET(new Request(
      `http://localhost/api/instruments/${ID}/news/events?from=2026-01-01&to=2026-01-31&sentiment=mixed&limit=10`,
    ), context(ID));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data });
    expect(listNewsEventsForInstrument).toHaveBeenCalledWith(ID, {
      from: "2026-01-01",
      to: "2026-01-31",
      sentiment: "mixed",
      limit: 10,
    });
  });

  it("rejects malformed or repeated filters", async () => {
    for (const query of ["?from=2026-02-31", "?from=2026-01-02&to=2026-01-01", "?from=2026-01-01&from=2026-01-02"]) {
      const response = await GET(
        new Request(`http://localhost/api/instruments/${ID}/news/events${query}`),
        context(ID),
      );
      expect(response.status).toBe(400);
    }
    expect(listNewsEventsForInstrument).not.toHaveBeenCalled();
  });
});
