"use client";

import { LoaderCircle, Trash2 } from "lucide-react";
import { useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { untrackTitleAction } from "../app/actions";
import { runAction } from "../lib/run-action";
import { isDemoModeClient } from "../lib/demo-mode";

/**
 * 取消追踪按钮。整剧(无 seasonNumber)成功后跳回媒体库;单季成功后 refresh 留在原页
 * (该季变回未追踪、本组件随之卸载)。两步确认(危险操作);demo 只读模式不渲染。
 * storageId 必填透传当前工作区——取消必须作用在用户正在看的那块盘。mediaKind 区分
 * movie/tv 命名空间(同一数字 id 可同时是电影和剧集),避免误删同 id 的另一类。
 * 默认不碰网盘文件;勾选「同时删除网盘文件（移入回收站）」后先回收网盘目录/文件再删库记录。
 */
export function UntrackButton({
  tmdbId,
  storageId,
  mediaKind,
  seasonNumber,
  basePath,
  label = "取消追踪",
}: {
  tmdbId: number;
  /** Tree model: the active workspace drive. REQUIRED (value may be undefined = primary). */
  storageId: string | undefined;
  /** Disambiguate TMDB movie/tv id namespaces (same number can be both). */
  mediaKind: "movie" | "tv";
  /** Given → untrack only this season; omitted → the whole show on this drive. */
  seasonNumber?: number | undefined;
  /** Library path to return to after a whole-show untrack ("/" or "/w/<id>"). */
  basePath: string;
  label?: string;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [deleteDriveFiles, setDeleteDriveFiles] = useState(false);
  // A non-success outcome (in_flight / not_found / drive_cleanup_failed) shown next to
  // the button — NOT in place of it, so the user can retry without leaving the page.
  const [message, setMessage] = useState<{ text: string; isError: boolean } | null>(null);

  // Read-only demo: management actions aren't offered.
  if (isDemoModeClient()) return null;

  const resetConfirm = () => {
    setConfirming(false);
    setDeleteDriveFiles(false);
  };

  const run = () => {
    const shouldDeleteDrive = deleteDriveFiles;
    startTransition(async () => {
      // 必须 catch(见 runAction 注释)。失败也要复位确认态与勾选态,
      // 否则按钮卡在确认态。
      const r = await runAction(
        () =>
          untrackTitleAction({
            tmdbId,
            storageId,
            mediaKind,
            ...(seasonNumber !== undefined ? { seasonNumber } : {}),
            deleteDriveFiles: shouldDeleteDrive,
          }),
        (msg) => {
          setMessage({ text: msg, isError: true });
          resetConfirm();
          router.refresh();
        },
      );
      if (!r.ok) return;
      const result = r.value;
      if (result.status === "untracked" && seasonNumber === undefined) {
        // Whole-show untracked → it's gone from the library; go there to show it.
        router.push(`${basePath}?tab=library`);
        return;
      }
      setMessage({
        text: result.message,
        isError: result.status === "drive_cleanup_failed",
      });
      resetConfirm();
      router.refresh();
    });
  };

  return (
    <span className="untrack-confirm">
      {confirming ? (
        <>
          <span className={deleteDriveFiles ? "untrack-note is-danger" : "untrack-note"}>
            {deleteDriveFiles
              ? "取消后将同时把对应网盘目录移入回收站（保留期内可在网盘恢复）。"
              : "取消后从媒体库移除，网盘文件保留（重新获取可秒传恢复）。"}
          </span>
          <label className={deleteDriveFiles ? "untrack-delete-option is-checked" : "untrack-delete-option"}>
            <input
              type="checkbox"
              checked={deleteDriveFiles}
              disabled={isPending}
              onChange={(event) => setDeleteDriveFiles(event.currentTarget.checked)}
            />
            <span>同时删除网盘文件（移入回收站）</span>
          </label>
          <button type="button" className="ghost-button danger" disabled={isPending} onClick={run}>
            {isPending ? <LoaderCircle size={13} className="spin" aria-hidden /> : null}
            {isPending && deleteDriveFiles
              ? "正在移入回收站…"
              : deleteDriveFiles
                ? "确认删除并取消追踪"
                : "确认取消追踪"}
          </button>
          <button
            type="button"
            className="ghost-button"
            disabled={isPending}
            onClick={resetConfirm}
          >
            再想想
          </button>
        </>
      ) : (
        <button
          type="button"
          className="ghost-button danger"
          disabled={isPending}
          onClick={() => {
            setMessage(null);
            setDeleteDriveFiles(false);
            setConfirming(true);
          }}
        >
          <Trash2 size={13} aria-hidden />
          {label}
        </button>
      )}
      {message ? (
        <span className={message.isError ? "untrack-note is-danger" : "untrack-note"} role="status">
          {message.text}
        </span>
      ) : null}
    </span>
  );
}
