import {
  isUserVisibleWorkflowKind,
  type ConnectedStorage,
  type PackageTreeFile,
} from "@media-track/workflow";
import { formatDriveLabel, isDirectoryIdValidForProvider } from "./drive-utils";
import { createScanExecutorForStorage, getWorkflowRepository } from "./workflow-runtime";

export { isDirectoryIdValidForProvider };

const VIDEO_EXT_RE = /\.(?:mkv|mp4|avi|ts|m2ts|mov|wmv|flv|rmvb|webm|m4v)$/i;
const SUBTITLE_EXT_RE = /\.(?:srt|ass|ssa|vtt|sub|sup|idx)$/i;
const DELETE_BATCH_SIZE = 25;

export interface StaleFileEntry {
  storageId: string;
  driveLabel: string;
  directoryId: string;
  seasonNumber: number;
  fileId: string;
  path: string;
  name: string;
  sizeBytes: number;
  kind: "video" | "subtitle";
}

export interface StaleScanWarning {
  seasonNumber: number;
  driveLabel: string;
  reason: string;
}

export interface StaleScanResult {
  tmdbId: number;
  mediaKind: "movie" | "tv";
  busy: boolean;
  scannedDirs: number;
  activeVideoCount: number;
  staleFiles: StaleFileEntry[];
  totalStaleBytes: number;
  warnings: StaleScanWarning[];
}

function baseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function fileStemLower(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  const raw = dot > 0 ? fileName.slice(0, dot) : fileName;
  return raw.trim().toLowerCase();
}

function subtitleMatchesVideoStem(subStem: string, videoStem: string): boolean {
  if (!subStem || !videoStem) return false;
  if (subStem === videoStem) return true;
  if (!subStem.startsWith(videoStem)) return false;
  const sep = subStem[videoStem.length];
  return sep === "." || sep === "_" || sep === "-" || sep === " " || sep === "[";
}

/**
 * 纯函数：从单个季/电影目录树中找出可安全清理的旧版视频及其专属同名外挂字幕。
 *
 * 安全不变量：
 * 1. `activeFileIds` 中的任何文件绝不会被标记；
 * 2. 若 `hasAnyActiveForSeason === false`，返回空（避免清空整季）；
 * 3. 外挂字幕仅在「严格匹配某旧视频 stem 且不匹配任何在用视频 stem」时才跟随清理，
 *    独立/共用字幕一律保留。
 */
export function findStaleMediaFiles(input: {
  tree: readonly PackageTreeFile[];
  activeFileIds: ReadonlySet<string>;
  hasAnyActiveForSeason: boolean;
}): Array<{ file: PackageTreeFile; name: string; kind: "video" | "subtitle" }> {
  if (!input.hasAnyActiveForSeason || input.tree.length === 0) return [];

  const activeStems = new Set<string>();
  const staleVideos: Array<{ file: PackageTreeFile; name: string; stem: string }> = [];
  const subtitles: Array<{ file: PackageTreeFile; name: string; stem: string }> = [];

  for (const file of input.tree) {
    if (!file.providerFileId) continue;
    const name = baseName(file.path);
    if (!name) continue;

    if (VIDEO_EXT_RE.test(name)) {
      const stem = fileStemLower(name);
      if (input.activeFileIds.has(file.providerFileId)) {
        if (stem) activeStems.add(stem);
      } else {
        staleVideos.push({ file, name, stem });
      }
      continue;
    }

    if (SUBTITLE_EXT_RE.test(name) && !input.activeFileIds.has(file.providerFileId)) {
      subtitles.push({ file, name, stem: fileStemLower(name) });
    }
  }

  if (staleVideos.length === 0) return [];

  const staleStems = staleVideos.map((v) => v.stem).filter(Boolean);
  const out: Array<{ file: PackageTreeFile; name: string; kind: "video" | "subtitle" }> = staleVideos.map(
    (v) => ({ file: v.file, name: v.name, kind: "video" }),
  );

  for (const sub of subtitles) {
    if (!sub.stem) continue;
    let matchesActive = false;
    for (const aStem of activeStems) {
      if (subtitleMatchesVideoStem(sub.stem, aStem)) {
        matchesActive = true;
        break;
      }
    }
    if (matchesActive) continue;
    if (staleStems.some((sStem) => subtitleMatchesVideoStem(sub.stem, sStem))) {
      out.push({ file: sub.file, name: sub.name, kind: "subtitle" });
    }
  }

  out.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "video" ? -1 : 1;
    return a.name.localeCompare(b.name, "zh-CN", { numeric: true });
  });
  return out;
}

