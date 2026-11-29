import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResearchReportGenerationContext } from "@/lib/ai/research-report-context";
import type { ResearchEvidence, ResearchSection, StockResearchReport } from "@/lib/research-report/schema";
import { validateResearchReport } from "@/lib/research-report/validate";
import { MockAIProvider, mockResearchReportInterpretation } from "./providers/mock";
import { GroqProvider } from "./providers/groq";
import { generateResearchReport } from "./research-report";
import type { AIProvider } from "./types";

const generatedAt = "2026-11-29T10:00:00.000Z";
const annualPeriod = {
  type: "annual" as const,
  fiscalYear: 2026,
  fiscalQuarter: null,
  periodStart: "2025-04-01",
  periodEnd: "2026-03-31",
  filedAt: "2026-05-30",
};
const quarterPeriod = {
  type: "quarterly" as const,
  fiscalYear: 2027,
  fiscalQuarter: 2 as const,
  periodStart: "2026-07-01",
  periodEnd: "2026-09-30",
  filedAt: null,
};

function fact(
  id: string,
  value: string | number,
  options: {
    classification?: ResearchEvidence["classification"];
    basedOn?: string[];
    period?: typeof annualPeriod | typeof quarterPeriod | null;
    currency?: string | null;
  } = {},
): ResearchEvidence {
  return {
    id,
    label: id.replace(/[-:]/g, " "),
    classification: options.classification ?? "verified_fact",
    availability: "available",
    value,
    unit: typeof value === "number" ? "INR" : null,
    unavailableReason: null,
    provenance: {
      sourceId: "fixture-real",
      relatedSourceIds: [],
      timestamp: generatedAt,
      reportingPeriod: options.period ? { ...options.period } : null,
      currency: options.currency === undefined ? "INR" : options.currency,
      freshness: { status: "current", asOfDate: "2026-11-27", ageDays: 2 },
      completeness: { status: "complete", ratio: 1, present: 2, expected: 2 },
      origin: "real",
    },
    basedOn: options.basedOn ?? [],
  };
}

function section(facts: ResearchEvidence[]): ResearchSection {
  return { status: "available", facts, interpretations: [], unavailableReason: null };
}

function unavailableSection(reason: string) {
  return { status: "unavailable" as const, facts: [], interpretations: [], unavailableReason: reason };
}

function makeReport(): StockResearchReport {
  const revenueAnnual = fact("financial:annual:revenue", 1200, { period: annualPeriod });
  const revenueQuarter = fact("financial:quarterly:revenue", 330, { period: quarterPeriod });
  return {
    schemaVersion: 1,
    reportId: "research:c123456789012345678901234:20261129100000000",
    generatedAt,
    instrument: {
      id: "c123456789012345678901234",
      symbol: "TCS",
      name: "Tata Consultancy Services",
      type: "EQUITY",
      market: "NSE",
      currency: "INR",
    },
    provenance: { origin: "real" },
    sources: [{
      id: "fixture-real",
      name: "Validated Mint evidence",
      url: null,
      origin: "real",
      reference: null,
      publishedAt: null,
    }],
    sections: {
      companyOverview: section([
        fact("instrument:name", "Tata Consultancy Services", { currency: null }),
        fact("instrument:sector", "Information Technology", { currency: null }),
      ]),
      technicalAnalysis: section([
        fact("market:close", 3000),
        fact("technical:rsi", 55, { classification: "calculated_metric", basedOn: ["market:close"], currency: null }),
      ]),
      fundamentalAnalysis: section([
        revenueAnnual,
        fact("financial:annual:net-income", 168, { period: annualPeriod }),
        revenueQuarter,
        fact("financial:quarterly:net-income", 42, { period: quarterPeriod }),
      ]),
      financialHealth: section([
        fact("health:annual:overall", 72, {
          classification: "calculated_metric",
          basedOn: [revenueAnnual.id],
          period: annualPeriod,
          currency: null,
        }),
        fact("health:quarterly:overall", 64, {
          classification: "calculated_metric",
          basedOn: [revenueQuarter.id],
          period: quarterPeriod,
          currency: null,
        }),
      ]),
      newsAndSentiment: unavailableSection("News integration is unavailable until Phase 7."),
      risksAndOpportunities: {
        status: "unavailable",
        items: [],
        unavailableReason: "No AI-generated risk or opportunity interpretations are present.",
      },
    },
    overallConclusion: {
      id: "overall-conclusion",
      label: "Overall research conclusion",
      classification: "ai_interpretation",
      availability: "unavailable",
      value: null,
      unit: null,
      unavailableReason: "AI report generation has not run.",
      provenance: {
        sourceId: null,
        relatedSourceIds: [],
        timestamp: generatedAt,
        reportingPeriod: null,
        currency: null,
        freshness: { status: "unknown", asOfDate: null, ageDays: null },
        completeness: { status: "empty", ratio: 0, present: 0, expected: 1 },
        origin: "unavailable",
      },
      basedOn: [],
    },
  };
}

