/**
 * 发现页与评分体系共享类型与纯函数（前后端安全复用，不含 Node/DB 依赖）。
 */

export interface DiscoverCard {
  tmdbId: number;
  title: string;
  originalTitle: string | null;
  year: number | null;
  posterPath: string | null;
  backdropPath: string | null;
  overview: string;
  /** TMDB 十分制评分（保留 1 位小数）；0 或缺失为 null。 */
  voteAverage: number | null;
  voteCount: number;
  mediaType: "movie" | "tv";
  badgeKind: "movie" | "tv" | "anime" | "doc" | "variety";
  /** 可选 TMDB 题材 ID 列表（标记「看过」时免查 TMDB 直接写入品味画像）。 */
  genreIds?: number[];
  /** 可选 TMDB 原始语言代码（如 ja / ko / en / zh）。 */
  originalLanguage?: string | null;
  /** 仅「猜你喜欢」返回的一句话推荐理由（如 `因为你非常喜欢《绝命毒师》`）。 */
  recommendationReason?: string | null;
}

export function ratingItemKey(mediaType: "movie" | "tv" | "anime", tmdbId: number): string {
  return `${mediaType === "movie" ? "movie" : "tv"}:${tmdbId}`;
}

export interface ExternalRatingEntry {
  score: number | null;
  count: number | null;
}

/** 「猜你喜欢」四个切换胶囊标识（前后端共享，不含 Node 依赖） */
export type ForYouTabId = "all" | "movie" | "tv" | "anime";

export const FOR_YOU_TABS: readonly { id: ForYouTabId; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "movie", label: "电影" },
  { id: "tv", label: "剧集" },
  { id: "anime", label: "动漫" },
];

export interface ForYouPayload {
  /** 当前账号媒体库是否至少有 1 部已入库/追踪作品；为 false 时前端隐藏该栏。 */
  hasLibrary: boolean;
  /** 当前批次轮换序号（点击「换一批」递增）。 */
  rotation: number;
  /** 本次实际参与推荐计算的种子片数量。 */
  seedCount: number;
  /** 当前账号已标记「不感兴趣」的条目总数。 */
  dismissedCount: number;
  cachedAt: string;
  /** 一次性返回 4 个胶囊的完整候选池（各最多 60 部），前端切胶囊与 +20 均零延迟。 */
  tabs: Record<ForYouTabId, DiscoverCard[]>;
}
