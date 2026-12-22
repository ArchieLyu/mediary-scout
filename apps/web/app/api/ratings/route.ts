import { connection, NextResponse, type NextRequest } from "next/server";
import { getTmdbRatingsBatch } from "../../../lib/tmdb-ratings";
import { getCurrentAccountId } from "../../../lib/workflow-runtime";

const NO_STORE = { "Cache-Control": "no-store" } as const;
const MAX_BATCH_ITEMS = 25;

/** 补齐本地媒体库少量缺失的 TMDB 评分（7 天持久化缓存）。 */
export async function POST(request: NextRequest) {
  await connection();
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "未登录" }, { status: 401, headers: NO_STORE });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "无效的 JSON 请求体" }, { status: 400, headers: NO_STORE });
  }
  if (typeof body !== "object" || body === null) {
    return NextResponse.json({ error: "请求体格式错误" }, { status: 400, headers: NO_STORE });
  }
  const rec = body as { items?: unknown };
  if (!Array.isArray(rec.items)) {
    return NextResponse.json({ error: "缺少合法的 items" }, { status: 400, headers: NO_STORE });
  }

  const parsed: Array<{ tmdbId: number; mediaType: "movie" | "tv" }> = [];
  for (const raw of rec.items.slice(0, MAX_BATCH_ITEMS)) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    const tmdbId = typeof r.tmdbId === "number" && Number.isInteger(r.tmdbId) && r.tmdbId > 0 ? r.tmdbId : null;
    const mediaType = r.mediaType === "movie" ? "movie" : r.mediaType === "tv" || r.mediaType === "anime" ? "tv" : null;
    if (!tmdbId || !mediaType) continue;
    parsed.push({ tmdbId, mediaType });
  }

  if (parsed.length === 0) {
    return NextResponse.json({ ratings: {} }, { headers: NO_STORE });
  }

  const ratings = await getTmdbRatingsBatch(parsed, accountId);
  return NextResponse.json({ ratings }, { headers: NO_STORE });
}
