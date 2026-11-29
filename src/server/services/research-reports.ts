import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import type {
  ResearchReportListItemDTO,
  StoredResearchReportDTO,
} from "@/lib/research-report/api-schema";
import {
  stockResearchReportSchema,
} from "@/lib/research-report/schema";
import {
  researchReportQualitySummarySchema,
  verifyResearchReportQuality,
} from "@/lib/research-report/quality";
import { validateResearchReport } from "@/lib/research-report/validate";
import { badRequest, conflict, HttpError, notFound } from "@/server/http";
import { createAIProvider } from "@/server/ai/registry";
import { generateResearchReport } from "@/server/ai/research-report";
import type { AIProvider } from "@/server/ai/types";
import type { Db } from "@/server/prisma-factory";
import { mintInstrumentIdSchema } from "./fundamentals-analysis";

const idempotencyKeySchema = /^[A-Za-z0-9._~-]{8,128}$/;

async function getDatabase(injected?: Db): Promise<Db> {
  if (injected) return injected;
  const { db } = await import("@/server/db");
  return db;
}

export type StoredResearchReport = StoredResearchReportDTO;
export type ResearchReportListItem = ResearchReportListItemDTO;

export interface ResearchReportServiceDependencies {
  db?: Db;
  aggregate?: (instrumentId: string) => Promise<unknown>;
  createProvider?: () => { provider: AIProvider | null };
  generate?: typeof generateResearchReport;
  now?: () => Date;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function parseStoredReport(row: {
  id: string;
  reportId: string;
  instrumentId: string;
  reportVersion: number;
  createdAt: Date;
  origin: string;
  reportJson: string;
  qualityJson: string;
}): StoredResearchReport {
  let rawReport: unknown;
  let rawQuality: unknown;
  try {
    rawReport = JSON.parse(row.reportJson);
    rawQuality = JSON.parse(row.qualityJson);
  } catch {
    throw new HttpError(500, "INVALID_STORED_REPORT", "A stored research report failed validation.");
  }

  const parsedReport = stockResearchReportSchema.safeParse(rawReport);
  const parsedQuality = researchReportQualitySummarySchema.safeParse(rawQuality);
  if (!parsedReport.success || !parsedQuality.success) {
    throw new HttpError(500, "INVALID_STORED_REPORT", "A stored research report failed validation.");
  }
  const report = parsedReport.data;
  const quality = verifyResearchReportQuality(report);
  if (!quality.reportValid ||
    stableJson(quality) !== stableJson(parsedQuality.data) ||
    report.reportId !== row.reportId ||
    report.schemaVersion !== row.reportVersion ||
    report.instrument.id !== row.instrumentId ||
    report.provenance.origin !== row.origin) {
    throw new HttpError(500, "INVALID_STORED_REPORT", "A stored research report failed validation.");
  }

  return {
    id: row.id,
    reportId: row.reportId,
    reportVersion: row.reportVersion,
    createdAt: row.createdAt.toISOString(),
    origin: report.provenance.origin,
    report,
    quality,
  };
}

function validateInstrumentId(instrumentId: string): string {
  const parsed = mintInstrumentIdSchema.safeParse(instrumentId);
  if (!parsed.success) throw badRequest("A valid Mint instrument identifier is required.");
  return parsed.data;
}

function idempotencyDigest(instrumentId: string, idempotencyKey?: string): string | null {
  if (idempotencyKey === undefined) return null;
  if (!idempotencyKeySchema.test(idempotencyKey)) {
    throw badRequest("Idempotency-Key must contain 8–128 URL-safe characters.");
  }
  return createHash("sha256").update(`${instrumentId}\0${idempotencyKey}`).digest("hex");
}

async function findExistingByKey(db: Db, instrumentId: string, key: string): Promise<StoredResearchReport | null> {
  const row = await db.researchReport.findUnique({
    where: { instrumentId_idempotencyKey: { instrumentId, idempotencyKey: key } },
  });
  return row ? parseStoredReport(row) : null;
}

function generationFailure(result: Exclude<Awaited<ReturnType<typeof generateResearchReport>>, { status: "ok" }>): never {
  if (result.status === "disabled") {
    throw new HttpError(503, "AI_UNAVAILABLE", "Research report generation is currently unavailable.");
  }
  const status = result.code === "TIMEOUT" ? 504 : result.code === "RATE_LIMITED" ? 503 : 502;
  throw new HttpError(status, "REPORT_GENERATION_FAILED", result.reason);
}

export async function generateAndStoreResearchReport(
  instrumentId: string,
  options: { idempotencyKey?: string } = {},
  dependencies: ResearchReportServiceDependencies = {},
): Promise<{ report: StoredResearchReport; reused: boolean }> {
  const validInstrumentId = validateInstrumentId(instrumentId);
  const database = await getDatabase(dependencies.db);
  const digest = idempotencyDigest(validInstrumentId, options.idempotencyKey);

  const instrument = await database.instrument.findUnique({
    where: { id: validInstrumentId },
    select: { id: true },
  });
  if (!instrument) throw notFound("Instrument");

  if (digest) {
    const existing = await findExistingByKey(database, validInstrumentId, digest);
    if (existing) return { report: existing, reused: true };
  }

  const aggregate = dependencies.aggregate ?? (await import("./research-aggregation")).researchDataAggregationFor;
  const aggregated = await aggregate(validInstrumentId);
  const inputValidation = validateResearchReport(aggregated);
  if (!inputValidation.valid || inputValidation.report.instrument.id !== validInstrumentId) {
    throw new HttpError(502, "INVALID_RESEARCH_EVIDENCE", "Research evidence did not pass validation.");
  }

  const { provider } = (dependencies.createProvider ?? createAIProvider)();
  const generation = await (dependencies.generate ?? generateResearchReport)(
    provider,
    inputValidation.report,
    dependencies.now ? { now: dependencies.now } : {},
  );
  if (generation.status !== "ok") generationFailure(generation);

  const reportValidation = validateResearchReport(generation.report);
  if (!reportValidation.valid || reportValidation.report.instrument.id !== validInstrumentId) {
    throw new HttpError(502, "INVALID_RESEARCH_REPORT", "The generated report did not pass validation.");
  }
  const report = reportValidation.report;
  const quality = verifyResearchReportQuality(report);
  const qualityValidation = researchReportQualitySummarySchema.safeParse(quality);
  if (!qualityValidation.success || !quality.reportValid) {
    throw new HttpError(502, "INVALID_RESEARCH_REPORT", "The generated report did not pass quality verification.");
  }

  const create = () => database.researchReport.create({
    data: {
      reportId: report.reportId,
      instrumentId: validInstrumentId,
      reportVersion: report.schemaVersion,
      createdAt: (dependencies.now ?? (() => new Date()))(),
      origin: report.provenance.origin,
      reportJson: JSON.stringify(report),
      qualityJson: JSON.stringify(quality),
      idempotencyKey: digest,
    },
  });

  try {
    const row = await create();
    return { report: parseStoredReport(row), reused: false };
  } catch (error) {
    if (digest && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const existing = await findExistingByKey(database, validInstrumentId, digest);
      if (existing) return { report: existing, reused: true };
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw conflict("A report with this identifier already exists.");
    }
    throw error;
  }
}

function toListItem(stored: StoredResearchReport): ResearchReportListItem {
  const { quality } = stored;
  if (!quality.reportValid) {
    throw new HttpError(500, "INVALID_STORED_REPORT", "A stored research report failed validation.");
  }
  return {
    id: stored.id,
    reportId: stored.reportId,
    reportVersion: stored.reportVersion,
    createdAt: stored.createdAt,
    origin: stored.origin,
    instrument: stored.report.instrument,
    quality: {
      reportValid: true,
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

export async function listResearchReportsForInstrument(
  instrumentId: string,
  limit = 20,
  dependencies: Pick<ResearchReportServiceDependencies, "db"> = {},
): Promise<{ reports: ResearchReportListItem[]; limit: number }> {
  const validInstrumentId = validateInstrumentId(instrumentId);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw badRequest("limit must be an integer from 1 to 50.");
  const database = await getDatabase(dependencies.db);
  const instrument = await database.instrument.findUnique({
    where: { id: validInstrumentId },
    select: { id: true },
  });
  if (!instrument) throw notFound("Instrument");

  const rows = await database.researchReport.findMany({
    where: { instrumentId: validInstrumentId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit,
  });
  return { reports: rows.map((row) => toListItem(parseStoredReport(row))), limit };
}

export async function getResearchReportForInstrument(
  instrumentId: string,
  reportId: string,
  dependencies: Pick<ResearchReportServiceDependencies, "db"> = {},
): Promise<StoredResearchReport> {
  const validInstrumentId = validateInstrumentId(instrumentId);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/.test(reportId)) {
    throw badRequest("A valid research report identifier is required.");
  }
  const database = await getDatabase(dependencies.db);
  const row = await database.researchReport.findFirst({
    where: { instrumentId: validInstrumentId, reportId },
  });
  if (!row) throw notFound("Research report");
  return parseStoredReport(row);
}
