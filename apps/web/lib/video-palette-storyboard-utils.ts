/**
 * Pure helpers for turning YouTube's storyboard (a time-indexed contact sheet)
 * into a palette timeline. Kept free of `sharp`/`fetch` so the parsing and
 * colour-quantisation logic can be unit tested directly.
 */

import type { PaletteColor } from "@/lib/ambient-plasma";

export type StoryboardLevel = {
  /** Index of this level in the spec — substituted into `storyboard3_L$L`. */
  index: number;
  width: number;
  height: number;
  frameCount: number;
  cols: number;
  rows: number;
  /** Milliseconds between frames on this level. */
  intervalMs: number;
  /** Sheet filename template, usually `M$M`. */
  template: string;
  /** Signature that must be appended to every sheet request. */
  sigh: string;
};

export type StoryboardSpec = {
  baseUrl: string;
  levels: StoryboardLevel[];
};

export type DominantColorRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

const MIN_LEVEL_TILE_WIDTH = 48;
const MIN_LUMA = 14;
const BUCKET_MIN_SHARE = 0.04;
const MIN_DISTINCT_COLOR_DISTANCE = 55;
const MIN_VALID_SAMPLES = 12;

/**
 * Parse the `playerStoryboardSpecRenderer.spec` string. The format is
 * `<baseUrl>|<w>#<h>#<frameCount>#<cols>#<rows>#<intervalMs>#<template>#<sigh>|...`.
 * Malformed levels are dropped rather than failing the whole spec.
 */
export function parseStoryboardSpec(spec: string | null | undefined): StoryboardSpec | null {
  if (typeof spec !== "string") {
    return null;
  }

  const parts = spec.split("|");
  if (parts.length < 2) {
    return null;
  }

  const baseUrl = parts[0];
  if (!/^https:\/\/i\.ytimg\.com\/sb\//.test(baseUrl)) {
    return null;
  }

  const levels: StoryboardLevel[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    const fields = parts[i].split("#");
    if (fields.length !== 8) {
      continue;
    }
    const width = Number(fields[0]);
    const height = Number(fields[1]);
    const frameCount = Number(fields[2]);
    const cols = Number(fields[3]);
    const rows = Number(fields[4]);
    const intervalMs = Number(fields[5]);
    const template = fields[6];
    const sigh = fields[7];

    if (
      !Number.isFinite(width) || width <= 0
      || !Number.isFinite(height) || height <= 0
      || !Number.isFinite(frameCount) || frameCount <= 0
      || !Number.isFinite(cols) || cols <= 0
      || !Number.isFinite(rows) || rows <= 0
      || !Number.isFinite(intervalMs) || intervalMs < 0
      || typeof template !== "string" || !template
      || typeof sigh !== "string" || !sigh
    ) {
      continue;
    }

    levels.push({
      index: i - 1,
      width,
      height,
      frameCount,
      cols,
      rows,
      intervalMs,
      template,
      sigh,
    });
  }

  if (!levels.length) {
    return null;
  }

  return { baseUrl, levels };
}

/**
 * Pick the most useful storyboard level: plenty of frames per sheet, small
 * enough tiles to decode quickly, and a real time interval (level 0 is a
 * default-level sheet with interval 0).
 *
 * When `durationSec` is supplied and no level advertises an interval, the
 * frame spacing is derived from duration/frameCount.
 */
export function selectStoryboardLevel(
  levels: readonly StoryboardLevel[],
  durationSec = 0,
): StoryboardLevel | null {
  if (!levels.length) {
    return null;
  }

  const positiveInterval = levels.filter((level) => level.intervalMs > 0);
  const candidates = (positiveInterval.length ? positiveInterval : levels)
    .filter((level) => level.width >= MIN_LEVEL_TILE_WIDTH && level.cols * level.rows >= 9);

  const pool = candidates.length ? candidates : levels;

  let best = pool[0];
  for (const level of pool) {
    // Prefer more frames per sheet (fewer requests), then larger tiles.
    const bestDensity = best.cols * best.rows;
    const levelDensity = level.cols * level.rows;
    if (levelDensity > bestDensity || (levelDensity === bestDensity && level.width > best.width)) {
      best = level;
    }
  }

  if (best.intervalMs > 0) {
    return best;
  }
  if (durationSec > 0 && best.frameCount > 0) {
    return { ...best, intervalMs: (durationSec * 1000) / best.frameCount };
  }
  return null;
}

/** Build the URL for one sheet (0-based). */
export function buildStoryboardSheetUrl(
  spec: StoryboardSpec,
  level: StoryboardLevel,
  sheetIndex: number,
): string {
  const levelUrl = spec.baseUrl.replace("$L", String(level.index));
  const sheetName = level.template.replace("$M", String(sheetIndex));
  const resolved = levelUrl.replace("$N", sheetName);
  const separator = resolved.includes("?") ? "&" : "?";
  return `${resolved}${separator}sigh=${level.sigh}`;
}

/**
 * Build a signed sheet URL template where the sheet index is left as `$M`.
 * The client substitutes it per frame (M0, M1, …) for the scrub preview.
 */
export function buildStoryboardSheetUrlTemplate(
  spec: StoryboardSpec,
  level: StoryboardLevel,
): string {
  const levelUrl = spec.baseUrl.replace("$L", String(level.index));
  const resolved = levelUrl.replace("$N", level.template);
  const separator = resolved.includes("?") ? "&" : "?";
  return `${resolved}${separator}sigh=${level.sigh}`;
}

/**
 * Choose which sheet indexes to download. Very long videos produce many
 * sheets; cap the number of requests and stride across the full duration so the
 * timeline still covers the whole video.
 */
