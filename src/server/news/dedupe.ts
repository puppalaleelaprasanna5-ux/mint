import { createHash } from "node:crypto";
import type { NewsArticle } from "@/lib/news/schema";

const TRACKING_PARAMETERS = new Set(["fbclid", "gclid", "mc_cid", "mc_eid"]);

function normalizedText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** Returns a comparison key without changing the publisher's original article URL. */
export function canonicalizeNewsUrl(value: string): string {
  const url = new URL(value);
  if ((url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username.length > 0 ||
    url.password.length > 0) {
    throw new TypeError("News article URL must be an HTTP(S) URL without credentials.");
  }

  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (key.toLowerCase().startsWith("utm_") || TRACKING_PARAMETERS.has(key.toLowerCase())) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString();
}

/** Hashes normalized headline and summary text for stable cross-provider matching. */
export function newsArticleFingerprint(article: NewsArticle): string {
  const title = normalizedText(article.title);
  const summary = article.summary ? normalizedText(article.summary) : "";
  const publishedDate = article.publishedAt
    ? new Date(article.publishedAt).toISOString().slice(0, 10)
    : "";
  const content = summary
    ? `${title}\n${summary}\n${publishedDate}`
    : `${title}\n${normalizedText(article.publisher.name)}\n${publishedDate}`;
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Keeps the first article for each canonical URL or content fingerprint so the first publisher's
 * attribution and provenance remain intact. Input objects are never modified.
 */
export function deduplicateNewsArticles(articles: readonly NewsArticle[]): NewsArticle[] {
  const seenUrls = new Set<string>();
  const seenFingerprints = new Set<string>();
  const unique: NewsArticle[] = [];

  for (const article of articles) {
    const canonicalUrl = canonicalizeNewsUrl(article.originalUrl);
    const fingerprint = newsArticleFingerprint(article);
    if (seenUrls.has(canonicalUrl) || seenFingerprints.has(fingerprint)) continue;
    seenUrls.add(canonicalUrl);
    seenFingerprints.add(fingerprint);
    unique.push(article);
  }

  return unique;
}
