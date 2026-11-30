import type { InstrumentNewsArticle } from "@/lib/news/api-schema";
import { NEWS_EVENT_CATEGORY_LABELS } from "@/lib/news/dashboard";

const sentimentStyles = {
  positive: "border-up/30 bg-up/10 text-up",
  negative: "border-down/30 bg-down/10 text-down",
  neutral: "border-line bg-surface-2 text-muted",
  mixed: "border-warn/30 bg-warn-soft text-warn",
} as const;

function dateLabel(value: string | null): string {
  if (!value) return "Publication date unavailable";
  return new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(new Date(value));
}

function freshnessLabel(article: InstrumentNewsArticle): string {
  if (article.freshness.status === "fresh") return "Fresh";
  if (article.freshness.status === "stale") return "Stale";
  return "Freshness unknown";
}

function originLabel(origin: InstrumentNewsArticle["provenance"]["origin"]): string {
  if (origin === "real") return "REAL";
  if (origin === "mock") return "SIMULATED";
  return "ORIGIN UNKNOWN";
}

export function NewsArticleCard({ article }: { article: InstrumentNewsArticle }) {
  const sentiment = article.sentiment.status === "ok" ? article.sentiment.label : null;

  return (
    <article className="min-w-0 rounded-xl border border-line bg-surface p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold tracking-wide ${
          article.provenance.origin === "mock"
            ? "border-warn/30 bg-warn-soft text-warn"
            : article.provenance.origin === "real"
              ? "border-accent/30 bg-accent-soft text-accent-strong"
              : "border-line text-subtle"
        }`}>
          {originLabel(article.provenance.origin)}
        </span>
        <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
          article.freshness.status === "stale"
            ? "border-warn/30 bg-warn-soft text-warn"
            : "border-line bg-surface-2 text-muted"
        }`}>
          {freshnessLabel(article)}
          {article.freshness.ageMs != null
            ? ` · ${Math.floor(article.freshness.ageMs / 3_600_000)}h old`
            : ""}
        </span>
        <span className="text-[10px] uppercase tracking-wide text-subtle">
          {article.matching.classification.replaceAll("-", " ")}
        </span>
      </div>

      <h3 className="mt-3 break-words text-base font-semibold leading-snug">
        <a
          href={article.originalUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="hover:text-accent-strong"
        >
          {article.title}
          <span className="sr-only"> (opens original article)</span>
        </a>
      </h3>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
        <span>{article.publisher.name}</span>
        <span aria-hidden>·</span>
        <time dateTime={article.publishedAt ?? undefined}>{dateLabel(article.publishedAt)}</time>
        {article.author ? (
          <>
            <span aria-hidden>·</span>
            <span>{article.author}</span>
          </>
        ) : null}
      </div>

      {article.summary ? (
        <p className="mt-3 break-words text-sm leading-relaxed text-muted">{article.summary}</p>
      ) : (
        <p className="mt-3 text-sm italic text-subtle">No article summary was provided by the source.</p>
      )}

      <div className="mt-3 flex flex-wrap gap-1.5">
        {article.relatedInstruments.map((instrument) => (
          <span key={instrument.id} className="rounded border border-line px-2 py-0.5 text-xs text-muted">
            {instrument.symbol} · {instrument.classification.replaceAll("-", " ")}
          </span>
        ))}
        {sentiment ? (
          <span className={`rounded-full border px-2 py-0.5 text-xs font-medium capitalize ${sentimentStyles[sentiment]}`}>
            {sentiment}
          </span>
        ) : article.sentiment.status === "insufficient-evidence" ? (
          <span className="rounded-full border border-line px-2 py-0.5 text-xs text-muted">Insufficient sentiment evidence</span>
        ) : null}
        {article.financialEvents.status === "events-detected" ? (
          <span className="rounded-full border border-accent/30 bg-accent-soft px-2 py-0.5 text-xs text-accent-strong">
            {article.financialEvents.events.length} financial event{article.financialEvents.events.length === 1 ? "" : "s"}
          </span>
        ) : null}
      </div>

      {article.sentiment.interpretation ? (
        <details className="mt-3 rounded-lg border border-line bg-surface-2/60 px-3 py-2">
          <summary className="cursor-pointer text-xs font-medium text-muted hover:text-fg">
            AI sentiment interpretation
            {article.sentiment.isMock ? " · simulated" : ""}
          </summary>
          <div className="mt-2 space-y-2 text-xs leading-relaxed text-muted">
            <p>{article.sentiment.interpretation.explanation}</p>
            {article.sentiment.interpretation.supportingPhrases.length ? (
              <ul className="list-disc space-y-1 pl-4">
                {article.sentiment.interpretation.supportingPhrases.map((phrase) => <li key={phrase}>&ldquo;{phrase}&rdquo;</li>)}
              </ul>
            ) : null}
            {article.sentiment.interpretation.affectedAreas.length ? (
              <p>Affected areas: {article.sentiment.interpretation.affectedAreas.join(", ").replaceAll("-", " ")}.</p>
            ) : null}
            <p className="text-subtle">AI interpretation of article wording only; not verified facts, a price prediction, or investment advice.</p>
          </div>
        </details>
      ) : null}

      {article.financialEvents.status === "events-detected" ? (
        <div className="mt-3 space-y-2">
          {article.financialEvents.events.map((event, index) => (
            <details key={`${event.category}-${index}`} className="rounded-lg border border-line bg-surface-2/60 px-3 py-2">
              <summary className="cursor-pointer text-xs font-medium text-muted hover:text-fg">
                {NEWS_EVENT_CATEGORY_LABELS[event.category]} · {event.impact.replaceAll("-", " ")}
                {article.financialEvents.isMock ? " · simulated" : ""}
              </summary>
              <div className="mt-2 space-y-1.5 text-xs leading-relaxed text-muted">
                <p className="font-medium text-fg">{event.title}</p>
                <p>{event.description}</p>
                {event.eventDate ? <p>Event date: {event.eventDate}</p> : null}
                <p>Evidence: {event.supportingPhrases.map((phrase) => `“${phrase}”`).join("; ")}</p>
                <p className="text-subtle">Potential impact is not a stock-price prediction or investment advice.</p>
              </div>
            </details>
          ))}
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-line pt-3 text-[11px] text-subtle">
        <span>Source: {article.provenance.providerId}</span>
        <span aria-hidden>·</span>
        <span>Retrieved {dateLabel(article.provenance.retrievedAt)}</span>
        {article.publisher.url ? (
          <>
            <span aria-hidden>·</span>
            <a href={article.publisher.url} target="_blank" rel="noopener noreferrer" className="hover:text-accent-strong">
              Publisher
            </a>
          </>
        ) : null}
      </div>
    </article>
  );
}
