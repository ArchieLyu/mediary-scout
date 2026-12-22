import { describe, expect, it } from "vitest";
import {
  DEFAULT_DISCOVER_FILTER,
  FILTER_GENRES,
  FILTER_MEDIA_TYPES,
  FILTER_REGIONS,
  FILTER_SORTS,
  buildFilterTmdbRequests,
  mergeFilterStreams,
  normalizeDiscoverFilter,
  parseFilterDiscoverResponse,
} from "./discover-filter-spec";
import {
  FOR_YOU_TABS,
  buildSignalSignature,
  buildTasteProfile,
  classifyCandidate,
  computeTasteMultiplier,
  parseRecommendationResults,
  rankForYouCandidates,
  scoreLibrarySeeds,
  selectBalancedSeeds,
  type LibrarySeedInput,
  type RawRecCandidate,
  type SelectedSeed,
} from "./discover-for-you";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { formatLastPlayedHint, sortLibraryEntries, type SortableLibraryEntry } from "./library-sort";

describe("library multi-dimensional sorting", () => {
  const sample: SortableLibraryEntry[] = [
    { tmdbId: 1, title: "天蝎", year: 2014, type: "tv", tmdbRating: 7.8, addedAt: "2026-12-03T10:00:00Z", lastPlayedAt: null },
    { tmdbId: 2, title: "人生七年", year: 1964, type: "tv", tmdbRating: 8.6, addedAt: "2026-12-07T13:00:00Z", lastPlayedAt: "2026-12-06T08:00:00Z" },
    { tmdbId: 3, title: "妻子的资格", year: 2012, type: "tv", tmdbRating: null, addedAt: "2026-12-05T12:00:00Z", lastPlayedAt: "2026-12-07T09:00:00Z" },
  ];

  it("sorts by added date desc without mutating input", () => {
    const sorted = sortLibraryEntries(sample, { sortBy: "added", sortDir: "desc" });
    expect(sorted.map((s) => s.title)).toEqual(["人生七年", "妻子的资格", "天蝎"]);
    expect(sample[0]?.title).toBe("天蝎");
  });

  it("sorts by last_played putting watched titles first and unwatched by added desc", () => {
    const sorted = sortLibraryEntries(sample, { sortBy: "last_played", sortDir: "desc" });
    expect(sorted.map((s) => s.title)).toEqual(["妻子的资格", "人生七年", "天蝎"]);
  });

  it("sorts by TMDB rating with fallback map and keeps unrated entries at the end", () => {
    const base = sortLibraryEntries(sample, { sortBy: "rating", sortDir: "desc" });
    expect(base.map((s) => s.title)).toEqual(["人生七年", "天蝎", "妻子的资格"]);

    const fallback = new Map<string, number | null>([["tv:3", 8.9]]);
    const enriched = sortLibraryEntries(sample, { sortBy: "rating", sortDir: "desc", tmdbFallbackScores: fallback });
    expect(enriched.map((s) => s.title)).toEqual(["妻子的资格", "人生七年", "天蝎"]);
  });

  it("sorts by year asc/desc and formats relative last-played hints", () => {
    const asc = sortLibraryEntries(sample, { sortBy: "year", sortDir: "asc" });
    expect(asc.map((s) => s.year)).toEqual([1964, 2012, 2014]);

    const now = Date.parse("2026-12-07T12:00:00Z");
    expect(formatLastPlayedHint("2026-12-07T11:58:00Z", now)).toBe("刚刚看过");
    expect(formatLastPlayedHint("2026-12-07T09:00:00Z", now)).toBe("3小时前看过");
    expect(formatLastPlayedHint("2026-12-06T10:00:00Z", now)).toBe("昨天看过");
    expect(formatLastPlayedHint(null, now)).toBeNull();
  });
});

