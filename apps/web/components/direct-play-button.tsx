"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, ExternalLink, Play } from "lucide-react";

export interface DirectPlayButtonProps {
  embyItemId: string;
  /** Short-lived, item-scoped playback token (`pt_...`). */
  playbackToken: string;
  label?: string;
  compact?: boolean;
}

interface MenuCoords {
  top: number;
  left: number;
  placement: "bottom" | "top";
}

type ClientPlatform = "ios" | "windows" | "macos" | "android";

let cachedClientPlatform: ClientPlatform | null = null;

function getClientPlatform(): ClientPlatform {
  if (cachedClientPlatform !== null) return cachedClientPlatform;
  if (typeof navigator === "undefined") return "windows";
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  if (/android/i.test(ua)) cachedClientPlatform = "android";
  // iPadOS 13+ Safari 默认报 Macintosh，但 maxTouchPoints > 1
  else if (/iphone|ipad|ipod/i.test(ua) || (/mac/i.test(platform) && navigator.maxTouchPoints > 1)) {
    cachedClientPlatform = "ios";
  } else if (/mac/i.test(ua) || /mac/i.test(platform)) cachedClientPlatform = "macos";
  else cachedClientPlatform = "windows";
  return cachedClientPlatform;
}

const MENU_EST_WIDTH = 188;
const MENU_EST_HEIGHT = 136;
const VIEWPORT_MARGIN = 10;
const MENU_GAP = 6;

