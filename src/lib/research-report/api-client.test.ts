import { describe, expect, it, vi } from "vitest";
import type { ResearchEvidence, StockResearchReport } from "./schema";
import { verifyResearchReportQuality } from "./quality";
import {
  fetchResearchReportHistory,
  fetchStoredResearchReport,
  generateResearchReportRequest,
} from "./api-client";
import type { StoredResearchReportDTO } from "./api-schema";

const generatedAt = "2026-11-29T10:00:00.000Z";
const period = {
  type: "annual" as const,
  fiscalYear: 2026,
  fiscalQuarter: null,
  periodStart: "2025-04-01",
  periodEnd: "2026-03-31",
  filedAt: "2026-05-30",
};

function evidence(
  id: string,
  value: string | number,
  options: {
    origin?: "real" | "simulated";
    sourceId?: string;
    classification?: ResearchEvidence["classification"];
    basedOn?: string[];
    reportingPeriod?: typeof period | null;
    currency?: string | null;
  } = {},
): ResearchEvidence {
  const origin = options.origin ?? "real";
  return {
    id,
    label: id.replace(/[-:]/g, " "),
    classification: options.classification ?? "verified_fact",
    availability: "available",
    value,
    unit: typeof value === "number" ? "INR" : null,
    unavailableReason: null,
    provenance: {
      sourceId: options.sourceId ?? (origin === "real" ? "real-source" : "mock-ai"),
      relatedSourceIds: [],
      timestamp: generatedAt,
      reportingPeriod: options.reportingPeriod ? { ...options.reportingPeriod } : null,
      currency: options.currency === undefined ? "INR" : options.currency,
      freshness: { status: "current", asOfDate: "2026-11-28", ageDays: 1 },
      completeness: { status: "complete", ratio: 1, present: 1, expected: 1 },
      origin,
    },
    basedOn: options.basedOn ?? [],
  };
}

function makeStoredReport(): StoredResearchReportDTO {
  const company = evidence("company:name", "Example Holdings", { currency: null });
  const close = evidence("market:close", 3000);
  const revenue = evidence("financial:revenue", 1200, { reportingPeriod: period });
  const score = evidence("health:score", 72, {
    classification: "calculated_metric",
    basedOn: [revenue.id],
    reportingPeriod: period,
    currency: null,
  });
  const risk = evidence("ai:risk", "Historical price evidence includes uncertainty to consider.", {
    origin: "simulated",
    sourceId: "mock-ai",
    classification: "ai_interpretation",
    basedOn: [close.id],
  });
  const conclusion = evidence("ai:conclusion", "The available evidence provides context for further review.", {
    origin: "simulated",
    sourceId: "mock-ai",
    classification: "ai_interpretation",
    basedOn: [close.id],
  });
  const report: StockResearchReport = {
    schemaVersion: 1,
    reportId: "research:c123456789012345678901234:20261129100000000",
    generatedAt,
    instrument: {
      id: "c123456789012345678901234",
      symbol: "EXM",
      name: "Example Holdings",
      type: "EQUITY",
      market: "NSE",
      currency: "INR",
    },
    provenance: { origin: "mixed" },
    sources: [
      { id: "real-source", name: "Validated Mint data", url: null, origin: "real" },
      { id: "mock-ai", name: "Mock AI", url: null, origin: "simulated" },
    ],
    sections: {
      companyOverview: { status: "available", facts: [company], interpretations: [], unavailableReason: null },
      technicalAnalysis: { status: "available", facts: [close], interpretations: [], unavailableReason: null },
      fundamentalAnalysis: { status: "available", facts: [revenue], interpretations: [], unavailableReason: null },
      financialHealth: { status: "available", facts: [score], interpretations: [], unavailableReason: null },
      newsAndSentiment: {
        status: "unavailable",
        facts: [],
        interpretations: [],
        unavailableReason: "News integration is unavailable until Phase 7.",
      },
      risksAndOpportunities: {
        status: "available",
        items: [{ id: "risk:1", kind: "risk", interpretation: risk }],
        unavailableReason: null,
      },
    },
    overallConclusion: conclusion,
  };
  return {
    id: "c123456789012345678901235",
    reportId: report.reportId,
    reportVersion: report.schemaVersion,
    createdAt: "2026-11-29T10:01:00.000Z",
    origin: report.provenance.origin,
    report,
    quality: verifyResearchReportQuality(report),
  };
}

