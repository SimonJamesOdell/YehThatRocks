import { describe, expect, it } from "vitest";

import {
  buildStoryboardSheetUrl,
  extractDominantColors,
  extractPlayerResponseFromHtml,
  parseStoryboardSpec,
  planSheetIndexes,
  readPlayerResponsePaletteFields,
  selectStoryboardLevel,
  thinPaletteFrames,
} from "@/lib/video-palette-storyboard-utils";

const SAMPLE_SPEC =
  "https://i.ytimg.com/sb/dQw4w9WgXcQ/storyboard3_L$L/$N.jpg?sqp=abc==|48#27#100#10#10#0#default#rs$AAA|80#45#108#10#10#2000#M$M#rs$BBB|160#90#108#5#5#2000#M$M#rs$CCC|320#180#108#3#3#2000#M$M#rs$DDD";

describe("parseStoryboardSpec", () => {
  it("parses every level from a real-shaped spec", () => {
    const spec = parseStoryboardSpec(SAMPLE_SPEC);
    expect(spec).not.toBeNull();
    expect(spec!.levels).toHaveLength(4);
    expect(spec!.levels[1]).toMatchObject({
      index: 1,
      width: 80,
      height: 45,
      frameCount: 108,
      cols: 10,
      rows: 10,
      intervalMs: 2000,
      template: "M$M",
      sigh: "rs$BBB",
    });
  });

  it("rejects non-YouTube or malformed specs", () => {
    expect(parseStoryboardSpec("")).toBeNull();
    expect(parseStoryboardSpec("https://evil.example/sb/x|48#27#1#1#1#0#default#s")).toBeNull();
    expect(parseStoryboardSpec("nonsense")).toBeNull();
  });

  it("drops malformed levels without failing the spec", () => {
    const spec = parseStoryboardSpec(
      "https://i.ytimg.com/sb/x/storyboard3_L$L/$N.jpg|bad|80#45#108#10#10#2000#M$M#rs$BBB",
    );
    expect(spec!.levels).toHaveLength(1);
    expect(spec!.levels[0].index).toBe(1);
  });
});

describe("selectStoryboardLevel", () => {
  it("prefers levels with a real interval and usable tiles", () => {
    const spec = parseStoryboardSpec(SAMPLE_SPEC)!;
    const level = selectStoryboardLevel(spec.levels, 213);
    expect(level).not.toBeNull();
    expect(level!.intervalMs).toBe(2000);
    expect(level!.cols * level!.rows).toBeGreaterThanOrEqual(9);
  });

  it("derives an interval from duration when none advertises one", () => {
    const spec = parseStoryboardSpec(
      "https://i.ytimg.com/sb/x/storyboard3_L$L/$N.jpg|48#27#100#10#10#0#default#rs$A",
    )!;
    const level = selectStoryboardLevel(spec.levels, 200);
    expect(level?.intervalMs).toBe(2000);
  });
});

describe("buildStoryboardSheetUrl", () => {
  it("substitutes the level, sheet index and signature", () => {
    const spec = parseStoryboardSpec(SAMPLE_SPEC)!;
    const level = selectStoryboardLevel(spec.levels, 213)!;
    const url = buildStoryboardSheetUrl(spec, level, 2);
    expect(url).toContain("storyboard3_L1/M2.jpg");
    expect(url).toContain("sqp=abc==");
    expect(url).toContain("&sigh=rs$BBB");
  });
});

describe("planSheetIndexes", () => {
  it("returns every sheet when under the cap", () => {
    const level = { cols: 10, rows: 10, frameCount: 108 } as never;
    expect(planSheetIndexes(level, 3)).toEqual([0, 1]);
  });

  it("strides across the video when there are too many sheets", () => {
    const level = { cols: 5, rows: 5, frameCount: 1000 } as never;
    const indexes = planSheetIndexes(level, 3);
    expect(indexes.length).toBeLessThanOrEqual(3);
    expect(indexes[0]).toBe(0);
    expect(indexes[indexes.length - 1]).toBeGreaterThan(0);
  });
});

