import "server-only";
import { createHash } from "node:crypto";
import { findPolicyViolations } from "@/lib/ai/schema";
import {
  findProhibitedFinancialClaims,
  findUngroundedFundamentalClaims,
} from "@/lib/ai/fundamentals-schema";
import {
  BALANCE_FIELDS,
  CASH_FLOW_FIELDS,
  INCOME_FIELDS,
  type CompanyFundamentals,
  type FinancialStatementSet,
  type FiscalPeriod,
  type SourceFiling,
} from "@/lib/fundamentals/types";
import { STALE_AFTER_DAYS } from "@/lib/fundamentals/status";
import type { UnifiedFundamentalsResponse } from "@/lib/fundamentals/api";
import type {
  ResearchCompleteness,
  ResearchEvidence,
  ResearchOrigin,
  ResearchSource,
  ResearchDataQuality,
  StockResearchReport,
} from "@/lib/research-report/schema";
import {
  type InstrumentNewsArticle,
  type InstrumentNewsList,
} from "@/lib/news/api-schema";
import type { NewsArticle } from "@/lib/news/schema";
import { canonicalizeNewsUrl, newsArticleFingerprint } from "@/server/news/dedupe";
import { validateResearchReport, deriveResearchReportOrigin } from "@/lib/research-report/validate";
import type { BarsResponseDTO, InstrumentWithQuoteDTO } from "@/lib/types";
import type { FinancialHealthExplanationResult } from "@/server/ai/types";
import { badRequest, HttpError } from "@/server/http";
import { getDailyBars } from "./prices";
import { listNewsForInstrument } from "./news";
import { getInstrumentWithQuote } from "./instruments";
import { getBenchmark } from "./markets";
import { technicalAnalysisFor } from "./analysis";
import { fundamentalsAnalysisFor, mintInstrumentIdSchema } from "./fundamentals-analysis";

const DAY_MS = 86_400_000;
const MARKET_DATA_STALE_AFTER_DAYS = 7;
const BAR_LIMIT = 5000;

type Benchmark = Awaited<ReturnType<typeof getBenchmark>>;
type Freshness = ResearchEvidence["provenance"]["freshness"];
type CompletenessStatus = ResearchCompleteness["status"];
type SourceRegistry = {
  sources: ResearchSource[];
  byId: Map<string, ResearchSource>;
};

export interface ResearchAggregationDependencies {
  getInstrument?: (id: string) => Promise<InstrumentWithQuoteDTO>;
  getBars?: (id: string) => Promise<BarsResponseDTO>;
  getBenchmark?: (region: InstrumentWithQuoteDTO["market"]["region"]) => Promise<Benchmark>;
  getFundamentals?: (
    id: string,
    instrument: InstrumentWithQuoteDTO,
    now: Date,
  ) => Promise<UnifiedFundamentalsResponse>;
  getNews?: (id: string) => Promise<InstrumentNewsList>;
  now?: () => Date;
}

interface EvidenceContext {
  timestamp: string;
  reportingPeriod: ResearchEvidence["provenance"]["reportingPeriod"];
  currency: string | null;
  freshness: Freshness;
  completeness: ResearchCompleteness;
  sourceId: string | null;
  relatedSourceIds: string[];
  origin: "real" | "simulated" | "unavailable";
}

interface DataConflict {
  id: string;
  kind: ResearchDataQuality["conflicts"][number]["kind"];
  evidenceIds: string[];
  description: string;
}

function safeIdPart(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._:-]/g, "-").replace(/-+/g, "-").slice(0, 60) || "unknown";
}

const VERIFIED_NEWS_MATCHES = new Set(["exact-name", "exact-symbol", "alias-match"]);
const REPORT_NEWS_LIMIT = 10;

function stableNewsKey(articleId: string): string {
  return createHash("sha256").update(articleId, "utf8").digest("hex").slice(0, 20);
}

function newsFreshness(article: InstrumentNewsArticle, now: Date): Freshness {
  const asOfDate = article.provenance.retrievedAt.slice(0, 10);
  const ageDays = article.freshness.ageMs === null
    ? null
    : Math.floor(article.freshness.ageMs / DAY_MS);
  if (article.freshness.status === "unknown" || ageDays === null || asOfDate > now.toISOString().slice(0, 10)) {
    return { status: "unknown", asOfDate: null, ageDays: null };
  }
  return {
    status: article.freshness.status === "stale" ? "stale" : "current",
    asOfDate,
    ageDays,
  };
}

function newsCompleteness(article: InstrumentNewsArticle): ResearchCompleteness {
  const present = [
    article.title,
    article.summary,
    article.publisher.name,
    article.originalUrl,
    article.publishedAt,
    article.provenance.retrievedAt,
  ].filter((value) => value !== null).length;
  return countCompleteness(present, 6);
}

function newsArticleForDedupe(article: InstrumentNewsArticle): NewsArticle {
  return {
    title: article.title,
    summary: article.summary,
    publisher: article.publisher,
    originalUrl: article.originalUrl,
    author: article.author,
    publishedAt: article.publishedAt,
    updatedAt: article.updatedAt,
    relatedInstruments: article.relatedInstruments.map((instrument) => ({
      instrumentId: instrument.id,
      symbol: instrument.symbol,
      companyName: instrument.name,
      market: instrument.market,
      region: instrument.region,
    })),
    regions: article.regions,
    language: article.language,
    provenance: {
      providerId: article.provenance.providerId,
      origin: article.provenance.origin === "mock" ? "mock" : "real",
      retrievedAt: article.provenance.retrievedAt,
    },
  };
}

function articleSourceId(articleKey: string, origin: "real" | "simulated"): string {
  return `news-article:${articleKey}:${origin}`;
}

function analysisSourceId(
  kind: "sentiment" | "events",
  articleKey: string,
  origin: "real" | "simulated",
): string {
  return `news-${kind}:${articleKey}:${origin}`;
}

function articleMatchesInstrument(
  article: InstrumentNewsArticle,
  instrument: InstrumentWithQuoteDTO,
): boolean {
  const classification = article.matching.classification;
  return VERIFIED_NEWS_MATCHES.has(classification) &&
    article.matching.evidence.some((item) => item.type === classification) &&
    article.relatedInstruments.some((related) =>
      related.id === instrument.id &&
      related.symbol.toUpperCase() === instrument.symbol.toUpperCase() &&
      related.market.toUpperCase() === instrument.market.code.toUpperCase() &&
      related.region === instrument.market.region &&
      related.classification === classification,
    );
}

function newsEvidenceContext(
  timestamp: string,
  sourceId: string,
  origin: "real" | "simulated",
  article: InstrumentNewsArticle,
  now: Date,
): EvidenceContext {
  return sourceContext(timestamp, sourceId, origin, {
    freshness: newsFreshness(article, now),
    completeness: newsCompleteness(article),
  });
}

function storedNewsInterpretation(
  id: string,
  label: string,
  value: string,
  evidenceIds: string[],
  sourceId: string,
  origin: "real" | "simulated",
  timestamp: string,
  freshness: Freshness,
  completeness: ResearchCompleteness,
): ResearchEvidence {
  return {
    id,
    label,
    classification: "ai_interpretation",
    availability: "available",
    value,
    unit: null,
    unavailableReason: null,
    provenance: {
      sourceId,
      relatedSourceIds: [],
      timestamp,
      reportingPeriod: null,
      currency: null,
      freshness,
      completeness,
      origin,
    },
    basedOn: evidenceIds,
  };
}

function unavailableNewsAnalysis(
  id: string,
  label: string,
  reason: string,
  timestamp: string,
  freshness: Freshness,
  completeness: ResearchCompleteness,
): ResearchEvidence {
  return {
    ...unavailableEvidence(id, label, reason, timestamp, { freshness, completeness }),
    classification: "ai_interpretation",
  };
}

function newsAnalysisFailureReason(
  status: string,
  kind: "sentiment" | "event",
): string {
  if (status === "insufficient-evidence") return `Stored ${kind} analysis reported insufficient article evidence.`;
  if (status === "disabled" || status === "not-analyzed" || status === "pending") {
    return `Stored ${kind} analysis is ${status}; the article is retained without an interpretation.`;
  }
  return `Stored ${kind} analysis failed validation or was unavailable; the article is retained without an interpretation.`;
}

/** The same content-policy guard the report applies to AI interpretations, used before surfacing stored news prose. */
function isSafeNewsInterpretation(text: string): boolean {
  return findPolicyViolations(text).length === 0 &&
    findProhibitedFinancialClaims(text).length === 0 &&
    findUngroundedFundamentalClaims(text).length === 0 &&
    !/\b(?:according to|as reported by|reported by|provided by)\s+[A-Z][A-Za-z0-9&.-]+/i.test(text) &&
    !/\b(?:because|due to|caused by|resulted from|led to)\b/i.test(text);
}

