import type { DiscoverCard, ForYouTabId } from "./discover-catalog";

export const TMDB_ANIMATION_GENRE_ID = 16;
export const TMDB_DOCUMENTARY_GENRE_ID = 99;
export const TMDB_VARIETY_GENRE_IDS: ReadonlySet<number> = new Set([10764, 10767]);

/** 统一根据 TMDB mediaType 与 genre_ids 判定卡片角标类型与所属胶囊。 */
export function classifyDiscoverBadge(
  mediaType: "movie" | "tv",
  genreIds: readonly number[],
): { badgeKind: DiscoverCard["badgeKind"]; tab: Exclude<ForYouTabId, "all"> } {
  if (genreIds.includes(TMDB_ANIMATION_GENRE_ID)) {
    return { badgeKind: "anime", tab: "anime" };
  }
  if (mediaType === "tv" && genreIds.some((id) => TMDB_VARIETY_GENRE_IDS.has(id))) {
    return { badgeKind: "variety", tab: "tv" };
  }
  if (genreIds.includes(TMDB_DOCUMENTARY_GENRE_ID)) {
    return { badgeKind: "doc", tab: mediaType === "movie" ? "movie" : "tv" };
  }
  return mediaType === "movie"
    ? { badgeKind: "movie", tab: "movie" }
    : { badgeKind: "tv", tab: "tv" };
}

export interface ParsedTmdbDiscoverRow {
  card: DiscoverCard;
  genreIds: number[];
  originalLanguage: string | null;
  releaseDate: string;
  adult: boolean;
}

/** 统一解析单个 TMDB 列表条目（供筛选墙与「猜你喜欢」共同复用，消除字段解析重复）。 */
export function parseTmdbDiscoverRow(
  entry: unknown,
  mediaType: "movie" | "tv",
  options?: { requirePoster?: boolean },
): ParsedTmdbDiscoverRow | null {
  if (typeof entry !== "object" || entry === null) return null;
  const row = entry as Record<string, unknown>;
  const tmdbId = typeof row.id === "number" && Number.isFinite(row.id) ? Math.trunc(row.id) : null;
  const title =
    typeof row.title === "string" && row.title.trim()
      ? row.title.trim()
      : typeof row.name === "string" && row.name.trim()
        ? row.name.trim()
        : null;
  const posterPath =
    typeof row.poster_path === "string" && row.poster_path.trim() ? row.poster_path.trim() : null;
  if (tmdbId === null || tmdbId <= 0 || !title) return null;
  if (options?.requirePoster && !posterPath) return null;

  const genreIds = Array.isArray(row.genre_ids)
    ? row.genre_ids.filter((g): g is number => typeof g === "number" && Number.isFinite(g))
    : [];
  const { badgeKind } = classifyDiscoverBadge(mediaType, genreIds);

  const originalTitle =
    typeof row.original_title === "string" && row.original_title.trim()
      ? row.original_title.trim()
      : typeof row.original_name === "string" && row.original_name.trim()
        ? row.original_name.trim()
        : null;
  const releaseDate =
    typeof row.release_date === "string" && row.release_date.trim().length >= 4
      ? row.release_date.trim()
      : typeof row.first_air_date === "string" && row.first_air_date.trim().length >= 4
        ? row.first_air_date.trim()
        : "";
  const yearNum = releaseDate.length >= 4 ? Number(releaseDate.slice(0, 4)) : NaN;
  const voteRaw = typeof row.vote_average === "number" && Number.isFinite(row.vote_average) ? row.vote_average : 0;
  const voteCount =
    typeof row.vote_count === "number" && Number.isFinite(row.vote_count)
      ? Math.max(0, Math.trunc(row.vote_count))
      : 0;
  const voteAverage = voteRaw > 0 && voteRaw <= 10 ? Math.round(voteRaw * 10) / 10 : null;
  const originalLanguage =
    typeof row.original_language === "string" && row.original_language.trim()
      ? row.original_language.trim().toLowerCase()
      : null;

  return {
    card: {
      tmdbId,
      title,
      originalTitle,
      year: Number.isFinite(yearNum) ? yearNum : null,
      posterPath,
      backdropPath:
        typeof row.backdrop_path === "string" && row.backdrop_path.trim() ? row.backdrop_path.trim() : null,
      overview: typeof row.overview === "string" ? row.overview.trim() : "",
      voteAverage,
      voteCount,
      mediaType,
      badgeKind,
      genreIds,
      originalLanguage,
    },
    genreIds,
    originalLanguage,
    releaseDate,
    adult: row.adult === true,
  };
}
