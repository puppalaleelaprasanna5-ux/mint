/**
 * Upstox India fundamentals API → Mint financial statement structures.
 *
 * Upstox documents annual income, balance-sheet and cash-flow statements, plus quarterly
 * income summaries. Its balance-sheet and cash-flow endpoint docs do not document quarterly
 * retrieval, so this adapter never requests or labels those as quarterly.
 */
import { z } from "zod";
import type {
  BalanceSheet,
  CashFlowStatement,
  CompanyFundamentals,
  FinancialStatementSet,
  FundamentalsInstrumentRef,
  IncomeStatement,
} from "@/lib/fundamentals/types";
import type { FetchLike } from "@/server/market-data/http";
import { FundamentalsError, type FundamentalsMissing, type FundamentalsProvider, type FundamentalsProviderStatus } from "../provider";

export const UPSTOX_FUNDAMENTALS_SOURCE = "upstox-fundamentals";
const CRORE_IN_RUPEES = 10_000_000;

export type UpstoxStatementType = "consolidated" | "standalone";

export interface ResolvedCompanyIsin {
  isin: string;
  source: string;
}

export type ResolveCompanyIsin = (ref: FundamentalsInstrumentRef) => Promise<ResolvedCompanyIsin | null>;

export interface UpstoxFundamentalsConfig {
  accessToken?: string;
  statementType?: UpstoxStatementType;
  resolveIsin: ResolveCompanyIsin;
  baseUrl?: string;
  fetch?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  maxCached?: number;
}

const historySchema = z.object({
  period: z.string(),
  value: z.number().finite().nullable().optional(),
});
const lineHistorySchema = z.object({
  particular: z.string(),
  history: z.array(historySchema).default([]),
});
const categoryHistorySchema = z.object({
  category: z.string(),
  history: z.array(historySchema).default([]),
});
const balanceHistorySchema = z.object({
  period: z.string(),
  total_asset: z.number().finite().nullable().optional(),
  total_liability: z.number().finite().nullable().optional(),
});
const statementDataSchema = z.object({
  type: z.string().optional(),
  time_period: z.string().optional(),
  units_in: z.string().optional(),
  income_statement: z.array(categoryHistorySchema).default([]),
  cash_flow: z.array(categoryHistorySchema).default([]),
  history: z.array(balanceHistorySchema).default([]),
  full_statement: z.array(lineHistorySchema).default([]),
});
const responseSchema = z.object({
  status: z.literal("success"),
  data: statementDataSchema,
});
type StatementData = z.infer<typeof statementDataSchema>;
type PeriodValues = Map<string, Map<string, number | null>>;

interface CachedResult {
  expiresAt: number;
  value: CompanyFundamentals | FundamentalsMissing;
}

const cache = new Map<string, CachedResult>();
const inflight = new Map<string, Promise<CompanyFundamentals | FundamentalsMissing>>();

export function resetUpstoxFundamentalsCache(): void {
  cache.clear();
  inflight.clear();
}

function isIndianIsin(value: string): boolean {
  return /^IN[A-Z0-9]{9}\d$/.test(value);
}