function newsAnalysisEvidence(
  id: string,
  label: string,
  value: string,
  basedOn: string[],
  sourceId: string,
  origin: "real" | "simulated",
  timestamp: string,
  freshness: Freshness,
  completeness: ResearchCompleteness,
): ResearchEvidence {
  return {
    id,
    label,
    classification: "ai_analysis",
    availability: "available",
    value: value.slice(0, 4000),
    unit: null,
    unavailableReason: null,
    provenance: {
      sourceId,
      relatedSourceIds: [],
      timestamp,
      reportingPeriod: null,
      currency: null,
      freshness,
      completeness,
      origin,
    },
    basedOn,
  };
}

function dedupeReportArticles(articles: InstrumentNewsArticle[]): InstrumentNewsArticle[] {
  const seenUrls = new Set<string>();
  const seenFingerprints = new Set<string>();
  const unique: InstrumentNewsArticle[] = [];
  for (const article of articles) {
    let canonicalUrl: string;
    let fingerprint: string;
    try {
      canonicalUrl = canonicalizeNewsUrl(article.originalUrl);
      fingerprint = newsArticleFingerprint(newsArticleForDedupe(article));
    } catch {
      continue;
    }
    if (seenUrls.has(canonicalUrl) || seenFingerprints.has(fingerprint)) continue;
    seenUrls.add(canonicalUrl);
    seenFingerprints.add(fingerprint);
    unique.push(article);
  }
  return unique;
}

/**
 * Turns stored, company-matched news into verified article facts, AI-analysis facts (sentiment,
 * events), and AI interpretations. Only verified matches with trustworthy provenance are included;
 * ambiguous, unmatched, and search-only matches are excluded upstream by {@link articleMatchesInstrument}.
 */
function addNewsEvidence(
  instrument: InstrumentWithQuoteDTO,
  articles: InstrumentNewsArticle[],
  timestamp: string,
  registry: SourceRegistry,
  now: Date,
): ResearchEvidence[] {
  const verified = articles.filter((article) =>
    (article.provenance.origin === "real" || article.provenance.origin === "mock") &&
    articleMatchesInstrument(article, instrument),
  );
  const unique = dedupeReportArticles(verified).sort((left, right) => {
    const leftTime = left.publishedAt ?? left.provenance.retrievedAt;
    const rightTime = right.publishedAt ?? right.provenance.retrievedAt;
    if (leftTime !== rightTime) return leftTime < rightTime ? 1 : -1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  const selected = unique.slice(0, REPORT_NEWS_LIMIT);
  const evidence: ResearchEvidence[] = [];

  for (const article of selected) {
    const origin = article.provenance.origin === "mock" ? "simulated" : "real";
    const key = stableNewsKey(article.id);
    const articleSourceKey = articleSourceId(key, origin);
    registerSource(registry, {
      id: articleSourceKey,
      name: article.publisher.name.slice(0, 160),
      url: article.originalUrl,
      origin,
      reference: "Published news article",
      publishedAt: article.publishedAt ? article.publishedAt.slice(0, 10) : null,
    });
    const freshness = newsFreshness(article, now);
    const completeness = newsCompleteness(article);
    const headlineId = `news:${key}:headline`;
    evidence.push(availableEvidence(
      headlineId,
      "Company news headline",
      "verified_fact",
      article.title,
      null,
      newsEvidenceContext(article.provenance.retrievedAt, articleSourceKey, origin, article, now),
    ));

    const sentiment = article.sentiment;
    if (sentiment.status === "ok" && sentiment.interpretation?.status === "analyzed") {
      const sentimentOrigin = sentiment.isMock ? "simulated" : "real";
      const sentimentSource = analysisSourceId("sentiment", key, sentimentOrigin);
      registerSource(registry, {
        id: sentimentSource,
        name: (sentiment.provider ?? "News sentiment analysis").slice(0, 160),
        url: null,
        origin: sentimentOrigin,
        reference: "AI sentiment analysis of supplied article text",
        publishedAt: sentiment.generatedAt ? sentiment.generatedAt.slice(0, 10) : null,
      });
      const sentimentTimestamp = sentiment.generatedAt ?? article.provenance.retrievedAt;
      const sentimentFactId = `news:${key}:sentiment`;
      const confidencePercent = Math.round(sentiment.interpretation.confidence * 100);
      evidence.push(newsAnalysisEvidence(
        sentimentFactId,
        "News sentiment classification",
        `${sentiment.interpretation.sentiment} tone (model-assessed confidence ${confidencePercent}%)`,
        [headlineId],
        sentimentSource,
        sentimentOrigin,
        sentimentTimestamp,
        freshness,
        completeness,
      ));
      const explanation = sentiment.interpretation.explanation;
      evidence.push(isSafeNewsInterpretation(explanation)
        ? storedNewsInterpretation(
            `news:${key}:sentiment-note`,
            "News sentiment interpretation",
            explanation,
            [sentimentFactId],
            sentimentSource,
            sentimentOrigin,
            sentimentTimestamp,
            freshness,
            completeness,
          )
        : unavailableNewsAnalysis(
            `news:${key}:sentiment-note`,
            "News sentiment interpretation",
            "The stored sentiment explanation was withheld because it did not meet the report content policy.",
            timestamp,
            freshness,
            completeness,
          ));
    } else if (sentiment.status === "insufficient-evidence" || sentiment.status === "error" || sentiment.status === "pending") {
      evidence.push(unavailableNewsAnalysis(
        `news:${key}:sentiment-note`,
        "News sentiment interpretation",
        newsAnalysisFailureReason(sentiment.status, "sentiment"),
        timestamp,
        freshness,
        completeness,
      ));
    }

    if (article.financialEvents.status === "events-detected") {
      const eventsOrigin = article.financialEvents.isMock ? "simulated" : "real";
      const eventsSource = analysisSourceId("events", key, eventsOrigin);
      const eventsTimestamp = article.financialEvents.generatedAt ?? article.provenance.retrievedAt;
      let registered = false;
      article.financialEvents.events.slice(0, 8).forEach((event, index) => {
        if (!registered) {
          registerSource(registry, {
            id: eventsSource,
            name: (article.financialEvents.provider ?? "News financial-event detection").slice(0, 160),
            url: null,
            origin: eventsOrigin,
            reference: "AI financial-event detection from supplied article text",
            publishedAt: article.financialEvents.generatedAt ? article.financialEvents.generatedAt.slice(0, 10) : null,
          });
          registered = true;
        }
        evidence.push(newsAnalysisEvidence(
          `news:${key}:event:${index + 1}`,
          `Reported ${event.category.replace(/-/g, " ")} event`,
          `${event.title}: ${event.description} (potential impact: ${event.impact.replace(/-/g, " ")})`,
          [headlineId],
          eventsSource,
          eventsOrigin,
          eventsTimestamp,
          freshness,
          completeness,
        ));
      });
    }
  }

  return evidence;
}

function registerSource(
  registry: SourceRegistry,
  details: Omit<ResearchSource, "id"> & { id: string },
): string {
  const existing = registry.byId.get(details.id);
  if (existing) {
    if (existing.origin !== details.origin || existing.reference !== details.reference) {
      throw new HttpError(500, "INVALID_RESPONSE", "Conflicting source metadata was found during research aggregation.");
    }
    return details.id;
  }
  registry.byId.set(details.id, details);
  registry.sources.push(details);
  return details.id;
}

function sourceIdFor(
  registry: SourceRegistry,
  kind: string,
  name: string,
  origin: "real" | "simulated",
  details: { reference?: string | null; publishedAt?: string | null } = {},
): string {
  const id = `${safeIdPart(kind)}:${safeIdPart(name)}:${origin}`;
  return registerSource(registry, {
    id,
    name: name.slice(0, 160),
    url: null,
    origin,
    reference: details.reference ?? null,
    publishedAt: details.publishedAt ?? null,
  });
}

function toReportPeriod(period: FiscalPeriod): ResearchEvidence["provenance"]["reportingPeriod"] {
  return {
    type: period.type,
    fiscalYear: period.fiscalYear,
    fiscalQuarter: period.fiscalQuarter,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    filedAt: period.filedAt,
  };
}

function freshnessForDate(asOfDate: string | null, now: Date, staleAfterDays: number): Freshness {
  if (!asOfDate) return { status: "unknown", asOfDate: null, ageDays: null };
  const asOf = Date.parse(`${asOfDate}T00:00:00.000Z`);
  const today = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(asOf) || asOf > today) return { status: "unknown", asOfDate: null, ageDays: null };
  const ageDays = Math.floor((today - asOf) / DAY_MS);
  return {
    status: ageDays > staleAfterDays ? "stale" : "current",
    asOfDate,
    ageDays,
  };
}

function countCompleteness(present: number, expected: number): ResearchCompleteness {
  const ratio = expected === 0 ? 0 : Math.round((present / expected) * 1000) / 1000;
  const status: CompletenessStatus = present === 0
    ? "empty"
    : present === expected
      ? "complete"
      : "partial";
  return { status, ratio, present, expected };
}

function unknownCompleteness(): ResearchCompleteness {
  return { status: "unknown", ratio: null, present: null, expected: null };
}

function metricCompleteness(availableBars: number, requiredBars: number): ResearchCompleteness {
  return countCompleteness(Math.min(availableBars, requiredBars), requiredBars);
}

function fundamentalsCompleteness(result: Extract<UnifiedFundamentalsResponse["fundamentals"], { status: "ok" }>): ResearchCompleteness {
  const value = result.completeness;
  return {
    status: value.completeness,
    ratio: value.ratio,
    present: value.present,
    expected: value.expected,
  };
}

function baseContext(
  timestamp: string,
  options: {
    period?: FiscalPeriod | null;
    currency?: string | null;
    freshness?: Freshness;
    completeness?: ResearchCompleteness;
    sourceId?: string | null;
    relatedSourceIds?: string[];
    origin?: "real" | "simulated" | "unavailable";
  } = {},
): EvidenceContext {
  return {
    timestamp,
    reportingPeriod: options.period ? toReportPeriod(options.period) : null,
    currency: options.currency ?? null,
    freshness: options.freshness ?? { status: "unknown", asOfDate: null, ageDays: null },
    completeness: options.completeness ?? unknownCompleteness(),
    sourceId: options.sourceId ?? null,
    relatedSourceIds: options.relatedSourceIds ?? [],
    origin: options.origin ?? "unavailable",
  };
}

function availableEvidence(
  id: string,
  label: string,
  classification: "verified_fact" | "calculated_metric",
  value: string | number | boolean,
  unit: string | null,
  context: EvidenceContext,
  basedOn: string[] = [],
): ResearchEvidence {
  if (context.origin === "unavailable" || context.sourceId === null) {
    throw new HttpError(500, "INVALID_RESPONSE", "Available research evidence is missing its source provenance.");
  }
  return {
    id,
    label,
    classification,
    availability: "available",
    value,
    unit,
    unavailableReason: null,
    provenance: {
      sourceId: context.sourceId,
      relatedSourceIds: context.relatedSourceIds,
      timestamp: context.timestamp,
      reportingPeriod: context.reportingPeriod,
      currency: context.currency,
      freshness: context.freshness,
      completeness: context.completeness,
      origin: context.origin,
    },
    basedOn,
  };
}

function unavailableEvidence(
  id: string,
  label: string,
  reason: string,
  timestamp: string,
  options: {
    period?: FiscalPeriod | null;
    currency?: string | null;
    freshness?: Freshness;
    completeness?: ResearchCompleteness;
    sourceId?: string | null;
    relatedSourceIds?: string[];
    origin?: "real" | "simulated" | "unavailable";
  } = {},
): ResearchEvidence {
  const context = baseContext(timestamp, options);
  return {
    id,
    label,
    classification: "verified_fact",
    availability: "unavailable",
    value: null,
    unit: null,
    unavailableReason: reason,
    provenance: {
      sourceId: context.sourceId,
      relatedSourceIds: context.relatedSourceIds,
      timestamp: context.timestamp,
      reportingPeriod: context.reportingPeriod,
      currency: context.currency,
      freshness: context.freshness,
      completeness: context.completeness,
      origin: context.origin,
    },
    basedOn: [],
  };
}

function unavailableMetric(
  id: string,
  label: string,
  reason: string,
  timestamp: string,
  options: Parameters<typeof unavailableEvidence>[4] = {},
): ResearchEvidence {
  return { ...unavailableEvidence(id, label, reason, timestamp, options), classification: "calculated_metric" };
}

function sectionStatus(evidence: ResearchEvidence[], emptyReason: string) {
  const availableCount = evidence.filter((item) => item.availability === "available").length;
  const unavailableCount = evidence.length - availableCount;
  if (availableCount === 0) {
    return {
      status: "unavailable" as const,
      unavailableReason: emptyReason,
    };
  }
  if (unavailableCount > 0) {
    return {
      status: "partial" as const,
      unavailableReason: `${unavailableCount} evidence item${unavailableCount === 1 ? " is" : "s are"} unavailable or incomplete.`,
    };
  }
  return { status: "available" as const, unavailableReason: null };
}

function makeSection(evidence: ResearchEvidence[], emptyReason: string) {
  return {
    ...sectionStatus(evidence, emptyReason),
    facts: evidence.filter((item) => item.classification !== "ai_interpretation"),
    interpretations: evidence.filter((item) => item.classification === "ai_interpretation"),
  };
}

function fieldLabel(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/^./, (letter) => letter.toUpperCase());
}

