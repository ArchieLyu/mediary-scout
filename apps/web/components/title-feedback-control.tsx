"use client";

import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { Check, ChevronDown, Meh, ThumbsDown, ThumbsUp, X } from "lucide-react";
import {
  TITLE_FEEDBACK_OPTIONS,
  formatFeedbackLabel,
  titleFeedbackItemKey,
  type TitleFeedbackCategory,
  type TitleFeedbackRating,
} from "../lib/title-feedback-spec";

// ===== 客户端轻量共享 store：全站同步四档评价状态，只拉一次 GET /api/feedback =====

let feedbackMapState: Record<string, TitleFeedbackRating> = {};
let feedbackLoaded = false;
let feedbackLoadingPromise: Promise<void> | null = null;
const feedbackListeners = new Set<() => void>();

function notifyFeedbackListeners(): void {
  for (const fn of feedbackListeners) fn();
}

export async function ensureFeedbackMapLoaded(force = false): Promise<void> {
  if (feedbackLoaded && !force) return;
  if (feedbackLoadingPromise && !force) return feedbackLoadingPromise;
  feedbackLoadingPromise = (async () => {
    try {
      const resp = await fetch("/api/feedback", { cache: "no-store" });
      if (!resp.ok) return;
      const data = (await resp.json()) as { feedbackMap?: Record<string, TitleFeedbackRating> };
      if (data.feedbackMap && typeof data.feedbackMap === "object") {
        feedbackMapState = { ...data.feedbackMap };
        feedbackLoaded = true;
        notifyFeedbackListeners();
      }
    } catch {
      // 网络失败保持现有内存态
    } finally {
      feedbackLoadingPromise = null;
    }
  })();
  return feedbackLoadingPromise;
}

export function setClientFeedbackLocal(key: string, rating: TitleFeedbackRating | null): void {
  if (rating === null) {
    if (!(key in feedbackMapState)) return;
    const next = { ...feedbackMapState };
    delete next[key];
    feedbackMapState = next;
  } else {
    feedbackMapState = { ...feedbackMapState, [key]: rating };
  }
  notifyFeedbackListeners();
}

export function useTitleFeedbackMap(): Record<string, TitleFeedbackRating> {
  const [snapshot, setSnapshot] = useState<Record<string, TitleFeedbackRating>>(feedbackMapState);

  useEffect(() => {
    const listener = () => setSnapshot(feedbackMapState);
    feedbackListeners.add(listener);
    if (feedbackLoaded) {
      setSnapshot(feedbackMapState);
    } else {
      void ensureFeedbackMapLoaded();
    }
    return () => {
      feedbackListeners.delete(listener);
    };
  }, []);

  return snapshot;
}

export interface FeedbackMetaPayload {
  tmdbId: number;
  mediaType: "movie" | "tv";
  category?: TitleFeedbackCategory | undefined;
  title?: string | undefined;
  year?: number | null | undefined;
  posterPath?: string | null | undefined;
  genreIds?: number[] | undefined;
  originalLanguage?: string | null | undefined;
}

export async function saveTitleFeedback(
  meta: FeedbackMetaPayload,
  rating: TitleFeedbackRating,
): Promise<boolean> {
  const key = titleFeedbackItemKey(meta.mediaType, meta.tmdbId);
  const prev = feedbackMapState[key] ?? null;
  setClientFeedbackLocal(key, rating);
  try {
    const resp = await fetch("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tmdbId: meta.tmdbId,
        mediaType: meta.mediaType,
        rating,
        ...(meta.category ? { category: meta.category } : {}),
        ...(meta.title ? { title: meta.title } : {}),
        ...(meta.year ? { year: meta.year } : {}),
        ...(meta.posterPath ? { posterPath: meta.posterPath } : {}),
        ...(meta.genreIds && meta.genreIds.length > 0 ? { genreIds: meta.genreIds } : {}),
        ...(meta.originalLanguage ? { originalLanguage: meta.originalLanguage } : {}),
      }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return true;
  } catch {
    setClientFeedbackLocal(key, prev);
    return false;
  }
}

