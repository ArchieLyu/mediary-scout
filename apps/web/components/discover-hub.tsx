"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Film,
  LayoutGrid,
  RefreshCw,
  RotateCcw,
  Rows3,
  Shuffle,
  X,
} from "lucide-react";
import { showHref } from "@media-track/workflow/scope";
import {
  FOR_YOU_TABS,
  ratingItemKey,
  type DiscoverCard,
  type ForYouPayload,
  type ForYouTabId,
} from "../lib/discover-catalog";
import {
  DEFAULT_DISCOVER_FILTER,
  DISCOVER_FILTER_STORAGE_KEY,
  FILTER_GENRES,
  FILTER_MEDIA_TYPES,
  FILTER_REGIONS,
  FILTER_SORTS,
  isDefaultDiscoverFilter,
  normalizeDiscoverFilter,
  type DiscoverFilterPage,
  type DiscoverFilterState,
} from "../lib/discover-filter-spec";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { PosterImage } from "./poster-image";
import {
  formatFeedbackLabel,
  type TitleFeedbackCategory,
  type TitleFeedbackRating,
} from "../lib/title-feedback-spec";
import { PosterRatingBadge } from "./rating-badge";
import {
  clearTitleFeedback,
  PosterFeedbackBadge,
  PosterFeedbackButton,
  saveTitleFeedback,
  useTitleFeedbackMap,
} from "./title-feedback-control";

export interface TrackedBadgeInfo {
  state: "complete" | "tracking" | "partial" | "reserved";
  mediaType: "movie" | "tv" | "anime";
}

function cardKindLabel(card: DiscoverCard): string {
  if (card.badgeKind === "anime") return "动漫";
  if (card.badgeKind === "variety") return "综艺";
  if (card.badgeKind === "doc") return "纪录片";
  return card.mediaType === "movie" ? "电影" : "剧集";
}

function cardFeedbackCategory(card: DiscoverCard): TitleFeedbackCategory {
  if (card.badgeKind === "anime") return "anime";
  return card.mediaType === "movie" ? "movie" : "tv";
}

function cardFeedbackMeta(card: DiscoverCard) {
  return {
    tmdbId: card.tmdbId,
    mediaType: card.mediaType,
    category: cardFeedbackCategory(card),
    title: card.title,
    year: card.year,
    posterPath: card.posterPath,
    ...(card.genreIds && card.genreIds.length > 0 ? { genreIds: card.genreIds } : {}),
    ...(card.originalLanguage ? { originalLanguage: card.originalLanguage } : {}),
  };
}

interface RatedToast {
  card: DiscoverCard;
  rating: TitleFeedbackRating | null;
  prevRating: TitleFeedbackRating | null;
  source: "for-you" | "filter";
}

function cardHref(
  card: DiscoverCard,
  basePath: string,
  storageId: string | undefined,
  tracked: TrackedBadgeInfo | undefined,
): string {
  if (tracked) {
    return showHref(card.tmdbId, "search", storageId, tracked.mediaType);
  }
  return `${basePath}?q=${encodeURIComponent(card.title)}`;
}

const FILTER_BATCH_SIZE = 24;

function filterSignature(filter: DiscoverFilterState): string {
  return `${filter.type}|${filter.region}|${filter.genre}|${filter.sort}`;
}

