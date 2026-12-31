import { describe, expect, it } from "vitest";

import {
  buildStillPaletteFrames,
  parseIso8601DurationSeconds,
  UNKNOWN_DURATION_ANCHOR_STEP_SEC,
} from "@/lib/video-palette-stills";

const RED: [number, number, number] = [255, 0, 0];
const GREEN: [number, number, number] = [0, 255, 0];
const BLUE: [number, number, number] = [0, 0, 255];

describe("parseIso8601DurationSeconds", () => {
  it("parses minutes and seconds", () => {
    expect(parseIso8601DurationSeconds("PT3M33S")).toBe(213);
  });

  it("parses hours, days and fractional seconds", () => {
    expect(parseIso8601DurationSeconds("PT1H2M3S")).toBe(3723);
    expect(parseIso8601DurationSeconds("P1DT2H")).toBe(93600);
    expect(parseIso8601DurationSeconds("PT1.5S")).toBe(1.5);
  });

  it("returns 0 for malformed or non-positive inputs", () => {
    expect(parseIso8601DurationSeconds("")).toBe(0);
    expect(parseIso8601DurationSeconds("not-a-duration")).toBe(0);
    expect(parseIso8601DurationSeconds("PT0S")).toBe(0);
    expect(parseIso8601DurationSeconds(null)).toBe(0);
    expect(parseIso8601DurationSeconds(213)).toBe(0);
  });
});

describe("buildStillPaletteFrames", () => {
  it("places anchors at fractions of the known duration", () => {
    const frames = buildStillPaletteFrames(200, [
      { fraction: 0.25, colors: [RED] },
      { fraction: 0.5, colors: [GREEN] },
      { fraction: 0.75, colors: [BLUE] },
    ]);

    expect(frames).toEqual([
      { t: 50, colors: [RED] },
      { t: 100, colors: [GREEN] },
      { t: 150, colors: [BLUE] },
    ]);
  });

  it("spaces anchors evenly when the duration is unknown", () => {
    const frames = buildStillPaletteFrames(0, [
      { fraction: 0.25, colors: [RED] },
      { fraction: 0.5, colors: [GREEN] },
      { fraction: 0.75, colors: [BLUE] },
    ]);

    expect(frames.map((frame) => frame.t)).toEqual([
      0,
      UNKNOWN_DURATION_ANCHOR_STEP_SEC,
      UNKNOWN_DURATION_ANCHOR_STEP_SEC * 2,
    ]);
  });

  it("drops empty-colour samples, clamps fractions and sorts by time", () => {
    const frames = buildStillPaletteFrames(100, [
      { fraction: 0.9, colors: [BLUE] },
      { fraction: 0.5, colors: [] },
      { fraction: -1, colors: [GREEN] },
    ]);

    expect(frames).toEqual([
      { t: 0, colors: [GREEN] },
      { t: 90, colors: [BLUE] },
    ]);
  });

  it("returns an empty timeline when there are no usable samples", () => {
    expect(buildStillPaletteFrames(200, [])).toEqual([]);
    expect(buildStillPaletteFrames(200, [{ fraction: 0.5, colors: [] }])).toEqual([]);
  });
});
