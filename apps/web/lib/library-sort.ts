/**
 * 媒体库多维度排序纯函数与展示辅助（无 Node/DB 依赖，前后端与单测均可复用）。
 */

import { ratingItemKey } from "./discover-catalog";
import { FEEDBACK_RATING_RANK, type TitleFeedbackRating } from "./title-feedback-spec";

export type LibrarySortBy = "added" | "last_played" | "feedback" | "rating" | "year" | "title";
export type LibrarySortDir = "desc" | "asc";

export const LIBRARY_SORT_OPTIONS: ReadonlyArray<{ value: LibrarySortBy; label: string; defaultDir: LibrarySortDir }> = [
  { value: "added", label: "加入日期", defaultDir: "desc" },
  { value: "last_played", label: "上次观看", defaultDir: "desc" },
  { value: "feedback", label: "我的评价", defaultDir: "desc" },
  { value: "rating", label: "TMDB 评分", defaultDir: "desc" },
  { value: "year", label: "上映年份", defaultDir: "desc" },
  { value: "title", label: "片名", defaultDir: "asc" },
];

export const LIBRARY_SORT_BY_STORAGE_KEY = "ms_library_sort_by";
export const LIBRARY_SORT_DIR_STORAGE_KEY = "ms_library_sort_dir";

export function isLibrarySortBy(value: string | null | undefined): value is LibrarySortBy {
  return (
    value === "added" ||
    value === "last_played" ||
    value === "feedback" ||
    value === "rating" ||
    value === "year" ||
    value === "title"
  );
}

export function defaultSortDirFor(sortBy: LibrarySortBy): LibrarySortDir {
  return sortBy === "title" ? "asc" : "desc";
}

export interface SortableLibraryEntry {
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  tmdbRating?: number | null | undefined;
  addedAt?: string | null | undefined;
  lastPlayedAt?: string | null | undefined;
  feedbackRating?: TitleFeedbackRating | null | undefined;
}

function parseTimestamp(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

const ZH_COLLATOR = new Intl.Collator("zh-Hans-CN");

function compareTitle(a: string, b: string): number {
  return ZH_COLLATOR.compare(a, b);
}

function resolveTmdbScore(
  entry: SortableLibraryEntry,
  tmdbFallbackScores?: ReadonlyMap<string, number | null>,
): number | null {
  const primary = entry.tmdbRating;
  if (typeof primary === "number" && Number.isFinite(primary) && primary > 0) return primary;
  const fb = tmdbFallbackScores?.get(ratingItemKey(entry.type, entry.tmdbId));
  return typeof fb === "number" && Number.isFinite(fb) && fb > 0 ? fb : null;
}

/** 按选定维度排序，不修改原数组；缺失值（未观看 / 暂无评分 / 无加入时间）始终沉底。
 *  使用 Schwartzian 变换将 Date.parse / 评分 / 评价键的提取从 O(N log N) 降为 O(N)。 */
export function sortLibraryEntries<T extends SortableLibraryEntry>(
  entries: readonly T[],
  options: {
    sortBy: LibrarySortBy;
    sortDir: LibrarySortDir;
    tmdbFallbackScores?: ReadonlyMap<string, number | null>;
    feedbackMap?: Readonly<Record<string, TitleFeedbackRating>>;
  },
): T[] {
  const { sortBy, sortDir, tmdbFallbackScores, feedbackMap } = options;
  const sign = sortDir === "asc" ? 1 : -1;

  const keyed = entries.map((entry) => {
    let primary: number | null = null;
    let secondaryAdded: number | null = null;
    if (sortBy === "year") {
      primary = Number.isFinite(entry.year) && entry.year > 0 ? entry.year : null;
    } else if (sortBy === "added") {
      primary = parseTimestamp(entry.addedAt);
    } else if (sortBy === "last_played") {
      primary = parseTimestamp(entry.lastPlayedAt);
      secondaryAdded = parseTimestamp(entry.addedAt);
    } else if (sortBy === "feedback") {
      const rating = entry.feedbackRating ?? feedbackMap?.[ratingItemKey(entry.type, entry.tmdbId)] ?? null;
      primary = rating ? FEEDBACK_RATING_RANK[rating] : null;
    } else if (sortBy === "rating") {
      primary = resolveTmdbScore(entry, tmdbFallbackScores);
    }
    return { entry, primary, secondaryAdded };
  });

  keyed.sort((a, b) => {
    if (sortBy === "title") {
      return compareTitle(a.entry.title, b.entry.title) * sign;
    }
    if (a.primary === null && b.primary === null) {
      if (sortBy === "last_played") {
        if (a.secondaryAdded !== null && b.secondaryAdded !== null && a.secondaryAdded !== b.secondaryAdded) {
          return b.secondaryAdded - a.secondaryAdded;
        }
        if (a.secondaryAdded !== null) return -1;
        if (b.secondaryAdded !== null) return 1;
      }
      return compareTitle(a.entry.title, b.entry.title);
    }
    if (a.primary === null) return 1;
    if (b.primary === null) return -1;
    if (a.primary !== b.primary) return (a.primary - b.primary) * sign;
    return compareTitle(a.entry.title, b.entry.title);
  });

  return keyed.map((k) => k.entry);
}

/** 格式化「上次观看」简短提示（如 `3小时前看过` / `12月7日看过`）。 */
export function formatLastPlayedHint(iso: string | null | undefined, nowMs: number = Date.now()): string | null {
  const ms = parseTimestamp(iso);
  if (ms === null) return null;
  const diffMin = Math.floor((nowMs - ms) / 60_000);
  if (diffMin < 5) return "刚刚看过";
  if (diffMin < 60) return `${diffMin}分钟前看过`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前看过`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return "昨天看过";
  if (diffDay < 7) return `${diffDay}天前看过`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日看过`;
}
