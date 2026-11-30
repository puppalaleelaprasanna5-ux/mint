import { describe, expect, it } from "vitest";
import { createNewsProvider } from "./registry";
import { GNEWS_PROVIDER_ID } from "./providers/gnews";
import { MOCK_NEWS_PROVIDER_ID } from "./providers/mock";

describe("createNewsProvider", () => {
  it("does not enable outbound news from a key alone", () => {
    const result = createNewsProvider({ GNEWS_API_KEY: "private-key" });
    expect(result.provider).toBeNull();
    expect(result.status).toMatchObject({ id: "none", configured: false, origin: null });
    expect(JSON.stringify(result.status)).not.toContain("private-key");
  });

  it("selects GNews only when explicitly configured and reports missing credentials safely", () => {
    expect(createNewsProvider({ NEWS_PROVIDER: "gnews" })).toMatchObject({
      provider: null,
      status: { missingEnv: ["GNEWS_API_KEY"], origin: null },
    });
    const configured = createNewsProvider({ NEWS_PROVIDER: "gnews", GNEWS_API_KEY: "private-key" });
    expect(configured.provider?.id).toBe(GNEWS_PROVIDER_ID);
    expect(configured.status).toMatchObject({ origin: "real", configured: true, missingEnv: [] });
    expect(JSON.stringify(configured.status)).not.toContain("private-key");
  });

  it("keeps explicit mock mode available", () => {
    const result = createNewsProvider({ NEWS_PROVIDER: "mock", GNEWS_API_KEY: "unused" });
    expect(result.provider?.id).toBe(MOCK_NEWS_PROVIDER_ID);
    expect(result.status.origin).toBe("mock");
  });

  it("rejects unknown provider choices without exposing environment values", () => {
    const result = createNewsProvider({ NEWS_PROVIDER: "unexpected-provider", GNEWS_API_KEY: "private-key" });
    expect(result.provider).toBeNull();
    expect(result.status.notes.join(" ")).toContain("unexpected-provider");
    expect(JSON.stringify(result.status)).not.toContain("private-key");
  });
});
