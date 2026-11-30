import type { RegionCode } from "@/lib/types";

export type VerifiedNewsMatchClassification = "exact-name" | "exact-symbol" | "alias-match";

/** Only article text and the verified instrument identity may be sent to news-analysis AI. */
export interface VerifiedNewsArticleContext {
  title: string;
  description: string | null;
  instrument: {
    companyName: string | null;
    symbol: string;
    market: string;
    region: RegionCode;
  };
  matchingClassification: VerifiedNewsMatchClassification;
}
