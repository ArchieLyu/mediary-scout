"use client";

import { useEffect, useState, type JSX } from "react";
import { Star } from "lucide-react";
import { ratingItemKey, type ExternalRatingEntry } from "../lib/discover-catalog";

/** 前端进程内共享 TMDB 评分补齐缓存（仅用于媒体库中少量尚未缓存 voteAverage 的旧条目） */
const clientTmdbCache = new Map<string, ExternalRatingEntry>();
const listeners = new Set<() => void>();
const inflightKeys = new Set<string>();

function notifySubscribers(): void {
  for (const fn of listeners) fn();
}

export function getCachedTmdbRating(key: string): ExternalRatingEntry | undefined {
  return clientTmdbCache.get(key);
}

export function useRatingCacheVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const fn = () => setVersion((v) => v + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return version;
}

/** 批量补齐媒体库中缺少 TMDB 评分的少量影片（自动去重，每批最多 20 条）。 */
export async function requestMissingTmdbRatings(
  items: ReadonlyArray<{ tmdbId: number; mediaType: "movie" | "tv" | "anime" }>,
): Promise<void> {
  const todo: Array<{ tmdbId: number; mediaType: "movie" | "tv"; key: string }> = [];
  const seen = new Set<string>();
  for (const it of items) {
    const mt: "movie" | "tv" = it.mediaType === "movie" ? "movie" : "tv";
    const key = ratingItemKey(mt, it.tmdbId);
    if (seen.has(key) || clientTmdbCache.has(key) || inflightKeys.has(key)) continue;
    seen.add(key);
    todo.push({ tmdbId: it.tmdbId, mediaType: mt, key });
  }
  if (todo.length === 0) return;

  const CHUNK = 20;
  for (let i = 0; i < todo.length; i += CHUNK) {
    const slice = todo.slice(i, i + CHUNK);
    for (const s of slice) inflightKeys.add(s.key);
    try {
      const resp = await fetch("/api/ratings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: slice.map(({ tmdbId, mediaType }) => ({ tmdbId, mediaType })),
        }),
      });
      if (!resp.ok) continue;
      const data = (await resp.json()) as { ratings?: Record<string, ExternalRatingEntry> };
      const map = data.ratings ?? {};
      for (const s of slice) {
        if (map[s.key]) clientTmdbCache.set(s.key, map[s.key]!);
      }
      notifySubscribers();
    } catch {
      // 网络波动静默忽略
    } finally {
      for (const s of slice) inflightKeys.delete(s.key);
    }
  }
}

/** 封面左下角磨砂 TMDB 评分徽章（发现页与媒体库共用）。 */
export function PosterRatingBadge({
  tmdbScore,
}: {
  tmdbScore: number | null | undefined;
}): JSX.Element | null {
  if (typeof tmdbScore !== "number" || !Number.isFinite(tmdbScore) || tmdbScore <= 0) {
    return null;
  }
  const text = tmdbScore.toFixed(1);
  const isHigh = tmdbScore >= 8.0;
  return (
    <span
      className={`poster-rating-badge tone-tmdb${isHigh ? " is-high" : ""}`}
      title={`TMDB 评分 ${text}`}
    >
      <Star size={10} fill="currentColor" aria-hidden />
      <span>{text}</span>
    </span>
  );
}
