import { z } from "zod";
import { newsInstrumentReferenceSchema } from "@/lib/news/schema";

export const NEWS_EVENT_CATEGORIES = [
  "earnings-results",
  "revenue-profit-change",
  "merger-acquisition",
  "fundraising-investment",
  "dividend-announcement",
  "stock-split",
  "leadership-change",
  "regulatory-action",
  "legal-proceeding",
  "contract-partnership",
  "product-launch",
  "business-expansion",
  "debt-credit-change",
  "layoffs",
  "operational-disruption",
  "other-corporate-development",
] as const;

export const NEWS_EVENT_IMPACTS = [
  "potentially-positive",
  "potentially-negative",
  "mixed",
  "uncertain",
] as const;

const shortText = (max: number) => z.string().trim().min(1).max(max);
const evidencePhrases = z.array(shortText(180)).min(1).max(4).superRefine((phrases, context) => {
  const normalized = phrases.map((phrase) => phrase.normalize("NFKC").toLowerCase());
  if (new Set(normalized).size !== normalized.length) {
    context.addIssue({ code: "custom", message: "Supporting phrases must be unique." });
  }
});

const eventDateSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Event date must use YYYY-MM-DD.")
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Event date must be a real calendar date.")
  .nullable();

const eventCandidateFields = z.object({
  category: z.enum(NEWS_EVENT_CATEGORIES),
  impact: z.enum(NEWS_EVENT_IMPACTS),
  confidence: z.number().finite().min(0).max(1),
  supportingPhrases: evidencePhrases,
  eventDate: eventDateSchema,
}).strict();

export const newsFinancialEventCandidateSchema = eventCandidateFields;

const eventList = z.array(newsFinancialEventCandidateSchema).min(1).max(8).superRefine((events, context) => {
  const identities = events.map((event) =>
    `${event.category}|${event.supportingPhrases.map((phrase) => phrase.normalize("NFKC").toLowerCase()).sort().join("|")}`,
  );
  if (new Set(identities).size !== identities.length) {
    context.addIssue({ code: "custom", message: "Duplicate events are not allowed." });
  }
});

export const newsFinancialEventsAIResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("events-detected"),
    events: eventList,
  }).strict(),
  z.object({
    status: z.literal("no-significant-event"),
  }).strict(),
  z.object({
    status: z.literal("insufficient-evidence"),
  }).strict(),
]);

export const newsFinancialEventSchema = newsFinancialEventCandidateSchema.extend({
  title: shortText(120),
  description: shortText(400),
  affectedInstrument: newsInstrumentReferenceSchema,
}).strict();

export type NewsFinancialEventCandidate = z.infer<typeof newsFinancialEventCandidateSchema>;
export type NewsFinancialEvent = z.infer<typeof newsFinancialEventSchema>;
export type NewsFinancialEventsAIResponse = z.infer<typeof newsFinancialEventsAIResponseSchema>;
export type NewsEventCategory = (typeof NEWS_EVENT_CATEGORIES)[number];

export const NEWS_FINANCIAL_EVENTS_DISCLAIMER =
  "AI-extracted events from supplied article text. Confidence is model self-assessed, not factual verification. Impact labels are not stock-price predictions or investment advice; verify details against the original publisher.";
