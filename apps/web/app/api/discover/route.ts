import { connection, NextResponse, type NextRequest } from "next/server";
import { clearFilterDiscoverCache } from "../../../lib/discover-filter";
import { clearForYouCache } from "../../../lib/discover-for-you";
import { getCurrentAccountId } from "../../../lib/workflow-runtime";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export async function POST(request: NextRequest) {
  await connection();
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "未登录" }, { status: 401, headers: NO_STORE });
  }

  if (request.nextUrl.searchParams.get("clear") === "1") {
    clearFilterDiscoverCache();
    clearForYouCache(accountId);
  }
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
