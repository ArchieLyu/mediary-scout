import fs from "node:fs";
import {
  fetchTmdbList,
  type PlaybackProgress,
  type TitleFeedback,
  type TitleFeedbackRating,
} from "@media-track/workflow";
import {
  FOR_YOU_TABS,
  ratingItemKey,
  type DiscoverCard,
  type ForYouPayload,
  type ForYouTabId,
} from "./discover-catalog";
import {
  createDiskJsonCache,
  resolveCacheDataFilePath,
  writeJsonFileAtomicSync,
} from "./disk-json-cache";
import {
  classifyDiscoverBadge,
  parseTmdbDiscoverRow,
  TMDB_DOCUMENTARY_GENRE_ID,
} from "./tmdb-discover-row";
import {
  getAccountScopedSettings,
  getTmdbAccesses,
  getWorkflowRepository,
} from "./workflow-runtime";

export { FOR_YOU_TABS, type ForYouPayload, type ForYouTabId };

export interface LibrarySeedInput {
  tmdbId: number;
  /** TMDB 基础接口类型 */
  baseType: "movie" | "tv";
  /** 媒体库归类 */
  category: "movie" | "tv" | "anime";
  /** 片名（用于生成极简推荐理由） */
  title?: string | null;
  /** 最近一次入库时间戳（毫秒），未知为 null */
  addedAtMs: number | null;
  /** 最近一次观看时间戳（毫秒），未看为 null */
  lastPlayedAtMs: number | null;
  /** 标记 played=true 的条目/集数 */
  playedCount: number;
  /** 有效观看（played=true 或进度 ≥ 20%）的条目/集数 */
  meaningfulCount: number;
  /** 存在播放进度的总条目/集数 */
  startedCount: number;
  /** 最高单集/电影观看完成比（0..1） */
  maxRatio: number;
  /** 用户显式评价档位（love / like / meh / dislike） */
  feedbackRating?: TitleFeedbackRating | null;
  /** 用户评价时间戳（毫秒） */
  feedbackAtMs?: number | null;
  /** 是否来自当前媒体库（仅评价但未入库的跨库种子为 false） */
  fromLibrary?: boolean;
}

export interface TasteProfile {
  /** 参与累计的评价总数 */
  totalRated: number;
  /** 题材加权分（genreId -> score） */
  genreScores: Map<number, number>;
  /** 原语言加权分（lang -> score） */
  langScores: Map<string, number>;
}

export interface DislikedSeed {
  tmdbId: number;
  baseType: "movie" | "tv";
  key: string;
}

export interface ScoredSeed extends LibrarySeedInput {
  key: string;
  weight: number;
}

export interface SelectedSeed extends ScoredSeed {
  /** 本轮请求 TMDB recommendations 的页码（小品类轮换时自动切第 2 页） */
  recPage: number;
}

export interface RawRecCandidate {
  card: DiscoverCard;
  genreIds: number[];
  originalLanguage: string | null;
  releaseDate: string | null;
  adult: boolean;
}

export interface SeedCandidateBatch {
  seed: SelectedSeed;
  source: "recommendations" | "similar";
  items: readonly RawRecCandidate[];
}

const EXCLUDED_TV_GENRE_IDS = new Set([10763, 10766, 10767]); // 新闻 / 长寿肥皂剧(Soap) / 脱口秀
const EAST_ASIAN_LANGS = new Set(["zh", "cn", "ja", "ko", "yue"]);

const FRESH_TTL_MS = 6 * 60 * 60 * 1000;
const STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 16;
const MAX_DISMISSED_PER_ACCOUNT = 2000;
const MAX_POOL_PER_TAB = 60;
const TOP_WINDOW = 20;
const DEFAULT_MAX_SEEDS = 10;
const MAX_NEGATIVE_SEEDS = 4;
const FETCH_CONCURRENCY = 5;
const FUTURE_CUTOFF_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const VALID_ITEM_KEY_RE = /^(movie|tv):\d+$/;

interface CachedForYouEntry {
  data: Omit<ForYouPayload, "dismissedCount">;
  storedAtMs: number;
}

const forYouDiskCache = createDiskJsonCache<CachedForYouEntry>({
  filename: "discover-for-you-cache.json",
  debounceMs: 400,
  maxEntries: MAX_CACHE_ENTRIES,
  getTimestamp: (entry) => entry.storedAtMs,
  isValid: (value, now): value is CachedForYouEntry => {
    const entry = value as Partial<CachedForYouEntry> | null;
    return Boolean(
      entry &&
        typeof entry.storedAtMs === "number" &&
        now - entry.storedAtMs <= STALE_TTL_MS &&
        entry.data &&
        entry.data.tabs &&
        Array.isArray(entry.data.tabs.all),
    );
  },
});
const forYouInflight = new Map<string, Promise<Omit<ForYouPayload, "dismissedCount">>>();

let dismissedLoaded = false;
const dismissedByAccount = new Map<string, Set<string>>();

function ensureDismissedLoaded(): void {
  if (dismissedLoaded) return;
  dismissedLoaded = true;
  const file = resolveCacheDataFilePath("discover-dismissed.json");
  if (!file) return;
  try {
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return;
    for (const [accountId, list] of Object.entries(raw)) {
      if (!Array.isArray(list)) continue;
      const valid = list.filter((x): x is string => typeof x === "string" && VALID_ITEM_KEY_RE.test(x));
      if (valid.length > 0) {
        dismissedByAccount.set(accountId, new Set(valid.slice(-MAX_DISMISSED_PER_ACCOUNT)));
      }
    }
  } catch {
    // 忽略损坏文件
  }
}

function persistDismissedNow(): void {
  const file = resolveCacheDataFilePath("discover-dismissed.json");
  if (!file) return;
  const out: Record<string, string[]> = {};
  for (const [accountId, set] of dismissedByAccount) {
    if (set.size > 0) {
      out[accountId] = [...set];
    }
  }
  writeJsonFileAtomicSync(file, out);
}

