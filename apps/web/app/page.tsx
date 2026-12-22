import Link from "next/link";
import { Suspense } from "react";
import { Library, TriangleAlert } from "lucide-react";
import { AcquiringPoller } from "../components/acquiring-poller";
import { AppSidebar } from "../components/app-sidebar";
import { RequestTrackButton } from "../components/request-track-button";
import { AcquireProgressBadge } from "../components/acquire-progress-badge";
import { DemoSessionLibrary } from "../components/demo-session-library";
import { LibraryQuickFind } from "../components/library-quick-find";
import { RememberQuery } from "../components/search-memory";
import { SearchBackButton } from "../components/search-back-button";
import { SearchForm } from "../components/search-form";
import { SeasonRequestMenu } from "../components/season-request-menu";
import { TrendingRow } from "../components/trending-row";
import type { TrackedBadgeInfo } from "../components/discover-hub";
import { ratingItemKey } from "../lib/discover-catalog";
import { libraryWallState, summarizeTrackedSeasons } from "../lib/title-aggregate";
import { isMovieUnreleased, showHref } from "@media-track/workflow";
import { ConnectNoticeBanner } from "../components/connect-notice-banner";
import { GitHubNameplate } from "../components/github-nameplate";
import type { TrendingKind } from "../lib/trending";
import { getSearchView } from "../lib/search-page";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { PosterImage } from "../components/poster-image";
import { getInProgressTitles, getLibraryWall } from "../lib/title-hub";
import {
  ensureDemoSeeded,
  getActiveWorkspaceScope,
  getWorkflowRepository,
} from "../lib/workflow-runtime";
import { resolveConnectNoticeConditions } from "../lib/connect-notice-server";
import { shouldShowConnectNotice } from "../lib/connect-notice";
import type { SearchCandidateCard, TrackedSeasonState } from "@media-track/workflow";

/** Workspace base path: "/" is the account's primary drive, "/w/<id>" a
 *  specific drive. Library links must route within the current workspace —
 *  hardcoding "/" silently jumps to the primary drive from any other drive. */
function workspaceBasePath(storageId?: string): string {
  return storageId ? `/w/${storageId}` : "/";
}