describe("for-you personalized recommendations", () => {
  const nowMs = Date.parse("2026-12-08T00:00:00Z");
  const day = 24 * 60 * 60 * 1000;

  it("exposes 4 tabs in order: 全部 / 电影 / 剧集 / 动漫", () => {
    expect(FOR_YOU_TABS.map((t) => t.label)).toEqual(["全部", "电影", "剧集", "动漫"]);
    expect(classifyCandidate("tv", [16, 18])).toEqual({ badgeKind: "anime", tab: "anime" });
    expect(classifyCandidate("movie", [16, 14])).toEqual({ badgeKind: "anime", tab: "anime" });
    expect(classifyCandidate("tv", [10764])).toEqual({ badgeKind: "variety", tab: "tv" });
    expect(classifyCandidate("tv", [10767])).toEqual({ badgeKind: "variety", tab: "tv" });
    expect(classifyCandidate("tv", [99])).toEqual({ badgeKind: "doc", tab: "tv" });
    expect(classifyCandidate("movie", [99])).toEqual({ badgeKind: "doc", tab: "movie" });
    expect(classifyCandidate("movie", [18])).toEqual({ badgeKind: "movie", tab: "movie" });
    expect(classifyCandidate("tv", [80])).toEqual({ badgeKind: "tv", tab: "tv" });
  });

  it("weights completed/watched titles above unwatched added and briefly clicked titles with recency decay", () => {
    const inputs: LibrarySeedInput[] = [
      {
        tmdbId: 1,
        baseType: "movie",
        category: "movie",
        addedAtMs: nowMs - 2 * day,
        lastPlayedAtMs: nowMs - 1 * day,
        playedCount: 1,
        meaningfulCount: 1,
        startedCount: 1,
        maxRatio: 1,
      },
      {
        tmdbId: 2,
        baseType: "movie",
        category: "movie",
        addedAtMs: nowMs - 2 * day,
        lastPlayedAtMs: null,
        playedCount: 0,
        meaningfulCount: 0,
        startedCount: 0,
        maxRatio: 0,
      },
      {
        tmdbId: 3,
        baseType: "movie",
        category: "movie",
        addedAtMs: nowMs - 2 * day,
        lastPlayedAtMs: nowMs - 1 * day,
        playedCount: 0,
        meaningfulCount: 0,
        startedCount: 1,
        maxRatio: 0.05,
      },
      {
        tmdbId: 4,
        baseType: "movie",
        category: "movie",
        addedAtMs: nowMs - 180 * day,
        lastPlayedAtMs: nowMs - 180 * day,
        playedCount: 1,
        meaningfulCount: 1,
        startedCount: 1,
        maxRatio: 1,
      },
    ];
    const scored = scoreLibrarySeeds(inputs, nowMs);
    expect(scored.map((s) => s.tmdbId)).toEqual([1, 4, 2, 3]);
    expect(scored[0]!.weight).toBeGreaterThan(scored[1]!.weight);
    expect(scored[2]!.weight).toBeGreaterThan(scored[3]!.weight);
  });

  it("balances movie/tv/anime quotas and switches small buckets to page 2 on rotation", () => {
    const mk = (id: number, category: "movie" | "tv" | "anime", w: number) => ({
      tmdbId: id,
      baseType: category === "movie" ? ("movie" as const) : ("tv" as const),
      category,
      addedAtMs: nowMs,
      lastPlayedAtMs: nowMs,
      playedCount: 1,
      meaningfulCount: 1,
      startedCount: 1,
      maxRatio: 1,
      key: `${category === "movie" ? "movie" : "tv"}:${id}`,
      weight: w,
    });
    const seeds = [
      ...Array.from({ length: 8 }, (_, i) => mk(100 + i, "tv", 4 - i * 0.1)),
      ...Array.from({ length: 6 }, (_, i) => mk(200 + i, "movie", 3.5 - i * 0.1)),
      ...Array.from({ length: 3 }, (_, i) => mk(300 + i, "anime", 3.0 - i * 0.1)),
    ];

    const r0 = selectBalancedSeeds(seeds, { maxSeeds: 10, rotation: 0 });
    expect(r0).toHaveLength(10);
    expect(r0.filter((s) => s.category === "tv")).toHaveLength(4);
    expect(r0.filter((s) => s.category === "movie")).toHaveLength(3);
    expect(r0.filter((s) => s.category === "anime")).toHaveLength(3);
    expect(r0.every((s) => s.recPage === 1)).toBe(true);

    const r1 = selectBalancedSeeds(seeds, { maxSeeds: 10, rotation: 1 });
    // tv 与 movie 切换到新一批种子，anime 仅有 3 部则自动翻到第 2 页
    expect(r1.filter((s) => s.category === "tv").map((s) => s.tmdbId)).toEqual([104, 105, 106, 107]);
    expect(r1.filter((s) => s.category === "movie").map((s) => s.tmdbId)).toEqual([203, 204, 205]);
    expect(r1.filter((s) => s.category === "anime").every((s) => s.recPage === 2)).toBe(true);
  });

  it("filters owned/dismissed/low-quality/future items, boosts cross-seed hits, and caps single-seed spam", () => {
    const mkSeed = (tmdbId: number, baseType: "movie" | "tv", category: "movie" | "tv" | "anime", weight: number): SelectedSeed => ({
      tmdbId,
      baseType,
      category,
      addedAtMs: nowMs,
      lastPlayedAtMs: nowMs,
      playedCount: 1,
      meaningfulCount: 1,
      startedCount: 1,
      maxRatio: 1,
      key: `${baseType}:${tmdbId}`,
      weight,
      recPage: 1,
    });
    const mkCand = (
      id: number,
      mediaType: "movie" | "tv",
      opts?: Partial<{
        vote: number;
        count: number;
        poster: string | null;
        genres: number[];
        lang: string;
        date: string;
        adult: boolean;
      }>,
    ): RawRecCandidate => ({
      card: {
        tmdbId: id,
        title: `作品_${id}`,
        originalTitle: null,
        year: 2024,
        posterPath: opts?.poster === undefined ? `/p${id}.jpg` : opts.poster,
        backdropPath: null,
        overview: "",
        voteAverage: opts?.vote ?? 7.8,
        voteCount: opts?.count ?? 120,
        mediaType,
        badgeKind: classifyCandidate(mediaType, opts?.genres ?? []).badgeKind,
      },
      genreIds: opts?.genres ?? [],
      originalLanguage: opts?.lang ?? "en",
      releaseDate: opts?.date ?? "2024-05-01",
      adult: opts?.adult ?? false,
    });

    const s1 = mkSeed(1, "movie", "movie", 3.5);
    const s2 = mkSeed(2, "movie", "movie", 3.0);
    const s3 = mkSeed(3, "tv", "anime", 3.2);

    const parsed = parseRecommendationResults(
      {
        results: [
          {
            id: 500,
            title: "交叉命中大片",
            release_date: "2023-03-01",
            poster_path: "/500.jpg",
            genre_ids: [18],
            original_language: "ko",
            vote_average: 8.1,
            vote_count: 85,
          },
        ],
      },
      "movie",
    );
    expect(parsed).toHaveLength(1);

    const ranked = rankForYouCandidates({
      batches: [
        {
          seed: s1,
          source: "recommendations",
          items: [
            mkCand(10, "movie"), // owned -> excluded
            mkCand(11, "movie"), // dismissed -> excluded
            mkCand(12, "movie", { poster: null }), // no poster -> excluded
            mkCand(13, "movie", { vote: 4.5 }), // low score -> excluded
            mkCand(14, "movie", { date: "2027-08-01" }), // far future -> excluded
            mkCand(15, "movie", { vote: 7.5 }),
            mkCand(16, "movie", { vote: 7.5 }),
            mkCand(17, "movie", { vote: 7.5 }),
            mkCand(18, "movie", { vote: 7.5 }),
            mkCand(19, "movie", { vote: 7.5 }),
            parsed[0]!, // rank 10 in s1
          ],
        },
        // 同种子 similar 命中 15，不应错误叠加为多种子共现
        { seed: s1, source: "similar", items: [mkCand(15, "movie", { vote: 7.5 })] },
        // s2 也推荐 500 -> 多种子交叉命中应跃居电影榜第一
        { seed: s2, source: "recommendations", items: [mkCand(20, "movie", { vote: 7.4 }), parsed[0]!] },
        {
          seed: s3,
          source: "recommendations",
          items: [
            mkCand(30, "tv", { genres: [16], lang: "ja", count: 12, vote: 8.3 }),
            mkCand(31, "tv", { genres: [10763], vote: 8.5 }), // news -> excluded
            mkCand(32, "tv", { genres: [10766, 18], vote: 7.2 }), // soap -> excluded
          ],
        },
      ],
      ownedKeys: new Set(["movie:10"]),
      dismissedKeys: new Set(["movie:11"]),
      nowMs,
    });

    const movieIds = ranked.movie.map((c) => c.tmdbId);
    expect(movieIds[0]).toBe(500);
    expect(movieIds).not.toContain(10);
    expect(movieIds).not.toContain(11);
    expect(movieIds).not.toContain(12);
    expect(movieIds).not.toContain(13);
    expect(movieIds).not.toContain(14);
    expect(ranked.anime.map((c) => c.tmdbId)).toEqual([30]);
    expect(ranked.tv).toHaveLength(0);
    // 「全部」首屏交错纳入电影与动漫，不被单一高权品类独占
    expect(ranked.all.slice(0, 2).map((c) => c.badgeKind).sort()).toEqual(["anime", "movie"]);

    const sig1 = buildSignalSignature({
      ownedKeys: new Set(["movie:1"]),
      latestAddedAtMs: 100,
      latestPlayedAtMs: 200,
      playedRows: 1,
      totalProgressRows: 2,
    });
    const sig2 = buildSignalSignature({
      ownedKeys: new Set(["movie:1"]),
      latestAddedAtMs: 100,
      latestPlayedAtMs: 300,
      playedRows: 1,
      totalProgressRows: 2,
    });
    expect(sig1).not.toBe(sig2);
  });
});

