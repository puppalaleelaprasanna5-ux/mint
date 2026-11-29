import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ResearchReportSnapshotView,
  ResearchReportsDashboard,
} from "./research-reports-dashboard";
import type { ResearchEvidence, StockResearchReport } from "@/lib/research-report/schema";
import type { StoredResearchReportDTO } from "@/lib/research-report/api-schema";
import { verifyResearchReportQuality } from "@/lib/research-report/quality";

const generatedAt = "2026-11-29T10:00:00.000Z";
const period = {
  type: "annual" as const,
  fiscalYear: 2026,
  fiscalQuarter: null,
  periodStart: "2025-04-01",
  periodEnd: "2026-03-31",
  filedAt: "2026-05-30",
};
const complete = { status: "complete" as const, ratio: 1, present: 1, expected: 1 };
const partial = { status: "partial" as const, ratio: 0.5, present: 1, expected: 2 };
const empty = { status: "empty" as const, ratio: 0, present: 0, expected: 1 };

function evidence(
  id: string,
  label: string,
  value: string | number | null,
  options: {
    origin?: "real" | "simulated" | "unavailable";
    sourceId?: string | null;
    classification?: ResearchEvidence["classification"];
    basedOn?: string[];
    reportingPeriod?: typeof period | null;
    currency?: string | null;
    unit?: string | null;
    freshness?: ResearchEvidence["provenance"]["freshness"];
    completeness?: ResearchEvidence["provenance"]["completeness"];
    unavailableReason?: string | null;
  } = {},
): ResearchEvidence {
  const origin = options.origin ?? "real";
  return {
    id,
    label,
    classification: options.classification ?? "verified_fact",
    availability: value === null ? "unavailable" : "available",
    value,
    unit: options.unit === undefined ? typeof value === "number" ? "INR" : null : options.unit,
    unavailableReason: value === null ? options.unavailableReason ?? "This field was not supplied." : null,
    provenance: {
      sourceId: options.sourceId === undefined
        ? origin === "unavailable" ? null : origin === "real" ? "real-source" : "mock-ai"
        : options.sourceId,
      relatedSourceIds: [],
      timestamp: generatedAt,
      reportingPeriod: options.reportingPeriod ? { ...options.reportingPeriod } : null,
      currency: options.currency === undefined ? "INR" : options.currency,
      freshness: options.freshness ?? { status: "current", asOfDate: "2026-11-28", ageDays: 1 },
      completeness: options.completeness ?? complete,
      origin,
    },
    basedOn: options.basedOn ?? [],
  };
}

function makeStoredReport(): StoredResearchReportDTO {
  const company = evidence("company:name", "Company name", "Example Holdings", { currency: null });
  const close = evidence("market:close", "Closing price", 3000);
  const quote = evidence("market:quote", "Market quote", 3010, { sourceId: "other-source" });
  const revenue = evidence("financial:revenue", "Revenue", 1200, {
    reportingPeriod: period,
    freshness: { status: "stale", asOfDate: "2025-08-01", ageDays: 485 },
    completeness: partial,
  });
  const cashFlow = evidence("financial:cash-flow", "Cash-flow statement", null, {
    origin: "unavailable",
    completeness: empty,
    freshness: { status: "unknown", asOfDate: null, ageDays: null },
    unavailableReason: "No cash-flow statement was available from the configured provider.",
  });
  const score = evidence("health:score", "Financial health score", 72, {
    classification: "calculated_metric",
    basedOn: [revenue.id],
    reportingPeriod: period,
    currency: null,
    unit: null,
  });
  const risk = evidence(
    "ai:risk",
    "Risk interpretation",
    "The reported closing price is a historical observation in this report.",
    {
      origin: "simulated",
      classification: "ai_interpretation",
      basedOn: [close.id],
    },
  );
  const conclusion = evidence(
    "ai:conclusion",
    "Overall conclusion",
    "The supplied evidence is limited and can support further review.",
    {
      origin: "simulated",
      classification: "ai_interpretation",
      basedOn: [close.id, revenue.id],
      freshness: { status: "stale", asOfDate: "2025-08-01", ageDays: 485 },
      completeness: { status: "unknown", ratio: null, present: null, expected: null },
    },
  );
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
      { id: "real-source", name: "Validated Mint data", url: "https://example.com/market", origin: "real" },
      { id: "other-source", name: "Secondary quote source", url: null, origin: "real" },
      { id: "mock-ai", name: "Mock AI", url: null, origin: "simulated" },
    ],
    sections: {
      companyOverview: {
        status: "available",
        facts: [company],
        interpretations: [],
        unavailableReason: null,
      },
      technicalAnalysis: {
        status: "available",
        facts: [close, quote],
        interpretations: [],
        unavailableReason: null,
      },
      fundamentalAnalysis: {
        status: "partial",
        facts: [revenue, cashFlow],
        interpretations: [],
        unavailableReason: "Some requested financial statements were unavailable.",
      },
      financialHealth: {
        status: "available",
        facts: [score],
        interpretations: [],
        unavailableReason: null,
      },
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
    dataQuality: {
      staleEvidenceIds: ["financial:revenue", "ai:conclusion"],
      simulatedEvidenceIds: ["ai:conclusion", "ai:risk"],
      incompleteEvidenceIds: ["financial:cash-flow", "financial:revenue"],
      conflicts: [{
        id: "conflict:market-quotes",
        kind: "source_disagreement",
        evidenceIds: ["market:close", "market:quote"],
        description: "Two recorded quote sources differ; both values are retained.",
      }],
    },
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

describe("research report snapshot dashboard", () => {
  it("shows a loading history and generation control before reports are available", () => {
    const markup = renderToStaticMarkup(createElement(ResearchReportsDashboard, {
      instrumentId: "c123456789012345678901234",
    }));

    expect(markup).toContain("Research reports");
    expect(markup).toContain("Generate report");
    expect(markup).toContain("Previous reports");
    expect(markup).toContain('aria-busy="true"');
  });

  it("preserves saved context, source citations, provenance, limitations, and quality warnings", () => {
    const stored = makeStoredReport();
    const markup = renderToStaticMarkup(createElement(ResearchReportSnapshotView, { stored }));

    expect(stored.quality.reportValid).toBe(true);
    expect(markup).toContain("Saved snapshot");
    expect(markup).toContain("2026");
    expect(markup).toContain("REAL");
    expect(markup).toContain("SIMULATED");
    expect(markup).toContain("Cited evidence");
    expect(markup).toContain("Validated Mint data");
    expect(markup).toContain("Conflicts retained for review");
    expect(markup).toContain("Two recorded quote sources differ");
    expect(markup).toContain("News integration is unavailable until Phase 7.");
    expect(markup).toContain("Freshness: stale");
  });

  it("renders missing values as unavailable and keeps annual reporting context visible", () => {
    const markup = renderToStaticMarkup(createElement(ResearchReportSnapshotView, { stored: makeStoredReport() }));

    expect(markup).toContain("Unavailable");
    expect(markup).toContain("FY2026 · Annual");
    expect(markup).not.toContain(">0 INR<");
  });
});
