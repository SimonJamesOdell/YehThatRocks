/**
 * Client-safe helpers for the playback-reactive plasma backdrop.
 *
 * A `VideoPaletteTimeline` is a list of frame timestamps mapped to the dominant
 * colours of the video at that moment. The server builds it from YouTube's
 * storyboard frames (server-side, because the embedded player is cross-origin
 * and its pixels can never be read from the page). The browser samples and
 * interpolates the timeline at the current playback time and paints a plasma
 * field with those colours.
 */

export type PaletteColor = [number, number, number];

export type PaletteFrame = {
  /** Timestamp in seconds from the start of the video. */
  t: number;
  /** Dominant colours in the frame (up to 3, already de-duplicated). */
  colors: PaletteColor[];
};

export type VideoPaletteTimeline = {
  videoId: string;
  durationSec: number;
  frames: PaletteFrame[];
};

export type PlasmaColors = [PaletteColor, PaletteColor, PaletteColor];

export const PLASMA_CANVAS_WIDTH = 128;
export const PLASMA_CANVAS_HEIGHT = 72;
export const PLASMA_FRAME_INTERVAL_MS = 50;

const DEFAULT_PLASMA_COLORS: PlasmaColors = [
  [26, 26, 34],
  [72, 20, 28],
  [150, 88, 72],
];

function clampByte(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function isColorTuple(value: unknown): value is PaletteColor {
  return (
    Array.isArray(value)
    && value.length >= 3
    && value.slice(0, 3).every((channel) => typeof channel === "number" && Number.isFinite(channel))
  );
}

function sanitizeColor(value: PaletteColor): PaletteColor {
  return [clampByte(value[0]), clampByte(value[1]), clampByte(value[2])];
}

function mixColor(a: PaletteColor, b: PaletteColor, ratio: number): PaletteColor {
  const k = clampUnit(ratio);
  return [
    clampByte(a[0] + (b[0] - a[0]) * k),
    clampByte(a[1] + (b[1] - a[1]) * k),
    clampByte(a[2] + (b[2] - a[2]) * k),
  ];
}

function scaleColor(color: PaletteColor, factor: number): PaletteColor {
  return [
    clampByte(color[0] * factor),
    clampByte(color[1] * factor),
    clampByte(color[2] * factor),
  ];
}

/**
 * Validate a palette payload received from the network. Anything malformed is
 * dropped so a bad response can never break the backdrop.
 */
export function normalizeVideoPaletteTimeline(payload: unknown): VideoPaletteTimeline | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const candidate = payload as { videoId?: unknown; durationSec?: unknown; frames?: unknown };
  if (typeof candidate.videoId !== "string" || !Array.isArray(candidate.frames)) {
    return null;
  }

  const frames: PaletteFrame[] = [];
  for (const rawFrame of candidate.frames) {
    if (!rawFrame || typeof rawFrame !== "object") {
      continue;
    }
    const frame = rawFrame as { t?: unknown; colors?: unknown };
    if (typeof frame.t !== "number" || !Number.isFinite(frame.t) || frame.t < 0) {
      continue;
    }
    if (!Array.isArray(frame.colors)) {
      continue;
    }
    const colors = frame.colors
      .filter(isColorTuple)
      .slice(0, 3)
      .map((color) => sanitizeColor([color[0], color[1], color[2]]));
    if (!colors.length) {
      continue;
    }
    frames.push({ t: frame.t, colors });
  }

  if (!frames.length) {
    return null;
  }

  frames.sort((a, b) => a.t - b.t);
  const durationSec = typeof candidate.durationSec === "number" && Number.isFinite(candidate.durationSec)
    ? Math.max(0, candidate.durationSec)
    : 0;

  return { videoId: candidate.videoId, durationSec, frames };
}

/**
 * Ensure a frame always yields three plasma stops. A frame may legitimately
 * contain only one or two dominant colours (e.g. a monochrome scene); derive
 * tint/shade variants so the plasma still has depth.
 */