function statementUnit(statement: "income" | "balance" | "cashFlow", field: string, currency: string): string {
  if (statement === "income" && (field === "epsBasic" || field === "epsDiluted")) return `${currency}/share`;
  if ((statement === "income" && (field === "sharesBasic" || field === "sharesDiluted")) ||
    (statement === "balance" && field === "sharesOutstanding")) return "shares";
  return currency;
}

function filingSources(
  set: FinancialStatementSet,
  registry: SourceRegistry,
  origin: "real" | "simulated",
): string[] {
  return [...new Set((set.sources ?? []).map((filing: SourceFiling) => sourceIdFor(
    registry,
    "filing",
    filing.accessionNumber,
    origin,
    { reference: `${filing.form} ${filing.accessionNumber}`, publishedAt: filing.filedAt },
  )))];
}

function sourceContext(
  timestamp: string,
  sourceId: string,
  origin: "real" | "simulated",
  options: {
    period?: FiscalPeriod | null;
    currency?: string | null;
    freshness?: Freshness;
    completeness?: ResearchCompleteness;
    relatedSourceIds?: string[];
  } = {},
): EvidenceContext {
  return baseContext(timestamp, { ...options, sourceId, origin });
}

function addInstrumentEvidence(
  instrument: InstrumentWithQuoteDTO,
  timestamp: string,
  sourceId: string,
): ResearchEvidence[] {
  const fields: [string, string, string | number | null][] = [
    ["symbol", "Instrument symbol", instrument.symbol],
    ["name", "Company or instrument name", instrument.name],
    ["type", "Instrument type", instrument.type],
    ["market", "Listing market", instrument.market.code],
    ["currency", "Trading currency", instrument.currency],
    ["sector", "Sector", instrument.sector],
  ];
  const metadataCompleteness = countCompleteness(fields.filter(([, , value]) => value !== null).length, fields.length);
  return fields.map(([key, label, value]) => {
    const id = `instrument:${key}`;
    if (value === null) {
      return unavailableEvidence(
        id,
        label,
        "Sector information is not recorded for this instrument.",
        timestamp,
        { sourceId, origin: "real", completeness: metadataCompleteness },
      );
    }
    return availableEvidence(
      id,
      label,
      "verified_fact",
      value,
      null,
      sourceContext(timestamp, sourceId, "real", {
        currency: key === "currency" && typeof value === "string" ? value : null,
        completeness: metadataCompleteness,
      }),
    );
  });
}