function listItem(stored: StoredResearchReportDTO) {
  const { quality } = stored;
  return {
    id: stored.id,
    reportId: stored.reportId,
    reportVersion: stored.reportVersion,
    createdAt: stored.createdAt,
    origin: stored.origin,
    instrument: stored.report.instrument,
    quality: {
      reportValid: quality.reportValid,
      evidenceCoverage: quality.evidenceCoverage,
      citationCoverage: quality.citationCoverage,
      dataFreshness: {
        current: quality.dataFreshness.current,
        stale: quality.dataFreshness.stale,
        unknown: quality.dataFreshness.unknown,
      },
      completeness: quality.completeness,
      unresolvedConflictCount: quality.unresolvedConflicts.length,
      warningCount: quality.qualityWarnings.length,
    },
  };
}

function response(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

describe("research report API client", () => {
  it("loads and validates report history and requests an uncached response", async () => {
    const stored = makeStoredReport();
    const fetcher = vi.fn(async () => response({ data: { reports: [listItem(stored)], limit: 20 } }));

    const result = await fetchResearchReportHistory(stored.report.instrument.id, fetcher);

    expect(result.reports[0].reportId).toBe(stored.reportId);
    expect(fetcher).toHaveBeenCalledWith(
      `/api/instruments/${stored.report.instrument.id}/research-reports`,
      { cache: "no-store", signal: undefined },
    );
  });

  it("rejects malformed, duplicate, or unsupported report-history responses", async () => {
    const stored = makeStoredReport();
    const duplicate = {
      data: { reports: [listItem(stored), listItem(stored)], limit: 20 },
    };
    await expect(fetchResearchReportHistory(stored.report.instrument.id, async () => response(duplicate)))
      .rejects.toThrow(/expected format/i);
    await expect(fetchResearchReportHistory(stored.report.instrument.id, async () => response({ data: { reports: [], limit: 500 } })))
      .rejects.toThrow(/expected format/i);
    await expect(fetchResearchReportHistory(
      stored.report.instrument.id,
      async () => new Response("{", { status: 200, headers: { "Content-Type": "application/json" } }),
    ))
      .rejects.toThrow(/invalid json/i);
  });

  it("generates with an idempotency key and validates report provenance and quality", async () => {
    const stored = makeStoredReport();
    const fetcher = vi.fn(async () => response({ data: { report: stored, reused: false } }, 201));

    const result = await generateResearchReportRequest(
      stored.report.instrument.id,
      "request-key-0001",
      fetcher,
    );

    expect(result).toEqual({ report: stored, reused: false });
    expect(fetcher).toHaveBeenCalledWith(
      `/api/instruments/${stored.report.instrument.id}/research-reports`,
      {
        method: "POST",
        headers: { "Idempotency-Key": "request-key-0001" },
        cache: "no-store",
        signal: undefined,
      },
    );
  });

  it("rejects stored snapshots whose quality or citations were altered", async () => {
    const stored = makeStoredReport();
    const badQuality = structuredClone(stored);
    badQuality.quality.citationCoverage.ratio = 0;
    await expect(fetchStoredResearchReport(
      stored.report.instrument.id,
      stored.reportId,
      async () => response({ data: badQuality }),
    )).rejects.toThrow(/quality verification/i);

    const badCitation = structuredClone(stored);
    badCitation.report.sections.technicalAnalysis.interpretations.push(evidence(
      "ai:bad-section",
      "The cited financial measure provides context.",
      {
        origin: "simulated",
        sourceId: "mock-ai",
        classification: "ai_interpretation",
        basedOn: ["financial:revenue"],
        reportingPeriod: period,
      },
    ));
    badCitation.quality = verifyResearchReportQuality(badCitation.report);
    await expect(fetchStoredResearchReport(
      stored.report.instrument.id,
      stored.reportId,
      async () => response({ data: badCitation }),
    )).rejects.toThrow(/verification/i);
  });

  it("shows a safe server error message and validates historical response envelopes", async () => {
    const stored = makeStoredReport();
    await expect(fetchStoredResearchReport(
      stored.report.instrument.id,
      stored.reportId,
      async () => response({ error: { code: "NOT_FOUND", message: "Research report not found" } }, 404),
    )).rejects.toThrow("Research report not found");
    await expect(fetchStoredResearchReport(
      stored.report.instrument.id,
      stored.reportId,
      async () => response({ wrong: "shape" }),
    )).rejects.toThrow(/expected format/i);
  });
});
