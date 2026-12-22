import { Search } from "lucide-react";
import { getInitialFilteredDiscoverPage } from "../lib/discover-filter";
import type { FilterMediaType } from "../lib/discover-filter-spec";
import type { TrendingKind } from "../lib/trending";
import { DiscoverHub, type TrackedBadgeInfo } from "./discover-hub";

/** 搜索页空态发现中心（猜你喜欢 + 五维筛选海报墙 + TMDB 封面评分）。
 *  当首屏筛选片单拉取失败（网络/代理不可达）时静默回退到原版「输入目标名称」占位，不阻塞正常搜索。 */
export async function TrendingRow({
  activeKind,
  basePath,
  storageId,
  trackedMap = {},
  hasTrendingParam = false,
}: {
  activeKind: TrendingKind;
  basePath: string;
  storageId?: string | undefined;
  trackedMap?: Record<string, TrackedBadgeInfo>;
  hasTrendingParam?: boolean;
}) {
  const initialType: FilterMediaType = !hasTrendingParam
    ? "all"
    : activeKind === "tv"
      ? "tv"
      : activeKind === "anime"
        ? "anime"
        : "movie";

  const initialFilterPage = await getInitialFilteredDiscoverPage(initialType);
  if (!initialFilterPage || initialFilterPage.cards.length === 0) {
    return (
      <div className="quiet-state">
        <Search size={24} aria-hidden />
        <strong>输入目标名称</strong>
        <span>搜索后才会请求元数据。</span>
      </div>
    );
  }

  return (
    <DiscoverHub
      initialFilterPage={initialFilterPage}
      trackedMap={trackedMap}
      basePath={basePath}
      storageId={storageId}
      explicitType={hasTrendingParam}
    />
  );
}
