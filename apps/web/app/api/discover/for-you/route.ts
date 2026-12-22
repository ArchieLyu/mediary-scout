import { connection, NextResponse, type NextRequest } from "next/server";
import {
  clearForYouCache,
  dismissForYouItem,
  getForYouRecommendations,
  undismissForYouItem,
} from "../../../../lib/discover-for-you";
import { getCurrentAccountId } from "../../../../lib/workflow-runtime";

const NO_STORE = { "Cache-Control": "no-store" } as const;

async function requireAccount(): Promise<{ ok: true; accountId: string } | { ok: false; response: NextResponse }> {
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return { ok: false, response: NextResponse.json({ error: "未登录" }, { status: 401, headers: NO_STORE }) };
  }
  return { ok: true, accountId };
}

export async function GET(request: NextRequest) {
  await connection();
  const auth = await requireAccount();
  if (!auth.ok) return auth.response;

  const rotateRaw = Number(request.nextUrl.searchParams.get("rotate") ?? "0");
  const rotation = Number.isFinite(rotateRaw) ? Math.max(0, Math.min(9999, Math.trunc(rotateRaw))) : 0;
  const forceRefresh = request.nextUrl.searchParams.get("refresh") === "1";

  const payload = await getForYouRecommendations(auth.accountId, {
    rotation,
    forceRefresh,
  });
  return NextResponse.json(payload, { headers: NO_STORE });
}

export async function POST(request: NextRequest) {
  await connection();
  const auth = await requireAccount();
  if (!auth.ok) return auth.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "无效的请求体" }, { status: 400, headers: NO_STORE });
  }
  if (typeof body !== "object" || body === null) {
    return NextResponse.json({ error: "无效的请求体" }, { status: 400, headers: NO_STORE });
  }
  const record = body as Record<string, unknown>;
  const action = record.action;

  if (action === "clear_cache") {
    clearForYouCache(auth.accountId);
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  }

  if (action === "dismiss" || action === "undismiss") {
    const mediaType = record.mediaType === "movie" || record.mediaType === "tv" ? record.mediaType : null;
    const tmdbId =
      typeof record.tmdbId === "number" && Number.isInteger(record.tmdbId) && record.tmdbId > 0
        ? record.tmdbId
        : null;
    if (!mediaType || tmdbId === null) {
      return NextResponse.json({ error: "缺少合法的 mediaType 或 tmdbId" }, { status: 400, headers: NO_STORE });
    }
    const dismissedCount =
      action === "dismiss"
        ? dismissForYouItem(auth.accountId, mediaType, tmdbId)
        : undismissForYouItem(auth.accountId, mediaType, tmdbId);
    return NextResponse.json({ ok: true, dismissedCount }, { headers: NO_STORE });
  }

  return NextResponse.json({ error: "不支持的操作" }, { status: 400, headers: NO_STORE });
}