/** 读取当前账号已标记「不感兴趣」的作品 key 集合（格式：`movie:<id>` / `tv:<id>`）。 */
export function getDismissedKeys(accountId: string): Set<string> {
  ensureDismissedLoaded();
  return new Set(dismissedByAccount.get(accountId) ?? []);
}

/** 将一部作品加入当前账号「不感兴趣」列表并持久化。 */
export function dismissForYouItem(accountId: string, mediaType: "movie" | "tv", tmdbId: number): number {
  ensureDismissedLoaded();
  const key = ratingItemKey(mediaType, Math.trunc(tmdbId));
  let set = dismissedByAccount.get(accountId);
  if (!set) {
    set = new Set<string>();
    dismissedByAccount.set(accountId, set);
  }
  set.delete(key);
  set.add(key);
  if (set.size > MAX_DISMISSED_PER_ACCOUNT) {
    const trimmed = [...set].slice(-MAX_DISMISSED_PER_ACCOUNT);
    set = new Set(trimmed);
    dismissedByAccount.set(accountId, set);
  }
  persistDismissedNow();
  return set.size;
}

/** 撤销一部作品的「不感兴趣」标记并持久化。 */
export function undismissForYouItem(accountId: string, mediaType: "movie" | "tv", tmdbId: number): number {
  ensureDismissedLoaded();
  const key = ratingItemKey(mediaType, Math.trunc(tmdbId));
  const set = dismissedByAccount.get(accountId);
  if (set) {
    set.delete(key);
    if (set.size === 0) dismissedByAccount.delete(accountId);
    persistDismissedNow();
    return set.size;
  }
  return 0;
}

/** 清空「猜你喜欢」推荐缓存（不影响「不感兴趣」屏蔽列表）。 */
export function clearForYouCache(accountId?: string): void {
  const forYouMemCache = forYouDiskCache.ensureLoaded();
  if (accountId) {
    const prefix = `${accountId}::`;
    for (const key of [...forYouMemCache.keys()]) {
      if (key.startsWith(prefix)) forYouMemCache.delete(key);
    }
    forYouDiskCache.scheduleSave();
    return;
  }
  forYouDiskCache.clear(true);
}

/** 根据 TMDB mediaType 与 genre_ids 判定卡片角标类型与所属胶囊。 */
export function classifyCandidate(
  mediaType: "movie" | "tv",
  genreIds: readonly number[],
): { badgeKind: DiscoverCard["badgeKind"]; tab: Exclude<ForYouTabId, "all"> } {
  return classifyDiscoverBadge(mediaType, genreIds);
}

/** 将 TMDB `/recommendations` 或 `/similar` 响应解析为带 genre_ids / 语言的原始候选列表。 */
export function parseRecommendationResults(raw: unknown, mediaType: "movie" | "tv"): RawRecCandidate[] {
  if (typeof raw !== "object" || raw === null) return [];
  const results = Array.isArray((raw as Record<string, unknown>).results)
    ? ((raw as Record<string, unknown>).results as unknown[])
    : [];
  const seen = new Set<number>();
  const out: RawRecCandidate[] = [];
  for (const item of results) {
    const parsed = parseTmdbDiscoverRow(item, mediaType);
    if (!parsed || seen.has(parsed.card.tmdbId)) continue;
    seen.add(parsed.card.tmdbId);
    out.push({
      card: parsed.card,
      genreIds: parsed.genreIds,
      originalLanguage: parsed.originalLanguage,
      releaseDate: parsed.releaseDate || null,
      adult: parsed.adult,
    });
  }
  return out;
}

const TASTE_DELTA: Record<TitleFeedbackRating, number> = {
  love: 2.0,
  like: 1.0,
  meh: -0.15,
  dislike: -1.8,
};

/** 基于历史「看过」四档反馈构建全局品味画像（题材 + 语种），带温和时间衰减。 */
export function buildTasteProfile(
  feedbackRows: readonly Pick<TitleFeedback, "rating" | "genreIds" | "originalLanguage" | "updatedAt">[],
  nowMs: number,
): TasteProfile {
  const genreScores = new Map<number, number>();
  const langScores = new Map<string, number>();
  for (const row of feedbackRows) {
    const base = TASTE_DELTA[row.rating];
    if (!base) continue;
    const refMs = parseIsoMs(row.updatedAt);
    let decay = 0.85;
    if (refMs !== null && Number.isFinite(refMs)) {
      const ageDays = Math.max(0, (nowMs - refMs) / DAY_MS);
      decay = 0.6 + 0.4 * Math.pow(0.5, ageDays / 180);
    }
    const delta = base * decay;
    for (const gid of row.genreIds) {
      if (Number.isInteger(gid) && gid > 0) {
        genreScores.set(gid, (genreScores.get(gid) ?? 0) + delta);
      }
    }
    if (row.originalLanguage) {
      const lang = row.originalLanguage.trim().toLowerCase();
      if (lang) {
        langScores.set(lang, (langScores.get(lang) ?? 0) + delta);
      }
    }
  }
  return {
    totalRated: feedbackRows.length,
    genreScores,
    langScores,
  };
}

/** 计算候选片相对用户品味画像的得分系数（平滑收敛在 0.78 ~ 1.28，评价 ≥ 3 部逐步生效）。 */
export function computeTasteMultiplier(
  profile: TasteProfile | null | undefined,
  genreIds: readonly number[],
  originalLanguage: string | null,
): number {
  if (!profile || profile.totalRated < 3) return 1;
  const confidence = Math.min(1, profile.totalRated / 8);

  let genreSignal = 0;
  let genreHits = 0;
  for (const gid of genreIds) {
    const s = profile.genreScores.get(gid);
    if (s !== undefined) {
      genreSignal += s;
      genreHits += 1;
    }
  }
  const avgGenre = genreHits > 0 ? genreSignal / genreHits : 0;

  let langScore = 0;
  if (originalLanguage) {
    langScore = profile.langScores.get(originalLanguage.trim().toLowerCase()) ?? 0;
  }

  const combined = avgGenre * 0.7 + langScore * 0.3;
  // tanh 平滑压缩，避免单一题材过度垄断推荐流
  const delta = Math.tanh(combined / 3.2) * 0.28 * confidence;
  return Math.max(0.78, Math.min(1.28, 1 + delta));
}

