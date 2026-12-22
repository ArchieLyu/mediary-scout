/**
 * 发现页多维筛选规格（纯数据与纯函数，前后端安全复用，不含 Node/DB 依赖）。
 */
import type { DiscoverCard } from "./discover-catalog";
import { parseTmdbDiscoverRow } from "./tmdb-discover-row";

export type FilterMediaType = "all" | "movie" | "tv" | "anime" | "variety";
export type FilterRegion = "all" | "US" | "JP" | "KR" | "CN" | "HK" | "TW";
export type FilterGenre = "all" | "drama" | "crime" | "mystery_thriller" | "comedy" | "scifi";
export type FilterSort = "hot" | "latest" | "top";

export interface DiscoverFilterState {
  type: FilterMediaType;
  region: FilterRegion;
  genre: FilterGenre;
  sort: FilterSort;
}

export const DEFAULT_DISCOVER_FILTER: DiscoverFilterState = {
  type: "all",
  region: "all",
  genre: "all",
  sort: "hot",
};

export interface DiscoverFilterPage {
  filter: DiscoverFilterState;
  page: number;
  totalPages: number;
  cards: DiscoverCard[];
  cachedAt: string;
}

export const FILTER_MEDIA_TYPES: readonly { id: FilterMediaType; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "movie", label: "电影" },
  { id: "tv", label: "剧集" },
  { id: "anime", label: "动漫" },
  { id: "variety", label: "综艺" },
];

export const FILTER_REGIONS: readonly { id: FilterRegion; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "US", label: "美国" },
  { id: "JP", label: "日本" },
  { id: "KR", label: "韩国" },
  { id: "CN", label: "中国大陆" },
  { id: "HK", label: "香港" },
  { id: "TW", label: "台湾" },
];

/** 严格按用户指定顺序：剧情、犯罪、悬疑惊悚、喜剧、科幻 */
export const FILTER_GENRES: readonly { id: FilterGenre; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "drama", label: "剧情" },
  { id: "crime", label: "犯罪" },
  { id: "mystery_thriller", label: "悬疑惊悚" },
  { id: "comedy", label: "喜剧" },
  { id: "scifi", label: "科幻" },
];

export const FILTER_SORTS: readonly { id: FilterSort; label: string }[] = [
  { id: "hot", label: "近期热门" },
  { id: "latest", label: "最新上线" },
  { id: "top", label: "高分口碑" },
];

export const DISCOVER_FILTER_STORAGE_KEY = "ms_discover_filter_v2";

const VALID_TYPES = new Set<string>(FILTER_MEDIA_TYPES.map((x) => x.id));
const VALID_REGIONS = new Set<string>(FILTER_REGIONS.map((x) => x.id));
const VALID_GENRES = new Set<string>(FILTER_GENRES.map((x) => x.id));
const VALID_SORTS = new Set<string>(FILTER_SORTS.map((x) => x.id));

export function normalizeDiscoverFilter(raw: Partial<Record<keyof DiscoverFilterState, unknown>>): DiscoverFilterState {
  const type = typeof raw.type === "string" && VALID_TYPES.has(raw.type) ? (raw.type as FilterMediaType) : "all";
  const region = typeof raw.region === "string" && VALID_REGIONS.has(raw.region) ? (raw.region as FilterRegion) : "all";
  const genre = typeof raw.genre === "string" && VALID_GENRES.has(raw.genre) ? (raw.genre as FilterGenre) : "all";
  const sort = typeof raw.sort === "string" && VALID_SORTS.has(raw.sort) ? (raw.sort as FilterSort) : "hot";
  return { type, region, genre, sort };
}

export function isDefaultDiscoverFilter(filter: DiscoverFilterState): boolean {
  return (
    filter.type === DEFAULT_DISCOVER_FILTER.type &&
    filter.region === DEFAULT_DISCOVER_FILTER.region &&
    filter.genre === DEFAULT_DISCOVER_FILTER.genre &&
    filter.sort === DEFAULT_DISCOVER_FILTER.sort
  );
}

export function discoverFilterCacheKey(filter: DiscoverFilterState, page: number): string {
  return `t=${filter.type}|r=${filter.region}|g=${filter.genre}|s=${filter.sort}|p=${page}`;
}

