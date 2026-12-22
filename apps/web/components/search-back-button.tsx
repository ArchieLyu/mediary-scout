"use client";

import type { JSX } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { lastQueryKey } from "@media-track/workflow/scope";

/** 搜索结果页的「返回发现页」按钮：清空记住的搜索词并回到发现页（保留上次筛选条件）。 */
export function SearchBackButton({ basePath = "/" }: { basePath?: string }): JSX.Element {
  const router = useRouter();

  const handleBack = () => {
    try {
      window.sessionStorage.removeItem(lastQueryKey(basePath));
    } catch {
      // ignore
    }
    router.push(basePath);
  };

  return (
    <div className="search-back-row">
      <button type="button" className="back-link search-back-btn" onClick={handleBack}>
        <ArrowLeft size={14} aria-hidden />
        <span>返回发现页</span>
      </button>
    </div>
  );
}
