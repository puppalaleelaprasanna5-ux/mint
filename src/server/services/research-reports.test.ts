import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { ResearchEvidence, StockResearchReport } from "@/lib/research-report/schema";
import { verifyResearchReportQuality } from "@/lib/research-report/quality";
import { validateResearchReport } from "@/lib/research-report/validate";
import { createPrismaClient } from "@/server/prisma-factory";
import type { Db } from "@/server/prisma-factory";
import type { AIProvider } from "@/server/ai/types";
import {
  generateAndStoreResearchReport,
  getResearchReportForInstrument,
  listResearchReportsForInstrument,
  type ResearchReportServiceDependencies,
} from "./research-reports";

const INSTRUMENT_ID = "c123456789012345678901234";
const CREATED_AT = new Date("2026-11-29T10:00:00.000Z");
const ANNUAL_PERIOD = {
  type: "annual" as const,
  fiscalYear: 2026,
  fiscalQuarter: null,
  periodStart: "2025-04-01",
  periodEnd: "2026-03-31",
  filedAt: "2026-05-30",
};

let directory: string;
let database: Db;

function evidence(
  id: string,
  label: string,
  value: string | number,
  options: {
    sourceId?: string;
    origin?: "real" | "simulated";
    classification?: ResearchEvidence["classification"];
    basedOn?: string[];
    period?: typeof ANNUAL_PERIOD | null;
    currency?: string | null;
  } = {},
): ResearchEvidence {
  const origin = options.origin ?? "real";
  return {
    id,
    label,
    classification: options.classification ?? "verified_fact",
    availability: "available",
    value,
    unit: typeof value === "number" ? "INR" : null,
    unavailableReason: null,
    provenance: {
      sourceId: options.sourceId ?? (origin === "real" ? "real-source" : "mock-ai"),
      relatedSourceIds: [],
      timestamp: CREATED_AT.toISOString(),
      reportingPeriod: options.period ? { ...options.period } : null,
      currency: options.currency === undefined ? "INR" : options.currency,
      freshness: { status: "current", asOfDate: "2026-11-28", ageDays: 1 },
      completeness: { status: "complete", ratio: 1, present: 1, expected: 1 },
      origin,
    },
    basedOn: options.basedOn ?? [],
  };
}

function makeReport(): StockResearchReport {
  const revenue = evidence("financial:annual:revenue", "Annual revenue", 1200, { period: ANNUAL_PERIOD });
  const marketPrice = evidence("market:latest-close", "Latest close", 3000);
  const healthScore = evidence("health:annual:overall", "Overall financial health score", 72, {
    classification: "calculated_metric",
    basedOn: [revenue.id],
    period: ANNUAL_PERIOD,
    currency: null,
  });
  const company = evidence("instrument:name", "Company name", "Example Holdings", { currency: null });
  const risk = evidence(
    "ai:risk",
    "AI risk",
    "Historical price movement includes uncertainty that should be considered.",
    { sourceId: "mock-ai", origin: "simulated", classification: "ai_interpretation", basedOn: [marketPrice.id], currency: "INR" },
  );
  const conclusion = evidence(
    "ai:conclusion",
    "AI overall research conclusion",
    "The available evidence provides context, but its limitations remain important.",
    { sourceId: "mock-ai", origin: "simulated", classification: "ai_interpretation", basedOn: [marketPrice.id, revenue.id], currency: "INR" },
  );
  return {
    schemaVersion: 1,
    reportId: "research:c123456789012345678901234:20261129100000000",
    generatedAt: CREATED_AT.toISOString(),
    instrument: {
      id: INSTRUMENT_ID,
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
      technicalAnalysis: { status: "available", facts: [marketPrice], interpretations: [], unavailableReason: null },
      fundamentalAnalysis: { status: "available", facts: [revenue], interpretations: [], unavailableReason: null },
      financialHealth: { status: "available", facts: [healthScore], interpretations: [], unavailableReason: null },
      newsAndSentiment: {
        status: "unavailable",
        facts: [],
        interpretations: [],
        unavailableReason: "News integration is unavailable until Phase 7.",
      },
      risksAndOpportunities: { status: "available", items: [{ id: "risk:1", kind: "risk", interpretation: risk }], unavailableReason: null },
    },
    overallConclusion: conclusion,
  };
}

