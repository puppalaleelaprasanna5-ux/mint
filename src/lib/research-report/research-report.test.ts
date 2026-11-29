import { describe, expect, it } from "vitest";
import {
  stockResearchReportSchema,
  type ResearchEvidence,
  type StockResearchReport,
} from "./schema";
import { validateResearchReport } from "./validate";

const generatedAt = "2026-11-29T09:30:00.000Z";
const period = {
  type: "annual" as const,
  fiscalYear: 2026,
  fiscalQuarter: null,
  periodStart: "2025-04-01",
  periodEnd: "2026-03-31",
  filedAt: "2026-05-30",
};

const sources: StockResearchReport["sources"] = [
  { id: "market-data", name: "Mint market data", url: null, origin: "real", reference: null, publishedAt: null },
  { id: "financial-data", name: "Mint financial data", url: null, origin: "real", reference: null, publishedAt: null },
  { id: "mock-ai", name: "Mint mock AI provider", url: null, origin: "simulated", reference: null, publishedAt: null },
];

function provenance(
  sourceId: string | null,
  origin: "real" | "simulated" | "unavailable",
  reportingPeriod: typeof period | null = null,
  currency: string | null = "INR",
) {
  return {
    sourceId,
    relatedSourceIds: [],
    timestamp: generatedAt,
    reportingPeriod: reportingPeriod ? { ...reportingPeriod } : null,
    currency,
    freshness: { status: "current" as const, asOfDate: "2026-11-28", ageDays: 1 },
    completeness: { status: "complete" as const, ratio: 1, present: 1, expected: 1 },
    origin,
  };
}

function evidence(
  id: string,
  classification: ResearchEvidence["classification"],
  value: string | number | boolean,
  sourceId: string,
  origin: "real" | "simulated",
  basedOn: string[] = [],
  reportingPeriod: typeof period | null = null,
  unit: string | null = typeof value === "number" ? "INR" : null,
): ResearchEvidence {
  return {
    id,
    label: id.replace(/-/g, " "),
    classification,
    availability: "available",
    value,
    unit,
    unavailableReason: null,
    provenance: provenance(sourceId, origin, reportingPeriod),
    basedOn,
  };
}

function section(facts: ResearchEvidence[]) {
  return { status: "available" as const, facts, interpretations: [], unavailableReason: null };
}

function validReport(): StockResearchReport {
  const companyName = evidence("company-name", "verified_fact", "Example Holdings", "market-data", "real", [], null);
  const closingPrice = evidence("closing-price", "verified_fact", 1500, "market-data", "real", [], null);
  const revenue = evidence("annual-revenue", "verified_fact", 12_000_000_000, "financial-data", "real", [], period);
  const revenueGrowth = evidence("revenue-growth", "calculated_metric", 0.1, "financial-data", "real", ["annual-revenue"], period, "ratio");
  const healthScore = evidence("health-score", "calculated_metric", 72, "financial-data", "real", ["revenue-growth"], period, "score");
  const riskInterpretation = evidence(
    "risk-summary",
    "ai_interpretation",
    "The observed price history contains both steady periods and notable swings.",
    "mock-ai",
    "simulated",
    ["closing-price"],
    null,
  );
  const conclusion = evidence(
    "overall-conclusion",
    "ai_interpretation",
    "The available evidence is mixed and should be considered alongside its limitations.",
    "mock-ai",
    "simulated",
    ["health-score", "closing-price"],
    period,
  );

  return {
    schemaVersion: 1,
    reportId: "research-report-2026-11-29",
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
    sources: sources.map((source) => ({ ...source })),
    sections: {
      companyOverview: section([companyName]),
      technicalAnalysis: section([closingPrice]),
      fundamentalAnalysis: section([revenue, revenueGrowth]),
      financialHealth: section([healthScore]),
      newsAndSentiment: {
        status: "unavailable",
        facts: [],
        interpretations: [],
        unavailableReason: "News and sentiment integration is planned for Phase 7.",
      },
      risksAndOpportunities: {
        status: "available",
        items: [{ id: "historical-volatility", kind: "risk", interpretation: riskInterpretation }],
        unavailableReason: null,
      },
    },
    overallConclusion: conclusion,
  };
}

