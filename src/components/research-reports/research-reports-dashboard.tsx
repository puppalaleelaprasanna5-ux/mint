"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  FileText,
  RefreshCw,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import {
  Card,
  CardHeader,
  EmptyState,
  Skeleton,
  buttonStyles,
} from "@/components/ui";
import {
  fetchResearchReportHistory,
  fetchStoredResearchReport,
  generateResearchReportRequest,
} from "@/lib/research-report/api-client";
import type {
  ResearchReportListItemDTO,
  StoredResearchReportDTO,
} from "@/lib/research-report/api-schema";
import type { ResearchEvidence, ResearchSection, StockResearchReport } from "@/lib/research-report/schema";

type HistoryState =
  | { status: "loading" }
  | { status: "loaded"; reports: ResearchReportListItemDTO[] }
  | { status: "error"; message: string };
type DetailState =
  | { status: "idle" }
  | { status: "loading"; reportId: string }
  | { status: "loaded"; reportId: string }
  | { status: "error"; reportId: string; message: string };
type GenerationState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "success"; reused: boolean }
  | { status: "error"; message: string };

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function summarizeReport(report: StoredResearchReportDTO): ResearchReportListItemDTO {
  const { quality } = report;
  if (!quality.reportValid) {
    throw new Error("A report must pass quality verification before it can appear in history.");
  }
  return {
    id: report.id,
    reportId: report.reportId,
    reportVersion: report.reportVersion,
    createdAt: report.createdAt,
    origin: report.origin,
    instrument: report.report.instrument,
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

export function ResearchReportsDashboard({ instrumentId }: { instrumentId: string }) {
  return <ResearchReportsDashboardContent key={instrumentId} instrumentId={instrumentId} />;
}

function ResearchReportsDashboardContent({ instrumentId }: { instrumentId: string }) {
  const [history, setHistory] = useState<HistoryState>({ status: "loading" });
  const [detail, setDetail] = useState<DetailState>({ status: "idle" });
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [selectedReport, setSelectedReport] = useState<StoredResearchReportDTO | null>(null);
  const [generation, setGeneration] = useState<GenerationState>({ status: "idle" });
  const generationInFlight = useRef(false);
  const idempotencyKey = useRef<string | null>(null);
  const detailController = useRef<AbortController | null>(null);
  const detailSequence = useRef(0);

  const openReport = useCallback(async (reportId: string) => {
    detailController.current?.abort();
    const controller = new AbortController();
    detailController.current = controller;
    const sequence = ++detailSequence.current;
    setSelectedReportId(reportId);
    setSelectedReport(null);
    setDetail({ status: "loading", reportId });
    try {
      const report = await fetchStoredResearchReport(instrumentId, reportId, fetch, controller.signal);
      if (sequence !== detailSequence.current || controller.signal.aborted) return;
      setSelectedReport(report);
      setDetail({ status: "loaded", reportId });
    } catch (error) {
      if (sequence !== detailSequence.current || controller.signal.aborted) return;
      setDetail({
        status: "error",
        reportId,
        message: messageOf(error, "This report could not be opened."),
      });
    }
  }, [instrumentId]);

  const refreshHistory = useCallback(async () => {
    try {
      const result = await fetchResearchReportHistory(instrumentId);
      setHistory({ status: "loaded", reports: result.reports });
      return result.reports;
    } catch (error) {
      setHistory({
        status: "error",
        message: messageOf(error, "Research report history could not be loaded."),
      });
      return null;
    }
  }, [instrumentId]);

  useEffect(() => {
    const controller = new AbortController();
    fetchResearchReportHistory(instrumentId, fetch, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setHistory({ status: "loaded", reports: result.reports });
        const latest = result.reports[0];
        if (latest) void openReport(latest.reportId);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setHistory({
          status: "error",
          message: messageOf(error, "Research report history could not be loaded."),
        });
      });

    return () => {
      controller.abort();
      detailController.current?.abort();
    };
  }, [instrumentId, openReport]);

  async function generateReport() {
    if (generationInFlight.current) return;
    generationInFlight.current = true;
    setGeneration({ status: "loading" });
    if (!idempotencyKey.current) idempotencyKey.current = globalThis.crypto.randomUUID();

    try {
      const result = await generateResearchReportRequest(instrumentId, idempotencyKey.current);
      idempotencyKey.current = null;
      setSelectedReport(result.report);
      setSelectedReportId(result.report.reportId);
      setDetail({ status: "loaded", reportId: result.report.reportId });
      setGeneration({ status: "success", reused: result.reused });
      setHistory((current) => {
        const reports = current.status === "loaded" ? current.reports : [];
        return {
          status: "loaded",
          reports: [
            summarizeReport(result.report),
            ...reports.filter((item) => item.reportId !== result.report.reportId),
          ].slice(0, 50),
        };
      });
      await refreshHistory();
    } catch (error) {
      setGeneration({
        status: "error",
        message: messageOf(error, "The report could not be generated. Please try again."),
      });
    } finally {
      generationInFlight.current = false;
    }
  }

  return (
    <section aria-labelledby="research-reports-heading" className="space-y-4">
      <Card>
        <CardHeader
          title={<span id="research-reports-heading">Research reports</span>}
          subtitle="Evidence-based snapshots combining existing technical and fundamental analysis"
          right={(
            <button
              type="button"
              className={buttonStyles.primary}
              onClick={() => void generateReport()}
              disabled={generation.status === "loading"}
              aria-busy={generation.status === "loading"}
            >
              {generation.status === "loading"
                ? <RefreshCw className="size-4 animate-spin" aria-hidden />
                : <Sparkles className="size-4" aria-hidden />}
              {generation.status === "loading" ? "Generating…" : "Generate report"}
            </button>
          )}
        />
        <div className="space-y-4 p-4 sm:p-5">
          <p className="text-sm leading-relaxed text-muted">
            Reports preserve the evidence and reporting context available when they were created. They are research
            summaries, not investment recommendations or predictions.
          </p>

          {generation.status === "loading" ? (
            <div className="flex items-center gap-2 rounded-lg border border-accent/30 bg-accent-soft px-3 py-2 text-sm text-accent-strong" role="status" aria-live="polite">
              <RefreshCw className="size-4 animate-spin" aria-hidden />
              Gathering evidence, generating interpretations, and checking report quality…
            </div>
          ) : null}
          {generation.status === "success" ? (
            <div className="flex items-center gap-2 rounded-lg border border-up/30 bg-up/10 px-3 py-2 text-sm text-up" role="status">
              <CheckCircle2 className="size-4 shrink-0" aria-hidden />
              {generation.reused ? "The matching saved report was opened." : "Report generated, checked, and saved."}
            </div>
          ) : null}
          {generation.status === "error" ? (
            <p className="flex items-start gap-2 rounded-lg border border-down/30 bg-down/10 px-3 py-2 text-sm text-down" role="alert">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              {generation.message}
            </p>
          ) : null}

          <div className="grid gap-4 border-t border-line pt-4 lg:grid-cols-[minmax(0,1fr)_minmax(16rem,0.75fr)]">
            <div className="min-w-0">
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-subtle">Previous reports</h3>
              {history.status === "loading" ? (
                <div className="space-y-2" aria-busy="true">
                  <Skeleton className="h-12 w-full" />
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : null}
              {history.status === "error" ? (
                <div className="space-y-2">
                  <p className="text-sm text-down" role="alert">{history.message}</p>
                  <button type="button" className={buttonStyles.secondary} onClick={() => void refreshHistory()}>
                    <RefreshCw className="size-4" aria-hidden /> Retry history
                  </button>
                </div>
              ) : null}
              {history.status === "loaded" && history.reports.length === 0 ? (
                <EmptyState icon={<FileText className="size-5" />} title="No saved reports yet">
                  <p>Generate a report to create a dated, reusable research snapshot.</p>
                </EmptyState>
              ) : null}
              {history.status === "loaded" && history.reports.length > 0 ? (
                <ul className="max-h-72 space-y-2 overflow-y-auto">
                  {history.reports.map((report) => (
                    <li key={report.reportId}>
                      <button
                        type="button"
                        aria-pressed={selectedReportId === report.reportId}
                        disabled={detail.status === "loading"}
                        onClick={() => void openReport(report.reportId)}
                        className={`w-full rounded-lg border px-3 py-2 text-left transition-colors ${
                          selectedReportId === report.reportId
                            ? "border-accent/50 bg-accent-soft"
                            : "border-line bg-surface-2 hover:bg-surface-3"
                        } disabled:cursor-wait disabled:opacity-70`}
                      >
                        <span className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-fg">
                            <Clock3 className="size-3.5 text-subtle" aria-hidden />
                            {formatDateTime(report.createdAt)}
                          </span>
                          <OriginBadge origin={report.origin} />
                        </span>
                        <span className="mt-1 block text-[11px] text-muted">
                          {report.quality.warningCount} warning{report.quality.warningCount === 1 ? "" : "s"}
                          {" · "}
                          {report.quality.evidenceCoverage.available}/{report.quality.evidenceCoverage.expected} evidence items
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>

            <div className="min-w-0 rounded-lg border border-line bg-surface-2/50 p-3">
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-subtle">Report snapshot</h3>
              {detail.status === "loading" ? (
                <div className="space-y-2" role="status" aria-busy="true">
                  <p className="text-xs text-muted">Opening the saved report…</p>
                  <Skeleton className="h-5 w-3/4" />
                  <Skeleton className="h-12 w-full" />
                </div>
              ) : null}
              {detail.status === "error" ? <p role="alert" className="text-sm text-down">{detail.message}</p> : null}
              {detail.status === "idle" ? (
                <p className="text-sm text-muted">Choose a saved report or generate a new one.</p>
              ) : null}
              {detail.status === "loaded" && selectedReport ? (
                <p className="text-sm text-muted">
                  Opened snapshot from {formatDateTime(selectedReport.createdAt)}. Its captured evidence is preserved.
                </p>
              ) : null}
            </div>
          </div>
        </div>
      </Card>

      {selectedReport ? <ResearchReportSnapshotView stored={selectedReport} /> : null}
    </section>
  );
}

export function ResearchReportSnapshotView({ stored }: { stored: StoredResearchReportDTO }) {
  const report = stored.report;
  const evidenceById = new Map<string, ResearchEvidence>();
  const sectionNameByEvidenceId = new Map<string, string>();
  const addSectionEvidence = (name: string, section: ResearchSection) => {
    for (const item of [...section.facts, ...section.interpretations]) {
      evidenceById.set(item.id, item);
      sectionNameByEvidenceId.set(item.id, name);
    }
  };
  addSectionEvidence("Company overview", report.sections.companyOverview);
  addSectionEvidence("Technical analysis", report.sections.technicalAnalysis);
  addSectionEvidence("Fundamental analysis", report.sections.fundamentalAnalysis);
  addSectionEvidence("Financial health", report.sections.financialHealth);
  addSectionEvidence("News and sentiment", report.sections.newsAndSentiment);
  for (const item of report.sections.risksAndOpportunities.items) {
    evidenceById.set(item.interpretation.id, item.interpretation);
    sectionNameByEvidenceId.set(item.interpretation.id, "Risks and opportunities");
  }
  evidenceById.set(report.overallConclusion.id, report.overallConclusion);
  sectionNameByEvidenceId.set(report.overallConclusion.id, "Overall conclusion");
  const sources = new Map(report.sources.map((source) => [source.id, source]));

  return (
    <div className="space-y-4" aria-label="Research report snapshot">
      <Card>
        <CardHeader
          title={`${report.instrument.symbol} · Research report`}
          subtitle={`${report.instrument.name} · ${report.instrument.market} · ${report.instrument.currency}`}
          right={<OriginBadge origin={stored.origin} />}
        />
        <div className="grid gap-3 p-4 sm:grid-cols-2 sm:p-5 lg:grid-cols-4">
          <ContextValue label="Saved snapshot" value={formatDateTime(stored.createdAt)} />
          <ContextValue label="Report generated" value={formatDateTime(report.generatedAt)} />
          <ContextValue label="Report version" value={`v${stored.reportVersion}`} />
          <ContextValue label="Quality checks" value={stored.quality.reportValid ? "Passed · see coverage and warnings" : "Needs review"} />
        </div>
        <div className="border-t border-line px-4 py-3 text-xs leading-relaxed text-muted sm:px-5">
          This is a saved snapshot. Opening it does not refresh or recalculate its evidence. AI explanations are
          interpretations of cited evidence and are not guarantees or investment recommendations.
        </div>
      </Card>

      <QualitySummary stored={stored} />

      <div className="grid min-w-0 gap-4 xl:grid-cols-2">
        <ReportSectionCard
          title="Company overview"
          section={report.sections.companyOverview}
          sources={sources}
          evidenceById={evidenceById}
          sectionNameByEvidenceId={sectionNameByEvidenceId}
        />
        <ReportSectionCard
          title="Technical analysis"
          section={report.sections.technicalAnalysis}
          sources={sources}
          evidenceById={evidenceById}
          sectionNameByEvidenceId={sectionNameByEvidenceId}
        />
        <ReportSectionCard
          title="Fundamental analysis"
          section={report.sections.fundamentalAnalysis}
          sources={sources}
          evidenceById={evidenceById}
          sectionNameByEvidenceId={sectionNameByEvidenceId}
        />
        <ReportSectionCard
          title="Financial health"
          section={report.sections.financialHealth}
          sources={sources}
          evidenceById={evidenceById}
          sectionNameByEvidenceId={sectionNameByEvidenceId}
        />
        <RisksSection
          report={report}
          sources={sources}
          evidenceById={evidenceById}
          sectionNameByEvidenceId={sectionNameByEvidenceId}
        />
        <UnavailableNewsSection section={report.sections.newsAndSentiment} />
        <ConclusionSection
          conclusion={report.overallConclusion}
          sources={sources}
          evidenceById={evidenceById}
          sectionNameByEvidenceId={sectionNameByEvidenceId}
        />
      </div>

      <SourcesCard report={report} />
    </div>
  );
}

function QualitySummary({ stored }: { stored: StoredResearchReportDTO }) {
  const quality = stored.quality;
  const coverage = quality.evidenceCoverage;
  const coverageLabel = coverage.ratio === null ? "Unavailable" : `${Math.round(coverage.ratio * 100)}%`;
  const citationRatio = quality.citationCoverage.ratio;
  const citationLabel = citationRatio === null ? "Unavailable" : `${Math.round(citationRatio * 100)}%`;
  const averageCompleteness = quality.completeness.averageReportedRatio;
  const completenessLabel = averageCompleteness === null ? "Unknown" : `${Math.round(averageCompleteness * 100)}%`;

  return (
    <Card>
      <CardHeader
        title="Report quality and data coverage"
        subtitle="Coverage and traceability describe the supplied data; they do not prove that a factual claim is true."
        right={quality.reportValid
          ? <span className="inline-flex items-center gap-1 text-xs text-up"><CheckCircle2 className="size-3.5" aria-hidden />Schema and quality checks passed</span>
          : <span className="inline-flex items-center gap-1 text-xs text-down"><ShieldAlert className="size-3.5" aria-hidden />Needs review</span>}
      />
      <div className="grid gap-px bg-line sm:grid-cols-2 xl:grid-cols-4">
        <QualityMetric label="Evidence coverage" value={`${coverage.available}/${coverage.expected} · ${coverageLabel}`} />
        <QualityMetric label="Citation coverage" value={`${quality.citationCoverage.verifiedInterpretations}/${quality.citationCoverage.interpretations} · ${citationLabel}`} />
        <QualityMetric
          label="Freshness"
          value={`Current ${quality.dataFreshness.current} · stale ${quality.dataFreshness.stale} · unknown ${quality.dataFreshness.unknown}`}
        />
        <QualityMetric
          label="Completeness"
          value={`${completenessLabel} average · ${quality.completeness.partial} partial · ${quality.completeness.empty} empty`}
        />
      </div>
      <div className="grid gap-4 p-4 sm:p-5 lg:grid-cols-2">
        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-subtle">Evidence by section</h3>
          <ul className="space-y-1.5 text-xs">
            {Object.entries(coverage.sections).map(([name, section]) => (
              <li key={name} className="flex justify-between gap-3">
                <span className="text-muted">{sectionLabel(name)}</span>
                <span className="tabular-nums text-fg">
                  {section.available}/{section.expected}
                  {section.ratio === null ? "" : ` · ${Math.round(section.ratio * 100)}%`}
                </span>
              </li>
            ))}
          </ul>
        </div>
        <div className="space-y-3">
          <div>
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-subtle">Provenance coverage</h3>
            <p className="text-xs leading-relaxed text-muted">
              {quality.simulatedFactEvidenceIds.length} simulated fact items · {quality.unavailableEvidenceIds.length} unavailable items · {quality.unresolvedConflicts.length} unresolved conflicts
            </p>
          </div>
          {quality.unresolvedConflicts.length ? (
            <div>
              <h3 className="mb-1 text-xs font-semibold text-warn">Conflicts retained for review</h3>
              <ul className="space-y-2">
                {quality.unresolvedConflicts.map((conflict) => (
                  <li key={conflict.id} className="rounded-lg border border-warn/30 bg-warn-soft px-3 py-2 text-xs">
                    <p className="font-medium text-warn">{conflict.description}</p>
                    <p className="mt-1 break-words text-muted">Evidence: {conflict.evidenceIds.join(", ")}</p>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </div>
      {quality.qualityWarnings.length ? (
        <div className="border-t border-line p-4 sm:p-5">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-subtle">
            Quality warnings ({quality.qualityWarnings.length})
          </h3>
          <ul className="space-y-2">
            {quality.qualityWarnings.map((warning, index) => (
              <li
                key={`${warning.code}-${warning.path}-${index}`}
                className={`rounded-lg border px-3 py-2 text-xs ${
                  warning.severity === "error"
                    ? "border-down/30 bg-down/10 text-down"
                    : warning.severity === "warning"
                      ? "border-warn/30 bg-warn-soft text-warn"
                      : "border-line bg-surface-2 text-muted"
                }`}
              >
                <span className="font-semibold">{warning.code.replace(/_/g, " ")}</span>
                <span className="ml-2">{warning.message}</span>
                {warning.evidenceIds.length ? (
                  <span className="mt-1 block break-words text-[11px] opacity-80">Evidence: {warning.evidenceIds.join(", ")}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="border-t border-line px-4 py-3 text-xs text-muted sm:px-5">
          No quality warnings were recorded. This does not independently confirm factual accuracy.
        </p>
      )}
      <p className="border-t border-line px-4 py-3 text-xs leading-relaxed text-muted sm:px-5">
        {quality.factualAccuracyNote}
      </p>
    </Card>
  );
}

function ReportSectionCard({
  title,
  section,
  sources,
  evidenceById,
  sectionNameByEvidenceId,
}: {
  title: string;
  section: ResearchSection;
  sources: Map<string, StockResearchReport["sources"][number]>;
  evidenceById: Map<string, ResearchEvidence>;
  sectionNameByEvidenceId: Map<string, string>;
}) {
  return (
    <Card>
      <CardHeader
        title={title}
        subtitle={`${section.facts.length} evidence item${section.facts.length === 1 ? "" : "s"} · ${section.interpretations.length} AI interpretation${section.interpretations.length === 1 ? "" : "s"}`}
        right={<StatusBadge status={section.status} />}
      />
      <div className="space-y-3 p-4 sm:p-5">
        {section.unavailableReason ? <UnavailableReason reason={section.unavailableReason} /> : null}
        {section.interpretations.map((interpretation) => (
          <InterpretationCard
            key={interpretation.id}
            interpretation={interpretation}
            sources={sources}
            evidenceById={evidenceById}
            sectionNameByEvidenceId={sectionNameByEvidenceId}
          />
        ))}
        {section.facts.length ? (
          <details className="rounded-lg border border-line bg-surface-2/50">
            <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-muted hover:text-fg">
              View reported and calculated evidence ({section.facts.length})
            </summary>
            <ul className="max-h-96 space-y-2 overflow-y-auto border-t border-line p-3">
              {section.facts.map((item) => (
                <EvidenceRow key={item.id} evidence={item} sources={sources} />
              ))}
            </ul>
          </details>
        ) : null}
        {!section.facts.length && !section.interpretations.length && !section.unavailableReason ? (
          <EmptyState title="No evidence available for this section" />
        ) : null}
      </div>
    </Card>
  );
}

function RisksSection({
  report,
  sources,
  evidenceById,
  sectionNameByEvidenceId,
}: {
  report: StockResearchReport;
  sources: Map<string, StockResearchReport["sources"][number]>;
  evidenceById: Map<string, ResearchEvidence>;
  sectionNameByEvidenceId: Map<string, string>;
}) {
  const section = report.sections.risksAndOpportunities;
  return (
    <Card>
      <CardHeader title="Risks and opportunities" subtitle="AI interpretations linked to supplied evidence" right={<StatusBadge status={section.status} />} />
      <div className="space-y-3 p-4 sm:p-5">
        {section.unavailableReason ? <UnavailableReason reason={section.unavailableReason} /> : null}
        {section.items.map((item) => (
          <div key={item.id} className="space-y-2 rounded-lg border border-line bg-surface-2/50 p-3">
            <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${
              item.kind === "risk" ? "border-warn/30 bg-warn-soft text-warn" : "border-up/30 bg-up/10 text-up"
            }`}>
              {item.kind}
            </span>
            <InterpretationCard
              interpretation={item.interpretation}
              sources={sources}
              evidenceById={evidenceById}
              sectionNameByEvidenceId={sectionNameByEvidenceId}
              compact
            />
          </div>
        ))}
      </div>
    </Card>
  );
}

function UnavailableNewsSection({ section }: { section: ResearchSection }) {
  return (
    <Card>
      <CardHeader title="News and sentiment" subtitle="Planned for Phase 7" right={<StatusBadge status="unavailable" />} />
      <div className="p-4 sm:p-5">
        <UnavailableReason reason={section.unavailableReason ?? "News integration is unavailable until Phase 7."} />
        <p className="mt-2 text-xs text-muted">No news items or sentiment have been inferred for this report.</p>
      </div>
    </Card>
  );
}

function ConclusionSection({
  conclusion,
  sources,
  evidenceById,
  sectionNameByEvidenceId,
}: {
  conclusion: ResearchEvidence;
  sources: Map<string, StockResearchReport["sources"][number]>;
  evidenceById: Map<string, ResearchEvidence>;
  sectionNameByEvidenceId: Map<string, string>;
}) {
  return (
    <Card className="xl:col-span-2">
      <CardHeader title="AI research conclusion" subtitle="Interpretation of the report's cited evidence" right={<OriginBadge origin={conclusion.provenance.origin} />} />
      <div className="p-4 sm:p-5">
        {conclusion.availability === "available" ? (
          <InterpretationCard
            interpretation={conclusion}
            sources={sources}
            evidenceById={evidenceById}
            sectionNameByEvidenceId={sectionNameByEvidenceId}
            compact
          />
        ) : (
          <UnavailableReason reason={conclusion.unavailableReason ?? "An overall conclusion is unavailable."} />
        )}
      </div>
    </Card>
  );
}

function InterpretationCard({
  interpretation,
  sources,
  evidenceById,
  sectionNameByEvidenceId,
  compact = false,
}: {
  interpretation: ResearchEvidence;
  sources: Map<string, StockResearchReport["sources"][number]>;
  evidenceById: Map<string, ResearchEvidence>;
  sectionNameByEvidenceId: Map<string, string>;
  compact?: boolean;
}) {
  const citedEvidence = interpretation.basedOn.map((id) => evidenceById.get(id) ?? null);
  return (
    <div className={`rounded-lg border border-accent/20 bg-accent-soft/40 ${compact ? "p-3" : "p-4"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-accent-strong">
          <Sparkles className="size-3" aria-hidden /> AI interpretation
        </span>
        <OriginBadge origin={interpretation.provenance.origin} />
        {interpretation.provenance.reportingPeriod ? (
          <span className="text-[11px] text-muted">{formatPeriod(interpretation.provenance.reportingPeriod)}</span>
        ) : null}
        {interpretation.provenance.currency ? (
          <span className="text-[11px] text-muted">{interpretation.provenance.currency}</span>
        ) : null}
      </div>
      <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-fg">
        {typeof interpretation.value === "string" ? interpretation.value : "Unavailable"}
      </p>
      <div className="mt-3 border-t border-line/70 pt-2">
        <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-subtle">
          Cited evidence ({interpretation.basedOn.length})
        </p>
        {citedEvidence.length ? (
          <ul className="space-y-2">
            {citedEvidence.map((item, index) => item ? (
              <li key={interpretation.basedOn[index]}>
                <CitationEvidence
                  evidence={item}
                  source={item.provenance.sourceId ? sources.get(item.provenance.sourceId) : undefined}
                  sectionName={sectionNameByEvidenceId.get(item.id) ?? "Report"}
                />
              </li>
            ) : (
              <li key={interpretation.basedOn[index]} className="text-xs text-down">
                Citation {interpretation.basedOn[index]} could not be resolved.
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-subtle">No evidence citations are available.</p>
        )}
      </div>
    </div>
  );
}

function CitationEvidence({
  evidence,
  source,
  sectionName,
}: {
  evidence: ResearchEvidence;
  source: StockResearchReport["sources"][number] | undefined;
  sectionName: string;
}) {
  return (
    <div className="rounded-md border border-line bg-surface/70 px-2.5 py-2">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="text-xs font-medium text-fg">{evidence.label}</span>
        <OriginBadge origin={evidence.provenance.origin} />
      </div>
      <p className="mt-1 break-words text-xs text-muted">
        {formatEvidenceValue(evidence)}
        {sectionName ? <span className="text-subtle"> · {sectionName}</span> : null}
      </p>
      <SourceLine evidence={evidence} source={source} />
    </div>
  );
}

function EvidenceRow({
  evidence,
  sources,
}: {
  evidence: ResearchEvidence;
  sources: Map<string, StockResearchReport["sources"][number]>;
}) {
  const source = evidence.provenance.sourceId ? sources.get(evidence.provenance.sourceId) : undefined;
  return (
    <li id={`evidence-${evidence.id}`} className="min-w-0 rounded-lg border border-line bg-surface px-3 py-2">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="break-words text-xs font-medium text-fg">{evidence.label}</p>
          <p className={`mt-0.5 break-words text-xs ${evidence.availability === "unavailable" ? "text-subtle" : "text-muted"}`}>
            {formatEvidenceValue(evidence)}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <EvidenceKindBadge classification={evidence.classification} />
          <OriginBadge origin={evidence.provenance.origin} />
        </div>
      </div>
      {evidence.unavailableReason ? <p className="mt-1 text-[11px] text-subtle">{evidence.unavailableReason}</p> : null}
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-subtle">
        {evidence.provenance.reportingPeriod ? <span>{formatPeriod(evidence.provenance.reportingPeriod)}</span> : null}
        {evidence.provenance.currency ? <span>{evidence.provenance.currency}</span> : null}
        <span>Freshness: {evidence.provenance.freshness.status}</span>
        {evidence.provenance.completeness ? <span>Completeness: {evidence.provenance.completeness.status}</span> : null}
      </div>
      <SourceLine evidence={evidence} source={source} />
    </li>
  );
}

function SourceLine({
  evidence,
  source,
}: {
  evidence: ResearchEvidence;
  source: StockResearchReport["sources"][number] | undefined;
}) {
  const secondarySources = (evidence.provenance.relatedSourceIds ?? [])
    .map((id) => id)
    .filter((id) => id !== evidence.provenance.sourceId);
  return (
    <div className="mt-1 break-words text-[10px] text-subtle">
      <span>Source: {source?.name ?? evidence.provenance.sourceId ?? "Unavailable"}</span>
      {source?.reference ? <span> · {source.reference}</span> : null}
      {source?.publishedAt ? <span> · published {formatDate(source.publishedAt)}</span> : null}
      {secondarySources.length ? <span> · Related sources: {secondarySources.join(", ")}</span> : null}
      {source?.url ? (
        <a className="ml-1 text-accent-strong hover:underline" href={source.url} target="_blank" rel="noreferrer">
          Open source
        </a>
      ) : null}
    </div>
  );
}

function SourcesCard({ report }: { report: StockResearchReport }) {
  return (
    <Card>
      <details>
        <summary className="cursor-pointer px-4 py-3 text-sm font-semibold text-fg sm:px-5">
          Declared sources ({report.sources.length})
        </summary>
        <ul className="grid gap-2 border-t border-line p-4 sm:grid-cols-2 sm:p-5 xl:grid-cols-3">
          {report.sources.map((source) => (
            <li key={source.id} className="min-w-0 rounded-lg border border-line bg-surface-2 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="break-words font-medium text-fg">{source.name}</span>
                <OriginBadge origin={source.origin} />
              </div>
              {source.reference ? <p className="mt-1 break-words text-muted">{source.reference}</p> : null}
              {source.publishedAt ? <p className="mt-1 text-subtle">Published {formatDate(source.publishedAt)}</p> : null}
              {source.url ? (
                <a className="mt-1 inline-block break-all text-accent-strong hover:underline" href={source.url} target="_blank" rel="noreferrer">
                  {source.url}
                </a>
              ) : null}
            </li>
          ))}
          {!report.sources.length ? <li className="text-xs text-subtle">No declared sources are available.</li> : null}
        </ul>
      </details>
    </Card>
  );
}

function ContextValue({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-surface-2 px-3 py-2">
      <dt className="text-[11px] text-subtle">{label}</dt>
      <dd className="mt-0.5 break-words text-xs font-medium text-fg">{value}</dd>
    </div>
  );
}

function QualityMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 bg-surface px-4 py-3 sm:px-5">
      <p className="text-[11px] text-subtle">{label}</p>
      <p className="mt-1 break-words text-xs font-medium text-fg">{value}</p>
    </div>
  );
}

function EvidenceKindBadge({ classification }: { classification: ResearchEvidence["classification"] }) {
  const label = classification === "verified_fact" ? "Verified fact" : classification === "calculated_metric" ? "Calculated" : "AI interpretation";
  return <span className="rounded-full border border-line-strong px-2 py-0.5 text-[9px] font-medium uppercase tracking-wide text-muted">{label}</span>;
}

function OriginBadge({ origin }: { origin: ResearchEvidence["provenance"]["origin"] | StockResearchReport["provenance"]["origin"] | "real" | "simulated" }) {
  const style = origin === "real"
    ? "border-up/30 bg-up/10 text-up"
    : origin === "simulated"
      ? "border-warn/30 bg-warn-soft text-warn"
      : "border-line-strong bg-surface-2 text-muted";
  return (
    <span className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${style}`}>
      {origin === "real"
        ? "REAL"
        : origin === "simulated"
          ? "SIMULATED"
          : origin === "mixed"
            ? "Mixed"
            : "Unavailable"}
    </span>
  );
}

function StatusBadge({ status }: { status: "available" | "partial" | "unavailable" }) {
  const style = status === "available"
    ? "border-up/30 bg-up/10 text-up"
    : status === "partial"
      ? "border-warn/30 bg-warn-soft text-warn"
      : "border-line-strong bg-surface-2 text-muted";
  return <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${style}`}>{status}</span>;
}

function UnavailableReason({ reason }: { reason: string }) {
  return (
    <p className="flex items-start gap-2 rounded-lg border border-line bg-surface-2/60 px-3 py-2 text-xs leading-relaxed text-muted">
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warn" aria-hidden />
      {reason}
    </p>
  );
}

function formatEvidenceValue(evidence: ResearchEvidence): string {
  if (evidence.availability === "unavailable" || evidence.value === null) return "Unavailable";
  if (typeof evidence.value !== "number") return String(evidence.value);
  const formatted = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(evidence.value);
  return evidence.unit ? `${formatted} ${evidence.unit}` : formatted;
}

function formatDate(value: string): string {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return "Date unavailable";
  return date.toLocaleDateString("en-IN", { dateStyle: "medium", timeZone: "UTC" });
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Date unavailable";
  return `${date.toLocaleString("en-IN", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  })} UTC`;
}

function formatPeriod(period: NonNullable<ResearchEvidence["provenance"]["reportingPeriod"]>): string {
  return period.type === "annual"
    ? `FY${period.fiscalYear} · Annual`
    : `FY${period.fiscalYear} · Q${period.fiscalQuarter}`;
}

function sectionLabel(key: string): string {
  return key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (value) => value.toUpperCase());
}