function provider(): AIProvider {
  return {
    id: "mock",
    name: "Mock AI",
    status: () => ({ id: "mock", name: "Mock AI", configured: true, missingEnv: [], isMock: true, notes: [] }),
    generateStockExplanation: async () => ({}),
  };
}

function successGeneration(report: StockResearchReport) {
  return {
    status: "ok" as const,
    report,
    provider: "mock",
    isMock: true,
    generatedAt: report.generatedAt,
    disclaimer: "AI interpretations are not recommendations.",
  };
}

function dependencies(
  report: StockResearchReport,
  overrides: Partial<ResearchReportServiceDependencies> = {},
): ResearchReportServiceDependencies {
  return {
    db: database,
    aggregate: async () => report,
    createProvider: () => ({ provider: provider() }),
    generate: async () => successGeneration(report),
    now: () => CREATED_AT,
    ...overrides,
  };
}

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "mint-research-reports-test-"));
  const file = join(directory, "test.db");
  const rawDatabase = new Database(file);
  const migrationsDir = join(process.cwd(), "prisma", "migrations");
  for (const migration of readdirSync(migrationsDir).filter((entry) => /^\d+_/.test(entry)).sort()) {
    rawDatabase.exec(readFileSync(join(migrationsDir, migration, "migration.sql"), "utf8"));
  }
  rawDatabase.close();
  database = createPrismaClient(`file:${file}`);
  const market = await database.market.create({
    data: {
      code: "NSE",
      mic: "XNSE",
      name: "National Stock Exchange",
      region: "IN",
      countryCode: "IN",
      timezone: "Asia/Kolkata",
      currency: "INR",
      openTime: "09:15",
      closeTime: "15:30",
    },
  });
  await database.instrument.create({
    data: {
      id: INSTRUMENT_ID,
      marketId: market.id,
      symbol: "EXM",
      name: "Example Holdings",
      type: "EQUITY",
      currency: "INR",
    },
  });
});

afterAll(async () => {
  await database?.$disconnect();
  rmSync(directory, { recursive: true, force: true });
});

beforeEach(async () => {
  await database.researchReport.deleteMany();
});

