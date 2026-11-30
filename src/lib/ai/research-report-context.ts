import type {
  ResearchDataQuality,
  ResearchEvidence,
  ResearchOrigin,
  ResearchSource,
  ResearchSection,
  StockResearchReport,
} from "@/lib/research-report/schema";

export type ResearchPeriod = NonNullable<ResearchEvidence["provenance"]["reportingPeriod"]>;

export interface ResearchReportSectionContext {
  status: ResearchSection["status"];
  facts: ResearchEvidence[];
  unavailableReason: string | null;
}

export interface ResearchPeriodGroupContext {
  period: ResearchPeriod;
  facts: ResearchEvidence[];
}

export interface ResearchReportGenerationContext {
  instrument: StockResearchReport["instrument"];
  origin: ResearchOrigin;
  sources: ResearchSource[];
  dataQuality: ResearchDataQuality;
  companyOverview: ResearchReportSectionContext;
  technicalAnalysis: ResearchReportSectionContext;
  fundamentalAnalysis: {
    status: ResearchSection["status"];
    periods: ResearchPeriodGroupContext[];
    unavailableReason: string | null;
  };
  financialHealth: {
    status: ResearchSection["status"];
    periods: ResearchPeriodGroupContext[];
    unavailableReason: string | null;
  };
  newsAndSentiment: {
    status: ResearchSection["status"];
    articleCount: number;
    note: string;
  };
}

export function researchReportGenerationContextFor(report: StockResearchReport): ResearchReportGenerationContext {
  const periodGroupsFor = (section: ResearchSection): ResearchPeriodGroupContext[] => {
    const groups = new Map<string, ResearchPeriodGroupContext>();
    for (const fact of section.facts) {
      const period = fact.provenance.reportingPeriod;
      if (!period) continue;
      const key = JSON.stringify(period);
      const group = groups.get(key);
      if (group) group.facts.push(structuredClone(fact));
      else groups.set(key, { period: structuredClone(period), facts: [structuredClone(fact)] });
    }
    return [...groups.values()];
  };
  const sectionFor = (section: ResearchSection): ResearchReportSectionContext => ({
    status: section.status,
    facts: structuredClone(section.facts),
    unavailableReason: section.unavailableReason,
  });

  const allEvidence = [
    ...Object.values(report.sections).flatMap((section) =>
      "facts" in section ? section.facts : section.items.map((item) => item.interpretation),
    ),
    report.overallConclusion,
  ];
  const dataQuality = report.dataQuality ?? {
    staleEvidenceIds: allEvidence.filter((fact) => fact.provenance.freshness.status === "stale").map((fact) => fact.id).sort(),
    simulatedEvidenceIds: allEvidence.filter((fact) => fact.provenance.origin === "simulated").map((fact) => fact.id).sort(),
    incompleteEvidenceIds: allEvidence
      .filter((fact) => fact.provenance.completeness?.status === "partial" || fact.provenance.completeness?.status === "empty")
      .map((fact) => fact.id)
      .sort(),
    conflicts: [],
  };

  return {
    instrument: structuredClone(report.instrument),
    origin: report.provenance.origin,
    sources: structuredClone(report.sources),
    dataQuality: structuredClone(dataQuality),
    companyOverview: sectionFor(report.sections.companyOverview),
    technicalAnalysis: sectionFor(report.sections.technicalAnalysis),
    fundamentalAnalysis: {
      status: report.sections.fundamentalAnalysis.status,
      periods: periodGroupsFor(report.sections.fundamentalAnalysis),
      unavailableReason: report.sections.fundamentalAnalysis.unavailableReason,
    },
    financialHealth: {
      status: report.sections.financialHealth.status,
      periods: periodGroupsFor(report.sections.financialHealth),
      unavailableReason: report.sections.financialHealth.unavailableReason,
    },
    newsAndSentiment: {
      status: report.sections.newsAndSentiment.status,
      articleCount: report.sections.newsAndSentiment.facts.filter((fact) =>
        fact.id.endsWith(":headline") && fact.availability === "available",
      ).length,
      note: "News, sentiment, and events are compiled separately and already included in the report. Do not generate, restate, or imply them in your output.",
    },
  };
}
