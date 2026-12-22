"use client";

import { useCallback, useEffect, useMemo, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, FolderX, LoaderCircle, ShieldAlert, Trash2, X } from "lucide-react";
import { isDemoModeClient } from "../lib/demo-mode";
import { useRouter } from "../lib/use-router";
import type { StaleScanResult } from "../lib/stale-files";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const gb = bytes / 1073741824;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / 1048576;
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${Math.max(1, Math.round(kb))} KB`;
}

function entryKey(storageId: string, fileId: string): string {
  return `${storageId}::${fileId}`;
}

/**
 * 详情页「清理旧版」按钮：
 * - 页面加载时零网盘请求，仅点击后按需扫描当前作品目录；
 * - 弹窗展示可安全移除的旧版视频与同名旧字幕（当前在用版本及字幕已锁定排除）；
 * - 需用户勾选确认后才调用服务端二次核验删除（移入网盘回收站，可恢复）。
 */
export function CleanupOldFilesButton({
  tmdbId,
  mediaKind,
  disabled = false,
}: {
  tmdbId: number;
  mediaKind: "movie" | "tv";
  disabled?: boolean;
}): JSX.Element | null {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [scan, setScan] = useState<StaleScanResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);

  const runScan = useCallback(async () => {
    setScanning(true);
    setError(null);
    setDoneMsg(null);
    try {
      const resp = await fetch(`/api/show/${tmdbId}/stale-files?kind=${mediaKind}`);
      const data = (await resp.json()) as StaleScanResult & { error?: string };
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      setScan(data);
      setSelected(new Set(data.staleFiles.map((f) => entryKey(f.storageId, f.fileId))));
    } catch (err) {
      setError(err instanceof Error ? err.message : "扫描网盘目录失败");
      setScan(null);
    } finally {
      setScanning(false);
    }
  }, [tmdbId, mediaKind]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deleting) setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, deleting]);

  const selectedBytes = useMemo(() => {
    if (!scan) return 0;
    return scan.staleFiles.reduce(
      (sum, f) => (selected.has(entryKey(f.storageId, f.fileId)) ? sum + f.sizeBytes : sum),
      0,
    );
  }, [scan, selected]);

  if (isDemoModeClient()) return null;

  const handleOpen = () => {
    setOpen(true);
    void runScan();
  };

  const toggleKey = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAll = () => {
    if (!scan) return;
    if (selected.size === scan.staleFiles.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(scan.staleFiles.map((f) => entryKey(f.storageId, f.fileId))));
    }
  };

  const handleConfirmDelete = async () => {
    if (!scan || selected.size === 0 || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      const resp = await fetch(`/api/show/${tmdbId}/stale-files`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: mediaKind, keys: [...selected] }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        deletedCount?: number;
        freedBytes?: number;
        errors?: string[];
        error?: string;
      };
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      const count = data.deletedCount ?? 0;
      const freed = formatBytes(data.freedBytes ?? 0);
      setDoneMsg(`已移入网盘回收站 ${count} 个文件，释放约 ${freed}。`);
      if (data.errors && data.errors.length > 0) {
        setError(data.errors.join("；"));
      }
      // 刷新扫描结果以确认目录状态
      const refreshResp = await fetch(`/api/show/${tmdbId}/stale-files?kind=${mediaKind}`);
      if (refreshResp.ok) {
        const nextScan = (await refreshResp.json()) as StaleScanResult;
        setScan(nextScan);
        setSelected(new Set(nextScan.staleFiles.map((f) => entryKey(f.storageId, f.fileId))));
      }
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "清理失败");
    } finally {
      setDeleting(false);
    }
  };

  const canPortal = open && typeof document !== "undefined";

  return (
    <>
      <button
        type="button"
        className="ghost-button"
        disabled={disabled}
        onClick={handleOpen}
        title="扫描网盘目录中换源残留的旧版文件（移入回收站，保护当前在播版本）"
      >
        <FolderX size={14} aria-hidden />
        <span>清理旧版</span>
      </button>

      {canPortal
        ? createPortal(
            <div
              className="stale-modal-backdrop"
              role="presentation"
              onClick={(e) => {
                if (e.target === e.currentTarget && !deleting) setOpen(false);
              }}
            >
              <div
                className="stale-modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="stale-modal-title"
              >
                <div className="stale-modal-head">
                  <div>
                    <h2 id="stale-modal-title">清理旧版文件</h2>
                    <p>仅列出未绑定的冗余旧视频及同名旧字幕，当前在播版本已锁定保护。</p>
                  </div>
                  <button
                    type="button"
                    className="stale-modal-close"
                    aria-label="关闭"
                    disabled={deleting}
                    onClick={() => setOpen(false)}
                  >
                    <X size={16} aria-hidden />
                  </button>
                </div>

                <div className="stale-modal-body">
                  {doneMsg ? (
                    <div className="stale-banner is-ok" role="status">
                      <CheckCircle2 size={15} aria-hidden />
                      <span>{doneMsg}</span>
                    </div>
                  ) : null}

                  {error ? (
                    <div className="stale-banner is-err" role="alert">
                      <ShieldAlert size={15} aria-hidden />
                      <span>{error}</span>
                    </div>
                  ) : null}

                  {scanning ? (
                    <div className="stale-state">
                      <LoaderCircle size={20} className="spin" aria-hidden />
                      <span>正在扫描网盘目录，请稍候…</span>
                    </div>
                  ) : scan ? (
                    <>
                      {scan.busy ? (
                        <div className="stale-banner is-warn">
                          <ShieldAlert size={15} aria-hidden />
                          <span>该作品当前有获取/换源任务正在运行，请等待完成后再执行清理。</span>
                        </div>
                      ) : null}

                      {scan.warnings.map((w, idx) => (
                        <div className="stale-banner is-warn" key={idx}>
                          <ShieldAlert size={15} aria-hidden />
                          <span>
                            {mediaKind === "tv" ? `第 ${w.seasonNumber} 季 · ` : ""}
                            {w.driveLabel}：{w.reason}
                          </span>
                        </div>
                      ))}

                      {scan.staleFiles.length === 0 ? (
                        <div className="stale-state is-clean">
                          <CheckCircle2 size={22} aria-hidden />
                          <strong>目录很干净</strong>
                          <span>
                            已扫描 {scan.scannedDirs} 个目录，没有发现多余的旧版文件（在用文件{" "}
                            {scan.activeVideoCount} 个已保护）。
                          </span>
                        </div>
                      ) : (
                        <>
                          <div className="stale-list-toolbar">
                            <label className="stale-check-all">
                              <input
                                type="checkbox"
                                checked={selected.size === scan.staleFiles.length}
                                onChange={toggleAll}
                                disabled={deleting}
                              />
                              <span>
                                全选（已选 {selected.size} / {scan.staleFiles.length} 项）
                              </span>
                            </label>
                            <span className="stale-size-sum">
                              可释放 <strong>{formatBytes(selectedBytes)}</strong>
                            </span>
                          </div>

                          <ul className="stale-file-list">
                            {scan.staleFiles.map((f) => {
                              const k = entryKey(f.storageId, f.fileId);
                              const checked = selected.has(k);
                              return (
                                <li key={k} className={checked ? "is-checked" : undefined}>
                                  <label>
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={() => toggleKey(k)}
                                      disabled={deleting}
                                    />
                                    <span className="stale-file-meta">
                                      <span className="stale-file-name" title={f.path}>
                                        {f.name}
                                      </span>
                                      <span className="stale-file-sub">
                                        <span className={`stale-kind-tag is-${f.kind}`}>
                                          {f.kind === "video" ? "旧视频" : "旧字幕"}
                                        </span>
                                        {mediaKind === "tv" ? <span>S{String(f.seasonNumber).padStart(2, "0")}</span> : null}
                                        <span>{f.driveLabel}</span>
                                        <span>{formatBytes(f.sizeBytes)}</span>
                                      </span>
                                    </span>
                                  </label>
                                </li>
                              );
                            })}
                          </ul>
                          <p className="stale-hint">
                            删除操作会将选中文件移入对应网盘回收站（保留期内可在网盘恢复）。
                          </p>
                        </>
                      )}
                    </>
                  ) : null}
                </div>

                <div className="stale-modal-foot">
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={deleting}
                    onClick={() => setOpen(false)}
                  >
                    关闭
                  </button>
                  {scan && scan.staleFiles.length > 0 ? (
                    <button
                      type="button"
                      className="ghost-button danger"
                      disabled={deleting || scanning || scan.busy || selected.size === 0}
                      onClick={() => void handleConfirmDelete()}
                    >
                      {deleting ? (
                        <LoaderCircle size={13} className="spin" aria-hidden />
                      ) : (
                        <Trash2 size={13} aria-hidden />
                      )}
                      <span>
                        {deleting
                          ? "清理中…"
                          : `确认清理 (${formatBytes(selectedBytes)})`}
                      </span>
                    </button>
                  ) : null}
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
