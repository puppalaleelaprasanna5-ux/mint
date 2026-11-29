"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, FileText, Info, RefreshCw } from "lucide-react";
import {
  Card,
  CardHeader,
  EmptyState,
  Explainer,
  Skeleton,
  buttonStyles,
  inputStyles,
} from "@/components/ui";
import { formatPercent, formatTradingDate } from "@/lib/format";
import type { UnifiedFundamentalsResponse } from "@/lib/fundamentals/api";
import type { FiscalPeriod, IncomeStatement, BalanceSheet, CashFlowStatement } from "@/lib/fundamentals/types";
import type { PeriodFinancialRatios } from "@/lib/fundamentals/ratios";
import type { PeriodFinancialGrowth } from "@/lib/fundamentals/growth";
import type { PeriodFinancialHealth } from "@/lib/fundamentals/health-score";

type PeriodType = "annual" | "quarterly";
type SelectedPeriod = { type: PeriodType; periodEnd: string };
type PeriodAIRequestStatus = (SelectedPeriod & { requestKey: string; status: "loading" | "error" }) | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasPeriodRecords(value: unknown, periodType: PeriodType): boolean {
  return Array.isArray(value) && value.every((item) =>
    isRecord(item) && isRecord(item.period) && item.period.type === periodType &&
    typeof item.period.periodEnd === "string" && typeof item.period.periodStart === "string",
  );
}

function isFundamentalsResponse(value: unknown): value is UnifiedFundamentalsResponse {
  if (!isRecord(value) || !["ok", "disabled", "unsupported", "missing", "invalid", "error"].includes(String(value.status))) return false;
  if (!isRecord(value.instrument) ||
    typeof value.instrument.id !== "string" ||
    typeof value.instrument.symbol !== "string" ||
    typeof value.instrument.name !== "string" ||
    typeof value.instrument.currency !== "string" ||
    !isRecord(value.instrument.market) ||
    typeof value.instrument.market.code !== "string") return false;
  if (!isRecord(value.fundamentals) || typeof value.fundamentals.status !== "string") return false;
  if (!isRecord(value.ai) || !isRecord(value.ai.result)) return false;
  const aiResult = value.ai.result;
  if (!["ok", "disabled", "error", "unavailable"].includes(String(aiResult.status))) return false;
  if (aiResult.status === "ok") {
    const explanation = aiResult.explanation;
    if (!isRecord(explanation) ||
      typeof explanation.summary !== "string" ||
      typeof explanation.overallHealth !== "string") return false;
    const categories = explanation.categories;
    if (!isRecord(categories) ||
      !["profitability", "liquidity", "leverage", "efficiency", "growth"].every((key) => typeof categories[key] === "string") ||
      !Array.isArray(explanation.missingMetrics) ||
      !Array.isArray(explanation.scoringLimitations)) return false;
  } else if (typeof aiResult.reason !== "string") {
    return false;
  }
  if (value.status !== value.fundamentals.status) return false;
  if (value.status !== "ok") return value.calculations === null && typeof value.fundamentals.reason === "string";

  const fundamentals = value.fundamentals;
  if (fundamentals.status !== "ok" || !isRecord(fundamentals.data)) return false;
  if (!hasPeriodRecords(fundamentals.data.annual, "annual") || !hasPeriodRecords(fundamentals.data.quarterly, "quarterly")) return false;
  if (!isRecord(fundamentals.data.provenance) ||
    !["real", "mock"].includes(String(fundamentals.data.provenance.origin)) ||
    fundamentals.data.provenance.origin !== fundamentals.origin) return false;
  if (value.calculations === null) return true;
  if (!isRecord(value.calculations) || typeof value.calculations.status !== "string") return false;
  if (value.calculations.status === "error") return typeof value.calculations.reason === "string";
  if (value.calculations.status !== "ok") return false;

  return ["ratios", "growth", "health"].every((key) => {
    const result = value.calculations;
    if (!isRecord(result) || !isRecord(result[key])) return false;
    const group = result[key];
    return hasPeriodRecords(group.annual, "annual") && hasPeriodRecords(group.quarterly, "quarterly");
  });
}

