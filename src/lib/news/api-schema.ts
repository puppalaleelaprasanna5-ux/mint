import { z } from "zod";
import { NEWS_SENTIMENTS, newsSentimentAIResponseSchema } from "@/lib/ai/news-sentiment-schema";
import { newsFinancialEventSchema } from "@/lib/ai/news-events-schema";
import { regionSchema } from "@/lib/validation";

export const NEWS_MATCH_CLASSIFICATIONS = [
  "exact-name",
  "exact-symbol",
  "alias-match",
  "search-matched",
  "unmatched",
  "ambiguous",
] as const;

const timestampSchema = z.string().datetime({ offset: true });
const httpUrlSchema = z.string().url().refine((value) => {
  const url = new URL(value);
  return (url.protocol === "http:" || url.protocol === "https:") &&
    url.username.length === 0 &&
    url.password.length === 0;
}, "URL must be HTTP(S) and must not contain credentials");
const calendarDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, "Date must be a real calendar date.");
const matchEvidenceSchema = z.object({
  type: z.enum(["exact-name", "exact-symbol", "alias-match", "search-matched"]),
  term: z.string().min(1).max(200),
}).strict();

const relatedInstrumentSchema = z.object({
  id: z.string().min(1),
  symbol: z.string().min(1),
  name: z.string().min(1),
  market: z.string().min(1),
  region: regionSchema,
  classification: z.enum(NEWS_MATCH_CLASSIFICATIONS),
}).strict();

const dateRange = {
  from: calendarDateSchema.optional(),
  to: calendarDateSchema.optional(),
};

function validateDateRange(
  value: { from?: string; to?: string },
  context: z.RefinementCtx,
): void {
  if (value.from && value.to && value.from > value.to) {
    context.addIssue({ code: "custom", path: ["from"], message: "from must be on or before to." });
  }
}

export const instrumentNewsListQuerySchema = z.object({
  ...dateRange,
  sentiment: z.enum(NEWS_SENTIMENTS).optional(),
  limit: z.number().int().min(1).max(100).default(20),
}).strict().superRefine(validateDateRange);

export const instrumentNewsRefreshInputSchema = z.object({
  ...dateRange,
  limit: z.number().int().min(1).max(100).default(20),
}).strict().superRefine(validateDateRange);

export const instrumentNewsArticleSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(500),
  summary: z.string().max(500).nullable(),
  publisher: z.object({
    name: z.string().min(1).max(160),
    url: httpUrlSchema.nullable(),
  }).strict(),
  originalUrl: httpUrlSchema,
  author: z.string().max(160).nullable(),
  publishedAt: timestampSchema.nullable(),
  updatedAt: timestampSchema.nullable(),
  regions: z.array(regionSchema),
  language: z.string().max(35).nullable(),
  provenance: z.object({
    providerId: z.string().min(1),
    origin: z.enum(["real", "mock", "unknown"]),
    retrievedAt: timestampSchema,
  }).strict(),
  freshness: z.object({
    status: z.enum(["fresh", "stale", "unknown"]),
    ageMs: z.number().int().nonnegative().nullable(),
  }).strict(),
  matching: z.object({
    classification: z.enum(NEWS_MATCH_CLASSIFICATIONS),
    evidence: z.array(matchEvidenceSchema),
  }).strict(),
  relatedInstruments: z.array(relatedInstrumentSchema),
  sentiment: z.object({
    status: z.enum(["pending", "ok", "insufficient-evidence", "not-analyzed", "disabled", "error"]),
    label: z.enum(NEWS_SENTIMENTS).nullable(),
    confidence: z.number().finite().min(0).max(1).nullable(),
    interpretation: newsSentimentAIResponseSchema.nullable(),
    provider: z.string().nullable(),
    isMock: z.boolean().nullable(),
    generatedAt: timestampSchema.nullable(),
  }).strict(),
  financialEvents: z.object({
    status: z.enum([
      "pending",
      "events-detected",
      "no-significant-event",
      "insufficient-evidence",
      "not-analyzed",
      "disabled",
      "error",
    ]),
    events: z.array(newsFinancialEventSchema).max(8),
    provider: z.string().nullable(),
    isMock: z.boolean().nullable(),
    generatedAt: timestampSchema.nullable(),
  }).strict(),
}).strict();

export const instrumentNewsListSchema = z.object({
  instrumentId: z.string().min(1),
  articles: z.array(instrumentNewsArticleSchema),
  total: z.number().int().nonnegative(),
}).strict();

export const instrumentNewsEventsSchema = z.object({
  instrumentId: z.string().min(1),
  events: z.array(z.object({
    articleId: z.string().min(1),
    title: z.string().min(1).max(500),
    publisher: z.string().min(1).max(160),
    originalUrl: httpUrlSchema,
    publishedAt: timestampSchema.nullable(),
    provenance: z.object({
      providerId: z.string().min(1),
      origin: z.enum(["real", "mock", "unknown"]),
      retrievedAt: timestampSchema,
    }).strict(),
    matching: z.object({
      classification: z.enum(NEWS_MATCH_CLASSIFICATIONS),
      evidence: z.array(matchEvidenceSchema),
    }).strict(),
    analysisStatus: z.enum([
      "pending",
      "events-detected",
      "no-significant-event",
      "insufficient-evidence",
      "not-analyzed",
      "disabled",
      "error",
    ]),
    events: z.array(newsFinancialEventSchema).max(8),
    provider: z.string().nullable(),
    isMock: z.boolean().nullable(),
    generatedAt: timestampSchema.nullable(),
  }).strict()),
}).strict();

export type InstrumentNewsArticle = z.infer<typeof instrumentNewsArticleSchema>;
export type InstrumentNewsList = z.infer<typeof instrumentNewsListSchema>;
export type InstrumentNewsEvents = z.infer<typeof instrumentNewsEventsSchema>;
