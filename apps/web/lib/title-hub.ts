import {
  buildEmbyItemId,
  createTmdbMetadataProvider,
  episodePartsFromCode,
  formatPlaybackProgressLabel,
  getStorageBrand,
  getTrackedSeasonStatusView,
  isDirectRedirectProvider,
  isMovieUnreleased,
  isRegisteredStorageProvider,
  isUserVisibleWorkflowKind,
  prepareSeriesTarget,
  queueSeriesInitialization,
  queueTrackingInitialization,
  type EpisodeCopyFileStatus,
  type EpisodeStatusCell,
  type MediaTitle,
  type PlaybackProgress,
  type PreparedSeriesTarget,
  type TitleFeedbackRating,
  type TmdbEnrichedPerson,
} from "@media-track/workflow";
import { isDemoMode } from "./demo-mode";
import { findDemoCandidateByTmdbId } from "./demo-candidates";
import {
  aggregateAiring,
  aggregateStateFromSeasons,
  libraryWallAiring,
  libraryWallState,
  summarizeTrackedSeasons,
  type LibraryWallStateValue,
  type TitleAggregateState,
} from "./title-aggregate";
import { createTtlMemo } from "./series-target-memo";
import { InMemoryJsonCache, PostgresMediaSearchCache, type DurableJsonCache } from "./tmdb-cache";
import {
  ensureDemoSeeded,
  ensureVirtualEmbyTmdbEnrichment,
  frozenDriveMessage,
  getAccountScopedSettings,
  getActiveWorkspaceScope,
  getCurrentAccountId,
  getTmdbAccesses,
  getWorkflowRepository,
  movieTargetFromTmdbId,
  postgresConnectionString,
  queueCandidateTracking,
  resolveQueueStorage,
  type CandidateTrackingRequestResult,
} from "./workflow-runtime";

export interface EpisodeDriveBadge {
  storageId: string;
  label: string;
  sizeBytes: number | null;
  quality: string | null;
  fileStatus?: EpisodeCopyFileStatus;
}

export interface TitleHubEpisode extends EpisodeStatusCell {
  driveBadges?: EpisodeDriveBadge[];
  embyItemId?: string;
  allMissingOnDrive?: boolean;
  progressLabel?: string;
}

export interface TitleHubSeason {
  seasonNumber: number;
  totalEpisodes: number;
  latestAiredEpisode: number;
  tracked: boolean;
  /** TrackedSeason status when tracked. */
  status: "active" | "completed" | null;
  obtainedCount: number;
  missingAiredCount: number;
  trackedSeasonId: string | null;
  episodes: TitleHubEpisode[];
}

export type { TitleAggregateState };

export interface TitleCreditPerson {
  id: number;
  name: string;
  role: string;
  profilePath: string | null;
}

export interface TitleCredits {
  /** 明确标注为导演的人员 */
  directors: TitleCreditPerson[];
  /** 剧集 TMDB created_by 主创 */
  creators: TitleCreditPerson[];
  /** 编剧 / 系列构成 */
  writers: TitleCreditPerson[];
  /** 主演（按番位排序，最多 12 位） */
  cast: TitleCreditPerson[];
}

export function buildTitleCreditsFromPeople(
  people: readonly TmdbEnrichedPerson[] | undefined,
): TitleCredits | undefined {
  if (!people || people.length === 0) return undefined;
  const directors: TitleCreditPerson[] = [];
  const creators: TitleCreditPerson[] = [];
  const writers: TitleCreditPerson[] = [];
  const cast: TitleCreditPerson[] = [];

  for (const p of people) {
    const item: TitleCreditPerson = {
      id: p.id,
      name: p.name,
      role: p.role,
      profilePath: p.profilePath,
    };
    if (p.type === "Director") {
      if (p.role === "主创") {
        creators.push(item);
      } else {
        directors.push(item);
      }
    } else if (p.type === "Writer") {
      writers.push(item);
    } else if (p.type === "Actor") {
      cast.push(item);
    }
  }

  if (directors.length === 0 && creators.length === 0 && writers.length === 0 && cast.length === 0) {
    return undefined;
  }
  return { directors, creators, writers, cast };
}

export interface TitleHubView {
  kind: "tv";
  mediaType?: "tv" | "anime";
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: number;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  aggregate: TitleAggregateState;
  /** Orthogonal to `aggregate`: any tracked season still airing. A partial title
   *  that is also airing shows BOTH 部分入库 and 追更中. */
  airing: boolean;
  seasons: TitleHubSeason[];
  untrackedSeasonNumbers: number[];
  /** A queued/running acquisition for this title — disables all acquire buttons. */
  acquiring: boolean;
  credits?: TitleCredits;
  feedbackRating?: TitleFeedbackRating | null;
}

/** A movie has no seasons — its detail page is a single status, not a season grid. */
export interface MovieHubView {
  kind: "movie";
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: number;
  overview: string;
  posterPath: string | null;
  backdropPath: string | null;
  releaseDate: string | null;
  /** acquired=已入库, reserved=未上映已预定, acquiring=获取中, missing=已上映未获取, untracked=未追踪. */
  state: "acquired" | "reserved" | "acquiring" | "missing" | "untracked";
  acquiring: boolean;
  /** The film's file is in the library. Not the same as state "acquired": while a run
   *  of the film is queued or running (a user's replace request keeps the old file)
   *  the state reads 获取中. */
  obtained: boolean;
  /** Connected drives holding a copy of this movie (populated when obtained). */
  driveBadges?: EpisodeDriveBadge[];
  embyItemId?: string;
  allMissingOnDrive?: boolean;
  progressLabel?: string;
  credits?: TitleCredits;
  feedbackRating?: TitleFeedbackRating | null;
}