async function fetchFundamentalsResponse(
  instrumentId: string,
  signal: AbortSignal,
  period?: SelectedPeriod,
): Promise<UnifiedFundamentalsResponse> {
  const query = period
    ? `?periodType=${encodeURIComponent(period.type)}&periodEnd=${encodeURIComponent(period.periodEnd)}`
    : "";
  const response = await fetch(`/api/instruments/${encodeURIComponent(instrumentId)}/fundamentals${query}`, { signal });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error("Fundamentals response was not valid JSON.");
  }
  if (!response.ok) {
    throw new Error(response.status === 404
      ? "This instrument could not be found. Refresh the page and try again."
      : "Fundamentals could not be loaded. Please try again.");
  }
  if (!isRecord(body) || !isFundamentalsResponse(body.data)) {
    throw new Error("Fundamentals response did not match the expected format.");
  }
  return body.data;
}

export function FundamentalsDashboard({ instrumentId }: { instrumentId: string }) {
  const [retryCount, setRetryCount] = useState(0);
  const requestKey = `${instrumentId}:${retryCount}`;
  const periodRequestController = useRef<AbortController | null>(null);
  const periodRequestSequence = useRef(0);
  const [periodRequestStatus, setPeriodRequestStatus] = useState<PeriodAIRequestStatus>(null);
  const [state, setState] = useState<
    | { key: string; status: "loading" }
    | { key: string; status: "error"; message: string }
    | { key: string; status: "loaded"; data: UnifiedFundamentalsResponse }
  >(() => ({ key: requestKey, status: "loading" }));

  useEffect(() => {
    const controller = new AbortController();

    void fetchFundamentalsResponse(instrumentId, controller.signal)
      .then((data) => setState({ key: requestKey, status: "loaded", data }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          key: requestKey,
          status: "error",
          message: error instanceof Error ? error.message : "Fundamentals could not be loaded. Please try again.",
        });
      });

    return () => {
      controller.abort();
      periodRequestController.current?.abort();
      periodRequestController.current = null;
    };
  }, [instrumentId, requestKey]);

  async function requestExplanationForPeriod(period: SelectedPeriod): Promise<void> {
    periodRequestController.current?.abort();
    const controller = new AbortController();
    periodRequestController.current = controller;
    const sequence = ++periodRequestSequence.current;
    setPeriodRequestStatus({ ...period, requestKey, status: "loading" });

    try {
      const data = await fetchFundamentalsResponse(instrumentId, controller.signal, period);
      if (sequence !== periodRequestSequence.current || controller.signal.aborted) return;
      setState((current) => current.key === requestKey && current.status === "loaded"
        ? { ...current, data: { ...current.data, ai: data.ai } }
        : current);
      setPeriodRequestStatus(null);
    } catch {
      if (sequence !== periodRequestSequence.current || controller.signal.aborted) return;
      setPeriodRequestStatus({ ...period, requestKey, status: "error" });
    }
  }

  if (state.key !== requestKey || state.status === "loading") {
    return (
      <section aria-labelledby="fundamentals-heading" aria-busy="true" className="space-y-4">
        <h2 id="fundamentals-heading" className="text-lg font-semibold">Fundamentals</h2>
        <Card>
          <div className="space-y-4 p-4 sm:p-5">
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-10 w-full max-w-md" />
            <div className="grid gap-3 sm:grid-cols-3">
              <Skeleton className="h-36" />
              <Skeleton className="h-36" />
              <Skeleton className="h-36" />
            </div>
          </div>
        </Card>
      </section>
    );
  }

  if (state.status === "error") {
    return (
      <Card>
        <CardHeader title="Fundamentals" subtitle="Financial statements and calculated metrics" />
        <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
          <p role="alert" className="flex items-start gap-2 text-sm text-down">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            {state.message}
          </p>
          <button type="button" className={buttonStyles.secondary} onClick={() => setRetryCount((count) => count + 1)}>
            <RefreshCw className="size-4" aria-hidden /> Try again
          </button>
        </div>
      </Card>
    );
  }

  return (
    <FundamentalsLoaded
      key={instrumentId}
      response={state.data}
      onSelectedPeriodChange={requestExplanationForPeriod}
      periodRequestStatus={periodRequestStatus?.requestKey === requestKey ? periodRequestStatus : null}
    />
  );
}

