import { z } from "zod";

export const NEWS_SENTIMENTS = ["positive", "negative", "neutral", "mixed"] as const;
export const NEWS_SENTIMENT_AREAS = [
  "revenue",
  "profitability",
  "operations",
  "regulation",
  "management",
  "market-position",
  "other",
] as const;

const shortText = (max: number) => z.string().trim().min(1).max(max);
const phraseList = z.array(shortText(180)).min(1).max(4).superRefine((phrases, context) => {
  const normalized = phrases.map((phrase) => phrase.normalize("NFKC").toLowerCase());
  if (new Set(normalized).size !== normalized.length) {
    context.addIssue({ code: "custom", message: "Supporting phrases must be unique." });
  }
});
const areaList = z.array(z.enum(NEWS_SENTIMENT_AREAS)).max(NEWS_SENTIMENT_AREAS.length).superRefine((areas, context) => {
  if (new Set(areas).size !== areas.length) {
    context.addIssue({ code: "custom", message: "Affected areas must be unique." });
  }
});

export const newsSentimentAIResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("analyzed"),
    sentiment: z.enum(NEWS_SENTIMENTS),
    confidence: z.number().finite().min(0).max(1),
    explanation: shortText(400),
    supportingPhrases: phraseList,
    affectedAreas: areaList,
  }).strict(),
  z.object({
    status: z.literal("insufficient-evidence"),
    sentiment: z.null(),
    confidence: z.null(),
    explanation: shortText(400),
    supportingPhrases: z.array(shortText(180)).max(0),
    affectedAreas: z.array(z.enum(NEWS_SENTIMENT_AREAS)).max(0),
  }).strict(),
]);

export type NewsSentimentAIResponse = z.infer<typeof newsSentimentAIResponseSchema>;
export type NewsSentiment = (typeof NEWS_SENTIMENTS)[number];
export type NewsSentimentArea = (typeof NEWS_SENTIMENT_AREAS)[number];

export const NEWS_SENTIMENT_DISCLAIMER =
  "AI interpretation of article wording only. Sentiment and confidence are not verified facts or stock-price predictions, and are not investment advice.";
