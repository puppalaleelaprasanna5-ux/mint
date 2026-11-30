import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { z } from "zod";
import {
  instrumentNewsArticleSchema,
  instrumentNewsEventsSchema,
  instrumentNewsListQuerySchema,
  instrumentNewsListSchema,
  instrumentNewsRefreshInputSchema,
  type InstrumentNewsArticle,
  type InstrumentNewsEvents,
  type InstrumentNewsList,
} from "@/lib/news/api-schema";
import {
  newsSearchRequestSchema,
  type NewsArticle,
  type NewsSearchRequest,
} from "@/lib/news/schema";
import { NEWS_SENTIMENTS, newsSentimentAIResponseSchema } from "@/lib/ai/news-sentiment-schema";
import { newsFinancialEventSchema } from "@/lib/ai/news-events-schema";
import { regionSchema } from "@/lib/validation";
import { canonicalizeNewsUrl, deduplicateNewsArticles, newsArticleFingerprint } from "@/server/news/dedupe";
import { matchNewsArticleToInstruments, type NewsArticleInstrumentMatch, type NewsMatchClassification, type NewsMatchEvidence, type NewsMatchingInstrument } from "@/server/news/matching";
import {
  NewsProviderError,
  validateNewsProviderArticles,
  type NewsProvider,
  type NewsProviderStatus,
} from "@/server/news/provider";
import { createNewsProvider } from "@/server/news/registry";
import { createAIProvider } from "@/server/ai/registry";
import { analyzeNewsSentiment, type NewsSentimentAnalysisResult } from "@/server/ai/news-sentiment";
import { detectNewsFinancialEvents, type NewsFinancialEventsResult } from "@/server/ai/news-financial-events";
import type { AIProvider } from "@/server/ai/types";
import { badRequest, HttpError, notFound } from "@/server/http";
import type { Db } from "@/server/prisma-factory";
import { mintInstrumentIdSchema } from "./fundamentals-analysis";

const VERIFIED_MATCHES = new Set<NewsMatchClassification>(["exact-name", "exact-symbol", "alias-match"]);
const SUCCESSFUL_SENTIMENT = new Set(["ok", "insufficient-evidence"]);
const SUCCESSFUL_EVENTS = new Set(["events-detected", "no-significant-event", "insufficient-evidence"]);
const FRESHNESS_WINDOW_MS = 24 * 60 * 60 * 1000;
const PROVIDER_TIMEOUT_MS = 15_000;

const evidenceArraySchema = z.array(z.object({
  type: z.enum(["exact-name", "exact-symbol", "alias-match", "search-matched"]),
  term: z.string().min(1).max(200),
}).strict());
const classificationSchema = z.enum([
  "exact-name", "exact-symbol", "alias-match", "search-matched", "unmatched", "ambiguous",
]);
const regionListSchema = z.array(regionSchema).max(2);
const storedEventsSchema = z.array(newsFinancialEventSchema).max(8);
const sentimentStatusSchema = z.enum([
  "pending", "ok", "insufficient-evidence", "not-analyzed", "disabled", "error",
]);
const eventStatusSchema = z.enum([
  "pending",
  "events-detected",
  "no-significant-event",
  "insufficient-evidence",
  "not-analyzed",
  "disabled",
  "error",
]);

type NewsArticleInstrumentWithContent = Prisma.NewsArticleInstrumentGetPayload<{
  include: { article: true; analysis: true; instrument: { include: { market: true } } };
}>;

interface SentimentPatch {
  sentimentStatus: string;
  sentimentLabel: string | null;
  sentimentConfidence: number | null;
  sentimentJson: string | null;
  sentimentProvider: string | null;
  sentimentIsMock: boolean | null;
  sentimentGeneratedAt: Date | null;
}

interface EventPatch {
  eventStatus: string;
  eventsJson: string | null;
  eventProvider: string | null;
  eventIsMock: boolean | null;
  eventGeneratedAt: Date | null;
}

export interface NewsServiceDependencies {
  db?: Db;
  createNewsProvider?: typeof createNewsProvider;
  createAIProvider?: typeof createAIProvider;
  analyzeSentiment?: typeof analyzeNewsSentiment;
  detectEvents?: typeof detectNewsFinancialEvents;
  now?: () => Date;
  providerTimeoutMs?: number;
}

export type NewsListFilters = {
  from?: string;
  to?: string;
  sentiment?: "positive" | "negative" | "neutral" | "mixed";
  limit?: number;
};

export type NewsRefreshInput = {
  from?: string;
  to?: string;
  limit?: number;
};

