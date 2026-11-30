import type { NewsEventCategory } from "@/lib/ai/news-events-schema";
import type { InstrumentNewsArticle } from "./api-schema";

export type NewsDashboardFilters = {
  sentiment: "all" | "positive" | "negative" | "neutral" | "mixed";
  eventCategory: "all" | NewsEventCategory;
};

export const NEWS_EVENT_CATEGORY_LABELS: Record<NewsEventCategory, string> = {
  "earnings-results": "Earnings results",
  "revenue-profit-change": "Revenue or profit change",
  "merger-acquisition": "Merger or acquisition",
  "fundraising-investment": "Fundraising or investment",
  "dividend-announcement": "Dividend announcement",
  "stock-split": "Stock split",
  "leadership-change": "Leadership change",
  "regulatory-action": "Regulatory action",
  "legal-proceeding": "Legal proceeding",
  "contract-partnership": "Contract or partnership",
  "product-launch": "Product launch",
  "business-expansion": "Business expansion",
  "debt-credit-change": "Debt or credit change",
  layoffs: "Layoffs",
  "operational-disruption": "Operational disruption",
  "other-corporate-development": "Other corporate development",
};

export function filterNewsArticles(
  articles: InstrumentNewsArticle[],
  filters: NewsDashboardFilters,
): InstrumentNewsArticle[] {
  return articles
    .filter((article) => filters.sentiment === "all" ||
      (article.sentiment.status === "ok" && article.sentiment.label === filters.sentiment))
    .filter((article) => filters.eventCategory === "all" ||
      article.financialEvents.events.some((event) => event.category === filters.eventCategory))
    .sort((a, b) => {
      if (a.publishedAt === null) return b.publishedAt === null ? 0 : 1;
      if (b.publishedAt === null) return -1;
      return Date.parse(b.publishedAt) - Date.parse(a.publishedAt);
    });
}