export async function clearTitleFeedback(
  mediaType: "movie" | "tv",
  tmdbId: number,
): Promise<boolean> {
  const key = titleFeedbackItemKey(mediaType, tmdbId);
  const prev = feedbackMapState[key] ?? null;
  setClientFeedbackLocal(key, null);
  try {
    const qs = new URLSearchParams({
      mediaType,
      tmdbId: String(Math.trunc(tmdbId)),
    });
    const resp = await fetch(`/api/feedback?${qs.toString()}`, { method: "DELETE" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return true;
  } catch {
    setClientFeedbackLocal(key, prev);
    return false;
  }
}

/** Netflix 风格双赞图标（用于「非常喜欢」），保持与 Lucide 图标一致的线条重量。 */
function DoubleThumbsUpIcon({ size = 14, filled = false }: { size?: number; filled?: boolean }): JSX.Element {
  return (
    <span
      className="tfb-double-thumb"
      style={{ width: size + 5, height: size }}
      aria-hidden
    >
      <ThumbsUp
        size={Math.max(10, size - 2)}
        fill={filled ? "currentColor" : "none"}
        strokeWidth={2.2}
        className="tfb-thumb-back"
      />
      <ThumbsUp
        size={Math.max(10, size - 2)}
        fill={filled ? "currentColor" : "none"}
        strokeWidth={2.2}
        className="tfb-thumb-front"
      />
    </span>
  );
}

export function FeedbackIcon({
  rating,
  size = 13,
}: {
  rating: TitleFeedbackRating;
  size?: number;
}): JSX.Element {
  if (rating === "love") return <DoubleThumbsUpIcon size={size} filled />;
  if (rating === "like") return <ThumbsUp size={size} strokeWidth={2.2} aria-hidden />;
  if (rating === "meh") return <Meh size={size} strokeWidth={2.1} aria-hidden />;
  return <ThumbsDown size={size} strokeWidth={2.2} aria-hidden />;
}

/** 海报左上角小巧精致的已评价角标（筛选发现与媒体库复用）。 */
export function PosterFeedbackBadge({
  rating,
}: {
  rating: TitleFeedbackRating | null | undefined;
}): JSX.Element | null {
  if (!rating) return null;
  const label = formatFeedbackLabel(rating);
  return (
    <span
      className={`poster-feedback-badge tone-${rating}`}
      title={`已标记看过 · ${label}`}
      aria-label={`已标记看过：${label}`}
    >
      <FeedbackIcon rating={rating} size={11} />
    </span>
  );
}

/** 影片详情页主标记入口：无论是否已入库都显示，支持标记、改评与撤销。 */
export function TitleFeedbackButton({
  tmdbId,
  mediaType,
  category,
  title,
  year,
  posterPath,
  initialRating = null,
}: {
  tmdbId: number;
  mediaType: "movie" | "tv";
  category?: TitleFeedbackCategory | undefined;
  title: string;
  year?: number | null | undefined;
  posterPath?: string | null | undefined;
  initialRating?: TitleFeedbackRating | null | undefined;
}): JSX.Element {
  const key = titleFeedbackItemKey(mediaType, tmdbId);
  const map = useTitleFeedbackMap();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [localFallback, setLocalFallback] = useState<TitleFeedbackRating | null>(initialRating);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (initialRating !== null && initialRating !== undefined && !(key in feedbackMapState)) {
      setClientFeedbackLocal(key, initialRating);
    }
    setLocalFallback(initialRating ?? null);
  }, [initialRating, key]);

  const currentRating: TitleFeedbackRating | null =
    key in map ? (map[key] ?? null) : feedbackLoaded ? null : localFallback;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const handleSelect = async (next: TitleFeedbackRating) => {
    if (saving) return;
    setSaving(true);
    setOpen(false);
    try {
      if (currentRating === next) {
        await clearTitleFeedback(mediaType, tmdbId);
      } else {
        await saveTitleFeedback(
          { tmdbId, mediaType, category, title, year, posterPath },
          next,
        );
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="tfb-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`secondary-button tfb-trigger${currentRating ? ` is-rated tone-${currentRating}` : ""}`}
        aria-expanded={open}
        aria-haspopup="menu"
        disabled={saving}
        onClick={() => setOpen((prev) => !prev)}
      >
        {currentRating ? (
          <>
            <FeedbackIcon rating={currentRating} size={14} />
            <span>看过 · {formatFeedbackLabel(currentRating)}</span>
          </>
        ) : (
          <>
            <Check size={14} aria-hidden />
            <span>标记看过</span>
          </>
        )}
        <ChevronDown size={13} className={`tfb-chevron${open ? " is-open" : ""}`} aria-hidden />
      </button>

      {open ? (
        <div className="tfb-menu" role="menu" aria-label="标记看过并评价">
          {TITLE_FEEDBACK_OPTIONS.map((opt) => {
            const active = currentRating === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={`tfb-option tone-${opt.tone}${active ? " is-active" : ""}`}
                onClick={() => void handleSelect(opt.value)}
                title={active ? "再次点击取消标记" : `标记为「${opt.label}」`}
              >
                <FeedbackIcon rating={opt.value} size={14} />
                <span>{opt.label}</span>
              </button>
            );
          })}
          {currentRating ? (
            <button
              type="button"
              role="menuitem"
              className="tfb-clear-btn"
              onClick={() => void handleSelect(currentRating)}
            >
              <X size={13} aria-hidden />
              <span>取消标记</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** 首页海报卡右上角快捷「看过」标记按钮 + 紧凑四档浮层。 */
export function PosterFeedbackButton({
  meta,
  currentRating,
  onRated,
  onOpenChange,
  hasRightSibling = false,
}: {
  meta: FeedbackMetaPayload;
  currentRating: TitleFeedbackRating | null;
  onRated?: ((rating: TitleFeedbackRating | null, prevRating: TitleFeedbackRating | null) => void) | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  /** 若右侧紧邻「✕ 不感兴趣」按钮，自动向左偏移留出间距 */
  hasRightSibling?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const setMenuOpen = useCallback(
    (next: boolean) => {
      setOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, setMenuOpen]);

  const handlePick = (rating: TitleFeedbackRating) => {
    const prev = currentRating;
    setMenuOpen(false);
    if (prev === rating) {
      onRated?.(null, prev);
      void clearTitleFeedback(meta.mediaType, meta.tmdbId);
    } else {
      onRated?.(rating, prev);
      void saveTitleFeedback(meta, rating);
    }
  };

  return (
    <div
      className={`poster-fb-wrap${hasRightSibling ? " has-right-sibling" : ""}${open ? " is-open" : ""}`}
      ref={wrapRef}
    >
      <button
        type="button"
        className={`discover-fb-btn${currentRating ? ` is-rated tone-${currentRating}` : ""}`}
        title={currentRating ? `已看过 · ${formatFeedbackLabel(currentRating)}（点击修改）` : "标记看过并评价"}
        aria-label={currentRating ? `修改评价：${meta.title ?? ""}` : `标记看过：${meta.title ?? ""}`}
        aria-expanded={open}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setMenuOpen(!open);
        }}
      >
        {currentRating ? (
          <FeedbackIcon rating={currentRating} size={11} />
        ) : (
          <Check size={13} strokeWidth={2.4} aria-hidden />
        )}
      </button>

      {open ? (
        <div
          className="poster-fb-popover"
          role="menu"
          aria-label="选择观影评价"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          {TITLE_FEEDBACK_OPTIONS.map((opt) => {
            const active = currentRating === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={`poster-fb-pill tone-${opt.tone}${active ? " is-active" : ""}`}
                title={active ? `再次点击取消「${opt.label}」` : opt.label}
                onClick={() => handlePick(opt.value)}
              >
                <FeedbackIcon rating={opt.value} size={12} />
                <span>{opt.shortLabel}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