describe("thinPaletteFrames", () => {
  it("leaves short timelines untouched", () => {
    expect(thinPaletteFrames([{ t: 0 }, { t: 1 }], 10)).toHaveLength(2);
  });

  it("keeps both ends when thinning", () => {
    const frames = Array.from({ length: 100 }, (_, i) => ({ t: i }));
    const thinned = thinPaletteFrames(frames, 10);
    expect(thinned).toHaveLength(10);
    expect(thinned[0].t).toBe(0);
    expect(thinned[thinned.length - 1].t).toBe(99);
  });
});

describe("extractPlayerResponseFromHtml", () => {
  it("extracts a nested payload containing braces and escaped quotes", () => {
    const html = `<script>var ytInitialPlayerResponse = {"a":{"b":"}{\\"x\\""},"c":[1,2]};var other=1;</script>`;
    const parsed = extractPlayerResponseFromHtml(html) as { a: { b: string } };
    expect(parsed.a.b).toBe('}{"x"');
  });

  it("returns null when the marker or JSON is missing", () => {
    expect(extractPlayerResponseFromHtml("<html></html>")).toBeNull();
    expect(extractPlayerResponseFromHtml("ytInitialPlayerResponse = {broken")).toBeNull();
  });
});

describe("readPlayerResponsePaletteFields", () => {
  it("reads duration, spec and playability", () => {
    const fields = readPlayerResponsePaletteFields({
      playabilityStatus: { status: "OK" },
      videoDetails: { lengthSeconds: "213" },
      storyboards: { playerStoryboardSpecRenderer: { spec: SAMPLE_SPEC } },
    });
    expect(fields).toEqual({
      durationSec: 213,
      storyboardSpec: SAMPLE_SPEC,
      playable: true,
    });
  });

  it("flags unplayable responses and tolerates missing storyboards", () => {
    const fields = readPlayerResponsePaletteFields({
      playabilityStatus: { status: "UNPLAYABLE" },
      videoDetails: {},
    });
    expect(fields?.playable).toBe(false);
    expect(fields?.storyboardSpec).toBeNull();
    expect(fields?.durationSec).toBe(0);
  });
});

describe("extractDominantColors", () => {
  it("returns a single dominant colour and ignores black letterboxing", () => {
    // 8x8 sheet, top half black (letterbox), bottom half mid-red.
    const width = 8;
    const height = 8;
    const channels = 3;
    const raw = Buffer.alloc(width * height * channels);
    for (let y = 4; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * channels;
        raw[offset] = 200;
        raw[offset + 1] = 40;
        raw[offset + 2] = 40;
      }
    }
    const colors = extractDominantColors(raw, width, height, channels, {
      left: 0,
      top: 0,
      width,
      height,
    });
    expect(colors).toEqual([[200, 40, 40]]);
  });

  it("returns null for near-black frames", () => {
    const raw = Buffer.alloc(4 * 4 * 3);
    const colors = extractDominantColors(raw, 4, 4, 3, { left: 0, top: 0, width: 4, height: 4 });
    expect(colors).toBeNull();
  });

  it("keeps up to three visually distinct colours", () => {
    const width = 6;
    const height = 2;
    const channels = 3;
    const raw = Buffer.alloc(width * height * channels);
    const write = (x: number, y: number, r: number, g: number, b: number) => {
      const offset = (y * width + x) * channels;
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
    };
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < 2; x += 1) write(x, y, 220, 30, 30);
      for (let x = 2; x < 4; x += 1) write(x, y, 30, 220, 30);
      for (let x = 4; x < 6; x += 1) write(x, y, 30, 30, 220);
    }
    const colors = extractDominantColors(raw, width, height, channels, {
      left: 0,
      top: 0,
      width,
      height,
    });
    expect(colors).toHaveLength(3);
    expect(colors).toContainEqual([220, 30, 30]);
    expect(colors).toContainEqual([30, 220, 30]);
    expect(colors).toContainEqual([30, 30, 220]);
  });
});
