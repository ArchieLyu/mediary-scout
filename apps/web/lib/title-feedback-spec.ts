/**
 * Netflix 风格「看过」四档评价共享定义（纯数据与纯函数，前后端安全复用，不含 Node/DB 依赖）。
 */

export type TitleFeedbackRating = "love" | "like" | "meh" | "dislike";
export type TitleFeedbackCategory = "movie" | "tv" | "anime";

export interface TitleFeedbackOption {
  value: TitleFeedbackRating;
  label: string;
  shortLabel: string;
  tone: "love" | "like" | "meh" | "dislike";
}

export const TITLE_FEEDBACK_OPTIONS: readonly TitleFeedbackOption[] = [
  { value: "love", label: "非常喜欢", shortLabel: "超爱", tone: "love" },
  { value: "like", label: "喜欢", shortLabel: "喜欢", tone: "like" },
  { value: "meh", label: "一般", shortLabel: "一般", tone: "meh" },
  { value: "dislike", label: "不喜欢", shortLabel: "不喜", tone: "dislike" },
];

export const FEEDBACK_RATING_RANK: Record<TitleFeedbackRating, number> = {
  love: 4,
  like: 3,
  meh: 2,
  dislike: 1,
};

export function isTitleFeedbackRating(value: unknown): value is TitleFeedbackRating {
  return value === "love" || value === "like" || value === "meh" || value === "dislike";
}

export function getFeedbackOption(rating: TitleFeedbackRating | null | undefined): TitleFeedbackOption | null {
  if (!rating) return null;
  return TITLE_FEEDBACK_OPTIONS.find((opt) => opt.value === rating) ?? null;
}

export function formatFeedbackLabel(rating: TitleFeedbackRating): string {
  return getFeedbackOption(rating)?.label ?? rating;
}

/** 构造与评分/筛选统一的键（movie:<id> 或 tv:<id>），避免 TMDB 双命名空间碰撞。 */
export function titleFeedbackItemKey(mediaType: "movie" | "tv" | "anime", tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${Math.trunc(tmdbId)}`;
}
