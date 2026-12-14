/**
 * "For You" recommendation data layer (T2-2).
 *
 * Resolves a user's taste signals and candidate pool, then delegates the
 * ranking to the pure `rankForYouRecommendations` function. Signal sources:
 *
 * - Preferred genres — the user's explicit `autoplayGenreFilters`
 *   (`user_player_preferences`), or client-supplied genres for guests.
 * - Favourite genres — inferred from the user's favourited videos, used as a
 *   fallback when no explicit preference is set.
 * - Exclusions — already-favourited, hidden, and seen (watch history) videos,
 *   so the surface stays fresh.
 * - Candidate pool — the community's top-favourited videos (cached).
 */

import type { VideoRecord } from "@/lib/catalog";
import { getFavouriteVideos, fetchFavouriteVideoIds } from "@/lib/catalog-data-favourites";
import { getHiddenVideoIdsForUser } from "@/lib/catalog-data-hidden";
import { getSeenVideoIdsForUser } from "@/lib/catalog-data-history";
import { getPlayerPreferencesForUser } from "@/lib/player-preference-data";
import {
  FOR_YOU_DEFAULT_LIMIT,
  rankForYouRecommendations,
  type ForYouRecommendation,
} from "@/lib/recommendation-ranking";
import { getTopVideosFast, warmTopVideos } from "@/lib/top-videos-cache";

const RECOMMENDATION_CANDIDATE_POOL_SIZE = 300;
const RECOMMENDATION_POOL_WAIT_MS = 2_000;

export type ForYouRecommendationResult = {
  recommendations: ForYouRecommendation[];
  /** Effective taste genres used for ranking (empty when no taste signal). */
  tasteGenres: string[];
};

export type ForYouContext = {
  isAuthenticated: boolean;
  userId?: number;
  /** Client-supplied genre preferences (used for anonymous users). */
  preferredGenres?: string[];
  limit?: number;
};

export async function getForYouRecommendations(
  context: ForYouContext,
): Promise<ForYouRecommendationResult> {
  const limit = typeof context.limit === "number" && context.limit > 0
    ? Math.floor(context.limit)
    : FOR_YOU_DEFAULT_LIMIT;

  warmTopVideos(RECOMMENDATION_CANDIDATE_POOL_SIZE);
  const candidates = await getTopVideosFast(RECOMMENDATION_CANDIDATE_POOL_SIZE, RECOMMENDATION_POOL_WAIT_MS);

  let preferredGenres = context.preferredGenres ?? [];
  let favouriteGenres: string[] = [];
  const excludedIds = new Set<string>();

  if (context.isAuthenticated && context.userId) {
    const [prefs, favourites, favouriteIds, hiddenIds, seenIds] = await Promise.all([
      getPlayerPreferencesForUser({ userId: context.userId }),
      getFavouriteVideos(context.userId),
      fetchFavouriteVideoIds(context.userId),
      getHiddenVideoIdsForUser(context.userId),
      getSeenVideoIdsForUser(context.userId),
    ]);

    if (prefs.autoplayGenreFilters.length > 0) {
      preferredGenres = prefs.autoplayGenreFilters;
    }

    favouriteGenres = [...new Set(
      favourites
        .map((video) => video.genre?.trim() ?? "")
        .filter((genre) => genre.length > 0),
    )];

    for (const id of favouriteIds) excludedIds.add(id);
    for (const id of hiddenIds) excludedIds.add(id);
    for (const id of seenIds) excludedIds.add(id);
  }

  const recommendations = rankForYouRecommendations({
    candidates,
    preferredGenres,
    favouriteGenres,
    excludedIds,
    limit,
  });

  return {
    recommendations,
    tasteGenres: preferredGenres.length > 0 ? preferredGenres : favouriteGenres,
  };
}

export type { ForYouRecommendation };
