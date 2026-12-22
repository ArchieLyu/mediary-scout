import { connection, NextResponse, type NextRequest } from "next/server";
import { getFilteredDiscoverPage } from "../../../../lib/discover-filter";
import { getCurrentAccountId } from "../../../../lib/workflow-runtime";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export async function GET(request: NextRequest) {
  await connection();
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return NextResponse.json({ error: "未登录" }, { status: 401, headers: NO_STORE });
  }

  const sp = request.nextUrl.searchParams;
  const pageRaw = Number(sp.get("page") ?? "1");
  const page = Number.isFinite(pageRaw) ? Math.max(1, Math.min(5, Math.trunc(pageRaw))) : 1;
  const forceRefresh = sp.get("refresh") === "1";

  const data = await getFilteredDiscoverPage(
    {
      type: sp.get("type") ?? undefined,
      region: sp.get("region") ?? undefined,
      genre: sp.get("genre") ?? undefined,
      sort: sp.get("sort") ?? undefined,
    },
    page,
    { forceRefresh, accountId },
  );

  return NextResponse.json(data, {
    headers: {
      "Cache-Control": forceRefresh ? "no-store" : "private, max-age=300",
    },
  });
}
