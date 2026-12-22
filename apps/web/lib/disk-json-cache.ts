import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import path from "node:path";

/** 统一解析持久化 JSON 数据文件路径；未设置 `MEDIA_TRACK_DATA_DIR` 时返回 `null`（纯内存模式）。 */
export function resolveCacheDataFilePath(filename: string): string | null {
  const dataDir = process.env.MEDIA_TRACK_DATA_DIR?.trim();
  if (!dataDir) return null;
  return path.join(/*turbopackIgnore: true*/ dataDir, filename);
}

/** 原子同步写入 JSON 文件（写 `.tmp` 后 rename）。 */
export function writeJsonFileAtomicSync(file: string, payload: unknown): void {
  try {
    mkdirSync(/*turbopackIgnore: true*/ path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(/*turbopackIgnore: true*/ tmp, JSON.stringify(payload), "utf8");
    renameSync(/*turbopackIgnore: true*/ tmp, /*turbopackIgnore: true*/ file);
  } catch {
    // 忽略只读环境写入失败
  }
}

/**
 * 轻量磁盘 JSON 缓存工具（供 `discover-filter`、`discover-for-you`、`tmdb-ratings` 复用）：
 * - 惰性同步加载一次，避免冷启动阻塞；
 * - 写入采用防抖 + `.tmp` 原子 rename，防止进程崩溃写坏缓存文件；
 * - 定时器调用 `.unref()`，不阻塞进程优雅退出。
 */
export function createDiskJsonCache<T>(options: {
  filename: string;
  debounceMs?: number;
  maxEntries?: number;
  getTimestamp?: (value: T) => number;
  isValid?: (value: unknown, nowMs: number) => value is T;
}): {
  ensureLoaded: () => Map<string, T>;
  prune: () => void;
  scheduleSave: () => void;
  clear: (removeFile?: boolean) => void;
} {
  const debounceMs = options.debounceMs ?? 450;
  let loaded = false;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const store = new Map<string, T>();

  const prune = () => {
    if (!options.maxEntries || !options.getTimestamp || store.size <= options.maxEntries) return;
    const ordered = [...store.entries()].sort(
      (a, b) => options.getTimestamp!(b[1]) - options.getTimestamp!(a[1]),
    );
    store.clear();
    for (const [k, v] of ordered.slice(0, options.maxEntries)) {
      store.set(k, v);
    }
  };

  const ensureLoaded = (): Map<string, T> => {
    if (loaded) return store;
    loaded = true;
    const fp = resolveCacheDataFilePath(options.filename);
    if (!fp) return store;
    try {
      if (!existsSync(/*turbopackIgnore: true*/ fp)) return store;
      const raw = JSON.parse(readFileSync(/*turbopackIgnore: true*/ fp, "utf8")) as Record<string, unknown>;
      if (raw && typeof raw === "object") {
        const now = Date.now();
        for (const [key, value] of Object.entries(raw)) {
          if (
            options.isValid
              ? options.isValid(value, now)
              : value !== null && typeof value === "object"
          ) {
            store.set(key, value as T);
          }
        }
      }
      prune();
    } catch {
      // 忽略损坏缓存文件
    }
    return store;
  };

  const scheduleSave = () => {
    const fp = resolveCacheDataFilePath(options.filename);
    if (!fp || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      prune();
      const now = Date.now();
      const payload: Record<string, T> = {};
      for (const [key, value] of store) {
        if (!options.isValid || options.isValid(value, now)) {
          payload[key] = value;
        }
      }
      const dir = path.dirname(fp);
      const tmp = `${fp}.tmp`;
      try {
        mkdirSync(/*turbopackIgnore: true*/ dir, { recursive: true });
      } catch {
        return;
      }
      void writeFile(/*turbopackIgnore: true*/ tmp, JSON.stringify(payload), "utf8")
        .then(() => rename(/*turbopackIgnore: true*/ tmp, /*turbopackIgnore: true*/ fp))
        .catch(() => {
          // 忽略只读环境写入失败
        });
    }, debounceMs);
    saveTimer.unref?.();
  };

  const clear = (removeFile = false) => {
    ensureLoaded();
    store.clear();
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (removeFile) {
      const fp = resolveCacheDataFilePath(options.filename);
      if (fp) {
        try {
          if (existsSync(/*turbopackIgnore: true*/ fp)) unlinkSync(/*turbopackIgnore: true*/ fp);
        } catch {
          // ignore
        }
      }
    } else {
      scheduleSave();
    }
  };

  return { ensureLoaded, prune, scheduleSave, clear };
}