describe("research report persistence service", () => {
  it("runs aggregation, AI generation, quality verification, and persistence in order", async () => {
    const report = makeReport();
    expect(validateResearchReport(report).valid).toBe(true);
    const calls: string[] = [];
    const result = await generateAndStoreResearchReport(INSTRUMENT_ID, {}, dependencies(report, {
      aggregate: async () => {
        calls.push("aggregate");
        return report;
      },
      generate: async () => {
        calls.push("generate");
        return successGeneration(report);
      },
    }));

    expect(calls).toEqual(["aggregate", "generate"]);
    expect(result.reused).toBe(false);
    expect(result.report).toMatchObject({
      reportId: report.reportId,
      reportVersion: report.schemaVersion,
      origin: "mixed",
      report,
    });
    expect(result.report.quality).toEqual(verifyResearchReportQuality(report));
    expect(result.report.quality.reportValid).toBe(true);
    expect(await database.researchReport.count()).toBe(1);
    expect(await getResearchReportForInstrument(INSTRUMENT_ID, report.reportId, { db: database })).toEqual(result.report);

    const listed = await listResearchReportsForInstrument(INSTRUMENT_ID, 10, { db: database });
    expect(listed.reports).toHaveLength(1);
    expect(listed.reports[0]).toMatchObject({
      reportId: report.reportId,
      reportVersion: 1,
      origin: "mixed",
      quality: { reportValid: true },
    });
  });

  it("reuses a report for a repeated idempotency key without rerunning providers", async () => {
    const report = makeReport();
    const aggregate = vi.fn(async () => report);
    const generate = vi.fn(async () => successGeneration(report));
    const deps = dependencies(report, { aggregate, generate });

    const first = await generateAndStoreResearchReport(INSTRUMENT_ID, { idempotencyKey: "request-key-0001" }, deps);
    const second = await generateAndStoreResearchReport(INSTRUMENT_ID, { idempotencyKey: "request-key-0001" }, deps);

    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.report.id).toBe(first.report.id);
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await database.researchReport.count()).toBe(1);
    expect((await database.researchReport.findFirst())?.idempotencyKey).toMatch(/^[a-f0-9]{64}$/);
  });

  it("does not persist malformed evidence, unavailable AI output, or AI failures", async () => {
    const report = makeReport();
    await expect(generateAndStoreResearchReport(INSTRUMENT_ID, {}, dependencies(report, {
      aggregate: async () => ({ invalid: true }),
    }))).rejects.toMatchObject({ code: "INVALID_RESEARCH_EVIDENCE" });

    await expect(generateAndStoreResearchReport(INSTRUMENT_ID, {}, dependencies(report, {
      generate: async () => ({ status: "disabled", reason: "disabled" }),
    }))).rejects.toMatchObject({ code: "AI_UNAVAILABLE" });

    await expect(generateAndStoreResearchReport(INSTRUMENT_ID, {}, dependencies(report, {
      generate: async () => ({ status: "error", code: "PROVIDER_ERROR", reason: "Safe provider failure.", provider: "mock" }),
    }))).rejects.toMatchObject({ code: "REPORT_GENERATION_FAILED" });

    await expect(generateAndStoreResearchReport(INSTRUMENT_ID, {}, dependencies(report, {
      aggregate: async () => { throw new Error("provider fetch failed"); },
    }))).rejects.toThrow("provider fetch failed");

    expect(await database.researchReport.count()).toBe(0);
  });

  it("rejects a generated report that fails deterministic quality verification", async () => {
    const aggregated = makeReport();
    const invalidQuality = makeReport();
    invalidQuality.sections.technicalAnalysis.interpretations.push(evidence(
      "ai:misplaced-technical",
      "AI technical analysis",
      "The cited financial measure describes the reported period.",
      {
        sourceId: "mock-ai",
        origin: "simulated",
        classification: "ai_interpretation",
        basedOn: ["financial:annual:revenue"],
        period: ANNUAL_PERIOD,
      },
    ));
    await expect(generateAndStoreResearchReport(INSTRUMENT_ID, {}, dependencies(invalidQuality, {
      aggregate: async () => aggregated,
    })))
      .rejects.toMatchObject({ code: "INVALID_RESEARCH_REPORT" });
    expect(await database.researchReport.count()).toBe(0);
  });

  it("validates stored JSON and its deterministic quality result on retrieval", async () => {
    const report = makeReport();
    const created = await generateAndStoreResearchReport(INSTRUMENT_ID, {}, dependencies(report));
    await database.researchReport.update({
      where: { id: created.report.id },
      data: { reportJson: "{\"invalid\":true}" },
    });

    await expect(getResearchReportForInstrument(INSTRUMENT_ID, report.reportId, { db: database }))
      .rejects.toMatchObject({ code: "INVALID_STORED_REPORT" });
    await expect(listResearchReportsForInstrument(INSTRUMENT_ID, 10, { db: database }))
      .rejects.toMatchObject({ code: "INVALID_STORED_REPORT" });
  });

  it("rejects invalid identifiers, invalid limits, and missing records", async () => {
    await expect(listResearchReportsForInstrument("invalid", 10, { db: database }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(listResearchReportsForInstrument(INSTRUMENT_ID, 51, { db: database }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(getResearchReportForInstrument(INSTRUMENT_ID, "bad report id", { db: database }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(getResearchReportForInstrument(INSTRUMENT_ID, "research:missing", { db: database }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(listResearchReportsForInstrument("c999999999999999999999999", 10, { db: database }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("does not report success when the database rejects the completed report write", async () => {
    await database.$executeRawUnsafe(
      "CREATE TRIGGER reject_research_report_insert BEFORE INSERT ON ResearchReport BEGIN SELECT RAISE(FAIL, 'test persistence failure'); END",
    );
    try {
      await expect(generateAndStoreResearchReport(INSTRUMENT_ID, {}, dependencies(makeReport())))
        .rejects.toThrow();
    } finally {
      await database.$executeRawUnsafe("DROP TRIGGER reject_research_report_insert");
    }
    expect(await database.researchReport.count()).toBe(0);
  });
});
