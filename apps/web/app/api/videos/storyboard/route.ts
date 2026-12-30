import { NextRequest, NextResponse } from "next/server";

import { normalizeYouTubeVideoId } from "@/lib/catalog-data-utils";
import { isDecoyVideoId } from "@/lib/decoy-artists";
import { rateLimitOrResponse, rateLimitSharedOrResponse } from "@/lib/rate-limit";
import { noteBenignActivity } from "@/lib/trust";
import { fetchVideoStoryboardDescriptor } from "@/lib/video-palette-server";

/**
 * GET /api/videos/storyboard?v=<videoId>
 *
 * Returns a compact storyboard descriptor for the seek-bar scrub preview:
 * tile size, grid shape, frame interval and a signed sheet URL template with a
 * `$M` placeholder. The client uses it to show the frame at the hovered/dragged
 * position before committing a seek.
 *
 * Returns `null` when the video has no storyboard; the client then keeps its
 * plain time-only scrub indicator.
 */
export async function GET(request: NextRequest) {
  noteBenignActivity(request);

  const ipLimited = rateLimitOrResponse(request, "videos:storyboard", 240, 60 * 1000);
  if (ipLimited) {
    return ipLimited;
  }

  const sharedLimited = rateLimitSharedOrResponse("videos:storyboard", 600, 60 * 1000);
  if (sharedLimited) {
    return sharedLimited;
  }

  const videoId = normalizeYouTubeVideoId(request.nextUrl.searchParams.get("v") ?? "");
  if (!videoId) {
    return NextResponse.json({ error: "Invalid video id" }, { status: 400 });
  }

  if (isDecoyVideoId(videoId)) {
    const response = NextResponse.json(null);
    response.headers.set("Cache-Control", "public, max-age=3600");
    return response;
  }

  let descriptor = null;
  try {
    descriptor = await fetchVideoStoryboardDescriptor(videoId);
  } catch {
    descriptor = null;
  }

  const response = NextResponse.json(descriptor);
  response.headers.set(
    "Cache-Control",
    descriptor
      ? "public, max-age=3600, stale-while-revalidate=86400"
      : "public, max-age=300",
  );
  return response;
}