function daysOffsetIso(now: Date, deltaDays: number): string {
  return new Date(now.getTime() + deltaDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const PURE_DRAMA_EXCLUDE = "16,99,10762,10763,10764,10766,10767";
const NOISE_TV_EXCLUDE = "10763,10766,10767";
const VARIETY_EXCLUDE = "16,10762,10763,10766";
const VARIETY_GENRE_IDS = ["10764", "10767"] as const;

const MOVIE_GENRE_ID: Record<Exclude<FilterGenre, "all">, { single: string; multi: string }> = {
  drama: { single: "18", multi: "18" },
  crime: { single: "80", multi: "80" },
  mystery_thriller: { single: "9648", multi: "9648|53" },
  comedy: { single: "35", multi: "35" },
  scifi: { single: "878", multi: "878" },
};

const TV_GENRE_ID: Record<Exclude<FilterGenre, "all">, string> = {
  drama: "18",
  crime: "80",
  mystery_thriller: "9648",
  comedy: "35",
  scifi: "10765",
};

export interface FilterTmdbRequest {
  mediaType: "movie" | "tv";
  path: "/discover/movie" | "/discover/tv";
  query: Record<string, string>;
}

/** 根据四维筛选条件构造 1–2 个 TMDB discover 请求（支持自动降档兜底）。 */
export function buildFilterTmdbRequests(
  rawFilter: DiscoverFilterState,
  now: Date,
  page: number,
  opts?: { relaxed?: boolean },
): FilterTmdbRequest[] {
  const filter = normalizeDiscoverFilter(rawFilter);
  const relaxed = opts?.relaxed === true;
  const nearFutureCeil = daysOffsetIso(now, 14);
  const isSmallRegion = filter.region === "HK" || filter.region === "TW";
  const isAsianRegion = filter.region === "JP" || filter.region === "KR" || filter.region === "CN";
  const isVariety = filter.type === "variety";
  const isNarrow =
    isSmallRegion ||
    (filter.region !== "all" && filter.genre !== "all") ||
    isVariety;

  const buildOne = (mediaType: "movie" | "tv", overrideWithGenres?: string): FilterTmdbRequest => {
    const q: Record<string, string> = {
      language: "zh-CN",
      include_adult: "false",
      page: String(page),
    };

    if (filter.region !== "all") {
      q.with_origin_country = filter.region;
    }

    if (overrideWithGenres) {
      q.with_genres = overrideWithGenres;
    } else {
      // 组合类型限定词（动漫=16）与细分题材
      const requiredGenres: string[] = [];
      if (filter.type === "anime") requiredGenres.push("16");

      if (filter.genre !== "all") {
        if (mediaType === "movie") {
          // TMDB with_genres 不能在同一参数里混用 `,` 与 `|`，已有前置类型时使用单 ID
          const spec = MOVIE_GENRE_ID[filter.genre];
          requiredGenres.push(requiredGenres.length > 0 ? spec.single : spec.multi);
        } else {
          requiredGenres.push(TV_GENRE_ID[filter.genre]);
        }
      }
      if (requiredGenres.length > 0) {
        q.with_genres = requiredGenres.join(",");
      }
    }

    if (mediaType === "tv") {
      if (filter.type === "tv") {
        q.without_genres = PURE_DRAMA_EXCLUDE;
      } else if (isVariety) {
        q.without_genres = VARIETY_EXCLUDE;
      } else {
        q.without_genres = NOISE_TV_EXCLUDE;
      }
    }

    const dateKey = mediaType === "movie" ? "primary_release_date" : "first_air_date";
    q[`${dateKey}.lte`] = nearFutureCeil;

    if (filter.sort === "hot") {
      q.sort_by = "popularity.desc";
      if (!relaxed) {
        q["vote_count.gte"] = isVariety ? "2" : isNarrow ? "3" : isAsianRegion ? "8" : "20";
      }
    } else if (filter.sort === "latest") {
      q.sort_by = `${dateKey}.desc`;
      const lookbackDays = relaxed ? 1095 : isSmallRegion || isNarrow ? 730 : 365;
      q[`${dateKey}.gte`] = daysOffsetIso(now, -lookbackDays);
      if (isVariety) {
        if (!relaxed) q["vote_count.gte"] = "1";
      } else {
        q["vote_count.gte"] = relaxed
          ? "1"
          : isNarrow
            ? "3"
            : filter.region === "all" && filter.genre === "all"
              ? "15"
              : "6";
      }
    } else {
      // top: 高分口碑
      q.sort_by = "vote_average.desc";
      q["vote_average.gte"] = relaxed ? "6.0" : "6.8";
      if (isVariety) {
        q["vote_count.gte"] = relaxed ? "3" : isSmallRegion || isAsianRegion ? "5" : "15";
      } else if (relaxed) {
        q["vote_count.gte"] = "5";
      } else if (isSmallRegion) {
        q["vote_count.gte"] = "15";
      } else if (isAsianRegion) {
        q["vote_count.gte"] = "35";
      } else if (filter.genre !== "all" || filter.type === "anime") {
        q["vote_count.gte"] = "120";
      } else {
        q["vote_count.gte"] = mediaType === "movie" ? "500" : "250";
      }
    }

    return {
      mediaType,
      path: mediaType === "movie" ? "/discover/movie" : "/discover/tv",
      query: q,
    };
  };

  if (isVariety) {
    // 综艺覆盖真人秀(10764) + 脱口秀/访谈(10767)；与具体题材组合时拆双路避免混用 `,` 与 `|`
    if (filter.genre === "all") {
      return [buildOne("tv", VARIETY_GENRE_IDS.join("|"))];
    }
    const tvGenre = TV_GENRE_ID[filter.genre];
    return VARIETY_GENRE_IDS.map((varietyId) => buildOne("tv", `${varietyId},${tvGenre}`));
  }

  const targets: Array<"movie" | "tv"> =
    filter.type === "movie"
      ? ["movie"]
      : filter.type === "tv"
        ? ["tv"]
        : ["movie", "tv"];

  return targets.map((mediaType) => buildOne(mediaType));
}

export interface ParsedFilterCard {
  card: DiscoverCard;
  releaseDate: string;
}

/** 将单个 TMDB discover 响应映射为带精确 badgeKind（自动识别动漫/综艺/纪录片）的卡片数组。 */
export function parseFilterDiscoverResponse(
  raw: unknown,
  mediaType: "movie" | "tv",
): { items: ParsedFilterCard[]; totalPages: number } {
  if (typeof raw !== "object" || raw === null) return { items: [], totalPages: 1 };
  const record = raw as Record<string, unknown>;
  const results = Array.isArray(record.results) ? record.results : [];
  const totalPagesRaw =
    typeof record.total_pages === "number" && Number.isFinite(record.total_pages)
      ? Math.max(1, Math.min(5, Math.trunc(record.total_pages)))
      : 1;

  const seen = new Set<number>();
  const items: ParsedFilterCard[] = [];
  for (const entry of results) {
    const parsed = parseTmdbDiscoverRow(entry, mediaType, { requirePoster: true });
    if (!parsed || seen.has(parsed.card.tmdbId)) continue;
    seen.add(parsed.card.tmdbId);
    items.push({ card: parsed.card, releaseDate: parsed.releaseDate });
  }
  return { items, totalPages: totalPagesRaw };
}

/** 合并电影与剧集两路筛选结果：hot 交错、latest 按日期倒序、top 按评分降序。 */
export function mergeFilterStreams(
  streams: readonly (readonly ParsedFilterCard[])[],
  sort: FilterSort,
): DiscoverCard[] {
  const nonEmpty = streams.filter((s) => s.length > 0);
  if (nonEmpty.length === 0) return [];
  if (nonEmpty.length === 1) return nonEmpty[0]!.map((x) => x.card);

  const seen = new Set<string>();
  const dedup = (list: readonly ParsedFilterCard[]): DiscoverCard[] => {
    const out: DiscoverCard[] = [];
    for (const item of list) {
      const k = `${item.card.mediaType}:${item.card.tmdbId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item.card);
    }
    return out;
  };

  if (sort === "hot") {
    const interleaved: ParsedFilterCard[] = [];
    const maxLen = Math.max(...nonEmpty.map((s) => s.length));
    for (let i = 0; i < maxLen; i += 1) {
      for (const s of nonEmpty) {
        if (s[i]) interleaved.push(s[i]!);
      }
    }
    return dedup(interleaved);
  }

  const combined = nonEmpty.flat();
  if (sort === "latest") {
    combined.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate) || b.card.voteCount - a.card.voteCount);
    return dedup(combined);
  }

  // top: 高分降序，同分按评分人数降序
  combined.sort(
    (a, b) =>
      (b.card.voteAverage ?? 0) - (a.card.voteAverage ?? 0) ||
      b.card.voteCount - a.card.voteCount ||
      a.card.tmdbId - b.card.tmdbId,
  );
  return dedup(combined);
}