export interface NewsRefreshResult {
  provider: NewsProviderStatus;
  articlesFetched: number;
  relationshipsUpdated: number;
  refreshedAt: string;
  news: InstrumentNewsList;
}

const refreshesInFlight = new Map<string, Promise<NewsRefreshResult>>();
const analysesInFlight = new Map<string, Promise<void>>();

async function getDatabase(injected?: Db): Promise<Db> {
  if (injected) return injected;
  const { db } = await import("@/server/db");
  return db;
}

function validateInstrumentId(instrumentId: string): string {
  const parsed = mintInstrumentIdSchema.safeParse(instrumentId);
  if (!parsed.success) throw badRequest("A valid Mint instrument identifier is required.");
  return parsed.data;
}

function parseFilters(input: NewsListFilters): Required<Pick<NewsListFilters, "limit">> & NewsListFilters {
  const parsed = instrumentNewsListQuerySchema.safeParse(input);
  if (!parsed.success) throw badRequest("News filters are invalid.", parsed.error.issues);
  return parsed.data;
}

function parseRefreshInput(input: NewsRefreshInput): Required<Pick<NewsRefreshInput, "limit">> & NewsRefreshInput {
  const parsed = instrumentNewsRefreshInputSchema.safeParse(input);
  if (!parsed.success) throw badRequest("News refresh options are invalid.", parsed.error.issues);
  return parsed.data;
}

function dateFilter(filters: { from?: string; to?: string }): Prisma.DateTimeNullableFilter {
  const range: Prisma.DateTimeNullableFilter = {};
  if (filters.from) range.gte = new Date(`${filters.from}T00:00:00.000Z`);
  if (filters.to) {
    const exclusiveEnd = new Date(`${filters.to}T00:00:00.000Z`);
    exclusiveEnd.setUTCDate(exclusiveEnd.getUTCDate() + 1);
    range.lt = exclusiveEnd;
  }
  return range;
}

function makeNewsWhere(instrumentId: string, filters: NewsListFilters): Prisma.NewsArticleInstrumentWhereInput {
  return {
    instrumentId,
    ...(filters.sentiment ? { analysis: { is: { sentimentLabel: filters.sentiment } } } : {}),
    ...((filters.from || filters.to)
      ? { article: { publishedAt: dateFilter(filters) } }
      : {}),
  };
}

function parseJson(value: string | null, label: string): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new HttpError(500, "INVALID_STORED_NEWS", `Stored ${label} data failed validation.`);
  }
}

function articleContains(text: string, phrase: string): boolean {
  return text.normalize("NFKC").toLowerCase().includes(phrase.normalize("NFKC").toLowerCase());
}

function parseRegions(json: string | null, legacyRegion: string | null): ("IN" | "US")[] {
  const raw = json === null ? (legacyRegion ? [legacyRegion] : []) : parseJson(json, "article region");
  const parsed = regionListSchema.safeParse(raw);
  if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) {
    throw new HttpError(500, "INVALID_STORED_NEWS", "Stored article region data failed validation.");
  }
  return parsed.data;
}

function parseEvidence(json: string | null): NewsMatchEvidence[] {
  if (json === null) return [];
  const parsed = evidenceArraySchema.safeParse(parseJson(json, "matching evidence"));
  if (!parsed.success) throw new HttpError(500, "INVALID_STORED_NEWS", "Stored matching evidence failed validation.");
  return parsed.data;
}

function parseClassification(value: string | null): NewsMatchClassification {
  const parsed = classificationSchema.safeParse(value);
  if (!parsed.success) {
    if (value === null) return "unmatched";
    throw new HttpError(500, "INVALID_STORED_NEWS", "Stored matching classification failed validation.");
  }
  return parsed.data;
}

