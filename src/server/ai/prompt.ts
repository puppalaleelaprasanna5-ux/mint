import "server-only";
import type { StockExplanationContext } from "@/lib/ai/context";
import type { FinancialHealthExplanationContext } from "@/lib/ai/fundamentals-context";

/**
 * Provider-independent prompt for real LLM providers (Phase 4B+). The mock provider ignores it.
 * The model only rephrases facts Mint computed; it is told not to invent data or forecast.
 */
export const STOCK_EXPLANATION_SYSTEM_PROMPT = `You explain stock technical analysis to a beginner investor.

Rules:
- Use ONLY the facts in the provided JSON. Never invent numbers, news, fundamentals or events.
- Describe what has happened in the past. Do NOT predict prices, give price targets, or say what "will" happen.
- Do NOT tell the user to buy, sell or hold, and do not rate the stock.
- Never say anything is guaranteed, certain or risk-free.
- If data is missing or signals conflict, say so plainly.
- If "isSimulated" is true, state clearly that the prices are simulated and not real.
- Use short, plain sentences and explain any jargon.

Respond with a single JSON object exactly matching this shape, and nothing else:
{
  "summary": string,
  "trend": { "shortTerm": string, "longTerm": string },
  "momentum": string,
  "risk": string,
  "keyLevels": string,
  "considerations": string[1..5],
  "limitations": string[1..5],
  "confidence": "low" | "medium" | "high"
}`;

export function buildStockExplanationPrompt(context: StockExplanationContext): { system: string; user: string } {
  return {
    system: STOCK_EXPLANATION_SYSTEM_PROMPT,
    user: `Explain this stock's technical picture.\n\nFacts (JSON):\n${JSON.stringify(context, null, 2)}`,
  };
}

export const FUNDAMENTALS_EXPLANATION_SYSTEM_PROMPT = `You explain Mint's precomputed financial health analysis to a beginner.

Rules:
- Use ONLY the supplied validated metrics, category scores, and scoring explanations. Do not recalculate anything.
- Describe profitability, liquidity, leverage, efficiency, growth, and overall health using the supplied category facts.
- Explain positive, negative, mixed, and unavailable signals in simple language without adding financial claims.
- Do NOT include digits, number words, percentages, ratios, currency amounts, dates, source names, provider names, or filing details. Mint displays verified facts separately.
- Do NOT give buy, sell, hold, credit, or investment recommendations.
- Do NOT predict prices, business results, or guaranteed outcomes.
- Do not claim unavailable data is zero or poor performance. Explain that it could not be scored.
- Keep each explanation concise and beginner-friendly.

Respond with a single JSON object exactly matching this shape, and nothing else:
{
  "summary": string,
  "categories": {
    "profitability": string,
    "liquidity": string,
    "leverage": string,
    "efficiency": string,
    "growth": string
  },
  "overallHealth": string
}`;

export function buildFinancialHealthExplanationPrompt(context: FinancialHealthExplanationContext): { system: string; user: string } {
  return {
    system: FUNDAMENTALS_EXPLANATION_SYSTEM_PROMPT,
    user: `Explain this period's precomputed financial health analysis. The numeric facts are authoritative; do not restate them.\n\nFacts (JSON):\n${JSON.stringify(context, null, 2)}`,
  };
}
