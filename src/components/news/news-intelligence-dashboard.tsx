"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Newspaper, RefreshCw } from "lucide-react";
import { Card, CardHeader, EmptyState, PageHeader, Skeleton, buttonStyles, inputStyles } from "@/components/ui";
import { NEWS_EVENT_CATEGORIES, type NewsEventCategory } from "@/lib/ai/news-events-schema";
import { NEWS_SENTIMENTS } from "@/lib/ai/news-sentiment-schema";
import {
  fetchInstrumentNews,
  fetchNewsInstruments,
  refreshInstrumentNews,
  type NewsInstrumentOption,
} from "@/lib/news/api-client";
import type { InstrumentNewsList } from "@/lib/news/api-schema";
import { NEWS_EVENT_CATEGORY_LABELS, filterNewsArticles } from "@/lib/news/dashboard";
import type { RegionCode } from "@/lib/types";
import { NewsArticleCard } from "./news-article-card";

type InstrumentsState =
  | { key: string; status: "loading" }
  | { key: string; status: "loaded"; instruments: NewsInstrumentOption[] }
  | { key: string; status: "error"; message: string };
type NewsState =
  | { key: string; status: "idle" }
  | { key: string; status: "loading" }
  | { key: string; status: "loaded"; data: InstrumentNewsList }
  | { key: string; status: "error"; message: string };