function addMarketFacts(
  instrument: InstrumentWithQuoteDTO,
  history: BarsResponseDTO,
  summary: ReturnType<typeof technicalAnalysisFor>,
  timestamp: string,
  registry: SourceRegistry,
  benchmark: Benchmark,
): { facts: ResearchEvidence[]; conflicts: DataConflict[] } {
  const facts: ResearchEvidence[] = [];
  const conflicts: DataConflict[] = [];
  const marketProvenance = history.provenance;
  const marketOrigin = marketProvenance?.isSimulated ? "simulated" : "real";
  const marketSourceId = marketProvenance
    ? sourceIdFor(registry, "market", marketProvenance.source, marketOrigin)
    : null;
  const marketTimestamp = marketProvenance?.fetchedAt ?? timestamp;
  const marketFreshness = freshnessForDate(marketProvenance?.asOfTradingDate ?? null, new Date(timestamp), MARKET_DATA_STALE_AFTER_DAYS);
  const bars = history.bars;
  const latest = bars[bars.length - 1];
  const historyId = "market:daily-bars";
  const marketContext = marketSourceId
    ? sourceContext(marketTimestamp, marketSourceId, marketOrigin, {
        currency: instrument.currency,
        freshness: marketFreshness,
        completeness: unknownCompleteness(),
      })
    : null;
  let benchmarkEvidenceId: string | null = null;
  let benchmarkSourceId: string | null = null;

  if (bars.length && marketContext && marketSourceId) {
    facts.push(availableEvidence(
      historyId,
      "Market history used by technical and risk engines",
      "verified_fact",
      `${bars.length} stored daily bars ending ${latest.time}`,
      "daily bars",
      marketContext,
    ));
    const latestFields: [string, string, number, string][] = [
      ["open", "Latest daily open", latest.open, instrument.currency],
      ["high", "Latest daily high", latest.high, instrument.currency],
      ["low", "Latest daily low", latest.low, instrument.currency],
      ["close", "Latest daily close", latest.close, instrument.currency],
    ];
    for (const [field, label, value, unit] of latestFields) {
      facts.push(availableEvidence(
        `market:latest-bar:${field}`,
        label,
        "verified_fact",
        value,
        unit,
        sourceContext(marketTimestamp, marketSourceId, marketOrigin, {
          currency: instrument.currency,
          freshness: marketFreshness,
          completeness: countCompleteness(1, 1),
        }),
      ));
    }
    if (latest.volume > 0) {
      facts.push(availableEvidence(
        "market:latest-bar:volume",
        "Latest daily volume",
        "verified_fact",
        latest.volume,
        "shares or contracts",
        sourceContext(marketTimestamp, marketSourceId, marketOrigin, {
          currency: null,
          freshness: marketFreshness,
          completeness: countCompleteness(1, 1),
        }),
      ));
    } else {
      facts.push(unavailableEvidence(
        "market:latest-bar:volume",
        "Latest daily volume",
        "Volume was not reported for this instrument or session.",
        marketTimestamp,
        {
          currency: null,
          freshness: marketFreshness,
          completeness: countCompleteness(0, 1),
          sourceId: marketSourceId,
          origin: marketOrigin,
        },
      ));
    }
  } else {
    facts.push(unavailableEvidence(
      historyId,
      "Market history used by technical and risk engines",
      "No stored market bars are available for this instrument.",
      timestamp,
      { currency: instrument.currency, completeness: countCompleteness(0, 1) },
    ));
    for (const [field, label] of [
      ["open", "Latest daily open"],
      ["high", "Latest daily high"],
      ["low", "Latest daily low"],
      ["close", "Latest daily close"],
      ["volume", "Latest daily volume"],
    ]) {
      facts.push(unavailableEvidence(
        `market:latest-bar:${field}`,
        label,
        "No latest daily bar is available.",
        timestamp,
        { currency: field === "volume" ? null : instrument.currency, completeness: countCompleteness(0, 1) },
      ));
    }
  }

  const quote = instrument.quote;
  const quoteSourceId = quote
    ? sourceIdFor(registry, "market", quote.provenance.source, quote.provenance.isSimulated ? "simulated" : "real")
    : null;
  const quoteFreshness = quote
    ? freshnessForDate(quote.provenance.asOfTradingDate, new Date(timestamp), MARKET_DATA_STALE_AFTER_DAYS)
    : { status: "unknown" as const, asOfDate: null, ageDays: null };
  if (quote && quoteSourceId) {
    const quoteContext = sourceContext(quote.provenance.fetchedAt, quoteSourceId, quote.provenance.isSimulated ? "simulated" : "real", {
      currency: instrument.currency,
      freshness: quoteFreshness,
      completeness: countCompleteness(1, 1),
    });
    const quoteClose = availableEvidence(
      "market:quote:last",
      "Latest quote price",
      "verified_fact",
      quote.last,
      instrument.currency,
      quoteContext,
    );
    facts.push(quoteClose);
    if (quote.previousClose !== null) {
      const previousClose = availableEvidence(
        "market:quote:previous-close",
        "Previous close in latest quote",
        "verified_fact",
        quote.previousClose,
        instrument.currency,
        quoteContext,
      );
      facts.push(previousClose);
      if (quote.change !== null) {
        facts.push(availableEvidence(
          "market:quote:change",
          "Price change from previous close",
          "calculated_metric",
          quote.change,
          instrument.currency,
          quoteContext,
          [quoteClose.id, previousClose.id],
        ));
      }
      if (quote.changePercent !== null) {
        facts.push(availableEvidence(
          "market:quote:change-percent",
          "Percentage change from previous close",
          "calculated_metric",
          quote.changePercent,
          "%",
          quoteContext,
          [quoteClose.id, previousClose.id],
        ));
      }
    }
    if (latest && quote.provenance.asOfTradingDate === latest.time && quote.last !== latest.close) {
      const sourceConflict = quote.provenance.source !== marketProvenance?.source;
      conflicts.push({
        id: "conflict:market-quote-bar",
        kind: sourceConflict ? "source_disagreement" : "analysis_disagreement",
        evidenceIds: [quoteClose.id, "market:latest-bar:close"],
        description: sourceConflict
          ? "Different market-data sources report different prices for the same trading date; both values are preserved without choosing one."
          : "The stored quote and latest daily bar from one source disagree for the same trading date; both values are preserved without choosing one.",
      });
    }
  } else {
    facts.push(unavailableEvidence(
      "market:quote:last",
      "Latest quote price",
      "A current quote is unavailable for the stored market history.",
      marketTimestamp,
      {
        currency: instrument.currency,
        freshness: marketFreshness,
        completeness: countCompleteness(0, 1),
        sourceId: marketSourceId,
        origin: marketSourceId ? marketOrigin : "unavailable",
      },
    ));
  }

  if (benchmark && benchmark.provenance && benchmark.bars.length > 0) {
    const benchmarkOrigin = benchmark.provenance.isSimulated ? "simulated" : "real";
    benchmarkSourceId = sourceIdFor(registry, "market", benchmark.provenance.source, benchmarkOrigin);
    benchmarkEvidenceId = "benchmark:daily-bars";
    facts.push(availableEvidence(
      benchmarkEvidenceId,
      `${benchmark.name} benchmark history used for beta`,
      "verified_fact",
      `${benchmark.bars.length} stored daily bars ending ${benchmark.bars[benchmark.bars.length - 1].time}`,
      "daily bars",
      sourceContext(benchmark.provenance.fetchedAt, benchmarkSourceId, benchmarkOrigin, {
        currency: benchmark.currency,
        freshness: freshnessForDate(benchmark.provenance.asOfTradingDate, new Date(timestamp), MARKET_DATA_STALE_AFTER_DAYS),
        completeness: unknownCompleteness(),
      }),
    ));
  }

  const marketHistoryEvidence = facts.find((fact) => fact.id === historyId);
  const baseIds = marketHistoryEvidence?.availability === "available" ? [historyId] : [];
  const technicalSource = marketContext;
  const technicalSourceId = technicalSource?.sourceId;
  if (!technicalSource || technicalSource.origin === "unavailable" || !technicalSourceId || baseIds.length === 0) {
    facts.push(unavailableMetric(
      "technical:summary",
      "Technical indicators and risk calculations",
      summary.error ?? "Technical analysis requires available stored price history.",
      timestamp,
      { currency: instrument.currency, completeness: countCompleteness(0, 1) },
    ));
    return { facts, conflicts };
  }

  const addTechnicalMetric = (
    id: string,
    label: string,
    value: number | string | boolean | null,
    unit: string | null,
    requiredBars: number,
    reason: string,
    basedOn: string[] = baseIds,
    relatedSourceIds: string[] = [],
  ) => {
    const completeness = metricCompleteness(summary.barsAnalyzed, requiredBars);
    const origin = technicalSource.origin === "simulated" ? "simulated" : "real";
    const context = sourceContext(technicalSource.timestamp, technicalSourceId, origin, {
      currency: unit === instrument.currency ? instrument.currency : null,
      freshness: technicalSource.freshness,
      completeness,
      relatedSourceIds,
    });
    if (value === null || typeof value === "number" && !Number.isFinite(value)) {
      facts.push(unavailableMetric(id, label, reason, timestamp, {
        period: null,
        currency: unit === instrument.currency ? instrument.currency : null,
        freshness: technicalSource.freshness,
        completeness,
        sourceId: technicalSourceId,
        relatedSourceIds,
        origin,
      }));
      return;
    }
    facts.push(availableEvidence(id, label, "calculated_metric", value, unit, context, basedOn));
  };
  const unavailableTechnicalContext = (
    completeness: ResearchCompleteness,
    currency: string | null,
    relatedSourceIds: string[] = [],
  ) => ({
    currency,
    freshness: technicalSource.freshness,
    completeness,
    sourceId: technicalSourceId,
    relatedSourceIds,
    origin: technicalSource.origin === "simulated" ? "simulated" as const : "real" as const,
  });

  const snapshot = summary.snapshot;
  if (snapshot) {
    addTechnicalMetric("technical:close", "Close used by technical indicators", snapshot.close, instrument.currency, 1, "No closing price is available.");
    const readings: [string, string, { value: number | null; requiredBars: number }][] = [
      ["sma20", "20-session simple moving average", snapshot.sma20],
      ["sma50", "50-session simple moving average", snapshot.sma50],
      ["sma200", "200-session simple moving average", snapshot.sma200],
      ["ema12", "12-session exponential moving average", snapshot.ema12],
      ["ema26", "26-session exponential moving average", snapshot.ema26],
      ["rsi14", "14-session relative strength index", snapshot.rsi14],
    ] as const;
    for (const [key, label, reading] of readings) {
      addTechnicalMetric(
        `technical:${key}`,
        label,
        reading.value,
        key.startsWith("rsi") ? "index points" : instrument.currency,
        reading.requiredBars,
        `This indicator requires ${reading.requiredBars} bars; ${summary.barsAnalyzed} are available.`,
      );
    }
    for (const [key, value] of [
      ["macd", snapshot.macd.macd],
      ["macd-signal", snapshot.macd.signal],
      ["macd-histogram", snapshot.macd.histogram],
    ] as const) {
      addTechnicalMetric(
        `technical:${key}`,
        fieldLabel(key),
        value,
        instrument.currency,
        snapshot.macd.requiredBars,
        `This MACD value requires ${snapshot.macd.requiredBars} bars; ${summary.barsAnalyzed} are available.`,
      );
    }
    for (const [key, value] of [
      ["bollinger-upper", snapshot.bollinger.upper],
      ["bollinger-middle", snapshot.bollinger.middle],
      ["bollinger-lower", snapshot.bollinger.lower],
      ["bollinger-percent-b", snapshot.bollinger.percentB],
      ["bollinger-bandwidth", snapshot.bollinger.bandwidth],
    ] as const) {
      addTechnicalMetric(
        `technical:${key}`,
        fieldLabel(key),
        value,
        key.includes("percent-b") || key.includes("bandwidth") ? "ratio" : instrument.currency,
        snapshot.bollinger.requiredBars,
        `This Bollinger measure requires ${snapshot.bollinger.requiredBars} bars; ${summary.barsAnalyzed} are available.`,
      );
    }
    if (snapshot.volume.available) {
      addTechnicalMetric("technical:volume-latest", "Latest reported volume", snapshot.volume.latest, "shares or contracts", 1, "Volume is unavailable.");
      addTechnicalMetric("technical:volume-average20", "20-session average volume", snapshot.volume.average20, "shares or contracts", snapshot.volume.requiredBars, "Not enough reported volume history.");
      addTechnicalMetric("technical:volume-relative", "Relative volume", snapshot.volume.relative, "multiple", snapshot.volume.requiredBars, "Not enough reported volume history.");
      addTechnicalMetric("technical:volume-spikes20", "Volume spikes in last 20 sessions", snapshot.volume.spikesLast20, "spikes", snapshot.volume.requiredBars, "Not enough reported volume history.");
    } else {
      facts.push(unavailableMetric(
        "technical:volume",
        "Volume indicators",
        "Volume is not reported for this instrument or period.",
        timestamp,
        unavailableTechnicalContext(countCompleteness(0, 1), null),
      ));
    }
  } else {
    facts.push(unavailableMetric(
      "technical:snapshot",
      "Technical indicator snapshot",
      summary.error ?? "No technical indicator snapshot is available.",
      timestamp,
      unavailableTechnicalContext(countCompleteness(0, 1), instrument.currency),
    ));
  }

  if (summary.trend) {
    addTechnicalMetric("technical:trend:short-direction", "Short-term trend direction", summary.trend.shortTerm.direction, null, summary.trend.shortTerm.requiredBars, "Short-term trend is unavailable.");
    addTechnicalMetric("technical:trend:long-direction", "Long-term trend direction", summary.trend.longTerm.direction, null, summary.trend.longTerm.requiredBars, "Long-term trend is unavailable.");
    addTechnicalMetric("technical:trend:short-confidence", "Short-term trend signal confidence", summary.trend.shortTerm.confidence.score, "ratio", summary.trend.shortTerm.requiredBars, "Short-term trend confidence is unavailable.");
    addTechnicalMetric("technical:trend:long-confidence", "Long-term trend signal confidence", summary.trend.longTerm.confidence.score, "ratio", summary.trend.longTerm.requiredBars, "Long-term trend confidence is unavailable.");
    addTechnicalMetric("technical:trend:alignment", "Short- and long-term trend alignment", summary.trend.alignment, null, summary.trend.barsAnalyzed, "Trend alignment is unavailable.");
    addTechnicalMetric("technical:trend:momentum", "Momentum direction", summary.trend.momentum.bias, null, summary.trend.barsAnalyzed, "Momentum is unavailable.");
    if (summary.trend.shortTerm.conflicting || summary.trend.longTerm.conflicting || summary.trend.alignment === "diverging") {
      conflicts.push({
        id: "conflict:technical-signals",
        kind: "analysis_disagreement",
        evidenceIds: ["technical:trend:short-direction", "technical:trend:long-direction"],
        description: "Technical trend signals disagree across horizons or within a horizon; the engine's classifications are preserved without combining them.",
      });
    }
  } else {
    facts.push(unavailableMetric(
      "technical:trend",
      "Technical trend analysis",
      summary.error ?? "Trend analysis is unavailable.",
      timestamp,
      unavailableTechnicalContext(countCompleteness(0, 1), instrument.currency),
    ));
  }

  if (summary.risk) {
    const risk = summary.risk;
    const riskMetric = (
      id: string,
      label: string,
      metric: { value: number | null; status: string; explanation: string },
      unit: string,
      basedOn: string[] = baseIds,
      relatedSourceIds: string[] = [],
    ) => addTechnicalMetric(
      id,
      label,
      metric.value,
      unit,
      Math.max(2, risk.returnsAnalyzed + 1),
      metric.explanation,
      basedOn,
      relatedSourceIds,
    );
    riskMetric("risk:average-daily-return", "Average daily return", risk.averageDailyReturn, "ratio");
    riskMetric("risk:total-return", "Total historical return", risk.totalReturn, "ratio");
    riskMetric("risk:annualized-volatility", "Annualized historical volatility", risk.volatility, "ratio");
    riskMetric("risk:daily-volatility", "Daily historical volatility", risk.volatility.daily === null
      ? { value: null, status: risk.volatility.status, explanation: risk.volatility.explanation }
      : { value: risk.volatility.daily, status: risk.volatility.status, explanation: risk.volatility.explanation }, "ratio");
    riskMetric("risk:downside-deviation", "Annualized downside deviation", risk.downsideDeviation, "ratio");
    riskMetric("risk:maximum-drawdown", "Maximum historical drawdown", risk.maxDrawdown, "ratio");
    riskMetric(
      "risk:beta",
      "Historical beta",
      risk.beta,
      "multiple",
      benchmarkEvidenceId ? [...baseIds, benchmarkEvidenceId] : baseIds,
      benchmarkSourceId && benchmarkSourceId !== technicalSourceId ? [benchmarkSourceId] : [],
    );
    if (risk.riskLevel === "insufficient_data") {
      facts.push(unavailableMetric(
        "risk:level",
        "Historical risk level",
        risk.riskExplanation,
        timestamp,
        unavailableTechnicalContext(countCompleteness(0, 1), null),
      ));
    } else {
      addTechnicalMetric("risk:level", "Historical risk level", risk.riskLevel, null, Math.max(2, risk.returnsAnalyzed + 1), risk.riskExplanation);
    }
    risk.cautions.forEach((caution, index) => addTechnicalMetric(
      `risk:caution:${index + 1}`,
      `Risk data caution ${index + 1}`,
      caution,
      null,
      1,
      "No risk caution was reported.",
    ));
  } else {
    facts.push(unavailableMetric(
      "risk:analysis",
      "Historical risk analysis",
      summary.error ?? "Risk metrics are unavailable.",
      timestamp,
      unavailableTechnicalContext(countCompleteness(0, 1), null),
    ));
  }
  return { facts, conflicts };
}

