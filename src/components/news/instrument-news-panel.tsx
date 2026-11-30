"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Newspaper, RefreshCw } from "lucide-react";
import { Card, CardHeader, EmptyState, Skeleton, buttonStyles } from "@/components/ui";
import { fetchInstrumentNews, refreshInstrumentNews } from "@/lib/news/api-client";
import type { InstrumentNewsList } from "@/lib/news/api-schema";
import { NewsArticleCard } from "./news-article-card";

type PanelState =
  | { key: string; status: "loading" }
  | { key: string; status: "loaded"; data: InstrumentNewsList }
  | { key: string; status: "error"; message: string };

export function InstrumentNewsPanel({ instrumentId }: { instrumentId: string }) {
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<PanelState>({ key: instrumentId, status: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refreshInFlight = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    fetchInstrumentNews(instrumentId, { limit: 10 }, fetch, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setState({ key: instrumentId, status: "loaded", data });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setState({
            key: instrumentId,
            status: "error",
            message: error instanceof Error ? error.message : "News could not be loaded. Please try again.",
          });
        }
      });
    return () => controller.abort();
  }, [instrumentId, retry]);

  async function refresh(): Promise<void> {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const result = await refreshInstrumentNews(instrumentId, { limit: 10 });
      setState({ key: instrumentId, status: "loaded", data: result.news });
    } catch (error) {
      setRefreshError(error instanceof Error ? error.message : "News could not be refreshed.");
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  }

  const currentState: PanelState = state.key === instrumentId
    ? state
    : { key: instrumentId, status: "loading" };

  return (
    <section aria-labelledby="instrument-news-heading" className="space-y-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 id="instrument-news-heading" className="text-lg font-semibold">Company news</h2>
          <p className="mt-1 text-sm text-muted">Publisher-linked articles and separate AI interpretations.</p>
        </div>
        <button type="button" className={buttonStyles.secondary} onClick={() => void refresh()} disabled={refreshing}>
          <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} aria-hidden />
          {refreshing ? "Refreshing…" : "Refresh news"}
        </button>
      </div>
      <Card>
        <CardHeader
          title="News intelligence"
          subtitle="Source content and AI analysis are shown separately."
          right={currentState.status === "loaded" ? <span className="text-xs text-subtle">{currentState.data.total} stored</span> : null}
        />
        {refreshError ? (
          <p role="alert" className="mx-4 mt-4 rounded-lg bg-down/10 px-3 py-2 text-sm text-down sm:mx-5">
            {refreshError}
          </p>
        ) : null}
        {currentState.status === "loading" ? (
          <div className="space-y-3 p-4" aria-busy="true" aria-label="Loading company news">
            <Skeleton className="h-28" />
            <Skeleton className="h-28" />
          </div>
        ) : currentState.status === "error" ? (
          <div className="p-4">
            <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg bg-down/10 p-3 text-sm text-down">
              <AlertTriangle className="size-4 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1">{currentState.message}</span>
              <button type="button" className={buttonStyles.ghost} onClick={() => setRetry((value) => value + 1)}>
                Try again
              </button>
            </div>
          </div>
        ) : currentState.data.articles.length === 0 ? (
          <EmptyState icon={<Newspaper className="size-6" />} title="No stored news yet">
            Refresh to request recent articles from the configured provider. Publication dates can be missing,
            and provider availability or licensing limits may affect results.
          </EmptyState>
        ) : (
          <>
            {currentState.data.articles.some((item) => item.provenance.origin === "mock") ? (
              <p className="mx-4 mt-4 rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn sm:mx-5">
                Simulated articles are demonstration data, not real news.
              </p>
            ) : null}
            {currentState.data.articles.some((item) => item.freshness.status === "stale") ? (
              <p className="mx-4 mt-2 rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn sm:mx-5">
                Some stored articles are stale; check the retrieval time shown on each item.
              </p>
            ) : null}
            <div className="grid gap-3 p-4 sm:p-5">
              {currentState.data.articles.map((article) => <NewsArticleCard key={article.id} article={article} />)}
            </div>
          </>
        )}
        <p className="border-t border-line px-4 py-3 text-xs leading-relaxed text-subtle sm:px-5">
          Sentiment and event labels are AI interpretations of supplied headlines and descriptions, not verified
          facts, predictions, or investment advice. Always check the original publisher.
        </p>
      </Card>
    </section>
  );
}