function providerFor(
  generate: (context: ResearchReportGenerationContext, options: { signal: AbortSignal }) => Promise<unknown>,
  isMock = false,
): AIProvider {
  return {
    id: "fixture-ai",
    name: "Fixture AI",
    status: () => ({ id: "fixture-ai", name: "Fixture AI", configured: true, missingEnv: [], isMock, notes: [] }),
    generateStockExplanation: async () => ({}),
    generateResearchReport: generate,
  };
}

function validOutput(context: ResearchReportGenerationContext) {
  return mockResearchReportInterpretation(context);
}

afterEach(() => vi.restoreAllMocks());

describe("generateResearchReport", () => {
  it("generates cited interpretations while preserving facts, contexts, and unavailable news", async () => {
    const report = makeReport();
    expect(validateResearchReport(report).valid).toBe(true);
    const before = structuredClone(report);
    const result = await generateResearchReport(new MockAIProvider(), report, {
      now: () => new Date("2026-11-29T18:00:00.000Z"),
    });

    expect(result).toMatchObject({ status: "ok" });
    if (result.status !== "ok") return;
    expect(validateResearchReport(result.report).valid).toBe(true);
    expect(result.report.sections.newsAndSentiment).toEqual(before.sections.newsAndSentiment);
    expect(result.report.sections.fundamentalAnalysis.interpretations).toHaveLength(2);
    expect(result.report.sections.fundamentalAnalysis.interpretations.map((item) =>
      item.provenance.reportingPeriod?.type,
    )).toEqual(["annual", "quarterly"]);
    expect(result.report.sections.financialHealth.interpretations.map((item) =>
      item.provenance.reportingPeriod?.periodEnd,
    )).toEqual(["2026-03-31", "2026-09-30"]);
    expect(result.report.sections.companyOverview.facts).toEqual(before.sections.companyOverview.facts);
    expect(result.report.sections.fundamentalAnalysis.facts).toEqual(before.sections.fundamentalAnalysis.facts);
    expect(result.report.overallConclusion.classification).toBe("ai_interpretation");
    expect(result.report.overallConclusion.basedOn.length).toBeGreaterThan(0);
    expect(result.report.provenance.origin).toBe("mixed");
    expect(result.report.dataQuality?.simulatedEvidenceIds).toContain("ai:overall-conclusion");
    expect(report).toEqual(before);
  });

  it("passes stale, simulated, incomplete, and conflicting evidence to the provider and preserves caveats", async () => {
    const report = makeReport();
    const stale = report.sections.technicalAnalysis.facts[0];
    stale.provenance.freshness = { status: "stale", asOfDate: "2026-01-01", ageDays: 332 };
    const simulated = report.sections.technicalAnalysis.facts[1];
    simulated.provenance.sourceId = "fixture-simulated";
    simulated.provenance.origin = "simulated";
    report.sources.push({
      id: "fixture-simulated",
      name: "Simulated technical fixture",
      url: null,
      origin: "simulated",
      reference: null,
      publishedAt: null,
    });
    const incomplete = report.sections.fundamentalAnalysis.facts[0];
    incomplete.provenance.completeness = { status: "partial", ratio: 0.5, present: 1, expected: 2 };
    report.dataQuality = {
      staleEvidenceIds: [stale.id],
      simulatedEvidenceIds: [simulated.id],
      incompleteEvidenceIds: [incomplete.id, "overall-conclusion"].sort(),
      conflicts: [{
        id: "conflict:market",
        kind: "source_disagreement",
        evidenceIds: ["market:close", "technical:rsi"],
        description: "The supplied market measures disagree.",
      }],
    };
    report.provenance.origin = "mixed";
    expect(validateResearchReport(report)).toMatchObject({ valid: true });

    let received: ResearchReportGenerationContext | undefined;
    const provider = providerFor(async (context) => {
      received = structuredClone(context);
      return validOutput(context);
    });
    const result = await generateResearchReport(provider, report);
    expect(result).toMatchObject({ status: "ok" });
    expect(received?.dataQuality).toMatchObject({
      staleEvidenceIds: [stale.id],
      simulatedEvidenceIds: [simulated.id],
      incompleteEvidenceIds: [incomplete.id, "overall-conclusion"].sort(),
      conflicts: [{ id: "conflict:market" }],
    });
    if (result.status !== "ok") return;
    expect(result.report.dataQuality?.staleEvidenceIds).toContain("ai:technical-analysis");
    expect(result.report.sections.risksAndOpportunities.status).toBe("partial");
    expect(result.report.sections.risksAndOpportunities.items[0].interpretation.basedOn)
      .toEqual(["market:close", "technical:rsi"]);
  });

  it("rejects invented numbers, source claims, recommendations, and predictions", async () => {
    const report = makeReport();
    const makeResponse = (replace: (output: ReturnType<typeof validOutput>) => void) =>
      providerFor(async (context) => {
        const output = validOutput(context);
        replace(output);
        return output;
      });

    const hallucinatedFigure = makeResponse((output) => {
      output.companyOverview!.text = "Revenue grew by twenty percent.";
    });
    expect(await generateResearchReport(hallucinatedFigure, report)).toMatchObject({
      status: "error",
      code: "POLICY_VIOLATION",
    });

    const inventedSource = makeResponse((output) => {
      output.technicalAnalysis!.text = "According to Upstox, the share looks strong.";
    });
    expect(await generateResearchReport(inventedSource, report)).toMatchObject({
      status: "error",
      code: "POLICY_VIOLATION",
    });

    const inventedAttribution = makeResponse((output) => {
      output.companyOverview!.text = "According to Market Watcher, the company is stable.";
    });
    expect(await generateResearchReport(inventedAttribution, report)).toMatchObject({
      status: "error",
      code: "POLICY_VIOLATION",
    });

    const inventedCause = makeResponse((output) => {
      output.fundamentalAnalysis[0].text = "Profitability improved because demand increased.";
    });
    expect(await generateResearchReport(inventedCause, report)).toMatchObject({
      status: "error",
      code: "POLICY_VIOLATION",
    });

    for (const text of [
      "You should buy this stock now.",
      "The price will definitely rise.",
      "The guaranteed price target is high.",
    ]) {
      const unsafe = makeResponse((output) => { output.overallConclusion!.text = text; });
      expect(await generateResearchReport(unsafe, report)).toMatchObject({
        status: "error",
        code: "POLICY_VIOLATION",
      });
    }
    expect(report.sections.companyOverview.interpretations).toEqual([]);
  });

  it("rejects missing, unavailable, out-of-section, and mixed-period citations", async () => {
    const report = makeReport();
    const mutateResponse = (mutate: (output: ReturnType<typeof validOutput>) => void) =>
      providerFor(async (context) => {
        const output = validOutput(context);
        mutate(output);
        return output;
      });

    expect(await generateResearchReport(mutateResponse((output) => {
      output.companyOverview!.evidenceIds = ["not-in-report"];
    }), report)).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });

    const reportWithMissingField = makeReport();
    const missingField = reportWithMissingField.sections.companyOverview.facts[1];
    missingField.availability = "unavailable";
    missingField.value = null;
    missingField.unit = null;
    missingField.unavailableReason = "Sector details are not recorded.";
    reportWithMissingField.sections.companyOverview.status = "partial";
    reportWithMissingField.sections.companyOverview.unavailableReason = "Some company details are unavailable.";
    expect(await generateResearchReport(mutateResponse((output) => {
      output.companyOverview!.evidenceIds = [missingField.id];
    }), reportWithMissingField)).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });

    expect(await generateResearchReport(mutateResponse((output) => {
      output.companyOverview!.evidenceIds = ["financial:annual:revenue"];
    }), report)).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });

    expect(await generateResearchReport(mutateResponse((output) => {
      output.fundamentalAnalysis[0].evidenceIds = [
        "financial:annual:revenue",
        "financial:quarterly:revenue",
      ];
    }), report)).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });

    expect(await generateResearchReport(mutateResponse((output) => {
      output.companyOverview = null;
    }), report)).toMatchObject({ status: "error", code: "INVALID_RESPONSE" });
  });

  it("rejects malformed, non-JSON, and invalid final report responses", async () => {
    const report = makeReport();
    expect(await generateResearchReport(providerFor(async () => ({ unexpected: true })), report)).toMatchObject({
      status: "error",
      code: "INVALID_RESPONSE",
    });
    expect(await generateResearchReport(providerFor(async () => "not JSON"), report)).toMatchObject({
      status: "error",
      code: "INVALID_RESPONSE",
    });

    const duplicateId = providerFor(async (context) => ({
      ...validOutput(context),
      technicalAnalysis: {
        text: "The supplied technical measures describe historical behavior.",
        evidenceIds: ["market:close"],
      },
    }));
    const invalidReport = makeReport();
    invalidReport.sections.companyOverview.facts[0].id = "market:close";
    expect(await generateResearchReport(duplicateId, invalidReport)).toMatchObject({
      status: "error",
      code: "INVALID_INPUT",
    });
  });

  it("contains provider errors and timeouts without mutating input evidence", async () => {
    const report = makeReport();
    const before = structuredClone(report);
    const providerFailure = await generateResearchReport(new MockAIProvider("error"), report);
    expect(providerFailure).toMatchObject({
      status: "error",
      code: "PROVIDER_ERROR",
    });
    expect(JSON.stringify(providerFailure)).not.toContain("Mock provider failure");
    expect(await generateResearchReport(new MockAIProvider("invalid"), report)).toMatchObject({
      status: "error",
      code: "INVALID_RESPONSE",
    });
    expect(await generateResearchReport(new MockAIProvider("unsafe"), report)).toMatchObject({
      status: "error",
      code: "POLICY_VIOLATION",
    });
    expect(await generateResearchReport(new MockAIProvider("hang"), report, { timeoutMs: 20 })).toMatchObject({
      status: "error",
      code: "TIMEOUT",
    });
    expect(report).toEqual(before);
  });

  it("handles disabled, unconfigured, unsupported, invalid, and insufficient inputs safely", async () => {
    const report = makeReport();
    expect(await generateResearchReport(null, report)).toMatchObject({ status: "disabled" });

    const unconfigured = providerFor(async () => ({}));
    unconfigured.status = () => ({
      id: "fixture-ai",
      name: "Fixture AI",
      configured: false,
      missingEnv: ["GROQ_API_KEY"],
      isMock: false,
      notes: [],
    });
    expect(await generateResearchReport(unconfigured, report)).toMatchObject({
      status: "error",
      code: "NOT_CONFIGURED",
    });

    const noCapability: AIProvider = {
      id: "stock-only",
      name: "Stock only",
      status: () => ({ id: "stock-only", name: "Stock only", configured: true, missingEnv: [], isMock: false, notes: [] }),
      generateStockExplanation: async () => ({}),
    };
    expect(await generateResearchReport(noCapability, report)).toMatchObject({
      status: "error",
      code: "PROVIDER_ERROR",
    });
    expect(await generateResearchReport(providerFor(async () => ({})), { invalid: true })).toMatchObject({
      status: "error",
      code: "INVALID_INPUT",
    });

    const empty = makeReport();
    for (const item of Object.values(empty.sections)) {
      if ("facts" in item) item.facts = [];
    }
    empty.sections.companyOverview = unavailableSection("No validated company facts.");
    empty.sections.technicalAnalysis = unavailableSection("No technical evidence.");
    empty.sections.fundamentalAnalysis = unavailableSection("No financial statements.");
    empty.sections.financialHealth = unavailableSection("No health metrics.");
    empty.provenance.origin = "unavailable";
    expect(await generateResearchReport(providerFor(async () => ({})), empty)).toMatchObject({
      status: "error",
      code: "INSUFFICIENT_DATA",
    });
  });

  it("uses the existing Groq transport with mocked HTTP only", async () => {
    const report = makeReport();
    const context = (await import("@/lib/ai/research-report-context")).researchReportGenerationContextFor(report);
    const content = JSON.stringify(validOutput(context));
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content }, finish_reason: "stop" }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const result = await generateResearchReport(new GroqProvider({
      apiKey: "gsk_test_research_1234567890",
      fetch,
    }), report);

    expect(result).toMatchObject({ status: "ok", provider: "groq", isMock: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    const request = JSON.parse((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(request.messages[0].content).toMatch(/do not generate or imply news/i);
    expect(request.messages[1].content).toContain('"financial:annual:revenue"');
  });
});