function dateIso(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parsePeriod(label: string): { year: number; month: number; periodEnd: string } {
  const match = /^([A-Za-z]{3}) (\d{4})$/.exec(label.trim());
  if (!match) throw new FundamentalsError("INVALID_RESPONSE", "Upstox returned an unsupported reporting-period label.");
  const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(match[1].toLowerCase()) + 1;
  const year = Number(match[2]);
  if (month < 1 || year < 1990 || year > 2100) {
    throw new FundamentalsError("INVALID_RESPONSE", "Upstox returned an invalid reporting period.");
  }
  return { year, month, periodEnd: dateIso(new Date(Date.UTC(year, month, 0))) };
}

function periodParts(periodEnd: string): { year: number; month: number } {
  return { year: Number(periodEnd.slice(0, 4)), month: Number(periodEnd.slice(5, 7)) };
}

function emptyIncome(): IncomeStatement {
  return {
    revenue: null, costOfRevenue: null, grossProfit: null, operatingExpenses: null, operatingIncome: null,
    interestExpense: null, pretaxIncome: null, incomeTax: null, netIncome: null, epsBasic: null,
    epsDiluted: null, sharesBasic: null, sharesDiluted: null,
  };
}

function emptyBalance(): BalanceSheet {
  return {
    cashAndEquivalents: null, shortTermInvestments: null, totalCurrentAssets: null, totalAssets: null,
    totalCurrentLiabilities: null, totalDebt: null, totalLiabilities: null, totalEquity: null, sharesOutstanding: null,
  };
}

function emptyCashFlow(): CashFlowStatement {
  return {
    operatingCashFlow: null, capitalExpenditure: null, investingCashFlow: null, financingCashFlow: null,
    dividendsPaid: null, shareRepurchases: null,
  };
}

function put(values: PeriodValues, period: string, field: string, value: number | null): void {
  let fields = values.get(period);
  if (!fields) {
    fields = new Map();
    values.set(period, fields);
  }
  if (!fields.has(field)) {
    fields.set(field, value);
    return;
  }
  if (fields.get(field) !== value) fields.set(field, null);
}

function categories(data: StatementData, section: "income_statement" | "cash_flow"): PeriodValues {
  const values: PeriodValues = new Map();
  for (const group of data[section]) {
    for (const item of group.history) {
      const { periodEnd } = parsePeriod(item.period);
      put(values, periodEnd, group.category.toLowerCase(), item.value ?? null);
    }
  }
  return values;
}

function lineItems(data: StatementData): PeriodValues {
  const values: PeriodValues = new Map();
  for (const line of data.full_statement) {
    const field = line.particular.toLowerCase().replace(/[^a-z0-9]/g, "");
    for (const item of line.history) {
      const { periodEnd } = parsePeriod(item.period);
      put(values, periodEnd, field, item.value ?? null);
    }
  }
  return values;
}

function balanceSummary(data: StatementData): PeriodValues {
  const values: PeriodValues = new Map();
  for (const item of data.history) {
    const { periodEnd } = parsePeriod(item.period);
    put(values, periodEnd, "totalassets", item.total_asset ?? null);
    put(values, periodEnd, "totalliabilities", item.total_liability ?? null);
  }
  return values;
}

function value(values: PeriodValues, period: string, field: string): number | null {
  return values.get(period)?.get(field) ?? null;
}

function money(valueInCrore: number | null): number | null {
  if (valueInCrore === null) return null;
  const rupees = Math.round(valueInCrore * CRORE_IN_RUPEES);
  if (!Number.isSafeInteger(rupees)) throw new FundamentalsError("INVALID_RESPONSE", "Upstox returned an amount outside Mint's supported range.");
  return rupees;
}

function statement<T extends object>(fields: T): T | null {
  return Object.values(fields).some((item) => item !== null) ? fields : null;
}

function incomeFor(period: string, summary: PeriodValues, details: PeriodValues): IncomeStatement | null {
  const result = emptyIncome();
  result.revenue = money(value(summary, period, "revenue") ?? value(details, period, "revenue") ?? value(details, period, "totalrevenue"));
  result.operatingIncome = money(value(summary, period, "operating_profit") ?? value(details, period, "operatingprofit"));
  result.netIncome = money(value(summary, period, "net_profit") ?? value(details, period, "profitaftertax") ?? value(details, period, "netprofit"));
  result.costOfRevenue = money(value(details, period, "costofrevenue") ?? value(details, period, "costofgoodsold"));
  result.grossProfit = money(value(details, period, "grossprofit"));
  result.operatingExpenses = money(value(details, period, "operatingexpenses"));
  result.interestExpense = money(value(details, period, "interestexpense") ?? value(details, period, "financecosts"));
  result.pretaxIncome = money(value(details, period, "profitbeforetax"));
  result.incomeTax = money(value(details, period, "tax"));
  result.epsBasic = value(details, period, "epsbasic");
  result.epsDiluted = value(details, period, "epsdiluted");
  result.sharesBasic = value(details, period, "sharesbasic");
  result.sharesDiluted = value(details, period, "sharesdiluted");
  return statement(result);
}

function balanceFor(period: string, summary: PeriodValues, details: PeriodValues): BalanceSheet | null {
  const result = emptyBalance();
  result.cashAndEquivalents = money(value(details, period, "cashandcashequivalents") ?? value(details, period, "cash"));
  result.shortTermInvestments = money(value(details, period, "shortterminvestments") ?? value(details, period, "currentinvestments"));
  result.totalCurrentAssets = money(value(details, period, "currentassets"));
  result.totalAssets = money(value(summary, period, "totalassets") ?? value(details, period, "totalassets"));
  result.totalCurrentLiabilities = money(value(details, period, "currentliabilities"));
  result.totalDebt = money(value(details, period, "totaldebt"));
  result.totalLiabilities = money(value(summary, period, "totalliabilities") ?? value(details, period, "totalliabilities"));
  result.totalEquity = money(value(details, period, "totalequity"));
  result.sharesOutstanding = value(details, period, "sharesoutstanding");
  return statement(result);
}

function cashFlowFor(period: string, summary: PeriodValues, details: PeriodValues): CashFlowStatement | null {
  const result = emptyCashFlow();
  result.operatingCashFlow = money(value(summary, period, "operating") ?? value(details, period, "cashflowfromoperations"));
  result.capitalExpenditure = money(value(details, period, "capitalexpenditures") ?? value(details, period, "capitalexpenditure"));
  result.investingCashFlow = money(value(summary, period, "investing") ?? value(details, period, "cashflowfrominvesting"));
  result.financingCashFlow = money(value(summary, period, "financing") ?? value(details, period, "cashflowfromfinancing"));
  result.dividendsPaid = money(value(details, period, "dividendspaid"));
  result.shareRepurchases = money(value(details, period, "paymentsforrepurchaseofcommonstock"));
  return statement(result);
}

function validateData(raw: unknown, type: UpstoxStatementType, timePeriod: "yearly" | "quarterly"): StatementData {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) throw new FundamentalsError("INVALID_RESPONSE", "Upstox returned an unexpected financial-statement response.");
  const data = parsed.data.data;
  if (data.type && data.type.toLowerCase() !== type) {
    throw new FundamentalsError("INVALID_RESPONSE", "Upstox returned a different statement type than requested.");
  }
  if (data.time_period && data.time_period.toLowerCase() !== timePeriod) {
    throw new FundamentalsError("INVALID_RESPONSE", "Upstox returned a different reporting frequency than requested.");
  }
  if (data.units_in && data.units_in.toLowerCase() !== "crore") {
    throw new FundamentalsError("INVALID_RESPONSE", "Upstox returned financial amounts in an unsupported unit.");
  }
  return data;
}