/** 结合显式四档评价、观看投入度与时间衰减，为每部种子计算推荐权重（dislike 直接排除）。 */
export function scoreLibrarySeeds(inputs: readonly LibrarySeedInput[], nowMs: number): ScoredSeed[] {
  const scored: ScoredSeed[] = [];
  for (const item of inputs) {
    if (item.feedbackRating === "dislike") {
      // 「不喜欢」转入负向邻域抑制，绝不作为正向推荐种子
      continue;
    }

    let engagement: number;
    let recency: number;

    if (item.feedbackRating === "love") {
      engagement = 6.0;
      const refMs = item.feedbackAtMs ?? item.lastPlayedAtMs ?? item.addedAtMs;
      recency = 0.85;
      if (refMs !== null && Number.isFinite(refMs)) {
        const ageDays = Math.max(0, (nowMs - refMs) / DAY_MS);
        recency = 0.65 + 0.35 * Math.pow(0.5, ageDays / 180);
        if (nowMs - refMs <= 7 * DAY_MS) recency *= 1.08;
      }
    } else if (item.feedbackRating === "like") {
      engagement = 4.4;
      const refMs = item.feedbackAtMs ?? item.lastPlayedAtMs ?? item.addedAtMs;
      recency = 0.8;
      if (refMs !== null && Number.isFinite(refMs)) {
        const ageDays = Math.max(0, (nowMs - refMs) / DAY_MS);
        recency = 0.6 + 0.4 * Math.pow(0.5, ageDays / 120);
        if (nowMs - refMs <= 7 * DAY_MS) recency *= 1.1;
      }
    } else if (item.feedbackRating === "meh") {
      // 「一般」大幅降权，避免抢占高权种子名额
      engagement = 0.7;
      recency = 0.72;
    } else {
      if (item.playedCount > 0 || item.meaningfulCount > 0 || item.maxRatio >= 0.2) {
        if (item.baseType === "movie") {
          engagement = item.playedCount > 0 ? 3.6 : 3.1;
        } else {
          engagement = 2.6 + Math.min(1.6, item.meaningfulCount * 0.35 + item.playedCount * 0.2);
        }
      } else if (item.startedCount > 0) {
        // 仅点开看过不到 20%，降权避免误点/弃剧霸榜
        engagement = 1.1;
      } else {
        // 主动入库未看，代表明确兴趣信号
        engagement = 1.7;
      }

      const refMs = item.lastPlayedAtMs ?? item.addedAtMs;
      recency = 0.72;
      if (refMs !== null && Number.isFinite(refMs)) {
        const ageDays = Math.max(0, (nowMs - refMs) / DAY_MS);
        recency = 0.55 + 0.45 * Math.pow(0.5, ageDays / 45);
        if (item.lastPlayedAtMs !== null && nowMs - item.lastPlayedAtMs <= 7 * DAY_MS) {
          recency *= 1.12;
        }
      }
    }

    scored.push({
      ...item,
      key: ratingItemKey(item.baseType, item.tmdbId),
      weight: Math.round(engagement * recency * 1000) / 1000,
    });
  }

  scored.sort((a, b) => b.weight - a.weight || a.tmdbId - b.tmdbId);
  return scored;
}

/**
 * 按电影 / 剧集 / 动漫均衡配额挑选种子片，并支持「换一批」确定性轮换：
 * - 优先保障三类各占基础名额（默认 3 / 4 / 3），空余名额按权重补给其他品类；
 * - 轮换时在桶内滑动窗口抽样，小品类回到已用种子时自动切换到 TMDB recommendations 第 2 页。
 */
export function selectBalancedSeeds(
  seeds: readonly ScoredSeed[],
  opts?: { maxSeeds?: number; rotation?: number },
): SelectedSeed[] {
  if (seeds.length === 0) return [];
  const maxSeeds = Math.max(1, opts?.maxSeeds ?? DEFAULT_MAX_SEEDS);
  const rotation = Math.max(0, Math.trunc(opts?.rotation ?? 0));

  const buckets: Record<"movie" | "tv" | "anime", ScoredSeed[]> = {
    movie: [],
    tv: [],
    anime: [],
  };
  for (const s of seeds) {
    buckets[s.category].push(s);
  }
  for (const key of ["movie", "tv", "anime"] as const) {
    buckets[key].sort((a, b) => b.weight - a.weight || a.tmdbId - b.tmdbId);
  }

  const target: Record<"movie" | "tv" | "anime", number> = {
    movie: 3,
    tv: 4,
    anime: 3,
  };
  const quota: Record<"movie" | "tv" | "anime", number> = {
    movie: Math.min(buckets.movie.length, target.movie),
    tv: Math.min(buckets.tv.length, target.tv),
    anime: Math.min(buckets.anime.length, target.anime),
  };

  let assigned = quota.movie + quota.tv + quota.anime;
  // 若 maxSeeds 较小则按比例收敛
  while (assigned > maxSeeds) {
    const largest = (["tv", "movie", "anime"] as const).reduce((best, cur) =>
      quota[cur] > quota[best] ? cur : best,
    );
    quota[largest] -= 1;
    assigned -= 1;
  }
  // 将不足名额补给仍有余量的桶（按该桶下一部最高权重优先）
  while (assigned < maxSeeds) {
    let bestCat: "movie" | "tv" | "anime" | null = null;
    let bestWeight = -1;
    for (const cat of ["movie", "tv", "anime"] as const) {
      if (quota[cat] >= buckets[cat].length) continue;
      const nextWeight = buckets[cat][quota[cat]]?.weight ?? 0;
      if (nextWeight > bestWeight) {
        bestWeight = nextWeight;
        bestCat = cat;
      }
    }
    if (!bestCat) break;
    quota[bestCat] += 1;
    assigned += 1;
  }

  const chosen: SelectedSeed[] = [];
  for (const cat of ["tv", "movie", "anime"] as const) {
    const pool = buckets[cat];
    const take = quota[cat];
    if (take <= 0 || pool.length === 0) continue;
    const pickedKeys = new Set<string>();
    const startOffset = rotation * take;
    for (let i = 0; i < take && pickedKeys.size < pool.length; i += 1) {
      const linear = startOffset + i;
      const idx = linear % pool.length;
      const cycle = Math.floor(linear / pool.length);
      const seed = pool[idx]!;
      if (pickedKeys.has(seed.key)) continue;
      pickedKeys.add(seed.key);
      chosen.push({
        ...seed,
        recPage: (cycle % 2) + 1,
      });
    }
  }

  chosen.sort((a, b) => b.weight - a.weight || a.tmdbId - b.tmdbId);
  return chosen;
}

