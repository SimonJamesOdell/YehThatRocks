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

/** Fetch the watch page and parse the storyboard spec + chosen level. */
async function fetchStoryboardContext(videoId: string): Promise<StoryboardContext | null> {
  const watchResponse = await fetchWithTimeout(
    `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`,
    WATCH_PAGE_HEADERS,
    WATCH_PAGE_TIMEOUT_MS,
  );
  if (!watchResponse) {
    return null;
  }

  let html: string;
  try {
    html = await watchResponse.text();
  } catch {
    return null;
  }

  const playerResponse = extractPlayerResponseFromHtml(html);
  const fields = readPlayerResponsePaletteFields(playerResponse);
  if (!fields || !fields.playable || !fields.storyboardSpec) {
    return null;
  }

  const spec = parseStoryboardSpec(fields.storyboardSpec);
  if (!spec) {
    return null;
  }

  const level = selectStoryboardLevel(spec.levels, fields.durationSec);
  if (!level) {
    return null;
  }

  return { durationSec: fields.durationSec, spec, level };
}

async function computeStoryboardData(videoId: string): Promise<ResolvedStoryboard> {
  const context = await fetchStoryboardContext(videoId);
  if (!context) {
    return emptyResolved(videoId);
  }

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
    videoId,
    durationSec,
    frames: thinPaletteFrames(frames, MAX_TIMELINE_FRAMES),
    descriptor,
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
    .then(async (resolved) => {
      // Persist positives and negatives alike so we never re-fetch a video.
      await writeStoredStoryboardRow({
        videoId,
        durationSec: resolved.durationSec,
        frames: resolved.frames,
        descriptor: resolved.descriptor,
      });
      return resolved;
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