export function planSheetIndexes(level: StoryboardLevel, maxSheets: number): number[] {
  const tilesPerSheet = Math.max(1, level.cols * level.rows);
  const totalSheets = Math.max(1, Math.ceil(level.frameCount / tilesPerSheet));
  const safeMax = Math.max(1, Math.floor(maxSheets));
  if (totalSheets <= safeMax) {
    return Array.from({ length: totalSheets }, (_, index) => index);
  }
  const stride = Math.ceil(totalSheets / safeMax);
  const indexes: number[] = [];
  for (let index = 0; index < totalSheets; index += stride) {
    indexes.push(index);
  }
  return indexes;
}

/** Reduce a timeline to at most `maxFrames` evenly spaced frames. */
export function thinPaletteFrames<T extends { t: number }>(frames: readonly T[], maxFrames: number): T[] {
  const safeMax = Math.max(1, Math.floor(maxFrames));
  if (frames.length <= safeMax) {
    return [...frames];
  }
  const result: T[] = [];
  const step = (frames.length - 1) / (safeMax - 1);
  for (let i = 0; i < safeMax; i += 1) {
    result.push(frames[Math.round(i * step)]);
  }
  return result;
}

/**
 * Extract the player response JSON embedded as `ytInitialPlayerResponse` in a
 * YouTube watch page. Uses a brace-matching scan (string-aware) rather than a
 * regex because the payload contains nested braces and escaped quotes.
 */
export function extractPlayerResponseFromHtml(html: string): unknown | null {
  if (typeof html !== "string" || !html) {
    return null;
  }

  const marker = "ytInitialPlayerResponse";
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) {
    return null;
  }

  const start = html.indexOf("{", markerIndex + marker.length);
  if (start < 0) {
    return null;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

export type PlayerResponsePaletteFields = {
  durationSec: number;
  storyboardSpec: string | null;
  playable: boolean;
};

/** Pull the palette-relevant fields out of a parsed player response. */
export function readPlayerResponsePaletteFields(playerResponse: unknown): PlayerResponsePaletteFields | null {
  if (!playerResponse || typeof playerResponse !== "object") {
    return null;
  }

  const response = playerResponse as {
    playabilityStatus?: { status?: string };
    videoDetails?: { lengthSeconds?: string | number };
    storyboards?: { playerStoryboardSpecRenderer?: { spec?: string } };
  };

  const status = response.playabilityStatus?.status;
  const rawDuration = Number(response.videoDetails?.lengthSeconds ?? 0);
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;
  const spec = response.storyboards?.playerStoryboardSpecRenderer?.spec ?? null;

  return {
    durationSec,
    storyboardSpec: typeof spec === "string" && spec ? spec : null,
    playable: !status || status === "OK",
  };
}

function colorKey(r: number, g: number, b: number): number {
  return ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
}

function colorDistanceSquared(a: PaletteColor, b: PaletteColor): number {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return dr * dr + dg * dg + db * db;
}

/**
 * Find up to three dominant, visually distinct colours in one storyboard tile.
 * Near-black pixels (letterboxing bars, fade-to-black frames) are ignored; if
 * too few usable pixels exist the frame is treated as blank and skipped.
 *
 * `raw` is a tightly packed RGB (or RGBA, with `channels` indicating stride)
 * buffer as returned by sharp.
 */
export function extractDominantColors(
  raw: Uint8Array | Buffer,
  sheetWidth: number,
  sheetHeight: number,
  channels: number,
  rect: DominantColorRect,
): PaletteColor[] | null {
  if (
    !raw || sheetWidth <= 0 || sheetHeight <= 0 || channels < 3
    || rect.width <= 0 || rect.height <= 0
  ) {
    return null;
  }

  const left = Math.max(0, Math.floor(rect.left));
  const top = Math.max(0, Math.floor(rect.top));
  const right = Math.min(sheetWidth, Math.floor(rect.left + rect.width));
  const bottom = Math.min(sheetHeight, Math.floor(rect.top + rect.height));
  if (right <= left || bottom <= top) {
    return null;
  }

  const step = Math.max(1, Math.round(Math.min(rect.width, rect.height) / 20));
  const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
  let considered = 0;

  for (let y = top; y < bottom; y += step) {
    for (let x = left; x < right; x += step) {
      const offset = (y * sheetWidth + x) * channels;
      if (offset + 2 >= raw.length) {
        continue;
      }
      const r = raw[offset];
      const g = raw[offset + 1];
      const b = raw[offset + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (luma < MIN_LUMA) {
        continue;
      }
      considered += 1;
      const key = colorKey(r, g, b);
      const bucket = buckets.get(key);
      if (bucket) {
        bucket.count += 1;
        bucket.r += r;
        bucket.g += g;
        bucket.b += b;
      } else {
        buckets.set(key, { count: 1, r, g, b });
      }
    }
  }

  if (considered < MIN_VALID_SAMPLES) {
    return null;
  }

  const ranked = [...buckets.values()]
    .filter((bucket) => bucket.count / considered >= BUCKET_MIN_SHARE)
    .sort((a, b) => b.count - a.count);

  const picked: PaletteColor[] = [];
  for (const bucket of ranked) {
    const average: PaletteColor = [
      Math.round(bucket.r / bucket.count),
      Math.round(bucket.g / bucket.count),
      Math.round(bucket.b / bucket.count),
    ];
    if (picked.every((existing) => colorDistanceSquared(existing, average) >= MIN_DISTINCT_COLOR_DISTANCE ** 2)) {
      picked.push(average);
    }
    if (picked.length === 3) {
      break;
    }
  }

  return picked.length ? picked : null;
}
