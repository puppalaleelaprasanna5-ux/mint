import "server-only";
import type { NewsProvider, NewsProviderStatus } from "./provider";
import { GNewsProvider } from "./providers/gnews";
import { MockNewsProvider } from "./providers/mock";

export type Env = Record<string, string | undefined>;

const disabled = (notes: string[], missingEnv: string[] = []) => ({
  provider: null,
  status: {
    id: "none",
    name: "News disabled",
    regions: [],
    origin: null,
    configured: false,
    missingEnv,
    notes,
  } satisfies NewsProviderStatus,
});

/**
 * News is opt-in. A key alone does not enable outbound requests.
 * NEWS_PROVIDER accepts "gnews", "mock", or "none".
 */
export function createNewsProvider(env: Env = process.env): {
  provider: NewsProvider | null;
  status: NewsProviderStatus;
} {
  const choice = (env.NEWS_PROVIDER ?? "").trim().toLowerCase();
  if (choice === "" || choice === "none") {
    return disabled(
      env.GNEWS_API_KEY?.trim()
        ? ["News is off. Set NEWS_PROVIDER=gnews to enable GNews."]
        : ["News is off. Set NEWS_PROVIDER to gnews or mock to enable a news provider."],
      ["NEWS_PROVIDER"],
    );
  }
  if (choice === "mock") {
    const provider = new MockNewsProvider();
    return { provider, status: provider.status() };
  }
  if (choice === "gnews") {
    if (!env.GNEWS_API_KEY?.trim()) {
      return disabled(["NEWS_PROVIDER=gnews needs GNEWS_API_KEY set."], ["GNEWS_API_KEY"]);
    }
    const provider = new GNewsProvider({ apiKey: env.GNEWS_API_KEY });
    return { provider, status: provider.status() };
  }
  return disabled([`News provider "${choice.slice(0, 30)}" is not supported. Use "gnews", "mock", or "none".`]);
}
