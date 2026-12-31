/**
 * Server-side auto-still palette fallback.
 *
 * The storyboard path needs the YouTube watch page, which is bot-challenged
 * from datacenter IPs — on production hosts the scrape often returns nothing,
 * leaving the palette timeline empty and the plasma backdrop stuck on the
 * thumbnail fallback. YouTube still serves the public, CORS-open auto stills
 * (`i.ytimg.com/vi/<id>/hq1.jpg|hq2.jpg|hq3.jpg`) from any IP, and the Data
 * API reports the video's duration (`videos.list?part=contentDetails`).
 * Together they produce a coarse but playback-reactive palette timeline.
 */

import sharp from "sharp";

import { recordExternalApiUsage } from "@/lib/api-usage-telemetry";
import type { PaletteColor, PaletteFrame } from "@/lib/ambient-plasma";
import { YOUTUBE_DATA_API_KEY } from "@/lib/video-ingestion-constants";
import {
  buildStillPaletteFrames,
  parseIso8601DurationSeconds,
  STILL_PALETTE_ANCHORS,
  type StillPaletteSample,
} from "@/lib/video-palette-stills";
import { extractDominantColors } from "@/lib/video-palette-storyboard-utils";

const DURATION_TIMEOUT_MS = 6_000;
const STILL_TIMEOUT_MS = 6_000;

const STILL_HEADERS = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
};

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

/**
 * Look up the video's runtime via the YouTube Data API (`contentDetails`,
 * 1 quota unit). Returns 0 when the key is absent or the call fails — the
 * fallback timeline then spaces its anchors instead of placing them.
 */
export async function fetchVideoDurationSeconds(videoId: string): Promise<number> {
  if (!YOUTUBE_DATA_API_KEY) {
    return 0;
  }

  const url = new URL("https://www.googleapis.com/youtube/v3/videos");
  url.searchParams.set("part", "contentDetails");
  url.searchParams.set("id", videoId);
  url.searchParams.set("key", YOUTUBE_DATA_API_KEY);

  const response = await fetchWithTimeout(url.toString(), { "User-Agent": "YehThatRocks/1.0" }, DURATION_TIMEOUT_MS);
  if (!response) {
    void recordExternalApiUsage({
      provider: "youtube",
      endpoint: "videos.list",
      units: 1,
      success: false,
      statusCode: null,
      note: "palette-fallback-duration",
    });
    return 0;
  }

  try {
    const payload = (await response.json()) as {
      items?: Array<{ contentDetails?: { duration?: unknown } }>;
    };
    const duration = parseIso8601DurationSeconds(payload?.items?.[0]?.contentDetails?.duration);
    void recordExternalApiUsage({
      provider: "youtube",
      endpoint: "videos.list",
      units: 1,
      success: true,
      statusCode: response.status,
      note: "palette-fallback-duration",
    });
    return duration;
  } catch {
    return 0;
  }
}

/** Decode one auto still and return its dominant colours (or null). */
export async function fetchStillDominantColors(videoId: string, stillName: string): Promise<PaletteColor[] | null> {
  const url = `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/${stillName}.jpg`;
  const response = await fetchWithTimeout(url, STILL_HEADERS, STILL_TIMEOUT_MS);
  if (!response) {
    return null;
  }

  try {
    const buffer = Buffer.from(await response.arrayBuffer());
    const decoded = await sharp(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const colors = extractDominantColors(
      decoded.data,
      decoded.info.width,
      decoded.info.height,
      decoded.info.channels,
      { left: 0, top: 0, width: decoded.info.width, height: decoded.info.height },
    );
    return colors && colors.length ? (colors as PaletteColor[]) : null;
  } catch {
    return null;
  }
}

export type StillFallbackResult = {
  durationSec: number;
  frames: PaletteFrame[];
};

/**
 * Build a palette timeline from YouTube's auto stills + Data API duration.
 * Never rejects: returns `{ durationSec: 0, frames: [] }` when nothing usable
 * could be fetched.
 */
export async function computeStillPaletteFallback(videoId: string): Promise<StillFallbackResult> {
  const [durationSec, ...stillColors] = await Promise.all([
    fetchVideoDurationSeconds(videoId),
    ...STILL_PALETTE_ANCHORS.map((anchor) => fetchStillDominantColors(videoId, anchor.name)),
  ]);

  const samples: StillPaletteSample[] = [];
  STILL_PALETTE_ANCHORS.forEach((anchor, index) => {
    const colors = stillColors[index];
    if (colors) {
      samples.push({ fraction: anchor.fraction, colors });
    }
  });

  return { durationSec, frames: buildStillPaletteFrames(durationSec, samples) };
}