function parseSentiment(row: {
  sentimentStatus: string;
  sentimentLabel: string | null;
  sentimentConfidence: number | null;
  sentimentJson: string | null;
  sentimentProvider: string | null;
  sentimentIsMock: boolean | null;
  sentimentGeneratedAt: Date | null;
} | null, classification: NewsMatchClassification, articleText: string): InstrumentNewsArticle["sentiment"] {
  if (!row) {
    return {
      status: "pending",
      label: null,
      confidence: null,
      interpretation: null,
      provider: null,
      isMock: null,
      generatedAt: null,
    };
  }

  const interpretationRaw = parseJson(row.sentimentJson, "sentiment analysis");
  const parsedInterpretation = interpretationRaw === null
    ? null
    : newsSentimentAIResponseSchema.safeParse(interpretationRaw);
  if (parsedInterpretation !== null && !parsedInterpretation.success) {
    throw new HttpError(500, "INVALID_STORED_NEWS", "Stored sentiment analysis failed validation.");
  }
  const interpretation = parsedInterpretation && parsedInterpretation.success ? parsedInterpretation.data : null;
  if (interpretation?.status === "analyzed" &&
    interpretation.supportingPhrases.some((phrase) => !articleContains(articleText, phrase))) {
    throw new HttpError(500, "INVALID_STORED_NEWS", "Stored sentiment evidence is not present in the article text.");
  }
  const eligible = VERIFIED_MATCHES.has(classification);
  const parsedStatus = sentimentStatusSchema.safeParse(row.sentimentStatus);
  if (!parsedStatus.success) {
    throw new HttpError(500, "INVALID_STORED_NEWS", "Stored sentiment status failed validation.");
  }
  const parsedLabel = z.enum(NEWS_SENTIMENTS).nullable().safeParse(row.sentimentLabel);
  if (!parsedLabel.success) {
    throw new HttpError(500, "INVALID_STORED_NEWS", "Stored sentiment label failed validation.");
  }
  const storedLabel = parsedLabel.data;
  const status = eligible ? parsedStatus.data : "not-analyzed";
  const label = eligible ? storedLabel : null;
  const confidence = eligible ? row.sentimentConfidence : null;
  if ((interpretation?.status === "analyzed" &&
      (row.sentimentLabel !== interpretation.sentiment || row.sentimentConfidence !== interpretation.confidence)) ||
    (interpretation?.status === "insufficient-evidence" &&
      (row.sentimentLabel !== null || row.sentimentConfidence !== null)) ||
    ((row.sentimentLabel !== null || row.sentimentConfidence !== null) && interpretation?.status !== "analyzed") ||
    (row.sentimentStatus === "ok" && interpretation?.status !== "analyzed")) {
    throw new HttpError(500, "INVALID_STORED_NEWS", "Stored sentiment values did not match their interpretation.");
  }

  return {
    status,
    label,
    confidence,
    interpretation: eligible ? interpretation : null,
    provider: eligible ? row.sentimentProvider : null,
    isMock: eligible ? row.sentimentIsMock : null,
    generatedAt: eligible ? row.sentimentGeneratedAt?.toISOString() ?? null : null,
  };
}

function parseEvents(row: {
  eventStatus: string;
  eventsJson: string | null;
  eventProvider: string | null;
  eventIsMock: boolean | null;
  eventGeneratedAt: Date | null;
} | null,
classification: NewsMatchClassification,
articleText: string,
instrument: NewsMatchingInstrument): InstrumentNewsArticle["financialEvents"] {
  const eligible = VERIFIED_MATCHES.has(classification);
  if (!row) {
    return {
      status: "pending",
      events: [],
      provider: null,
      isMock: null,
      generatedAt: null,
    };
  }

  const parsedStatus = eventStatusSchema.safeParse(row.eventStatus);
  if (!parsedStatus.success) {
    throw new HttpError(500, "INVALID_STORED_NEWS", "Stored financial event status failed validation.");
  }
  const rawEvents = parseJson(row.eventsJson, "financial events");
  const parsedEvents = rawEvents === null
    ? { success: true as const, data: [] }
    : storedEventsSchema.safeParse(rawEvents);
  if (!parsedEvents.success) throw new HttpError(500, "INVALID_STORED_NEWS", "Stored financial events failed validation.");
  if ((parsedStatus.data === "events-detected") !== (parsedEvents.data.length > 0)) {
    throw new HttpError(500, "INVALID_STORED_NEWS", "Stored financial event status did not match its event data.");
  }
  for (const event of parsedEvents.data) {
    if (event.supportingPhrases.some((phrase) => !articleContains(articleText, phrase)) ||
      (event.eventDate !== null && !event.supportingPhrases.some((phrase) =>
        new RegExp(`(?:^|[^0-9])${event.eventDate}(?:$|[^0-9])`).test(phrase),
      )) ||
      event.affectedInstrument.instrumentId !== instrument.instrumentId ||
      event.affectedInstrument.symbol !== instrument.symbol ||
      event.affectedInstrument.market !== instrument.market ||
      event.affectedInstrument.region !== instrument.region) {
      throw new HttpError(500, "INVALID_STORED_NEWS", "Stored financial event evidence or instrument failed validation.");
    }
  }

  return {
    status: eligible ? parsedStatus.data : "not-analyzed",
    events: eligible ? parsedEvents.data : [],
    provider: eligible ? row.eventProvider : null,
    isMock: eligible ? row.eventIsMock : null,
    generatedAt: eligible ? row.eventGeneratedAt?.toISOString() ?? null : null,
  };
}

