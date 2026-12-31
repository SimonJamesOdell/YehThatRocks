/**
 * Server-side resolution of YouTube storyboard data.
 *
 * The embedded player runs in a cross-origin iframe, so the page cannot read
 * its pixels or timeline data. YouTube does publish a time-indexed storyboard
 * (contact sheets with one frame every ~2s) per video; this module fetches and
 * parses it once per video, derives both the palette timeline (plasma
 * backdrop) and the storyboard descriptor (seek-bar preview), and persists
 * them permanently in the database keyed by video id — see
 * `@/lib/video-palette-store`.
 */

import sharp from "sharp";

import { BoundedMap } from "@/lib/bounded-map";
import type { PaletteColor, PaletteFrame, VideoPaletteTimeline } from "@/lib/ambient-plasma";
import type { VideoStoryboardDescriptor } from "@/lib/storyboard-preview";
import {
  readStoredStoryboardRow,
  timelineFromRow,
  writeStoredStoryboardRow,
  type StoredStoryboardRow,
} from "@/lib/video-palette-store";
import { computeStillPaletteFallback } from "@/lib/video-palette-stills-server";
import {
  buildStoryboardSheetUrl,
  buildStoryboardSheetUrlTemplate,
  extractDominantColors,
  extractPlayerResponseFromHtml,
  parseStoryboardSpec,
  planSheetIndexes,
  readPlayerResponsePaletteFields,
  selectStoryboardLevel,
  thinPaletteFrames,
  type StoryboardLevel,
  type StoryboardSpec,
} from "@/lib/video-palette-storyboard-utils";

const WATCH_PAGE_TIMEOUT_MS = 8_000;
const SHEET_TIMEOUT_MS = 8_000;
const MAX_SHEETS_PER_VIDEO = 3;
const MAX_TIMELINE_FRAMES = 90;
const INFLIGHT_MAX_ENTRIES = 50;

const WATCH_PAGE_HEADERS = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
  // Pre-accept the consent interstitial; without it datacenter IPs can be served
  // a consent/bot page instead of the watch page (no ytInitialPlayerResponse).
  Cookie: "CONSENT=YES+1; SOCS=CAI",
};

const SHEET_HEADERS = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
};

type StoryboardContext = {
  durationSec: number;
  spec: StoryboardSpec;
  level: StoryboardLevel;
};

type ResolvedStoryboard = {
  videoId: string;
  durationSec: number;
  frames: PaletteFrame[];
  descriptor: VideoStoryboardDescriptor | null;
};

// Transient only: dedupes concurrent computations for the same video. Nothing
// long-lived lives in process memory — computed data goes to the DB store.
const inflight = new BoundedMap<string, Promise<ResolvedStoryboard>>(INFLIGHT_MAX_ENTRIES);

function emptyResolved(videoId: string): ResolvedStoryboard {
  return { videoId, durationSec: 0, frames: [], descriptor: null };
}