function addFinancialStatementFacts(
  data: CompanyFundamentals,
  result: Extract<UnifiedFundamentalsResponse["fundamentals"], { status: "ok" }>,
  now: Date,
  registry: SourceRegistry,
): { facts: ResearchEvidence[]; statementFactIds: Map<string, string> } {
  const facts: ResearchEvidence[] = [];
  const statementFactIds = new Map<string, string>();
  const origin = result.origin === "mock" ? "simulated" : "real";
  const providerSourceId = sourceIdFor(registry, "fundamentals", data.provenance.source, origin);
  const completeness = fundamentalsCompleteness(result);
  const periods = [...data.annual, ...data.quarterly];

  for (const set of periods) {
    const reportingPeriod = set.period;
    const freshness = freshnessForDate(reportingPeriod.periodEnd, now, STALE_AFTER_DAYS[reportingPeriod.type]);
    const relatedSourceIds = filingSources(set, registry, origin);
    const context = sourceContext(data.provenance.fetchedAt, providerSourceId, origin, {
      period: reportingPeriod,
      currency: data.currency,
      freshness,
      completeness,
      relatedSourceIds,
    });
    for (const statement of ["income", "balance", "cashFlow"] as const) {
      const statementData = set[statement];
      if (!statementData) {
        facts.push(unavailableEvidence(
          `financial:${reportingPeriod.type}:${reportingPeriod.periodEnd}:${statement}`,
          `${fieldLabel(statement)} statement`,
          `${fieldLabel(statement)} statement was not provided for this reporting period.`,
          data.provenance.fetchedAt,
          {
            period: reportingPeriod,
            currency: data.currency,
            freshness,
            completeness,
            sourceId: providerSourceId,
            relatedSourceIds,
            origin,
          },
        ));
        continue;
      }
      const fieldEntries: [string, number | null][] = statement === "income"
        ? INCOME_FIELDS.map((field) => [field, set.income?.[field] ?? null])
        : statement === "balance"
          ? BALANCE_FIELDS.map((field) => [field, set.balance?.[field] ?? null])
          : CASH_FLOW_FIELDS.map((field) => [field, set.cashFlow?.[field] ?? null]);
      for (const [field, value] of fieldEntries) {
        const id = `financial:${reportingPeriod.type}:${reportingPeriod.periodEnd}:${statement}:${field}`;
        statementFactIds.set(`${reportingPeriod.type}:${reportingPeriod.periodEnd}:${statement}:${field}`, id);
        if (value === null) {
          facts.push(unavailableEvidence(
            id,
            fieldLabel(field),
            `${fieldLabel(field)} was not reported for this ${reportingPeriod.type} period.`,
            data.provenance.fetchedAt,
            {
              period: reportingPeriod,
              currency: data.currency,
              freshness,
              completeness,
              sourceId: providerSourceId,
              relatedSourceIds,
              origin,
            },
          ));
          continue;
        }
        facts.push(availableEvidence(
          id,
          fieldLabel(field),
          "verified_fact",
          value,
          statementUnit(statement, field, data.currency),
          context,
        ));
      }
    }
  }
  return { facts, statementFactIds };
}