/** 简单稳定的 32-bit 哈希，用于「换一批」时施加温和且可复现的排序扰动。 */
function deterministicJitter(rotation: number, key: string): number {
  if (rotation <= 0) return 1;
  let h = 2166136261 ^ rotation;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const unit = ((h >>> 0) % 1000) / 1000; // 0..0.999
  return 0.9 + unit * 0.2; // 0.90..1.10
}

function isTooFarInFuture(releaseDate: string | null, cutoffIso: string): boolean {
  if (!releaseDate || releaseDate.length < 10) return false;
  return releaseDate.slice(0, 10) > cutoffIso;
}

interface AggregatedCandidate {
  key: string;
  card: DiscoverCard;
  genreIds: number[];
  originalLanguage: string | null;
  tab: Exclude<ForYouTabId, "all">;
  primarySeedKey: string;
  primarySeed: SelectedSeed;
  primarySeedContrib: number;
  sumContrib: number;
  hitSeeds: Set<string>;
  score: number;
  strictQuality: boolean;
}

function buildRecommendationReason(seed: SelectedSeed): string {
  const title = seed.title?.trim();
  if (!title) return "综合你的偏好推荐";
  if (seed.feedbackRating === "love") return `因为你非常喜欢《${title}》`;
  if (seed.feedbackRating === "like") return `因为你喜欢《${title}》`;
  if (seed.playedCount > 0 || seed.meaningfulCount > 0 || seed.maxRatio >= 0.2) {
    return `因为你看过《${title}》`;
  }
  return `类似片库《${title}》`;
}

function applyPerSeedCap(
  sorted: readonly AggregatedCandidate[],
  capInTop: number,
  topWindow: number,
  maxPool: number,
): AggregatedCandidate[] {
  const head: AggregatedCandidate[] = [];
  const overflow: AggregatedCandidate[] = [];
  const counts = new Map<string, number>();

  for (const cand of sorted) {
    if (head.length < topWindow) {
      const used = counts.get(cand.primarySeedKey) ?? 0;
      const effectiveCap = cand.hitSeeds.size >= 2 ? capInTop + 1 : capInTop;
      if (used < effectiveCap) {
        counts.set(cand.primarySeedKey, used + 1);
        head.push(cand);
        continue;
      }
    }
    overflow.push(cand);
  }

  return [...head, ...overflow].slice(0, maxPool);
}

/** 从电影 / 剧集 / 动漫三个已去刷屏的有序池中做均衡交错，确保「全部」首屏三品类都露面。 */
function interleaveCategoryPools(
  pools: Record<Exclude<ForYouTabId, "all">, readonly AggregatedCandidate[]>,
  maxPool: number,
): AggregatedCandidate[] {
  const cursors: Record<Exclude<ForYouTabId, "all">, number> = { tv: 0, movie: 0, anime: 0 };
  const result: AggregatedCandidate[] = [];
  const seen = new Set<string>();
  const topOrder = (["tv", "movie", "anime"] as const)
    .filter((cat) => pools[cat].length > 0)
    .sort((a, b) => (pools[b][0]?.score ?? 0) - (pools[a][0]?.score ?? 0));

  while (result.length < maxPool) {
    let progressed = false;
    for (const cat of topOrder) {
      if (result.length >= maxPool) break;
      const list = pools[cat];
      while (cursors[cat] < list.length) {
        const cand = list[cursors[cat]!]!;
        cursors[cat] += 1;
        if (seen.has(cand.key)) continue;
        seen.add(cand.key);
        result.push(cand);
        progressed = true;
        break;
      }
    }
    if (!progressed) break;
  }

  return result;
}