export function expandPaletteColors(colors: readonly PaletteColor[]): PlasmaColors {
  const usable = colors.filter(isColorTuple).slice(0, 3).map(sanitizeColor);

  if (usable.length >= 3) {
    return [usable[0], usable[1], usable[2]];
  }
  if (usable.length === 2) {
    const [first, second] = usable;
    return [first, second, scaleColor(mixColor(first, second, 0.5), 1.35)];
  }
  if (usable.length === 1) {
    const [only] = usable;
    return [only, scaleColor(only, 1.35), scaleColor(only, 0.65)];
  }
  return DEFAULT_PLASMA_COLORS;
}

/**
 * Return the interpolated plasma palette at `timeSec`.
 *
 * Frames are sparse (typically one every 2 seconds), so we lerp between the
 * surrounding frames; that keeps the background changing smoothly as playback
 * advances instead of stepping at frame boundaries.
 */
export function samplePaletteAtTime(
  frames: readonly PaletteFrame[],
  timeSec: number,
): PlasmaColors | null {
  if (!frames.length) {
    return null;
  }

  const safeTime = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0;

  if (safeTime <= frames[0].t) {
    return expandPaletteColors(frames[0].colors);
  }

  const last = frames[frames.length - 1];
  if (safeTime >= last.t) {
    return expandPaletteColors(last.colors);
  }

  let low = 0;
  let high = frames.length - 1;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (frames[mid].t <= safeTime) {
      low = mid;
    } else {
      high = mid;
    }
  }

  const left = frames[low];
  const right = frames[high];
  const span = right.t - left.t;
  const ratio = span > 0 ? clampUnit((safeTime - left.t) / span) : 0;
  const from = expandPaletteColors(left.colors);
  const to = expandPaletteColors(right.colors);

  return [
    mixColor(from[0], to[0], ratio),
    mixColor(from[1], to[1], ratio),
    mixColor(from[2], to[2], ratio),
  ];
}

/** Ease the displayed palette toward a target so colour changes feel velvety. */
export function blendPlasmaColors(
  current: PlasmaColors,
  target: PlasmaColors,
  amount: number,
): PlasmaColors {
  const k = clampUnit(amount);
  return [
    mixColor(current[0], target[0], k),
    mixColor(current[1], target[1], k),
    mixColor(current[2], target[2], k),
  ];
}

function smoothstep(value: number): number {
  const t = clampUnit(value);
  return t * t * (3 - 2 * t);
}

/**
 * Fill an RGBA buffer with a frame of the plasma field. Pure and fully
 * deterministic: the same colours, time and dimensions always produce the same
 * pixels. The field is a sum of travelling sine waves (classic plasma) mapped
 * across the three palette stops.
 */
export function fillPlasmaImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  colors: PlasmaColors,
  timeSec: number,
): void {
  if (width <= 0 || height <= 0 || data.length < width * height * 4) {
    return;
  }

  const [first, second, third] = colors;
  const safeTime = Number.isFinite(timeSec) ? timeSec : 0;
  const invWidth = 1 / width;
  const invHeight = 1 / height;

  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    const ny = (y + 0.5) * invHeight;
    for (let x = 0; x < width; x += 1) {
      const nx = (x + 0.5) * invWidth;
      const dx = nx - 0.5;
      const dy = ny - 0.5;
      const radial = Math.sqrt(dx * dx * 1.4 + dy * dy * 2.1);

      const field = (
        Math.sin(nx * 6.4 + safeTime * 0.55)
        + Math.sin(ny * 5.7 - safeTime * 0.38 + 1.3)
        + Math.sin((nx + ny) * 4.9 + safeTime * 0.27 + 2.1)
        + Math.sin(radial * 9.0 - safeTime * 0.6)
      ) / 4;
      const u = clampUnit((field + 1) / 2);

      let r: number;
      let g: number;
      let b: number;
      if (u < 0.5) {
        const k = smoothstep(u * 2);
        r = first[0] + (second[0] - first[0]) * k;
        g = first[1] + (second[1] - first[1]) * k;
        b = first[2] + (second[2] - first[2]) * k;
      } else {
        const k = smoothstep((u - 0.5) * 2);
        r = second[0] + (third[0] - second[0]) * k;
        g = second[1] + (third[1] - second[1]) * k;
        b = second[2] + (third[2] - second[2]) * k;
      }

      data[offset] = r;
      data[offset + 1] = g;
      data[offset + 2] = b;
      data[offset + 3] = 255;
      offset += 4;
    }
  }
}
