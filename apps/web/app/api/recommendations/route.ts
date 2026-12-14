import { NextRequest, NextResponse } from "next/server";

import { handleRouteError } from "@/lib/api-error";
import { getOptionalApiAuth } from "@/lib/auth-request";
import { clamp } from "@/lib/number-utils";
import { getForYouRecommendations } from "@/lib/recommendations";
import { noteBenignActivity } from "@/lib/trust";

/**
 * GET /api/recommendations?limit=40&genres=["doom metal","thrash metal"]
 *
 * Returns taste-grounded "For You" recommendations. For signed-in users, taste
 * is resolved server-side from user_player_preferences and favourites; guests
 * may pass their localStorage genre preferences via the `genres` query param.
 */
export async function GET(request: NextRequest) {
  noteBenignActivity(request);

  try {
    const authResult = await getOptionalApiAuth(request);
    const limit = clamp(
      Number.parseInt(request.nextUrl.searchParams.get("limit") ?? "40", 10) || 40,
      1,
      100,
    );

    let preferredGenres: string[] | undefined;
    const genresParam = request.nextUrl.searchParams.get("genres");
    if (genresParam) {
      try {
        const parsed: unknown = JSON.parse(genresParam);
        if (Array.isArray(parsed)) {
          preferredGenres = parsed.filter(
            (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
          );
        }
      } catch {
        preferredGenres = undefined;
      }
    }

    const { recommendations, tasteGenres } = await getForYouRecommendations({
      isAuthenticated: Boolean(authResult?.userId),
      userId: authResult?.userId ?? undefined,
      preferredGenres,
      limit,
    });

    return NextResponse.json({ recommendations, tasteGenres });
  } catch (error) {
    return handleRouteError(error, "recommendations");
  }
}