async function isTitleAcquiring(accountId: string, mediaTitleIds: ReadonlySet<string>): Promise<boolean> {
  if (mediaTitleIds.size === 0) return false;
  const repo = getWorkflowRepository();
  try {
    const snapshots = await repo.listActiveWorkflowRuns(accountId);
    for (const snap of snapshots) {
      const run = snap.workflowRun;
      if (run.status !== "queued" && run.status !== "running") continue;
      if (!isUserVisibleWorkflowKind(run.kind)) continue;
      const tsid = run.trackedSeasonId ?? "";
      for (const mid of mediaTitleIds) {
        if (tsid === mid || tsid.startsWith(`${mid}_`)) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

async function scanStaleFilesInternal(input: {
  accountId: string;
  tmdbId: number;
  mediaKind: "movie" | "tv";
}): Promise<{ result: StaleScanResult; storages: ConnectedStorage[] }> {
  const repo = getWorkflowRepository();
  const [allStates, storages] = await Promise.all([
    repo.listTrackedSeasonStates(input.accountId),
    repo.listConnectedStorages(input.accountId),
  ]);

  const matching = allStates.filter((st) => {
    if (st.title.tmdbId !== input.tmdbId) return false;
    return input.mediaKind === "movie" ? st.title.type === "movie" : st.title.type !== "movie";
  });

  if (matching.length === 0) {
    return {
      storages,
      result: {
        tmdbId: input.tmdbId,
        mediaKind: input.mediaKind,
        busy: false,
        scannedDirs: 0,
        activeVideoCount: 0,
        staleFiles: [],
        totalStaleBytes: 0,
        warnings: [],
      },
    };
  }

  const mediaTitleIds = new Set(matching.map((st) => st.title.id));
  const distinctSeasonIds = [...new Set(matching.map((st) => st.season.id))];
  const [busy, copies] = await Promise.all([
    isTitleAcquiring(input.accountId, mediaTitleIds),
    repo.listEpisodeCopiesForSeasons
      ? repo.listEpisodeCopiesForSeasons(distinctSeasonIds).catch(() => [])
      : Promise.resolve([]),
  ]);
  const storageById = new Map(storages.map((s) => [s.id, s]));

  // 汇总每季全部当前在用 file_id，并建立 O(1) 绑定索引（消除 O(E×C) 嵌套扫描）
  const activeBySeason = new Map<string, Set<string>>();
  const unboundEpisodesBySeason = new Map<string, number>();
  const boundCopyKeys = new Set<string>();

  for (const cp of copies) {
    if (cp.fileStatus === "missing_on_drive") continue;
    const set = activeBySeason.get(cp.trackedSeasonId) ?? new Set<string>();
    let hasFid = false;
    for (const fid of cp.fileIds) {
      if (fid) {
        set.add(String(fid));
        hasFid = true;
      }
    }
    activeBySeason.set(cp.trackedSeasonId, set);
    if (hasFid) {
      boundCopyKeys.add(`${cp.trackedSeasonId}::${cp.episodeCode}`);
    } else {
      unboundEpisodesBySeason.set(
        cp.trackedSeasonId,
        (unboundEpisodesBySeason.get(cp.trackedSeasonId) ?? 0) + 1,
      );
    }
  }

  for (const st of matching) {
    const set = activeBySeason.get(st.season.id) ?? new Set<string>();
    let missingVerified = 0;
    for (const ep of st.episodes) {
      const fids = (ep.verifiedFileIds ?? []).filter(Boolean);
      for (const fid of fids) set.add(String(fid));
      if (ep.obtained && fids.length === 0 && !boundCopyKeys.has(`${st.season.id}::${ep.episodeCode}`)) {
        missingVerified += 1;
      }
    }
    activeBySeason.set(st.season.id, set);
    if (missingVerified > 0) {
      unboundEpisodesBySeason.set(
        st.season.id,
        Math.max(unboundEpisodesBySeason.get(st.season.id) ?? 0, missingVerified),
      );
    }
  }

  const allActiveIds = new Set<string>();
  for (const set of activeBySeason.values()) {
    for (const fid of set) allActiveIds.add(fid);
  }

  const staleFiles: StaleFileEntry[] = [];
  const warnings: StaleScanWarning[] = [];
  const seenDir = new Set<string>();
  // 按网盘分组：跨盘并行 listTree，同盘串行防触发网盘限流
  const tasksByStorage = new Map<
    string,
    Array<{ storage: ConnectedStorage; dirId: string; driveLabel: string; seasonNumber: number; seasonActiveSize: number }>
  >();

  for (const st of matching) {
    const sid = st.connectedStorageId;
    const dirId = st.season.storageDirectoryId?.trim() ?? "";
    if (!sid || !dirId) continue;
    const storage = storageById.get(sid);
    if (!storage || storage.status !== "active") continue;
    if (!isDirectoryIdValidForProvider(storage.provider, dirId)) continue;

    const dirKey = `${sid}::${dirId}`;
    if (seenDir.has(dirKey)) continue;
    seenDir.add(dirKey);

    const driveLabel = formatDriveLabel(storage);
    const unboundCount = unboundEpisodesBySeason.get(st.season.id) ?? 0;
    if (unboundCount > 0) {
      warnings.push({
        seasonNumber: st.season.seasonNumber,
        driveLabel,
        reason: `存在 ${unboundCount} 集已标记入库但未绑定文件 ID，为防误删已跳过该目录扫描。`,
      });
      continue;
    }

    const seasonActive = activeBySeason.get(st.season.id);
    if (!seasonActive || seasonActive.size === 0) continue;

    const list = tasksByStorage.get(sid) ?? [];
    list.push({
      storage,
      dirId,
      driveLabel,
      seasonNumber: st.season.seasonNumber,
      seasonActiveSize: seasonActive.size,
    });
    tasksByStorage.set(sid, list);
  }

  let scannedDirs = 0;
  await Promise.all(
    [...tasksByStorage.entries()].map(async ([sid, tasks]) => {
      const executor = createScanExecutorForStorage(tasks[0]!.storage);
      for (const task of tasks) {
        try {
          const tree = await executor.listTree({ directoryId: task.dirId, maxDepth: 3 });
          scannedDirs += 1;
          const found = findStaleMediaFiles({
            tree,
            activeFileIds: allActiveIds,
            hasAnyActiveForSeason: task.seasonActiveSize > 0,
          });
          for (const item of found) {
            staleFiles.push({
              storageId: sid,
              driveLabel: task.driveLabel,
              directoryId: task.dirId,
              seasonNumber: task.seasonNumber,
              fileId: item.file.providerFileId,
              path: item.file.path,
              name: item.name,
              sizeBytes: Math.max(0, Number(item.file.sizeBytes) || 0),
              kind: item.kind,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          warnings.push({
            seasonNumber: task.seasonNumber,
            driveLabel: task.driveLabel,
            reason: `读取目录失败：${msg.slice(0, 120)}`,
          });
        }
      }
    }),
  );

  const totalStaleBytes = staleFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
  return {
    storages,
    result: {
      tmdbId: input.tmdbId,
      mediaKind: input.mediaKind,
      busy,
      scannedDirs,
      activeVideoCount: allActiveIds.size,
      staleFiles,
      totalStaleBytes,
      warnings,
    },
  };
}

/** 扫描指定作品在所有已连接网盘上的追踪目录，只读返回可安全清理的旧版文件清单。 */
export async function scanStaleFilesForTitle(input: {
  accountId: string;
  tmdbId: number;
  mediaKind: "movie" | "tv";
}): Promise<StaleScanResult> {
  const { result } = await scanStaleFilesInternal(input);
  return result;
}

/**
 * 服务端二次核验后删除用户选中的旧版文件（移入网盘回收站，绝不删除任何当前在用文件）。
 */
export async function deleteVerifiedStaleFiles(input: {
  accountId: string;
  tmdbId: number;
  mediaKind: "movie" | "tv";
  /** 格式：`${storageId}::${fileId}` */
  targetKeys: readonly string[];
}): Promise<{
  deletedCount: number;
  freedBytes: number;
  errors: string[];
}> {
  const { result: scan, storages } = await scanStaleFilesInternal({
    accountId: input.accountId,
    tmdbId: input.tmdbId,
    mediaKind: input.mediaKind,
  });
  if (scan.busy) {
    throw new Error("该作品当前有获取或换源任务正在运行，请等待完成后再清理旧版。");
  }

  const wanted = new Set(input.targetKeys);
  const approved = scan.staleFiles.filter((f) => wanted.has(`${f.storageId}::${f.fileId}`));
  if (approved.length === 0) {
    return { deletedCount: 0, freedBytes: 0, errors: [] };
  }

  const storageById = new Map(storages.map((s) => [s.id, s]));

  // 按 (storageId, directoryId) 分组删除
  const grouped = new Map<string, { storageId: string; directoryId: string; entries: StaleFileEntry[] }>();
  for (const entry of approved) {
    const gk = `${entry.storageId}::${entry.directoryId}`;
    const box = grouped.get(gk) ?? { storageId: entry.storageId, directoryId: entry.directoryId, entries: [] };
    box.entries.push(entry);
    grouped.set(gk, box);
  }

  let deletedCount = 0;
  let freedBytes = 0;
  const errors: string[] = [];

  for (const group of grouped.values()) {
    const storage = storageById.get(group.storageId);
    if (!storage || storage.status !== "active") {
      errors.push(`网盘 ${group.storageId} 当前不可用，已跳过。`);
      continue;
    }
    const executor = createScanExecutorForStorage(storage);
    const sizeById = new Map(group.entries.map((e) => [e.fileId, e.sizeBytes]));

    for (let i = 0; i < group.entries.length; i += DELETE_BATCH_SIZE) {
      const batch = group.entries.slice(i, i + DELETE_BATCH_SIZE);
      try {
        const res = await executor.deleteFiles({
          directoryId: group.directoryId,
          fileIds: batch.map((b) => b.fileId),
        });
        const actualDeleted = res.deleted.length > 0 ? res.deleted : batch.map((b) => b.fileId);
        for (const id of actualDeleted) {
          deletedCount += 1;
          freedBytes += sizeById.get(id) ?? 0;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${formatDriveLabel(storage)} 清理失败：${msg.slice(0, 140)}`);
      }
    }
  }

  return { deletedCount, freedBytes, errors };
}
