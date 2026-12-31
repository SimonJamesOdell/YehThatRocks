/**
 * Pure helpers for the auto-still palette fallback.
 *
 * When YouTube's storyboard cannot be read (the watch page is bot-challenged
 * from datacenter IPs, or the video genuinely has no storyboard), the palette
 * timeline falls back to YouTube's public auto-generated stills
 * (`hq1/2/3.jpg`) plus the video's duration from the YouTube Data API. The
 * stills' capture times are not published and measured only loosely against
 * storyboard frames, so the anchor fractions below are a coarse approximation:
 * the result is three colour stops stretched across the runtime — enough for
 * the plasma to track playback, not a frame-accurate palette.
 */

import type { PaletteColor, PaletteFrame } from "@/lib/ambient-plasma";

export type StillPaletteSample = {
  /** Position within the video, 0..1, where the still was captured. */
  fraction: number;
  colors: PaletteColor[];
};

/** Auto stills and an approximate position within the runtime for each. */
export const STILL_PALETTE_ANCHORS: ReadonlyArray<{ name: string; fraction: number }> = [
  { name: "hq1", fraction: 0.25 },
  { name: "hq2", fraction: 0.5 },
  { name: "hq3", fraction: 0.75 },
];

/** Anchor spacing used when the video duration is unknown. */
export const UNKNOWN_DURATION_ANCHOR_STEP_SEC = 60;

/**
 * Parse an ISO 8601 duration as returned by the Data API's
 * `contentDetails.duration` (e.g. "PT3M33S", "PT1H2M3S", "P1DT2H") into
 * seconds. Returns 0 for anything unrecognised or non-positive.
 */
export function parseIso8601DurationSeconds(value: unknown): number {
  if (typeof value !== "string") {
    return 0;
  }
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value.trim());
  if (!match) {
    return 0;
  }
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const total = days * 86400 + hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

/**
 * Turn still-derived colour samples into a palette timeline. Anchors are
 * placed at `durationSec * fraction`; with no known duration they are spaced
 * `UNKNOWN_DURATION_ANCHOR_STEP_SEC` apart so the plasma still moves.
 */
export function buildStillPaletteFrames(
  durationSec: number,
  samples: readonly StillPaletteSample[],
): PaletteFrame[] {
  const usable = samples
    .filter((sample) => sample.colors.length > 0 && Number.isFinite(sample.fraction))
    .slice()
    .sort((a, b) => a.fraction - b.fraction);
  if (!usable.length) {
    return [];
  }

  const hasDuration = Number.isFinite(durationSec) && durationSec > 0;
  return usable.map((sample, index) => {
    const clamped = Math.min(1, Math.max(0, sample.fraction));
    const t = hasDuration
      ? Math.round(durationSec * clamped * 1000) / 1000
      : index * UNKNOWN_DURATION_ANCHOR_STEP_SEC;
    return { t, colors: sample.colors };
  });
}
