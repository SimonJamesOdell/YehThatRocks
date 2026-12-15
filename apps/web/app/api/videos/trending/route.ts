import { NextRequest, NextResponse } from "next/server";

import { handleRouteError } from "@/lib/api-error";
import { getOptionalApiAuth } from "@/lib/auth-request";
import { filterHiddenVideos } from "@/lib/catalog-data";
import { clamp } from "@/lib/number-utils";
import { getTrendingVideos } from "@/lib/trending";
import { noteBenignActivity } from "@/lib/trust";

/**
 * GET /api/videos/trending?count=40
 *
 * Returns the videos the community favourited most in the last 7 days.
 */
export async function GET(request: NextRequest) {
  noteBenignActivity(request);

  try {
    const count = clamp(
      Number.parseInt(request.nextUrl.searchParams.get("count") ?? "40", 10) || 40,
      1,
      100,
    );

    let videos = await getTrendingVideos(count);

    const authResult = await getOptionalApiAuth(request);
    if (authResult?.userId) {
      videos = await filterHiddenVideos(videos, authResult.userId);
    }

    return NextResponse.json({ videos });
  } catch (error) {
    return handleRouteError(error, "trending");
  }
}
