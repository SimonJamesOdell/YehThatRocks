/**
 * Deterministic "For You" recommendation ranking (T2-2, first version).
 *
 * Pure ranking logic kept separate from the data layer so it can be unit-tested
 * without a database. The data layer (favourites, watch history, hidden videos,
 * genre preferences) is resolved by the caller and passed in as plain inputs.
 *
 * Ranking signal (in priority order):
 *   1. Taste match — candidate genre ∈ the user's preferred genres (or, when no
 *      explicit preference exists, genres inferred from their favourites).
 *   2. Favourite count — the community's existing quality signal.
 *   3. Video id — deterministic tie-break.
 */

import type { VideoRecord } from "@/lib/catalog";

export type RecommendationCandidate = VideoRecord;

export type ForYouRecommendation = RecommendationCandidate & {
  /** One-line explanation surfaced alongside the recommendation. */
  reason: string;
};

export type ForYouRankingInput = {
  candidates: RecommendationCandidate[];
  /** Genre labels the user explicitly selected (any casing). */
  preferredGenres?: string[];
  /** Genre labels inferred from the user's favourites (fallback when no explicit preference). */
  favouriteGenres?: string[];
  /** Video ids to exclude (seen + hidden + already favourited). */
  excludedIds?: ReadonlySet<string>;
  /** Maximum number of recommendations to return. Defaults to 20. */
  limit?: number;
};

export const FOR_YOU_DEFAULT_LIMIT = 20;
export const FOR_YOU_COMMUNITY_REASON = "Community favourite";

function normalizeGenre(genre: string | undefined | null): string {
  return (genre ?? "").trim().toLowerCase();
}

function normalizeGenreList(genres: string[] | undefined): string[] {
  if (!genres) {
    return [];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const genre of genres) {
    const value = normalizeGenre(genre);
    if (value.length === 0 || seen.has(value)) {
      continue;
    }
    seen.add(value);
    normalized.push(value);
  }
  return normalized;
}

function isInTaste(
  candidate: RecommendationCandidate,
  genreSet: ReadonlySet<string>,
): boolean {
  return genreSet.has(normalizeGenre(candidate.genre));
}

function compareCandidates(
  a: RecommendationCandidate,
  b: RecommendationCandidate,
  hasTaste: boolean,
  genreSet: ReadonlySet<string>,
): number {
  if (hasTaste) {
    const aInTaste = isInTaste(a, genreSet);
    const bInTaste = isInTaste(b, genreSet);
    if (aInTaste !== bInTaste) {
      return aInTaste ? -1 : 1;
    }
  }

  if (b.favourited !== a.favourited) {
    return b.favourited - a.favourited;
  }

  return a.id.localeCompare(b.id);
}

function buildReason(
  candidate: RecommendationCandidate,
  hasTaste: boolean,
  genreSet: ReadonlySet<string>,
): string {
  if (hasTaste && isInTaste(candidate, genreSet)) {
    return `Because you like ${candidate.genre}`;
  }
  return FOR_YOU_COMMUNITY_REASON;
}

/**
 * Rank candidate videos into a taste-grounded recommendation list.
 *
 * With taste genres available, in-taste videos rank ahead of everything else
 * (ordered by favourite count); without them, the list degrades gracefully to a
 * pure popularity ranking, so the surface never fails to return content.
 */
export function rankForYouRecommendations(
  input: ForYouRankingInput,
): ForYouRecommendation[] {
  const preferredGenres = normalizeGenreList(input.preferredGenres);
  const favouriteGenres = normalizeGenreList(input.favouriteGenres);
  const effectiveGenres = preferredGenres.length > 0 ? preferredGenres : favouriteGenres;
  const genreSet = new Set(effectiveGenres);
  const hasTaste = genreSet.size > 0;
  const excludedIds = input.excludedIds ?? new Set<string>();
  const limit = typeof input.limit === "number" && input.limit > 0
    ? Math.floor(input.limit)
    : FOR_YOU_DEFAULT_LIMIT;

  return input.candidates
    .filter((candidate) => Boolean(candidate.id) && !excludedIds.has(candidate.id))
    .slice()
    .sort((a, b) => compareCandidates(a, b, hasTaste, genreSet))
    .slice(0, limit)
    .map((candidate) => ({
      ...candidate,
      reason: buildReason(candidate, hasTaste, genreSet),
    }));
}
