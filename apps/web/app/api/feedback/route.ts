import { connection, NextResponse, type NextRequest } from "next/server";
import {
  fetchTmdbList,
  isTitleFeedbackRating,
  type TitleFeedback,
  type TitleFeedbackCategory,
} from "@media-track/workflow";
import { ratingItemKey } from "../../../lib/discover-catalog";
import { clearForYouCache } from "../../../lib/discover-for-you";
import {
  getAccountScopedSettings,
  getCurrentAccountId,
  getTmdbAccesses,
  getWorkflowRepository,
} from "../../../lib/workflow-runtime";

const NO_STORE = { "Cache-Control": "no-store" } as const;
const ANIMATION_GENRE_ID = 16;
const TMDB_ENRICH_TIMEOUT_MS = 2500;

async function requireAccount(): Promise<
  { ok: true; accountId: string } | { ok: false; response: NextResponse }
> {
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") {
    return {
      ok: false,
      response: NextResponse.json({ error: "未登录" }, { status: 401, headers: NO_STORE }),
    };
  }
  return { ok: true, accountId };
}

function parseMediaType(raw: unknown): "movie" | "tv" | null {
  if (raw === "movie") return "movie";
  if (raw === "tv" || raw === "anime") return "tv";
  return null;
}

function parseTmdbId(raw: unknown): number | null {
  const num = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

function sanitizeGenreIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item === "number" && Number.isInteger(item) && item > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

interface TmdbDetailSnapshot {
  title: string | null;
  year: number | null;
  posterPath: string | null;
  genreIds: number[];
  originalLanguage: string | null;
}

async function fetchTmdbDetailSnapshot(
  accountId: string,
  mediaType: "movie" | "tv",
  tmdbId: number,
): Promise<TmdbDetailSnapshot | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const accesses = await getTmdbAccesses(getAccountScopedSettings(accountId));
    if (accesses.length === 0) return null;
    const raw = await Promise.race([
      fetchTmdbList(accesses, `/${mediaType}/${tmdbId}`, { language: "zh-CN" }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), TMDB_ENRICH_TIMEOUT_MS);
      }),
    ]);
    if (!raw || typeof raw !== "object") return null;
    const row = raw as Record<string, unknown>;
    const title =
      typeof row.title === "string" && row.title.trim()
        ? row.title.trim()
        : typeof row.name === "string" && row.name.trim()
          ? row.name.trim()
          : null;
    const dateStr =
      typeof row.release_date === "string" && row.release_date.length >= 4
        ? row.release_date
        : typeof row.first_air_date === "string" && row.first_air_date.length >= 4
          ? row.first_air_date
          : null;
    const yearNum = dateStr ? Number(dateStr.slice(0, 4)) : NaN;
    const genres = Array.isArray(row.genres)
      ? row.genres
          .map((g) => (typeof g === "object" && g !== null ? (g as Record<string, unknown>).id : null))
          .filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id > 0)
      : [];
    const originalLanguage =
      typeof row.original_language === "string" && row.original_language.trim()
        ? row.original_language.trim().toLowerCase()
        : null;
    const posterPath =
      typeof row.poster_path === "string" && row.poster_path.trim() ? row.poster_path.trim() : null;
    return {
      title,
      year: Number.isFinite(yearNum) ? yearNum : null,
      posterPath,
      genreIds: genres,
      originalLanguage,
    };
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function GET(request: NextRequest) {
  await connection();
  const auth = await requireAccount();
  if (!auth.ok) return auth.response;

  const repository = getWorkflowRepository();
  const sp = request.nextUrl.searchParams;
  const mediaTypeParam = sp.get("mediaType");
  const tmdbIdParam = sp.get("tmdbId");

  if (mediaTypeParam || tmdbIdParam) {
    const mediaType = parseMediaType(mediaTypeParam);
    const tmdbId = parseTmdbId(tmdbIdParam);
    if (!mediaType || tmdbId === null) {
      return NextResponse.json({ error: "缺少合法的 mediaType 或 tmdbId" }, { status: 400, headers: NO_STORE });
    }
    const found = repository.getTitleFeedback
      ? await repository.getTitleFeedback({ accountId: auth.accountId, mediaType, tmdbId })
      : null;
    return NextResponse.json({ ok: true, rating: found?.rating ?? null, item: found }, { headers: NO_STORE });
  }

  const list = repository.listTitleFeedback ? await repository.listTitleFeedback(auth.accountId) : [];
  const feedbackMap: Record<string, TitleFeedback["rating"]> = {};
  for (const row of list) {
    feedbackMap[ratingItemKey(row.mediaType, row.tmdbId)] = row.rating;
  }
  return NextResponse.json({ ok: true, feedbackMap, count: list.length }, { headers: NO_STORE });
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
  const mediaType = parseMediaType(record.mediaType);
  const tmdbId = parseTmdbId(record.tmdbId);
  const rating = isTitleFeedbackRating(record.rating) ? record.rating : null;

  if (!mediaType || tmdbId === null || !rating) {
    return NextResponse.json(
      { error: "缺少合法的 mediaType / tmdbId / rating" },
      { status: 400, headers: NO_STORE },
    );
  }

  const repository = getWorkflowRepository();
  if (!repository.upsertTitleFeedback) {
    return NextResponse.json({ error: "当前存储不支持评价持久化" }, { status: 501, headers: NO_STORE });
  }

  const existing = repository.getTitleFeedback
    ? await repository.getTitleFeedback({ accountId: auth.accountId, mediaType, tmdbId })
    : null;

  let title =
    typeof record.title === "string" && record.title.trim()
      ? record.title.trim()
      : existing?.title ?? "";
  let year =
    typeof record.year === "number" && Number.isFinite(record.year) && record.year > 0
      ? Math.trunc(record.year)
      : existing?.year ?? null;
  let posterPath =
    typeof record.posterPath === "string" && record.posterPath.trim()
      ? record.posterPath.trim()
      : existing?.posterPath ?? null;
  let genreIds = sanitizeGenreIds(record.genreIds);
  if (genreIds.length === 0 && existing && existing.genreIds.length > 0) {
    genreIds = existing.genreIds;
  }
  let originalLanguage =
    typeof record.originalLanguage === "string" && record.originalLanguage.trim()
      ? record.originalLanguage.trim().toLowerCase()
      : existing?.originalLanguage ?? null;

  // 若题材或语种缺失，静默补拉一次 TMDB 详情（超时 2.5s），保证全局品味画像准确
  if (!title || genreIds.length === 0 || !originalLanguage) {
    const snap = await fetchTmdbDetailSnapshot(auth.accountId, mediaType, tmdbId);
    if (snap) {
      if (!title && snap.title) title = snap.title;
      if (year === null && snap.year !== null) year = snap.year;
      if (!posterPath && snap.posterPath) posterPath = snap.posterPath;
      if (genreIds.length === 0 && snap.genreIds.length > 0) genreIds = snap.genreIds;
      if (!originalLanguage && snap.originalLanguage) originalLanguage = snap.originalLanguage;
    }
  }

  if (!title) {
    title = `TMDB ${tmdbId}`;
  }

  let category: TitleFeedbackCategory;
  if (record.category === "movie" || record.category === "tv" || record.category === "anime") {
    category = record.category;
  } else if (genreIds.includes(ANIMATION_GENRE_ID)) {
    category = "anime";
  } else if (existing?.category) {
    category = existing.category;
  } else {
    category = mediaType;
  }
  if (mediaType === "tv" && genreIds.includes(ANIMATION_GENRE_ID)) {
    category = "anime";
  }

  const nowIso = new Date().toISOString();
  const entry: TitleFeedback = {
    accountId: auth.accountId,
    mediaType,
    tmdbId,
    category,
    rating,
    title,
    year,
    posterPath,
    genreIds,
    originalLanguage,
    ratedAt: existing?.ratedAt ?? nowIso,
    updatedAt: nowIso,
  };

  await repository.upsertTitleFeedback(entry);
  clearForYouCache(auth.accountId);

  return NextResponse.json(
    {
      ok: true,
      key: ratingItemKey(mediaType, tmdbId),
      rating: entry.rating,
      item: entry,
    },
    { headers: NO_STORE },
  );
}

export async function DELETE(request: NextRequest) {
  await connection();
  const auth = await requireAccount();
  if (!auth.ok) return auth.response;

  const sp = request.nextUrl.searchParams;
  let mediaType = parseMediaType(sp.get("mediaType"));
  let tmdbId = parseTmdbId(sp.get("tmdbId"));

  if (!mediaType || tmdbId === null) {
    try {
      const body = (await request.json()) as Record<string, unknown>;
      mediaType = mediaType ?? parseMediaType(body?.mediaType);
      tmdbId = tmdbId ?? parseTmdbId(body?.tmdbId);
    } catch {
      // ignore empty body
    }
  }

  if (!mediaType || tmdbId === null) {
    return NextResponse.json(
      { error: "缺少合法的 mediaType 或 tmdbId" },
      { status: 400, headers: NO_STORE },
    );
  }

  const repository = getWorkflowRepository();
  const deleted = repository.deleteTitleFeedback
    ? await repository.deleteTitleFeedback({ accountId: auth.accountId, mediaType, tmdbId })
    : false;
  clearForYouCache(auth.accountId);

  return NextResponse.json(
    {
      ok: true,
      key: ratingItemKey(mediaType, tmdbId),
      deleted,
    },
    { headers: NO_STORE },
  );
}
