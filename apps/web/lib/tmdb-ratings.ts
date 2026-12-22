import { fetchTmdbList } from "@media-track/workflow";
import { createDiskJsonCache } from "./disk-json-cache";
import { ratingItemKey, type ExternalRatingEntry } from "./discover-catalog";
import { getAccountScopedSettings, getCurrentAccountId, getTmdbAccesses } from "./workflow-runtime";

/** 有评分条目缓存 7 天，暂无评分缓存 24 小时 */
const RATED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const UNRATED_TTL_MS = 24 * 60 * 60 * 1000;

interface DiskRatingRecord {
  entry: ExternalRatingEntry;
  expiresAtMs: number;
}

const ratingDiskCache = createDiskJsonCache<DiskRatingRecord>({
  filename: "tmdb-rating-cache.json",
  debounceMs: 500,
  isValid: (value, now): value is DiskRatingRecord => {
    const rec = value as Partial<DiskRatingRecord> | null;
    return Boolean(rec && typeof rec.expiresAtMs === "number" && rec.expiresAtMs > now && rec.entry);
  },
});
const inflightTmdb = new Map<string, Promise<ExternalRatingEntry>>();

/** 补齐本地媒体库中少量缺少 tmdb_enrichment_cache 评分的条目（走内置 TMDB 访问链 + 7 天磁盘缓存）。 */
export async function getTmdbRatingsBatch(
  items: ReadonlyArray<{ tmdbId: number; mediaType: "movie" | "tv" }>,
  accountId?: string,
): Promise<Record<string, ExternalRatingEntry>> {
  const tmdbRatingCache = ratingDiskCache.ensureLoaded();
  const ratings: Record<string, ExternalRatingEntry> = {};
  const now = Date.now();
  const missing: Array<{ key: string; tmdbId: number; mediaType: "movie" | "tv" }> = [];
  const seen = new Set<string>();
  for (const it of items) {
    const key = ratingItemKey(it.mediaType, it.tmdbId);
    if (seen.has(key)) continue;
    seen.add(key);
    const cached = tmdbRatingCache.get(key);
    if (cached && cached.expiresAtMs > now) {
      ratings[key] = cached.entry;
    } else {
      missing.push({ key, tmdbId: it.tmdbId, mediaType: it.mediaType });
    }
  }
  if (missing.length === 0) return ratings;

  const acct = accountId ?? (await getCurrentAccountId());
  const accesses = await getTmdbAccesses(getAccountScopedSettings(acct));
  await Promise.all(
    missing.map(async ({ key, tmdbId, mediaType }) => {
      let task = inflightTmdb.get(key);
      if (!task) {
        task = (async (): Promise<ExternalRatingEntry> => {
          try {
            const raw = await fetchTmdbList(accesses, `${mediaType}/${tmdbId}`, { language: "zh-CN" });
            const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
            const va =
              rec && typeof rec.vote_average === "number" && rec.vote_average > 0 && rec.vote_average <= 10
                ? Math.round(rec.vote_average * 10) / 10
                : null;
            const vc = rec && typeof rec.vote_count === "number" && rec.vote_count >= 0 ? Math.trunc(rec.vote_count) : null;
            const entry: ExternalRatingEntry = { score: va, count: vc };
            tmdbRatingCache.set(key, { entry, expiresAtMs: Date.now() + (va !== null ? RATED_TTL_MS : UNRATED_TTL_MS) });
            ratingDiskCache.scheduleSave();
            return entry;
          } catch {
            return { score: null, count: null };
          }
        })().finally(() => {
          inflightTmdb.delete(key);
        });
        inflightTmdb.set(key, task);
      }
      ratings[key] = await task;
    }),
  );
  return ratings;
}
