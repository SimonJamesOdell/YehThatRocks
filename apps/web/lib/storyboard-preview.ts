/**
 * Pure helpers for the seek-bar storyboard preview.
 *
 * YouTube's storyboard is a grid of frames (cols × rows) spread across one or
 * more contact-sheet images addressed by an index (`M0`, `M1`, …). The client
 * receives a lightweight descriptor (`VideoStoryboardDescriptor`) from
 * `/api/videos/storyboard` — including a signed URL template with a `$M`
 * sheet placeholder — and resolves the sprite crop for any playback position
 * without per-frame image requests.
 */

export type VideoStoryboardDescriptor = {
  videoId: string;
  durationSec: number;
  /** Tile size in pixels (one sheet is cols*width × rows*height). */
  width: number;
  height: number;
  cols: number;
  rows: number;
  /** Milliseconds between consecutive storyboard frames. */
  intervalMs: number;
  frameCount: number;
  /** Signed sheet URL with a `$M` placeholder for the sheet index. */
  sheetUrlTemplate: string;
};

export type ScrubFramePreview = {
  url: string;
  col: number;
  row: number;
  cols: number;
  rows: number;
  width: number;
  height: number;
};

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Validate a descriptor payload received from the network. Returns `null` when
 * the payload is malformed.
 */
export function normalizeStoryboardDescriptor(payload: unknown): VideoStoryboardDescriptor | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const candidate = payload as Record<string, unknown>;
  if (typeof candidate.videoId !== "string") {
    return null;
  }

  if (
    !isFinitePositive(candidate.width)
    || !isFinitePositive(candidate.height)
    || !isFinitePositive(candidate.cols)
    || !isFinitePositive(candidate.rows)
    || !isFinitePositive(candidate.intervalMs)
    || !isFinitePositive(candidate.frameCount)
  ) {
    return null;
  }

  const template = candidate.sheetUrlTemplate;
  if (typeof template !== "string" || !/^https:\/\/i\.ytimg\.com\/sb\//.test(template)) {
    return null;
  }

  return {
    videoId: candidate.videoId,
    durationSec: isFiniteNonNegative(candidate.durationSec) ? candidate.durationSec : 0,
    width: candidate.width,
    height: candidate.height,
    cols: Math.floor(candidate.cols),
    rows: Math.floor(candidate.rows),
    intervalMs: candidate.intervalMs,
    frameCount: Math.floor(candidate.frameCount),
    sheetUrlTemplate: template,
  };
}

/**
 * Resolve the storyboard tile (sheet URL + grid cell) covering `timeSec`.
 * Returns `null` when no descriptor is available or the position is invalid.
 * Out-of-range times clamp to the nearest available frame.
 */
export function resolveScrubFrame(
  descriptor: VideoStoryboardDescriptor | null,
  timeSec: number,
): ScrubFramePreview | null {
  if (!descriptor || !(descriptor.intervalMs > 0)) {
    return null;
  }

  const safeTime = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0;
  const tilesPerSheet = Math.max(1, descriptor.cols * descriptor.rows);
  const rawFrame = Math.floor((safeTime * 1000) / descriptor.intervalMs);
  const frameIndex = Math.max(0, Math.min(descriptor.frameCount - 1, rawFrame));

  const sheetIndex = Math.floor(frameIndex / tilesPerSheet);
  const localFrame = frameIndex % tilesPerSheet;
  const col = localFrame % descriptor.cols;
  const row = Math.floor(localFrame / descriptor.cols);

  return {
    url: descriptor.sheetUrlTemplate.replace("$M", String(sheetIndex)),
    col,
    row,
    cols: descriptor.cols,
    rows: descriptor.rows,
    width: descriptor.width,
    height: descriptor.height,
  };
}

/**
 * CSS sprite positioning for a cropped tile: with `background-size` set to
 * `cols*100% rows*100%`, the background position percentage that aligns cell
 * (col,row) is `col/(cols-1)` and `row/(rows-1)`.
 */
export function buildScrubFrameStyle(frame: ScrubFramePreview): {
  aspectRatio: string;
  backgroundImage: string;
  backgroundSize: string;
  backgroundPosition: string;
} {
  const cols = Math.max(1, frame.cols);
  const rows = Math.max(1, frame.rows);
  const xPercent = cols > 1 ? (frame.col / (cols - 1)) * 100 : 0;
  const yPercent = rows > 1 ? (frame.row / (rows - 1)) * 100 : 0;

  return {
    aspectRatio: `${frame.width} / ${frame.height}`,
    backgroundImage: `url("${frame.url}")`,
    backgroundSize: `${cols * 100}% ${rows * 100}%`,
    backgroundPosition: `${xPercent}% ${yPercent}%`,
  };
}
