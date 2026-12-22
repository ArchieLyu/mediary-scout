import { describe, expect, it } from "vitest";
import { candidateQualityRank, selectRawSnapshotVisibleIndices } from "./acquisition-v2/sandbox.js";

describe("candidateQualityRank", () => {
  it("按画质大档位严格递增", () => {
    const remux4k = candidateQualityRank("初吻 (2025) 4K 蓝光原盘REMUX 中字");
    const hdr4k = candidateQualityRank("初吻 (2025) 2160p HDR 杜比视界");
    const plain4k = candidateQualityRank("初吻 (2025) 4K 外挂中文字幕");
    const bluray1080 = candidateQualityRank("初吻 (2025) BluRay 1080p 内封简繁");
    const webdl1080 = candidateQualityRank("初吻 (2025) 1080p WEB-DL 中字");
    const untagged = candidateQualityRank("初吻 2025 日语中字");
    const cam720 = candidateQualityRank("初吻 2025 720p 枪版");

    expect(remux4k).toBeGreaterThan(hdr4k);
    expect(hdr4k).toBeGreaterThan(plain4k);
    expect(plain4k).toBeGreaterThan(bluray1080);
    expect(bluray1080).toBeGreaterThan(webdl1080);
    expect(webdl1080).toBeGreaterThan(untagged);
    expect(untagged).toBeGreaterThan(cam720);
    expect(cam720).toBe(0);
  });

  it("无正经来源标的 60帧/AI 4K 假高清应降权低于正经 1080p BluRay", () => {
    const fake60fps = candidateQualityRank("初吻 (2025) 4K 60帧 蓝光原画 高码");
    const realBluray = candidateQualityRank("1st.Kiss.2025.1080p.BluRay.x265.10bit.DTS-WiKi.mkv");
    expect(realBluray).toBeGreaterThan(fake60fps);
  });

  it("同档位内口碑压制组 + x265 10bit + DTS + MKV 优先于无名普通版", () => {
    const wiki = candidateQualityRank("1st.Kiss.2025.1080p.BluRay.x265.10bit.DTS-WiKi.mkv");
    const generic = candidateQualityRank("初吻 (2025) 1080p BluRay.mp4");
    expect(wiki).toBeGreaterThan(generic);

    const vcb = candidateQualityRank("[VCB-Studio] Sousou no Frieren 10bit 1080p HEVC BDRip FLAC.mkv");
    const plainBdrip = candidateQualityRank("Sousou no Frieren 1080p BDRip.mp4");
    expect(vcb).toBeGreaterThan(plainBdrip);
  });

  it("截断前将深埋在第 150 位的 4K REMUX 顶到前排", () => {
    const candidates = Array.from({ length: 160 }, (_, i) => ({
      id: `c_${i}`,
      title: i === 150 ? "初吻 (2025) 4K REMUX 原盘" : i === 140 ? "初吻 (2025) 4K HDR" : `初吻 第${i}条`,
      drive: "quark",
    }));
    const visible = selectRawSnapshotVisibleIndices(candidates);
    expect(visible.length).toBe(120);
    expect(visible[0]).toBe(150);
    expect(visible[1]).toBe(140);
  });
});
