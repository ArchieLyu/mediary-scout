import { fetchTmdbList } from "@media-track/workflow";
import { createDiskJsonCache } from "./disk-json-cache";
import {
  DEFAULT_DISCOVER_FILTER,
  buildFilterTmdbRequests,
  discoverFilterCacheKey,
  mergeFilterStreams,
  normalizeDiscoverFilter,
  parseFilterDiscoverResponse,
  type DiscoverFilterPage,
  type DiscoverFilterState,
  type ParsedFilterCard,
} from "./discover-filter-spec";
import { getAccountScopedSettings, getCurrentAccountId, getTmdbAccesses } from "./workflow-runtime";

const FRESH_TTL_MS = 6 * 60 * 60 * 1000;
const STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PAGE = 5;
const MAX_CACHE_ENTRIES = 80;

interface DiskEntry {
  data: DiscoverFilterPage;
  storedAtMs: number;
}

const diskCache = createDiskJsonCache<DiskEntry>({
  filename: "discover-filter-cache.json",
  debounceMs: 450,
  maxEntries: MAX_CACHE_ENTRIES,
  getTimestamp: (entry) => entry.storedAtMs,
  isValid: (value, now): value is DiskEntry => {
    const entry = value as Partial<DiskEntry> | null;
    return Boolean(
      entry &&
        typeof entry.storedAtMs === "number" &&
        now - entry.storedAtMs <= STALE_TTL_MS &&
        entry.data &&
        Array.isArray(entry.data.cards),
    );
  },
});
const inflight = new Map<string, Promise<DiscoverFilterPage>>();

async function runRequests(
  accesses: Awaited<ReturnType<typeof getTmdbAccesses>>,
  filter: DiscoverFilterState,
  now: Date,
  page: number,
  relaxed: boolean,
): Promise<{ streams: ParsedFilterCard[][]; totalPages: number }> {
  const specs = buildFilterTmdbRequests(filter, now, page, { relaxed });
  const responses = await Promise.all(
    specs.map(async (spec) => {
      try {
        const raw = await fetchTmdbList(accesses, spec.path, spec.query);
        return parseFilterDiscoverResponse(raw, spec.mediaType);
      } catch {
        return { items: [] as ParsedFilterCard[], totalPages: 1 };
      }
    }),
  );
  const totalPages = Math.max(1, ...responses.map((r) => r.totalPages));
  return {
    streams: responses.map((r) => r.items),
    totalPages,
  };
}

async function fetchLiveFilterPage(
  filter: DiscoverFilterState,
  page: number,
  accountId: string,
): Promise<DiscoverFilterPage> {
  const key = discoverFilterCacheKey(filter, page);
  const existing = inflight.get(key);
  if (existing) return existing;

  const task = (async (): Promise<DiscoverFilterPage> => {
    const now = new Date();
    const accesses = await getTmdbAccesses(getAccountScopedSettings(accountId));
    const strict = await runRequests(accesses, filter, now, page, false);
    let cards = mergeFilterStreams(strict.streams, filter.sort);
    let totalPages = strict.totalPages;

    // 冷门组合（如 台湾 + 科幻 + 高分）在首页不足 8 部时自动降档门槛兜底一次
    if (page === 1 && cards.length < 8) {
      const relaxed = await runRequests(accesses, filter, now, page, true);
      const relaxedCards = mergeFilterStreams(relaxed.streams, filter.sort);
      const seen = new Set(cards.map((c) => `${c.mediaType}:${c.tmdbId}`));
      const merged = [...cards];
      for (const c of relaxedCards) {
        const k = `${c.mediaType}:${c.tmdbId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        merged.push(c);
      }
      cards = merged;
      totalPages = Math.max(totalPages, relaxed.totalPages);
    }

    const result: DiscoverFilterPage = {
      filter,
      page,
      totalPages: Math.min(MAX_PAGE, totalPages),
      cards,
      cachedAt: now.toISOString(),
    };
    if (cards.length > 0) {
      const memCache = diskCache.ensureLoaded();
      memCache.set(key, { data: result, storedAtMs: Date.now() });
      diskCache.prune();
      diskCache.scheduleSave();
    }
    return result;
  })().finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, task);
  return task;
}

/** 查询多维筛选发现页结果（6h TTL + 7d SWR 缓存）。 */
export async function getFilteredDiscoverPage(
  rawFilter: Partial<Record<keyof DiscoverFilterState, unknown>>,
  rawPage = 1,
  opts?: { forceRefresh?: boolean; accountId?: string },
): Promise<DiscoverFilterPage> {
  const memCache = diskCache.ensureLoaded();
  const filter = normalizeDiscoverFilter(rawFilter);
  const page = Math.max(1, Math.min(MAX_PAGE, Math.trunc(rawPage) || 1));
  const key = discoverFilterCacheKey(filter, page);
  const nowMs = Date.now();
  const cached = memCache.get(key);

  if (!opts?.forceRefresh && cached) {
    const age = nowMs - cached.storedAtMs;
    if (age <= FRESH_TTL_MS) return cached.data;
    if (age <= STALE_TTL_MS) {
      const acctPromise = opts?.accountId ? Promise.resolve(opts.accountId) : getCurrentAccountId();
      void acctPromise
        .then((accountId) => fetchLiveFilterPage(filter, page, accountId))
        .catch(() => undefined);
      return cached.data;
    }
  }

  try {
    const accountId = opts?.accountId ?? (await getCurrentAccountId());
    return await fetchLiveFilterPage(filter, page, accountId);
  } catch {
    if (cached) return cached.data;
    return {
      filter,
      page,
      totalPages: 1,
      cards: [],
      cachedAt: new Date().toISOString(),
    };
  }
}

/** 首屏 SSR 预加载默认筛选（全部 + 近期热门）第 1 页。 */
export async function getInitialFilteredDiscoverPage(
  initialType?: DiscoverFilterState["type"],
): Promise<DiscoverFilterPage | null> {
  let accountId: string;
  try {
    accountId = await getCurrentAccountId();
  } catch {
    return null;
  }
  const page = await getFilteredDiscoverPage(
    { ...DEFAULT_DISCOVER_FILTER, ...(initialType ? { type: initialType } : {}) },
    1,
    { accountId },
  );
  return page.cards.length > 0 ? page : null;
}

/** 清空多维筛选发现页缓存。 */
export function clearFilterDiscoverCache(): void {
  diskCache.clear(true);
}