function periodKey(period: FiscalPeriod): string {
  return `${period.type}:${period.periodEnd}`;
}

function relatedFilingIds(set: FinancialStatementSet | undefined, registry: SourceRegistry, origin: "real" | "simulated"): string[] {
  return set ? filingSources(set, registry, origin) : [];
}

function baseMetricContext(
  result: Extract<UnifiedFundamentalsResponse["fundamentals"], { status: "ok" }>,
  period: FiscalPeriod,
  now: Date,
  registry: SourceRegistry,
  relatedSourceIds: string[],
): EvidenceContext {
  const data = result.data;
  const origin = result.origin === "mock" ? "simulated" : "real";
  return sourceContext(
    data.provenance.fetchedAt,
    sourceIdFor(registry, "fundamentals", data.provenance.source, origin),
    origin,
    {
      period,
      currency: data.currency,
      freshness: freshnessForDate(period.periodEnd, now, STALE_AFTER_DAYS[period.type]),
      completeness: fundamentalsCompleteness(result),
      relatedSourceIds,
    },
  );
}

function calculatedOrUnavailable(
  id: string,
  label: string,
  value: number | null,
  reason: string | null,
  unit: string | null,
  context: EvidenceContext,
  basedOn: string[],
): ResearchEvidence {
  if (value === null) {
    return unavailableMetric(
      id,
      label,
      reason ?? `${label} could not be calculated from the available statements.`,
      context.timestamp,
      {
        period: context.reportingPeriod
          ? {
              type: context.reportingPeriod.type,
              fiscalYear: context.reportingPeriod.fiscalYear,
              fiscalQuarter: context.reportingPeriod.fiscalQuarter,
              periodStart: context.reportingPeriod.periodStart,
              periodEnd: context.reportingPeriod.periodEnd,
              filedAt: context.reportingPeriod.filedAt,
            }
          : null,
        currency: context.currency,
        freshness: context.freshness,
        completeness: context.completeness,
        sourceId: context.sourceId,
        relatedSourceIds: context.relatedSourceIds,
        origin: context.origin,
      },
    );
  }
  return availableEvidence(id, label, "calculated_metric", value, unit, context, basedOn);
}

function calculateMetricEvidence(
  result: Extract<UnifiedFundamentalsResponse["fundamentals"], { status: "ok" }>,
  calculations: Extract<UnifiedFundamentalsResponse["calculations"], { status: "ok" }>,
  now: Date,
  registry: SourceRegistry,
  statementFacts: Map<string, string>,
): { facts: ResearchEvidence[]; healthFacts: ResearchEvidence[] } {
  const facts: ResearchEvidence[] = [];
  const healthFacts: ResearchEvidence[] = [];
  const data = result.data;
  const origin = result.origin === "mock" ? "simulated" : "real";
  const statementSets = new Map([...data.annual, ...data.quarterly].map((set) => [periodKey(set.period), set]));
  const ratioFacts = new Map<string, ResearchEvidence>();
  const growthFacts = new Map<string, ResearchEvidence>();

  for (const periodType of ["annual", "quarterly"] as const) {
    const ratios = calculations.ratios[periodType];
    const growths = calculations.growth[periodType];
    for (const ratioPeriod of ratios) {
      const set = statementSets.get(periodKey(ratioPeriod.period));
      const periodAligned = !!set && samePeriod(set.period, ratioPeriod.period);
      const idPrefix = `fundamental:ratio:${periodType}:${ratioPeriod.period.periodEnd}`;
      const context = baseMetricContext(result, ratioPeriod.period, now, registry,
        relatedFilingIds(periodAligned ? set : undefined, registry, origin));
      const specs = [
        ["grossProfitMargin", "Gross profit margin", ratioPeriod.profitability.grossProfitMargin, ["income:grossProfit", "income:revenue"]],
        ["operatingProfitMargin", "Operating profit margin", ratioPeriod.profitability.operatingProfitMargin, ["income:operatingIncome", "income:revenue"]],
        ["netProfitMargin", "Net profit margin", ratioPeriod.profitability.netProfitMargin, ["income:netIncome", "income:revenue"]],
        ["returnOnAssets", "Return on assets", ratioPeriod.profitability.returnOnAssets, ["income:netIncome", "balance:totalAssets"]],
        ["returnOnEquity", "Return on equity", ratioPeriod.profitability.returnOnEquity, ["income:netIncome", "balance:totalEquity"]],
        ["currentRatio", "Current ratio", ratioPeriod.liquidity.currentRatio, ["balance:totalCurrentAssets", "balance:totalCurrentLiabilities"]],
        ["quickRatio", "Quick ratio", ratioPeriod.liquidity.quickRatio, []],
        ["cashRatio", "Cash ratio", ratioPeriod.liquidity.cashRatio, ["balance:cashAndEquivalents", "balance:shortTermInvestments", "balance:totalCurrentLiabilities"]],
        ["assetTurnover", "Asset turnover", ratioPeriod.efficiency.assetTurnover, ["income:revenue", "balance:totalAssets"]],
        ["liabilitiesToEquity", "Liabilities-to-equity ratio", ratioPeriod.leverage.liabilitiesToEquity, ["balance:totalLiabilities", "balance:totalEquity"]],
      ] as const;
      for (const [key, label, metric, sourceFields] of specs) {
        const evidenceId = `${idPrefix}:${key}`;
        const basedOn = periodAligned
          ? sourceFields.map((field) => statementFacts.get(`${periodType}:${ratioPeriod.period.periodEnd}:${field}`))
              .filter((id): id is string => id !== undefined)
          : [];
        const row = calculatedOrUnavailable(
          evidenceId,
          label,
          periodAligned ? metric.value : null,
          periodAligned ? metric.reason : "Ratio period does not exactly match a validated statement period.",
          "ratio",
          context,
          basedOn,
        );
        facts.push(row);
        ratioFacts.set(`${periodType}:${ratioPeriod.period.periodEnd}:${label}`, row);
      }
    }

    for (const growthPeriod of growths) {
      const currentSet = statementSets.get(periodKey(growthPeriod.period));
      const previousSet = growthPeriod.comparison
        ? statementSets.get(periodKey(growthPeriod.comparison.period))
        : undefined;
      const currentPeriodAligned = !!currentSet && samePeriod(currentSet.period, growthPeriod.period);
      const priorPeriodAligned = !growthPeriod.comparison ||
        (!!previousSet && samePeriod(previousSet.period, growthPeriod.comparison.period));
      const periodsAligned = currentPeriodAligned && priorPeriodAligned;
      const context = baseMetricContext(result, growthPeriod.period, now, registry, [
        ...relatedFilingIds(currentPeriodAligned ? currentSet : undefined, registry, origin),
        ...relatedFilingIds(priorPeriodAligned ? previousSet : undefined, registry, origin),
      ].filter((sourceId, index, list) => list.indexOf(sourceId) === index));
      const idPrefix = `fundamental:growth:${periodType}:${growthPeriod.period.periodEnd}`;
      const growthSpecs = [
        ["revenueGrowth", "Revenue growth", growthPeriod.revenueGrowth, "income:revenue"],
        ["operatingProfitGrowth", "Operating profit growth", growthPeriod.operatingProfitGrowth, "income:operatingIncome"],
        ["netIncomeGrowth", "Net income growth", growthPeriod.netIncomeGrowth, "income:netIncome"],
        ["epsGrowth", growthPeriod.epsGrowth.basis ? `${fieldLabel(growthPeriod.epsGrowth.basis)} EPS growth` : "EPS growth", growthPeriod.epsGrowth, `income:eps${growthPeriod.epsGrowth.basis === "diluted" ? "Diluted" : "Basic"}`],
      ] as const;
      for (const [key, label, metric, field] of growthSpecs) {
        const currentId = statementFacts.get(`${periodType}:${growthPeriod.period.periodEnd}:${field}`);
        const priorPeriod = growthPeriod.comparison?.period;
        const priorId = priorPeriod
          ? statementFacts.get(`${priorPeriod.type}:${priorPeriod.periodEnd}:${field}`)
          : undefined;
        const basedOn = periodsAligned
          ? [currentId, priorId].filter((id): id is string => id !== undefined)
          : [];
        const evidenceId = `${idPrefix}:${key}`;
        const row = calculatedOrUnavailable(
          evidenceId,
          label,
          periodsAligned ? metric.value : null,
          periodsAligned ? metric.reason : "Growth periods do not exactly match validated statements.",
          "ratio",
          context,
          basedOn,
        );
        facts.push(row);
        growthFacts.set(`${periodType}:${growthPeriod.period.periodEnd}:${label}`, row);
      }
    }
  }

  for (const periodType of ["annual", "quarterly"] as const) {
    for (const period of calculations.health[periodType]) {
      const statementSet = statementSets.get(periodKey(period.period));
      const healthPeriodAligned = !!statementSet && samePeriod(statementSet.period, period.period);
      const context = baseMetricContext(
        result,
        period.period,
        now,
        registry,
        [
          ...(period.sources.ratios ?? []),
          ...(period.sources.growth ?? []),
          ...(period.sources.growthComparison?.sources ?? []),
        ].map((filing) => sourceIdFor(registry, "filing", filing.accessionNumber, origin, {
          reference: `${filing.form} ${filing.accessionNumber}`,
          publishedAt: filing.filedAt,
        })).filter((sourceId, index, list) => list.indexOf(sourceId) === index),
      );
      const categories = Object.entries(period.categories) as [keyof typeof period.categories, typeof period.categories[keyof typeof period.categories]][];
      const categoryEvidenceIds: string[] = [];
      let allScoredCategoriesAligned = healthPeriodAligned;
      for (const [category, score] of categories) {
        const evidenceId = `health:${periodType}:${period.period.periodEnd}:${category}`;
        const dependency = score.metric
          ? ratioFacts.get(`${periodType}:${period.period.periodEnd}:${score.metric}`) ??
            growthFacts.get(`${periodType}:${period.period.periodEnd}:${score.metric}`)
          : undefined;
        const dependencyAvailable = dependency?.availability === "available";
        const scoreAvailable = score.score !== null && healthPeriodAligned && dependencyAvailable;
        if (score.score !== null && !scoreAvailable) allScoredCategoriesAligned = false;
        const metric = calculatedOrUnavailable(
          evidenceId,
          `${fieldLabel(category)} category score`,
          scoreAvailable ? score.score : null,
          scoreAvailable
            ? null
            : !healthPeriodAligned
              ? "Health-score period does not exactly match a validated statement period."
              : score.reason ?? "The health score's selected metric is unavailable or does not match this period.",
          "score out of 100",
          context,
          scoreAvailable && dependency ? [dependency.id] : [],
        );
        healthFacts.push(metric);
        if (metric.availability === "available") categoryEvidenceIds.push(metric.id);
      }
      const overall = calculatedOrUnavailable(
        `health:${periodType}:${period.period.periodEnd}:overall`,
        "Overall financial health score",
        allScoredCategoriesAligned ? period.overallScore : null,
        allScoredCategoriesAligned
          ? period.overallScore === null ? period.overallExplanation : null
          : "Overall health score depends on a category whose source period could not be verified.",
        "score out of 100",
        context,
        categoryEvidenceIds,
      );
      healthFacts.push(overall);
      if (period.coverage.ratio > 0 && allScoredCategoriesAligned) {
        healthFacts.push(availableEvidence(
          `health:${periodType}:${period.period.periodEnd}:coverage`,
          "Financial health category coverage",
          "calculated_metric",
          period.coverage.ratio,
          "ratio",
          context,
          categoryEvidenceIds,
        ));
      } else if (!allScoredCategoriesAligned) {
        healthFacts.push(unavailableMetric(
          `health:${periodType}:${period.period.periodEnd}:coverage`,
          "Financial health category coverage",
          "Coverage could not be aligned to verified statement periods.",
          context.timestamp,
          { period: period.period, currency: data.currency, freshness: context.freshness, completeness: context.completeness },
        ));
      }
    }
  }
  return { facts, healthFacts };
}

