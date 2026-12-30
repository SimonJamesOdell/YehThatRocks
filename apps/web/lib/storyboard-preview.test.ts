import { describe, expect, it } from "vitest";

import {
  buildScrubFrameStyle,
  normalizeStoryboardDescriptor,
  resolveScrubFrame,
  type VideoStoryboardDescriptor,
} from "@/lib/storyboard-preview";

const TEMPLATE = "https://i.ytimg.com/sb/dQw4w9WgXcQ/storyboard3_L1/M$M.jpg?sqp=abc==&sigh=rs$BBB";

const DESCRIPTOR: VideoStoryboardDescriptor = {
  videoId: "dQw4w9WgXcQ",
  durationSec: 213,
  width: 80,
  height: 45,
  cols: 10,
  rows: 10,
  intervalMs: 2000,
  frameCount: 108,
  sheetUrlTemplate: TEMPLATE,
};

describe("normalizeStoryboardDescriptor", () => {
  it("accepts a well-formed descriptor", () => {
    expect(normalizeStoryboardDescriptor(DESCRIPTOR)).toEqual(DESCRIPTOR);
  });

  it("rejects malformed payloads", () => {
    expect(normalizeStoryboardDescriptor(null)).toBeNull();
    expect(normalizeStoryboardDescriptor({})).toBeNull();
    expect(normalizeStoryboardDescriptor({ ...DESCRIPTOR, width: 0 })).toBeNull();
    expect(normalizeStoryboardDescriptor({ ...DESCRIPTOR, cols: -1 })).toBeNull();
    expect(normalizeStoryboardDescriptor({ ...DESCRIPTOR, intervalMs: 0 })).toBeNull();
    expect(normalizeStoryboardDescriptor({ ...DESCRIPTOR, sheetUrlTemplate: "https://evil.example/x$M.jpg" })).toBeNull();
  });

  it("defaults missing duration to zero", () => {
    const normalized = normalizeStoryboardDescriptor({ ...DESCRIPTOR, durationSec: undefined });
    expect(normalized?.durationSec).toBe(0);
  });
});

describe("resolveScrubFrame", () => {
  it("maps a time to the right sheet tile", () => {
    // 10s -> frame 5 -> sheet 0, row 0, col 5
    const frame = resolveScrubFrame(DESCRIPTOR, 10);
    expect(frame).not.toBeNull();
    expect(frame!.url).toContain("/M0.jpg");
    expect(frame!.col).toBe(5);
    expect(frame!.row).toBe(0);
    expect(frame!.width).toBe(80);
    expect(frame!.height).toBe(45);
  });

  it("rolls over to the next sheet once the grid is full", () => {
    // frame 100 -> sheet 1, local 0 -> col 0, row 0
    const frame = resolveScrubFrame(DESCRIPTOR, 200);
    expect(frame!.url).toContain("/M1.jpg");
    expect(frame!.col).toBe(0);
    expect(frame!.row).toBe(0);
  });

  it("wraps across rows inside a sheet", () => {
    // 22s -> frame 11 -> col 1, row 1
    const frame = resolveScrubFrame(DESCRIPTOR, 22);
    expect(frame!.col).toBe(1);
    expect(frame!.row).toBe(1);
  });

  it("clamps out-of-range times to the last frame", () => {
    const frame = resolveScrubFrame(DESCRIPTOR, 99999);
    expect(frame).not.toBeNull();
    // frameCount 108 -> last frame index 107 -> sheet 1, local 7
    expect(frame!.url).toContain("/M1.jpg");
    expect(frame!.col).toBe(7);
  });

  it("clamps negative times to the first frame", () => {
    const frame = resolveScrubFrame(DESCRIPTOR, -10);
    expect(frame!.url).toContain("/M0.jpg");
    expect(frame!.col).toBe(0);
  });

  it("returns null without a descriptor or interval", () => {
    expect(resolveScrubFrame(null, 10)).toBeNull();
    expect(resolveScrubFrame({ ...DESCRIPTOR, intervalMs: 0 }, 10)).toBeNull();
  });
});

describe("buildScrubFrameStyle", () => {
  it("computes sprite size and position for a tile", () => {
    const style = buildScrubFrameStyle({
      url: "https://i.ytimg.com/sb/x/storyboard3_L1/M0.jpg",
      col: 5,
      row: 0,
      cols: 10,
      rows: 10,
      width: 80,
      height: 45,
    });

    expect(style.backgroundImage).toContain("M0.jpg");
    expect(style.backgroundSize).toBe("1000% 1000%");
    // col 5 of 10 columns -> 5/9 of 100%
    expect(style.backgroundPosition).toBe("55.55555555555556% 0%");
    expect(style.aspectRatio).toBe("80 / 45");
  });

  it("handles single-row/column sheets without dividing by zero", () => {
    const style = buildScrubFrameStyle({
      url: "https://i.ytimg.com/sb/x/storyboard3_L1/M0.jpg",
      col: 0,
      row: 0,
      cols: 1,
      rows: 1,
      width: 80,
      height: 45,
    });
    expect(style.backgroundSize).toBe("100% 100%");
    expect(style.backgroundPosition).toBe("0% 0%");
  });
});