const marketOptions: { value: RegionCode; label: string }[] = [
  { value: "IN", label: "India · NSE / BSE" },
  { value: "US", label: "United States · NASDAQ / NYSE" },
];

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function NewsIntelligenceDashboard() {
  const [market, setMarket] = useState<RegionCode>("IN");
  const [instrumentId, setInstrumentId] = useState("");
  const [instrumentRetry, setInstrumentRetry] = useState(0);
  const instrumentRequestKey = `${market}:${instrumentRetry}`;
  const [instrumentsState, setInstrumentsState] = useState<InstrumentsState>({
    key: instrumentRequestKey,
    status: "loading",
  });
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [sentiment, setSentiment] = useState<"all" | (typeof NEWS_SENTIMENTS)[number]>("all");
  const [eventCategory, setEventCategory] = useState<"all" | NewsEventCategory>("all");
  const [newsRetry, setNewsRetry] = useState(0);
  const newsRequestKey = `${instrumentId}:${from}:${to}:${sentiment}:${newsRetry}`;
  const [newsState, setNewsState] = useState<NewsState>({ key: newsRequestKey, status: "idle" });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refreshInFlight = useRef(false);
  const currentInstrumentId = useRef(instrumentId);

  useEffect(() => {
    currentInstrumentId.current = instrumentId;
  }, [instrumentId]);

  useEffect(() => {
    const controller = new AbortController();
    fetchNewsInstruments(market, fetch, controller.signal)
      .then((instruments) => {
        if (controller.signal.aborted) return;
        setInstrumentsState({ key: instrumentRequestKey, status: "loaded", instruments });
        setInstrumentId((current) =>
          instruments.some((instrument) => instrument.id === current)
            ? current
            : instruments[0]?.id ?? "",
        );
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setInstrumentsState({
            key: instrumentRequestKey,
            status: "error",
            message: messageOf(error, "Companies could not be loaded."),
          });
        }
      });
    return () => controller.abort();
  }, [market, instrumentRequestKey]);

  useEffect(() => {
    if (!instrumentId || instrumentsState.key !== instrumentRequestKey || instrumentsState.status !== "loaded") return;
    const controller = new AbortController();
    fetchInstrumentNews(instrumentId, {
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(sentiment !== "all" ? { sentiment } : {}),
      limit: 100,
    }, fetch, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setNewsState({ key: newsRequestKey, status: "loaded", data });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setNewsState({ key: newsRequestKey, status: "error", message: messageOf(error, "News could not be loaded.") });
        }
      });
    return () => controller.abort();
  }, [instrumentId, from, to, sentiment, newsRetry, instrumentsState, instrumentRequestKey, newsRequestKey]);

  const currentInstrumentsState = instrumentsState.key === instrumentRequestKey
    ? instrumentsState
    : { key: instrumentRequestKey, status: "loading" as const };
  const instruments = currentInstrumentsState.status === "loaded" ? currentInstrumentsState.instruments : [];
  const selectedInstrument = instruments.find((instrument) => instrument.id === instrumentId);
  const currentNewsState = newsState.key === newsRequestKey
    ? newsState
    : { key: newsRequestKey, status: "loading" as const };
  const filteredArticles = currentNewsState.status === "loaded"
    ? filterNewsArticles(currentNewsState.data.articles, { sentiment, eventCategory })
    : [];

  async function refresh(): Promise<void> {
    if (!instrumentId || refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    setRefreshError(null);
    try {
      await refreshInstrumentNews(instrumentId, {
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        limit: 100,
      });
      const news = await fetchInstrumentNews(instrumentId, {
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        ...(sentiment !== "all" ? { sentiment } : {}),
        limit: 100,
      });
      if (currentInstrumentId.current === instrumentId) {
        setNewsState({ key: newsRequestKey, status: "loaded", data: news });
      }
    } catch (error) {
      if (currentInstrumentId.current === instrumentId) {
        setRefreshError(messageOf(error, "News could not be refreshed."));
      }
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="News intelligence"
        description="Publisher-linked company news, with source provenance and AI interpretations kept distinct."
      />

      <Card>
        <CardHeader title="Filter news" subtitle="Select one company to load its latest stored articles." />
        <div className="grid gap-3 p-4 sm:grid-cols-2 sm:p-5 xl:grid-cols-4">
          <label className="grid gap-1.5 text-xs text-muted">
            Market
            <select
              value={market}
              onChange={(event) => {
                setInstrumentId("");
                setMarket(event.target.value as RegionCode);
              }}
              className={inputStyles}
            >
              {marketOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          <label className="grid gap-1.5 text-xs text-muted">
            Company / ticker
            <select
              value={instrumentId}
              onChange={(event) => setInstrumentId(event.target.value)}
              className={inputStyles}
              disabled={instrumentsState.status !== "loaded" || instruments.length === 0}
            >
              {instruments.length === 0 ? <option value="">No companies available</option> : null}
              {instruments.map((instrument) => (
                <option key={instrument.id} value={instrument.id}>{instrument.symbol} · {instrument.name}</option>
              ))}
            </select>
          </label>
          <label className="grid gap-1.5 text-xs text-muted">
            Sentiment
            <select value={sentiment} onChange={(event) => setSentiment(event.target.value as typeof sentiment)} className={inputStyles}>
              <option value="all">All sentiment</option>
              {NEWS_SENTIMENTS.map((value) => <option key={value} value={value}>{value[0].toUpperCase() + value.slice(1)}</option>)}
            </select>
          </label>
          <label className="grid gap-1.5 text-xs text-muted">
            Event category
            <select value={eventCategory} onChange={(event) => setEventCategory(event.target.value as typeof eventCategory)} className={inputStyles}>
              <option value="all">All event categories</option>
              {NEWS_EVENT_CATEGORIES.map((value) => (
                <option key={value} value={value}>{NEWS_EVENT_CATEGORY_LABELS[value]}</option>
              ))}
            </select>
          </label>
          <div className="grid grid-cols-2 gap-2 xl:col-span-2">
            <label className="grid min-w-0 gap-1.5 text-xs text-muted">
              From
              <input type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} className={inputStyles} />
            </label>
            <label className="grid min-w-0 gap-1.5 text-xs text-muted">
              To
              <input type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} className={inputStyles} />
            </label>
          </div>
        </div>
      </Card>

      <section aria-labelledby="news-feed-heading" className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <h2 id="news-feed-heading" className="text-lg font-semibold">
              {selectedInstrument ? `${selectedInstrument.symbol} news` : "Latest company news"}
            </h2>
            <p className="mt-1 text-sm text-muted">
              {selectedInstrument
                ? `${selectedInstrument.name} · ${selectedInstrument.market.code}`
                : "Choose an available company to view its news."}
            </p>
          </div>
          <button
            type="button"
            className={buttonStyles.secondary}
            onClick={() => void refresh()}
            disabled={!instrumentId || newsState.status === "loading" || refreshing}
          >
            <RefreshCw className={`size-4 ${refreshing ? "animate-spin" : ""}`} aria-hidden />
            {refreshing ? "Refreshing…" : "Refresh news"}
          </button>
        </div>

        {currentInstrumentsState.status === "loading" ? (
          <Card><div className="space-y-3 p-4" aria-busy="true" aria-label="Loading companies"><Skeleton className="h-10" /><Skeleton className="h-24" /></div></Card>
        ) : currentInstrumentsState.status === "error" ? (
          <Card>
            <div role="alert" className="m-4 flex flex-wrap items-center gap-2 rounded-lg bg-down/10 p-3 text-sm text-down">
              <AlertTriangle className="size-4 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1">{currentInstrumentsState.message}</span>
              <button type="button" className={buttonStyles.ghost} onClick={() => setInstrumentRetry((value) => value + 1)}>Try again</button>
            </div>
          </Card>
        ) : instruments.length === 0 ? (
          <Card><EmptyState icon={<Newspaper className="size-6" />} title="No companies available">There are no active equity instruments for this market.</EmptyState></Card>
        ) : currentNewsState.status === "loading" || currentNewsState.status === "idle" ? (
          <Card><div className="space-y-3 p-4" aria-busy="true" aria-label="Loading news"><Skeleton className="h-32" /><Skeleton className="h-32" /></div></Card>
        ) : currentNewsState.status === "error" ? (
          <Card>
            <div role="alert" className="m-4 flex flex-wrap items-center gap-2 rounded-lg bg-down/10 p-3 text-sm text-down">
              <AlertTriangle className="size-4 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1">{currentNewsState.message}</span>
              <button type="button" className={buttonStyles.ghost} onClick={() => setNewsRetry((value) => value + 1)}>Try again</button>
            </div>
          </Card>
        ) : (
          <>
            <Card>
              <CardHeader
                title="Article feed"
                subtitle={`${filteredArticles.length} matching article${filteredArticles.length === 1 ? "" : "s"} · ${currentNewsState.data.total} stored`}
              />
              {refreshError ? (
                <p role="alert" className="mx-4 mt-4 rounded-lg bg-down/10 px-3 py-2 text-sm text-down sm:mx-5">{refreshError}</p>
              ) : null}
              {currentNewsState.data.articles.some((article) => article.provenance.origin === "mock") ? (
                <p className="mx-4 mt-4 rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn sm:mx-5">
                  Simulated articles are demonstration data, not real news.
                </p>
              ) : null}
              {currentNewsState.data.articles.some((article) => article.freshness.status === "stale") ? (
                <p className="mx-4 mt-2 rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn sm:mx-5">
                  Some articles are stale. Check each article&apos;s retrieval time.
                </p>
              ) : null}
              {filteredArticles.length === 0 ? (
                <EmptyState icon={<Newspaper className="size-6" />} title="No articles match these filters">
                  {currentNewsState.data.articles.length === 0
                    ? "No articles are stored for this company yet. Refresh to request news from the configured provider."
                    : "Try another sentiment, event category, or date range."}
                </EmptyState>
              ) : (
                <div className="grid gap-3 p-4 sm:p-5">
                  {filteredArticles.map((article) => <NewsArticleCard key={article.id} article={article} />)}
                </div>
              )}
              <div className="border-t border-line px-4 py-3 text-xs leading-relaxed text-subtle sm:px-5">
                News results may be incomplete or delayed. Sentiment and event labels are AI interpretations, not
                verified facts, predictions, or investment advice. Verify details with the original publisher.
              </div>
            </Card>
          </>
        )}
      </section>
    </div>
  );
}
