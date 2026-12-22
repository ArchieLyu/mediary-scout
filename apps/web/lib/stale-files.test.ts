import { describe, expect, it } from "vitest";
import { findStaleMediaFiles, isDirectoryIdValidForProvider } from "./stale-files";

describe("stale media file scanner", () => {
  it("validates directory id formats per cloud drive provider", () => {
    expect(isDirectoryIdValidForProvider("pan115", "3579119230949262393")).toBe(true);
    expect(isDirectoryIdValidForProvider("pan115", "184a538fd14a46dabdf8cd325c788442")).toBe(false);
    expect(isDirectoryIdValidForProvider("pan115", "0")).toBe(false);
    expect(isDirectoryIdValidForProvider("quark", "184a538fd14a46dabdf8cd325c788442")).toBe(true);
    expect(isDirectoryIdValidForProvider("quark", "3579119230949262393")).toBe(false);
    expect(isDirectoryIdValidForProvider("quark", "")).toBe(false);
  });

  it("flags only unbound videos and their exclusive matching subtitles, never shared or active subtitles", () => {
    const tree = [
      { providerFileId: "v_new", path: "Show.E01.1080p.AMZN.mkv", sizeBytes: 3_500_000_000 },
      { providerFileId: "s_new", path: "Show.E01.1080p.AMZN.sc.ass", sizeBytes: 80_000 },
      { providerFileId: "s_shared", path: "Monster.720p.CHS.srt", sizeBytes: 50_000 },
      { providerFileId: "v_old", path: "TNHSub_Show_E01.mkv", sizeBytes: 500_000_000 },
      { providerFileId: "s_old_sc", path: "TNHSub_Show_E01.CHS.ass", sizeBytes: 60_000 },
      { providerFileId: "s_old_tc", path: "TNHSub_Show_E01.CHT.ass", sizeBytes: 60_000 },
      { providerFileId: "nfo", path: "tvshow.nfo", sizeBytes: 1_200 },
    ];

    const res = findStaleMediaFiles({
      tree,
      activeFileIds: new Set(["v_new"]),
      hasAnyActiveForSeason: true,
    });
    expect(res.map((r) => `${r.kind}:${r.file.providerFileId}`)).toEqual([
      "video:v_old",
      "subtitle:s_old_sc",
      "subtitle:s_old_tc",
    ]);
  });

  it("returns empty when season has zero active videos to prevent wiping an unbound folder", () => {
    const res = findStaleMediaFiles({
      tree: [{ providerFileId: "v1", path: "Ep01.mkv", sizeBytes: 900_000_000 }],
      activeFileIds: new Set(),
      hasAnyActiveForSeason: false,
    });
    expect(res).toEqual([]);
  });
});
