import { connection, NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../../lib/demo-mode";
import { deleteVerifiedStaleFiles, scanStaleFilesForTitle } from "../../../../../lib/stale-files";
import { getDirectoryTreeCache } from "../../../../../lib/virtual-emby-proxy";
import { getCurrentAccountId } from "../../../../../lib/workflow-runtime";

const NO_STORE = { "Cache-Control": "no-store" } as const;

async function requireAccount(): Promise<{ ok: true; accountId: string } | { ok: false; response: NextResponse }> {
  if (isDemoMode()) {
    return { ok: false, response: NextResponse.json({ error: "只读演示模式不支持清理网盘文件" }, { status: 403, headers: NO_STORE }) };
  }
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return { ok: false, response: NextResponse.json({ error: "未登录" }, { status: 401, headers: NO_STORE }) };
  }
  return { ok: true, accountId };
}

function parseTmdbId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ tmdbId: string }> },
) {
  await connection();
  const auth = await requireAccount();
  if (!auth.ok) return auth.response;

  const { tmdbId: rawId } = await context.params;
  const tmdbId = parseTmdbId(rawId);
  if (tmdbId === null) {
    return NextResponse.json({ error: "无效的 TMDB ID" }, { status: 400, headers: NO_STORE });
  }
  const kindParam = request.nextUrl.searchParams.get("kind");
  const mediaKind = kindParam === "movie" ? "movie" : kindParam === "tv" ? "tv" : null;
  if (!mediaKind) {
    return NextResponse.json({ error: "缺少合法的 kind 参数（movie / tv）" }, { status: 400, headers: NO_STORE });
  }

  const result = await scanStaleFilesForTitle({
    accountId: auth.accountId,
    tmdbId,
    mediaKind,
  });
  return NextResponse.json(result, { headers: NO_STORE });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ tmdbId: string }> },
) {
  await connection();
  const auth = await requireAccount();
  if (!auth.ok) return auth.response;

  const { tmdbId: rawId } = await context.params;
  const tmdbId = parseTmdbId(rawId);
  if (tmdbId === null) {
    return NextResponse.json({ error: "无效的 TMDB ID" }, { status: 400, headers: NO_STORE });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "无效的请求体" }, { status: 400, headers: NO_STORE });
  }
  if (typeof body !== "object" || body === null) {
    return NextResponse.json({ error: "无效的请求体" }, { status: 400, headers: NO_STORE });
  }
  const rec = body as Record<string, unknown>;
  const mediaKind = rec.kind === "movie" ? "movie" : rec.kind === "tv" ? "tv" : null;
  const targetKeys = Array.isArray(rec.keys)
    ? rec.keys.filter((k): k is string => typeof k === "string" && k.includes("::"))
    : null;
  if (!mediaKind || !targetKeys || targetKeys.length === 0) {
    return NextResponse.json({ error: "请选择至少一个要清理的旧文件" }, { status: 400, headers: NO_STORE });
  }

  try {
    const result = await deleteVerifiedStaleFiles({
      accountId: auth.accountId,
      tmdbId,
      mediaKind,
      targetKeys,
    });
    // 清空目录树缓存，避免 Virtual Emby 短时看到已删除的旧字幕
    getDirectoryTreeCache().clear();
    return NextResponse.json({ ok: true, ...result }, { headers: NO_STORE });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "清理失败";
    return NextResponse.json({ error: msg }, { status: 409, headers: NO_STORE });
  }
}
