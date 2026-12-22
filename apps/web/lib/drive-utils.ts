import {
  getStorageBrand,
  isRegisteredStorageProvider,
  type ConnectedStorage,
} from "@media-track/workflow";

/** 统一格式化网盘显示名称（如 `115 网盘 (主盘)` 或 `夸克网盘`）。 */
export function formatDriveLabel(storage: ConnectedStorage): string {
  const nick = storage.label?.trim();
  const brand = isRegisteredStorageProvider(storage.provider)
    ? getStorageBrand(storage.provider).label
    : storage.provider;
  return nick ? `${brand} (${nick})` : brand;
}

/** 校验目录 ID 格式是否与网盘类型匹配，防止跨盘脏 dir_id 触发无意义或危险请求。 */
export function isDirectoryIdValidForProvider(provider: string, directoryId: string): boolean {
  const trimmed = directoryId.trim();
  if (!trimmed || trimmed === "0") return false;
  if (provider === "pan115") return /^\d+$/.test(trimmed);
  if (provider === "quark" || provider === "uc") return !/^\d+$/.test(trimmed);
  return true;
}
