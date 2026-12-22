"use client";

import { Search, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { lastQueryKey } from "@media-track/workflow/scope";

/**
 * The search box. Submitting used to be a NATIVE `<form action>` GET — which is a
 * full document navigation (Next only intercepts <Link>/router.push), so the whole
 * page reloaded and the shell + header visibly flashed. Here onSubmit does a CLIENT
 * soft navigation instead: the prerendered static shell (sidebar + this header)
 * persists and only the results Suspense hole re-fetches — no full-page flash.
 *
 * `action`/hidden `tab` are kept so it still works as a plain GET if JS is off.
 */
export function SearchForm({
  basePath = "/",
  defaultQuery = "",
}: {
  basePath?: string;
  defaultQuery?: string;
}) {
  const router = useRouter();
  const hasQuery = defaultQuery.trim().length > 0;

  const clearSearch = () => {
    try {
      window.sessionStorage.removeItem(lastQueryKey(basePath));
    } catch {
      // ignore
    }
    router.push(basePath);
  };

  return (
    <form
      className="search-form"
      role="search"
      action={basePath}
      onSubmit={(event) => {
        event.preventDefault();
        const value = String(new FormData(event.currentTarget).get("q") ?? "").trim();
        if (!value) {
          clearSearch();
          return;
        }
        router.push(`${basePath}?tab=search&q=${encodeURIComponent(value)}`);
      }}
    >
      <input type="hidden" name="tab" value="search" />
      <label className="search-box search-box-large">
        <Search size={18} aria-hidden />
        {/* key forces a remount when the URL query changes (back/forward, or a
            restored remembered query) so the uncontrolled input reflects it,
            while staying uncontrolled (no re-render churn) during typing. */}
        <input
          key={defaultQuery}
          name="q"
          aria-label="搜索媒体"
          placeholder="片名 / 剧名，也可以描述剧情"
          defaultValue={defaultQuery}
        />
        {hasQuery ? (
          <button
            type="button"
            className="search-clear-btn"
            aria-label="清空搜索并返回发现页"
            title="清空并返回发现页"
            onClick={clearSearch}
          >
            <X size={15} aria-hidden />
          </button>
        ) : null}
      </label>
      <button className="primary-button" type="submit">
        <Search size={16} aria-hidden />
        搜索
      </button>
    </form>
  );
}
