import type { NewsArticle, NewsInstrumentReference } from "@/lib/news/schema";

export type NewsMatchClassification =
  | "exact-name"
  | "exact-symbol"
  | "alias-match"
  | "search-matched"
  | "unmatched"
  | "ambiguous";

export type NewsMatchEvidenceType = Exclude<NewsMatchClassification, "unmatched" | "ambiguous">;

export interface NewsMatchingInstrument extends NewsInstrumentReference {
  aliases?: readonly string[];
}

export interface NewsMatchEvidence {
  type: NewsMatchEvidenceType;
  term: string;
}

export interface NewsArticleInstrumentMatch {
  article: NewsArticle;
  instrument: NewsMatchingInstrument;
  classification: NewsMatchClassification;
  evidence: NewsMatchEvidence[];
}

interface InstrumentCandidate {
  instrument: NewsMatchingInstrument;
  identity: string;
  names: string[];
  aliases: string[];
  conflicted: boolean;
}

const COMMON_WORD_SYMBOLS = new Set([
  "all", "are", "can", "cat", "for", "has", "her", "itc", "key", "low", "new", "now", "one", "out", "pay",
  "run", "see", "top", "use", "was", "way", "who", "yes",
]);
const COMMON_SINGLE_WORD_NAMES = new Set(["amazon", "apple", "gap", "meta", "shell", "target", "visa", "zoom"]);

function normalizeText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function containsWholePhrase(texts: readonly string[], term: string): boolean {
  const normalizedTerm = normalizeText(term);
  if (!normalizedTerm) return false;
  const surroundedTerm = ` ${normalizedTerm} `;
  return texts.some((text) => ` ${normalizeText(text)} `.includes(surroundedTerm));
}

function instrumentIdentity(instrument: NewsMatchingInstrument): string {
  return instrument.instrumentId
    ? `${instrument.region}|id|${instrument.instrumentId}`
    : `${instrument.region}|${instrument.market}|${instrument.symbol.toUpperCase()}`;
}

function instrumentReferencesMatch(a: NewsInstrumentReference, b: NewsInstrumentReference): boolean {
  if (
    a.region !== b.region ||
    a.market.toUpperCase() !== b.market.toUpperCase() ||
    a.symbol.toUpperCase() !== b.symbol.toUpperCase()
  ) return false;
  return !a.instrumentId || !b.instrumentId || a.instrumentId === b.instrumentId;
}

function uniqueCandidates(instruments: readonly NewsMatchingInstrument[]): InstrumentCandidate[] {
  const candidates = new Map<string, InstrumentCandidate>();

  for (const instrument of instruments) {
    const identity = instrumentIdentity(instrument);
    const existing = candidates.get(identity);
    const names = instrument.companyName ? [instrument.companyName] : [];
    const aliases = [...new Set((instrument.aliases ?? []).filter((alias) => Boolean(normalizeText(alias))))];
    if (!existing) {
      candidates.set(identity, { instrument, identity, names, aliases, conflicted: false });
      continue;
    }

    if (
      existing.instrument.symbol.toUpperCase() !== instrument.symbol.toUpperCase() ||
      existing.instrument.market.toUpperCase() !== instrument.market.toUpperCase() ||
      existing.instrument.region !== instrument.region ||
      normalizeText(existing.instrument.companyName ?? "") !== normalizeText(instrument.companyName ?? "")
    ) {
      existing.conflicted = true;
    }
    existing.names = [...new Set([...existing.names, ...names])];
    existing.aliases = [...new Set([...existing.aliases, ...aliases])];
  }

  return [...candidates.values()];
}

function termOwners(candidates: readonly InstrumentCandidate[], term: string): Set<string> {
  const normalizedTerm = normalizeText(term);
  return new Set(candidates
    .filter((candidate) =>
      [...candidate.names, ...candidate.aliases].some((value) => normalizeText(value) === normalizedTerm),
    )
    .map((candidate) => candidate.identity));
}

function symbolOwners(candidates: readonly InstrumentCandidate[], symbol: string): Set<string> {
  const normalizedSymbol = normalizeText(symbol);
  return new Set(candidates
    .filter((candidate) => normalizeText(candidate.instrument.symbol) === normalizedSymbol)
    .map((candidate) => candidate.identity));
}