function toRegion(value: string): "IN" | "US" {
  const parsed = regionSchema.safeParse(value);
  if (!parsed.success) throw new HttpError(500, "INVALID_STORED_NEWS", "Stored instrument region failed validation.");
  return parsed.data;
}

async function mapArticleRows(
  database: Db,
  rows: NewsArticleInstrumentWithContent[],
  now: Date,
): Promise<InstrumentNewsArticle[]> {
  if (rows.length === 0) return [];
  const articleIds = [...new Set(rows.map((row) => row.articleId))];
  const allLinks = await database.newsArticleInstrument.findMany({
    where: { articleId: { in: articleIds } },
    include: { instrument: { include: { market: true } } },
  });
  const linksByArticle = new Map<string, typeof allLinks>();
  for (const link of allLinks) {
    const links = linksByArticle.get(link.articleId) ?? [];
    links.push(link);
    linksByArticle.set(link.articleId, links);
  }

  return rows.map((row) => {
    const article = row.article;
    const classification = parseClassification(row.classification);
    const mappedInstrument = matchingInstrument(row.instrument);
    const articleText = `${article.title}\n${article.summary ?? ""}`;
    const ageMs = Math.max(0, now.getTime() - article.lastFetchedAt.getTime());
    const origin = article.origin === "real" || article.origin === "mock" ? article.origin : "unknown";
    const dto = {
      id: article.id,
      title: article.title,
      summary: article.summary,
      publisher: { name: article.publisher, url: article.publisherUrl },
      originalUrl: article.url,
      author: article.author,
      publishedAt: article.publishedAt?.toISOString() ?? null,
      updatedAt: article.updatedAt?.toISOString() ?? null,
      regions: parseRegions(article.regionsJson, article.region),
      language: article.language,
      provenance: {
        providerId: article.source,
        origin,
        retrievedAt: article.fetchedAt.toISOString(),
      },
      freshness: {
        status: ageMs <= FRESHNESS_WINDOW_MS ? "fresh" : "stale",
        ageMs,
      },
      matching: {
        classification,
        evidence: parseEvidence(row.evidenceJson),
      },
      relatedInstruments: (linksByArticle.get(article.id) ?? []).map((link) => ({
        id: link.instrument.id,
        symbol: link.instrument.symbol,
        name: link.instrument.name,
        market: link.instrument.market.code,
        region: toRegion(link.instrument.market.region),
        classification: parseClassification(link.classification),
      })),
      sentiment: parseSentiment(row.analysis, classification, articleText),
      financialEvents: parseEvents(row.analysis, classification, articleText, mappedInstrument),
    };
    const parsed = instrumentNewsArticleSchema.safeParse(dto);
    if (!parsed.success) {
      throw new HttpError(500, "INVALID_STORED_NEWS", "A stored news article failed validation.");
    }
    return parsed.data;
  });
}

export async function listNewsForInstrument(
  instrumentId: string,
  filters: NewsListFilters = {},
  dependencies: NewsServiceDependencies = {},
): Promise<InstrumentNewsList> {
  const validInstrumentId = validateInstrumentId(instrumentId);
  const validFilters = parseFilters(filters);
  const database = await getDatabase(dependencies.db);
  const instrument = await database.instrument.findUnique({ where: { id: validInstrumentId }, select: { id: true } });
  if (!instrument) throw notFound("Instrument");

  const where = makeNewsWhere(validInstrumentId, validFilters);
  const [total, rows] = await Promise.all([
    database.newsArticleInstrument.count({ where }),
    database.newsArticleInstrument.findMany({
      where,
      include: { article: true, analysis: true, instrument: { include: { market: true } } },
      orderBy: [{ article: { publishedAt: "desc" } }, { articleId: "asc" }],
      take: validFilters.limit,
    }),
  ]);
  const articles = await mapArticleRows(database, rows, (dependencies.now ?? (() => new Date()))());
  const parsed = instrumentNewsListSchema.safeParse({
    instrumentId: validInstrumentId,
    articles,
    total,
  });
  if (!parsed.success) throw new HttpError(500, "INVALID_STORED_NEWS", "Stored news results failed validation.");
  return parsed.data;
}