describe("stockResearchReportSchema", () => {
  it("accepts a report with sourced facts, calculated metrics, AI interpretations, and unavailable news", () => {
    const report = validReport();
    expect(stockResearchReportSchema.safeParse(report).success).toBe(true);
    expect(validateResearchReport(report)).toMatchObject({ valid: true });
  });

  it("continues accepting Phase 6.1 reports that predate aggregation quality metadata", () => {
    const report = JSON.parse(JSON.stringify(validReport(), (key, value) =>
      ["completeness", "relatedSourceIds", "reference", "publishedAt", "dataQuality"].includes(key)
        ? undefined
        : value,
    ));
    expect(validateResearchReport(report).valid).toBe(true);
  });

  it("requires every section and represents unavailable sections explicitly", () => {
    const report = validReport();
    delete (report.sections as unknown as Record<string, unknown>).technicalAnalysis;
    expect(validateResearchReport(report)).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([expect.objectContaining({ path: "sections.technicalAnalysis" })]),
    });

    const withMissingNews = validReport();
    withMissingNews.sections.newsAndSentiment = {
      status: "unavailable",
      facts: [],
      interpretations: [],
      unavailableReason: "No news provider is integrated.",
    };
    expect(validateResearchReport(withMissingNews).valid).toBe(true);
  });

  it("rejects malformed values, currencies, periods, and freshness context", () => {
    const report = validReport();
    (report.sections.fundamentalAnalysis.facts[0] as unknown as { value: number }).value = Number.NaN;
    expect(validateResearchReport(report).valid).toBe(false);

    const badCurrency = validReport();
    badCurrency.sections.technicalAnalysis.facts[0].provenance.currency = "US";
    expect(validateResearchReport(badCurrency).valid).toBe(false);

    const badPeriod = validReport();
    badPeriod.sections.fundamentalAnalysis.facts[0].provenance.reportingPeriod!.periodEnd = "2026-02-31";
    expect(validateResearchReport(badPeriod).valid).toBe(false);

    const badFreshness = validReport();
    badFreshness.sections.technicalAnalysis.facts[0].provenance.freshness = {
      status: "unknown",
      asOfDate: "2026-11-28",
      ageDays: 1,
    };
    expect(validateResearchReport(badFreshness).valid).toBe(false);

    const unsafeSourceUrl = validReport();
    unsafeSourceUrl.sources[0].url = "javascript:alert(1)";
    expect(validateResearchReport(unsafeSourceUrl).valid).toBe(false);
  });

  it("rejects mismatched source origins, report provenance, and dangling evidence references", () => {
    const mismatchedSource = validReport();
    mismatchedSource.sections.technicalAnalysis.facts[0].provenance.origin = "simulated";
    expect(validateResearchReport(mismatchedSource).issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: expect.stringContaining("provenance.origin") }),
    ]));

    const mismatchedReport = validReport();
    mismatchedReport.provenance.origin = "real";
    expect(validateResearchReport(mismatchedReport).issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "provenance.origin" }),
    ]));

    const distinctFactCurrency = validReport();
    distinctFactCurrency.sections.fundamentalAnalysis.facts[0].provenance.currency = "USD";
    expect(validateResearchReport(distinctFactCurrency)).toMatchObject({ valid: true });
    expect(distinctFactCurrency.sections.fundamentalAnalysis.facts[0].provenance.currency).toBe("USD");

    const danglingReference = validReport();
    danglingReference.overallConclusion.basedOn = ["unreported-price"];
    expect(validateResearchReport(danglingReference).issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining("not present in the report") }),
    ]));
  });

  it("rejects unsafe recommendations, predictions, price targets, and ungrounded figures in AI interpretations", () => {
    const examples = [
      "You should buy this stock now.",
      "The price will definitely rise.",
      "The guaranteed price target is 2000.",
      "Revenue improved by twenty percent.",
      "According to an unlisted source, results are strong.",
    ];

    for (const text of examples) {
      const report = validReport();
      report.sections.risksAndOpportunities.items[0].interpretation.value = text;
      expect(validateResearchReport(report).valid, text).toBe(false);
    }
  });

  it("requires calculations and AI interpretations to cite available non-AI evidence", () => {
    const unsupportedMetric = validReport();
    unsupportedMetric.sections.financialHealth.facts[0].basedOn = [];
    expect(validateResearchReport(unsupportedMetric).valid).toBe(false);

    const aiReferencesAi = validReport();
    aiReferencesAi.overallConclusion.basedOn = ["risk-summary"];
    expect(validateResearchReport(aiReferencesAi).issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining("not an available verified fact or calculated metric") }),
    ]));
  });
});
