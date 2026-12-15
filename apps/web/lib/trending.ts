/**
 * "Trending this week" data layer (T3-3, weekly community charts).
 *
 * Ranks videos by how many times they were favourited in the last 7 days, so the
 * surface surfaces what the community is into *right now* rather than all-time
 * (which is what Top 100 already covers).
 */

import type { VideoRecord } from "@/lib/catalog";
import { hasVideoGenreColumn } from "@/lib/catalog-data-db";
import { hasDatabaseUrl, mapVideo, type RankedVideoRow } from "@/lib/catalog-data-utils";
import { prisma } from "@/lib/db";

const TRENDING_WINDOW_DAYS = 7;
const TRENDING_DEFAULT_LIMIT = 40;
const TRENDING_MAX_LIMIT = 200;

export async function getTrendingVideos(limit = TRENDING_DEFAULT_LIMIT): Promise<VideoRecord[]> {
  if (!hasDatabaseUrl()) {
    return [];
  }

  const safeLimit = Math.max(1, Math.min(TRENDING_MAX_LIMIT, Math.floor(limit)));
  const hasGenreColumn = await hasVideoGenreColumn();
  const genreSelectExpr = hasGenreColumn
    ? "NULLIF(TRIM(v.genre), '') AS genre,"
    : "NULL AS genre,";

  try {
    const rows = await prisma.$queryRawUnsafe<Array<RankedVideoRow & { recentFavourites: number | bigint }>>(`
      SELECT
        v.videoId,
        v.title,
        COALESCE(NULLIF(TRIM(v.parsedArtist), ''), NULLIF(TRIM(v.channelTitle), ''), NULL) AS channelTitle,
        NULLIF(TRIM(v.parsedArtist), '') AS parsedArtist,
        NULLIF(TRIM(v.parsedTrack), '') AS parsedTrack,
        ${genreSelectExpr}
        COALESCE(v.favourited, 0) AS favourited,
        COALESCE(v.viewCount, 0) AS viewCount,
        v.description,
        COUNT(f.id) AS recentFavourites
      FROM favourites f
      JOIN videos v ON v.videoId = f.videoId
      WHERE f.createdAt >= NOW() - INTERVAL ${TRENDING_WINDOW_DAYS} DAY
        AND v.approved = 1
      GROUP BY v.videoId, v.title, v.channelTitle, v.parsedArtist, v.parsedTrack, v.genre, v.favourited, v.viewCount, v.description
      ORDER BY recentFavourites DESC, v.favourited DESC
      LIMIT ${safeLimit}
    `);

    return rows.length > 0 ? rows.map((row) => mapVideo(row)) : [];
  } catch {
    return [];
  }
}