function symbolIsAmbiguous(symbol: string, owners: ReadonlySet<string>): boolean {
  const normalizedSymbol = normalizeText(symbol);
  const compactSymbol = normalizedSymbol.replace(/\s/g, "");
  return compactSymbol.length <= 2 ||
    COMMON_WORD_SYMBOLS.has(compactSymbol) ||
    owners.size > 1;
}

function termIsCommonSingleWord(term: string): boolean {
  const normalized = normalizeText(term);
  return !normalized.includes(" ") &&
    (COMMON_WORD_SYMBOLS.has(normalized) || COMMON_SINGLE_WORD_NAMES.has(normalized));
}

function addEvidence(
  evidence: NewsMatchEvidence[],
  seen: Set<string>,
  type: NewsMatchEvidenceType,
  term: string,
): void {
  const key = `${type}|${normalizeText(term)}`;
  if (seen.has(key)) return;
  seen.add(key);
  evidence.push({ type, term });
}

function candidateMatch(
  article: NewsArticle,
  candidate: InstrumentCandidate,
  candidates: readonly InstrumentCandidate[],
  articleTexts: readonly string[],
): NewsArticleInstrumentMatch {
  const evidence: NewsMatchEvidence[] = [];
  const seenEvidence = new Set<string>();
  const ambiguousEvidence: string[] = [];
  let exactName = false;
  let exactSymbol = false;
  let aliasMatch = false;

  for (const name of candidate.names) {
    if (!containsWholePhrase(articleTexts, name)) continue;
    addEvidence(evidence, seenEvidence, "exact-name", name);
    exactName = true;
    if (termOwners(candidates, name).size > 1 || termIsCommonSingleWord(name)) ambiguousEvidence.push(name);
  }

  if (containsWholePhrase(articleTexts, candidate.instrument.symbol)) {
    const symbol = candidate.instrument.symbol;
    const owners = symbolOwners(candidates, symbol);
    addEvidence(evidence, seenEvidence, "exact-symbol", symbol);
    if (symbolIsAmbiguous(symbol, owners)) ambiguousEvidence.push(symbol);
    else exactSymbol = true;
  }

  for (const alias of candidate.aliases) {
    if (candidate.names.some((name) => normalizeText(name) === normalizeText(alias))) continue;
    if (!containsWholePhrase(articleTexts, alias)) continue;
    addEvidence(evidence, seenEvidence, "alias-match", alias);
    aliasMatch = true;
    if (termOwners(candidates, alias).size > 1 || termIsCommonSingleWord(alias)) ambiguousEvidence.push(alias);
  }

  const hasSearchMetadata = article.matchStatus === "search-matched" &&
    article.relatedInstruments.some((reference) => instrumentReferencesMatch(reference, candidate.instrument));
  if (hasSearchMetadata) {
    addEvidence(evidence, seenEvidence, "search-matched", article.provenance.providerId);
  }

  let classification: NewsMatchClassification = "unmatched";
  if (candidate.conflicted && evidence.length > 0) {
    classification = "ambiguous";
  } else if (exactName && !ambiguousEvidence.some((term) =>
    candidate.names.some((name) => normalizeText(name) === normalizeText(term)),
  )) {
    classification = "exact-name";
  } else if (exactSymbol) {
    classification = "exact-symbol";
  } else if (aliasMatch && !ambiguousEvidence.some((term) =>
    candidate.aliases.some((alias) => normalizeText(alias) === normalizeText(term)),
  )) {
    classification = "alias-match";
  } else if (ambiguousEvidence.length > 0) {
    classification = "ambiguous";
  } else if (hasSearchMetadata) {
    classification = "search-matched";
  }

  return {
    article,
    instrument: candidate.instrument,
    classification,
    evidence,
  };
}

/** Returns one classification per distinct candidate and leaves article data untouched. */
export function matchNewsArticleToInstruments(
  article: NewsArticle,
  instruments: readonly NewsMatchingInstrument[],
): NewsArticleInstrumentMatch[] {
  const candidates = uniqueCandidates(instruments);
  const regionCandidates = candidates.filter((candidate) =>
    article.regions.includes(candidate.instrument.region),
  );
  const articleTexts = [article.title, article.summary ?? ""];
  return candidates.map((candidate) => {
    if (!article.regions.includes(candidate.instrument.region)) {
      return { article, instrument: candidate.instrument, classification: "unmatched", evidence: [] };
    }
    return candidateMatch(article, candidate, regionCandidates, articleTexts);
  });
}
