import { describe, expect, it, vi } from "vitest";
import {
  DriveFileNotFoundError,
  type ConnectedStorage,
  type EpisodeCopy,
  type TrackedSeasonState,
} from "@media-track/workflow";
import {
  executeUntrackDriveCleanup,
  isAlreadyMissingDriveError,
  planUntrackDriveCleanup,
} from "./untrack-drive-cleanup";

function makeStorage(overrides: Partial<ConnectedStorage> = {}): ConnectedStorage {
  return {
    id: "cs_115",
    accountId: "acct_default",
    provider: "pan115",
    label: "主力115",
    status: "active",
    payload: {},
    rootCid: "100",
    moviesCid: "101",
    tvCid: "102",
    animeCid: "103",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as ConnectedStorage;
}

function makeSeasonState(input: {
  storageId?: string | null;
  seasonId: string;
  tmdbId: number;
  type?: "movie" | "tv" | "anime";
  seasonNumber?: number;
  dirId?: string;
  verifiedFileIds?: string[];
}): TrackedSeasonState {
  const type = input.type ?? "movie";
  return {
    accountId: "acct_default",
    connectedStorageId: input.storageId === undefined ? "cs_115" : input.storageId,
    title: {
      id: `tmdb_${type}_${input.tmdbId}`,
      tmdbId: input.tmdbId,
      type,
      name: `Title ${input.tmdbId}`,
    },
    season: {
      id: input.seasonId,
      mediaTitleId: `tmdb_${type}_${input.tmdbId}`,
      seasonNumber: input.seasonNumber ?? 1,
      ...(input.dirId !== undefined ? { storageDirectoryId: input.dirId } : {}),
    },
    episodes: [
      {
        episodeCode: "S01E01",
        obtained: Boolean(input.verifiedFileIds?.length),
        verifiedFileIds: input.verifiedFileIds ?? [],
      },
    ],
  } as unknown as TrackedSeasonState;
}

describe("untrack drive cleanup planner & executor", () => {
  it("plans remove_directory for an exclusive movie or season subdirectory", () => {
    const storage = makeStorage();
    const movie = makeSeasonState({ seasonId: "s_movie", tmdbId: 10, dirId: "90001" });
    const other = makeSeasonState({ seasonId: "s_other", tmdbId: 20, dirId: "90002" });

    const plan = planUntrackDriveCleanup({
      targetStates: [movie],
      allAccountStates: [movie, other],
      storages: [storage],
    });

    expect(plan.errors).toEqual([]);
    expect(plan.actions).toEqual([
      {
        kind: "remove_directory",
        storageId: "cs_115",
        driveLabel: "115 网盘 (主力115)",
        directoryId: "90001",
      },
    ]);
  });

  it("refuses to remove protected category/root directories and falls back to exclusive file deletion", () => {
    const storage = makeStorage({ moviesCid: "101" });
    const movieA = makeSeasonState({
      seasonId: "s_a",
      tmdbId: 10,
      dirId: "101",
      verifiedFileIds: ["file_a"],
    });
    const movieB = makeSeasonState({
      seasonId: "s_b",
      tmdbId: 11,
      dirId: "101",
      verifiedFileIds: ["file_b"],
    });

    const plan = planUntrackDriveCleanup({
      targetStates: [movieA],
      allAccountStates: [movieA, movieB],
      storages: [storage],
    });

    expect(plan.errors).toEqual([]);
    expect(plan.actions).toEqual([
      {
        kind: "delete_files",
        storageId: "cs_115",
        driveLabel: "115 网盘 (主力115)",
        directoryId: "101",
        fileIds: ["file_a"],
      },
    ]);
  });

  it("falls back to exclusive file deletion when another kept season shares the same directory", () => {
    const storage = makeStorage();
    const s1 = makeSeasonState({
      seasonId: "s_1",
      tmdbId: 30,
      type: "tv",
      seasonNumber: 1,
      dirId: "88888",
      verifiedFileIds: ["f_s1_e1", "f_shared"],
    });
    const s2 = makeSeasonState({
      seasonId: "s_2",
      tmdbId: 30,
      type: "tv",
      seasonNumber: 2,
      dirId: "88888",
      verifiedFileIds: ["f_shared"],
    });
    const copies: EpisodeCopy[] = [
      {
        trackedSeasonId: "s_1",
        episodeCode: "S01E02",
        storageId: "cs_115",
        fileIds: ["f_s1_e2"],
        fileStatus: "present",
      } as EpisodeCopy,
    ];

    const plan = planUntrackDriveCleanup({
      targetStates: [s1],
      allAccountStates: [s1, s2],
      storages: [storage],
      copies,
    });

    expect(plan.errors).toEqual([]);
    expect(plan.actions).toEqual([
      {
        kind: "delete_files",
        storageId: "cs_115",
        driveLabel: "115 网盘 (主力115)",
        directoryId: "88888",
        fileIds: ["f_s1_e1", "f_s1_e2"],
      },
    ]);
  });

  it("skips entries without a storage directory cleanly", () => {
    const storage = makeStorage();
    const empty = makeSeasonState({ seasonId: "s_empty", tmdbId: 99 });

    const plan = planUntrackDriveCleanup({
      targetStates: [empty],
      allAccountStates: [empty],
      storages: [storage],
    });

    expect(plan.errors).toEqual([]);
    expect(plan.actions).toEqual([]);
  });

  it("returns an error when the owning storage is not active", () => {
    const inactive = makeStorage({ status: "disconnected" as ConnectedStorage["status"] });
    const movie = makeSeasonState({ seasonId: "s_m", tmdbId: 10, dirId: "90001" });

    const plan = planUntrackDriveCleanup({
      targetStates: [movie],
      allAccountStates: [movie],
      storages: [inactive],
    });

    expect(plan.actions).toEqual([]);
    expect(plan.errors.length).toBe(1);
    expect(plan.errors[0]).toContain("未处于可用状态");
  });

  it("executes directory removal and tolerates already-missing directories while failing on auth/network errors", async () => {
    const storage = makeStorage();
    const removeDirectory = vi
      .fn()
      .mockResolvedValueOnce({ removed: true })
      .mockRejectedValueOnce(new DriveFileNotFoundError("already deleted"));
    const deleteFiles = vi.fn();

    const okRes = await executeUntrackDriveCleanup({
      plan: {
        errors: [],
        actions: [
          { kind: "remove_directory", storageId: "cs_115", driveLabel: "115", directoryId: "90001" },
          { kind: "remove_directory", storageId: "cs_115", driveLabel: "115", directoryId: "90002" },
        ],
      },
      storages: [storage],
      createExecutor: () => ({ removeDirectory, deleteFiles }),
    });

    expect(okRes).toEqual({
      ok: true,
      removedDirectories: 1,
      removedFiles: 0,
      alreadyMissing: 1,
      errors: [],
    });

    const authErrRes = await executeUntrackDriveCleanup({
      plan: {
        errors: [],
        actions: [{ kind: "remove_directory", storageId: "cs_115", driveLabel: "115", directoryId: "90003" }],
      },
      storages: [storage],
      createExecutor: () => ({
        removeDirectory: vi.fn().mockRejectedValue(new Error("401 cookie expired")),
        deleteFiles,
      }),
    });

    expect(authErrRes.ok).toBe(false);
    expect(authErrRes.errors[0]).toContain("401 cookie expired");
    expect(isAlreadyMissingDriveError(new Error("401 cookie expired"))).toBe(false);
    expect(isAlreadyMissingDriveError(new Error("目录不存在"))).toBe(true);
  });
});
