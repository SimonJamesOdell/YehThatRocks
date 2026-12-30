import { describe, expect, it } from "vitest";

import {
  blendPlasmaColors,
  expandPaletteColors,
  fillPlasmaImageData,
  normalizeVideoPaletteTimeline,
  samplePaletteAtTime,
  type PaletteColor,
  type PaletteFrame,
} from "@/lib/ambient-plasma";

const RED: PaletteColor = [255, 0, 0];
const GREEN: PaletteColor = [0, 255, 0];
const BLUE: PaletteColor = [0, 0, 255];

describe("normalizeVideoPaletteTimeline", () => {
  it("accepts a well-formed payload and sorts frames by time", () => {
    const normalized = normalizeVideoPaletteTimeline({
      videoId: "dQw4w9WgXcQ",
      durationSec: 10,
      frames: [
        { t: 4, colors: [BLUE] },
        { t: 0, colors: [RED, GREEN] },
      ],
    });

    expect(normalized).not.toBeNull();
    expect(normalized!.frames.map((frame) => frame.t)).toEqual([0, 4]);
    expect(normalized!.frames[0].colors).toEqual([RED, GREEN]);
  });

  it("rejects malformed payloads and drops invalid frames", () => {
    expect(normalizeVideoPaletteTimeline(null)).toBeNull();
    expect(normalizeVideoPaletteTimeline({ videoId: "x", frames: "nope" })).toBeNull();
    expect(normalizeVideoPaletteTimeline({ videoId: "x", frames: [] })).toBeNull();

    const normalized = normalizeVideoPaletteTimeline({
      videoId: "x",
      frames: [
        { t: -1, colors: [RED] },
        { t: 0, colors: [] },
        { t: 2, colors: [RED, "bad"] },
      ],
    });
    expect(normalized!.frames).toHaveLength(1);
    expect(normalized!.frames[0].t).toBe(2);
    expect(normalized!.frames[0].colors).toEqual([RED]);
  });
});

describe("expandPaletteColors", () => {
  it("passes through three colours unchanged", () => {
    expect(expandPaletteColors([RED, GREEN, BLUE])).toEqual([RED, GREEN, BLUE]);
  });

  it("always yields three stops for sparse frames", () => {
    expect(expandPaletteColors([RED])).toHaveLength(3);
    expect(expandPaletteColors([RED, GREEN])).toHaveLength(3);
    expect(expandPaletteColors([])).toHaveLength(3);
  });

  it("clamps out-of-range channels", () => {
    const expanded = expandPaletteColors([[999, -10, 128]]);
    expect(expanded[0]).toEqual([255, 0, 128]);
  });
});

describe("samplePaletteAtTime", () => {
  const frames: PaletteFrame[] = [
    { t: 0, colors: [RED, GREEN, BLUE] },
    { t: 4, colors: [BLUE, BLUE, BLUE] },
  ];

  it("returns the first frame before the timeline starts", () => {
    expect(samplePaletteAtTime(frames, 0)?.[0]).toEqual(RED);
  });

  it("interpolates between surrounding frames", () => {
    const midway = samplePaletteAtTime(frames, 2);
    expect(midway?.[0]).toEqual([128, 0, 128]);
  });

  it("returns the last frame after the timeline ends", () => {
    expect(samplePaletteAtTime(frames, 99)?.[0]).toEqual(BLUE);
  });

  it("returns null for an empty timeline", () => {
    expect(samplePaletteAtTime([], 5)).toBeNull();
  });
});

describe("blendPlasmaColors", () => {
  it("eases toward the target by the given amount", () => {
    const blended = blendPlasmaColors([RED, RED, RED], [BLUE, BLUE, BLUE], 0.5);
    expect(blended[0]).toEqual([128, 0, 128]);
  });
});

describe("fillPlasmaImageData", () => {
  it("fills every pixel with an opaque colour from the palette", () => {
    const width = 16;
    const height = 9;
    const data = new Uint8ClampedArray(width * height * 4);
    const colors: [PaletteColor, PaletteColor, PaletteColor] = [RED, GREEN, BLUE];

    fillPlasmaImageData(data, width, height, colors, 1.5);

    const pixels = width * height;
    let coloured = 0;
    for (let i = 0; i < pixels; i += 1) {
      const offset = i * 4;
      expect(data[offset + 3]).toBe(255);
      if (data[offset] !== data[offset + 1] || data[offset + 1] !== data[offset + 2]) {
        coloured += 1;
      }
    }
    // The plasma field must not collapse to a flat single colour.
    expect(coloured).toBeGreaterThan(0);
  });

  it("is deterministic for identical inputs", () => {
    const make = () => {
      const data = new Uint8ClampedArray(12 * 8 * 4);
      fillPlasmaImageData(data, 12, 8, [RED, GREEN, BLUE], 2.25);
      return data;
    };
    expect(Array.from(make())).toEqual(Array.from(make()));
  });

  it("advances the field as time changes", () => {
    const a = new Uint8ClampedArray(12 * 8 * 4);
    const b = new Uint8ClampedArray(12 * 8 * 4);
    fillPlasmaImageData(a, 12, 8, [RED, GREEN, BLUE], 0);
    fillPlasmaImageData(b, 12, 8, [RED, GREEN, BLUE], 3);
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });

  it("safely ignores undersized buffers and zero dimensions", () => {
    const small = new Uint8ClampedArray(8);
    expect(() => fillPlasmaImageData(small, 10, 10, [RED, GREEN, BLUE], 0)).not.toThrow();
    expect(() => fillPlasmaImageData(small, 0, 0, [RED, GREEN, BLUE], 0)).not.toThrow();
  });
});