async function fetchWithTimeout(url: string, headers: Record<string, string>, timeoutMs: number): Promise<Response | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers,
      cache: "no-store",
      signal: controller.signal,
    });
    return response.ok ? response : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchSheetBuffer(url: string): Promise<Buffer | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), SHEET_TIMEOUT_MS);
  try {
    const response = await fetch(url, { method: "GET", headers: SHEET_HEADERS, signal: controller.signal });
    if (!response.ok) {
      return null;
    }
    return Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function decodeSheetFrames(sheetBuffer: Buffer): Promise<{
  data: Buffer;
  width: number;
  height: number;
  channels: number;
} | null> {
  try {
    const decoded = await sharp(sheetBuffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    return {
      data: decoded.data,
      width: decoded.info.width,
      height: decoded.info.height,
      channels: decoded.info.channels,
    };
  } catch {
    return null;
  }
}

type StoryboardFetchResult =
  | { status: "ok"; context: StoryboardContext }
  | { status: "none" }
  | { status: "transient" };

/**
 * Fetch the watch page and parse the storyboard spec + chosen level.
 *
 * Distinguishes three outcomes so callers can avoid caching transient
 * failures forever:
 *   - `ok`        — a usable storyboard spec was parsed
 *   - `none`      — YouTube answered cleanly and the video genuinely has no
 *                   storyboard (safe to persist as a negative)
 *   - `transient` — network error, non-OK status, consent/bot interstitial or
 *                   unparseable payload (MUST NOT be persisted)
 */
async function fetchStoryboardContext(videoId: string): Promise<StoryboardFetchResult> {
  const attempts = [
    `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`,
    `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en&bpctr=9999999999&has_verified=1`,
  ];

  for (const url of attempts) {
    const watchResponse = await fetchWithTimeout(url, WATCH_PAGE_HEADERS, WATCH_PAGE_TIMEOUT_MS);
    if (!watchResponse) {
      continue;
    }

    let html: string;
    try {
      html = await watchResponse.text();
    } catch {
      continue;
    }

    const playerResponse = extractPlayerResponseFromHtml(html);
    const fields = readPlayerResponsePaletteFields(playerResponse);
    if (!fields) {
      // No ytInitialPlayerResponse — consent/bot page or markup change.
      continue;
    }
    if (!fields.playable) {
      // Playability not OK (bot check, login wall, …) — transient, not a
      // definitive "this video has no storyboard".
      continue;
    }
    if (!fields.storyboardSpec) {
      // Playable response with no storyboard: a genuine negative.
      return { status: "none" };
    }

    const spec = parseStoryboardSpec(fields.storyboardSpec);
    if (!spec) {
      return { status: "none" };
    }

    const level = selectStoryboardLevel(spec.levels, fields.durationSec);
    if (!level) {
      return { status: "none" };
    }

    return { status: "ok", context: { durationSec: fields.durationSec, spec, level } };
  }

  return { status: "transient" };
}

type ComputeOutcome = {
  resolved: ResolvedStoryboard;
  /** False when the failure was transient — do not persist a negative row. */
  persist: boolean;
};

async function computeStoryboardData(videoId: string): Promise<ComputeOutcome> {
  const fetchResult = await fetchStoryboardContext(videoId);
  if (fetchResult.status !== "ok") {
    // The watch-page scrape is bot-challenged from datacenter IPs, so on a
    // production host this is where most videos land. Fall back to YouTube's
    // public auto stills + Data API duration so the plasma backdrop still has
    // a (coarser) playback-reactive palette. Rows persisted from this fallback
    // carry no storyboard descriptor, so the store re-checks them after its
    // negative TTL — a transient failure never locks a video out forever.
    const fallback = await computeStillPaletteFallback(videoId);
    if (fallback.frames.length) {
      return {
        resolved: {
          videoId,
          durationSec: fallback.durationSec,
          frames: fallback.frames,
          descriptor: null,
        },
        persist: true,
      };
    }
    return {
      resolved: emptyResolved(videoId),
      persist: fetchResult.status === "none",
    };
  }
  const { context } = fetchResult;

  const { durationSec, spec, level } = context;

  const descriptor: VideoStoryboardDescriptor = {
    videoId,
    durationSec,
    width: level.width,
    height: level.height,
    cols: level.cols,
    rows: level.rows,
    intervalMs: level.intervalMs,
    frameCount: level.frameCount,
    sheetUrlTemplate: buildStoryboardSheetUrlTemplate(spec, level),
  };

  const sheetIndexes = planSheetIndexes(level, MAX_SHEETS_PER_VIDEO);
  const tilesPerSheet = Math.max(1, level.cols * level.rows);
  const sheetUrls = sheetIndexes.map((sheetIndex) => ({
    sheetIndex,
    url: buildStoryboardSheetUrl(spec, level, sheetIndex),
  }));

  const sheetBuffers = await Promise.all(sheetUrls.map(({ url }) => fetchSheetBuffer(url)));
  const frames: PaletteFrame[] = [];

  for (let i = 0; i < sheetUrls.length; i += 1) {
    const buffer = sheetBuffers[i];
    if (!buffer) {
      continue;
    }
    const decoded = await decodeSheetFrames(buffer);
    if (!decoded) {
      continue;
    }

    const { sheetIndex } = sheetUrls[i];
    for (let localIndex = 0; localIndex < tilesPerSheet; localIndex += 1) {
      const frameIndex = sheetIndex * tilesPerSheet + localIndex;
      if (frameIndex >= level.frameCount) {
        break;
      }
      const timeSec = (frameIndex * level.intervalMs) / 1000;
      if (durationSec > 0 && timeSec > durationSec) {
        break;
      }
      const col = localIndex % level.cols;
      const row = Math.floor(localIndex / level.cols);
      const colors = extractDominantColors(
        decoded.data,
        decoded.width,
        decoded.height,
        decoded.channels,
        { left: col * level.width, top: row * level.height, width: level.width, height: level.height },
      );
      if (!colors || !colors.length) {
        continue;
      }
      frames.push({ t: Math.round(timeSec * 1000) / 1000, colors: colors as PaletteColor[] });
    }
  }

  frames.sort((a, b) => a.t - b.t);

  return {
    resolved: {
      videoId,
      durationSec,
      frames: thinPaletteFrames(frames, MAX_TIMELINE_FRAMES),
      descriptor,
    },
    persist: true,
  };
}

function rowToResolved(row: StoredStoryboardRow): ResolvedStoryboard {
  return {
    videoId: row.videoId,
    durationSec: row.durationSec,
    frames: row.frames,
    descriptor: row.descriptor,
  };
}

/**
 * Resolve both storyboard-derived values for a video id.
 *
 * Order: permanent DB row → in-flight computation join → compute + persist.
 * Never rejects: failures resolve to an empty result (callers fall back to
 * the thumbnail backdrop / plain seek pill).
 */
async function resolveStoryboard(videoId: string): Promise<ResolvedStoryboard> {
  const storedRow = await readStoredStoryboardRow(videoId).catch(() => null);
  if (storedRow) {
    return rowToResolved(storedRow);
  }

  const pending = inflight.get(videoId);
  if (pending) {
    return pending;
  }

  const task = computeStoryboardData(videoId)
    .then(async (outcome) => {
      if (outcome.persist) {
        await writeStoredStoryboardRow({
          videoId,
          durationSec: outcome.resolved.durationSec,
          frames: outcome.resolved.frames,
          descriptor: outcome.resolved.descriptor,
        });
      }
      return outcome.resolved;
    })
    .catch(() => emptyResolved(videoId))
    .finally(() => {
      inflight.delete(videoId);
    });

  inflight.set(videoId, task);
  return task;
}

/**
 * Fetch the storyboard-based palette timeline for a video id. Resolves to an
 * empty timeline (never rejects) when YouTube is unreachable, the video has no
 * storyboard, or the sheets cannot be decoded.
 */
export async function fetchVideoPaletteTimeline(videoId: string): Promise<VideoPaletteTimeline> {
  const resolved = await resolveStoryboard(videoId);
  return timelineFromRow({
    videoId: resolved.videoId,
    durationSec: resolved.durationSec,
    frames: resolved.frames,
    descriptor: resolved.descriptor,
    computedAtMs: 0,
  });
}

/**
 * Fetch a compact storyboard descriptor for the seek-bar scrub preview.
 * Returns `null` when no storyboard is available for the video.
 */
export async function fetchVideoStoryboardDescriptor(
  videoId: string,
): Promise<VideoStoryboardDescriptor | null> {
  const resolved = await resolveStoryboard(videoId);
  return resolved.descriptor;
}

/** Test/administrative helper — clears the transient in-flight map. */
export function clearVideoPaletteCache() {
  inflight.clear();
}
