import { describe, expect, it } from "vitest";
import type { ResearchEvidence, ResearchSection, StockResearchReport } from "./schema";
import { validateResearchReport } from "./validate";
import { verifyResearchReportQuality } from "./quality";

const timestamp = "2026-11-29T10:00:00.000Z";
const annualPeriod = {
  type: "annual" as const,
  fiscalYear: 2026,
  fiscalQuarter: null,
  periodStart: "2025-04-01",
  periodEnd: "2026-03-31",
  filedAt: "2026-05-30",
};

function provenance(
  sourceId: string,
  origin: "real" | "simulated",
  reportingPeriod: typeof annualPeriod | null = null,
  currency: string | null = "INR",
): ResearchEvidence["provenance"] {
  return {
    sourceId,
    relatedSourceIds: [],
    timestamp,
    reportingPeriod: reportingPeriod ? { ...reportingPeriod } : null,
    currency,
    freshness: { status: "current", asOfDate: "2026-11-28", ageDays: 1 },
    completeness: { status: "complete", ratio: 1, present: 2, expected: 2 },
    origin,
  };
}

function fact(
  id: string,
  label: string,
  value: string | number,
  options: {
    period?: typeof annualPeriod | null;
    currency?: string | null;
    classification?: ResearchEvidence["classification"];
    basedOn?: string[];
  } = {},
): ResearchEvidence {
  return {
    id,
    label,
    classification: options.classification ?? "verified_fact",
    availability: "available",
    value,
    unit: typeof value === "number" ? "INR" : null,
    unavailableReason: null,
    provenance: provenance("real-data", "real", options.period ?? null, options.currency),
    basedOn: options.basedOn ?? [],
  };
}

function ai(
  id: string,
  value: string,
  basedOn: string[],
  period: typeof annualPeriod | null = null,
  currency: string | null = "INR",
): ResearchEvidence {
  return {
    id,
    label: id.replace(/-/g, " "),
    classification: "ai_interpretation",
    availability: "available",
    value,
    unit: null,
    unavailableReason: null,
    provenance: provenance("mock-ai", "simulated", period, currency),
    basedOn,
  };
}

function section(facts: ResearchEvidence[], interpretations: ResearchEvidence[] = []): ResearchSection {
  return { status: "available", facts, interpretations, unavailableReason: null };
}

function makeReport(): StockResearchReport {
  const revenue = fact("financial:annual:revenue", "Revenue", 1200, { period: annualPeriod });
  const price = fact("market:close", "Latest close", 3000);
  const healthScore = fact("health:annual:overall", "Overall financial health score", 72, {
    period: annualPeriod,
    currency: null,
    classification: "calculated_metric",
    basedOn: [revenue.id],
  });
  return {
    schemaVersion: 1,
    reportId: "research-report-2026-11-29",
    generatedAt: timestamp,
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
      { id: "real-data", name: "Validated Mint data", url: null, origin: "real" },
      { id: "mock-ai", name: "Mock AI", url: null, origin: "simulated" },
    ],
    sections: {
      companyOverview: section(
        [fact("company:sector", "Sector", "Technology", { currency: null })],
        [ai("ai:overview", "The supplied company facts provide a limited description.", ["company:sector"], null, null)],
      ),
      technicalAnalysis: section(
        [price],
        [ai("ai:technical", "Historical price evidence describes past movement without predicting future outcomes.", ["market:close"])],
      ),
      fundamentalAnalysis: section(
        [revenue],
        [ai("ai:fundamental", "The cited financial measure describes the reported period.", [revenue.id], annualPeriod)],
      ),
      financialHealth: section(
        [healthScore],
        [ai("ai:health", "The available score summarizes the supplied financial health measure.", [healthScore.id], annualPeriod, null)],
      ),
      newsAndSentiment: {
        status: "unavailable",
        facts: [],
        interpretations: [],
        unavailableReason: "News integration is unavailable until Phase 7.",
      },
      risksAndOpportunities: {
        status: "available",
        items: [{
          id: "risk:market-uncertainty",
          kind: "risk",
          interpretation: ai("ai:risk", "Historical price movement includes uncertainty that should be considered.", [price.id]),
        }],
        unavailableReason: null,
      },
    },
    overallConclusion: ai(
      "ai:conclusion",
      "The available evidence provides context, but its limitations remain important.",
      [price.id, healthScore.id],
      null,
    ),
  };
}