export function DirectPlayButton({
  embyItemId,
  playbackToken,
  label = "播放",
  compact = false,
}: DirectPlayButtonProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const [copied, setCopied] = useState(false);
  const [manualCopyUrl, setManualCopyUrl] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const computeCoords = useCallback((): MenuCoords | null => {
    if (!wrapRef.current || typeof window === "undefined") return null;
    const rect = wrapRef.current.getBoundingClientRect();
    const menuWidth = menuRef.current?.offsetWidth || MENU_EST_WIDTH;
    const menuHeight = menuRef.current?.offsetHeight || MENU_EST_HEIGHT;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // 紧凑分集按钮默认右对齐，主播放按钮默认左对齐，随后做视口边界钳制
    let left = compact ? rect.right - menuWidth : rect.left;
    if (left + menuWidth > vw - VIEWPORT_MARGIN) {
      left = vw - VIEWPORT_MARGIN - menuWidth;
    }
    if (left < VIEWPORT_MARGIN) {
      left = VIEWPORT_MARGIN;
    }

    const spaceBelow = vh - rect.bottom - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - VIEWPORT_MARGIN;
    const openUpward = spaceBelow < menuHeight + MENU_GAP && spaceAbove > spaceBelow;
    const top = openUpward
      ? Math.max(VIEWPORT_MARGIN, rect.top - menuHeight - MENU_GAP)
      : Math.min(vh - VIEWPORT_MARGIN - menuHeight, rect.bottom + MENU_GAP);

    return { top, left, placement: openUpward ? "top" : "bottom" };
  }, [compact]);

  useLayoutEffect(() => {
    if (!open) return;
    setCoords(computeCoords());
  }, [open, manualCopyUrl, computeCoords]);

  useEffect(() => {
    if (!open) {
      setManualCopyUrl(null);
      setCoords(null);
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (wrapRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onReposition = () => {
      setCoords(computeCoords());
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onReposition, true);
    window.addEventListener("resize", onReposition);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onReposition, true);
      window.removeEventListener("resize", onReposition);
    };
  }, [open, computeCoords]);

  const buildStreamUrl = (): string => {
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    return `${origin}/emby/Videos/${encodeURIComponent(embyItemId)}/stream?Static=true&api_key=${encodeURIComponent(playbackToken)}`;
  };

  const toggleMenu = (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!open) {
      setCoords(computeCoords());
    }
    setOpen((v) => !v);
  };

  const openScheme = (schemeBuilder: (streamUrl: string) => string) => {
    const url = schemeBuilder(buildStreamUrl());
    setOpen(false);
    window.location.href = url;
  };

  const copyStreamUrl = async () => {
    const url = buildStreamUrl();
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok && typeof document !== "undefined") {
      try {
        const ta = document.createElement("textarea");
        ta.value = url;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        try {
          ta.select();
          ok = document.execCommand("copy");
        } finally {
          document.body.removeChild(ta);
        }
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setManualCopyUrl(null);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
        setOpen(false);
      }, 1200);
    } else {
      // Plain HTTP LAN context without clipboard access: keep menu open with selectable URL input.
      setManualCopyUrl(url);
    }
  };

  const platform = open ? getClientPlatform() : "windows";
  const menuElement = open ? (
    <div
      ref={menuRef}
      className="direct-play-menu is-portal"
      data-placement={coords?.placement ?? "bottom"}
      role="menu"
      style={
        coords
          ? { top: `${coords.top}px`, left: `${coords.left}px` }
          : { visibility: "hidden", top: 0, left: 0 }
      }
      onClick={(e) => e.stopPropagation()}
    >
      {platform === "windows" ? (
        <>
          <button
            type="button"
            role="menuitem"
            className="direct-play-menu-item"
            onClick={() => openScheme(() => "hills://")}
          >
            <ExternalLink size={13} aria-hidden />
            打开 Hills Lite
          </button>
          <button
            type="button"
            role="menuitem"
            className="direct-play-menu-item"
            onClick={() => openScheme((u) => `potplayer://${u}`)}
          >
            <ExternalLink size={13} aria-hidden />
            用 PotPlayer 打开
          </button>
        </>
      ) : platform === "ios" ? (
        <button
          type="button"
          role="menuitem"
          className="direct-play-menu-item"
          onClick={() => openScheme((u) => `infuse://x-callback-url/play?url=${encodeURIComponent(u)}`)}
        >
          <ExternalLink size={13} aria-hidden />
          用 Infuse 打开
        </button>
      ) : platform === "macos" ? (
        <>
          <button
            type="button"
            role="menuitem"
            className="direct-play-menu-item"
            onClick={() => openScheme((u) => `iina://weblink?url=${encodeURIComponent(u)}`)}
          >
            <ExternalLink size={13} aria-hidden />
            用 IINA 打开
          </button>
          <button
            type="button"
            role="menuitem"
            className="direct-play-menu-item"
            onClick={() => openScheme((u) => `infuse://x-callback-url/play?url=${encodeURIComponent(u)}`)}
          >
            <ExternalLink size={13} aria-hidden />
            用 Infuse 打开
          </button>
        </>
      ) : (
        <button
          type="button"
          role="menuitem"
          className="direct-play-menu-item"
          onClick={() => openScheme((u) => `vlc://${u}`)}
        >
          <ExternalLink size={13} aria-hidden />
          用 VLC 打开
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className="direct-play-menu-item"
        onClick={copyStreamUrl}
      >
        {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
        {copied ? "已复制直链" : "复制播放直链"}
      </button>
      {manualCopyUrl ? (
        <div className="direct-play-manual-copy">
          <span>当前环境不支持自动剪贴板，请手动复制：</span>
          <input
            type="text"
            readOnly
            value={manualCopyUrl}
            onFocus={(e) => e.currentTarget.select()}
            onClick={(e) => e.currentTarget.select()}
            aria-label="播放直链地址"
          />
        </div>
      ) : null}
    </div>
  ) : null;

  return (
    <div className={`direct-play-wrap${compact ? " is-compact" : ""}`} ref={wrapRef}>
      <button
        type="button"
        className={compact ? "direct-play-compact-btn" : "primary-button"}
        onClick={toggleMenu}
        aria-expanded={open}
        aria-haspopup="menu"
        title={compact ? "选择外部播放器播放" : undefined}
      >
        <Play size={compact ? 11 : 14} aria-hidden />
        {compact ? null : label}
      </button>
      {menuElement && typeof document !== "undefined" ? createPortal(menuElement, document.body) : null}
    </div>
  );
}
