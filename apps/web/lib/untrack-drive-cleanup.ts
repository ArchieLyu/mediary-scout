import {
  DriveFileNotFoundError,
  type ConnectedStorage,
  type EpisodeCopy,
  type StorageExecutor,
  type TrackedSeasonState,
} from "@media-track/workflow";
import { formatDriveLabel, isDirectoryIdValidForProvider } from "./drive-utils";

const DELETE_BATCH_SIZE = 25;

export type UntrackCleanupAction =
  | {
      kind: "remove_directory";
      storageId: string;
      driveLabel: string;
      directoryId: string;
    }
  | {
      kind: "delete_files";
      storageId: string;
      driveLabel: string;
      directoryId: string;
      fileIds: string[];
    };

export interface UntrackCleanupPlan {
  actions: UntrackCleanupAction[];
  errors: string[];
}

export interface UntrackDriveCleanupResult {
  ok: boolean;
  removedDirectories: number;
  removedFiles: number;
  alreadyMissing: number;
  errors: string[];
}

/** 受保护的网盘根目录与分类根目录（绝对不允许整目录删除）。 */
function protectedDirectoryIdsForStorage(storage: ConnectedStorage): Set<string> {
  const set = new Set<string>(["", "0", "-11"]);
  for (const cid of [storage.rootCid, storage.moviesCid, storage.tvCid, storage.animeCid]) {
    const trimmed = cid?.trim();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

function stateKey(state: TrackedSeasonState): string {
  return `${state.connectedStorageId ?? ""}::${state.season.id}`;
}

function collectBoundFileIds(
  states: readonly TrackedSeasonState[],
  copies: readonly EpisodeCopy[],
  storageId: string,
): Set<string> {
  const seasonIds = new Set(states.map((s) => s.season.id));
  const ids = new Set<string>();

  for (const state of states) {
    for (const ep of state.episodes) {
      for (const fid of ep.verifiedFileIds ?? []) {
        const trimmed = String(fid ?? "").trim();
        if (trimmed) ids.add(trimmed);
      }
    }
  }

  for (const cp of copies) {
    if (cp.fileStatus === "missing_on_drive") continue;
    if (cp.storageId !== storageId) continue;
    if (!seasonIds.has(cp.trackedSeasonId)) continue;
    for (const fid of cp.fileIds) {
      const trimmed = String(fid ?? "").trim();
      if (trimmed) ids.add(trimmed);
    }
  }

  return ids;
}

/**
 * 纯函数：根据本次待取消追踪的记录，计算安全可执行的网盘回收计划。
 *
 * 安全不变量：
 * 1. 绝不对网盘根目录或分类根目录（Movies/TV/Anime/rootCid）生成 remove_directory；
 * 2. 若同网盘存在其他「非本次取消」的追踪记录共用同一目录，绝不整目录删除，
 *    降级为仅删除本次取消条目独占的 fileIds（剔除其他条目仍在用的 fileId）；
 * 3. 独占的合法作品/季子目录按 (storageId, directoryId) 去重后整目录移入回收站；
 * 4. 尚未建目录或无目录 ID 的追踪条目安全跳过；目标网盘失效时返回错误中止。
 */
export function planUntrackDriveCleanup(input: {
  targetStates: readonly TrackedSeasonState[];
  allAccountStates: readonly TrackedSeasonState[];
  storages: readonly ConnectedStorage[];
  copies?: readonly EpisodeCopy[];
}): UntrackCleanupPlan {
  const copies = input.copies ?? [];
  const storageById = new Map(input.storages.map((s) => [s.id, s]));
  const targetKeys = new Set(input.targetStates.map(stateKey));

  // 统计每个 (storageId, dirId) 下被本次取消条目与其余保留条目各自引用的情况
  const targetGroups = new Map<string, { storageId: string; directoryId: string; states: TrackedSeasonState[] }>();
  const otherStatesByDir = new Map<string, TrackedSeasonState[]>();

  for (const state of input.allAccountStates) {
    const sid = state.connectedStorageId?.trim();
    const dirId = state.season.storageDirectoryId?.trim();
    if (!sid || !dirId) continue;
    const key = `${sid}::${dirId}`;
    if (targetKeys.has(stateKey(state))) {
      const box = targetGroups.get(key) ?? { storageId: sid, directoryId: dirId, states: [] };
      box.states.push(state);
      targetGroups.set(key, box);
    } else {
      const list = otherStatesByDir.get(key) ?? [];
      list.push(state);
      otherStatesByDir.set(key, list);
    }
  }

  // 若 targetStates 中有条目不在 allAccountStates 里（防御性处理），也纳入计划
  for (const state of input.targetStates) {
    const sid = state.connectedStorageId?.trim();
    const dirId = state.season.storageDirectoryId?.trim();
    if (!sid || !dirId) continue;
    const key = `${sid}::${dirId}`;
    const box = targetGroups.get(key) ?? { storageId: sid, directoryId: dirId, states: [] };
    if (!box.states.some((s) => stateKey(s) === stateKey(state))) {
      box.states.push(state);
    }
    targetGroups.set(key, box);
  }

  const actions: UntrackCleanupAction[] = [];
  const errors: string[] = [];

  for (const [dirKey, group] of targetGroups.entries()) {
    const storage = storageById.get(group.storageId);
    if (!storage) {
      errors.push(`未找到网盘配置（${group.storageId}），无法删除网盘文件。`);
      continue;
    }
    const driveLabel = formatDriveLabel(storage);
    if (storage.status !== "active") {
      errors.push(`${driveLabel} 当前未处于可用状态，请先重新连接网盘后再删除，或取消勾选仅移除追踪。`);
      continue;
    }
    if (!isDirectoryIdValidForProvider(storage.provider, group.directoryId)) {
      continue;
    }

    const protectedIds = protectedDirectoryIdsForStorage(storage);
    const otherStates = otherStatesByDir.get(dirKey) ?? [];
    const isProtectedDir = protectedIds.has(group.directoryId);
    const isSharedDir = otherStates.length > 0;

    if (!isProtectedDir && !isSharedDir) {
      actions.push({
        kind: "remove_directory",
        storageId: group.storageId,
        driveLabel,
        directoryId: group.directoryId,
      });
      continue;
    }

    // 受保护根目录或跨条目共用目录：严禁删目录，降级为仅删除本条目独占文件
    const targetFileIds = collectBoundFileIds(group.states, copies, group.storageId);
    if (targetFileIds.size === 0) {
      continue;
    }
    const otherActiveFileIds = collectBoundFileIds(otherStates, copies, group.storageId);
    const exclusiveFileIds = [...targetFileIds].filter((fid) => !otherActiveFileIds.has(fid));
    if (exclusiveFileIds.length > 0) {
      actions.push({
        kind: "delete_files",
        storageId: group.storageId,
        driveLabel,
        directoryId: group.directoryId,
        fileIds: exclusiveFileIds,
      });
    }
  }

  return { actions, errors };
}

/** 判断网盘异常是否属于「目录/文件早已被手工删除」，避免阻塞取消追踪。 */
export function isAlreadyMissingDriveError(err: unknown): boolean {
  if (err instanceof DriveFileNotFoundError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  if (/(?:401|403|unauth|cookie|login|token|expired|登录|过期|鉴权|认证|SAFETY_VIOLATION)/i.test(msg)) {
    return false;
  }
  return /(?:not\s*found|no\s+such\s+file|does\s+not\s+exist|不存在|已删除|找不到该文件|找不到目录)/i.test(msg);
}

/**
 * 执行网盘回收计划（全部走网盘回收站接口，不做永久删除）。
 * 任一步发生非「已不存在」错误时返回 ok=false，由调用方中止取消追踪并保留库记录。
 */
export async function executeUntrackDriveCleanup(input: {
  plan: UntrackCleanupPlan;
  storages: readonly ConnectedStorage[];
  createExecutor: (storage: ConnectedStorage) => Pick<StorageExecutor, "removeDirectory" | "deleteFiles">;
}): Promise<UntrackDriveCleanupResult> {
  if (input.plan.errors.length > 0) {
    return {
      ok: false,
      removedDirectories: 0,
      removedFiles: 0,
      alreadyMissing: 0,
      errors: [...input.plan.errors],
    };
  }

  const storageById = new Map(input.storages.map((s) => [s.id, s]));
  const executorCache = new Map<string, Pick<StorageExecutor, "removeDirectory" | "deleteFiles">>();

  let removedDirectories = 0;
  let removedFiles = 0;
  let alreadyMissing = 0;
  const errors: string[] = [];

  for (const action of input.plan.actions) {
    const storage = storageById.get(action.storageId);
    if (!storage || storage.status !== "active") {
      errors.push(`${action.driveLabel} 当前不可用，已中止网盘删除。`);
      continue;
    }

    let executor = executorCache.get(storage.id);
    if (!executor) {
      executor = input.createExecutor(storage);
      executorCache.set(storage.id, executor);
    }

    if (action.kind === "remove_directory") {
      try {
        const res = await executor.removeDirectory(action.directoryId);
        if (res.removed) {
          removedDirectories += 1;
        } else {
          errors.push(`${action.driveLabel} 移入回收站失败（返回未成功）。`);
        }
      } catch (err) {
        if (isAlreadyMissingDriveError(err)) {
          alreadyMissing += 1;
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${action.driveLabel} 删除目录失败：${msg.slice(0, 140)}`);
        }
      }
      continue;
    }

    // 共用目录降级：分批精准删除本条目独占文件
    for (let i = 0; i < action.fileIds.length; i += DELETE_BATCH_SIZE) {
      const batch = action.fileIds.slice(i, i + DELETE_BATCH_SIZE);
      try {
        const res = await executor.deleteFiles({
          directoryId: action.directoryId,
          fileIds: batch,
        });
        removedFiles += res.deleted.length > 0 ? res.deleted.length : batch.length;
      } catch (err) {
        if (isAlreadyMissingDriveError(err)) {
          alreadyMissing += 1;
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${action.driveLabel} 删除文件失败：${msg.slice(0, 140)}`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    removedDirectories,
    removedFiles,
    alreadyMissing,
    errors,
  };
}
