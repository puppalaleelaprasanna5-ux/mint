import "server-only";
import {
  prepareFinancialHealthExplanation,
  type FundamentalAnalysisPeriodType,
  type FinancialHealthExplanationFacts,
} from "@/lib/ai/fundamentals-context";
import {
  findUngroundedFundamentalClaims,
  findProhibitedFinancialClaims,
  FUNDAMENTALS_AI_DISCLAIMER,
  financialHealthExplanationSchema,
  type FinancialHealthAIInterpretation,
} from "@/lib/ai/fundamentals-schema";
import { findPolicyViolations } from "@/lib/ai/schema";
import type { FinancialHealthCalculation, FinancialHealthCategoryName } from "@/lib/fundamentals/health-score";
import { AIError, type AIProvider, type FinancialHealthAIExplanation, type FinancialHealthExplanationResult } from "./types";
import { DEFAULT_AI_TIMEOUT_MS, parseAIOutput } from "./explain";

export interface ExplainFinancialHealthOptions {
  timeoutMs?: number;
}

function finalizeInterpretation(
  generated: FinancialHealthAIInterpretation,
  facts: FinancialHealthExplanationFacts,
): FinancialHealthAIExplanation {
  const categories = { ...generated.categories };
  const categoryNames: FinancialHealthCategoryName[] = ["profitability", "liquidity", "leverage", "efficiency", "growth"];
  const missingMetrics: string[] = [];

  for (const name of categoryNames) {
    const category = facts.categories[name];
    if (category.score === null) {
      categories[name] = category.explanation;
      if (category.reason) missingMetrics.push(`${name}: ${category.reason}`);
    }
  }

  const noOverallScore = facts.overallScore === null;
  return {
    summary: noOverallScore
      ? "There is not enough validated financial information to describe overall financial health."
      : generated.summary,
    categories,
    overallHealth: noOverallScore ? facts.overallExplanation : generated.overallHealth,
    missingMetrics,
    scoringLimitations: [...facts.limitations],
  };
}

/**
 * Interprets an already-computed health score. The source facts and scores are returned separately
 * from AI wording, and this function never mutates the calculation result.
 */
export async function explainFinancialHealth(
  provider: AIProvider | null,
  calculation: FinancialHealthCalculation,
  period: { type: FundamentalAnalysisPeriodType; periodEnd: string },
  { timeoutMs = DEFAULT_AI_TIMEOUT_MS }: ExplainFinancialHealthOptions = {},
): Promise<FinancialHealthExplanationResult> {
  if (!provider) return { status: "disabled", reason: "AI explanations are turned off (set AI_PROVIDER to enable)." };
  const providerName = provider.name;
  const generate = provider.generateFinancialHealthExplanation;
  if (!generate) {
    return { status: "error", code: "PROVIDER_ERROR", reason: "The configured AI provider does not support financial explanations.", provider: providerName };
  }

  let prepared: ReturnType<typeof prepareFinancialHealthExplanation>;
  try {
    prepared = prepareFinancialHealthExplanation(calculation, period.type, period.periodEnd);
  } catch {
    return { status: "error", code: "INVALID_INPUT", reason: "Financial health facts could not be prepared.", provider: providerName };
  }
  if (!prepared.valid) {
    return { status: "error", code: prepared.code, reason: prepared.reason, provider: providerName };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new AIError("TIMEOUT", `No response within ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
  });

  try {
    const raw = await Promise.race([
      Promise.resolve().then(() => generate.call(provider, structuredClone(prepared.context), { signal: controller.signal })),
      timeout,
    ]);
    const parsed = financialHealthExplanationSchema.safeParse(parseAIOutput(raw));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AIError("INVALID_RESPONSE", `Provider output did not match the financial explanation schema (${issue?.path.join(".") || "root"}: ${issue?.message})`);
    }

    const policyViolation = findPolicyViolations(parsed.data)[0];
    if (policyViolation) {
      throw new AIError("POLICY_VIOLATION", `Withheld: the explanation ${policyViolation.reason} ("${policyViolation.phrase}" in ${policyViolation.field})`);
    }
    const prohibitedClaim = findProhibitedFinancialClaims(parsed.data)[0];
    if (prohibitedClaim) {
      throw new AIError("POLICY_VIOLATION", `Withheld: the explanation ${prohibitedClaim.reason} ("${prohibitedClaim.phrase}" in ${prohibitedClaim.field})`);
    }
    const unsupportedClaim = findUngroundedFundamentalClaims(parsed.data)[0];
    if (unsupportedClaim) {
      throw new AIError("POLICY_VIOLATION", `Withheld: the explanation ${unsupportedClaim.reason} ("${unsupportedClaim.phrase}" in ${unsupportedClaim.field})`);
    }

    const status = provider.status();
    return {
      status: "ok",
      facts: structuredClone(prepared.facts),
      explanation: finalizeInterpretation(parsed.data, prepared.facts),
      provider: providerName,
      isMock: status.isMock,
      generatedAt: new Date().toISOString(),
      disclaimer: FUNDAMENTALS_AI_DISCLAIMER,
    };
  } catch (err) {
    if (err instanceof AIError) return { status: "error", code: err.kind, reason: err.message, provider: providerName };
    console.error("[ai] unexpected financial explanation error", err instanceof Error ? err.message : err);
    return { status: "error", code: "PROVIDER_ERROR", reason: "The financial AI explanation failed unexpectedly.", provider: providerName };
  } finally {
    clearTimeout(timer);
  }
}