function mergeUniqueCards(existing: readonly DiscoverCard[], incoming: readonly DiscoverCard[]): DiscoverCard[] {
  const seen = new Set(existing.map((c) => `${c.mediaType}:${c.tmdbId}`));
  const merged = [...existing];
  for (const c of incoming) {
    const k = `${c.mediaType}:${c.tmdbId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    merged.push(c);
  }
  return merged;
}

export function DiscoverHub({
  initialFilterPage,
  trackedMap,
  basePath,
  storageId,
  explicitType = false,
}: {
  initialFilterPage: DiscoverFilterPage;
  /** key = `movie:<id>` 或 `tv:<id>` */
  trackedMap: Record<string, TrackedBadgeInfo>;
  basePath: string;
  storageId?: string | undefined;
  /** URL 显式带 ?trending= 时优先听 URL，否则从 sessionStorage 恢复上次筛选条件 */
  explicitType?: boolean;
}): JSX.Element {
  // ===== 1. 猜你喜欢状态 =====
  const [forYouPayload, setForYouPayload] = useState<ForYouPayload | null>(null);
  const [forYouLoading, setForYouLoading] = useState(false);
  const [forYouError, setForYouError] = useState(false);
  const [forYouTab, setForYouTab] = useState<ForYouTabId>("all");
  const [forYouExpanded, setForYouExpanded] = useState(false);
  const [forYouLimits, setForYouLimits] = useState<Record<ForYouTabId, number>>({
    all: 20,
    movie: 20,
    tv: 20,
    anime: 20,
  });
  const [forYouDismissed, setForYouDismissed] = useState<Set<string>>(() => new Set());
  const [lastDismissed, setLastDismissed] = useState<DiscoverCard | null>(null);
  const [lastRated, setLastRated] = useState<RatedToast | null>(null);
  const [openFilterMenuKey, setOpenFilterMenuKey] = useState<string | null>(null);
  const feedbackMap = useTitleFeedbackMap();
  const forYouInflightRef = useRef(false);
  const undoTimerRef = useRef<number | null>(null);
  const rateTimerRef = useRef<number | null>(null);

  // ===== 2. 四维筛选发现状态 =====
  const [filter, setFilter] = useState<DiscoverFilterState>(initialFilterPage.filter);
  const [cards, setCards] = useState<DiscoverCard[]>(initialFilterPage.cards);
  const [loadedPage, setLoadedPage] = useState<number>(initialFilterPage.page);
  const [totalPages, setTotalPages] = useState<number>(initialFilterPage.totalPages);
  const [displayCount, setDisplayCount] = useState<number>(FILTER_BATCH_SIZE);
  const [filterLoading, setFilterLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [filterError, setFilterError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const filterSeqRef = useRef(0);
  const autoFillGuardRef = useRef<string>("");

  const loadForYou = useCallback(async (opts?: { rotation?: number; forceRefresh?: boolean }) => {
    if (forYouInflightRef.current) return;
    forYouInflightRef.current = true;
    setForYouLoading(true);
    setForYouError(false);
    try {
      const qs = new URLSearchParams();
      if (typeof opts?.rotation === "number" && opts.rotation > 0) {
        qs.set("rotate", String(opts.rotation));
      }
      if (opts?.forceRefresh) qs.set("refresh", "1");
      const query = qs.toString();
      const resp = await fetch(`/api/discover/for-you${query ? `?${query}` : ""}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = (await resp.json()) as ForYouPayload;
      setForYouPayload(data);
      setForYouLimits({ all: 20, movie: 20, tv: 20, anime: 20 });
    } catch {
      setForYouError(true);
    } finally {
      forYouInflightRef.current = false;
      setForYouLoading(false);
    }
  }, []);

  const fetchFiltered = useCallback(
    async (
      nextFilter: DiscoverFilterState,
      page: number,
      opts?: { append?: boolean; forceRefresh?: boolean },
    ) => {
      const seq = filterSeqRef.current + 1;
      filterSeqRef.current = seq;
      const isAppend = Boolean(opts?.append && page > 1);
      if (isAppend) {
        setLoadingMore(true);
      } else {
        autoFillGuardRef.current = "";
        setDisplayCount(FILTER_BATCH_SIZE);
        setFilterLoading(true);
      }
      setFilterError(false);

      try {
        const qs = new URLSearchParams({
          type: nextFilter.type,
          region: nextFilter.region,
          genre: nextFilter.genre,
          sort: nextFilter.sort,
          page: String(page),
        });
        if (opts?.forceRefresh) qs.set("refresh", "1");
        const resp = await fetch(`/api/discover/filter?${qs.toString()}`);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = (await resp.json()) as DiscoverFilterPage;
        if (filterSeqRef.current !== seq) return;
        setCards((prev) => (isAppend ? mergeUniqueCards(prev, data.cards ?? []) : (data.cards ?? [])));
        setLoadedPage(data.page ?? page);
        setTotalPages(data.totalPages ?? 1);
      } catch {
        if (filterSeqRef.current !== seq) return;
        setFilterError(true);
      } finally {
        if (filterSeqRef.current === seq) {
          setFilterLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [],
  );

  // 初始化：恢复降级屏蔽列表、上次筛选条件，并异步拉取「猜你喜欢」（以稳定 key 作依赖，避免路由刷新重置「换一批」状态）
  const initialFilterKey = `${initialFilterPage.filter.type}|${initialFilterPage.filter.region}|${initialFilterPage.filter.genre}|${initialFilterPage.filter.sort}`;
  useEffect(() => {
    void loadForYou({ rotation: 0 });

    try {
      const rawDismissed = window.localStorage.getItem("ms_discover_dismissed_fallback");
      if (rawDismissed) {
        const arr = JSON.parse(rawDismissed) as unknown;
        if (Array.isArray(arr)) {
          const valid = arr.filter((x): x is string => typeof x === "string" && /^(movie|tv):\d+$/.test(x));
          if (valid.length > 0) setForYouDismissed(new Set(valid));
        }
      }
    } catch {
      // ignore
    }

    if (!explicitType) {
      try {
        const savedRaw = window.sessionStorage.getItem(DISCOVER_FILTER_STORAGE_KEY);
        if (savedRaw) {
          const parsed = normalizeDiscoverFilter(JSON.parse(savedRaw) as Record<string, unknown>);
          const [initType, initRegion, initGenre, initSort] = initialFilterKey.split("|");
          const sameAsInitial =
            parsed.type === initType &&
            parsed.region === initRegion &&
            parsed.genre === initGenre &&
            parsed.sort === initSort;
          if (!sameAsInitial) {
            setFilter(parsed);
            void fetchFiltered(parsed, 1);
          }
        }
      } catch {
        // ignore
      }
    }

    return () => {
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
      if (rateTimerRef.current !== null) window.clearTimeout(rateTimerRef.current);
    };
  }, [explicitType, fetchFiltered, initialFilterKey, loadForYou]);

  const applyFilter = useCallback(
    (patch: Partial<DiscoverFilterState>) => {
      setFilter((prev) => {
        const next = normalizeDiscoverFilter({ ...prev, ...patch });
        if (
          next.type === prev.type &&
          next.region === prev.region &&
          next.genre === prev.genre &&
          next.sort === prev.sort
        ) {
          return prev;
        }
        try {
          window.sessionStorage.setItem(DISCOVER_FILTER_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore
        }
        void fetchFiltered(next, 1);
        return next;
      });
    },
    [fetchFiltered],
  );

  const handleResetFilter = () => {
    try {
      window.sessionStorage.removeItem(DISCOVER_FILTER_STORAGE_KEY);
    } catch {
      // ignore
    }
    setFilter(DEFAULT_DISCOVER_FILTER);
    void fetchFiltered(DEFAULT_DISCOVER_FILTER, 1);
  };

  const handleRefreshAll = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await fetch("/api/discover?clear=1", { method: "POST" });
      await Promise.all([
        fetchFiltered(filter, 1, { forceRefresh: true }),
        loadForYou({ rotation: forYouPayload?.rotation ?? 0, forceRefresh: true }),
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleShuffleForYou = useCallback(() => {
    const nextRotation = (forYouPayload?.rotation ?? 0) + 1;
    void loadForYou({ rotation: nextRotation });
  }, [forYouPayload?.rotation, loadForYou]);

  const handleDismissForYou = useCallback((card: DiscoverCard) => {
    const key = ratingItemKey(card.mediaType, card.tmdbId);
    setForYouDismissed((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    setLastDismissed(card);
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    undoTimerRef.current = window.setTimeout(() => {
      undoTimerRef.current = null;
      setLastDismissed(null);
    }, 5500);

    void fetch("/api/discover/for-you", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "dismiss", mediaType: card.mediaType, tmdbId: card.tmdbId }),
    })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
      })
      .catch(() => {
        try {
          const prevRaw = window.localStorage.getItem("ms_discover_dismissed_fallback");
          const prev = prevRaw ? (JSON.parse(prevRaw) as string[]) : [];
          const next = [...new Set([...prev, key])].slice(-500);
          window.localStorage.setItem("ms_discover_dismissed_fallback", JSON.stringify(next));
        } catch {
          // ignore
        }
      });
  }, []);

  const handleUndoDismissForYou = useCallback(() => {
    if (!lastDismissed) return;
    const target = lastDismissed;
    const key = ratingItemKey(target.mediaType, target.tmdbId);
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setLastDismissed(null);
    setForYouDismissed((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    try {
      const prevRaw = window.localStorage.getItem("ms_discover_dismissed_fallback");
      if (prevRaw) {
        const next = (JSON.parse(prevRaw) as string[]).filter((k) => k !== key);
        if (next.length > 0) {
          window.localStorage.setItem("ms_discover_dismissed_fallback", JSON.stringify(next));
        } else {
          window.localStorage.removeItem("ms_discover_dismissed_fallback");
        }
      }
    } catch {
      // ignore
    }
    void fetch("/api/discover/for-you", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "undismiss", mediaType: target.mediaType, tmdbId: target.tmdbId }),
    }).catch(() => undefined);
  }, [lastDismissed]);

  const handleCardRated = useCallback(
    (
      card: DiscoverCard,
      rating: TitleFeedbackRating | null,
      prevRating: TitleFeedbackRating | null,
      source: "for-you" | "filter",
    ) => {
      setLastRated({ card, rating, prevRating, source });
      if (rateTimerRef.current !== null) window.clearTimeout(rateTimerRef.current);
      rateTimerRef.current = window.setTimeout(() => {
        rateTimerRef.current = null;
        setLastRated(null);
      }, 5500);
    },
    [],
  );

  const handleUndoRated = useCallback(() => {
    if (!lastRated) return;
    const { card, prevRating } = lastRated;
    if (rateTimerRef.current !== null) {
      window.clearTimeout(rateTimerRef.current);
      rateTimerRef.current = null;
    }
    setLastRated(null);
    if (prevRating) {
      void saveTitleFeedback(cardFeedbackMeta(card), prevRating);
    } else {
      void clearTitleFeedback(card.mediaType, card.tmdbId);
    }
  }, [lastRated]);

  // 默认始终隐藏已入库/已追踪作品，专注发现新片
  const allVisibleFilteredCards = useMemo(() => {
    return cards.filter((c) => !trackedMap[ratingItemKey(c.mediaType, c.tmdbId)]);
  }, [cards, trackedMap]);

  const hasMorePages = loadedPage < totalPages && loadedPage < 5;

  // 自动补齐到 24 部（12×2 两整行，兼容 2/3/4/6/8/12 列网格）：单路每页 20 条或扣掉已入库不足时静默续拉下一页
  useEffect(() => {
    if (filterLoading || loadingMore || filterError || !hasMorePages) return;
    if (allVisibleFilteredCards.length >= displayCount) return;
    const guardKey = `${filterSignature(filter)}|p=${loadedPage}|t=${displayCount}`;
    if (autoFillGuardRef.current === guardKey) return;
    autoFillGuardRef.current = guardKey;
    void fetchFiltered(filter, loadedPage + 1, { append: true });
  }, [
    allVisibleFilteredCards.length,
    displayCount,
    fetchFiltered,
    filter,
    filterError,
    filterLoading,
    hasMorePages,
    loadedPage,
    loadingMore,
  ]);

  const visibleFilteredCards = useMemo(
    () => allVisibleFilteredCards.slice(0, displayCount),
    [allVisibleFilteredCards, displayCount],
  );

  const hasMoreInBuffer = allVisibleFilteredCards.length > displayCount;
  const canLoadMore = !filterLoading && !loadingMore && (hasMoreInBuffer || hasMorePages);
  const isDefault = isDefaultDiscoverFilter(filter);

  const handleLoadMoreFiltered = useCallback(() => {
    setDisplayCount((prev) => prev + FILTER_BATCH_SIZE);
  }, []);

  return (
    <div className="discover-hub">
      <ForYouShelfRow
        payload={forYouPayload}
        loading={forYouLoading}
        error={forYouError}
        activeTab={forYouTab}
        visibleLimit={forYouLimits[forYouTab]}
        expanded={forYouExpanded}
        dismissedKeys={forYouDismissed}
        feedbackMap={feedbackMap}
        lastDismissed={lastDismissed}
        lastRated={lastRated?.source === "for-you" ? lastRated : null}
        trackedMap={trackedMap}
        basePath={basePath}
        storageId={storageId}
        onSelectTab={setForYouTab}
        onLoadMore={() =>
          setForYouLimits((prev) => ({
            ...prev,
            [forYouTab]: Math.min(60, (prev[forYouTab] ?? 20) + 20),
          }))
        }
        onToggleExpand={() => setForYouExpanded((prev) => !prev)}
        onShuffle={handleShuffleForYou}
        onRetry={() => void loadForYou({ rotation: forYouPayload?.rotation ?? 0, forceRefresh: true })}
        onDismiss={handleDismissForYou}
        onUndoDismiss={handleUndoDismissForYou}
        onRated={(card, rating, prev) => handleCardRated(card, rating, prev, "for-you")}
        onUndoRated={handleUndoRated}
      />

      <section className="discover-filter-section" aria-label="筛选发现">
        <div className="discover-row-head">
          <div className="discover-row-title-group">
            <h3>筛选发现</h3>
            {visibleFilteredCards.length > 0 ? (
              <span className="discover-row-count">{visibleFilteredCards.length} 部</span>
            ) : null}
            {lastRated && lastRated.source === "filter" ? (
              <span className="discover-undo-chip" role="status">
                <span>
                  {lastRated.rating
                    ? `已标记《${lastRated.card.title}》${formatFeedbackLabel(lastRated.rating)} · 已更新推荐权重`
                    : `已取消《${lastRated.card.title}》看过标记`}
                </span>
                <button type="button" onClick={handleUndoRated}>
                  撤销
                </button>
              </span>
            ) : null}
          </div>
          <div className="discover-row-actions">
            {!isDefault ? (
              <button type="button" className="discover-expand-btn" onClick={handleResetFilter}>
                <RotateCcw size={13} aria-hidden />
                <span>重置筛选</span>
              </button>
            ) : null}
            <button
              type="button"
              className="discover-refresh-btn"
              onClick={() => void handleRefreshAll()}
              disabled={refreshing}
              title="刷新推荐缓存（平时 6 小时自动缓存）"
            >
              <RefreshCw size={13} className={refreshing ? "spin" : undefined} aria-hidden />
              <span>{refreshing ? "刷新中" : "刷新片单"}</span>
            </button>
          </div>
        </div>

        <div className="discover-filter-panel" role="region" aria-label="多维筛选条件">
          <div className="discover-filter-row">
            <span className="discover-filter-label">类型</span>
            <div className="discover-filter-pills" role="group" aria-label="按类型筛选">
              {FILTER_MEDIA_TYPES.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`discover-sub-pill${filter.type === opt.id ? " is-active" : ""}`}
                  aria-pressed={filter.type === opt.id}
                  onClick={() => applyFilter({ type: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="discover-filter-row">
            <span className="discover-filter-label">地区</span>
            <div className="discover-filter-pills" role="group" aria-label="按地区筛选">
              {FILTER_REGIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`discover-sub-pill${filter.region === opt.id ? " is-active" : ""}`}
                  aria-pressed={filter.region === opt.id}
                  onClick={() => applyFilter({ region: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="discover-filter-row">
            <span className="discover-filter-label">题材</span>
            <div className="discover-filter-pills" role="group" aria-label="按题材筛选">
              {FILTER_GENRES.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`discover-sub-pill${filter.genre === opt.id ? " is-active" : ""}`}
                  aria-pressed={filter.genre === opt.id}
                  onClick={() => applyFilter({ genre: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="discover-filter-row">
            <span className="discover-filter-label">排序</span>
            <div className="discover-filter-pills" role="group" aria-label="推荐排序">
              {FILTER_SORTS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`discover-sub-pill${filter.sort === opt.id ? " is-active" : ""}`}
                  aria-pressed={filter.sort === opt.id}
                  onClick={() => applyFilter({ sort: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {filterLoading && cards.length === 0 ? (
          <div className="discover-grid" aria-busy="true">
            {Array.from({ length: 12 }, (_, i) => (
              <div className="discover-skeleton-card" key={i}>
                <div className="skeleton discover-skeleton-poster" />
                <div className="skeleton discover-skeleton-line" />
                <div className="skeleton discover-skeleton-line is-short" />
              </div>
            ))}
          </div>
        ) : visibleFilteredCards.length === 0 ? (
          <div className="discover-row-empty">
            <span>
              {filterError
                ? "暂时无法拉取筛选结果，请稍后重试。"
                : cards.length > 0
                  ? "当前页作品均已入库，可点击「加载更多」查看下一批。"
                  : "当前组合暂无符合条件的作品，试试放宽部分筛选条件。"}
            </span>
            {filterError ? (
              <button
                type="button"
                className="discover-sub-pill"
                onClick={() => void fetchFiltered(filter, 1, { forceRefresh: true })}
              >
                重试
              </button>
            ) : cards.length > 0 && canLoadMore ? (
              <button
                type="button"
                className="discover-sub-pill"
                onClick={handleLoadMoreFiltered}
              >
                加载更多
              </button>
            ) : !isDefault ? (
              <button type="button" className="discover-sub-pill" onClick={handleResetFilter}>
                重置筛选
              </button>
            ) : null}
          </div>
        ) : (
          <div className={`discover-grid-wrap${filterLoading ? " is-shuffling" : ""}`}>
            <div className="discover-grid">
              {visibleFilteredCards.map((card) => {
                const posterSrc = tmdbImageUrl(card.posterPath, "w342");
                const key = ratingItemKey(card.mediaType, card.tmdbId);
                const href = cardHref(card, basePath, storageId, undefined);
                const tip = `${card.title}${card.year ? ` (${card.year})` : ""}${card.overview ? `\n${card.overview}` : ""}`;
                const fbRating = feedbackMap[key] ?? null;
                const isPopoverOpen = openFilterMenuKey === key;
                return (
                  <div
                    key={`flt_${card.mediaType}_${card.tmdbId}`}
                    className={`discover-card is-dismissable${isPopoverOpen ? " is-popover-open" : ""}`}
                  >
                    <div className="discover-poster">
                      <Link className="discover-poster-link" href={href} title={tip}>
                        {posterSrc ? (
                          <PosterImage
                            src={posterSrc}
                            alt=""
                            loading="lazy"
                            fallback={<Film size={24} aria-hidden />}
                          />
                        ) : (
                          <Film size={24} aria-hidden />
                        )}
                        <PosterFeedbackBadge rating={fbRating} />
                        <PosterRatingBadge tmdbScore={card.voteAverage} />
                      </Link>
                      <PosterFeedbackButton
                        meta={cardFeedbackMeta(card)}
                        currentRating={fbRating}
                        onRated={(rating, prev) => handleCardRated(card, rating, prev, "filter")}
                        onOpenChange={(open) => setOpenFilterMenuKey(open ? key : null)}
                      />
                    </div>
                    <Link className="discover-card-caption" href={href} title={tip}>
                      <span className="discover-title">{card.title}</span>
                      <span className="discover-meta">
                        {card.year ?? "—"} · {cardKindLabel(card)}
                      </span>
                    </Link>
                  </div>
                );
              })}
            </div>

            {canLoadMore || loadingMore ? (
              <div className="discover-grid-more-wrap">
                <button
                  type="button"
                  className="discover-grid-more-btn"
                  disabled={loadingMore}
                  onClick={handleLoadMoreFiltered}
                >
                  {loadingMore ? (
                    <>
                      <RefreshCw size={14} className="spin" aria-hidden />
                      <span>正在加载更多…</span>
                    </>
                  ) : (
                    <span>加载更多</span>
                  )}
                </button>
              </div>
            ) : null}
          </div>
        )}
      </section>

      <p className="discover-footer-note">片单与评分来自 TMDB · 本地缓存 6 小时</p>
    </div>
  );
}

function ForYouShelfRow({
  payload,
  loading,
  error,
  activeTab,
  visibleLimit,
  expanded,
  dismissedKeys,
  feedbackMap,
  lastDismissed,
  lastRated,
  trackedMap,
  basePath,
  storageId,
  onSelectTab,
  onLoadMore,
  onToggleExpand,
  onShuffle,
  onRetry,
  onDismiss,
  onUndoDismiss,
  onRated,
  onUndoRated,
}: {
  payload: ForYouPayload | null;
  loading: boolean;
  error: boolean;
  activeTab: ForYouTabId;
  visibleLimit: number;
  expanded: boolean;
  dismissedKeys: ReadonlySet<string>;
  feedbackMap: Readonly<Record<string, TitleFeedbackRating>>;
  lastDismissed: DiscoverCard | null;
  lastRated: RatedToast | null;
  trackedMap: Record<string, TrackedBadgeInfo>;
  basePath: string;
  storageId?: string | undefined;
  onSelectTab: (tab: ForYouTabId) => void;
  onLoadMore: () => void;
  onToggleExpand: () => void;
  onShuffle: () => void;
  onRetry: () => void;
  onDismiss: (card: DiscoverCard) => void;
  onUndoDismiss: () => void;
  onRated: (card: DiscoverCard, rating: TitleFeedbackRating | null, prev: TitleFeedbackRating | null) => void;
  onUndoRated: () => void;
}): JSX.Element | null {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [canPrev, setCanPrev] = useState(false);
  const [canNext, setCanNext] = useState(false);
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);

  const pool = useMemo(() => {
    const raw = payload?.tabs[activeTab] ?? [];
    return raw.filter((c) => {
      const k = ratingItemKey(c.mediaType, c.tmdbId);
      return !dismissedKeys.has(k) && !trackedMap[k] && !(k in feedbackMap);
    });
  }, [payload, activeTab, dismissedKeys, trackedMap, feedbackMap]);

  const cards = useMemo(() => pool.slice(0, visibleLimit), [pool, visibleLimit]);
  const totalPages = Math.max(1, Math.min(3, Math.ceil(pool.length / 20)));
  const currentPage = Math.max(1, Math.ceil(cards.length / 20));
  const canLoadMore = !loading && pool.length > cards.length && cards.length < 60;

  const updateScrollButtons = useCallback(() => {
    const el = trackRef.current;
    if (!el || expanded) {
      setCanPrev(false);
      setCanNext(false);
      return;
    }
    setCanPrev(el.scrollLeft > 8);
    setCanNext(el.scrollLeft + el.clientWidth < el.scrollWidth - 12);
  }, [expanded]);

  useEffect(() => {
    updateScrollButtons();
    const el = trackRef.current;
    if (!el) return;
    const onResize = () => updateScrollButtons();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [cards.length, expanded, activeTab, payload?.rotation, updateScrollButtons]);

  useEffect(() => {
    if (trackRef.current) {
      trackRef.current.scrollTo({ left: 0, behavior: "auto" });
    }
  }, [activeTab, payload?.rotation]);

  const scrollTrack = (direction: -1 | 1) => {
    const el = trackRef.current;
    if (!el) return;
    const delta = Math.max(360, Math.round(el.clientWidth * 0.82)) * direction;
    el.scrollBy({ left: delta, behavior: "smooth" });
  };

  if (payload && !payload.hasLibrary) {
    return null;
  }

  const isLoadingInitial = !payload && (loading || !error);
  const isShuffling = Boolean(payload && loading);
  const hasAnyPool = Boolean(
    payload &&
      (payload.tabs.all.length > 0 ||
        payload.tabs.movie.length > 0 ||
        payload.tabs.tv.length > 0 ||
        payload.tabs.anime.length > 0),
  );
  if (payload && !loading && !hasAnyPool && !lastDismissed && !lastRated && payload.rotation === 0) {
    return null;
  }

  return (
    <section className="discover-row" aria-label="猜你喜欢">
      <div className="discover-row-head">
        <div className="discover-row-title-group">
          <h3>猜你喜欢</h3>
          <div className="discover-row-pills" role="group" aria-label="猜你喜欢 分类切换">
            {FOR_YOU_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={`discover-sub-pill${tab.id === activeTab ? " is-active" : ""}`}
                aria-pressed={tab.id === activeTab}
                onClick={() => onSelectTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          {cards.length > 0 ? <span className="discover-row-count">{cards.length} 部</span> : null}
          {lastDismissed ? (
            <span className="discover-undo-chip" role="status">
              <span>已隐藏《{lastDismissed.title}》</span>
              <button type="button" onClick={onUndoDismiss}>
                撤销
              </button>
            </span>
          ) : null}
          {lastRated ? (
            <span className="discover-undo-chip" role="status">
              <span>
                {lastRated.rating
                  ? `已标记《${lastRated.card.title}》${formatFeedbackLabel(lastRated.rating)} · 已更新推荐权重`
                  : `已取消《${lastRated.card.title}》看过标记`}
              </span>
              <button type="button" onClick={onUndoRated}>
                撤销
              </button>
            </span>
          ) : null}
        </div>
        <div className="discover-row-actions">
          {payload || error ? (
            <button
              type="button"
              className="discover-expand-btn"
              onClick={onShuffle}
              disabled={loading}
              title="轮换种子片单，换一批推荐"
            >
              {isShuffling ? (
                <RefreshCw size={13} className="spin" aria-hidden />
              ) : (
                <Shuffle size={13} aria-hidden />
              )}
              <span>{isShuffling ? "换片中" : "换一批"}</span>
            </button>
          ) : null}
          {cards.length > 0 ? (
            <button
              type="button"
              className="discover-expand-btn"
              onClick={onToggleExpand}
              aria-pressed={expanded}
            >
              {expanded ? (
                <>
                  <Rows3 size={13} aria-hidden />
                  <span>收起横滑</span>
                </>
              ) : (
                <>
                  <LayoutGrid size={13} aria-hidden />
                  <span>展开网格</span>
                </>
              )}
            </button>
          ) : null}
        </div>
      </div>

      {isLoadingInitial ? (
        <div className="discover-track is-skeleton" aria-busy="true">
          {Array.from({ length: 10 }, (_, i) => (
            <div className="discover-skeleton-card" key={i}>
              <div className="skeleton discover-skeleton-poster" />
              <div className="skeleton discover-skeleton-line" />
              <div className="skeleton discover-skeleton-line is-short" />
            </div>
          ))}
        </div>
      ) : cards.length === 0 ? (
        <div className="discover-row-empty">
          <span>
            {error
              ? "暂时无法生成推荐，请稍后重试。"
              : "当前分类暂无更多新推荐，可点右上角「换一批」试试。"}
          </span>
          {error ? (
            <button type="button" className="discover-sub-pill" onClick={onRetry}>
              重试
            </button>
          ) : (
            <button type="button" className="discover-sub-pill" onClick={onShuffle} disabled={loading}>
              换一批
            </button>
          )}
        </div>
      ) : (
        <div
          className={`discover-track-wrap${expanded ? " is-expanded" : ""}${isShuffling ? " is-shuffling" : ""}`}
        >
          {!expanded && canPrev ? (
            <button
              type="button"
              className="discover-rail-arrow is-prev"
              aria-label="向左滚动 猜你喜欢"
              onClick={() => scrollTrack(-1)}
            >
              <ChevronLeft size={20} aria-hidden />
            </button>
          ) : null}

          <div
            ref={trackRef}
            className={expanded ? "discover-grid" : "discover-track"}
            onScroll={updateScrollButtons}
          >
            {cards.map((card) => {
              const posterSrc = tmdbImageUrl(card.posterPath, "w342");
              const key = ratingItemKey(card.mediaType, card.tmdbId);
              const href = cardHref(card, basePath, storageId, undefined);
              const tip = `${card.title}${card.year ? ` (${card.year})` : ""}${card.recommendationReason ? `\n${card.recommendationReason}` : ""}${card.overview ? `\n${card.overview}` : ""}`;
              const isPopoverOpen = openMenuKey === key;
              return (
                <div
                  key={`fy_${activeTab}_${card.mediaType}_${card.tmdbId}`}
                  className={`discover-card is-dismissable${isPopoverOpen ? " is-popover-open" : ""}`}
                >
                  <div className="discover-poster">
                    <Link className="discover-poster-link" href={href} title={tip}>
                      {posterSrc ? (
                        <PosterImage
                          src={posterSrc}
                          alt=""
                          loading="lazy"
                          fallback={<Film size={24} aria-hidden />}
                        />
                      ) : (
                        <Film size={24} aria-hidden />
                      )}
                      <PosterRatingBadge tmdbScore={card.voteAverage} />
                    </Link>
                    <PosterFeedbackButton
                      meta={cardFeedbackMeta(card)}
                      currentRating={feedbackMap[key] ?? null}
                      hasRightSibling
                      onRated={(rating, prev) => onRated(card, rating, prev)}
                      onOpenChange={(open) => setOpenMenuKey(open ? key : null)}
                    />
                    <button
                      type="button"
                      className="discover-dismiss-btn"
                      title="不感兴趣，以后不再推荐"
                      aria-label={`不感兴趣：${card.title}`}
                      onClick={() => onDismiss(card)}
                    >
                      <X size={13} strokeWidth={2.4} aria-hidden />
                    </button>
                  </div>
                  <Link className="discover-card-caption" href={href} title={tip}>
                    <span className="discover-title">{card.title}</span>
                    <span className="discover-meta">
                      {card.year ?? "—"} · {cardKindLabel(card)}
                    </span>
                    {card.recommendationReason ? (
                      <span className="discover-reason" title={card.recommendationReason}>
                        {card.recommendationReason}
                      </span>
                    ) : null}
                  </Link>
                </div>
              );
            })}

            {canLoadMore ? (
              <button type="button" className="discover-load-more" onClick={onLoadMore}>
                <span className="discover-load-more-box">
                  <strong>+{Math.min(20, pool.length - cards.length)}</strong>
                  <span>加载更多</span>
                  <small>
                    第 {Math.min(totalPages, currentPage + 1)} / {totalPages} 页
                  </small>
                </span>
              </button>
            ) : null}
          </div>

          {!expanded && canNext ? (
            <button
              type="button"
              className="discover-rail-arrow is-next"
              aria-label="向右滚动 猜你喜欢"
              onClick={() => scrollTrack(1)}
            >
              <ChevronRight size={20} aria-hidden />
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