describe("multi-dimensional filter discovery", () => {
  const now = new Date("2026-12-08T00:00:00Z");

  it("matches user-specified filter options and exact genre ordering", () => {
    expect(FILTER_MEDIA_TYPES.map((x) => x.label)).toEqual(["全部", "电影", "剧集", "动漫", "综艺"]);
    expect(FILTER_REGIONS.map((x) => x.label)).toEqual(["全部", "美国", "日本", "韩国", "中国大陆", "香港", "台湾"]);
    expect(FILTER_GENRES.map((x) => x.label)).toEqual(["全部", "剧情", "犯罪", "悬疑惊悚", "喜剧", "科幻"]);
    expect(FILTER_SORTS.map((x) => x.label)).toEqual(["近期热门", "最新上线", "高分口碑"]);
  });

  it("normalizes filters and builds safe TMDB genre queries without mixing comma and pipe", () => {
    const normalized = normalizeDiscoverFilter({ type: "movie", region: "INVALID" });
    expect(normalized.type).toBe("movie");
    expect(normalized.region).toBe("all");
    // 旧版残留的 type: "doc" 自动安全回退到 "all"
    expect(normalizeDiscoverFilter({ type: "doc" }).type).toBe("all");

    const defaultReqs = buildFilterTmdbRequests(DEFAULT_DISCOVER_FILTER, now, 1);
    expect(defaultReqs.map((r) => r.path)).toEqual(["/discover/movie", "/discover/tv"]);
    expect(defaultReqs[0]!.query.sort_by).toBe("popularity.desc");

    const animeMystery = buildFilterTmdbRequests(
      { type: "anime", region: "JP", genre: "mystery_thriller", sort: "top" },
      now,
      1,
    );
    expect(animeMystery).toHaveLength(2);
    expect(animeMystery[0]!.query.with_genres).toBe("16,9648");
    expect(animeMystery[1]!.query.with_genres).toBe("16,9648");
    expect(animeMystery[1]!.query.with_origin_country).toBe("JP");
    expect(animeMystery[1]!.query.sort_by).toBe("vote_average.desc");

    const tvKrScifi = buildFilterTmdbRequests(
      { type: "tv", region: "KR", genre: "scifi", sort: "latest" },
      now,
      1,
    );
    expect(tvKrScifi).toHaveLength(1);
    expect(tvKrScifi[0]!.path).toBe("/discover/tv");
    expect(tvKrScifi[0]!.query.with_genres).toBe("10765");
    expect(tvKrScifi[0]!.query.sort_by).toBe("first_air_date.desc");

    // 综艺 + 全部题材：单路 /discover/tv 合并真人秀(10764) + 脱口秀(10767)
    const varietyAll = buildFilterTmdbRequests(
      { type: "variety", region: "CN", genre: "all", sort: "hot" },
      now,
      1,
    );
    expect(varietyAll).toHaveLength(1);
    expect(varietyAll[0]!.path).toBe("/discover/tv");
    expect(varietyAll[0]!.query.with_genres).toBe("10764|10767");
    expect(varietyAll[0]!.query.without_genres).toBe("16,10762,10763,10766");
    expect(varietyAll[0]!.query["vote_count.gte"]).toBe("2");

    // 综艺 + 具体题材：拆双路避免混用 `,` 与 `|`，且亚洲高分门槛调优为 5 票
    const varietyComedyTop = buildFilterTmdbRequests(
      { type: "variety", region: "KR", genre: "comedy", sort: "top" },
      now,
      1,
    );
    expect(varietyComedyTop).toHaveLength(2);
    expect(varietyComedyTop.map((r) => r.path)).toEqual(["/discover/tv", "/discover/tv"]);
    expect(varietyComedyTop.map((r) => r.query.with_genres)).toEqual(["10764,35", "10767,35"]);
    expect(varietyComedyTop[0]!.query["vote_count.gte"]).toBe("5");
  });

  it("parses anime/variety/doc badges accurately and merges dual streams per sort mode", () => {
    const mov = parseFilterDiscoverResponse(
      {
        total_pages: 9,
        results: [
          { id: 1, title: "科幻大片", release_date: "2026-11-01", poster_path: "/1.jpg", genre_ids: [878], vote_average: 8.4, vote_count: 800 },
          { id: 2, title: "无海报", release_date: "2026-11-02", poster_path: null, genre_ids: [18], vote_average: 9.0, vote_count: 100 },
        ],
      },
      "movie",
    );
    const tv = parseFilterDiscoverResponse(
      {
        total_pages: 4,
        results: [
          { id: 10, name: "高分新番", first_air_date: "2026-12-01", poster_path: "/10.jpg", genre_ids: [16], vote_average: 8.9, vote_count: 200 },
          { id: 11, name: "王牌综艺", first_air_date: "2026-10-01", poster_path: "/11.jpg", genre_ids: [10764, 35], vote_average: 8.1, vote_count: 30 },
        ],
      },
      "tv",
    );
    expect(mov.totalPages).toBe(5);
    expect(mov.items).toHaveLength(1);
    expect(tv.items[0]!.card.badgeKind).toBe("anime");
    expect(tv.items[1]!.card.badgeKind).toBe("variety");

    expect(mergeFilterStreams([mov.items, tv.items], "hot").map((c) => c.title)).toEqual(["科幻大片", "高分新番", "王牌综艺"]);
    expect(mergeFilterStreams([mov.items, tv.items], "latest").map((c) => c.title)).toEqual(["高分新番", "科幻大片", "王牌综艺"]);
    expect(mergeFilterStreams([mov.items, tv.items], "top").map((c) => c.title)).toEqual(["高分新番", "科幻大片", "王牌综艺"]);
  });
});

