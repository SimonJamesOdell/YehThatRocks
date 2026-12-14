import { describe, expect, it } from "vitest";

import { buildYouTubeThumbnailUrl } from "@/lib/video-thumbnail-url";

describe("buildYouTubeThumbnailUrl", () => {
  it("builds a hqdefault URL by default", () => {
    expect(buildYouTubeThumbnailUrl("dQw4w9WgXcQ")).toBe(
      "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    );
  });

  it("supports mqdefault and maxresdefault formats", () => {
    expect(buildYouTubeThumbnailUrl("dQw4w9WgXcQ", "mqdefault")).toBe(
      "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg",
    );
    expect(buildYouTubeThumbnailUrl("dQw4w9WgXcQ", "maxresdefault")).toBe(
      "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
    );
  });

  it("encodes the video id", () => {
    expect(buildYouTubeThumbnailUrl("a/b", "hqdefault")).toBe(
      "https://i.ytimg.com/vi/a%2Fb/hqdefault.jpg",
    );
  });
});
