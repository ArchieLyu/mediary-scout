"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

/** 偶发局域网/回源断连时的退避重试间隔（毫秒），最多重试 2 次。 */
const RETRY_DELAYS_MS = [300, 900] as const;

export function buildRetryImageUrl(src: string, attempt: number): string {
  if (attempt <= 0) return src;
  const separator = src.includes("?") ? "&" : "?";
  return `${src}${separator}r=${attempt}`;
}

export interface PosterImageProps {
  src: string;
  alt?: string | undefined;
  className?: string | undefined;
  loading?: "lazy" | "eager" | undefined;
  /** 全部重试仍失败时展示的自定义兜底元素；未传时展示黑金风哑光占位块。 */
  fallback?: ReactNode | undefined;
}

/**
 * 带自动退避重试与黑金风兜底的海报/头像组件。
 * - 正常加载零额外请求，保持原有 className 与 loading 语义；
 * - 捕获 SSR 水合前或运行期偶发失败，最多自动重试 2 次（带 ?r=N 跳过失败缓存）；
 * - 仍失败时优雅降级为占位块或自定义 fallback，不再露出浏览器原生裂图图标。
 */
export function PosterImage({
  src,
  alt = "",
  className,
  loading = "lazy",
  fallback,
}: PosterImageProps) {
  return (
    <PosterImageInner
      key={src}
      src={src}
      alt={alt}
      className={className}
      loading={loading}
      fallback={fallback}
    />
  );
}

function PosterImageInner({
  src,
  alt,
  className,
  loading,
  fallback,
}: Required<Pick<PosterImageProps, "src" | "alt" | "loading">> &
  Pick<PosterImageProps, "className" | "fallback">) {
  const [attempt, setAttempt] = useState(0);
  const [exhausted, setExhausted] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const timerRef = useRef<number | null>(null);

  const scheduleRetry = (currentAttempt: number) => {
    if (timerRef.current !== null) return;
    if (currentAttempt >= RETRY_DELAYS_MS.length) {
      setExhausted(true);
      return;
    }
    const delayMs = RETRY_DELAYS_MS[currentAttempt]!;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setAttempt(currentAttempt + 1);
    }, delayMs);
  };

  useEffect(() => {
    const img = imgRef.current;
    // 捕获 SSR 阶段在 React 水合前就已失败的图片：
    // 仅当 currentSrc 非空时才说明浏览器确实已发起请求（避免误判尚未滚入视口的 lazy 图片）。
    if (img && img.currentSrc && img.complete && img.naturalWidth === 0) {
      if (attempt >= RETRY_DELAYS_MS.length) {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setExhausted(true);
        }, 0);
      } else {
        const delayMs = RETRY_DELAYS_MS[attempt]!;
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setAttempt(attempt + 1);
        }, delayMs);
      }
    }
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [attempt]);

  if (exhausted) {
    if (fallback !== undefined) {
      return <>{fallback}</>;
    }
    return (
      <span
        className={className ? `${className} poster-img-fallback` : "poster-img-fallback"}
        aria-hidden
      />
    );
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={imgRef}
      className={className}
      src={buildRetryImageUrl(src, attempt)}
      alt={alt}
      loading={loading}
      onError={() => scheduleRetry(attempt)}
    />
  );
}
