import type { FundamentalsProvider, FundamentalsProviderStatus } from "./provider";
import type { FundamentalsInstrumentRef } from "@/lib/fundamentals/types";
import { MockFundamentalsProvider } from "./providers/mock";
import { isValidSecUserAgent, SecEdgarProvider } from "./providers/sec-edgar";
import { SecFinancialsProvider } from "./providers/sec-financials";
import { UpstoxFundamentalsProvider, type ResolvedCompanyIsin, type UpstoxStatementType } from "./providers/upstox";

export type Env = Record<string, string | undefined>;

const disabled = (notes: string[], missingEnv: string[]): { provider: null; status: FundamentalsProviderStatus } => ({
  provider: null,
  status: { id: "none", name: "Fundamentals disabled", origin: null, configured: false, missingEnv, notes },
});

/**
 * Selects the fundamentals provider from server-side env. OFF unless FUNDAMENTALS_PROVIDER is set.
 * - unset / "none": disabled (fundamentals report as unavailable)
 * - "mock": deterministic mock data, labelled MOCK everywhere
 * - "sec":  real US GAAP statements from SEC EDGAR (US listings only); needs SEC_USER_AGENT, no API key
 * - "upstox": real NSE/BSE statements; needs UPSTOX_ACCESS_TOKEN and an ISIN on the Mint instrument
 *   or its verified Upstox provider-symbol mapping. UPSTOX_FUNDAMENTALS_TYPE defaults to consolidated.
 */
export function createFundamentalsProvider(env: Env = process.env): {
  provider: FundamentalsProvider | null;
  status: FundamentalsProviderStatus;
} {
  const choice = (env.FUNDAMENTALS_PROVIDER ?? "").trim().toLowerCase();
  if (choice === "mock") {
    const provider = new MockFundamentalsProvider();
    return { provider, status: provider.status() };
  }
  if (choice === "sec") {
    if (!isValidSecUserAgent(env.SEC_USER_AGENT)) {
      return disabled(['FUNDAMENTALS_PROVIDER=sec needs SEC_USER_AGENT set to "<app name> <your contact email>".'], ["SEC_USER_AGENT"]);
    }
    const provider = new SecFinancialsProvider(new SecEdgarProvider({ userAgent: env.SEC_USER_AGENT }));
    return { provider, status: provider.status() };
  }
  if (choice === "upstox") {
    const rawType = (env.UPSTOX_FUNDAMENTALS_TYPE ?? "consolidated").trim().toLowerCase();
    if (rawType !== "consolidated" && rawType !== "standalone") {
      return disabled(['UPSTOX_FUNDAMENTALS_TYPE must be "consolidated" or "standalone".'], []);
    }
    if (!env.UPSTOX_ACCESS_TOKEN?.trim()) {
      return disabled(["FUNDAMENTALS_PROVIDER=upstox needs UPSTOX_ACCESS_TOKEN set."], ["UPSTOX_ACCESS_TOKEN"]);
    }
    const statementType: UpstoxStatementType = rawType;
    const resolveIsin = async (ref: FundamentalsInstrumentRef): Promise<ResolvedCompanyIsin | null> => {
      const { db } = await import("@/server/db");
      const instrument = await db.instrument.findFirst({
        where: { symbol: ref.symbol, type: "EQUITY", market: { code: ref.market } },
        select: {
          isin: true,
          providerSymbols: {
            where: { provider: "upstox" },
            select: { providerSymbol: true, verifiedFrom: true },
            take: 1,
          },
        },
      });
      if (!instrument) return null;
      if (instrument.isin && /^IN[A-Z0-9]{9}\d$/.test(instrument.isin)) {
        return { isin: instrument.isin, source: "Mint Instrument.isin" };
      }

      const mapping = instrument.providerSymbols[0];
      if (!mapping?.verifiedFrom?.trim()) return null;
      const [segment, isin] = mapping.providerSymbol.split("|");
      if (segment !== `${ref.market}_EQ` || !isin || !/^IN[A-Z0-9]{9}\d$/.test(isin)) return null;
      return { isin, source: mapping.verifiedFrom };
    };
    const provider = new UpstoxFundamentalsProvider({
      accessToken: env.UPSTOX_ACCESS_TOKEN,
      statementType,
      resolveIsin,
    });
    return { provider, status: provider.status() };
  }
  return disabled(
    choice === "" || choice === "none"
      ? ["Fundamental data is turned off. Set FUNDAMENTALS_PROVIDER to enable it."]
      : [`Fundamentals provider "${choice.slice(0, 30)}" is not supported. Use "sec", "upstox" or "mock".`],
    ["FUNDAMENTALS_PROVIDER"],
  );
}