function noAIGeneration(): Promise<FinancialHealthExplanationResult> {
  return Promise.resolve({ status: "disabled", reason: "AI generation is not part of research data aggregation." });
}

function makeUnavailableConclusion(timestamp: string): ResearchEvidence {
  return {
    id: "overall-conclusion",
    label: "Overall research conclusion",
    classification: "ai_interpretation",
    availability: "unavailable",
    value: null,
    unit: null,
    unavailableReason: "AI report generation is not part of research data aggregation.",
    provenance: {
      sourceId: null,
      relatedSourceIds: [],
      timestamp,
      reportingPeriod: null,
      currency: null,
      freshness: { status: "unknown", asOfDate: null, ageDays: null },
      completeness: countCompleteness(0, 1),
      origin: "unavailable",
    },
    basedOn: [],
  };
}

function dataQualityFor(report: Omit<StockResearchReport, "dataQuality">, conflicts: DataConflict[]): ResearchDataQuality {
  const allEvidence: ResearchEvidence[] = [];
  for (const section of Object.values(report.sections)) {
    if ("facts" in section) allEvidence.push(...section.facts, ...section.interpretations);
    else allEvidence.push(...section.items.map((item) => item.interpretation));
  }
  allEvidence.push(report.overallConclusion);
  return {
    staleEvidenceIds: allEvidence.filter((item) => item.provenance.freshness.status === "stale")
      .map((item) => item.id).sort(),
    simulatedEvidenceIds: allEvidence.filter((item) => item.provenance.origin === "simulated")
      .map((item) => item.id).sort(),
    incompleteEvidenceIds: allEvidence.filter((item) => item.provenance.completeness?.status === "partial" ||
      item.provenance.completeness?.status === "empty").map((item) => item.id).sort(),
    conflicts,
  };
}

function samePeriod(a: FiscalPeriod, b: FiscalPeriod): boolean {
  return a.type === b.type &&
    a.fiscalYear === b.fiscalYear &&
    a.fiscalQuarter === b.fiscalQuarter &&
    a.periodStart === b.periodStart &&
    a.periodEnd === b.periodEnd &&
    a.filedAt === b.filedAt;
}

function unavailableFundamentalsSection(
  timestamp: string,
  result: UnifiedFundamentalsResponse,
): ResearchEvidence[] {
  const reason = result.fundamentals.status === "ok"
    ? "Validated financial statements are unavailable."
    : result.fundamentals.reason;
  return [unavailableEvidence("fundamental:statements", "Financial statements", reason, timestamp, {
    currency: result.instrument.currency,
    completeness: countCompleteness(0, 1),
  })];
}