function FundamentalsLoaded({
  response,
  onSelectedPeriodChange,
  periodRequestStatus,
}: {
  response: UnifiedFundamentalsResponse;
  onSelectedPeriodChange: (period: SelectedPeriod) => void;
  periodRequestStatus: PeriodAIRequestStatus;
}) {
  const annualPeriods = response.fundamentals.status === "ok" ? response.fundamentals.data.annual : [];
  const quarterlyPeriods = response.fundamentals.status === "ok" ? response.fundamentals.data.quarterly : [];
  const initialType: PeriodType = annualPeriods.length ? "annual" : "quarterly";
  const [periodType, setPeriodType] = useState<PeriodType>(initialType);
  const [periodEnd, setPeriodEnd] = useState(
    (initialType === "annual" ? annualPeriods : quarterlyPeriods)[0]?.period.periodEnd ?? "",
  );
  const requestedPeriod = useRef<string | null>(null);
  const periods = periodType === "annual" ? annualPeriods : quarterlyPeriods;
  const selected = periods.find((item) => item.period.periodEnd === periodEnd) ?? periods[0] ?? null;

  useEffect(() => {
    if (!selected) return;
    const key = `${selected.period.type}:${selected.period.periodEnd}`;
    if (response.ai.period?.type === selected.period.type && response.ai.period.periodEnd === selected.period.periodEnd) {
      requestedPeriod.current = key;
      return;
    }
    if (requestedPeriod.current === key) return;
    requestedPeriod.current = key;
    onSelectedPeriodChange({ type: selected.period.type, periodEnd: selected.period.periodEnd });
  }, [onSelectedPeriodChange, response.ai.period, selected]);

  function changePeriodType(next: PeriodType) {
    const nextPeriods = next === "annual" ? annualPeriods : quarterlyPeriods;
    setPeriodType(next);
    const nextPeriod = nextPeriods[0];
    setPeriodEnd(nextPeriod?.period.periodEnd ?? "");
    if (nextPeriod) {
      requestedPeriod.current = `${next}:${nextPeriod.period.periodEnd}`;
      onSelectedPeriodChange({ type: next, periodEnd: nextPeriod.period.periodEnd });
    }
  }

  return (
    <FundamentalsDashboardView
      response={response}
      periodType={periodType}
      periodEnd={selected?.period.periodEnd ?? ""}
      onPeriodTypeChange={changePeriodType}
      onPeriodEndChange={(nextPeriodEnd) => {
        setPeriodEnd(nextPeriodEnd);
        const nextPeriod = periods.find((item) => item.period.periodEnd === nextPeriodEnd);
        if (nextPeriod) {
          requestedPeriod.current = `${periodType}:${nextPeriod.period.periodEnd}`;
          onSelectedPeriodChange({ type: periodType, periodEnd: nextPeriod.period.periodEnd });
        }
      }}
      periodRequestStatus={periodRequestStatus}
    />
  );
}

