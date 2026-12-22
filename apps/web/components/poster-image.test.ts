import { describe, expect, it } from "vitest";
import { buildRetryImageUrl } from "./poster-image";

describe("buildRetryImageUrl", () => {
  it("首次尝试不追加重试参数", () => {
    expect(buildRetryImageUrl("/api/tmdb-image/w342/abc.jpg", 0)).toBe("/api/tmdb-image/w342/abc.jpg");
    expect(buildRetryImageUrl("/api/tmdb-image/w342/abc.jpg", -1)).toBe("/api/tmdb-image/w342/abc.jpg");
  });

  it("重试时按已有查询串正确追加 r 参数", () => {
    expect(buildRetryImageUrl("/api/tmdb-image/w342/abc.jpg", 1)).toBe("/api/tmdb-image/w342/abc.jpg?r=1");
    expect(buildRetryImageUrl("/api/tmdb-image/w342/abc.jpg", 2)).toBe("/api/tmdb-image/w342/abc.jpg?r=2");
    expect(buildRetryImageUrl("/api/tmdb-image/w342/abc.jpg?v=1", 1)).toBe("/api/tmdb-image/w342/abc.jpg?v=1&r=1");
  });
});
