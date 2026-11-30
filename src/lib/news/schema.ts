import { z } from "zod";
import { regionSchema } from "@/lib/validation";

const httpUrlSchema = z.string().max(2048).url().refine((value) => {
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") &&
    url.username.length === 0 &&
    url.password.length === 0;
}, "URL must use HTTP or HTTPS and must not contain credentials");

const timestampSchema = z.string().datetime({ offset: true });
const providerIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);

export const newsInstrumentReferenceSchema = z.object({
  instrumentId: z.string().trim().min(1).max(64).nullable().default(null),
  symbol: z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9^&.-]+$/).transform((value) => value.toUpperCase()),
  companyName: z.string().trim().min(1).max(200).optional(),
  market: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9_-]+$/).transform((value) => value.toUpperCase()),
  region: regionSchema,
}).strict();

export const newsArticleSchema = z.object({
  title: z.string().trim().min(1).max(500),
  // Provider-supplied short description only; never use this field for full article text.
  summary: z.string().trim().min(1).max(500).nullable().default(null),
  publisher: z.object({
    name: z.string().trim().min(1).max(160),
    url: httpUrlSchema.nullable().default(null),
  }).strict(),
  originalUrl: httpUrlSchema,
  author: z.string().trim().min(1).max(160).nullable().default(null),
  publishedAt: timestampSchema.nullable().default(null),
  updatedAt: timestampSchema.nullable().default(null),
  matchStatus: z.enum(["search-matched", "verified"]).optional(),
  relatedInstruments: z.array(newsInstrumentReferenceSchema).max(100).default([]),
  regions: z.array(regionSchema).min(1).max(2).refine(
    (regions) => new Set(regions).size === regions.length,
    "Article regions must be unique",
  ),
  language: z.string()
    .regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
    .max(35)
    .nullable()
    .default(null),
  provenance: z.object({
    providerId: providerIdSchema,
    origin: z.enum(["real", "mock"]),
    retrievedAt: timestampSchema,
  }).strict(),
}).strict().superRefine((article, context) => {
  if (article.publishedAt && article.updatedAt &&
    Date.parse(article.updatedAt) < Date.parse(article.publishedAt)) {
    context.addIssue({
      code: "custom",
      path: ["updatedAt"],
      message: "Updated time cannot be earlier than publication time.",
    });
  }

  const regions = new Set(article.regions);
  const instruments = new Set<string>();
  article.relatedInstruments.forEach((instrument, index) => {
    if (!regions.has(instrument.region)) {
      context.addIssue({
        code: "custom",
        path: ["relatedInstruments", index, "region"],
        message: "A related instrument region must be included in the article regions.",
      });
    }
    const key = `${instrument.region}|${instrument.market}|${instrument.symbol}`;
    if (instruments.has(key)) {
      context.addIssue({
        code: "custom",
        path: ["relatedInstruments", index],
        message: "Related instruments must be unique by region, market, and symbol.",
      });
    }
    instruments.add(key);
  });
});

export const newsArticleListSchema = z.array(newsArticleSchema).max(1000);

export const newsSearchRequestSchema = z.object({
  regions: z.array(regionSchema).min(1).max(2).refine(
    (regions) => new Set(regions).size === regions.length,
    "Requested regions must be unique",
  ),
  instruments: z.array(newsInstrumentReferenceSchema).max(100).default([]),
  publishedAfter: timestampSchema.nullable().default(null),
  publishedBefore: timestampSchema.nullable().default(null),
  limit: z.number().int().min(1).max(100).default(20),
}).strict().superRefine((request, context) => {
  if (request.publishedAfter && request.publishedBefore &&
    Date.parse(request.publishedAfter) > Date.parse(request.publishedBefore)) {
    context.addIssue({
      code: "custom",
      path: ["publishedAfter"],
      message: "Publication range must start on or before it ends.",
    });
  }
  const regions = new Set(request.regions);
  request.instruments.forEach((instrument, index) => {
    if (!regions.has(instrument.region)) {
      context.addIssue({
        code: "custom",
        path: ["instruments", index, "region"],
        message: "Requested instrument region must be included in requested regions.",
      });
    }
  });
});

export type NewsInstrumentReference = z.infer<typeof newsInstrumentReferenceSchema>;
export type NewsArticle = z.infer<typeof newsArticleSchema>;
export type NewsSearchRequest = z.infer<typeof newsSearchRequestSchema>;