export function FundamentalsDashboardView({
  response,
  periodType,
  periodEnd,
  onPeriodTypeChange,
  onPeriodEndChange,
  periodRequestStatus,
}: {
  response: UnifiedFundamentalsResponse;
  periodType: PeriodType;
  periodEnd: string;
  onPeriodTypeChange: (type: PeriodType) => void;
  onPeriodEndChange: (periodEnd: string) => void;
  periodRequestStatus?: PeriodAIRequestStatus;
}) {
  if (response.fundamentals.status !== "ok") {
    const messages: Record<Exclude<UnifiedFundamentalsResponse["status"], "ok">, { title: string; detail: string }> = {
      disabled: { title: "Fundamentals are turned off", detail: response.fundamentals.reason },
      unsupported: { title: "Financial statements are not supported", detail: response.fundamentals.reason },
      missing: { title: "No financial statements available", detail: response.fundamentals.reason },
      invalid: { title: "Provider data could not be used", detail: response.fundamentals.reason },
      error: { title: "Fundamentals provider unavailable", detail: response.fundamentals.reason },
    };
    const message = messages[response.fundamentals.status];
    return (
      <Card>
        <CardHeader title="Fundamentals" subtitle={`${response.instrument.symbol} · company financial statements`} />
        <EmptyState icon={<FileText className="size-5" />} title={message.title}>
          <p>{message.detail}</p>
        </EmptyState>
      </Card>
    );
  }

  const data = response.fundamentals.data;
  const periods = periodType === "annual" ? data.annual : data.quarterly;
  const selected = periods.find((item) => item.period.periodEnd === periodEnd) ?? periods[0] ?? null;
  const calculations = response.calculations?.status === "ok" ? response.calculations : null;
  const ratioPeriod = selected && calculations
    ? findSamePeriod(calculations.ratios[periodType], selected.period)
    : null;
  const growthPeriod = selected && calculations
    ? findSamePeriod(calculations.growth[periodType], selected.period)
    : null;
  const healthPeriod = selected && calculations
    ? findSamePeriod(calculations.health[periodType], selected.period)
    : null;
  const hasAnnual = data.annual.length > 0;
  const hasQuarterly = data.quarterly.length > 0;

  return (
    <section aria-labelledby="fundamentals-heading" className="space-y-4">
      <Card>
        <CardHeader
          title={<span id="fundamentals-heading">Fundamentals</span>}
          subtitle="Reported company results and deterministic financial metrics"
          right={<OriginBadge origin={response.fundamentals.origin} />}
        />
        <div className="space-y-4 p-4 sm:p-5">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <ContextItem label="Source" value={data.provenance.source} />
            <ContextItem label="Data freshness" value={response.fundamentals.freshness.freshness} />
            <ContextItem
              label="Completeness"
              value={`${response.fundamentals.completeness.completeness} · ${Math.round(response.fundamentals.completeness.ratio * 100)}% of expected figures`}
            />
            <ContextItem label="Fetched" value={formatTradingDate(data.provenance.fetchedAt.slice(0, 10))} />
          </div>
          <p className="text-xs leading-relaxed text-muted">{response.fundamentals.explanation}</p>
          {data.notes?.length ? (
            <div className="rounded-lg border border-line bg-surface-2/60 px-3 py-2 text-xs text-muted">
              <p className="mb-1 font-medium text-fg">Provider notes</p>
              <ul className="list-inside list-disc space-y-1">
                {data.notes.map((note) => <li key={note}>{note}</li>)}
              </ul>
            </div>
          ) : null}
          {response.fundamentals.warnings.length ? (
            <div className="rounded-lg border border-warn/30 bg-warn-soft px-3 py-2 text-xs text-warn">
              Some reported figures do not fully reconcile. The source values are shown without adjustment.
            </div>
          ) : null}
          <div className="flex flex-col gap-3 border-t border-line pt-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="space-y-2">
              <span className="block text-xs font-medium text-muted">Reporting frequency</span>
              <div className="flex flex-wrap gap-2" role="group" aria-label="Reporting frequency">
                <button
                  type="button"
                  aria-pressed={periodType === "annual"}
                  disabled={!hasAnnual}
                  className={`${buttonStyles.secondary} ${periodType === "annual" ? "border-accent text-accent-strong" : ""}`}
                  onClick={() => onPeriodTypeChange("annual")}
                >
                  Annual
                </button>
                <button
                  type="button"
                  aria-pressed={periodType === "quarterly"}
                  disabled={!hasQuarterly}
                  className={`${buttonStyles.secondary} ${periodType === "quarterly" ? "border-accent text-accent-strong" : ""}`}
                  onClick={() => onPeriodTypeChange("quarterly")}
                >
                  Quarterly
                </button>
              </div>
            </div>
            <label className="w-full text-xs text-muted sm:max-w-sm">
              Reporting period
              <select
                className={`${inputStyles} mt-1`}
                aria-label="Reporting period"
                value={selected?.period.periodEnd ?? ""}
                onChange={(event) => onPeriodEndChange(event.target.value)}
                disabled={!periods.length}
              >
                {periods.map((item) => (
                  <option key={`${item.period.fiscalYear}-${item.period.fiscalQuarter ?? "annual"}-${item.period.periodEnd}`} value={item.period.periodEnd}>
                    {periodLabel(item.period)} · {formatTradingDate(item.period.periodEnd)}
                  </option>
                ))}
                {!periods.length ? <option value="">No periods available</option> : null}
              </select>
            </label>
          </div>
          {selected ? (
            <div className="flex flex-col gap-1 rounded-lg border border-line bg-surface-2/50 px-3 py-2 text-xs sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4">
              <span className="font-medium text-fg">{periodLabel(selected.period)}</span>
              <span className="text-muted">
                {formatTradingDate(selected.period.periodStart)} – {formatTradingDate(selected.period.periodEnd)}
              </span>
              <span className="text-subtle">
                {selected.period.filedAt ? `Filed ${formatTradingDate(selected.period.filedAt)}` : "Filing date unavailable"}
              </span>
              {selected.sources?.length ? (
                <details className="basis-full text-subtle">
                  <summary className="cursor-pointer">Source filings ({selected.sources.length})</summary>
                  <ul className="mt-1 list-inside list-disc space-y-1 break-words">
                    {selected.sources.map((source) => (
                      <li key={source.accessionNumber}>
                        {source.form} · {source.accessionNumber} · filed {formatTradingDate(source.filedAt)}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : (
                <span className="basis-full text-subtle">Source filing references unavailable from this provider</span>
              )}
            </div>
          ) : (
            <p className="text-sm text-subtle">No annual or quarterly reporting periods are available.</p>
          )}
        </div>
      </Card>

      {selected ? (
        <>
          <div className="grid min-w-0 gap-4 lg:grid-cols-3">
            <StatementCard title="Income statement" statement={selected.income} currency={data.currency} rows={INCOME_ROWS} />
            <StatementCard title="Balance sheet" statement={selected.balance} currency={data.currency} rows={BALANCE_ROWS} />
            <StatementCard title="Cash flow" statement={selected.cashFlow} currency={data.currency} rows={CASH_FLOW_ROWS} />
          </div>

          {calculations ? (
            <>
              {ratioPeriod ? <RatioCards ratios={ratioPeriod} /> : <UnavailableCard title="Financial ratios" detail="Metrics are unavailable for this reporting period." />}
              {growthPeriod ? <GrowthCard growth={growthPeriod} /> : <UnavailableCard title="Year-over-year growth" detail="Growth metrics are unavailable for this reporting period." />}
              {healthPeriod ? <HealthCard health={healthPeriod} /> : <UnavailableCard title="Financial health" detail="Health scoring is unavailable for this reporting period." />}
            </>
          ) : (
            <UnavailableCard
              title="Calculated metrics unavailable"
              detail={response.calculations?.status === "error" ? response.calculations.reason : "Mint could not calculate metrics for these statements."}
            />
          )}
          <AIExplanationCard ai={response.ai} selectedPeriod={selected.period} requestStatus={periodRequestStatus ?? null} />
        </>
      ) : (
        <Card>
          <EmptyState title="No statements for this frequency">
            <p>Choose the other reporting frequency if it has available periods.</p>
          </EmptyState>
        </Card>
      )}
    </section>
  );
}

function OriginBadge({ origin }: { origin: "real" | "mock" }) {
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
      origin === "mock"
        ? "border-warn/30 bg-warn-soft text-warn"
        : "border-up/30 bg-up/10 text-up"
    }`}>
      {origin === "mock" ? "SIMULATED · MOCK" : "REAL"}
    </span>
  );
}

function ContextItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-surface-2 px-3 py-2">
      <dt className="text-[11px] text-subtle">{label}</dt>
      <dd className="mt-0.5 break-words text-xs font-medium capitalize text-fg">{value}</dd>
    </div>
  );
}

function periodLabel(period: FiscalPeriod): string {
  return period.type === "annual"
    ? `FY${period.fiscalYear} · Annual`
    : `FY${period.fiscalYear} · Q${period.fiscalQuarter}`;
}

function samePeriod(a: FiscalPeriod, b: FiscalPeriod): boolean {
  return a.type === b.type &&
    a.fiscalYear === b.fiscalYear &&
    a.fiscalQuarter === b.fiscalQuarter &&
    a.periodStart === b.periodStart &&
    a.periodEnd === b.periodEnd;
}

function findSamePeriod<T extends { period: FiscalPeriod }>(items: T[], period: FiscalPeriod): T | null {
  return items.find((item) => samePeriod(item.period, period)) ?? null;
}

const INCOME_ROWS: { label: string; field: keyof IncomeStatement; unit?: "shares" | "perShare" }[] = [
  { label: "Revenue", field: "revenue" },
  { label: "Cost of revenue", field: "costOfRevenue" },
  { label: "Gross profit", field: "grossProfit" },
  { label: "Operating expenses", field: "operatingExpenses" },
  { label: "Operating profit", field: "operatingIncome" },
  { label: "Interest expense", field: "interestExpense" },
  { label: "Pre-tax income", field: "pretaxIncome" },
  { label: "Income tax", field: "incomeTax" },
  { label: "Net income", field: "netIncome" },
  { label: "Basic EPS", field: "epsBasic", unit: "perShare" },
  { label: "Diluted EPS", field: "epsDiluted", unit: "perShare" },
  { label: "Basic shares", field: "sharesBasic", unit: "shares" },
  { label: "Diluted shares", field: "sharesDiluted", unit: "shares" },
];

const BALANCE_ROWS: { label: string; field: keyof BalanceSheet; unit?: "shares" }[] = [
  { label: "Cash and equivalents", field: "cashAndEquivalents" },
  { label: "Short-term investments", field: "shortTermInvestments" },
  { label: "Current assets", field: "totalCurrentAssets" },
  { label: "Total assets", field: "totalAssets" },
  { label: "Current liabilities", field: "totalCurrentLiabilities" },
  { label: "Total debt", field: "totalDebt" },
  { label: "Total liabilities", field: "totalLiabilities" },
  { label: "Shareholders’ equity", field: "totalEquity" },
  { label: "Shares outstanding", field: "sharesOutstanding", unit: "shares" },
];

const CASH_FLOW_ROWS: { label: string; field: keyof CashFlowStatement }[] = [
  { label: "Cash from operations", field: "operatingCashFlow" },
  { label: "Capital expenditure", field: "capitalExpenditure" },
  { label: "Cash from investing", field: "investingCashFlow" },
  { label: "Cash from financing", field: "financingCashFlow" },
  { label: "Dividends paid", field: "dividendsPaid" },
  { label: "Share repurchases", field: "shareRepurchases" },
];

function StatementCard<T extends object>({
  title,
  statement,
  currency,
  rows,
}: {
  title: string;
  statement: T | null;
  currency: string;
  rows: { label: string; field: keyof T; unit?: "shares" | "perShare" }[];
}) {
  return (
    <Card>
      <CardHeader title={title} subtitle={statement ? `Amounts in ${currency}, except per-share values` : "Not provided for this period"} />
      {statement ? (
        <dl className="divide-y divide-line px-4 sm:px-5">
          {rows.map((row) => {
            const value = statement[row.field];
            return (
              <div key={String(row.field)} className="flex items-start justify-between gap-3 py-2 text-xs">
                <dt className="text-muted">{row.label}</dt>
                <dd className="text-right font-medium tabular-nums">
                  {typeof value === "number"
                    ? row.unit === "shares"
                      ? formatShares(value)
                      : row.unit === "perShare"
                        ? formatPerShare(value, currency)
                      : formatStatementMoney(value, currency)
                    : <span className="text-subtle">Unavailable</span>}
                </dd>
              </div>
            );
          })}
        </dl>
      ) : (
        <EmptyState title="Statement not provided">
          <p>This reporting period does not include this statement. Missing figures are not estimated.</p>
        </EmptyState>
      )}
    </Card>
  );
}

function formatStatementMoney(value: number, currency: string): string {
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  }).format(value);
}

function formatPerShare(value: number, currency: string): string {
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatShares(value: number): string {
  return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(value);
}

function UnavailableCard({ title, detail }: { title: string; detail: string }) {
  return (
    <Card>
      <CardHeader title={title} />
      <p className="px-4 py-4 text-sm text-subtle sm:px-5">{detail}</p>
    </Card>
  );
}

interface RatioMetric {
  label: string;
  help: string;
  value: { value: number | null; reason: string | null };
  format: "percent" | "multiple";
}

function RatioCards({ ratios }: { ratios: PeriodFinancialRatios }) {
  const groups: { title: string; metrics: RatioMetric[] }[] = [
    {
      title: "Profitability",
      metrics: [
        { label: "Gross profit margin", help: "How much of each sale remains after direct costs.", value: ratios.profitability.grossProfitMargin, format: "percent" },
        { label: "Operating profit margin", help: "How much of sales remains after operating costs.", value: ratios.profitability.operatingProfitMargin, format: "percent" },
        { label: "Net profit margin", help: "How much of sales remains as profit after expenses and tax.", value: ratios.profitability.netProfitMargin, format: "percent" },
        { label: "Return on assets", help: "Profit compared with the company’s assets.", value: ratios.profitability.returnOnAssets, format: "percent" },
        { label: "Return on equity", help: "Profit compared with shareholders’ equity.", value: ratios.profitability.returnOnEquity, format: "percent" },
      ],
    },
    {
      title: "Liquidity",
      metrics: [
        { label: "Current ratio", help: "Current assets compared with near-term bills.", value: ratios.liquidity.currentRatio, format: "multiple" },
        { label: "Quick ratio", help: "A stricter short-term payment measure.", value: ratios.liquidity.quickRatio, format: "multiple" },
        { label: "Cash ratio", help: "Cash and short-term investments compared with current bills.", value: ratios.liquidity.cashRatio, format: "multiple" },
      ],
    },
    {
      title: "Efficiency",
      metrics: [
        { label: "Asset turnover", help: "Revenue generated relative to assets.", value: ratios.efficiency.assetTurnover, format: "multiple" },
      ],
    },
    {
      title: "Leverage",
      metrics: [
        { label: "Liabilities-to-equity", help: "Reported liabilities compared with shareholders’ equity.", value: ratios.leverage.liabilitiesToEquity, format: "multiple" },
      ],
    },
  ];

  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2 2xl:grid-cols-4">
      {groups.map((group) => (
        <Card key={group.title}>
          <CardHeader title={group.title} subtitle="Calculated from this reporting period only" />
          <div className="divide-y divide-line px-4 sm:px-5">
            {group.metrics.map((metric) => (
              <div key={metric.label} className="py-2.5">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-xs text-muted">{metric.label}</span>
                  <span className={`text-sm font-semibold tabular-nums ${metric.value.value === null ? "text-subtle" : "text-fg"}`}>
                    {metric.value.value === null
                      ? "Unavailable"
                      : metric.format === "percent"
                        ? formatPercent(metric.value.value * 100, { signed: false })
                        : `${metric.value.value.toFixed(2)}×`}
                  </span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-subtle">
                  {metric.value.value === null ? metric.value.reason ?? "Mint could not calculate this metric." : metric.help}
                </p>
              </div>
            ))}
          </div>
          <div className="px-4 pb-4 sm:px-5">
            <Explainer title="How to read these ratios">
              <p>Ratios compare reported figures within the selected period. They are not forecasts and may vary by industry.</p>
            </Explainer>
          </div>
        </Card>
      ))}
    </div>
  );
}

function GrowthCard({ growth }: { growth: PeriodFinancialGrowth }) {
  const metrics = [
    { label: "Revenue", item: growth.revenueGrowth, detail: "Compared with the prior fiscal year or equivalent quarter." },
    { label: "Operating profit", item: growth.operatingProfitGrowth, detail: "Compared with the prior fiscal year or equivalent quarter." },
    { label: "Net income", item: growth.netIncomeGrowth, detail: "Compared with the prior fiscal year or equivalent quarter." },
    {
      label: growth.epsGrowth.basis ? `${growth.epsGrowth.basis === "basic" ? "Basic" : "Diluted"} EPS` : "EPS",
      item: growth.epsGrowth,
      detail: "Per-share earnings growth uses the same reported EPS basis in both periods.",
    },
  ];
  return (
    <Card>
      <CardHeader title="Year-over-year growth" subtitle="Annual periods compare with the prior year; quarters compare with the same quarter a year earlier" />
      <div className="grid gap-px overflow-hidden rounded-b-xl bg-line sm:grid-cols-2 lg:grid-cols-4">
        {metrics.map(({ label, item, detail }) => (
          <div key={label} className="bg-surface px-4 py-3">
            <p className="text-xs text-subtle">{label}</p>
            <p className={`mt-1 text-lg font-semibold tabular-nums ${item.value === null ? "text-subtle" : item.value < 0 ? "text-down" : "text-fg"}`}>
              {item.value === null ? "Unavailable" : formatPercent(item.value * 100)}
            </p>
            <p className="mt-1 text-[11px] leading-relaxed text-subtle">{item.value === null ? item.reason ?? "Not enough comparable data." : detail}</p>
          </div>
        ))}
      </div>
    </Card>
  );
}

function HealthCard({ health }: { health: PeriodFinancialHealth }) {
  const categories = [
    ["Profitability", health.categories.profitability],
    ["Liquidity", health.categories.liquidity],
    ["Leverage", health.categories.leverage],
    ["Efficiency", health.categories.efficiency],
    ["Growth", health.categories.growth],
  ] as const;
  return (
    <Card>
      <CardHeader
        title="Financial health"
        subtitle="A deterministic summary of selected financial signals, not an investment recommendation"
        right={
          health.overallScore === null
            ? <span className="text-sm font-semibold text-subtle">Not scored</span>
            : <span className="text-lg font-semibold tabular-nums">{health.overallScore.toFixed(1)}<span className="text-xs text-subtle"> / 100</span></span>
        }
      />
      <div className="space-y-4 p-4 sm:p-5">
        <p className="text-sm text-muted">{health.overallExplanation}</p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {categories.map(([label, category]) => (
            <div key={label} className="min-w-0 rounded-lg border border-line bg-surface-2 px-3 py-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium">{label}</h3>
                <span className={`text-sm font-semibold tabular-nums ${category.score === null ? "text-subtle" : "text-fg"}`}>
                  {category.score === null ? "Unavailable" : `${category.score}/100`}
                </span>
              </div>
              {category.score !== null ? (
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-3" role="meter" aria-label={`${label} score`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={category.score}>
                  <div className="h-full rounded-full bg-accent" style={{ width: `${category.score}%` }} />
                </div>
              ) : null}
              <p className="mt-2 text-[11px] leading-relaxed text-muted">{category.explanation}</p>
            </div>
          ))}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="rounded-lg border border-line bg-surface-2/60 p-3">
            <p className="text-xs font-medium">Coverage and confidence</p>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              {health.coverage.scoredCategories} of {health.coverage.totalCategories} categories scored ({Math.round(health.coverage.ratio * 100)}% coverage).
              {" "}{health.confidence.explanation}
            </p>
          </div>
          <div className="rounded-lg border border-line bg-surface-2/60 p-3">
            <p className="text-xs font-medium">Scoring limitations</p>
            <ul className="mt-1 list-inside list-disc space-y-1 text-xs leading-relaxed text-muted">
              {health.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
            </ul>
          </div>
        </div>
        <Explainer title="What does this score mean?">
          <p>Mint applies transparent thresholds to one representative metric in each category. Missing categories are not counted as zero.</p>
          <p>The thresholds are broad guideposts, not industry-adjusted benchmarks. Use the score as a summary, not a prediction or a company-to-company ranking.</p>
        </Explainer>
      </div>
    </Card>
  );
}

function AIExplanationCard({
  ai,
  selectedPeriod,
  requestStatus,
}: {
  ai: UnifiedFundamentalsResponse["ai"];
  selectedPeriod: FiscalPeriod;
  requestStatus: PeriodAIRequestStatus;
}) {
  const result = ai.result;
  const matchesSelectedPeriod = ai.period?.type === selectedPeriod.type && ai.period.periodEnd === selectedPeriod.periodEnd;
  const requestMatchesSelectedPeriod = requestStatus?.type === selectedPeriod.type && requestStatus.periodEnd === selectedPeriod.periodEnd;
  return (
    <Card>
      <CardHeader
        title="AI explanation"
        subtitle={ai.period
          ? `Explains ${ai.period.type} period · ${formatTradingDate(ai.period.periodEnd)}${matchesSelectedPeriod ? "" : " · not the selected period"}`
          : "Optional plain-language interpretation"}
        right={result.status === "ok" && result.isMock ? <OriginBadge origin="mock" /> : null}
      />
      {requestMatchesSelectedPeriod && requestStatus.status === "loading" ? (
        <p role="status" className="px-4 pt-4 text-xs text-muted sm:px-5">Updating the explanation for the selected reporting period…</p>
      ) : null}
      {requestMatchesSelectedPeriod && requestStatus.status === "error" ? (
        <p role="alert" className="px-4 pt-4 text-xs text-down sm:px-5">The explanation could not be updated for this period. Any existing explanation remains labeled with its own period.</p>
      ) : null}
      {result.status === "ok" ? (
        <div className="space-y-4 p-4 sm:p-5">
          <div className="flex items-start gap-2 rounded-lg border border-line bg-surface-2/60 px-3 py-2 text-xs text-muted">
            <Info className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
            AI text is interpretation only. Verified metrics, scores, sources, and the reporting period are shown separately.
          </div>
          <p className="text-sm leading-relaxed">{result.explanation.summary}</p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {([
              ["Profitability", result.explanation.categories.profitability],
              ["Liquidity", result.explanation.categories.liquidity],
              ["Leverage", result.explanation.categories.leverage],
              ["Efficiency", result.explanation.categories.efficiency],
              ["Growth", result.explanation.categories.growth],
              ["Overall", result.explanation.overallHealth],
            ] as const).map(([label, explanation]) => (
              <div key={label} className="rounded-lg border border-line bg-surface-2 px-3 py-3">
                <h3 className="text-xs font-semibold">{label}</h3>
                <p className="mt-1 text-xs leading-relaxed text-muted">{explanation}</p>
              </div>
            ))}
          </div>
          {result.explanation.missingMetrics.length || result.explanation.scoringLimitations.length ? (
            <div className="space-y-2 text-xs text-subtle">
              {result.explanation.missingMetrics.length ? (
                <p><span className="font-medium text-muted">Unavailable metrics:</span> {result.explanation.missingMetrics.join(" ")}</p>
              ) : null}
              {result.explanation.scoringLimitations.length ? (
                <p><span className="font-medium text-muted">Limitations:</span> {result.explanation.scoringLimitations.join(" ")}</p>
              ) : null}
            </div>
          ) : null}
          <p className="border-t border-line pt-3 text-[11px] leading-relaxed text-subtle">{result.disclaimer}</p>
        </div>
      ) : (
        <div className="flex items-start gap-2 p-4 text-sm text-muted sm:p-5">
          <Info className="mt-0.5 size-4 shrink-0 text-subtle" aria-hidden />
          {result.status === "disabled"
            ? "AI explanations are turned off. Statements, metrics, and scores are still available."
            : result.status === "error"
              ? "The AI explanation could not be generated. Deterministic statements, metrics, and scores remain available."
              : result.reason}
        </div>
      )}
    </Card>
  );
}
