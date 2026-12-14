/**
 * Shared YouTube thumbnail URL builder.
 *
 * Thumbnails are deterministically derived from the 11-character video id, so
 * surfaces that need an image (ambient backdrop, share cards, grids) don't need
 * a `thumbnail` column on the video record.
 */

export const YOUTUBE_THUMBNAIL_BASE_URL = "https://i.ytimg.com/vi";

export type YouTubeThumbnailFormat = "mqdefault" | "hqdefault" | "maxresdefault";

/**
 * Build a YouTube thumbnail URL for a video id.
 *
 * - `hqdefault` (480×360) always exists for playable videos and returns 404 for
 *   unavailable ones, so it's the safe default for blurred/ambient surfaces.
 * - `mqdefault` returns a generic placeholder (200 OK) even for unavailable
 *   videos — avoid for availability-sensitive surfaces.
 * - `maxresdefault` (1280×720) is larger but is missing for many uploads.
 */
export function buildYouTubeThumbnailUrl(
  videoId: string,
  format: YouTubeThumbnailFormat = "hqdefault",
): string {
  return `${YOUTUBE_THUMBNAIL_BASE_URL}/${encodeURIComponent(videoId)}/${format}.jpg`;
}