export default function Page({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <HomeView searchParams={searchParams} />;
}

/**
 * Shared home surface for both the root route (storageId undefined → the
 * account's primary drive) and the /w/<storageId> workspace route (a specific
 * drive). The library + search awareness are scoped to that workspace.
 */
export function HomeView({
  searchParams,
  storageId,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>> | undefined;
  storageId?: string | undefined;
}) {
  // searchParams is a dynamic input. Reading it inside a Suspense boundary lets
  // the static app shell prerender instead of the whole route blocking on it —
  // this is what silences the cacheComponents "blocking-route" warning. The await
  // resolves from the request URL (no I/O), so the fallback is effectively instant.
  return (
    <Suspense fallback={<HomeShell />}>
      <HomeSurface searchParams={searchParams} storageId={storageId} />
    </Suspense>
  );
}

function HomeShell() {
  return (
    <div className="app-shell">
      <AppSidebar active="search" />
      <main className="main product-main" aria-busy="true" />
    </div>
  );
}

async function HomeSurface({
  searchParams,
  storageId,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>> | undefined;
  storageId?: string | undefined;
}) {
  const params = (await searchParams) ?? {};
  const query = stringParam(params.q);
  const activeTab = stringParam(params.tab) === "library" ? "library" : "search";
  const mediaType = stringParam(params.type) || "all";
  const filter = stringParam(params.filter) || "all";
  const trendingParam = stringParam(params.trending);
  const hasTrendingParam = trendingParam === "movie" || trendingParam === "tv" || trendingParam === "anime";
  const activeTrending: TrendingKind =
    trendingParam === "tv" ? "tv" : trendingParam === "anime" ? "anime" : "movie";
  // Tree model: keep searches inside the ACTIVE workspace so an acquisition lands
  // on the drive you're viewing — not silently on the primary drive. Root route
  // (no storageId) posts to "/" as before.
  const basePath = workspaceBasePath(storageId);

  // Connect notice: only on the root home page (no storageId), only on search tab
  const connectConditions = await resolveConnectNoticeConditions();
  const showConnectNotice =
    !storageId && activeTab === "search" && shouldShowConnectNotice(connectConditions);

  return (
    <div className="app-shell">
      <AppSidebar active={activeTab} searchQuery={query} basePath={basePath} activeStorageId={storageId} />

      <main className="main product-main">
        {showConnectNotice ? (
          <ConnectNoticeBanner hasTunnelToken={connectConditions.hasTunnelToken} />
        ) : null}
        {activeTab === "search" ? (
          <section className="search-surface">
            <RememberQuery query={query} basePath={basePath} />
            <div className="search-sticky-bar">
              <SearchForm basePath={basePath} defaultQuery={query} />
            </div>
            <Suspense key={`search-${query}`} fallback={<SearchResultsSkeleton />}>
              <SearchResults
                query={query}
                storageId={storageId}
                activeTrending={activeTrending}
                hasTrendingParam={hasTrendingParam}
                basePath={basePath}
              />
            </Suspense>
          </section>
        ) : (
          <>
            <DemoSessionLibrary />
            <Suspense fallback={<LibrarySurfaceSkeleton />}>
              <LibrarySurface mediaType={mediaType} filter={filter} storageId={storageId} />
            </Suspense>
          </>
        )}
        <GitHubNameplate />
      </main>
    </div>
  );
}

async function SearchResults({
  query,
  storageId,
  activeTrending,
  hasTrendingParam,
  basePath,
}: {
  query: string;
  storageId?: string | undefined;
  activeTrending: TrendingKind;
  hasTrendingParam: boolean;
  basePath: string;
}) {
  const repository = getWorkflowRepository();
  const [searchView, , scope, inProgress] = await Promise.all([
    getSearchView(query, storageId),
    ensureDemoSeeded(repository),
    getActiveWorkspaceScope(storageId),
    getInProgressTitles(storageId),
  ]);
  const allTrackedStates = await repository.listTrackedSeasonStates(scope);
  const trackedByTmdbId = new Map<number, TrackedSeasonState[]>();
  const allByKey = new Map<string, TrackedSeasonState[]>();
  for (const state of allTrackedStates) {
    const k = ratingItemKey(state.title.type, state.title.tmdbId);
    const allList = allByKey.get(k) ?? [];
    allList.push(state);
    allByKey.set(k, allList);
    // Season-awareness covers anything tracked with seasons — TV AND anime
    // (anime is a TV-shaped title routed to its own library). Only movies, which
    // have no season menu, are excluded. (Was `!== "tv"`, which wrongly hid every
    // acquired anime's tracked state on the search card.)
    if (state.title.type === "movie") {
      continue;
    }
    const list = trackedByTmdbId.get(state.title.tmdbId) ?? [];
    list.push(state);
    trackedByTmdbId.set(state.title.tmdbId, list);
  }

  // 复用到发现页海报卡的「已入库 / 追更中 / 有缺集 / 已预定」角标（零额外查库）
  const trackedMap: Record<string, TrackedBadgeInfo> = {};
  if (searchView.state === "empty" && allByKey.size > 0) {
    const nowIso = new Date().toISOString();
    for (const [k, group] of allByKey) {
      const title = group[0]!.title;
      const { obtained, aired, anyActive } = summarizeTrackedSeasons(group);
      const unreleased = title.type === "movie" && isMovieUnreleased(title.releaseDate, nowIso);
      trackedMap[k] = {
        state: libraryWallState({ obtained, aired, anyActive, unreleased }),
        mediaType: title.type,
      };
    }
  }

  const inProgressIds = new Set(inProgress.map((title) => title.tmdbId));

  return (
    <>
      {inProgress.length > 0 ? <AcquiringPoller /> : null}
      {searchView.state === "empty" ? (
        <TrendingRow
          activeKind={activeTrending}
          hasTrendingParam={hasTrendingParam}
          basePath={basePath}
          storageId={storageId}
          trackedMap={trackedMap}
        />
      ) : searchView.state === "provider_error" ? (
        // Every TMDB access (direct + proxy) is unreachable from this deployment —
        // a GFW-blocked network without a proxy (issue #134). Degrade with
        // actionable guidance instead of letting the server component 500.
        <section className="search-results" aria-label="搜索结果">
          <SearchBackButton basePath={basePath} />
          <div className="quiet-state compact" role="alert">
            <TriangleAlert size={22} aria-hidden />
            <strong>搜索暂时不可用：连不上元数据服务（TMDB）</strong>
            <span>
              当前部署环境连不上 TMDB，内置代理也不通。国内网络未配置代理时常见——
              给部署主机（或容器）配置可访问外网的代理后重试。
            </span>
            {/* Deliberately a full-reload <a>, not <Link>: retry must re-run the
                server render (re-probe TMDB). A client-side navigation to the
                SAME URL can be served from the router cache as a no-op. */}
            <a className="primary-button" href={`${basePath}?q=${encodeURIComponent(searchView.query)}`}>
              重试
            </a>
            {searchView.providerError ? (
              <span className="panel-note">{searchView.providerError}</span>
            ) : null}
          </div>
        </section>
      ) : (
        <section className="search-results" aria-label="搜索结果">
          <SearchBackButton basePath={basePath} />
          <div className="section-heading">
            <div>
              <h2>结果</h2>
              <p>
                {searchView.candidates.length} 个候选
                {searchView.cacheStatus === "hit" ? "，来自缓存" : ""}
              </p>
              {searchView.interpretedQuery ? (
                <p className="panel-note">
                  「{searchView.query}」像是描述而不是片名 —— 已按「{searchView.interpretedQuery}」搜索。
                </p>
              ) : null}
            </div>
          </div>
          {searchView.candidates.length > 0 ? (
            <div className="candidate-grid">
              {searchView.candidates.map((candidate) => (
                <CandidateCard
                  candidate={candidate}
                  acquiring={inProgressIds.has(candidate.tmdbId)}
                  trackedLabel={
                    // The per-season summary ("第 N 季已获取/追更中") is a TV concept.
                    // A movie has no seasons — let it fall through to its own
                    // 已获取/已追踪 action label instead of an invented "第 1 季".
                    candidate.mediaType === "tv"
                      ? trackedSummaryLabel(
                          trackedByTmdbId.get(candidate.tmdbId) ?? [],
                          candidate.seasonNumbers.length,
                        )
                      : null
                  }
                  trackedSeasonNumbers={[
                    ...new Set(
                      (trackedByTmdbId.get(candidate.tmdbId) ?? []).map(
                        (state) => state.season.seasonNumber,
                      ),
                    ),
                  ]}
                  storageId={storageId}
                  key={`${candidate.mediaType}_${candidate.tmdbId}`}
                />
              ))}
            </div>
          ) : (
            <div className="quiet-state compact">
              <TriangleAlert size={22} aria-hidden />
              <strong>没有匹配结果</strong>
              <span>{searchView.query}</span>
              <span className="panel-note">
                可以试试剧情描述（如「男主带着小绿瓶修仙的国漫」），或去掉「第几季／篇章名」只搜作品名。
              </span>
            </div>
          )}
        </section>
      )}
    </>
  );
}

/**
 * Concrete library awareness for a result card: not just "tracked", but
 * WHICH seasons are obtained / airing / missing.
 * When a season is tracked across multiple drives, its states are merged by
 * `seasonNumber` so the obtained episode set is unioned and each season number
 * appears at most once in the summary label.
 */
function trackedSummaryLabel(states: TrackedSeasonState[], totalSeasonCount: number): string | null {
  if (states.length === 0) {
    return null;
  }
  const bySeason = new Map<number, TrackedSeasonState[]>();
  for (const state of states) {
    const list = bySeason.get(state.season.seasonNumber) ?? [];
    list.push(state);
    bySeason.set(state.season.seasonNumber, list);
  }
  const complete: number[] = [];
  const active: number[] = [];
  let missingCount = 0;
  for (const [seasonNumber, group] of [...bySeason.entries()].sort((a, b) => a[0] - b[0])) {
    const primary = group.reduce((best, cur) =>
      cur.season.latestAiredEpisode > best.season.latestAiredEpisode ? cur : best,
    );
    const obtainedCodes = new Set<string>();
    for (const s of group) {
      for (const ep of s.episodes) {
        if (ep.obtained) obtainedCodes.add(ep.episodeCode);
      }
    }
    const totalEpisodes = primary.season.totalEpisodes;
    const latestAired = primary.season.latestAiredEpisode;
    const airedCount = Math.min(latestAired, totalEpisodes);
    const allCompleted =
      group.every((s) => s.season.status === "completed") ||
      (totalEpisodes > 0 && latestAired >= totalEpisodes && obtainedCodes.size >= airedCount);
    if (allCompleted && obtainedCodes.size >= totalEpisodes) {
      complete.push(seasonNumber);
    } else if (!allCompleted && group.some((s) => s.season.status === "active")) {
      active.push(seasonNumber);
    } else {
      missingCount += 1;
    }
  }
  if (totalSeasonCount > 0 && complete.length === totalSeasonCount) {
    return `全 ${totalSeasonCount} 季已获取`;
  }
  const parts: string[] = [];
  if (complete.length > 0) {
    parts.push(`第 ${complete.join("、")} 季已获取`);
  }
  if (active.length > 0) {
    parts.push(`第 ${active.join("、")} 季追更中`);
  }
  if (missingCount > 0) {
    parts.push(`${missingCount} 季有缺集`);
  }
  return parts.join(" · ") || "已追踪";
}

function CandidateCard({
  candidate,
  acquiring,
  trackedLabel,
  trackedSeasonNumbers,
  storageId,
}: {
  candidate: SearchCandidateCard;
  /** This title has a queued/running acquisition — show 获取中, not its
   *  (possibly "有缺集") tracked snapshot, which is misleading mid-acquisition. */
  acquiring: boolean;
  trackedLabel: string | null;
  trackedSeasonNumbers: number[];
  /** Tree model: the active workspace drive — acquisition lands HERE. */
  storageId?: string | undefined;
}) {
  const isTv = candidate.mediaType === "tv";
  const posterSrc = tmdbImageUrl(candidate.posterPath, "w342");
  const trackedSet = new Set(trackedSeasonNumbers);
  // Only seasons NOT yet tracked are offered as acquisition scopes.
  const untrackedSeasons = candidate.seasonNumbers.filter(
    (seasonNumber) => !trackedSet.has(seasonNumber),
  );
  return (
    <article className="candidate-card">
      <Link className="candidate-poster" href={showHref(candidate.tmdbId, "search", storageId, candidate.mediaType)} aria-hidden tabIndex={-1}>
        {posterSrc ? (
          <PosterImage
            src={posterSrc}
            alt=""
            loading="lazy"
            fallback={<span>{candidate.title.slice(0, 4)}</span>}
          />
        ) : (
          <span>{candidate.title.slice(0, 4)}</span>
        )}
      </Link>
      <div className="candidate-body">
        <div className="candidate-title-row">
          <div>
            <h3>
              <Link href={showHref(candidate.tmdbId, "search", storageId, candidate.mediaType)}>{candidate.title}</Link>
            </h3>
            <p>
              {candidate.year} · {isTv ? "剧集" : "电影"}
            </p>
          </div>
          <div className="candidate-actions">
            {acquiring ? (
              // #3a: while the run is RUNNING, show an inline live progress bar in
              // place (real /api/activity data) — the demo-style elegance the author
              // wanted instead of a bare spinner. When queued/just-finished it falls
              // back to the static 已请求 pill, which still links to the live 活动 page
              // (#6: "真实情况要去活动里看"). seasonNumber null = match this title's
              // running season; storageId scopes the 活动 link with ?w.
              <AcquireProgressBadge
                tmdbId={candidate.tmdbId}
                seasonNumber={null}
                storageId={storageId}
                title="后台正在获取——点查看进度（活动）"
              />
            ) : null}
            {!acquiring && isTv && untrackedSeasons.length > 0 ? (
              <SeasonRequestMenu
                tmdbId={candidate.tmdbId}
                seasonNumbers={untrackedSeasons}
                totalSeasonCount={candidate.seasonNumbers.length}
                allLabel={
                  trackedLabel !== null ? `获取剩余 ${untrackedSeasons.length} 季` : "获取所有季"
                }
                storageId={storageId}
                demoEntry={{
                  tmdbId: candidate.tmdbId,
                  title: candidate.title,
                  year: candidate.year,
                  type: candidate.mediaType,
                  posterPath: candidate.posterPath,
                }}
              />
            ) : null}
            {/* The clickable title is the detail entry already. Only surface an
                explicit 查看详情 when the show is FULLY tracked (no 获取 action
                left) — never crammed next to a 获取 button. */}
            {!acquiring && isTv && trackedLabel !== null && untrackedSeasons.length === 0 ? (
              <Link className="primary-button" href={showHref(candidate.tmdbId, "search", storageId, candidate.mediaType)}>
                查看详情
              </Link>
            ) : null}
            {!acquiring && !isTv && trackedLabel === null ? (
              <RequestTrackButton
                candidateId={candidate.id}
                tmdbId={candidate.tmdbId}
                actionState={candidate.action.state}
                disabled={candidate.action.disabled}
                label={candidate.action.label}
                storageId={storageId}
                demoEntry={{
                  tmdbId: candidate.tmdbId,
                  title: candidate.title,
                  year: candidate.year,
                  type: candidate.mediaType,
                  posterPath: candidate.posterPath,
                }}
              />
            ) : null}
          </div>
        </div>
        {candidate.overview ? (
          <p className="candidate-overview">{candidate.overview}</p>
        ) : null}
        <div className="candidate-meta">
          {isTv && candidate.seasonNumbers.length > 0 ? (
            <span>共 {candidate.seasonNumbers.length} 季</span>
          ) : null}
          {!acquiring && trackedLabel !== null ? (
            <span className="hub-badge tone-green">{trackedLabel}</span>
          ) : null}
        </div>
      </div>
    </article>
  );
}

async function LibrarySurface({ mediaType, filter, storageId }: { mediaType: string; filter: string; storageId?: string | undefined }) {
  const [rawWall, inProgress] = await Promise.all([getLibraryWall(storageId), getInProgressTitles(storageId)]);
  const inProgressIds = new Set(inProgress.map((title) => title.tmdbId));
  // A title still being fetched shows as a 获取中 placeholder, not (yet) a card.
  const wall = rawWall.filter((entry) => !inProgressIds.has(entry.tmdbId));

  if (wall.length === 0 && inProgress.length === 0) {
    return (
      <section className="library-surface">
        <div className="quiet-state">
          <Library size={24} aria-hidden />
          <strong>媒体库还是空的</strong>
          <span>去搜索页发起第一次获取吧。</span>
        </div>
      </section>
    );
  }

  // The type param is always one of the three (every link generates it that way);
  // anything else falls back to the rows overview.
  const category = mediaType === "movie" || mediaType === "tv" || mediaType === "anime" ? mediaType : null;
  return (
    <section className="library-surface">
      {inProgress.length > 0 ? <AcquiringPoller /> : null}
      <LibraryQuickFind
        wallEntries={wall}
        inProgressTitles={inProgress}
        storageId={storageId}
        mode={category ? "category" : "home"}
        mediaType={category ?? undefined}
        filter={filter === "complete" || filter === "tracking" || filter === "partial" ? filter : "all"}
      />
    </section>
  );
}

function SearchResultsSkeleton() {
  return (
    <div className="candidate-grid" style={{ marginTop: 24 }}>
      <div className="skeleton-card" />
      <div className="skeleton-card" />
    </div>
  );
}

function LibrarySurfaceSkeleton() {
  return (
    <section className="library-surface">
      <div className="skeleton skeleton-heading" />
      <div className="poster-wall">
        <div className="skeleton skeleton-poster" />
        <div className="skeleton skeleton-poster" />
        <div className="skeleton skeleton-poster" />
        <div className="skeleton skeleton-poster" />
      </div>
    </section>
  );
}

function stringParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}