/** 融合多种子候选结果：过滤已有/屏蔽/已看过/低质，叠加负向邻域惩罚、全局品味画像与极简推荐理由，输出 4 个胶囊池。 */
export function rankForYouCandidates(input: {
  batches: readonly SeedCandidateBatch[];
  negativeBatches?: readonly { seedKey: string; items: readonly RawRecCandidate[] }[];
  tasteProfile?: TasteProfile | null;
  ownedKeys: ReadonlySet<string>;
  ratedKeys?: ReadonlySet<string>;
  dismissedKeys?: ReadonlySet<string>;
  nowMs: number;
  rotation?: number;
  maxPoolPerTab?: number;
}): Record<ForYouTabId, DiscoverCard[]> {
  const rotation = Math.max(0, Math.trunc(input.rotation ?? 0));
  const maxPool = Math.max(1, input.maxPoolPerTab ?? MAX_POOL_PER_TAB);
  const dismissed = input.dismissedKeys ?? new Set<string>();
  const rated = input.ratedKeys ?? new Set<string>();
  const cutoffIso = new Date(input.nowMs + FUTURE_CUTOFF_DAYS * DAY_MS).toISOString().slice(0, 10);

  // 统计每个候选被多少部「不喜欢」种子的邻域命中
  const negativeHits = new Map<string, Set<string>>();
  for (const neg of input.negativeBatches ?? []) {
    for (const raw of neg.items) {
      const key = ratingItemKey(raw.card.mediaType, raw.card.tmdbId);
      let set = negativeHits.get(key);
      if (!set) {
        set = new Set<string>();
        negativeHits.set(key, set);
      }
      set.add(neg.seedKey);
    }
  }

  const map = new Map<string, AggregatedCandidate>();

  for (const batch of input.batches) {
    const srcFactor = batch.source === "recommendations" ? 1.0 : 0.72;
    for (let pos = 0; pos < batch.items.length; pos += 1) {
      const raw = batch.items[pos]!;
      if (raw.adult) continue;
      if (!raw.card.posterPath) continue;
      if (raw.card.mediaType === "tv" && raw.genreIds.some((g) => EXCLUDED_TV_GENRE_IDS.has(g))) {
        continue;
      }
      if (isTooFarInFuture(raw.releaseDate, cutoffIso)) continue;

      const key = ratingItemKey(raw.card.mediaType, raw.card.tmdbId);
      if (input.ownedKeys.has(key) || dismissed.has(key) || rated.has(key)) continue;

      const vote = raw.card.voteAverage;
      const count = raw.card.voteCount;
      if (vote === null || count < 5 || vote < 5.5) continue;

      const isNicheLocaleOrDoc =
        (raw.originalLanguage !== null && EAST_ASIAN_LANGS.has(raw.originalLanguage)) ||
        raw.genreIds.includes(TMDB_DOCUMENTARY_GENRE_ID);
      const minStrictVotes = isNicheLocaleOrDoc ? 10 : 20;
      const strictQuality = vote >= 6.0 && count >= minStrictVotes;

      const posFactor = 1 / (1 + pos * 0.14);
      const contrib = batch.seed.weight * posFactor * srcFactor;

      const existing = map.get(key);
      if (!existing) {
        const { tab } = classifyCandidate(raw.card.mediaType, raw.genreIds);
        map.set(key, {
          key,
          card: raw.card,
          genreIds: raw.genreIds,
          originalLanguage: raw.originalLanguage,
          tab,
          primarySeedKey: batch.seed.key,
          primarySeed: batch.seed,
          primarySeedContrib: contrib,
          sumContrib: contrib,
          hitSeeds: new Set([batch.seed.key]),
          score: 0,
          strictQuality,
        });
      } else {
        // 同一种子同时从 recommendations 与 similar 命中时，不重复计为多种子共现
        if (!existing.hitSeeds.has(batch.seed.key)) {
          existing.hitSeeds.add(batch.seed.key);
          existing.sumContrib += contrib;
          if (contrib > existing.primarySeedContrib) {
            existing.primarySeedContrib = contrib;
            existing.primarySeedKey = batch.seed.key;
            existing.primarySeed = batch.seed;
          }
        }
        if (strictQuality) existing.strictQuality = true;
      }
    }
  }

  for (const cand of map.values()) {
    const hitCount = cand.hitSeeds.size;
    const coBonus = hitCount > 1 ? 1.8 * (hitCount - 1) : 0;
    const vote = cand.card.voteAverage ?? 6.0;
    const ratingNorm = Math.max(0, Math.min(1, (vote - 6.0) / 3.0));
    // 适度拉开高分(8.0+)与及格线(6.1)的差距，减少低分凑数片压过口碑佳作
    const qualityMult = 0.78 + 0.52 * ratingNorm;
    const confMult = 0.9 + 0.1 * Math.min(1, Math.log10(Math.max(10, cand.card.voteCount)) / 3);
    const jitter = deterministicJitter(rotation, cand.key);
    const tierMult = cand.strictQuality ? 1.0 : 0.72;
    const tasteMult = computeTasteMultiplier(input.tasteProfile, cand.genreIds, cand.originalLanguage);
    const negHitCount = negativeHits.get(cand.key)?.size ?? 0;
    const negPenalty = negHitCount === 0 ? 1.0 : negHitCount === 1 ? 0.68 : 0.48;
    cand.score =
      (cand.sumContrib + coBonus) * qualityMult * confMult * jitter * tierMult * tasteMult * negPenalty;
  }

  const allCands = [...map.values()].sort(
    (a, b) => b.score - a.score || (b.card.voteAverage ?? 0) - (a.card.voteAverage ?? 0) || a.card.tmdbId - b.card.tmdbId,
  );

  const byTab: Record<Exclude<ForYouTabId, "all">, AggregatedCandidate[]> = {
    movie: [],
    tv: [],
    anime: [],
  };
  for (const cand of allCands) {
    byTab[cand.tab].push(cand);
  }

  const selectWithQualityFallback = (list: readonly AggregatedCandidate[]): AggregatedCandidate[] => {
    const strict: AggregatedCandidate[] = [];
    const relaxed: AggregatedCandidate[] = [];
    for (const item of list) {
      if (item.strictQuality) strict.push(item);
      else relaxed.push(item);
    }
    if (strict.length >= TOP_WINDOW) return strict;
    return [...strict, ...relaxed];
  };

  const moviePool = selectWithQualityFallback(byTab.movie);
  const tvPool = selectWithQualityFallback(byTab.tv);
  const animePool = selectWithQualityFallback(byTab.anime);

  const movieRanked = applyPerSeedCap(moviePool, 5, TOP_WINDOW, maxPool);
  const tvRanked = applyPerSeedCap(tvPool, 5, TOP_WINDOW, maxPool);
  const animeRanked = applyPerSeedCap(animePool, 5, TOP_WINDOW, maxPool);
  const allMovie = applyPerSeedCap(moviePool, 3, TOP_WINDOW, maxPool);
  const allTv = applyPerSeedCap(tvPool, 3, TOP_WINDOW, maxPool);
  const allAnime = applyPerSeedCap(animePool, 3, TOP_WINDOW, maxPool);
  const allRanked = interleaveCategoryPools({ movie: allMovie, tv: allTv, anime: allAnime }, maxPool);

  const toCardWithReason = (c: AggregatedCandidate): DiscoverCard => ({
    ...c.card,
    recommendationReason: buildRecommendationReason(c.primarySeed),
  });

  return {
    all: allRanked.map(toCardWithReason),
    movie: movieRanked.map(toCardWithReason),
    tv: tvRanked.map(toCardWithReason),
    anime: animeRanked.map(toCardWithReason),
  };
}

