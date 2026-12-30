import { NextRequest, NextResponse } from "next/server";

import { normalizeYouTubeVideoId } from "@/lib/catalog-data-utils";
import { isDecoyVideoId } from "@/lib/decoy-artists";
import { rateLimitOrResponse, rateLimitSharedOrResponse } from "@/lib/rate-limit";
import { noteBenignActivity } from "@/lib/trust";
import { fetchVideoPaletteTimeline } from "@/lib/video-palette-server";

/**
 * GET /api/videos/palette?v=<videoId>
 *
 * Returns a compact palette timeline for the video: a list of timestamps, each
 * with up to three dominant colours sampled from YouTube's storyboard frames.
 * The client interpolates this timeline at the current playback position to
 * drive the ambient plasma backdrop.
 *
 * Responses are deterministic per video and cached both server-side (BoundedMap)
 * and at the edge/CDN. When YouTube is unreachable or the video has no
 * storyboard, the route still returns 200 with an empty `frames` array so the
 * client can fall back to the thumbnail backdrop.
 */
export async function GET(request: NextRequest) {
  noteBenignActivity(request);

  const ipLimited = rateLimitOrResponse(request, "videos:palette", 240, 60 * 1000);
  if (ipLimited) {
    return ipLimited;
  }

  const sharedLimited = rateLimitSharedOrResponse("videos:palette", 600, 60 * 1000);
  if (sharedLimited) {
    return sharedLimited;
  }

  const videoId = normalizeYouTubeVideoId(request.nextUrl.searchParams.get("v") ?? "");
  if (!videoId) {
    return NextResponse.json({ error: "Invalid video id" }, { status: 400 });
  }

  // Manufactured decoy IDs are answered synthetically — never forward them to
  // YouTube (which would cost an upstream request per fake ID).
  if (isDecoyVideoId(videoId)) {
    const response = NextResponse.json({ videoId, durationSec: 0, frames: [] });
    response.headers.set("Cache-Control", "public, max-age=3600");
    return response;
  }

  let timeline;
  try {
    timeline = await fetchVideoPaletteTimeline(videoId);
  } catch {
    timeline = { videoId, durationSec: 0, frames: [] };
  }

  const response = NextResponse.json(timeline);
  response.headers.set(
    "Cache-Control",
    timeline.frames.length
      ? "public, max-age=3600, stale-while-revalidate=86400"
      : "public, max-age=300",
  );
  return response;
}
