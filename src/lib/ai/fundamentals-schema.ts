import { z } from "zod";

const text = (max: number) => z.string().trim().min(1).max(max);

export const financialHealthExplanationSchema = z.object({
  summary: text(600),
  categories: z.object({
    profitability: text(400),
    liquidity: text(400),
    leverage: text(400),
    efficiency: text(400),
    growth: text(400),
  }).strict(),
  overallHealth: text(500),
}).strict();

export type FinancialHealthAIInterpretation = z.infer<typeof financialHealthExplanationSchema>;

export interface FundamentalsContentViolation {
  field: string;
  phrase: string;
  reason: string;
}

const prohibitedFinancialClaims: { pattern: RegExp; reason: string }[] = [
  {
    pattern: /\b(?:you|we|i)\s+(?:should|must|ought to|need to|are advised to)\s+(?:buy|sell|hold|invest|exit)\b/i,
    reason: "gives an investment recommendation",
  },
  {
    pattern: /\b(?:recommend(?:s|ed|ing|ation)?|advis(?:e|able)|suggest(?:s|ed|ing)?)\b.{0,50}\b(?:buy|sell|hold|invest(?:ment)?|credit|lend|borrow)\b/i,
    reason: "gives an investment or credit recommendation",
  },
  {
    pattern: /\b(?:will|may|might|could|is expected to|are expected to|likely to|projected to)\s+(?:rise|fall|grow|increase|decrease|improve|worsen|decline|expand|contract|outperform|underperform)\b/i,
    reason: "predicts a future financial or market outcome",
  },
];

const ungroundedNumber = /[\d%$€£₹]|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion|crore|crores|lakh|lakhs|half|twice|double|percentage|percent|basis points|bps)\b/i;
const ungroundedSource = /\b(?:source|provider|filing|accession|10-[kq]|20-f|40-f|upstox|sec(?:\s+edgar)?|groq|bloomberg|reuters|yahoo finance|morningstar|nse|bse|nasdaq|nyse)\b/i;

function collectText(value: unknown, path: string, out: { path: string; text: string }[]): void {
  if (typeof value === "string") out.push({ path, text: value });
  else if (Array.isArray(value)) value.forEach((item, index) => collectText(item, `${path}[${index}]`, out));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) collectText(item, path ? `${path}.${key}` : key, out);
  }
}

export function findUngroundedFundamentalClaims(explanation: FinancialHealthAIInterpretation): FundamentalsContentViolation[] {
  const strings: { path: string; text: string }[] = [];
  collectText(explanation, "", strings);
  const violations: FundamentalsContentViolation[] = [];

  for (const item of strings) {
    const number = ungroundedNumber.exec(item.text);
    if (number) violations.push({ field: item.path, phrase: number[0], reason: "contains an unverified number or financial figure" });
    const source = ungroundedSource.exec(item.text);
    if (source) violations.push({ field: item.path, phrase: source[0], reason: "contains unverified source information" });
  }
  return violations;
}

export function findProhibitedFinancialClaims(explanation: FinancialHealthAIInterpretation): FundamentalsContentViolation[] {
  const strings: { path: string; text: string }[] = [];
  collectText(explanation, "", strings);
  const violations: FundamentalsContentViolation[] = [];

  for (const item of strings) {
    for (const rule of prohibitedFinancialClaims) {
      const match = rule.pattern.exec(item.text);
      if (match) violations.push({ field: item.path, phrase: match[0], reason: rule.reason });
    }
  }
  return violations;
}

export const FUNDAMENTALS_AI_DISCLAIMER =
  "AI-generated qualitative interpretation only. Metrics, scores, sources, and periods shown alongside it are Mint-computed facts. This is not a prediction or investment advice.";