function datesIn(...groups: PeriodValues[]): string[] {
  return [...new Set(groups.flatMap((group) => [...group.keys()]))].sort().reverse();
}

function annualPeriod(periodEnd: string): FinancialStatementSet["period"] {
  const { year, month } = periodParts(periodEnd);
  const endDay = daysInMonth(year, month);
  const priorYearEnd = daysInMonth(year - 1, month);
  const start = new Date(Date.UTC(year - 1, month - 1, priorYearEnd + 1));
  return {
    type: "annual",
    fiscalYear: year,
    fiscalQuarter: null,
    periodStart: dateIso(start),
    periodEnd: `${periodEnd.slice(0, 7)}-${String(endDay).padStart(2, "0")}`,
    filedAt: null,
  };
}

function fiscalYearEndMonth(annualDates: string[]): number {
  if (annualDates.length === 0) return 3;
  const counts = new Map<number, number>();
  for (const date of annualDates) {
    const month = Number(date.slice(5, 7));
    counts.set(month, (counts.get(month) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

function quarterlyPeriod(periodEnd: string, yearEndMonth: number): FinancialStatementSet["period"] {
  const { year, month } = periodParts(periodEnd);
  const monthsAfterYearEnd = (month - yearEndMonth + 12) % 12;
  if (monthsAfterYearEnd % 3 !== 0) {
    throw new FundamentalsError("INVALID_RESPONSE", "Upstox returned a quarterly period that does not align with the company's fiscal year.");
  }
  const fiscalQuarter = (monthsAfterYearEnd === 0 ? 4 : monthsAfterYearEnd / 3) as 1 | 2 | 3 | 4;
  return {
    type: "quarterly",
    fiscalYear: month > yearEndMonth ? year + 1 : year,
    fiscalQuarter,
    periodStart: dateIso(new Date(Date.UTC(year, month - 3, 1))),
    periodEnd,
    filedAt: null,
  };
}

function normalizeStatements(
  ref: FundamentalsInstrumentRef,
  type: UpstoxStatementType,
  raw: { annualIncome: unknown; quarterlyIncome: unknown; balance: unknown; cashFlow: unknown },
  fetchedAt: string,
  resolution: ResolvedCompanyIsin,
): CompanyFundamentals | FundamentalsMissing {
  const annualIncomeData = validateData(raw.annualIncome, type, "yearly");
  const quarterlyIncomeData = validateData(raw.quarterlyIncome, type, "quarterly");
  const balanceData = validateData(raw.balance, type, "yearly");
  const cashFlowData = validateData(raw.cashFlow, type, "yearly");

  const annualIncome = categories(annualIncomeData, "income_statement");
  const annualIncomeDetails = lineItems(annualIncomeData);
  const quarterlyIncome = categories(quarterlyIncomeData, "income_statement");
  const balance = balanceSummary(balanceData);
  const balanceDetails = lineItems(balanceData);
  const cashFlow = categories(cashFlowData, "cash_flow");
  const cashFlowDetails = lineItems(cashFlowData);
  const annualDates = datesIn(annualIncome, annualIncomeDetails, balance, balanceDetails, cashFlow, cashFlowDetails);
  const quarterlyDates = datesIn(quarterlyIncome);

  if (annualDates.length === 0 && quarterlyDates.length === 0) {
    return { missing: true, reason: `Upstox has no supported financial-statement history for ${ref.symbol}.` };
  }

  const yearEndMonth = fiscalYearEndMonth(annualDates);
  const notes = [
    `Upstox statement basis: ${type}. ISIN resolved from ${resolution.source}.`,
    "Upstox does not provide filing dates in these statement responses; filedAt is null.",
    "Upstox reports periods as month and year only; Mint normalizes these to calendar month-end and derives period starts.",
    "Quarterly balance sheets and cash-flow statements are not documented by Upstox and are not represented.",
    "Quarterly income contains only Upstox's revenue, operating-profit, and net-profit summary categories; detailed income lines are annual.",
  ];
  if (annualDates.length === 0) notes.push("No annual statements were returned, so Mint uses the March fiscal-year convention for quarter labels.");

  return {
    symbol: ref.symbol,
    market: ref.market,
    currency: "INR",
    fiscalYearEnd: `${String(yearEndMonth).padStart(2, "0")}-${String(daysInMonth(2000, yearEndMonth)).padStart(2, "0")}`,
    annual: annualDates.map((periodEnd) => ({
      period: annualPeriod(periodEnd),
      income: incomeFor(periodEnd, annualIncome, annualIncomeDetails),
      balance: balanceFor(periodEnd, balance, balanceDetails),
      cashFlow: cashFlowFor(periodEnd, cashFlow, cashFlowDetails),
    })),
    quarterly: quarterlyDates.map((periodEnd) => ({
      period: quarterlyPeriod(periodEnd, yearEndMonth),
      income: incomeFor(periodEnd, quarterlyIncome, new Map()),
      balance: null,
      cashFlow: null,
    })),
    provenance: { source: UPSTOX_FUNDAMENTALS_SOURCE, origin: "real", fetchedAt },
    notes,
  };
}

function errorForStatus(status: number): FundamentalsError {
  if (status === 401 || status === 403) return new FundamentalsError("FORBIDDEN", `Upstox denied the fundamentals request (HTTP ${status}). Check token access.`);
  if (status === 429) return new FundamentalsError("RATE_LIMITED", "Upstox fundamentals rate limit reached.");
  if (status >= 500) return new FundamentalsError("PROVIDER_ERROR", `Upstox fundamentals is temporarily unavailable (HTTP ${status}).`);
  return new FundamentalsError("PROVIDER_ERROR", `Upstox fundamentals request failed (HTTP ${status}).`);
}

type CachedFundamentals = CompanyFundamentals | FundamentalsMissing;

export class UpstoxFundamentalsProvider implements FundamentalsProvider {
  readonly id = UPSTOX_FUNDAMENTALS_SOURCE;
  readonly name = "Upstox Indian fundamentals";
  readonly origin = "real" as const;
  readonly #token?: string;
  private readonly statementType: UpstoxStatementType;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly resolveIsin: ResolveCompanyIsin;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly maxCached: number;

  constructor(config: UpstoxFundamentalsConfig) {
    this.#token = config.accessToken?.trim() || undefined;
    this.statementType = config.statementType ?? "consolidated";
    this.baseUrl = (config.baseUrl ?? "https://api.upstox.com").replace(/\/$/, "");
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init));
    this.resolveIsin = config.resolveIsin;
    this.now = config.now ?? Date.now;
    this.timeoutMs = config.timeoutMs ?? 10_000;
    this.ttlMs = config.ttlMs ?? 3_600_000;
    this.maxCached = config.maxCached ?? 50;
  }

  status(): FundamentalsProviderStatus {
    return {
      id: this.id,
      name: this.name,
      origin: "real",
      configured: Boolean(this.#token),
      missingEnv: this.#token ? [] : ["UPSTOX_ACCESS_TOKEN"],
      notes: [
        `Annual statements and quarterly income summaries for NSE/BSE equities; using ${this.statementType} statements.`,
        "Quarterly balance sheets and cash-flow statements are not documented or requested.",
        "Filing dates are not returned by the documented statement endpoints.",
      ],
    };
  }

  supports(ref: FundamentalsInstrumentRef): boolean {
    return ref.type === "EQUITY" && (ref.market === "NSE" || ref.market === "BSE") && ref.currency === "INR";
  }

  async fetchFundamentals(
    ref: FundamentalsInstrumentRef,
    { signal }: { signal: AbortSignal },
  ): Promise<CompanyFundamentals | FundamentalsMissing | null> {
    if (!this.#token) throw new FundamentalsError("NOT_CONFIGURED", "UPSTOX_ACCESS_TOKEN is not set.");
    if (!this.supports(ref)) return null;

    const resolution = await this.resolveIsin(ref);
    if (signal.aborted) throw new FundamentalsError("TIMEOUT", "Upstox fundamentals request was cancelled.");
    if (!resolution || !isIndianIsin(resolution.isin)) {
      return { missing: true, reason: `Mint has no verified Indian company ISIN for ${ref.symbol}; Upstox fundamentals were not requested.` };
    }

    const key = `${resolution.isin}|${ref.market}|${ref.symbol}|${this.statementType}`;
    const cached = cache.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.value;

    let pending = inflight.get(key);
    if (!pending) {
      pending = (async () => {
        try {
          const value = await this.fetchAndNormalize(ref, resolution, signal);
          cache.delete(key);
          cache.set(key, { expiresAt: this.now() + this.ttlMs, value });
          while (cache.size > this.maxCached) cache.delete(cache.keys().next().value as string);
          return value;
        } finally {
          inflight.delete(key);
        }
      })();
      inflight.set(key, pending);
    }
    return pending;
  }

  private async fetchAndNormalize(ref: FundamentalsInstrumentRef, resolution: ResolvedCompanyIsin, signal: AbortSignal): Promise<CachedFundamentals> {
    const isin = encodeURIComponent(resolution.isin);
    const type = encodeURIComponent(this.statementType);
    const [annualIncome, quarterlyIncome, balance, cashFlow] = await Promise.all([
      this.get(`/v2/fundamentals/${isin}/income-statement?type=${type}&time_period=yearly&fs=true`, signal),
      this.get(`/v2/fundamentals/${isin}/income-statement?type=${type}&time_period=quarterly&fs=true`, signal),
      this.get(`/v2/fundamentals/${isin}/balance-sheet?type=${type}&fs=true`, signal),
      this.get(`/v2/fundamentals/${isin}/cash-flow?type=${type}&fs=true`, signal),
    ]);
    return normalizeStatements(
      ref,
      this.statementType,
      { annualIncome, quarterlyIncome, balance, cashFlow },
      new Date(this.now()).toISOString(),
      resolution,
    );
  }

  private async get(path: string, signal: AbortSignal): Promise<unknown> {
    let response: Response;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${this.#token}` },
        signal: AbortSignal.any([signal, timeout]),
      });
    } catch (error) {
      if (signal.aborted || timeout.aborted || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))) {
        throw new FundamentalsError("TIMEOUT", `Upstox fundamentals did not respond within ${Math.round(this.timeoutMs / 1000)}s.`);
      }
      throw new FundamentalsError("PROVIDER_ERROR", "Network error contacting Upstox fundamentals.");
    }
    if (!response.ok) throw errorForStatus(response.status);
    let body: unknown;
    try {
      body = JSON.parse(await response.text());
    } catch {
      throw new FundamentalsError("INVALID_RESPONSE", "Upstox fundamentals returned invalid JSON.");
    }
    return body;
  }
}