function eventResultForArticle(
  article: InstrumentNewsArticle,
): InstrumentNewsEvents["events"][number] | null {
  if (article.matching.classification === "unmatched" ||
    article.matching.classification === "ambiguous" ||
    article.matching.classification === "search-matched" ||
    article.financialEvents.status !== "events-detected" ||
    article.financialEvents.events.length === 0) return null;
  return {
    articleId: article.id,
    title: article.title,
    publisher: article.publisher.name,
    originalUrl: article.originalUrl,
    publishedAt: article.publishedAt,
    provenance: article.provenance,
    matching: article.matching,
    analysisStatus: article.financialEvents.status,
    events: article.financialEvents.events,
    provider: article.financialEvents.provider,
    isMock: article.financialEvents.isMock,
    generatedAt: article.financialEvents.generatedAt,
  };
}

export async function listNewsEventsForInstrument(
  instrumentId: string,
  filters: NewsListFilters = {},
  dependencies: NewsServiceDependencies = {},
): Promise<InstrumentNewsEvents> {
  const validInstrumentId = validateInstrumentId(instrumentId);
  const validFilters = parseFilters(filters);
  const database = await getDatabase(dependencies.db);
  const instrument = await database.instrument.findUnique({ where: { id: validInstrumentId }, select: { id: true } });
  if (!instrument) throw notFound("Instrument");

  const where: Prisma.NewsArticleInstrumentWhereInput = {
    instrumentId: validInstrumentId,
    classification: { in: [...VERIFIED_MATCHES] },
    analysis: {
      is: {
        eventStatus: "events-detected",
        ...(validFilters.sentiment ? { sentimentLabel: validFilters.sentiment } : {}),
      },
    },
    ...((validFilters.from || validFilters.to)
      ? { article: { publishedAt: dateFilter(validFilters) } }
      : {}),
  };
  const rows = await database.newsArticleInstrument.findMany({
    where,
    include: { article: true, analysis: true, instrument: { include: { market: true } } },
    orderBy: [{ article: { publishedAt: "desc" } }, { articleId: "asc" }],
    take: validFilters.limit,
  });
  const articles = await mapArticleRows(database, rows, (dependencies.now ?? (() => new Date()))());
  const parsed = instrumentNewsEventsSchema.safeParse({
    instrumentId: validInstrumentId,
    events: articles
      .map(eventResultForArticle)
      .filter((event): event is NonNullable<typeof event> => event !== null),
  });
  if (!parsed.success) throw new HttpError(500, "INVALID_STORED_NEWS", "Stored news event results failed validation.");
  return parsed.data;
}

function mergeRegions(existing: string | null, legacyRegion: string | null, incoming: readonly string[]): string {
  const stored = parseRegions(existing, legacyRegion);
  const regions = [...new Set([...stored, ...incoming])];
  if (regions.length > 2) throw new HttpError(502, "INVALID_NEWS_ARTICLE", "Article regions exceeded supported markets.");
  return JSON.stringify(regions);
}

async function findExistingArticle(
  database: Db,
  canonicalUrl: string,
  fingerprint: string,
  originalUrl: string,
) {
  return await database.newsArticle.findUnique({ where: { canonicalUrl } }) ??
    await database.newsArticle.findUnique({ where: { fingerprint } }) ??
    await database.newsArticle.findUnique({ where: { url: originalUrl } });
}