export type DetailView = TitleHubView | MovieHubView;

const SERIES_TARGET_TTL_MS = 6 * 60 * 60 * 1000;
/** A miss (unknown id, or TMDB timed out) must not be retried on the refresh
 *  that follows the load which just learned it. Short on purpose: a real
 *  outage should not hide season metadata for the success TTL. */
const SERIES_TARGET_MISS_TTL_MS = 60_000;
// L2: durable Postgres cache, so the season list + artwork survive restarts and
// the page renders from the DB instead of re-hitting TMDB on every cold load.
let durableTargetCache: DurableJsonCache | null = null;
function getDurableTargetCache(): DurableJsonCache {
  if (durableTargetCache) {
    return durableTargetCache;
  }
  // Desktop (SQLite) build has no Postgres — calling postgresConnectionString()
  // would throw, so the durable L2 degrades to an in-memory JSON cache (a lost
  // cache on restart is fine; L1 already resets per process).
  durableTargetCache = process.env.MEDIA_TRACK_SQLITE_PATH?.trim()
    ? new InMemoryJsonCache()
    : new PostgresMediaSearchCache({ connectionString: postgresConnectionString() });
  return durableTargetCache;
}

/** Live TMDB read, then a best-effort durable write. A write failure is logged
 *  and the prepared target is still returned, so the in-process memo can keep it. */