export async function researchDataAggregationFor(
  instrumentId: string,
  dependencies: ResearchAggregationDependencies = {},
): Promise<StockResearchReport> {
  const parsedId = mintInstrumentIdSchema.safeParse(instrumentId);
  if (!parsedId.success) throw badRequest("A valid Mint instrument identifier is required.");

  const now = dependencies.now?.() ?? new Date();
  const generatedAt = now.toISOString();
  const getInstrument = dependencies.getInstrument ?? getInstrumentWithQuote;
  const instrument = await getInstrument(parsedId.data);
  const [history, benchmark] = await Promise.all([
    (dependencies.getBars ?? ((id) => getDailyBars(id, { limit: BAR_LIMIT })))(parsedId.data),
    (dependencies.getBenchmark ?? getBenchmark)(instrument.market.region),
  ]);
  const technical = technicalAnalysisFor(instrument, history, benchmark);
  const getFundamentals = dependencies.getFundamentals ?? ((id, loadedInstrument, fetchedAt) =>
    fundamentalsAnalysisFor(id, {
      getInstrument: async () => loadedInstrument,
      now: () => fetchedAt,
      explain: noAIGeneration,
    }));
  const fundamentals = await getFundamentals(parsedId.data, instrument, now);

  const registry: SourceRegistry = { sources: [], byId: new Map() };
  const instrumentSource = sourceIdFor(registry, "mint-instrument-master", "Mint instrument master", "real");
  const companyFacts = addInstrumentEvidence(instrument, generatedAt, instrumentSource);
  const market = addMarketFacts(instrument, history, technical, generatedAt, registry, benchmark);
  const conflicts = [...market.conflicts];
  let fundamentalFacts: ResearchEvidence[] = [];
  let healthFacts: ResearchEvidence[] = [];
  let fundamentalsUnavailableReason = "No validated fundamentals are available for this instrument.";

  if (fundamentals.status === "ok" && fundamentals.fundamentals.status === "ok") {
    const result = fundamentals.fundamentals;
    const data = result.data;
    const sourceOrigin = result.origin === "mock" ? "simulated" : "real";
    const providerSourceId = sourceIdFor(registry, "fundamentals", data.provenance.source, sourceOrigin);
    const providerContext = sourceContext(data.provenance.fetchedAt, providerSourceId, sourceOrigin, {
      currency: data.currency,
      completeness: fundamentalsCompleteness(result),
    });
    const providerCurrency = availableEvidence(
      "fundamental:reported-currency",
      "Fundamentals reporting currency",
      "verified_fact",
      data.currency,
      null,
      providerContext,
    );
    const providerSymbol = availableEvidence(
      "fundamental:reported-symbol",
      "Fundamentals provider-reported symbol",
      "verified_fact",
      data.symbol,
      null,
      providerContext,
    );
    const providerMarket = availableEvidence(
      "fundamental:reported-market",
      "Fundamentals provider-reported market",
      "verified_fact",
      data.market,
      null,
      providerContext,
    );
    fundamentalFacts.push(providerCurrency, providerSymbol, providerMarket);

    if (data.symbol !== instrument.symbol || data.market !== instrument.market.code || data.currency !== instrument.currency) {
      if (data.symbol !== instrument.symbol) {
        conflicts.push({
          id: `conflict:fundamentals-symbol:${safeIdPart(data.symbol)}`,
          kind: "context_mismatch",
          evidenceIds: ["instrument:symbol", providerSymbol.id],
          description: "The fundamentals provider returned a different instrument symbol; its financial statements and calculations were excluded.",
        });
      }
      if (data.market !== instrument.market.code) {
        conflicts.push({
          id: `conflict:fundamentals-market:${safeIdPart(data.market)}`,
          kind: "context_mismatch",
          evidenceIds: ["instrument:market", providerMarket.id],
          description: "The fundamentals provider returned a different listing market; its financial statements and calculations were excluded.",
        });
      }
      if (data.currency !== instrument.currency) {
        conflicts.push({
          id: `conflict:fundamentals-currency:${safeIdPart(data.currency)}`,
          kind: "context_mismatch",
          evidenceIds: ["instrument:currency", providerCurrency.id],
          description: "The fundamentals reporting currency differs from the instrument's trading currency; statements and calculations were excluded instead of silently mixing currencies.",
        });
      }
      fundamentalsUnavailableReason = "Provider instrument identity, market, or currency conflicts with Mint's instrument record; financial figures were excluded.";
      fundamentalFacts.push(unavailableEvidence(
        "fundamental:statements",
        "Financial statements",
        fundamentalsUnavailableReason,
        generatedAt,
        {
          currency: data.currency,
          completeness: fundamentalsCompleteness(result),
          sourceId: providerSourceId,
          origin: sourceOrigin,
        },
      ));
    } else {
      const statementResult = addFinancialStatementFacts(data, result, now, registry);
      fundamentalFacts.push(...statementResult.facts);
      if (fundamentals.calculations?.status === "ok") {
        const calculations = fundamentals.calculations;
        const calculationContextMatches = calculations.ratios.symbol === data.symbol &&
          calculations.growth.symbol === data.symbol &&
          calculations.health.symbol === data.symbol &&
          calculations.ratios.market === data.market &&
          calculations.growth.market === data.market &&
          calculations.health.market === data.market &&
          calculations.ratios.currency === data.currency &&
          calculations.growth.currency === data.currency &&
          calculations.health.currency === data.currency;
        if (!calculationContextMatches) {
          const calculationContext = sourceContext(data.provenance.fetchedAt, providerSourceId, sourceOrigin, {
            currency: data.currency,
            completeness: fundamentalsCompleteness(result),
          });
          const calculationSymbol = availableEvidence(
            "fundamental:calculation-symbol",
            "Calculation result symbol",
            "calculated_metric",
            calculations.ratios.symbol,
            null,
            calculationContext,
            [providerSymbol.id],
          );
          const calculationCurrency = availableEvidence(
            "fundamental:calculation-currency",
            "Calculation result currency",
            "calculated_metric",
            calculations.ratios.currency,
            null,
            calculationContext,
            [providerCurrency.id],
          );
          fundamentalFacts.push(calculationSymbol, calculationCurrency);
          conflicts.push({
            id: "conflict:calculation-context",
            kind: "context_mismatch",
            evidenceIds: [providerSymbol.id, calculationSymbol.id, providerCurrency.id, calculationCurrency.id],
            description: "Calculated fundamentals do not match the provider's validated instrument or currency context; the calculations were excluded.",
          });
          fundamentalsUnavailableReason = "Calculated fundamentals do not match the validated statements' identity or currency.";
          fundamentalFacts.push(unavailableMetric(
            "fundamental:calculations",
            "Financial ratios and growth metrics",
            fundamentalsUnavailableReason,
            generatedAt,
            {
              currency: data.currency,
              completeness: fundamentalsCompleteness(result),
              sourceId: providerSourceId,
              origin: sourceOrigin,
            },
          ));
          healthFacts.push(unavailableMetric(
            "health:analysis",
            "Financial health scores",
            fundamentalsUnavailableReason,
            generatedAt,
            {
              currency: data.currency,
              completeness: fundamentalsCompleteness(result),
              sourceId: providerSourceId,
              origin: sourceOrigin,
            },
          ));
        } else {
          const metrics = calculateMetricEvidence(
            result,
            calculations,
            now,
            registry,
            statementResult.statementFactIds,
          );
          fundamentalFacts.push(...metrics.facts);
          healthFacts.push(...metrics.healthFacts);
        }
      } else {
        const reason = fundamentals.calculations?.status === "error"
          ? fundamentals.calculations.reason
          : "Ratio, growth, and health calculations are unavailable.";
        fundamentalsUnavailableReason = reason;
        fundamentalFacts.push(unavailableMetric("fundamental:calculations", "Financial ratios and growth metrics", reason, generatedAt, {
          currency: data.currency,
          completeness: fundamentalsCompleteness(result),
          sourceId: providerSourceId,
          origin: sourceOrigin,
        }));
        healthFacts.push(unavailableMetric("health:analysis", "Financial health scores", reason, generatedAt, {
          currency: data.currency,
          completeness: fundamentalsCompleteness(result),
          sourceId: providerSourceId,
          origin: sourceOrigin,
        }));
      }
    }
  } else {
    fundamentalsUnavailableReason = fundamentals.fundamentals.status === "ok"
      ? "Validated financial statements are unavailable."
      : fundamentals.fundamentals.reason;
    fundamentalFacts = unavailableFundamentalsSection(generatedAt, fundamentals);
    healthFacts = [unavailableMetric(
      "health:analysis",
      "Financial health scores",
      fundamentalsUnavailableReason,
      generatedAt,
      { currency: instrument.currency, completeness: countCompleteness(0, 1) },
    )];
  }

  let newsEvidence: ResearchEvidence[] = [];
  let newsUnavailableReason = "No verified company-specific news is available for this instrument.";
  try {
    const getNews = dependencies.getNews ?? ((id: string) => listNewsForInstrument(id));
    const newsList = await getNews(parsedId.data);
    newsEvidence = addNewsEvidence(instrument, newsList.articles, generatedAt, registry, now);
  } catch {
    newsEvidence = [];
    newsUnavailableReason = "Company news could not be loaded for this report.";
  }
  if (newsEvidence.length === 0) {
    newsEvidence = [unavailableEvidence(
      "news:unavailable",
      "Company news and sentiment",
      newsUnavailableReason,
      generatedAt,
      { currency: null, completeness: countCompleteness(0, 1) },
    )];
  }
  const riskOpportunityReason = "AI risk and opportunity interpretations are not generated by the aggregation engine.";
  const conclusion = makeUnavailableConclusion(generatedAt);
  const report: Omit<StockResearchReport, "dataQuality"> = {
    schemaVersion: 1,
    reportId: `research:${instrument.id}:${generatedAt.replace(/[^0-9]/g, "").slice(0, 17)}`,
    generatedAt,
    instrument: {
      id: instrument.id,
      symbol: instrument.symbol,
      name: instrument.name,
      type: instrument.type,
      market: instrument.market.code,
      currency: instrument.currency,
    },
    provenance: { origin: "unavailable" },
    sources: registry.sources,
    sections: {
      companyOverview: makeSection(companyFacts, "Instrument metadata is unavailable."),
      technicalAnalysis: makeSection(market.facts, technical.error ?? "Market history is unavailable."),
      fundamentalAnalysis: makeSection(fundamentalFacts, fundamentalsUnavailableReason),
      financialHealth: makeSection(healthFacts, fundamentalsUnavailableReason),
      newsAndSentiment: makeSection(newsEvidence, newsUnavailableReason),
      risksAndOpportunities: {
        status: "unavailable",
        items: [],
        unavailableReason: riskOpportunityReason,
      },
    },
    overallConclusion: conclusion,
  };
  const provisional = { ...report, provenance: { origin: "unavailable" as ResearchOrigin } } as StockResearchReport;
  provisional.provenance.origin = deriveResearchReportOrigin(provisional);
  const completeReport: StockResearchReport = {
    ...provisional,
    dataQuality: dataQualityFor(provisional, conflicts),
  };

  const validation = validateResearchReport(completeReport);
  if (!validation.valid) {
    throw new HttpError(500, "INVALID_RESPONSE", "Research data could not be validated for aggregation.");
  }
  return validation.report;
}