async function persistArticle(database: Db, article: NewsArticle) {
  const canonicalUrl = canonicalizeNewsUrl(article.originalUrl);
  const fingerprint = newsArticleFingerprint(article);
  const retrievedAt = new Date(article.provenance.retrievedAt);
  const existing = await findExistingArticle(database, canonicalUrl, fingerprint, article.originalUrl);

  if (existing) {
    const sameContent = existing.title === article.title &&
      existing.summary === article.summary &&
      (existing.publishedAt?.toISOString() ?? null) === article.publishedAt;
    const data: Prisma.NewsArticleUpdateInput = {
      lastFetchedAt: retrievedAt > existing.lastFetchedAt ? retrievedAt : existing.lastFetchedAt,
      regionsJson: mergeRegions(existing.regionsJson, existing.region, article.regions),
      ...(existing.canonicalUrl ? {} : { canonicalUrl }),
      ...(existing.fingerprint || !sameContent ? {} : { fingerprint }),
    };
    try {
      return await database.newsArticle.update({ where: { id: existing.id }, data });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const duplicate = await findExistingArticle(database, canonicalUrl, fingerprint, article.originalUrl);
        if (duplicate) return duplicate;
      }
      throw error;
    }
  }

  try {
    return await database.newsArticle.create({
      data: {
        url: article.originalUrl,
        canonicalUrl,
        fingerprint,
        title: article.title,
        summary: article.summary,
        publisher: article.publisher.name,
        publisherUrl: article.publisher.url,
        author: article.author,
        source: article.provenance.providerId,
        origin: article.provenance.origin,
        region: article.regions[0],
        regionsJson: JSON.stringify(article.regions),
        publishedAt: article.publishedAt ? new Date(article.publishedAt) : null,
        updatedAt: article.updatedAt ? new Date(article.updatedAt) : null,
        language: article.language,
        fetchedAt: retrievedAt,
        lastFetchedAt: retrievedAt,
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const duplicate = await findExistingArticle(database, canonicalUrl, fingerprint, article.originalUrl);
      if (duplicate) return duplicate;
    }
    throw error;
  }
}

function matchPriority(value: NewsMatchClassification | null): number {
  switch (value) {
    case "ambiguous": return 4;
    case "exact-name":
    case "exact-symbol":
    case "alias-match": return 3;
    case "search-matched": return 2;
    case "unmatched":
    case null: return 1;
  }
}

function combineEvidence(existing: NewsMatchEvidence[], incoming: NewsMatchEvidence[]): NewsMatchEvidence[] {
  const seen = new Set<string>();
  return [...existing, ...incoming].filter((item) => {
    const key = `${item.type}|${item.term.normalize("NFKC").toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function persistMatch(
  database: Db,
  articleId: string,
  match: NewsArticleInstrumentMatch,
): Promise<NewsArticleInstrumentMatch> {
  const instrumentId = match.instrument.instrumentId;
  if (!instrumentId) throw new HttpError(500, "NEWS_PERSISTENCE_FAILED", "A matched article has no Mint instrument identifier.");
  const existing = await database.newsArticleInstrument.findUnique({
    where: { articleId_instrumentId: { articleId, instrumentId } },
  });
  const existingClassification = existing ? parseClassification(existing.classification) : null;
  const existingEvidence = existing ? parseEvidence(existing.evidenceJson) : [];
  const classification = existingClassification !== null &&
    matchPriority(existingClassification) > matchPriority(match.classification)
    ? existingClassification
    : match.classification;
  const evidence = combineEvidence(existingEvidence, match.evidence);
  await database.newsArticleInstrument.upsert({
    where: { articleId_instrumentId: { articleId, instrumentId } },
    create: {
      articleId,
      instrumentId,
      classification,
      evidenceJson: JSON.stringify(evidence),
    },
    update: {
      classification,
      evidenceJson: JSON.stringify(evidence),
    },
  });
  return { ...match, classification, evidence };
}

function sentimentFields(result: NewsSentimentAnalysisResult): SentimentPatch {
  let interpretation: unknown = null;
  if (result.interpretation) {
    const { kind, ...content } = result.interpretation;
    void kind;
    const parsed = newsSentimentAIResponseSchema.safeParse(content);
    if (!parsed.success) throw new HttpError(502, "INVALID_SENTIMENT_RESULT", "Sentiment analysis failed validation.");
    interpretation = parsed.data;
  }
  const parsedInterpretation = interpretation === null
    ? null
    : newsSentimentAIResponseSchema.parse(interpretation);
  return {
    sentimentStatus: result.status,
    sentimentLabel: parsedInterpretation?.status === "analyzed" ? parsedInterpretation.sentiment : null,
    sentimentConfidence: parsedInterpretation?.status === "analyzed" ? parsedInterpretation.confidence : null,
    sentimentJson: parsedInterpretation ? JSON.stringify(parsedInterpretation) : null,
    sentimentProvider: "provider" in result ? result.provider : null,
    sentimentIsMock: "isMock" in result ? result.isMock : null,
    sentimentGeneratedAt: "generatedAt" in result && result.generatedAt ? new Date(result.generatedAt) : null,
  };
}

function eventFields(result: NewsFinancialEventsResult): EventPatch {
  const events = result.status === "events-detected" ? result.events : [];
  const parsedEvents = events.map((event) => {
    const parsed = newsFinancialEventSchema.safeParse(event);
    if (!parsed.success) throw new HttpError(502, "INVALID_EVENT_RESULT", "Financial event analysis failed validation.");
    return parsed.data;
  });
  return {
    eventStatus: result.status,
    eventsJson: parsedEvents.length > 0 ? JSON.stringify(parsedEvents) : null,
    eventProvider: "provider" in result ? result.provider : null,
    eventIsMock: "isMock" in result ? result.isMock : null,
    eventGeneratedAt: "generatedAt" in result && result.generatedAt ? new Date(result.generatedAt) : null,
  };
}

function sentimentFailure(match: NewsArticleInstrumentMatch, provider: AIProvider | null): NewsSentimentAnalysisResult {
  return {
    article: match.article,
    instrument: match.instrument,
    matchingClassification: match.classification,
    status: "error",
    interpretation: null,
    code: "PROVIDER_ERROR",
    reason: "Sentiment analysis failed unexpectedly.",
    provider: provider?.name ?? "AI provider",
  };
}

function eventsFailure(match: NewsArticleInstrumentMatch, provider: AIProvider | null): NewsFinancialEventsResult {
  return {
    article: match.article,
    instrument: match.instrument,
    matchingClassification: match.classification,
    status: "error",
    code: "PROVIDER_ERROR",
    reason: "Financial event analysis failed unexpectedly.",
    provider: provider?.name ?? "AI provider",
  };
}

async function singleFlightAnalysis(
  key: string,
  work: () => Promise<void>,
): Promise<void> {
  const active = analysesInFlight.get(key);
  if (active) return active;
  const pending = work().finally(() => {
    if (analysesInFlight.get(key) === pending) analysesInFlight.delete(key);
  });
  analysesInFlight.set(key, pending);
  return pending;
}

async function persistAnalysis(
  database: Db,
  articleId: string,
  match: NewsArticleInstrumentMatch,
  aiProvider: AIProvider | null,
  dependencies: NewsServiceDependencies,
): Promise<void> {
  const instrumentId = match.instrument.instrumentId;
  if (!instrumentId) throw new HttpError(500, "NEWS_PERSISTENCE_FAILED", "A matched article has no Mint instrument identifier.");

  await singleFlightAnalysis(`${articleId}:${instrumentId}`, async () => {
    const where = { articleId_instrumentId: { articleId, instrumentId } };
    const existing = await database.newsArticleAnalysis.findUnique({ where });
    const eligible = VERIFIED_MATCHES.has(match.classification);

    if (!eligible) {
      if (!existing) {
        await database.newsArticleAnalysis.create({
          data: {
            articleId,
            instrumentId,
            sentimentStatus: "not-analyzed",
            eventStatus: "not-analyzed",
          },
        });
      }
      return;
    }

    const needSentiment = !existing || !SUCCESSFUL_SENTIMENT.has(existing.sentimentStatus);
    const needEvents = !existing || !SUCCESSFUL_EVENTS.has(existing.eventStatus);
    if (!needSentiment && !needEvents) return;

    const now = dependencies.now ? { now: dependencies.now } : {};
    const [sentiment, events] = await Promise.all([
      needSentiment
        ? Promise.resolve().then(() =>
          (dependencies.analyzeSentiment ?? analyzeNewsSentiment)(aiProvider, match, now),
        ).catch(() => sentimentFailure(match, aiProvider))
        : Promise.resolve(null),
      needEvents
        ? Promise.resolve().then(() =>
          (dependencies.detectEvents ?? detectNewsFinancialEvents)(aiProvider, match, now),
        ).catch(() => eventsFailure(match, aiProvider))
        : Promise.resolve(null),
    ]);

    const sentimentPatch = sentiment ? sentimentFields(sentiment) : null;
    const eventPatch = events ? eventFields(events) : null;
    const createData: Prisma.NewsArticleAnalysisUncheckedCreateInput = {
      articleId,
      instrumentId,
      sentimentStatus: "not-analyzed",
      eventStatus: "not-analyzed",
      ...(sentimentPatch ?? {}),
      ...(eventPatch ?? {}),
    };
    const updateData: Prisma.NewsArticleAnalysisUncheckedUpdateInput = {
      ...(sentimentPatch ?? {}),
      ...(eventPatch ?? {}),
    };
    await database.newsArticleAnalysis.upsert({
      where,
      create: createData,
      update: updateData,
    });
  });
}

function providerFailure(error: unknown): never {
  if (!(error instanceof NewsProviderError)) throw error;
  switch (error.kind) {
    case "RATE_LIMITED":
      throw new HttpError(429, "NEWS_RATE_LIMITED", "The news provider is rate-limited. Try again later.");
    case "TIMEOUT":
      throw new HttpError(504, "NEWS_PROVIDER_TIMEOUT", "The news provider did not respond in time.");
    case "UNAUTHORIZED":
    case "NOT_CONFIGURED":
      throw new HttpError(503, "NEWS_PROVIDER_UNAVAILABLE", "The configured news provider is unavailable.");
    case "INVALID_RESPONSE":
      throw new HttpError(502, "NEWS_PROVIDER_INVALID_RESPONSE", "The news provider returned invalid data.");
    case "INVALID_REQUEST":
      throw new HttpError(400, "BAD_REQUEST", "The news provider cannot process this market request.");
    case "ABORTED":
    case "NETWORK":
    case "PROVIDER_ERROR":
      throw new HttpError(503, "NEWS_PROVIDER_UNAVAILABLE", "The news provider could not be reached.");
  }
}

function timeoutProviderFetch(
  provider: NewsProvider,
  request: NewsSearchRequest,
  timeoutMs: number,
): Promise<NewsArticle[]> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new NewsProviderError(provider.id, "TIMEOUT", "News request timed out."));
    }, timeoutMs);
  });
  return Promise.race([
    Promise.resolve().then(() => provider.fetchArticles(request, { signal: controller.signal })),
    timeout,
  ]).finally(() => clearTimeout(timer));
}

function matchingInstrument(instrument: {
  id: string;
  symbol: string;
  name: string;
  market: { code: string; region: string };
}): NewsMatchingInstrument {
  return {
    instrumentId: instrument.id,
    symbol: instrument.symbol,
    companyName: instrument.name,
    market: instrument.market.code,
    region: toRegion(instrument.market.region),
  };
}

async function refreshNews(
  instrumentId: string,
  input: NewsRefreshInput,
  dependencies: NewsServiceDependencies,
): Promise<NewsRefreshResult> {
  const database = await getDatabase(dependencies.db);
  const instrument = await database.instrument.findUnique({
    where: { id: instrumentId },
    include: { market: true },
  });
  if (!instrument) throw notFound("Instrument");

  const target = matchingInstrument(instrument);
  const request = newsSearchRequestSchema.parse({
    regions: [target.region],
    instruments: [target],
    publishedAfter: input.from ? `${input.from}T00:00:00.000Z` : null,
    publishedBefore: input.to ? `${input.to}T23:59:59.999Z` : null,
    limit: input.limit,
  });
  const { provider, status } = (dependencies.createNewsProvider ?? createNewsProvider)();
  if (!provider) throw new HttpError(503, "NEWS_DISABLED", "News fetching is not enabled.");
  if (!provider.supports(request)) {
    throw new HttpError(503, "NEWS_PROVIDER_UNAVAILABLE", "The configured news provider does not support this market.");
  }

  let articles: NewsArticle[];
  try {
    const raw = await timeoutProviderFetch(
      provider,
      request,
      dependencies.providerTimeoutMs ?? PROVIDER_TIMEOUT_MS,
    );
    articles = validateNewsProviderArticles(provider, raw);
  } catch (error) {
    providerFailure(error);
  }

  const candidates = await database.instrument.findMany({
    where: { market: { region: target.region } },
    include: { market: true },
  });
  const instruments = candidates.map(matchingInstrument);
  const aiProvider = (dependencies.createAIProvider ?? createAIProvider)().provider;
  let relationshipsUpdated = 0;

  for (const article of deduplicateNewsArticles(articles)) {
    const matches = matchNewsArticleToInstruments(article, instruments)
      .filter((match) => match.classification !== "unmatched");
    if (matches.length === 0) continue;

    const persistedArticle = await persistArticle(database, article);
    for (const match of matches) {
      const persistedMatch = await persistMatch(database, persistedArticle.id, match);
      await persistAnalysis(database, persistedArticle.id, persistedMatch, aiProvider, dependencies);
      relationshipsUpdated += 1;
    }
  }

  const refreshedAt = (dependencies.now ?? (() => new Date()))().toISOString();
  const news = await listNewsForInstrument(instrumentId, input, dependencies);
  return {
    provider: status,
    articlesFetched: articles.length,
    relationshipsUpdated,
    refreshedAt,
    news,
  };
}

export async function refreshNewsForInstrument(
  instrumentId: string,
  input: NewsRefreshInput = {},
  dependencies: NewsServiceDependencies = {},
): Promise<NewsRefreshResult> {
  const validInstrumentId = validateInstrumentId(instrumentId);
  const validInput = parseRefreshInput(input);
  const key = `${validInstrumentId}|${validInput.from ?? ""}|${validInput.to ?? ""}|${validInput.limit}`;
  const active = refreshesInFlight.get(key);
  if (active) return active;

  const pending = refreshNews(validInstrumentId, validInput, dependencies).finally(() => {
    if (refreshesInFlight.get(key) === pending) refreshesInFlight.delete(key);
  });
  refreshesInFlight.set(key, pending);
  return pending;
}