function allEvidence(report: StockResearchReport): ResearchEvidence[] {
  const evidence: ResearchEvidence[] = [];
  for (const section of Object.values(report.sections)) {
    if ("facts" in section) evidence.push(...section.facts, ...section.interpretations);
    else evidence.push(...section.items.map((item) => item.interpretation));
  }
  evidence.push(report.overallConclusion);
  return evidence;
}

function qualityMetadata(report: StockResearchReport, conflicts: NonNullable<StockResearchReport["dataQuality"]>["conflicts"] = []) {
  const evidence = allEvidence(report);
  return {
    staleEvidenceIds: evidence.filter((item) => item.provenance.freshness.status === "stale").map((item) => item.id).sort(),
    simulatedEvidenceIds: evidence.filter((item) => item.provenance.origin === "simulated").map((item) => item.id).sort(),
    incompleteEvidenceIds: evidence
      .filter((item) => item.provenance.completeness?.status === "partial" || item.provenance.completeness?.status === "empty")
      .map((item) => item.id)
      .sort(),
    conflicts,
  };
}

describe("verifyResearchReportQuality", () => {
  it("verifies traceability while reporting coverage and uncertainty without claiming reliability", () => {
    const report = makeReport();
    expect(validateResearchReport(report).valid).toBe(true);
    const before = structuredClone(report);

    const summary = verifyResearchReportQuality(report);

    expect(summary.reportValid).toBe(true);
    expect(summary.evidenceCoverage).toMatchObject({ available: 4, expected: 4, ratio: 1 });
    expect(summary.citationCoverage).toMatchObject({
      interpretations: 6,
      citedInterpretations: 6,
      verifiedInterpretations: 6,
      uncitedInterpretations: 0,
      ratio: 1,
    });
    expect(summary.dataFreshness).toMatchObject({ current: 4, stale: 0, unknown: 0 });
    expect(summary.simulatedFactEvidenceIds).toEqual([]);
    expect(summary.simulatedEvidenceIds).toContain("ai:conclusion");
    expect(summary.unresolvedConflicts).toEqual([]);
    expect(summary.factualAccuracyNote).toMatch(/not factual accuracy or report reliability/);
    expect(summary).not.toHaveProperty("reliable");
    expect(report).toEqual(before);
  });

  it("identifies missing citations, invalid references, and citations from another section", () => {
    const missing = makeReport();
    missing.sections.companyOverview.interpretations[0].basedOn = [];
    const missingSummary = verifyResearchReportQuality(missing);
    expect(missingSummary.reportValid).toBe(false);
    expect(missingSummary.citationCoverage.uncitedInterpretations).toBe(1);
    expect(missingSummary.qualityWarnings).toContainEqual(expect.objectContaining({
      code: "uncited_interpretation",
      severity: "error",
    }));

    const incorrect = makeReport();
    incorrect.sections.technicalAnalysis.interpretations[0].basedOn = ["financial:annual:revenue"];
    const incorrectSummary = verifyResearchReportQuality(incorrect);
    expect(incorrectSummary.qualityWarnings).toContainEqual(expect.objectContaining({
      code: "wrong_section_citation",
      severity: "error",
    }));

    const missingReference = makeReport();
    missingReference.sections.technicalAnalysis.interpretations[0].basedOn = ["unreported-price"];
    expect(verifyResearchReportQuality(missingReference).qualityWarnings).toContainEqual(expect.objectContaining({
      code: "invalid_citation",
      severity: "error",
    }));
  });

  it("detects reporting-period and currency mismatches against cited evidence", () => {
    const wrongPeriod = makeReport();
    wrongPeriod.sections.fundamentalAnalysis.interpretations[0].provenance.reportingPeriod = {
      ...annualPeriod,
      fiscalYear: 2025,
      periodStart: "2024-04-01",
      periodEnd: "2025-03-31",
      filedAt: null,
    };
    expect(verifyResearchReportQuality(wrongPeriod).qualityWarnings).toContainEqual(expect.objectContaining({
      code: "reporting_period_mismatch",
      severity: "error",
    }));

    const wrongCurrency = makeReport();
    wrongCurrency.sections.technicalAnalysis.interpretations[0].provenance.currency = "USD";
    expect(verifyResearchReportQuality(wrongCurrency).qualityWarnings).toContainEqual(expect.objectContaining({
      code: "currency_mismatch",
      severity: "error",
    }));
  });

  it("reports source conflicts, duplicate contradictory values, and opposing growth signals", () => {
    const report = makeReport();
    const conflictingRevenue = fact("financial:annual:revenue-second", "Revenue", 1100, { period: annualPeriod });
    report.sections.fundamentalAnalysis.facts.push(conflictingRevenue);
    const priorRevenue = report.sections.fundamentalAnalysis.facts[0];
    report.sections.fundamentalAnalysis.facts.push(
      fact("growth:revenue", "Revenue growth", 0.1, {
        period: annualPeriod,
        currency: null,
        classification: "calculated_metric",
        basedOn: [priorRevenue.id],
      }),
      fact("growth:net-income", "Net income growth", -0.05, {
        period: annualPeriod,
        currency: null,
        classification: "calculated_metric",
        basedOn: [priorRevenue.id],
      }),
    );
    const conflict = {
      id: "conflict:provider-values",
      kind: "source_disagreement" as const,
      evidenceIds: [priorRevenue.id, conflictingRevenue.id],
      description: "Two providers report different revenue values.",
    };
    report.dataQuality = qualityMetadata(report, [conflict]);

    const summary = verifyResearchReportQuality(report);
    expect(summary.unresolvedConflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "conflict:provider-values", detectedBy: "aggregation" }),
      expect.objectContaining({ kind: "contradictory_values", detectedBy: "verification" }),
    ]));
    expect(summary.qualityWarnings).toContainEqual(expect.objectContaining({
      code: "opposing_financial_signals",
      severity: "warning",
    }));
    expect(summary.reportValid).toBe(false);
  });

  it("surfaces stale, simulated, incomplete, and unavailable evidence", () => {
    const report = makeReport();
    const stale = report.sections.technicalAnalysis.facts[0];
    stale.provenance.freshness = { status: "stale", asOfDate: "2026-01-01", ageDays: 332 };
    const simulated = report.sections.companyOverview.facts[0];
    simulated.provenance.sourceId = "simulated-data";
    simulated.provenance.origin = "simulated";
    report.sources.push({ id: "simulated-data", name: "Simulated fixture", url: null, origin: "simulated" });
    const partial = report.sections.fundamentalAnalysis.facts[0];
    partial.provenance.completeness = { status: "partial", ratio: 0.5, present: 1, expected: 2 };
    const unavailable: ResearchEvidence = {
      id: "financial:cashflow",
      label: "Cash-flow statement",
      classification: "verified_fact",
      availability: "unavailable",
      value: null,
      unit: null,
      unavailableReason: "No cash-flow statement was supplied.",
      provenance: {
        ...provenance("real-data", "real", annualPeriod),
        completeness: { status: "empty", ratio: 0, present: 0, expected: 1 },
      },
      basedOn: [],
    };
    report.sections.fundamentalAnalysis.facts.push(unavailable);
    report.sections.fundamentalAnalysis.status = "partial";
    report.sections.fundamentalAnalysis.unavailableReason = "Some financial statement fields are unavailable.";
    report.provenance.origin = "mixed";

    const summary = verifyResearchReportQuality(report);
    expect(summary.dataFreshness.staleEvidenceIds).toContain(stale.id);
    expect(summary.simulatedFactEvidenceIds).toContain(simulated.id);
    expect(summary.unavailableEvidenceIds).toContain(unavailable.id);
    expect(summary.completeness.partial).toBeGreaterThan(0);
    expect(summary.completeness.empty).toBeGreaterThan(0);
    expect(summary.qualityWarnings.map((finding) => finding.code)).toEqual(expect.arrayContaining([
      "stale_data",
      "simulated_evidence",
      "incomplete_evidence",
      "unavailable_evidence",
      "freshness_mismatch",
      "completeness_mismatch",
    ]));
  });

  function withNews(report: StockResearchReport, basedOn: string[]): StockResearchReport {
    const newsProvenance = (origin: "real" | "simulated"): ResearchEvidence["provenance"] => ({
      sourceId: "news-source",
      relatedSourceIds: [],
      timestamp,
      reportingPeriod: null,
      currency: null,
      freshness: { status: "current", asOfDate: "2026-11-28", ageDays: 1 },
      completeness: { status: "complete", ratio: 1, present: 6, expected: 6 },
      origin,
    });
    report.sources.push({ id: "news-source", name: "Example Publisher", url: "https://publisher.example.com/a", origin: "real" });
    report.sections.newsAndSentiment = {
      status: "available",
      facts: [
        { id: "news:a:headline", label: "Company news headline", classification: "verified_fact", availability: "available", value: "Example reports revenue growth", unit: null, unavailableReason: null, provenance: newsProvenance("real"), basedOn: [] },
        { id: "news:a:sentiment", label: "News sentiment classification", classification: "ai_analysis", availability: "available", value: "positive tone (model-assessed confidence 80%)", unit: null, unavailableReason: null, provenance: newsProvenance("real"), basedOn },
      ],
      interpretations: [
        { id: "news:a:sentiment-note", label: "News sentiment interpretation", classification: "ai_interpretation", availability: "available", value: "The supplied wording is positive.", unit: null, unavailableReason: null, provenance: newsProvenance("real"), basedOn: ["news:a:sentiment"] },
      ],
      unavailableReason: null,
    };
    report.provenance.origin = "mixed";
    return report;
  }

  it("verifies integrated news intelligence and surfaces an informational summary", () => {
    const report = withNews(makeReport(), ["news:a:headline"]);
    report.dataQuality = qualityMetadata(report);
    expect(validateResearchReport(report).valid).toBe(true);

    const summary = verifyResearchReportQuality(report);
    expect(summary.reportValid).toBe(true);
    expect(summary.qualityWarnings).toContainEqual(expect.objectContaining({ code: "news_intelligence_included", severity: "info" }));
    expect(summary.evidenceCoverage.sections.newsAndSentiment.available).toBe(2);
    expect(summary.qualityWarnings.some((finding) => finding.code === "news_not_enabled")).toBe(false);
  });

  it("flags stored news analysis that is not linked to a verified article", () => {
    const report = withNews(makeReport(), ["market:close"]);
    report.dataQuality = qualityMetadata(report);
    const summary = verifyResearchReportQuality(report);
    expect(summary.qualityWarnings).toContainEqual(expect.objectContaining({ code: "news_analysis_unlinked", severity: "error" }));
    expect(summary.reportValid).toBe(false);
  });

  it("reports missing sections and unsafe claims as verification errors", () => {
    const missingSection = makeReport();
    delete (missingSection.sections as unknown as Record<string, unknown>).financialHealth;
    const missingSummary = verifyResearchReportQuality(missingSection);
    expect(missingSummary.reportValid).toBe(false);
    expect(missingSummary.qualityWarnings).toContainEqual(expect.objectContaining({
      code: "missing_section",
      path: "sections.financialHealth",
    }));

    const unsafe = makeReport();
    unsafe.overallConclusion.value = "You should buy this stock because the price will rise.";
    const unsafeSummary = verifyResearchReportQuality(unsafe);
    expect(unsafeSummary.reportValid).toBe(false);
    expect(unsafeSummary.qualityWarnings).toContainEqual(expect.objectContaining({
      code: "unsafe_claim",
      severity: "error",
    }));
  });
});