export async function loadSeriesTargetWithCache(
  tmdbId: number,
  durable: DurableJsonCache,
  fetchTarget: (tmdbId: number) => Promise<PreparedSeriesTarget | null>,
): Promise<PreparedSeriesTarget | null> {
  const fromDb = await durable.getJson<PreparedSeriesTarget>(`series-target:${tmdbId}`);
  if (fromDb) return fromDb;
  let value: PreparedSeriesTarget | null;
  try {
    value = await fetchTarget(tmdbId);
  } catch {
    return null;
  }
  try {
    await durable.setJson(`series-target:${tmdbId}`, value, SERIES_TARGET_TTL_MS);
  } catch (error) {
    console.error(
      `[media-track] series-target cache write failed for ${tmdbId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return value;
}

async function loadSeriesTarget(tmdbId: number): Promise<PreparedSeriesTarget | null> {
  return loadSeriesTargetWithCache(tmdbId, getDurableTargetCache(), async (id) =>
    prepareSeriesTarget({
      tmdbId: id,
      qualityPreference: "4K",
      metadataProvider: createTmdbMetadataProvider(await getTmdbAccesses(getAccountScopedSettings(await getCurrentAccountId()))),
    }),
  );
}

const seriesTargetMemo = createTtlMemo<PreparedSeriesTarget>({
  successTtlMs: SERIES_TARGET_TTL_MS,
  failureTtlMs: SERIES_TARGET_MISS_TTL_MS,
  load: loadSeriesTarget,
});

/**
 * Season metadata + artwork for a title, independent of tracking state.
 * Live TMDB when configured (cached 6h per title). A miss is remembered for a
 * minute so refresh does not wait on it again. A refetch that fails keeps the
 * last successful payload instead of blanking the season list. A durable-cache
 * write failure does not discard a live result. Demo candidates otherwise;
 * null when the title was never known.
 */
async function seriesTargetFor(tmdbId: number): Promise<PreparedSeriesTarget | null> {
  if (process.env.MEDIA_TRACK_SEARCH_PROVIDER === "tmdb") {
    return seriesTargetMemo(tmdbId);
  }

  const candidate = findDemoCandidateByTmdbId(tmdbId);
  if (!candidate || candidate.mediaType !== "tv") {
    return null;
  }
  const title: MediaTitle = {
    id: `tmdb_tv_${candidate.tmdbId}`,
    tmdbId: candidate.tmdbId,
    type: "tv",
    title: candidate.title,
    originalTitle: candidate.originalTitle,
    year: candidate.year,
    aliases:
      candidate.originalTitle && candidate.originalTitle !== candidate.title
        ? [candidate.originalTitle]
        : [],
    posterPath: candidate.posterPath,
    backdropPath: candidate.backdropPath,
    overview: candidate.overview,
  };
  return {
    title,
    seasons: candidate.seasons.map((season) => ({
      seasonNumber: season.seasonNumber,
      totalEpisodes: season.episodeCount,
      latestAiredEpisode: season.latestAiredEpisode,
    })),
    keyword: candidate.title.trim(),
  };
}

function driveBadgeLabel(provider: string | undefined, fallbackLabel?: string | null): string {
  if (fallbackLabel && fallbackLabel.trim().length > 0) {
    return fallbackLabel.trim();
  }
  if (provider && isRegisteredStorageProvider(provider)) {
    return getStorageBrand(provider).label.replace(/\s*网盘$/, "");
  }
  return provider ?? "网盘";
}

export async function getTitleHubView(
  tmdbId: number,
  storageId?: string,
  options?: {
    allowProxyStreams?: boolean;
    preloaded?: {
      scope: Awaited<ReturnType<typeof getActiveWorkspaceScope>>;
      allTrackedStates: Awaited<ReturnType<ReturnType<typeof getWorkflowRepository>["listTrackedSeasonStates"]>>;
    };
  },
): Promise<TitleHubView | null> {
  const allowProxyStreams = options?.allowProxyStreams ?? true;
  const repository = getWorkflowRepository();
  let scope: Awaited<ReturnType<typeof getActiveWorkspaceScope>>;
  let allTrackedStates: Awaited<ReturnType<typeof repository.listTrackedSeasonStates>>;
  if (options?.preloaded) {
    scope = options.preloaded.scope;
    allTrackedStates = options.preloaded.allTrackedStates;
  } else {
    scope = await getActiveWorkspaceScope(storageId);
    await ensureDemoSeeded(repository);
    allTrackedStates = await repository.listTrackedSeasonStates(scope);
  }
  const trackedStates = allTrackedStates.filter(
    // tv AND anime are season-shaped detail pages; only movies are excluded.
    (state) => state.title.tmdbId === tmdbId && state.title.type !== "movie",
  );
  const dbTitle = trackedStates[0]?.title;
  const resolvedMediaType: "tv" | "anime" = dbTitle?.type === "anime" ? "anime" : "tv";
  const [target, storages, progressRows, activeRuns] = await Promise.all([
    seriesTargetFor(tmdbId),
    repository.listConnectedStorages(scope.accountId),
    repository.listPlaybackProgress
      ? repository.listPlaybackProgress(scope.accountId, { tmdbId, mediaType: resolvedMediaType })
      : Promise.resolve([] as PlaybackProgress[]),
    repository.listActiveWorkflowRuns(scope),
  ]);
  if (trackedStates.length === 0 && target === null) {
    return null;
  }

  const storageMetaById = new Map(
    storages.map((s) => [s.id, { provider: s.provider, label: s.label }]),
  );
  const isStoragePlayable = (id: string): boolean => {
    const metaInfo = storageMetaById.get(id);
    if (!metaInfo) return false;
    return allowProxyStreams || isDirectRedirectProvider(metaInfo.provider);
  };

  const progressBySeasonEp = new Map<string, PlaybackProgress>();
  for (const row of progressRows) {
    if (row.tmdbId === tmdbId && row.mediaType === resolvedMediaType) {
      progressBySeasonEp.set(`${row.seasonNumber}::${row.episodeNumber}`, row);
    }
  }
  const meta = {
    title: dbTitle?.title ?? target?.title.title ?? `TMDB ${tmdbId}`,
    originalTitle: dbTitle?.originalTitle ?? target?.title.originalTitle ?? "",
    year: dbTitle?.year ?? target?.title.year ?? 0,
    overview: dbTitle?.overview ?? target?.title.overview ?? "",
    posterPath: dbTitle?.posterPath ?? target?.title.posterPath ?? null,
    backdropPath: dbTitle?.backdropPath ?? target?.title.backdropPath ?? null,
  };

  // Deduplicate tracked states by seasonNumber: when multiple drives track the same
  // season, getTrackedSeasonStatusView with scope.connectedStorageId === null merges
  // their obtained episodes across drives via obtainedEpisodesForSeason.
  const trackedBySeason = new Map<number, (typeof trackedStates)[number]>();
  const statesBySeason = new Map<number, typeof trackedStates>();
  for (const state of trackedStates) {
    const list = statesBySeason.get(state.season.seasonNumber) ?? [];
    list.push(state);
    statesBySeason.set(state.season.seasonNumber, list);
    const prev = trackedBySeason.get(state.season.seasonNumber);
    if (!prev || state.season.latestAiredEpisode > prev.season.latestAiredEpisode) {
      trackedBySeason.set(state.season.seasonNumber, state);
    }
  }
  const seasonNumbers = [
    ...new Set([
      ...(target?.seasons.map((season) => season.seasonNumber) ?? []),
      ...trackedStates.map((state) => state.season.seasonNumber),
    ]),
  ].sort((a, b) => a - b);

  // 并行拉取各已追踪季的详情状态，消除逐季串行 N+1 往返
  const statusViewBySeason = new Map<
    number,
    Awaited<ReturnType<typeof getTrackedSeasonStatusView>>
  >();
  await Promise.all(
    seasonNumbers.map(async (seasonNumber) => {
      const tracked = trackedBySeason.get(seasonNumber);
      if (!tracked) return;
      const view = await getTrackedSeasonStatusView({
        repository,
        trackedSeasonId: tracked.season.id,
        scope,
      });
      statusViewBySeason.set(seasonNumber, view);
    }),
  );

  const seasons: TitleHubSeason[] = [];
  for (const seasonNumber of seasonNumbers) {
    const tracked = trackedBySeason.get(seasonNumber);
    const targetSeason = target?.seasons.find((season) => season.seasonNumber === seasonNumber);
    if (tracked) {
      const seasonGroup = statesBySeason.get(seasonNumber) ?? [tracked];
      const view = statusViewBySeason.get(seasonNumber);
      const episodesWithBadges: TitleHubEpisode[] = (view?.episodes ?? []).map((ep) => {
        const rawDrives = ep.drives ?? [];
        const driveBadges: EpisodeDriveBadge[] = rawDrives.map((d) => {
          const metaInfo = storageMetaById.get(d.storageId);
          return {
            storageId: d.storageId,
            label: driveBadgeLabel(metaInfo?.provider, metaInfo?.label),
            sizeBytes: d.sizeBytes,
            quality: d.quality,
            ...(d.fileStatus ? { fileStatus: d.fileStatus } : {}),
          };
        });
        const allMissingOnDrive =
          ep.obtained &&
          driveBadges.length > 0 &&
          driveBadges.every((d) => d.fileStatus === "missing_on_drive");
        const hasUsableFile =
          rawDrives.some(
            (d) =>
              d.fileStatus !== "missing_on_drive" &&
              d.fileIds.some((id) => Boolean(id)) &&
              storageMetaById.has(d.storageId),
          ) ||
          (rawDrives.length === 0 && ep.verifiedFileCount > 0 && storageMetaById.size > 0);
        const hasDirectPlayableFile =
          rawDrives.some(
            (d) =>
              d.fileStatus !== "missing_on_drive" &&
              d.fileIds.some((id) => Boolean(id)) &&
              isStoragePlayable(d.storageId),
          ) ||
          (rawDrives.length === 0 &&
            ep.verifiedFileCount > 0 &&
            seasonGroup.some((s) =>
              Boolean(s.connectedStorageId && isStoragePlayable(s.connectedStorageId)),
            ));
        let episodeNumber = 0;
        try {
          episodeNumber = episodePartsFromCode(ep.episodeCode).episodeNumber;
        } catch {
          episodeNumber = 0;
        }
        const progressLabel =
          episodeNumber > 0
            ? formatPlaybackProgressLabel(progressBySeasonEp.get(`${seasonNumber}::${episodeNumber}`))
            : null;
        const embyItemId =
          ep.obtained && !allMissingOnDrive && hasUsableFile && hasDirectPlayableFile && episodeNumber > 0
            ? buildEmbyItemId({
                kind: "episode",
                mediaType: resolvedMediaType,
                tmdbId,
                seasonNumber,
                episodeNumber,
              })
            : undefined;
        return {
          ...ep,
          ...(driveBadges.length > 0 ? { driveBadges } : {}),
          ...(embyItemId ? { embyItemId } : {}),
          ...(allMissingOnDrive ? { allMissingOnDrive: true } : {}),
          ...(progressLabel ? { progressLabel } : {}),
        };
      });
      const totalEpisodes = tracked.season.totalEpisodes;
      const latestAiredEpisode = tracked.season.latestAiredEpisode;
      const airedCount = Math.min(latestAiredEpisode, totalEpisodes);
      const obtainedCount = view?.obtainedCount ?? 0;
      const allAiredObtained = totalEpisodes > 0 && latestAiredEpisode >= totalEpisodes && obtainedCount >= airedCount;
      const allCompleted = seasonGroup.every((s) => s.season.status === "completed");
      seasons.push({
        seasonNumber,
        totalEpisodes,
        latestAiredEpisode,
        tracked: true,
        status: allCompleted || allAiredObtained ? "completed" : "active",
        obtainedCount,
        missingAiredCount: view?.missingAiredCount ?? 0,
        trackedSeasonId: tracked.season.id,
        episodes: episodesWithBadges,
      });
    } else if (targetSeason) {
      seasons.push({
        seasonNumber,
        totalEpisodes: targetSeason.totalEpisodes,
        latestAiredEpisode: targetSeason.latestAiredEpisode,
        tracked: false,
        status: null,
        obtainedCount: 0,
        missingAiredCount: 0,
        trackedSeasonId: null,
        episodes: [],
      });
    }
  }

  const untrackedSeasonNumbers = seasons
    .filter((season) => !season.tracked)
    .map((season) => season.seasonNumber);
  const aggregate = aggregateStateFromSeasons(seasons);
  const airing = aggregateAiring(seasons);

  const acquiring = activeRuns.some(
    (snapshot) => snapshot.title.tmdbId === tmdbId && isUserVisibleWorkflowKind(snapshot.workflowRun.kind),
  );

  return {
    kind: "tv",
    ...(resolvedMediaType === "anime" ? { mediaType: "anime" as const } : {}),
    tmdbId,
    ...meta,
    aggregate,
    airing,
    seasons,
    untrackedSeasonNumbers,
    acquiring,
  };
}

const tvAggregateCreditsUpgraded = new Set<number>();
const CREDITS_UPGRADE_TIMEOUT_MS = 2_500;

/** 复用 tmdb_enrichment_cache 按需加载演职员（导演/主创/编剧/主演）；
 *  对上线前缓存的老版 TV 条目（缺少 aggregate_credits 导演/编剧）自动静默补拉一次。 */
async function loadTitleCredits(
  kind: "movie" | "tv",
  tmdbId: number,
  accountId: string,
): Promise<TitleCredits | undefined> {
  if (isDemoMode() || !Number.isInteger(tmdbId) || tmdbId <= 0) return undefined;
  const repository = getWorkflowRepository();
  const target = { tmdbKind: kind, tmdbId, seasonNumber: 0 } as const;

  try {
    await ensureVirtualEmbyTmdbEnrichment([target], accountId);
  } catch {
    // 降级：继续尝试读取本地已有缓存
  }

  let people: TmdbEnrichedPerson[] | undefined;
  if (repository.getTmdbEnrichment) {
    try {
      const record = await repository.getTmdbEnrichment(target);
      people = record?.titleData?.people;
    } catch {
      people = undefined;
    }
  }

  // 若 TV 旧缓存缺少导演或编剧，静默用带 aggregate_credits 的接口补拉一次并回写
  if (
    kind === "tv" &&
    !tvAggregateCreditsUpgraded.has(tmdbId) &&
    people &&
    !people.some((p) => p.type === "Writer") &&
    !people.some((p) => p.type === "Director" && p.role === "导演")
  ) {
    tvAggregateCreditsUpgraded.add(tmdbId);
    if (tvAggregateCreditsUpgraded.size > 500) {
      tvAggregateCreditsUpgraded.clear();
      tvAggregateCreditsUpgraded.add(tmdbId);
    }
    try {
      const accesses = await getTmdbAccesses(getAccountScopedSettings(accountId));
      if (accesses.length > 0) {
        const provider = createTmdbMetadataProvider(accesses);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const fresh = await Promise.race([
          provider.getTvEnrichment(tmdbId),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), CREDITS_UPGRADE_TIMEOUT_MS);
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        if (fresh) {
          people = fresh.people;
          if (repository.upsertTmdbEnrichment) {
            await repository.upsertTmdbEnrichment({
              tmdbKind: "tv",
              tmdbId,
              seasonNumber: 0,
              titleData: fresh,
              fetchedAt: new Date().toISOString(),
            });
          }
        }
      }
    } catch {
      // 忽略补拉失败，继续使用已有缓存
    }
  }

  return buildTitleCreditsFromPeople(people);
}

/**
 * The detail entry the title page calls: a movie returns a single-status
 * MovieHubView (fixing the "没有找到这部剧" dead end for films), everything else
 * the season-shaped TitleHubView. Tracked movies resolve from the DB with no
 * TMDB round-trip; an untracked title falls through to the TV hub, then to a
 * TMDB movie lookup.
 */
export async function getDetailView(
  tmdbId: number,
  storageId?: string,
  typeHint?: "movie" | "tv" | "anime",
  options?: { allowProxyStreams?: boolean },
): Promise<DetailView | null> {
  const allowProxyStreams = options?.allowProxyStreams ?? true;
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const now = new Date().toISOString();

  const attachCredits = async (view: DetailView | null): Promise<DetailView | null> => {
    if (!view) return null;
    const [credits, feedback] = await Promise.all([
      loadTitleCredits(view.kind, view.tmdbId, scope.accountId),
      repository.getTitleFeedback
        ? repository
            .getTitleFeedback({
              accountId: scope.accountId,
              mediaType: view.kind,
              tmdbId: view.tmdbId,
            })
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    return {
      ...view,
      ...(credits ? { credits } : {}),
      feedbackRating: feedback?.rating ?? null,
    };
  };

  const allTrackedStates = await repository.listTrackedSeasonStates(scope);
  const trackedForTitle = allTrackedStates.filter((state) => state.title.tmdbId === tmdbId);
  const movieStates = trackedForTitle.filter((state) => state.title.type === "movie");
  if (movieStates.length > 0) {
    const movieState = movieStates[0]!;
    const [activeRuns, storages, union, movieProgress] = await Promise.all([
      repository.listActiveWorkflowRuns(scope),
      repository.listConnectedStorages(scope.accountId),
      repository.obtainedEpisodesForSeason
        ? repository.obtainedEpisodesForSeason(movieState.season.id, scope.accountId)
        : Promise.resolve(null),
      repository.getPlaybackProgress
        ? repository.getPlaybackProgress({
            accountId: scope.accountId,
            tmdbId,
            mediaType: "movie",
            seasonNumber: 1,
            episodeNumber: 1,
          })
        : Promise.resolve(null),
    ]);
    const acquiring = activeRuns.some(
      (snapshot) => snapshot.title.tmdbId === tmdbId && isUserVisibleWorkflowKind(snapshot.workflowRun.kind),
    );
    let obtained = movieStates.some((s) => s.episodes.some((episode) => episode.obtained));
    const driveBadges: EpisodeDriveBadge[] = [];
    let hasUsableMovieFile = false;
    let hasDirectPlayableMovieFile = false;
    const storageMetaById = new Map(
      storages.map((s) => [s.id, { provider: s.provider, label: s.label }]),
    );
    const isStoragePlayable = (id: string): boolean => {
      const metaInfo = storageMetaById.get(id);
      if (!metaInfo) return false;
      return allowProxyStreams || isDirectRedirectProvider(metaInfo.provider);
    };
    if (union) {
      if (scope.connectedStorageId === null && union.some((c) => c.obtained)) {
        obtained = true;
      }
      for (const row of union) {
        if (!row.obtained) continue;
        for (const d of row.drives) {
          if (scope.connectedStorageId !== null && d.storageId !== scope.connectedStorageId) continue;
          if (
            d.fileStatus !== "missing_on_drive" &&
            d.fileIds.some((id) => Boolean(id)) &&
            storageMetaById.has(d.storageId)
          ) {
            hasUsableMovieFile = true;
            if (isStoragePlayable(d.storageId)) {
              hasDirectPlayableMovieFile = true;
            }
          }
          if (driveBadges.some((b) => b.storageId === d.storageId)) continue;
          const metaInfo = storageMetaById.get(d.storageId);
          driveBadges.push({
            storageId: d.storageId,
            label: driveBadgeLabel(metaInfo?.provider, metaInfo?.label),
            sizeBytes: d.sizeBytes,
            quality: d.quality,
            ...(d.fileStatus ? { fileStatus: d.fileStatus } : {}),
          });
        }
      }
    }
    const tombstonedStorages = new Set(
      driveBadges.filter((b) => b.fileStatus === "missing_on_drive").map((b) => b.storageId),
    );
    if (!hasUsableMovieFile) {
      hasUsableMovieFile = movieStates.some(
        (s) =>
          Boolean(
            s.connectedStorageId &&
              storageMetaById.has(s.connectedStorageId) &&
              !tombstonedStorages.has(s.connectedStorageId),
          ) &&
          s.episodes.some((ep) => ep.obtained && ep.verifiedFileIds.some((id) => Boolean(id))),
      );
    }
    if (!hasDirectPlayableMovieFile) {
      hasDirectPlayableMovieFile = movieStates.some(
        (s) =>
          Boolean(
            s.connectedStorageId &&
              isStoragePlayable(s.connectedStorageId) &&
              !tombstonedStorages.has(s.connectedStorageId),
          ) &&
          s.episodes.some((ep) => ep.obtained && ep.verifiedFileIds.some((id) => Boolean(id))),
      );
    }
    const allMissingOnDrive =
      obtained &&
      !hasUsableMovieFile &&
      driveBadges.length > 0 &&
      driveBadges.every((d) => d.fileStatus === "missing_on_drive");
    const progressLabel = formatPlaybackProgressLabel(movieProgress);
    const embyItemId =
      obtained && !allMissingOnDrive && hasUsableMovieFile && hasDirectPlayableMovieFile
        ? buildEmbyItemId({ kind: "movie", tmdbId })
        : undefined;
    const reserved = isMovieUnreleased(movieState.title.releaseDate, now);
    const state = acquiring ? "acquiring" : reserved ? "reserved" : obtained ? "acquired" : "missing";
    return attachCredits(
      movieHubViewFromTitle(movieState.title, state, acquiring, obtained, driveBadges, {
        ...(embyItemId ? { embyItemId } : {}),
        ...(allMissingOnDrive ? { allMissingOnDrive: true } : {}),
        ...(progressLabel ? { progressLabel } : {}),
      }),
    );
  }

  // Untracked title: TMDB's movie/tv id namespaces collide (movie 278 ≠ tv 278).
  // The detail page can't guess which; the card carries `typeHint`. When it says
  // movie, resolve the MOVIE namespace FIRST — otherwise the season-shaped hub's
  // TMDB tv lookup spuriously matches an unrelated show with the same numeric id.
  const untrackedMovie = async (): Promise<DetailView | null> => {
    const movieTarget = await movieTargetFromTmdbId(tmdbId);
    if (!movieTarget) {
      return null;
    }
    // Untracked stays untracked even if unreleased — `reserved` means tracked + waiting.
    return movieHubViewFromTitle(movieTarget.title, "untracked", false, false);
  };

  if (typeHint === "movie") {
    const movie = await untrackedMovie();
    if (movie) {
      return attachCredits(movie);
    }
  }

  // Season-shaped (tv/anime) hub — reuse already-fetched scope & tracked states.
  const tv = await getTitleHubView(tmdbId, storageId, {
    allowProxyStreams,
    preloaded: { scope, allTrackedStates },
  });
  if (tv) {
    return attachCredits(tv);
  }

  // Last resort: a movie known to TMDB (e.g. no typeHint).
  return attachCredits(await untrackedMovie());
}

function movieHubViewFromTitle(
  title: MediaTitle,
  state: MovieHubView["state"],
  acquiring: boolean,
  obtained: boolean,
  driveBadges?: EpisodeDriveBadge[],
  playback?: {
    embyItemId?: string;
    allMissingOnDrive?: boolean;
    progressLabel?: string;
  },
): MovieHubView {
  return {
    kind: "movie",
    tmdbId: title.tmdbId,
    title: title.title,
    originalTitle: title.originalTitle,
    year: title.year,
    overview: title.overview ?? "",
    posterPath: title.posterPath ?? null,
    backdropPath: title.backdropPath ?? null,
    releaseDate: title.releaseDate ?? null,
    state,
    acquiring,
    obtained,
    ...(driveBadges && driveBadges.length > 0 ? { driveBadges } : {}),
    ...(playback?.embyItemId ? { embyItemId: playback.embyItemId } : {}),
    ...(playback?.allMissingOnDrive ? { allMissingOnDrive: true } : {}),
    ...(playback?.progressLabel ? { progressLabel: playback.progressLabel } : {}),
  };
}

export async function queueSeasonTracking(
  tmdbId: number,
  seasonNumber: number,
  storageId?: string,
): Promise<CandidateTrackingRequestResult> {
  const scope = await getActiveWorkspaceScope(storageId);
  return queueCandidateTracking(`tmdb_tv_${tmdbId}_s${seasonNumber}`, scope.connectedStorageId);
}

/**
 * "获取剩余": series initialization scoped to the seasons that have no
 * tracking state yet. Already-tracked seasons stay owned by their own
 * lifecycle (Type 3 for active ones); the reconcile step makes any
 * resource overlap harmless.
 */
export async function queueRemainingSeasons(
  tmdbId: number,
  storageId?: string,
): Promise<CandidateTrackingRequestResult> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const target = await seriesTargetFor(tmdbId);
  if (!target) {
    return { status: "unsupported", message: "无法获取该剧的季信息。" };
  }
  const trackedSeasonNumbers = new Set(
    (await repository.listTrackedSeasonStates(scope))
      .filter((state) => state.title.tmdbId === tmdbId && state.title.type !== "movie")
      .map((state) => state.season.seasonNumber),
  );
  const remaining = target.seasons.filter(
    (season) => !trackedSeasonNumbers.has(season.seasonNumber),
  );
  if (remaining.length === 0) {
    return {
      status: "already_tracked",
      workflowRunId: null,
      trackedSeasonId: `tmdb_tv_${tmdbId}_s${target.seasons[0]?.seasonNumber ?? 1}`,
    };
  }
  const queueWorkspace = await resolveQueueStorage(scope.accountId, scope.connectedStorageId);
  if (queueWorkspace.unknown) {
    return { status: "unsupported", message: "网盘工作区不可用（未找到或暂时无法访问），请刷新后重试。" };
  }
  if (queueWorkspace.frozen) {
    return { status: "unsupported", message: frozenDriveMessage(queueWorkspace.provider, "获取") };
  }
  const request = await queueSeriesInitialization({
    title: target.title,
    seasons: remaining,
    keyword: target.keyword,
    repository,
    accountId: scope.accountId,
    connectedStorageId: queueWorkspace.id,
  });
  return {
    status: request.status === "queued" ? "queued" : request.status,
    workflowRunId: request.workflowRunId,
    trackedSeasonId: `tmdb_tv_${tmdbId}_s${remaining[0]?.seasonNumber ?? 1}`,
  };
}

export interface LibraryWallEntry {
  tmdbId: number;
  title: string;
  originalTitle?: string | null;
  year: number;
  type: "movie" | "tv" | "anime";
  posterPath: string | null;
  seasonCount: number;
  obtainedEpisodes: number;
  totalAiredEpisodes: number;
  /** Full season episode count (sum across seasons) — the "9" in 已获取/已播/共 6/6/9. */
  totalEpisodes: number;
  /** Set for an unreleased (reserved) movie; drives the 预定 badge + air date. */
  releaseDate: string | null;
  state: LibraryWallStateValue;
  /** Orthogonal to `state`: still releasing. A `partial` + `airing` card shows
   *  both ⚠️有缺集 and 追更中. */
  airing: boolean;
  /** TMDB 十分制评分（来自 tmdb_enrichment_cache，保留 1 位小数） */
  tmdbRating?: number | null;
  /** 最近一次入库时间（ISO 字符串，来自 episode_copies.recordedAt） */
  addedAt?: string | null;
  /** 最近一次观看时间（ISO 字符串，来自 playback_progress.lastPlayedAt） */
  lastPlayedAt?: string | null;
  /** 用户显式「看过」评价（love / like / meh / dislike） */
  feedbackRating?: TitleFeedbackRating | null;
}

export interface LibraryTypeCounts {
  movie: number;
  tv: number;
  anime: number;
}

/** Poster-wall view of every tracked title. */
export async function getLibraryWall(storageId?: string): Promise<LibraryWallEntry[]> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  await ensureDemoSeeded(repository);
  const now = new Date().toISOString();
  const states = await repository.listTrackedSeasonStates(scope);
  const byTitle = new Map<number, typeof states>();
  const distinctSeasonIds: string[] = [];
  const seenSeasonId = new Set<string>();
  const enrichKeys: Array<{ tmdbKind: "movie" | "tv"; tmdbId: number }> = [];
  const seenEnrichKey = new Set<string>();
  for (const state of states) {
    const list = byTitle.get(state.title.tmdbId) ?? [];
    list.push(state);
    byTitle.set(state.title.tmdbId, list);
    if (!seenSeasonId.has(state.season.id)) {
      seenSeasonId.add(state.season.id);
      distinctSeasonIds.push(state.season.id);
    }
    const kind: "movie" | "tv" = state.title.type === "movie" ? "movie" : "tv";
    const ek = `${kind}:${state.title.tmdbId}`;
    if (!seenEnrichKey.has(ek)) {
      seenEnrichKey.add(ek);
      enrichKeys.push({ tmdbKind: kind, tmdbId: state.title.tmdbId });
    }
  }

  // 并行批量读取入库时间、上次观看时间、TMDB 评分与用户评价（各 1 次批量查询，缺接口时静默降级）
  const [copiesList, playbackList, enrichList, feedbackList] = await Promise.all([
    distinctSeasonIds.length > 0 && repository.listEpisodeCopiesForSeasons
      ? repository.listEpisodeCopiesForSeasons(distinctSeasonIds).catch(() => [])
      : Promise.resolve([]),
    repository.listPlaybackProgress
      ? repository.listPlaybackProgress(scope.accountId).catch(() => [])
      : Promise.resolve([]),
    enrichKeys.length > 0 && repository.listTmdbEnrichments
      ? repository.listTmdbEnrichments(enrichKeys).catch(() => [])
      : Promise.resolve([]),
    repository.listTitleFeedback
      ? repository.listTitleFeedback(scope.accountId).catch(() => [])
      : Promise.resolve([]),
  ]);

  const seasonToTitleKey = new Map<string, string>();
  for (const state of states) {
    const kind = state.title.type === "movie" ? "movie" : "tv";
    seasonToTitleKey.set(state.season.id, `${kind}:${state.title.tmdbId}`);
  }
  const latestAddedByKey = new Map<string, string>();
  for (const copy of copiesList) {
    if (scope.connectedStorageId && copy.storageId !== scope.connectedStorageId) continue;
    const tk = seasonToTitleKey.get(copy.trackedSeasonId);
    if (!tk || !copy.recordedAt) continue;
    const prev = latestAddedByKey.get(tk);
    if (!prev || copy.recordedAt > prev) {
      latestAddedByKey.set(tk, copy.recordedAt);
    }
  }

  const latestPlayedByKey = new Map<string, string>();
  for (const prog of playbackList) {
    if (!prog.lastPlayedAt) continue;
    const kind = prog.mediaType === "movie" ? "movie" : "tv";
    const tk = `${kind}:${prog.tmdbId}`;
    const prev = latestPlayedByKey.get(tk);
    if (!prev || prog.lastPlayedAt > prev) {
      latestPlayedByKey.set(tk, prog.lastPlayedAt);
    }
  }

  const tmdbRatingByKey = new Map<string, number>();
  for (const rec of enrichList) {
    if (rec.seasonNumber !== 0) continue;
    const va = rec.titleData?.voteAverage;
    if (typeof va === "number" && Number.isFinite(va) && va > 0 && va <= 10) {
      tmdbRatingByKey.set(`${rec.tmdbKind}:${rec.tmdbId}`, Math.round(va * 10) / 10);
    }
  }

  const feedbackByKey = new Map<string, TitleFeedbackRating>();
  for (const fb of feedbackList) {
    feedbackByKey.set(`${fb.mediaType}:${fb.tmdbId}`, fb.rating);
  }

  // 并发补齐缺失海报错过的旧片单条目
  const missingPosterTargets = [...byTitle.entries()].filter(([, states]) => !states[0]!.title.posterPath);
  const fetchedPosterByTmdb = new Map<number, string | null>();
  if (missingPosterTargets.length > 0) {
    await Promise.all(
      missingPosterTargets.map(async ([tmdbId, states]) => {
        const type = states[0]!.title.type;
        const poster =
          type === "movie"
            ? (await movieTargetFromTmdbId(tmdbId))?.title.posterPath ?? null
            : (await seriesTargetFor(tmdbId))?.title.posterPath ?? null;
        fetchedPosterByTmdb.set(tmdbId, poster);
      }),
    );
  }

  const entries: LibraryWallEntry[] = [];
  for (const [tmdbId, titleStates] of byTitle) {
    const title = titleStates[0]!.title;
    const posterPath = title.posterPath ?? fetchedPosterByTmdb.get(tmdbId) ?? null;
    const { seasonCount, obtained, aired, total, anyActive } = summarizeTrackedSeasons(titleStates);
    // An unreleased movie is 预定 (reserved), not 有缺集 — its anchor reads aired=1
    // but it simply hasn't come out yet.
    const unreleased = title.type === "movie" && isMovieUnreleased(title.releaseDate, now);
    const metaKey = `${title.type === "movie" ? "movie" : "tv"}:${tmdbId}`;
    entries.push({
      tmdbId,
      title: title.title,
      originalTitle: title.originalTitle ?? null,
      year: title.year,
      type: title.type,
      posterPath,
      seasonCount,
      obtainedEpisodes: obtained,
      totalAiredEpisodes: aired,
      totalEpisodes: total,
      releaseDate: title.releaseDate ?? null,
      state: libraryWallState({ obtained, aired, anyActive, unreleased }),
      airing: libraryWallAiring({ anyActive, unreleased }),
      tmdbRating: tmdbRatingByKey.get(metaKey) ?? null,
      addedAt: latestAddedByKey.get(metaKey) ?? null,
      lastPlayedAt: latestPlayedByKey.get(metaKey) ?? null,
      feedbackRating: feedbackByKey.get(metaKey) ?? null,
    });
  }
  return entries.sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"));
}

export interface InProgressTitle {
  tmdbId: number;
  title: string;
  year: number;
  type: "movie" | "tv" | "anime";
  posterPath: string | null;
}

/**
 * Titles with an acquisition run still queued/running — they surface in the
 * library as non-clickable "获取中" poster placeholders until the run finishes
 * and the title materializes as a real card. A replace_request run is not one:
 * its title is already in the library, and those runs queue last and pile up
 * after each sweep — the card must still open the page, where the user edits or
 * withdraws the message (design §1 G2).
 */
export async function getInProgressTitles(storageId?: string): Promise<InProgressTitle[]> {
  const repository = getWorkflowRepository();
  const scope = await getActiveWorkspaceScope(storageId);
  const active = (await repository.listActiveWorkflowRuns(scope)).filter(
    (snapshot) => snapshot.workflowRun.kind !== "replace_request" && isUserVisibleWorkflowKind(snapshot.workflowRun.kind),
  );
  const uniqueTitles: Array<(typeof active)[number]["title"]> = [];
  const seenTmdb = new Set<number>();
  for (const snapshot of active) {
    if (seenTmdb.has(snapshot.title.tmdbId)) continue;
    seenTmdb.add(snapshot.title.tmdbId);
    uniqueTitles.push(snapshot.title);
  }
  const missingPosterTitles = uniqueTitles.filter((t) => !t.posterPath);
  const fetchedPosters = new Map<number, string | null>();
  if (missingPosterTitles.length > 0) {
    await Promise.all(
      missingPosterTitles.map(async (title) => {
        const poster =
          title.type === "movie"
            ? (await movieTargetFromTmdbId(title.tmdbId))?.title.posterPath ?? null
            : (await seriesTargetFor(title.tmdbId))?.title.posterPath ?? null;
        fetchedPosters.set(title.tmdbId, poster);
      }),
    );
  }
  return uniqueTitles.map((title) => ({
    tmdbId: title.tmdbId,
    title: title.title,
    year: title.year,
    type: title.type,
    posterPath: title.posterPath ?? fetchedPosters.get(title.tmdbId) ?? null,
  }));
}

/** Get count of each media type in the library. */
export function getLibraryTypeCounts(entries: LibraryWallEntry[]): LibraryTypeCounts {
  return {
    movie: entries.filter((entry) => entry.type === "movie").length,
    tv: entries.filter((entry) => entry.type === "tv").length,
    anime: entries.filter((entry) => entry.type === "anime").length,
  };
}