describe("netflix-style title feedback & recommendation weighting", () => {
  const nowMs = Date.parse("2026-12-22T00:00:00Z");
  const day = 24 * 60 * 60 * 1000;

  it("ranks love > like > unrated > meh and excludes dislike from positive seeds", () => {
    const base: Omit<LibrarySeedInput, "tmdbId" | "feedbackRating" | "feedbackAtMs"> = {
      baseType: "tv",
      category: "tv",
      title: "测试剧",
      addedAtMs: nowMs - 10 * day,
      lastPlayedAtMs: nowMs - 10 * day,
      playedCount: 2,
      meaningfulCount: 2,
      startedCount: 2,
      maxRatio: 1,
    };
    const scored = scoreLibrarySeeds(
      [
        { ...base, tmdbId: 1, feedbackRating: "meh", feedbackAtMs: nowMs - 1 * day },
        { ...base, tmdbId: 2, feedbackRating: "dislike", feedbackAtMs: nowMs - 1 * day },
        { ...base, tmdbId: 3, feedbackRating: null, feedbackAtMs: null },
        { ...base, tmdbId: 4, feedbackRating: "love", feedbackAtMs: nowMs - 2 * day },
        { ...base, tmdbId: 5, feedbackRating: "like", feedbackAtMs: nowMs - 2 * day },
      ],
      nowMs,
    );
    expect(scored.map((s) => s.tmdbId)).toEqual([4, 5, 3, 1]);
    expect(scored.find((s) => s.tmdbId === 2)).toBeUndefined();
    expect(scored[0]!.weight).toBeGreaterThan(scored[1]!.weight);
    expect(scored[1]!.weight).toBeGreaterThan(scored[2]!.weight);
    expect(scored[2]!.weight).toBeGreaterThan(scored[3]!.weight);
  });

  it("builds bounded taste profile multipliers once 3+ titles are rated", () => {
    const small = buildTasteProfile(
      [
        { rating: "love", genreIds: [878], originalLanguage: "en", updatedAt: new Date(nowMs - day).toISOString() },
        { rating: "like", genreIds: [18], originalLanguage: "ja", updatedAt: new Date(nowMs - day).toISOString() },
      ],
      nowMs,
    );
    expect(computeTasteMultiplier(small, [878], "en")).toBe(1);

    const profile = buildTasteProfile(
      [
        { rating: "love", genreIds: [878, 9648], originalLanguage: "en", updatedAt: new Date(nowMs - day).toISOString() },
        { rating: "love", genreIds: [878], originalLanguage: "en", updatedAt: new Date(nowMs - 2 * day).toISOString() },
        { rating: "like", genreIds: [9648], originalLanguage: "en", updatedAt: new Date(nowMs - 3 * day).toISOString() },
        { rating: "dislike", genreIds: [35], originalLanguage: "fr", updatedAt: new Date(nowMs - day).toISOString() },
        { rating: "dislike", genreIds: [35], originalLanguage: "fr", updatedAt: new Date(nowMs - 2 * day).toISOString() },
      ],
      nowMs,
    );
    const likedMult = computeTasteMultiplier(profile, [878, 9648], "en");
    const dislikedMult = computeTasteMultiplier(profile, [35], "fr");
    expect(likedMult).toBeGreaterThan(1.05);
    expect(likedMult).toBeLessThanOrEqual(1.28);
    expect(dislikedMult).toBeLessThan(0.95);
    expect(dislikedMult).toBeGreaterThanOrEqual(0.78);
  });

  it("filters rated items, penalizes dislike neighborhood, and emits concise recommendation reasons", () => {
    const loveSeed: SelectedSeed = {
      tmdbId: 100,
      baseType: "tv",
      category: "tv",
      title: "绝命毒师",
      addedAtMs: null,
      lastPlayedAtMs: null,
      playedCount: 0,
      meaningfulCount: 0,
      startedCount: 0,
      maxRatio: 0,
      feedbackRating: "love",
      feedbackAtMs: nowMs,
      fromLibrary: false,
      key: "tv:100",
      weight: 6.4,
      recPage: 1,
    };
    const mkTv = (id: number, vote = 8.0, genres: number[] = [80, 18]): RawRecCandidate => ({
      card: {
        tmdbId: id,
        title: `剧集_${id}`,
        originalTitle: null,
        year: 2024,
        posterPath: `/tv_${id}.jpg`,
        backdropPath: null,
        overview: "",
        voteAverage: vote,
        voteCount: 300,
        mediaType: "tv",
        badgeKind: "tv",
      },
      genreIds: genres,
      originalLanguage: "en",
      releaseDate: "2024-01-01",
      adult: false,
    });

    const ranked = rankForYouCandidates({
      batches: [
        {
          seed: loveSeed,
          source: "recommendations",
          items: [
            mkTv(201, 8.0), // 命中负向邻域 -> 应被压到 202 后面
            mkTv(202, 8.0), // 干净候选 -> 应排第一
            mkTv(203, 9.0), // 已评价（看过） -> 应被排除
          ],
        },
      ],
      negativeBatches: [{ seedKey: "tv:999", items: [mkTv(201)] }],
      ownedKeys: new Set(),
      ratedKeys: new Set(["tv:203"]),
      nowMs,
    });

    expect(ranked.tv.map((c) => c.tmdbId)).toEqual([202, 201]);
    expect(ranked.tv[0]!.recommendationReason).toBe("因为你非常喜欢《绝命毒师》");
    expect(ranked.tv.find((c) => c.tmdbId === 203)).toBeUndefined();
  });

  it("changes signal signature when feedback changes and sorts library by feedback", () => {
    const s1 = buildSignalSignature({
      ownedKeys: new Set(["movie:1"]),
      latestAddedAtMs: 100,
      latestPlayedAtMs: 200,
      playedRows: 1,
      totalProgressRows: 1,
      feedbackEntries: [{ key: "movie:1", rating: "like", updatedAtMs: 1000 }],
    });
    const s2 = buildSignalSignature({
      ownedKeys: new Set(["movie:1"]),
      latestAddedAtMs: 100,
      latestPlayedAtMs: 200,
      playedRows: 1,
      totalProgressRows: 1,
      feedbackEntries: [{ key: "movie:1", rating: "love", updatedAtMs: 2000 }],
    });
    expect(s1).not.toBe(s2);

    const sorted = sortLibraryEntries(
      [
        { tmdbId: 1, title: "未评价片", year: 2022, type: "movie", feedbackRating: null },
        { tmdbId: 2, title: "一般片", year: 2022, type: "movie", feedbackRating: "meh" },
        { tmdbId: 3, title: "超爱片", year: 2022, type: "movie", feedbackRating: "love" },
        { tmdbId: 4, title: "喜欢片", year: 2022, type: "movie", feedbackRating: "like" },
        { tmdbId: 5, title: "不喜片", year: 2022, type: "movie", feedbackRating: "dislike" },
      ],
      { sortBy: "feedback", sortDir: "desc" },
    );
    expect(sorted.map((s) => s.title)).toEqual(["超爱片", "喜欢片", "一般片", "不喜片", "未评价片"]);
  });

  it("persists CRUD operations for title_feedback in InMemoryWorkflowRepository", async () => {
    const repo = new InMemoryWorkflowRepository();
    const iso = new Date(nowMs).toISOString();
    await repo.upsertTitleFeedback({
      accountId: "acct_default",
      mediaType: "tv",
      tmdbId: 1396,
      category: "tv",
      rating: "love",
      title: "绝命毒师",
      year: 2008,
      posterPath: "/bb.jpg",
      genreIds: [18, 80],
      originalLanguage: "en",
      ratedAt: iso,
      updatedAt: iso,
    });
    const got = await repo.getTitleFeedback({ accountId: "acct_default", mediaType: "tv", tmdbId: 1396 });
    expect(got?.rating).toBe("love");
    expect(await repo.listTitleFeedback("acct_default")).toHaveLength(1);
    expect(await repo.deleteTitleFeedback({ accountId: "acct_default", mediaType: "tv", tmdbId: 1396 })).toBe(true);
    expect(await repo.getTitleFeedback({ accountId: "acct_default", mediaType: "tv", tmdbId: 1396 })).toBeNull();
  });
});