/** 构造轻量信号指纹：库内片单、最新入库时间、观看进度或四档评价变动时自动使旧推荐缓存失效。 */
export function buildSignalSignature(input: {
  ownedKeys: ReadonlySet<string>;
  latestAddedAtMs: number;
  latestPlayedAtMs: number;
  playedRows: number;
  totalProgressRows: number;
  feedbackEntries?: readonly { key: string; rating: TitleFeedbackRating; updatedAtMs: number }[];
}): string {
  const sortedKeys = [...input.ownedKeys].sort().join(",");
  let h = 2166136261;
  for (let i = 0; i < sortedKeys.length; i += 1) {
    h ^= sortedKeys.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let fh = 2166136261;
  let latestFeedbackMs = 0;
  const fbList = [...(input.feedbackEntries ?? [])].sort((a, b) => a.key.localeCompare(b.key));
  for (const fb of fbList) {
    if (fb.updatedAtMs > latestFeedbackMs) latestFeedbackMs = fb.updatedAtMs;
    const token = `${fb.key}=${fb.rating};`;
    for (let i = 0; i < token.length; i += 1) {
      fh ^= token.charCodeAt(i);
      fh = Math.imul(fh, 16777619);
    }
  }
  return [
    input.ownedKeys.size,
    (h >>> 0).toString(36),
    input.latestAddedAtMs,
    input.latestPlayedAtMs,
    input.playedRows,
    input.totalProgressRows,
    fbList.length,
    (fh >>> 0).toString(36),
    latestFeedbackMs,
  ].join("_");
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

function filterPayloadByDismissed(
  data: Omit<ForYouPayload, "dismissedCount">,
  dismissed: ReadonlySet<string>,
): ForYouPayload {
  if (dismissed.size === 0) {
    return { ...data, dismissedCount: 0 };
  }
  const keep = (cards: readonly DiscoverCard[]) =>
    cards.filter((c) => !dismissed.has(ratingItemKey(c.mediaType, c.tmdbId)));
  return {
    ...data,
    dismissedCount: dismissed.size,
    tabs: {
      all: keep(data.tabs.all),
      movie: keep(data.tabs.movie),
      tv: keep(data.tabs.tv),
      anime: keep(data.tabs.anime),
    },
  };
}

async function loadAccountLibrarySignals(accountId: string): Promise<{
  seedInputs: LibrarySeedInput[];
  dislikedSeeds: DislikedSeed[];
  ownedKeys: Set<string>;
  ratedKeys: Set<string>;
  feedbackRows: TitleFeedback[];
  signature: string;
}> {
  const repository = getWorkflowRepository();
  const [states, feedbackRows] = await Promise.all([
    repository.listTrackedSeasonStates(accountId),
    repository.listTitleFeedback
      ? repository.listTitleFeedback(accountId).catch(() => [] as TitleFeedback[])
      : Promise.resolve([] as TitleFeedback[]),
  ]);

  if (states.length === 0 && feedbackRows.length === 0) {
    return {
      seedInputs: [],
      dislikedSeeds: [],
      ownedKeys: new Set(),
      ratedKeys: new Set(),
      feedbackRows: [],
      signature: "empty",
    };
  }

  const seasonIds: string[] = [];
  const seenSeason = new Set<string>();
  const titleMetaByKey = new Map<
    string,
    {
      tmdbId: number;
      baseType: "movie" | "tv";
      category: "movie" | "tv" | "anime";
      title: string;
      seasonIds: string[];
    }
  >();
  const ownedKeys = new Set<string>();

  for (const st of states) {
    const baseType: "movie" | "tv" = st.title.type === "movie" ? "movie" : "tv";
    const category: "movie" | "tv" | "anime" =
      st.title.type === "movie" ? "movie" : st.title.type === "anime" ? "anime" : "tv";
    const key = ratingItemKey(baseType, st.title.tmdbId);
    ownedKeys.add(key);

    if (!seenSeason.has(st.season.id)) {
      seenSeason.add(st.season.id);
      seasonIds.push(st.season.id);
    }

    const existing = titleMetaByKey.get(key);
    if (!existing) {
      titleMetaByKey.set(key, {
        tmdbId: st.title.tmdbId,
        baseType,
        category,
        title: st.title.title,
        seasonIds: [st.season.id],
      });
    } else {
      if (category === "anime") existing.category = "anime";
      existing.seasonIds.push(st.season.id);
    }
  }

  const [copies, playback] = await Promise.all([
    seasonIds.length > 0 && repository.listEpisodeCopiesForSeasons
      ? repository.listEpisodeCopiesForSeasons(seasonIds).catch(() => [])
      : Promise.resolve([]),
    repository.listPlaybackProgress
      ? repository.listPlaybackProgress(accountId).catch(() => [] as PlaybackProgress[])
      : Promise.resolve([] as PlaybackProgress[]),
  ]);

  const latestAddedBySeason = new Map<string, number>();
  let latestAddedAtMs = 0;
  for (const copy of copies) {
    const ms = parseIsoMs(copy.recordedAt);
    if (ms === null) continue;
    if (ms > latestAddedAtMs) latestAddedAtMs = ms;
    const prev = latestAddedBySeason.get(copy.trackedSeasonId) ?? 0;
    if (ms > prev) latestAddedBySeason.set(copy.trackedSeasonId, ms);
  }

  const progressByKey = new Map<
    string,
    { lastPlayedAtMs: number | null; playedCount: number; meaningfulCount: number; startedCount: number; maxRatio: number }
  >();
  let latestPlayedAtMs = 0;
  let playedRows = 0;
  for (const row of playback) {
    const baseType: "movie" | "tv" = row.mediaType === "movie" ? "movie" : "tv";
    const key = ratingItemKey(baseType, row.tmdbId);
    const ms = parseIsoMs(row.lastPlayedAt);
    if (ms !== null && ms > latestPlayedAtMs) latestPlayedAtMs = ms;
    if (row.played) playedRows += 1;

    const ratio = row.played
      ? 1
      : row.durationTicks > 0
        ? Math.max(0, Math.min(1, row.positionTicks / row.durationTicks))
        : 0;
    const meaningful = row.played || ratio >= 0.2;

    const cur = progressByKey.get(key) ?? {
      lastPlayedAtMs: null,
      playedCount: 0,
      meaningfulCount: 0,
      startedCount: 0,
      maxRatio: 0,
    };
    cur.startedCount += 1;
    if (row.played) cur.playedCount += 1;
    if (meaningful) cur.meaningfulCount += 1;
    if (ratio > cur.maxRatio) cur.maxRatio = ratio;
    if (ms !== null && (cur.lastPlayedAtMs === null || ms > cur.lastPlayedAtMs)) {
      cur.lastPlayedAtMs = ms;
    }
    progressByKey.set(key, cur);
  }

  const feedbackByKey = new Map<string, TitleFeedback>();
  const ratedKeys = new Set<string>();
  const dislikedSeeds: DislikedSeed[] = [];
  for (const fb of feedbackRows) {
    const key = ratingItemKey(fb.mediaType, fb.tmdbId);
    feedbackByKey.set(key, fb);
    ratedKeys.add(key);
    if (fb.rating === "dislike" && dislikedSeeds.length < MAX_NEGATIVE_SEEDS) {
      dislikedSeeds.push({ tmdbId: fb.tmdbId, baseType: fb.mediaType, key });
    }
  }

  const seedInputs: LibrarySeedInput[] = [];
  const addedSeedKeys = new Set<string>();
  for (const [key, meta] of titleMetaByKey) {
    let addedAtMs: number | null = null;
    for (const sid of meta.seasonIds) {
      const ms = latestAddedBySeason.get(sid);
      if (ms !== undefined && (addedAtMs === null || ms > addedAtMs)) {
        addedAtMs = ms;
      }
    }
    const prog = progressByKey.get(key);
    const fb = feedbackByKey.get(key);
    addedSeedKeys.add(key);
    seedInputs.push({
      tmdbId: meta.tmdbId,
      baseType: meta.baseType,
      category: fb?.category === "anime" ? "anime" : meta.category,
      title: meta.title || fb?.title || null,
      addedAtMs,
      lastPlayedAtMs: prog?.lastPlayedAtMs ?? null,
      playedCount: prog?.playedCount ?? 0,
      meaningfulCount: prog?.meaningfulCount ?? 0,
      startedCount: prog?.startedCount ?? 0,
      maxRatio: prog?.maxRatio ?? 0,
      feedbackRating: fb?.rating ?? null,
      feedbackAtMs: parseIsoMs(fb?.updatedAt),
      fromLibrary: true,
    });
  }

  // 将「未入库」但标记为非常喜欢 / 喜欢的跨库作品也注入正向种子池
  for (const fb of feedbackRows) {
    if (fb.rating !== "love" && fb.rating !== "like") continue;
    const key = ratingItemKey(fb.mediaType, fb.tmdbId);
    if (addedSeedKeys.has(key)) continue;
    addedSeedKeys.add(key);
    seedInputs.push({
      tmdbId: fb.tmdbId,
      baseType: fb.mediaType,
      category: fb.category,
      title: fb.title,
      addedAtMs: null,
      lastPlayedAtMs: null,
      playedCount: 0,
      meaningfulCount: 0,
      startedCount: 0,
      maxRatio: 0,
      feedbackRating: fb.rating,
      feedbackAtMs: parseIsoMs(fb.updatedAt),
      fromLibrary: false,
    });
  }

  const signature = buildSignalSignature({
    ownedKeys,
    latestAddedAtMs,
    latestPlayedAtMs,
    playedRows,
    totalProgressRows: playback.length,
    feedbackEntries: feedbackRows.map((fb) => ({
      key: ratingItemKey(fb.mediaType, fb.tmdbId),
      rating: fb.rating,
      updatedAtMs: parseIsoMs(fb.updatedAt) ?? 0,
    })),
  });

  return { seedInputs, dislikedSeeds, ownedKeys, ratedKeys, feedbackRows, signature };
}

async function computeLiveForYou(
  accountId: string,
  rotation: number,
  seedInputs: readonly LibrarySeedInput[],
  dislikedSeeds: readonly DislikedSeed[],
  ownedKeys: ReadonlySet<string>,
  ratedKeys: ReadonlySet<string>,
  feedbackRows: readonly TitleFeedback[],
  cacheKey: string,
): Promise<Omit<ForYouPayload, "dismissedCount">> {
  const existing = forYouInflight.get(cacheKey);
  if (existing) return existing;

  const task = (async (): Promise<Omit<ForYouPayload, "dismissedCount">> => {
    const nowMs = Date.now();
    const scored = scoreLibrarySeeds(seedInputs, nowMs);
    const selected = selectBalancedSeeds(scored, { maxSeeds: DEFAULT_MAX_SEEDS, rotation });
    const accesses = await getTmdbAccesses(getAccountScopedSettings(accountId));
    const tasteProfile = buildTasteProfile(feedbackRows, nowMs);

    const [batchGroups, negativeBatches] = await Promise.all([
      runWithConcurrency(selected, FETCH_CONCURRENCY, async (seed) => {
        const out: SeedCandidateBatch[] = [];
        const recPath = `/${seed.baseType}/${seed.tmdbId}/recommendations`;
        let recItems: RawRecCandidate[] = [];
        try {
          const raw = await fetchTmdbList(accesses, recPath, {
            language: "zh-CN",
            page: String(seed.recPage),
          });
          recItems = parseRecommendationResults(raw, seed.baseType);
        } catch {
          recItems = [];
        }

        // 第 2 页无结果时优雅回退第 1 页
        if (recItems.length === 0 && seed.recPage > 1) {
          try {
            const raw1 = await fetchTmdbList(accesses, recPath, {
              language: "zh-CN",
              page: "1",
            });
            recItems = parseRecommendationResults(raw1, seed.baseType);
          } catch {
            recItems = [];
          }
        }

        if (recItems.length > 0) {
          out.push({ seed, source: "recommendations", items: recItems });
        }

        // 冷门作品 recommendations 不足 6 条时，补充拉取 similar 兜底
        if (recItems.length < 6) {
          try {
            const simRaw = await fetchTmdbList(accesses, `/${seed.baseType}/${seed.tmdbId}/similar`, {
              language: "zh-CN",
              page: "1",
            });
            const simItems = parseRecommendationResults(simRaw, seed.baseType);
            if (simItems.length > 0) {
              out.push({ seed, source: "similar", items: simItems });
            }
          } catch {
            // 忽略 similar 兜底失败
          }
        }

        return out;
      }),
      dislikedSeeds.length > 0
        ? runWithConcurrency(dislikedSeeds, Math.min(4, FETCH_CONCURRENCY), async (negSeed) => {
            try {
              const raw = await fetchTmdbList(
                accesses,
                `/${negSeed.baseType}/${negSeed.tmdbId}/recommendations`,
                { language: "zh-CN", page: "1" },
              );
              return { seedKey: negSeed.key, items: parseRecommendationResults(raw, negSeed.baseType) };
            } catch {
              return { seedKey: negSeed.key, items: [] as RawRecCandidate[] };
            }
          })
        : Promise.resolve([]),
    ]);

    const batches = batchGroups.flat();
    // 缓存未扣除 dismissed 的完整候选池，这样点「不感兴趣」/「撤销」即时生效且无需重拉 TMDB
    const tabs = rankForYouCandidates({
      batches,
      negativeBatches,
      tasteProfile,
      ownedKeys,
      ratedKeys,
      nowMs,
      rotation,
      maxPoolPerTab: MAX_POOL_PER_TAB,
    });

    const result: Omit<ForYouPayload, "dismissedCount"> = {
      hasLibrary: true,
      rotation,
      seedCount: selected.length,
      cachedAt: new Date(nowMs).toISOString(),
      tabs,
    };
    if (tabs.all.length > 0) {
      const forYouMemCache = forYouDiskCache.ensureLoaded();
      forYouMemCache.set(cacheKey, { data: result, storedAtMs: nowMs });
      forYouDiskCache.prune();
      forYouDiskCache.scheduleSave();
    }
    return result;
  })().finally(() => {
    forYouInflight.delete(cacheKey);
  });

  forYouInflight.set(cacheKey, task);
  return task;
}

/**
 * 获取当前账号的「猜你喜欢」推荐（4 胶囊候选池一次返回）。
 * 具备 6h TTL + 7d SWR 缓存，并在入库/观看/四档评价信号变化时自动重算。
 */
export async function getForYouRecommendations(
  accountId: string,
  opts?: { rotation?: number; forceRefresh?: boolean },
): Promise<ForYouPayload> {
  const forYouMemCache = forYouDiskCache.ensureLoaded();
  const rotation = Math.max(0, Math.min(9999, Math.trunc(opts?.rotation ?? 0) || 0));
  const dismissed = getDismissedKeys(accountId);

  const { seedInputs, dislikedSeeds, ownedKeys, ratedKeys, feedbackRows, signature } =
    await loadAccountLibrarySignals(accountId);
  if (seedInputs.length === 0) {
    return {
      hasLibrary: false,
      rotation,
      seedCount: 0,
      dismissedCount: dismissed.size,
      cachedAt: new Date().toISOString(),
      tabs: { all: [], movie: [], tv: [], anime: [] },
    };
  }

  const key = `${accountId}::r${rotation}::${signature}`;
  const cached = forYouMemCache.get(key);
  const nowMs = Date.now();

  if (!opts?.forceRefresh && cached) {
    const age = nowMs - cached.storedAtMs;
    if (age <= FRESH_TTL_MS) {
      return filterPayloadByDismissed(cached.data, dismissed);
    }
    if (age <= STALE_TTL_MS) {
      void computeLiveForYou(
        accountId,
        rotation,
        seedInputs,
        dislikedSeeds,
        ownedKeys,
        ratedKeys,
        feedbackRows,
        key,
      ).catch(() => undefined);
      return filterPayloadByDismissed(cached.data, dismissed);
    }
  }

  try {
    const fresh = await computeLiveForYou(
      accountId,
      rotation,
      seedInputs,
      dislikedSeeds,
      ownedKeys,
      ratedKeys,
      feedbackRows,
      key,
    );
    return filterPayloadByDismissed(fresh, dismissed);
  } catch {
    if (cached) {
      return filterPayloadByDismissed(cached.data, dismissed);
    }
    return {
      hasLibrary: true,
      rotation,
      seedCount: 0,
      dismissedCount: dismissed.size,
      cachedAt: new Date().toISOString(),
      tabs: { all: [], movie: [], tv: [], anime: [] },
    };
  }
}
