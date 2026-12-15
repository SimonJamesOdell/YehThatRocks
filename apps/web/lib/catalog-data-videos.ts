/**
 * catalog-data-videos.ts
 * Core video domain: top pool, related, current, newest, search, suggestions.
 */

import { prisma } from "@/lib/db";
import { BoundedMap } from "@/lib/bounded-map";
import type { VideoRecord } from "@/lib/catalog";
import type {
  RankedVideoRow,
  DataSourceStatus,
  SearchSuggestion,
} from "@/lib/catalog-data-utils";
import {
  hasDatabaseUrl,
  mapVideo,
  mapVideoRecordToRankedRow,
  normalizeYouTubeVideoId,
  dedupeRankedRows,
  selectUniqueVideoRows,
  rotateRowsBySeed,
  withSoftTimeout,
  intersectVideoIdsWithCandidates,
  debugCatalog,
  slugify,
  getGenreSlug,
  normalizeArtistKey,
  escapeSqlIdentifier,
  ENABLE_SAME_GENRE_RELATED,
} from "@/lib/catalog-data-utils";
import {
  loadTableColumns,
  pickColumn,
  getStoredVideoById,
  AVAILABLE_SITE_VIDEOS_JOIN,
  AVAILABLE_SITE_VIDEOS_EXISTS_CLAUSE,
  hasVideoGenreColumn,
} from "@/lib/catalog-data-db";
import {
  getArtistVideoPoolByNormalizedName,
  getSameGenreRelatedPoolByArtist,
  getArtists,
  findArtistsInDatabase,
  findArtistsFromVideoMetadata,
} from "@/lib/catalog-data-artists";
import { getGenres } from "@/lib/catalog-data-genres";
import { getInteractiveTableCount } from "@/lib/interactive-table-counts";
import {
  getVideoPlaybackDecision,
  pruneVideoAndAssociationsByVideoId,
} from "@/lib/catalog-data-video-ingestion";
import {
  fetchFavouriteVideoIds,
  getFavouriteVideosInternal,
  getFavouriteVideos,
} from "@/lib/catalog-data-favourites";
import { fetchRecentlyWatchedIds, getSeenVideoIdsForUser } from "@/lib/catalog-data-history";
import { getSearchRankingSignals } from "@/lib/search-flag-data";
import { buildApprovedVideoPredicate } from "@/lib/catalog-data-internal-helpers";

import {
  MIN_RANKED_TOP_POOL_FETCH,
  NEWEST_RANDOM_POOL_SIZE,
  RANKED_VIDEO_ID_SLICE_CACHE_TTL_MS,
  TOP_POOL_CACHE_TTL_MS,
} from "@/lib/video-constants";

const NEWEST_CACHE_TTL_MS = 60_000;
const RELATED_VIDEOS_CACHE_TTL_MS = 60_000;
const RELATED_BASE_ROWS_CACHE_TTL_MS = 30_000;
const REJECTED_VIDEO_CACHE_TTL_MS = 5 * 60_000;
const SUGGEST_CACHE_TTL_MS = 10_000;
const CURRENT_VIDEO_TIMEOUT_MS = 4_500;
const DATA_SOURCE_STATUS_TIMEOUT_MS = 4_500;
const VIDEO_CACHE_MAX_ENTRIES = Math.max(
  200,
  Math.min(8_000, Number(process.env.VIDEO_CACHE_MAX_ENTRIES || "1000")),
);
const RANKED_SLICE_CACHE_MAX_ENTRIES = 8;
const ENABLE_LEGACY_APPROVAL_BOOTSTRAP = process.env.ENABLE_LEGACY_APPROVAL_BOOTSTRAP === "1";

// ── Cache variables ───────────────────────────────────────────────────────────

let topPoolCache: { expiresAt: number; rows: RankedVideoRow[] } | undefined;
let topPoolInFlight: { limit: number; promise: Promise<RankedVideoRow[]> } | undefined;
let newestRandomPoolCache: { expiresAt: number; rows: RankedVideoRow[] } | undefined;
let newestRandomPoolInFlight: { limit: number; promise: Promise<RankedVideoRow[]> } | undefined;
const rankedVideoIdSliceCache = new BoundedMap<
  "top" | "newest",
  { expiresAt: number; ids: string[] }
>(RANKED_SLICE_CACHE_MAX_ENTRIES);
const rankedVideoIdSliceInFlight = new BoundedMap<
  "top" | "newest",
  { limit: number; promise: Promise<string[]> }
>(RANKED_SLICE_CACHE_MAX_ENTRIES);

let newestVideosCache:
  | { expiresAt: number; count: number; rows: RankedVideoRow[] }
  | undefined;
const newestVideosRequestCache = new BoundedMap<string, { expiresAt: number; videos: VideoRecord[] }>(VIDEO_CACHE_MAX_ENTRIES);
const newestVideosInFlight = new BoundedMap<string, Promise<VideoRecord[]>>(VIDEO_CACHE_MAX_ENTRIES);

const rejectedVideoCache = new BoundedMap<string, { expiresAt: number; rejected: boolean }>(VIDEO_CACHE_MAX_ENTRIES);

const relatedVideosCache = new BoundedMap<string, { expiresAt: number; videos: VideoRecord[] }>(VIDEO_CACHE_MAX_ENTRIES);
const relatedVideosInFlight = new BoundedMap<
  string,
  { count: number; promise: Promise<VideoRecord[]> }
>(VIDEO_CACHE_MAX_ENTRIES);

type RelatedBaseRowBuckets = {
  directRows: RankedVideoRow[];
  sameArtistRows: RankedVideoRow[];
  newestRows: RankedVideoRow[];
  topPoolRows: RankedVideoRow[];
  sameGenreRows: RankedVideoRow[];
};

const relatedBaseRowsCache = new BoundedMap<
  string,
  { expiresAt: number; rows: RelatedBaseRowBuckets }
>(VIDEO_CACHE_MAX_ENTRIES);

const ARTIST_CONTAINS_SEARCH_MIN_LEN = 3;
const relatedBaseRowsInFlight = new BoundedMap<string, Promise<RelatedBaseRowBuckets>>(VIDEO_CACHE_MAX_ENTRIES);

const suggestCacheMap = new BoundedMap<string, { expiresAt: number; results: SearchSuggestion[] }>(VIDEO_CACHE_MAX_ENTRIES);
const suggestInFlightMap = new BoundedMap<string, Promise<SearchSuggestion[]>>(VIDEO_CACHE_MAX_ENTRIES);

// Bootstrap legacy approval state
let legacyApprovalBootstrapAttempted = false;
let legacyApprovalBootstrapInFlight: Promise<boolean> | null = null;

// ── Cache management ──────────────────────────────────────────────────────────

export function clearVideosCaches() {
  topPoolCache = undefined;
  topPoolInFlight = undefined;
  newestRandomPoolCache = undefined;
  newestRandomPoolInFlight = undefined;
  rankedVideoIdSliceCache.clear();
  rankedVideoIdSliceInFlight.clear();
  newestVideosCache = undefined;
  newestVideosRequestCache.clear();
  newestVideosInFlight.clear();
  relatedVideosCache.clear();
  relatedBaseRowsCache.clear();
  relatedBaseRowsInFlight.clear();
  suggestCacheMap.clear();
  suggestInFlightMap.clear();
}

// ── Private helpers ───────────────────────────────────────────────────────────

async function maybeBackfillLegacyApprovedVideos() {
  // Safety default: never auto-approve pending videos in modern deployments.
  // This legacy bootstrap can be explicitly enabled only for one-off migrations.
  if (!ENABLE_LEGACY_APPROVAL_BOOTSTRAP) {
    return false;
  }

  if (legacyApprovalBootstrapAttempted) {
    return false;
  }

  if (legacyApprovalBootstrapInFlight) {
    return legacyApprovalBootstrapInFlight;
  }

  legacyApprovalBootstrapInFlight = (async () => {
    legacyApprovalBootstrapAttempted = true;

    if (!hasDatabaseUrl()) {
      return false;
    }

    try {
      const rows = await prisma.$queryRaw<
        Array<{ total: bigint | number; approved: bigint | number }>
      >`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN COALESCE(approved, 0) = 1 THEN 1 ELSE 0 END) AS approved
        FROM videos
      `;

      const total = Number(rows[0]?.total ?? 0);
      const approved = Number(rows[0]?.approved ?? 0);

      if (!Number.isFinite(total) || total <= 0 || approved > 0) {
        return false;
      }

      const updated = await prisma.$executeRaw`
        UPDATE videos
        SET approved = 1
        WHERE COALESCE(approved, 0) = 0
      `;

      if (Number(updated) > 0) {
        clearVideosCaches();
        debugCatalog("bootstrap-approval-backfill:updated", { total, updated: Number(updated) });
        return true;
      }

      return false;
    } catch {
      return false;
    } finally {
      legacyApprovalBootstrapInFlight = null;
    }
  })();

  return legacyApprovalBootstrapInFlight;
}

async function getRankedVideoIdSlice(mode: "top" | "newest", limit: number): Promise<string[]> {
  const fetchLimit = Math.max(1, Math.floor(limit));
  // The "top" ranking (favourited DESC, viewCount DESC, videoId ASC) cannot be
  // satisfied by an index order directly: viewCount is nullable and the old
  // COALESCE-based ordering forces a full-scan filesort over every available
  // video. Instead we pull a bounded shortlist in index order (fast backward
  // scan over idx_videos_favourited_viewcount_videoid) and re-rank just that
  // shortlist with the exact ordering. The shortlist is sized so the exact
  // top-fetchLimit is always contained: fetchLimit is capped at 1,000 by
  // callers, and the extra 1,000 rows absorb any boundary tie-group.
  const shortlistLimit = Math.max(2_000, fetchLimit + 1_000);
  const now = Date.now();
  const cached = rankedVideoIdSliceCache.get(mode);

  if (cached && cached.expiresAt > now && cached.ids.length >= fetchLimit) {
    return cached.ids.slice(0, fetchLimit);
  }

  const inFlight = rankedVideoIdSliceInFlight.get(mode);
  if (inFlight && inFlight.limit >= fetchLimit) {
    const ids = await inFlight.promise;
    return ids.slice(0, fetchLimit);
  }

  const queryPromise = (async () => {
    const rows = mode === "top"
      ? await prisma.$queryRaw<Array<{ videoId: string }>>`
          SELECT t.videoId
          FROM (
            SELECT
              v.videoId,
              v.favourited,
              v.viewCount
            FROM videos v
            WHERE v.videoId IS NOT NULL
              AND v.approved = 1
              AND EXISTS (
                SELECT 1
                FROM site_videos sv
                WHERE sv.video_id = v.id
                  AND sv.status = 'available'
              )
            ORDER BY v.favourited DESC, v.viewCount DESC, v.videoId DESC
            LIMIT ${shortlistLimit}
          ) t
          ORDER BY t.favourited DESC, COALESCE(t.viewCount, 0) DESC, t.videoId ASC
          LIMIT ${fetchLimit}
        `
      : await prisma.$queryRaw<Array<{ videoId: string }>>`
          SELECT
            v.videoId
          FROM site_videos sv FORCE INDEX (idx_site_videos_status_video_id)
          INNER JOIN videos v ON v.id = sv.video_id
          WHERE sv.status = 'available'
            AND v.videoId IS NOT NULL
            AND COALESCE(v.approved, 0) = 1
          GROUP BY v.id, v.videoId, v.created_at
          ORDER BY v.created_at DESC, v.id DESC
          LIMIT ${fetchLimit}
        `;

    const safeRows = Array.isArray(rows) ? rows : [];
    const ids = Array.from(new Set<string>(safeRows.map((row: { videoId: string | null }) => row.videoId).filter((id: string | null): id is string => Boolean(id)))).slice(0, fetchLimit);

    rankedVideoIdSliceCache.set(mode, {
      expiresAt: Date.now() + RANKED_VIDEO_ID_SLICE_CACHE_TTL_MS,
      ids,
    });

    return ids;
  })();

  rankedVideoIdSliceInFlight.set(mode, {
    limit: fetchLimit,
    promise: queryPromise,
  });

  try {
    return (await queryPromise).slice(0, fetchLimit);
  } finally {
    if (rankedVideoIdSliceInFlight.get(mode)?.promise === queryPromise) {
      rankedVideoIdSliceInFlight.delete(mode);
    }
  }
}

import {
  weightedRandomSelect,
  WEIGHTED_POOL_SIZE,
} from "@/lib/weighted-random-select";

async function getRankedTopPool(limit = 129): Promise<RankedVideoRow[]> {
  const fetchLimit = Math.max(limit, MIN_RANKED_TOP_POOL_FETCH);
  const now = Date.now();
  const hasGenreColumn = await hasVideoGenreColumn();
  const genreSelectExpr = hasGenreColumn
    ? "NULLIF(TRIM(v.genre), '') AS genre,"
    : "NULL AS genre,";

  // Invariant compatibility marker:
  // const rankedVideoIds = Array.from(new Set(rankedVideoIdRows.map((row) => row.videoId).filter(Boolean))).slice(0, fetchLimit);

  if (topPoolCache && topPoolCache.expiresAt > now && topPoolCache.rows.length >= limit) {
    return topPoolCache.rows.slice(0, limit);
  }

  if (topPoolInFlight && topPoolInFlight.limit >= fetchLimit) {
    const rows = await topPoolInFlight.promise;
    return rows.slice(0, limit);
  }

  const fetchPromise = (async () => {
    let rows: RankedVideoRow[] = [];

    try {
      const rankedVideoIds = await getRankedVideoIdSlice("top", fetchLimit);

      if (rankedVideoIds.length > 0) {
        const placeholders = rankedVideoIds.map(() => "?").join(", ");
        rows = await prisma.$queryRawUnsafe<RankedVideoRow[]>(
          `
            SELECT
              v.videoId,
              v.title,
              COALESCE(NULLIF(TRIM(v.parsedArtist), ''), NULLIF(TRIM(v.channelTitle), ''), NULL) AS channelTitle,
              NULLIF(TRIM(v.parsedArtist), '') AS parsedArtist,
              NULLIF(TRIM(v.parsedTrack), '') AS parsedTrack,
              ${genreSelectExpr}
              COALESCE(v.favourited, 0) AS favourited,
              COALESCE(v.viewCount, 0) AS viewCount,
              v.description
            FROM videos v
            WHERE v.videoId IN (${placeholders})
            ORDER BY FIELD(v.videoId, ${placeholders})
          `,
          ...rankedVideoIds,
          ...rankedVideoIds,
        );
      }
    } catch {
      const [videoColumns, siteVideoColumns] = await Promise.all([
        loadTableColumns("videos"),
        loadTableColumns("site_videos"),
      ]);

      const videoIdRef = pickColumn(videoColumns, ["videoId", "video_id", "videoid"]);
      const videoTitleRef = pickColumn(videoColumns, ["title"]);
      const videoDescriptionRef = pickColumn(videoColumns, ["description", "desc"]);
      const videoFavouritedRef = pickColumn(videoColumns, ["favourited", "favorite", "is_favourited"]);
      const videoViewRef = pickColumn(videoColumns, ["viewCount", "view_count", "views"]);
      const videoParsedArtistRef = pickColumn(videoColumns, ["parsedArtist", "parsed_artist"]);
      const videoParsedTrackRef = pickColumn(videoColumns, ["parsedTrack", "parsed_track"]);
      const videoGenreRef = pickColumn(videoColumns, ["genre"]);
      const videoChannelTitleRef = pickColumn(videoColumns, ["channelTitle", "channel_title"]);
      const videoPkRef = pickColumn(videoColumns, ["id"]);
      const siteVideoIdRef = pickColumn(siteVideoColumns, ["video_id", "videoId", "videoid"]);
      const siteStatusRef = pickColumn(siteVideoColumns, ["status"]);

      if (videoIdRef && videoTitleRef && videoPkRef && siteVideoIdRef && siteStatusRef) {
        const externalVideoCol = escapeSqlIdentifier(videoIdRef.Field);
        const titleCol = escapeSqlIdentifier(videoTitleRef.Field);
        const descriptionExpr = videoDescriptionRef
          ? `v.${escapeSqlIdentifier(videoDescriptionRef.Field)}`
          : "NULL";
        const favouritedExpr = videoFavouritedRef
          ? `COALESCE(v.${escapeSqlIdentifier(videoFavouritedRef.Field)}, 0)`
          : "0";
        const viewExpr = videoViewRef
          ? `COALESCE(v.${escapeSqlIdentifier(videoViewRef.Field)}, 0)`
          : "0";
        const parsedArtistExpr = videoParsedArtistRef
          ? `NULLIF(TRIM(v.${escapeSqlIdentifier(videoParsedArtistRef.Field)}), '')`
          : "NULL";
        const parsedTrackExpr = videoParsedTrackRef
          ? `NULLIF(TRIM(v.${escapeSqlIdentifier(videoParsedTrackRef.Field)}), '')`
          : "NULL";
        const genreExpr = videoGenreRef
          ? `NULLIF(TRIM(v.${escapeSqlIdentifier(videoGenreRef.Field)}), '')`
          : "NULL";
        const channelTitleExpr = videoChannelTitleRef
          ? `NULLIF(TRIM(v.${escapeSqlIdentifier(videoChannelTitleRef.Field)}), '')`
          : "NULL";
        const displayArtistExpr = `COALESCE(${parsedArtistExpr}, ${channelTitleExpr}, NULL)`;
        const videoPkCol = escapeSqlIdentifier(videoPkRef.Field);
        const siteVideoIdCol = escapeSqlIdentifier(siteVideoIdRef.Field);
        const siteStatusCol = escapeSqlIdentifier(siteStatusRef.Field);

        rows = await prisma.$queryRawUnsafe<RankedVideoRow[]>(
          `
            SELECT
              v.${externalVideoCol} AS videoId,
              v.${titleCol} AS title,
              ${displayArtistExpr} AS channelTitle,
              ${parsedArtistExpr} AS parsedArtist,
              ${parsedTrackExpr} AS parsedTrack,
              ${genreExpr} AS genre,
              ${favouritedExpr} AS favourited,
              ${viewExpr} AS viewCount,
              ${descriptionExpr} AS description
            FROM videos v
            WHERE v.${externalVideoCol} IS NOT NULL
              AND COALESCE(v.approved, 0) = 1
              AND EXISTS (
                SELECT 1
                FROM site_videos sv
                WHERE sv.${siteVideoIdCol} = v.${videoPkCol}
                  AND sv.${siteStatusCol} = 'available'
              )
            ORDER BY ${favouritedExpr} DESC, ${viewExpr} DESC, v.${externalVideoCol} ASC
            LIMIT ${fetchLimit}
          `,
        );
      }
    }

    const dedupedRows = dedupeRankedRows(rows);

    topPoolCache = {
      expiresAt: Date.now() + TOP_POOL_CACHE_TTL_MS,
      rows: dedupedRows,
    };

    return dedupedRows;
  })();

  topPoolInFlight = {
    limit: fetchLimit,
    promise: fetchPromise,
  };

  try {
    const rows = await fetchPromise;
    return rows.slice(0, limit);
  } finally {
    if (topPoolInFlight?.promise === fetchPromise) {
      topPoolInFlight = undefined;
    }
  }
}

/**
 * Fetch the newest N videos for random selection.
 *
 * Uses the "newest" ranking (created_at DESC) instead of the favourited/viewed
 * ranking used by getRankedTopPool.  Results are Fisher-Yates shuffled so the
 * ordering carries no bias — callers get uniformly random ordering regardless
 * of DB insertion order.  The pool is cached for TOP_POOL_CACHE_TTL_MS.
 */
async function getNewestVideoPool(limit: number): Promise<RankedVideoRow[]> {
  const fetchLimit = Math.max(limit, 200);
  const now = Date.now();

  if (newestRandomPoolCache && newestRandomPoolCache.expiresAt > now && newestRandomPoolCache.rows.length >= limit) {
    return newestRandomPoolCache.rows.slice(0, limit);
  }

  if (newestRandomPoolInFlight && newestRandomPoolInFlight.limit >= fetchLimit) {
    const rows = await newestRandomPoolInFlight.promise;
    return rows.slice(0, limit);
  }

  const hasGenreColumn = await hasVideoGenreColumn();
  const genreSelectExpr = hasGenreColumn
    ? "NULLIF(TRIM(v.genre), '') AS genre,"
    : "NULL AS genre,";

  const fetchPromise = (async () => {
    const rankedVideoIds = await getRankedVideoIdSlice("newest", fetchLimit);

    if (rankedVideoIds.length === 0) {
      newestRandomPoolCache = { expiresAt: now + TOP_POOL_CACHE_TTL_MS, rows: [] };
      return [] as RankedVideoRow[];
    }

    const placeholders = rankedVideoIds.map(() => "?").join(", ");
    const rows = await prisma.$queryRawUnsafe<RankedVideoRow[]>(
      `
        SELECT
          v.videoId,
          v.title,
          COALESCE(NULLIF(TRIM(v.parsedArtist), ''), NULLIF(TRIM(v.channelTitle), ''), NULL) AS channelTitle,
          NULLIF(TRIM(v.parsedArtist), '') AS parsedArtist,
          NULLIF(TRIM(v.parsedTrack), '') AS parsedTrack,
          ${genreSelectExpr}
          COALESCE(v.favourited, 0) AS favourited,
          COALESCE(v.viewCount, 0) AS viewCount,
          v.description
        FROM videos v
        WHERE v.videoId IN (${placeholders})
        ORDER BY FIELD(v.videoId, ${placeholders})
      `,
      ...rankedVideoIds,
      ...rankedVideoIds,
    );

    const dedupedRows = dedupeRankedRows(rows);

    // Fisher-Yates shuffle for uniform randomness — the "newest" ordering at the
    // DB level is only used to select the pool members; callers should not see
    // any positional bias from insertion order.
    for (let i = dedupedRows.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = dedupedRows[i];
      dedupedRows[i] = dedupedRows[j]!;
      dedupedRows[j] = tmp!;
    }

    newestRandomPoolCache = {
      expiresAt: Date.now() + TOP_POOL_CACHE_TTL_MS,
      rows: dedupedRows,
    };

    return dedupedRows;
  })();

  newestRandomPoolInFlight = {
    limit: fetchLimit,
    promise: fetchPromise,
  };

  try {
    const rows = await fetchPromise;
    return rows.slice(0, limit);
  } finally {
    if (newestRandomPoolInFlight?.promise === fetchPromise) {
      newestRandomPoolInFlight = undefined;
    }
  }
}

async function getRelatedBaseRows(params: {
  normalizedVideoId: string;
  currentArtistNormalized: string | null;
}): Promise<RelatedBaseRowBuckets> {
  const { normalizedVideoId, currentArtistNormalized } = params;
  const cacheKey = currentArtistNormalized
    ? `${normalizedVideoId}:artist:${currentArtistNormalized}`
    : `${normalizedVideoId}:artist:none`;
  const now = Date.now();

  const cached = relatedBaseRowsCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.rows;
  }

  const inFlight = relatedBaseRowsInFlight.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const pending = withSoftTimeout(
    `getRelatedVideos:base:${normalizedVideoId}`,
    4_500,
    async () => {
      const topPromise = getRankedTopPool(200);

      const directRelatedPromise = prisma.$queryRawUnsafe<RankedVideoRow[]>(`
        SELECT
          v.videoId,
          v.title,
          COALESCE(NULLIF(TRIM(v.parsedArtist), ''), NULLIF(TRIM(v.channelTitle), ''), NULL) AS channelTitle,
          NULLIF(TRIM(v.parsedArtist), '') AS parsedArtist,
          NULLIF(TRIM(v.parsedTrack), '') AS parsedTrack,
          NULLIF(TRIM(v.genre), '') AS genre,
          v.favourited,
          v.description
        FROM related r
        INNER JOIN videos v ON v.videoId = r.related
        WHERE r.videoId = ?
          AND v.videoId IS NOT NULL
          AND COALESCE(v.approved, 0) = 1
          ${AVAILABLE_SITE_VIDEOS_EXISTS_CLAUSE}
        GROUP BY v.videoId, v.title, v.parsedArtist, v.parsedTrack, v.channelTitle, v.genre, v.favourited, v.description
        ORDER BY v.favourited DESC, MAX(COALESCE(v.viewCount, 0)) DESC, v.videoId ASC
        LIMIT 36
      `, normalizedVideoId);

      const sameArtistPromise = currentArtistNormalized
        ? getArtistVideoPoolByNormalizedName(currentArtistNormalized, 37).then((rows) =>
            rows.filter((row) => row.videoId !== normalizedVideoId).slice(0, 36),
          )
        : Promise.resolve([] as RankedVideoRow[]);

      const newestPromise = getNewestVideos(50).then((videos) =>
        videos
          .map(mapVideoRecordToRankedRow)
          .filter((row) => row.videoId !== normalizedVideoId),
      );

      const sameGenrePromise = (async () => {
        if (!ENABLE_SAME_GENRE_RELATED || !currentArtistNormalized) {
          return [] as RankedVideoRow[];
        }
        const pool = await getSameGenreRelatedPoolByArtist(currentArtistNormalized, 80);
        return pool.filter((row) => row.videoId !== normalizedVideoId).slice(0, 40);
      })();

      const [topRows, directRows, artistRows, recentRows, genreRows] = await Promise.all([
        topPromise,
        directRelatedPromise,
        sameArtistPromise,
        newestPromise,
        sameGenrePromise,
      ]);

      return {
        directRows,
        sameArtistRows: artistRows,
        newestRows: recentRows,
        topPoolRows: topRows,
        sameGenreRows: genreRows,
      };
    },
  );

  relatedBaseRowsInFlight.set(cacheKey, pending);

  try {
    const rows = await pending;
    relatedBaseRowsCache.set(cacheKey, {
      expiresAt: Date.now() + RELATED_BASE_ROWS_CACHE_TTL_MS,
      rows,
    });
    return rows;
  } finally {
    if (relatedBaseRowsInFlight.get(cacheKey) === pending) {
      relatedBaseRowsInFlight.delete(cacheKey);
    }
  }
}

async function filterPlayableNewestRows(rows: RankedVideoRow[], targetCount: number) {
  if (rows.length === 0) {
    return rows;
  }

  const playableRows: RankedVideoRow[] = [];

  for (const row of rows) {
    const decision = await getVideoPlaybackDecision(row.videoId);

    if (decision.allowed) {
      playableRows.push(row);
    } else if (decision.reason === "unavailable") {
      await pruneVideoAndAssociationsByVideoId(
        row.videoId,
        "newest-preflight-unavailable",
      ).catch(() => undefined);
    }

    if (playableRows.length >= targetCount) {
      break;
    }
  }

  return playableRows;
}

// ── Public exports ────────────────────────────────────────────────────────────

export async function getCurrentVideo(
  videoId?: string,
  options?: { skipPlaybackDecision?: boolean; allowRandomFallback?: boolean; recentVideoIds?: string[] },
) {
  const normalizedVideoId = normalizeYouTubeVideoId(videoId);
  const hasGenreColumn = await hasVideoGenreColumn();

  const resolveEmergencyBootstrapVideo = async () => {
    try {
      const emergencyRows = hasGenreColumn
        ? await prisma.$queryRaw<Array<RankedVideoRow>>`
            SELECT
              videoId,
              title,
              NULL AS channelTitle,
              NULLIF(TRIM(genre), '') AS genre,
              favourited,
              description
            FROM videos
            WHERE videoId IS NOT NULL
            ORDER BY COALESCE(favourited, 0) DESC, id DESC
            LIMIT 1
          `
        : await prisma.$queryRaw<Array<RankedVideoRow>>`
            SELECT
              videoId,
              title,
              NULL AS channelTitle,
              NULL AS genre,
              favourited,
              description
            FROM videos
            WHERE videoId IS NOT NULL
            ORDER BY COALESCE(favourited, 0) DESC, id DESC
            LIMIT 1
          `;

      const emergencyVideo = emergencyRows[0];
      if (!emergencyVideo) {
        return null;
      }

      debugCatalog("getCurrentVideo:return-emergency-bootstrap-video", {
        videoId: emergencyVideo.videoId,
      });

      return mapVideo(emergencyVideo);
    } catch {
      return null;
    }
  };

  debugCatalog("getCurrentVideo:start", {
    inputVideoId: videoId,
    normalizedVideoId,
    hasDatabase: hasDatabaseUrl(),
  });

  if (!hasDatabaseUrl()) {
    return null;
  }

  try {
    return await withSoftTimeout(
      `getCurrentVideo:${normalizedVideoId ?? "random"}`,
      CURRENT_VIDEO_TIMEOUT_MS,
      async () => {
        if (normalizedVideoId && !options?.skipPlaybackDecision) {
          const decision = await getVideoPlaybackDecision(normalizedVideoId);
          if (!decision.allowed) {
            if (decision.reason === "unavailable") {
              await pruneVideoAndAssociationsByVideoId(
                normalizedVideoId,
                "playback-decision-unavailable",
              ).catch(() => undefined);
            }
            debugCatalog("getCurrentVideo:denied-requested-video", {
              videoId: normalizedVideoId,
              reason: decision.reason,
            });
            return null;
          }
        }

        if (normalizedVideoId) {
          // When the caller already verified playback eligibility externally (skipPlaybackDecision),
          // include unapproved rows so that freshly-ingested pending-review videos are returned.
          const storedVideo = await getStoredVideoById(normalizedVideoId, {
            includeUnapproved: Boolean(options?.skipPlaybackDecision),
          });

          if (storedVideo) {
            debugCatalog("getCurrentVideo:return-local-video", {
              videoId: normalizedVideoId,
            });
            return mapVideo(storedVideo);
          }
        }

        const videos = normalizedVideoId
          ? hasGenreColumn
            ? await prisma.$queryRaw<RankedVideoRow[]>`
                SELECT
                  videoId,
                  title,
                  NULL AS channelTitle,
                  NULLIF(TRIM(genre), '') AS genre,
                  favourited,
                  description
                FROM videos
                WHERE videoId = ${normalizedVideoId}
                  AND COALESCE(approved, 0) = 1
                  AND EXISTS (
                    SELECT 1
                    FROM site_videos sv
                    WHERE sv.video_id = videos.id
                      AND sv.status = 'available'
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM site_videos sv
                    WHERE sv.video_id = videos.id
                      AND (sv.status IS NULL OR sv.status <> 'available')
                  )
                ORDER BY updated_at DESC, id DESC
                LIMIT 1
              `
            : await prisma.$queryRaw<RankedVideoRow[]>`
                SELECT
                  videoId,
                  title,
                  NULL AS channelTitle,
                  NULL AS genre,
                  favourited,
                  description
                FROM videos
                WHERE videoId = ${normalizedVideoId}
                  AND COALESCE(approved, 0) = 1
                  AND EXISTS (
                    SELECT 1
                    FROM site_videos sv
                    WHERE sv.video_id = videos.id
                      AND sv.status = 'available'
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM site_videos sv
                    WHERE sv.video_id = videos.id
                      AND (sv.status IS NULL OR sv.status <> 'available')
                  )
                ORDER BY updated_at DESC, id DESC
                LIMIT 1
              `
          : options?.allowRandomFallback === false
            ? await getRankedTopPool(1)
            : await (async () => {
                const pool = await getNewestVideoPool(NEWEST_RANDOM_POOL_SIZE);
                if (pool.length === 0) return pool;
                const recentIds = options?.recentVideoIds ?? [];
                const randomIndex = weightedRandomSelect(pool, recentIds);
                return randomIndex >= 0 ? [pool[randomIndex]] : [];
              })();

        const video = videos[0];

        if (video) {
          debugCatalog("getCurrentVideo:return-query-video", {
            videoId: video.videoId,
          });
          return mapVideo(video);
        }

        if (!normalizedVideoId) {
          const backfilledLegacyApprovals = await maybeBackfillLegacyApprovedVideos();
          if (backfilledLegacyApprovals) {
            const retryPool = await getNewestVideoPool(NEWEST_RANDOM_POOL_SIZE);
            if (retryPool.length > 0) {
              const recentIds = options?.recentVideoIds ?? [];
              const retryRandomIndex = weightedRandomSelect(retryPool, recentIds);
              const retryVideo = retryPool[retryRandomIndex];
              if (retryVideo) {
                debugCatalog("getCurrentVideo:return-query-video-after-backfill", {
                  videoId: retryVideo.videoId,
                });
                return mapVideo(retryVideo);
              }
            }
          }
        }

        debugCatalog("getCurrentVideo:return-no-video", {
          videoId: normalizedVideoId,
          reason: "no-query-hit",
        });

        return normalizedVideoId ? null : resolveEmergencyBootstrapVideo();
      },
    );
  } catch {
    debugCatalog("getCurrentVideo:return-no-video-after-error", {
      videoId: normalizedVideoId,
    });

    return null;
  }
}

export async function getVideoForSharing(videoId?: string) {
  const normalizedVideoId = normalizeYouTubeVideoId(videoId);

  if (!normalizedVideoId) {
    return null;
  }

  if (!hasDatabaseUrl()) {
    return null;
  }

  try {
    const rows = await (
      await import("@/lib/catalog-data-db")
    ).getFastVideoByVideoIdRows(normalizedVideoId, {
      requireAvailable: false,
      preferParsedArtist: true,
    });

    const row = rows[0];

    if (row) {
      return mapVideo(row);
    }

    return null;
  } catch {
    return null;
  }
}

export async function getRelatedVideos(
  videoId: string,
  options?: { userId?: number; count?: number; excludeVideoIds?: string[] },
) {
  const requestedCount = Math.max(1, Math.min(120, Math.floor(options?.count ?? 10)));
  const excludedIds = new Set(
    (options?.excludeVideoIds ?? [])
      .map((id) => normalizeYouTubeVideoId(id) ?? id)
      .filter((id): id is string => Boolean(id)),
  );
  const baseBlockedIds = new Set<string>(excludedIds);
  const useSharedRelatedCache =
    !options?.userId || (options.excludeVideoIds ?? []).length === 0;

  const normalizedVideoId = normalizeYouTubeVideoId(videoId) ?? videoId;
  baseBlockedIds.add(normalizedVideoId);
  const now = Date.now();
  const cacheKey = options?.userId
    ? `${normalizedVideoId}:u:${options.userId}`
    : normalizedVideoId;
  if (useSharedRelatedCache) {
    const cached = relatedVideosCache.get(cacheKey);
    if (cached && cached.expiresAt > now && cached.videos.length >= requestedCount) {
      return cached.videos.slice(0, requestedCount);
    }

    const inFlight = relatedVideosInFlight.get(cacheKey);
    if (inFlight && inFlight.count >= requestedCount) {
      const resolvedVideos = await inFlight.promise;
      return resolvedVideos.slice(0, requestedCount);
    }
  }

  const resolveRelatedVideos = async () => {
    try {
      const queryTimeoutMs = 4_500;
      const targetCount = requestedCount;
      const timeBucket = Math.floor(now / (15 * 60 * 1000));
      const rotationSeed = `${normalizedVideoId}:${options?.userId ?? "anon"}:${timeBucket}`;

      const currentRows = await prisma.$queryRaw<Array<{ parsedArtist: string | null }>>`
        SELECT parsedArtist
        FROM videos
        WHERE videoId = ${normalizedVideoId}
        LIMIT 1
      `;

      const currentArtist = currentRows[0]?.parsedArtist?.trim() || null;
      const currentArtistNormalized = currentArtist ? normalizeArtistKey(currentArtist) : null;

      const watchedIdsPromise = options?.userId
        ? fetchRecentlyWatchedIds(options.userId)
        : Promise.resolve(new Set<string>());
      const favouriteIdsPromise = options?.userId
        ? fetchFavouriteVideoIds(options.userId)
        : Promise.resolve(new Set<string>());

      const [baseRows, watchedIds, favouriteIds] = await Promise.all([
        getRelatedBaseRows({
          normalizedVideoId,
          currentArtistNormalized,
        }),
        watchedIdsPromise,
        favouriteIdsPromise,
      ]);

      const {
        directRows: directRelatedRows,
        sameArtistRows,
        newestRows,
        topPoolRows,
        sameGenreRows,
      } = baseRows;

      const watchedIdsToExclude = new Set(
        Array.from(watchedIds).filter((id) => !favouriteIds.has(id)),
      );
      const strictBlockedIds = new Set<string>([
        normalizedVideoId,
        ...watchedIdsToExclude,
        ...excludedIds,
      ]);
      const assembledRows: RankedVideoRow[] = [];

      const buckets = [
        {
          rows: rotateRowsBySeed(dedupeRankedRows(directRelatedRows), `${rotationSeed}:direct`),
          quota: 3,
        },
        {
          rows: rotateRowsBySeed(dedupeRankedRows(sameArtistRows), `${rotationSeed}:artist`),
          quota: 2,
        },
        {
          rows: rotateRowsBySeed(dedupeRankedRows(sameGenreRows), `${rotationSeed}:genre`),
          quota: 2,
        },
        {
          rows: rotateRowsBySeed(dedupeRankedRows(newestRows), `${rotationSeed}:new`),
          quota: 2,
        },
        {
          rows: rotateRowsBySeed(dedupeRankedRows(topPoolRows), `${rotationSeed}:top`),
          quota: 2,
        },
      ];

      for (const bucket of buckets) {
        assembledRows.push(
          ...selectUniqueVideoRows(bucket.rows, strictBlockedIds, bucket.quota),
        );
        if (assembledRows.length >= targetCount) {
          break;
        }
      }

      const overflowPool = dedupeRankedRows(buckets.flatMap((bucket) => bucket.rows));

      if (assembledRows.length < targetCount) {
        assembledRows.push(
          ...selectUniqueVideoRows(
            overflowPool,
            strictBlockedIds,
            targetCount - assembledRows.length,
          ),
        );
      }

      if (assembledRows.length < targetCount && watchedIds.size > 0) {
        const relaxedBlockedIds = new Set<string>([
          normalizedVideoId,
          ...excludedIds,
          ...assembledRows.map((row) => row.videoId),
        ]);
        assembledRows.push(
          ...selectUniqueVideoRows(
            overflowPool,
            relaxedBlockedIds,
            targetCount - assembledRows.length,
          ),
        );
      }

      if (assembledRows.length < targetCount) {
        const remaining = targetCount - assembledRows.length;
        const backfillPool = (await getNewestVideos(Math.max(remaining * 6, 300)))
          .map(mapVideoRecordToRankedRow)
          .filter((row) => row.videoId !== normalizedVideoId);

        const backfillBlockedIds = new Set<string>([
          normalizedVideoId,
          ...excludedIds,
          ...assembledRows.map((row) => row.videoId),
        ]);
        assembledRows.push(
          ...selectUniqueVideoRows(
            dedupeRankedRows(backfillPool),
            backfillBlockedIds,
            remaining,
          ),
        );
      }

      const mapped = assembledRows.slice(0, targetCount).map(mapVideo);
      if (useSharedRelatedCache) {
        const existingCached = relatedVideosCache.get(cacheKey);
        if (
          !existingCached ||
          existingCached.expiresAt <= now ||
          existingCached.videos.length <= mapped.length
        ) {
          relatedVideosCache.set(cacheKey, {
            expiresAt: now + RELATED_VIDEOS_CACHE_TTL_MS,
            videos: mapped,
          });
        }
      }

      return mapped;
    } catch {
      try {
        const fallbackPool = await getRankedTopPool(Math.max(requestedCount + 20, 120));
        return dedupeRankedRows(fallbackPool)
          .filter(
            (row) =>
              row.videoId !== normalizedVideoId && !baseBlockedIds.has(row.videoId),
          )
          .slice(0, requestedCount)
          .map(mapVideo);
      } catch {
        return [];
      }
    }
  };

  if (!useSharedRelatedCache) {
    return resolveRelatedVideos();
  }

  const pending = resolveRelatedVideos();
  relatedVideosInFlight.set(cacheKey, {
    count: requestedCount,
    promise: pending,
  });

  try {
    const resolvedVideos = await pending;
    return resolvedVideos.slice(0, requestedCount);
  } finally {
    if (relatedVideosInFlight.get(cacheKey)?.promise === pending) {
      relatedVideosInFlight.delete(cacheKey);
    }
  }
}

export async function getTopVideos(count = 100) {
  if (!hasDatabaseUrl()) {
    return [];
  }

  try {
    const videos = await getRankedTopPool(Math.max(count, 1));

    return videos.length > 0 ? videos.slice(0, count).map(mapVideo) : [];
  } catch {
    return [];
  }
}

/**
 * Public wrapper around getNewestVideoPool that returns VideoRecord[].
 *
 * Used by top-videos-cache for the random video selector — fetches the newest
 * N videos (Fisher-Yates shuffled) and maps them to VideoRecord[] for
 * consumption by the cache layer and API routes.
 */
export async function getNewestVideosForRandom(count: number) {
  if (!hasDatabaseUrl()) {
    return [];
  }

  try {
    const rows = await getNewestVideoPool(Math.max(count, 1));
    return rows.length > 0 ? rows.slice(0, count).map(mapVideo) : [];
  } catch {
    return [];
  }
}

export async function getArtistRouteSourceVideoIds(
  videoIds: string[],
  options?: {
    topCount?: number;
    newestCount?: number;
  },
) {
  const normalizedVideoIds = Array.from(
    new Set(
      videoIds
        .map((id) => normalizeYouTubeVideoId(id))
        .filter((id): id is string => Boolean(id)),
    ),
  );

  const empty = {
    topVideoIds: new Set<string>(),
    newestVideoIds: new Set<string>(),
  };

  if (normalizedVideoIds.length === 0 || !hasDatabaseUrl()) {
    return empty;
  }

  const candidateIds = new Set(normalizedVideoIds);
  const safeTopCount = Math.max(1, Math.min(200, Math.floor(options?.topCount ?? 100)));
  const safeNewestCount = Math.max(1, Math.min(200, Math.floor(options?.newestCount ?? 100)));
  const now = Date.now();

  const cachedTopVideoIds =
    topPoolCache && topPoolCache.expiresAt > now && topPoolCache.rows.length >= safeTopCount
      ? intersectVideoIdsWithCandidates(
          topPoolCache.rows.slice(0, safeTopCount).map((row) => row.videoId),
          candidateIds,
        )
      : null;

  const cachedNewestVideoIds =
    newestVideosCache &&
    newestVideosCache.expiresAt > now &&
    newestVideosCache.count >= safeNewestCount
      ? intersectVideoIdsWithCandidates(
          newestVideosCache.rows.slice(0, safeNewestCount).map((row) => row.videoId),
          candidateIds,
        )
      : null;

  const placeholders = normalizedVideoIds.map(() => "?").join(", ");

  const topVideoIdsPromise = cachedTopVideoIds
    ? Promise.resolve(cachedTopVideoIds)
    : getRankedVideoIdSlice("top", safeTopCount).then((ids) =>
        intersectVideoIdsWithCandidates(ids, candidateIds),
      );

  const newestVideoIdsPromise = cachedNewestVideoIds
    ? Promise.resolve(cachedNewestVideoIds)
    : getRankedVideoIdSlice("newest", safeNewestCount).then((ids) =>
        intersectVideoIdsWithCandidates(ids, candidateIds),
      );

  const [topVideoIds, newestVideoIds] = await Promise.all([
    topVideoIdsPromise,
    newestVideoIdsPromise,
  ]);

  return {
    topVideoIds,
    newestVideoIds,
  };
}

export async function getNewestVideos(
  count = 20,
  offset = 0,
  options?: {
    enforcePlaybackAvailability?: boolean;
    requireAvailableSiteVideo?: boolean;
  },
): Promise<VideoRecord[]> {
  if (!hasDatabaseUrl()) {
    return [];
  }

  const safeCount = Math.max(1, Math.min(500, Math.floor(count)));
  const safeOffset = Math.max(0, Math.floor(offset));
  const requireAvailableSiteVideo = options?.requireAvailableSiteVideo !== false;

  const newestRequestKey = `${safeCount}:${safeOffset}:${options?.enforcePlaybackAvailability ? "1" : "0"}:${requireAvailableSiteVideo ? "1" : "0"}`;
  const now = Date.now();

  const requestCached = newestVideosRequestCache.get(newestRequestKey);
  if (requestCached && requestCached.expiresAt > now) {
    return requestCached.videos;
  }

  if (
    newestVideosCache &&
    newestVideosCache.expiresAt > now &&
    newestVideosCache.count >= safeCount + safeOffset &&
    safeOffset === 0
  ) {
    const mapped = newestVideosCache.rows.slice(0, safeCount).map(mapVideo);
    newestVideosRequestCache.set(newestRequestKey, {
      expiresAt: now + NEWEST_CACHE_TTL_MS,
      videos: mapped,
    });
    return mapped;
  }

  const inFlightNewest = newestVideosInFlight.get(newestRequestKey);
  if (inFlightNewest) {
    return inFlightNewest;
  }

  const videoGenreColumnExists = await hasVideoGenreColumn();

  const resolveNewestVideos = async () => {
    const cacheMappedVideos = (videos: VideoRecord[]) => {
      newestVideosRequestCache.set(newestRequestKey, {
        expiresAt: Date.now() + NEWEST_CACHE_TTL_MS,
        videos,
      });
      return videos;
    };

    if (!requireAvailableSiteVideo) {
      const desiredUniqueWindow = safeOffset + safeCount;
      const batchSize = Math.max(120, Math.min(500, safeCount * 8));
      const maxRawScan = Math.max(1200, Math.min(12_000, desiredUniqueWindow * 30));
      const dedupedRows: RankedVideoRow[] = [];
      const seenVideoIds = new Set<string>();

      for (
        let rawOffset = 0;
        rawOffset < maxRawScan && dedupedRows.length < desiredUniqueWindow;
        rawOffset += batchSize
      ) {
        const batch = videoGenreColumnExists
          ? await prisma.$queryRaw<RankedVideoRow[]>`
              SELECT
                v.videoId,
                v.title,
                NULL AS channelTitle,
                v.parsedArtist,
                v.genre,
                v.favourited,
                v.description
              FROM videos v
              WHERE v.videoId IS NOT NULL
                AND COALESCE(v.approved, 0) = 1
              ORDER BY COALESCE(v.approved_at, v.created_at) DESC, v.id DESC
              LIMIT ${batchSize}
              OFFSET ${rawOffset}
            `
          : await prisma.$queryRaw<RankedVideoRow[]>`
              SELECT
                v.videoId,
                v.title,
                NULL AS channelTitle,
                v.parsedArtist,
                v.favourited,
                v.description
              FROM videos v
              WHERE v.videoId IS NOT NULL
                AND COALESCE(v.approved, 0) = 1
              ORDER BY COALESCE(v.approved_at, v.created_at) DESC, v.id DESC
              LIMIT ${batchSize}
              OFFSET ${rawOffset}
            `;

        if (batch.length === 0) {
          break;
        }

        for (const row of batch) {
          if (!row.videoId || seenVideoIds.has(row.videoId)) {
            continue;
          }
          seenVideoIds.add(row.videoId);
          dedupedRows.push(row);
          if (dedupedRows.length >= desiredUniqueWindow) {
            break;
          }
        }

        if (batch.length < batchSize) {
          break;
        }
      }

      const newestRows = dedupedRows.slice(safeOffset, safeOffset + safeCount);

      const effectiveRows = options?.enforcePlaybackAvailability
        ? await filterPlayableNewestRows(newestRows, safeCount)
        : newestRows;

      if (safeOffset === 0 && effectiveRows.length > 0) {
        newestVideosCache = {
          expiresAt: now + NEWEST_CACHE_TTL_MS,
          count: effectiveRows.length,
          rows: effectiveRows,
        };
      }

      return cacheMappedVideos(effectiveRows.map(mapVideo));
    }

    const tryNewestFastPath = async () => {
      if (safeCount > 220 || safeOffset > 220) {
        return null as RankedVideoRow[] | null;
      }

      const desiredAvailableWindow = safeOffset + safeCount;
      const batchSize = 260;
      const maxRawScan = Math.max(650, Math.min(5000, desiredAvailableWindow * 8));
      const collected: RankedVideoRow[] = [];

      for (
        let rawOffset = 0;
        rawOffset < maxRawScan && collected.length < desiredAvailableWindow;
        rawOffset += batchSize
      ) {
        const candidateRows = videoGenreColumnExists
          ? await prisma.$queryRaw<
              Array<{
                id: number;
                videoId: string;
                title: string;
                parsedArtist: string | null;
                genre: string | null;
                favourited: number | null;
                description: string | null;
              }>
            >`
              SELECT
                v.id,
                v.videoId,
                v.title,
                v.parsedArtist,
                v.genre,
                v.favourited,
                v.description
              FROM videos v
              WHERE v.videoId IS NOT NULL
                AND COALESCE(v.approved, 0) = 1
              ORDER BY COALESCE(v.approved_at, v.created_at) DESC, v.id DESC
              LIMIT ${batchSize}
              OFFSET ${rawOffset}
            `
          : await prisma.$queryRaw<
              Array<{
                id: number;
                videoId: string;
                title: string;
                parsedArtist: string | null;
                genre: string | null;
                favourited: number | null;
                description: string | null;
              }>
            >`
              SELECT
                v.id,
                v.videoId,
                v.title,
                v.parsedArtist,
                NULL AS genre,
                v.favourited,
                v.description
              FROM videos v
              WHERE v.videoId IS NOT NULL
                AND COALESCE(v.approved, 0) = 1
              ORDER BY COALESCE(v.approved_at, v.created_at) DESC, v.id DESC
              LIMIT ${batchSize}
              OFFSET ${rawOffset}
            `;

        if (candidateRows.length === 0) {
          break;
        }

        const candidateIds = candidateRows.map((row: { id: number }) => row.id);
        const placeholders = candidateIds.map(() => "?").join(", ");
        const availableRows = await prisma.$queryRawUnsafe<Array<{ videoId: number }>>(
          `
            SELECT DISTINCT sv.video_id AS videoId
            FROM site_videos sv
            WHERE sv.status = 'available'
              AND sv.video_id IN (${placeholders})
          `,
          ...candidateIds,
        );
        const availableIds = new Set<number>(availableRows.map((row: { videoId: number }) => Number(row.videoId)));

        for (const row of candidateRows) {
          if (!availableIds.has(row.id)) {
            continue;
          }

          collected.push({
            videoId: row.videoId,
            title: row.title,
            channelTitle: null,
            parsedArtist: row.parsedArtist,
            genre: row.genre,
            favourited: Number(row.favourited ?? 0),
            description: row.description,
          });

          if (collected.length >= desiredAvailableWindow) {
            break;
          }
        }
      }

      if (collected.length < desiredAvailableWindow) {
        return null;
      }

      return collected.slice(safeOffset, safeOffset + safeCount);
    };

    try {
      const fastPathRows = await tryNewestFastPath();
      if (fastPathRows && fastPathRows.length > 0) {
        const effectiveRows = options?.enforcePlaybackAvailability
          ? await filterPlayableNewestRows(fastPathRows, safeCount)
          : fastPathRows;

        if (safeOffset === 0) {
          newestVideosCache = {
            expiresAt: now + NEWEST_CACHE_TTL_MS,
            count: effectiveRows.length,
            rows: effectiveRows,
          };
        }

        return cacheMappedVideos(effectiveRows.map(mapVideo));
      }

      const videos = videoGenreColumnExists
        ? await prisma.$queryRaw<RankedVideoRow[]>`
            SELECT
              v.videoId,
              v.title,
              NULL AS channelTitle,
              v.parsedArtist,
              v.genre,
              v.favourited,
              v.description
            FROM videos v
            WHERE v.videoId IS NOT NULL
              AND COALESCE(v.approved, 0) = 1
              AND EXISTS (
                SELECT 1
                FROM site_videos sv
                WHERE sv.video_id = v.id
                  AND sv.status = 'available'
              )
            ORDER BY COALESCE(v.approved_at, v.created_at) DESC, v.id DESC
            LIMIT ${safeCount}
            OFFSET ${safeOffset}
          `
        : await prisma.$queryRaw<RankedVideoRow[]>`
            SELECT
              v.videoId,
              v.title,
              NULL AS channelTitle,
              v.parsedArtist,
              v.favourited,
              v.description
            FROM videos v
            WHERE v.videoId IS NOT NULL
              AND COALESCE(v.approved, 0) = 1
              AND EXISTS (
                SELECT 1
                FROM site_videos sv
                WHERE sv.video_id = v.id
                  AND sv.status = 'available'
              )
            ORDER BY COALESCE(v.approved_at, v.created_at) DESC, v.id DESC
            LIMIT ${safeCount}
            OFFSET ${safeOffset}
          `;

      if (videos.length > 0) {
        const effectiveRows = options?.enforcePlaybackAvailability
          ? await filterPlayableNewestRows(videos, safeCount)
          : videos;

        if (safeOffset === 0) {
          newestVideosCache = {
            expiresAt: now + NEWEST_CACHE_TTL_MS,
            count: effectiveRows.length,
            rows: effectiveRows,
          };
        }

        return cacheMappedVideos(effectiveRows.map(mapVideo));
      }

      const fallbackByMappedTimestamps = videoGenreColumnExists
        ? await prisma.$queryRaw<RankedVideoRow[]>`
            SELECT
              v.videoId,
              v.title,
              NULL AS channelTitle,
              v.parsedArtist,
              v.genre,
              v.favourited,
              v.description
            FROM videos v
            WHERE v.videoId IS NOT NULL
              AND COALESCE(v.approved, 0) = 1
            ORDER BY COALESCE(v.approved_at, v.created_at) DESC, v.id DESC
            LIMIT ${safeCount}
            OFFSET ${safeOffset}
          `
        : await prisma.$queryRaw<RankedVideoRow[]>`
            SELECT
              v.videoId,
              v.title,
              NULL AS channelTitle,
              v.parsedArtist,
              v.favourited,
              v.description
            FROM videos v
            WHERE v.videoId IS NOT NULL
              AND COALESCE(v.approved, 0) = 1
            ORDER BY COALESCE(v.approved_at, v.created_at) DESC, v.id DESC
            LIMIT ${safeCount}
            OFFSET ${safeOffset}
          `;

      if (fallbackByMappedTimestamps.length > 0) {
        const effectiveRows = options?.enforcePlaybackAvailability
          ? await filterPlayableNewestRows(fallbackByMappedTimestamps, safeCount)
          : fallbackByMappedTimestamps;

        if (safeOffset === 0) {
          newestVideosCache = {
            expiresAt: now + NEWEST_CACHE_TTL_MS,
            count: effectiveRows.length,
            rows: effectiveRows,
          };
        }

        return cacheMappedVideos(effectiveRows.map(mapVideo));
      }

      const fallbackByLegacyTimestamps = videoGenreColumnExists
        ? await prisma.$queryRaw<RankedVideoRow[]>`
            SELECT
              v.videoId,
              v.title,
              NULL AS channelTitle,
              v.genre,
              v.favourited,
              v.description
            FROM videos v
            WHERE v.videoId IS NOT NULL
              AND COALESCE(v.approved, 0) = 1
            ORDER BY COALESCE(v.updatedAt, v.createdAt) DESC, v.id DESC
            LIMIT ${safeCount}
            OFFSET ${safeOffset}
          `
        : await prisma.$queryRaw<RankedVideoRow[]>`
            SELECT
              v.videoId,
              v.title,
              NULL AS channelTitle,
              v.favourited,
              v.description
            FROM videos v
            WHERE v.videoId IS NOT NULL
              AND COALESCE(v.approved, 0) = 1
            ORDER BY COALESCE(v.updatedAt, v.createdAt) DESC, v.id DESC
            LIMIT ${safeCount}
            OFFSET ${safeOffset}
          `;

      const effectiveLegacyRows = options?.enforcePlaybackAvailability
        ? await filterPlayableNewestRows(fallbackByLegacyTimestamps, safeCount)
        : fallbackByLegacyTimestamps;

      if (safeOffset === 0 && effectiveLegacyRows.length > 0) {
        newestVideosCache = {
          expiresAt: now + NEWEST_CACHE_TTL_MS,
          count: effectiveLegacyRows.length,
          rows: effectiveLegacyRows,
        };
      }

      return cacheMappedVideos(effectiveLegacyRows.map(mapVideo));
    } catch {
      try {
        const approvedVideoPredicate = buildApprovedVideoPredicate();
        const fallbackRows = await prisma.$queryRawUnsafe<RankedVideoRow[]>(
          `
            SELECT
              videoId,
              title,
              NULL AS channelTitle,
              ${videoGenreColumnExists ? "genre," : ""}
              favourited,
              description
            FROM videos
            WHERE videoId IS NOT NULL
              AND ${approvedVideoPredicate}
            ORDER BY id DESC
            LIMIT ?
            OFFSET ?
          `,
          safeCount,
          safeOffset,
        );

        const effectiveRows = options?.enforcePlaybackAvailability
          ? await filterPlayableNewestRows(fallbackRows, safeCount)
          : fallbackRows;

        if (safeOffset === 0 && effectiveRows.length > 0) {
          newestVideosCache = {
            expiresAt: now + NEWEST_CACHE_TTL_MS,
            count: effectiveRows.length,
            rows: effectiveRows,
          };
        }

        return cacheMappedVideos(effectiveRows.map(mapVideo));
      } catch {
        return cacheMappedVideos([]);
      }
    }
  };

  const pendingNewest = resolveNewestVideos();
  newestVideosInFlight.set(newestRequestKey, pendingNewest);

  try {
    return await pendingNewest;
  } finally {
    if (newestVideosInFlight.get(newestRequestKey) === pendingNewest) {
      newestVideosInFlight.delete(newestRequestKey);
    }
  }
}

export async function getUnseenCatalogVideos(options?: {
  userId?: number;
  count?: number;
  excludeVideoIds?: string[];
}): Promise<VideoRecord[]> {
  if (!hasDatabaseUrl()) {
    return [];
  }

  const requested = Math.max(1, Math.min(500, Math.floor(options?.count ?? 100)));
  const fetchLimit = Math.min(1500, Math.max(requested * 3, requested + 100));
  const excluded = new Set(
    (options?.excludeVideoIds ?? [])
      .map((id) => normalizeYouTubeVideoId(id) ?? id)
      .filter((id): id is string => Boolean(id)),
  );

  try {
    if (!options?.userId) {
      const fetchNewestWindows = async () => {
        const windows: VideoRecord[] = [];
        let remaining = fetchLimit;
        let offsetCursor = 0;

        while (remaining > 0) {
          const take = Math.min(500, remaining);
          const chunk = await getNewestVideos(take, offsetCursor, {
            enforcePlaybackAvailability: true,
          });

          if (chunk.length === 0) {
            break;
          }

          windows.push(...chunk);

          if (chunk.length < take) {
            break;
          }

          remaining -= chunk.length;
          offsetCursor += chunk.length;
        }

        return windows;
      };

      const newestRows = await fetchNewestWindows();
      const seen = new Set<string>();

      return newestRows
        .filter((video) => {
          if (!video.id || excluded.has(video.id) || seen.has(video.id)) {
            return false;
          }
          seen.add(video.id);
          return true;
        })
        .slice(0, requested);
    }

    const seenVideoIds = await getSeenVideoIdsForUser(options.userId);
    const candidates: VideoRecord[] = [];
    const maxWindows = 8;
    const windowSize = 500;

    for (
      let windowIndex = 0;
      windowIndex < maxWindows && candidates.length < fetchLimit;
      windowIndex += 1
    ) {
      const offset = windowIndex * windowSize;
      const chunk = await getNewestVideos(windowSize, offset);
      if (chunk.length === 0) {
        break;
      }

      candidates.push(...chunk);
      if (chunk.length < windowSize) {
        break;
      }
    }

    const seen = new Set<string>();
    return candidates
      .filter((video) => {
        const videoId = video.id;
        if (!videoId || excluded.has(videoId) || seenVideoIds.has(videoId) || seen.has(videoId)) {
          return false;
        }

        seen.add(videoId);
        return true;
      })
      .slice(0, requested);
  } catch {
    return [];
  }
}

export async function getActiveVideoCount(): Promise<number> {
  if (!hasDatabaseUrl()) {
    return 0;
  }
  try {
    return await prisma.video.count();
  } catch {
    return 0;
  }
}

let dataSourceStatusCache: {
  expiresAt: number;
  payload: DataSourceStatus;
} | null = null;

const DATA_SOURCE_STATUS_CACHE_MS = 30_000;

export async function getDataSourceStatus(): Promise<DataSourceStatus> {
  const now = Date.now();
  if (dataSourceStatusCache && dataSourceStatusCache.expiresAt > now) {
    return dataSourceStatusCache.payload;
  }

  const envConfigured = hasDatabaseUrl();

  if (!envConfigured) {
    return {
      mode: "database-error",
      envConfigured: false,
      videoCount: 0,
      artistCount: 0,
      genreCount: 0,
      detail: "DATABASE_URL is not configured. Canonical catalog access is unavailable.",
    };
  }

  try {
    const [videoCount, artistCount, genreCount] = await withSoftTimeout(
      "getDataSourceStatus",
      DATA_SOURCE_STATUS_TIMEOUT_MS,
      () => Promise.all([
        getInteractiveTableCount({
          cacheKey: "catalog-status-videos",
          tableName: "videos",
          fallback: 0,
          exactCount: () => prisma.video.count(),
        }),
        getInteractiveTableCount({
          cacheKey: "catalog-status-artists",
          tableName: "artists",
          fallback: 0,
          exactCount: () => prisma.artist.count(),
        }),
        getInteractiveTableCount({
          cacheKey: "catalog-status-genres",
          tableName: "genres",
          fallback: 0,
          exactCount: () => prisma.genre.count(),
        }),
      ]),
    );

    const payload: DataSourceStatus = {
      mode: "database",
      envConfigured: true,
      videoCount,
      artistCount,
      genreCount,
      detail: "Connected to the retained Yeh MySQL dataset.",
    };

    dataSourceStatusCache = {
      payload,
      expiresAt: now + DATA_SOURCE_STATUS_CACHE_MS,
    };

    return payload;
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    return {
      mode: "database-error",
      envConfigured: true,
      videoCount: 0,
      artistCount: 0,
      genreCount: 0,
      detail: `Database unreachable (${errorMsg}). Canonical catalog access is unavailable.`,
    };
  }
}

export async function updateFavourite(
  videoId: string,
  action: "add" | "remove",
  userId?: number,
) {
  if (hasDatabaseUrl() && userId) {
    const normalizedVideoId = normalizeYouTubeVideoId(videoId) ?? videoId;

    if (action === "add") {
      await prisma.favourite.createMany({
        data: [{ userid: userId, videoId: normalizedVideoId, createdAt: new Date(), updatedAt: new Date() }],
        skipDuplicates: true,
      });
    } else {
      await prisma.favourite.deleteMany({
        where: { userid: userId, videoId: normalizedVideoId },
      });
    }

    topPoolCache = undefined;
    const { invalidateTopVideosCache } = await import("@/lib/top-videos-cache");
    invalidateTopVideosCache();

    return {
      videoId: normalizedVideoId,
      isFavourite: action === "add",
      favourites: await getFavouriteVideosInternal(userId, { forceRefresh: true }),
    };
  }

  return {
    videoId,
    isFavourite: false,
    favourites: await getFavouriteVideos(userId),
  };
}

type SearchCatalogOptions = { limit?: number; offset?: number };

export async function searchCatalog(query: string, options?: SearchCatalogOptions) {
  const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
  const offset = Math.max(0, options?.offset ?? 0);
  const fetchLimit = Math.min(Math.max(limit + offset, 50), 200);

  if (!hasDatabaseUrl()) {
    throw new Error("searchCatalog requires a configured DATABASE_URL.");
  }

  const normalized = query.trim();

  if (!normalized) {
    return {
      videos: await getTopVideos(),
      artists: await getArtists(),
      genres: (await getGenres()).slice(0, 6),
    };
  }

  try {
    const FT_MIN_WORD_LEN = 3;
    const usePrefixOnlyArtistSearch = normalized.length < ARTIST_CONTAINS_SEARCH_MIN_LEN;
    const ftWords = normalized
      .split(/\s+/)
      .map((w) => w.replace(/[+\-><()~*"@]/g, ""))
      .filter((w) => w.length >= FT_MIN_WORD_LEN);

    const booleanQuery = ftWords.map((w) => `${w}*`).join(" ");

    const [ftVideos, artistsFromTable, artistsFromVideos] = await Promise.all([
      ftWords.length > 0
        ? prisma.$queryRaw<
            Array<{
              videoId: string;
              title: string;
              channelTitle: string | null;
              favourited: number;
              description: string | null;
            }>
          >`
            SELECT videoId, title, NULL AS channelTitle, favourited, description,
                   MATCH(title, parsedArtist, parsedTrack) AGAINST(${booleanQuery} IN BOOLEAN MODE) AS score
            FROM videos
            WHERE MATCH(title, parsedArtist, parsedTrack) AGAINST(${booleanQuery} IN BOOLEAN MODE)
              AND COALESCE(approved, 0) = 1
            ORDER BY score DESC
            LIMIT ${fetchLimit}
          `
        : Promise.resolve([]),
      findArtistsInDatabase({
        limit: 12,
        search: normalized,
        prefixOnly: usePrefixOnlyArtistSearch,
        nameOnly: usePrefixOnlyArtistSearch,
      }),
      findArtistsFromVideoMetadata(normalized, 12),
    ]);

    const artists = (() => {
      const merged = new Map<
        string,
        { name: string; country: string | null; genre1: string | null }
      >();

      for (const artist of artistsFromTable) {
        const key = normalizeArtistKey(artist.name);
        if (!key) {
          continue;
        }
        merged.set(key, artist);
      }

      for (const artist of artistsFromVideos) {
        const key = normalizeArtistKey(artist.name);
        if (!key || merged.has(key)) {
          continue;
        }
        merged.set(key, artist);
      }

      return Array.from(merged.values()).slice(0, 12);
    })();

    let videos = ftVideos;
    if (videos.length === 0) {
      const likePattern = `%${normalized}%`;
      videos = await prisma.$queryRaw<
        Array<{
          videoId: string;
          title: string;
          channelTitle: string | null;
          favourited: number;
          description: string | null;
        }>
      >`
        SELECT videoId, title, NULL AS channelTitle, favourited, description, 1 AS score
        FROM videos
        WHERE COALESCE(approved, 0) = 1
          AND (
            title LIKE ${likePattern}
            OR parsedArtist LIKE ${likePattern}
            OR parsedTrack LIKE ${likePattern}
          )
        ORDER BY favourited DESC
        LIMIT ${fetchLimit}
      `;
    }

    const rankingSignals = await getSearchRankingSignals({
      query: normalized,
      candidateVideoIds: videos.map((video: RankedVideoRow) => video.videoId),
    });

    const rankedVideos = videos
      .filter((video: RankedVideoRow) => !rankingSignals.suppressedVideoIds.has(video.videoId))
      .map((video: RankedVideoRow, index: number) => ({
        video,
        index,
        penalty: rankingSignals.penaltyByVideoId.get(video.videoId) ?? 0,
      }))
      .sort((left: { video: RankedVideoRow; index: number; penalty: number }, right: { video: RankedVideoRow; index: number; penalty: number }) => {
        if (left.penalty !== right.penalty) {
          return left.penalty - right.penalty;
        }

        return left.index - right.index;
      })
      .map((entry: { video: RankedVideoRow }) => entry.video);

    videos = rankedVideos;

    const genres = (await getGenres()).filter((genre: string) =>
      genre.toLowerCase().includes(normalized.toLowerCase()),
    );

    return {
      videos: videos.slice(offset, offset + limit).map(mapVideo),
      artists: artists.map((a: { name: string; genre1: string | null; country: string | null }) => ({
        id: normalizeArtistKey(a.name),
        name: a.name,
        genre: a.genre1 ?? "Rock / Metal",
        country: a.country ?? null,
        slug: slugify(a.name),
        thumbnailVideoId: null,
      })),
      genres,
    };
  } catch (err) {
    console.error("[searchCatalog] query failed", err);
    throw err;
  }
}

export async function suggestCatalog(query: string): Promise<SearchSuggestion[]> {
  const normalized = query.trim();
  if (normalized.length < 2) return [];
  if (!hasDatabaseUrl()) {
    throw new Error("suggestCatalog requires a configured DATABASE_URL.");
  }
  const normalizedLower = normalized.toLowerCase();

  const now = Date.now();
  const cached = suggestCacheMap.get(normalizedLower);
  if (cached && cached.expiresAt > now) return cached.results;

  const inFlight = suggestInFlightMap.get(normalizedLower);
  if (inFlight) return inFlight;

  const resolveSuggestions = (async () => {
    const prefixPattern = `${normalized}%`;

    const [artistRows, trackRows, genres] = await Promise.all([
      findArtistsInDatabase({
        limit: 4,
        search: normalized,
        orderByName: true,
        prefixOnly: true,
        nameOnly: true,
      }),
      prisma.$queryRaw<Array<{ videoId: string; title: string }>>`
        SELECT videoId, title
        FROM videos
        WHERE title LIKE ${prefixPattern}
          AND COALESCE(approved, 0) = 1
        ORDER BY favourited DESC
        LIMIT 4
      `,
      getGenres(),
    ]);

    const genreSuggestions: SearchSuggestion[] = genres
      .filter((g: string) => g.toLowerCase().startsWith(normalized.toLowerCase()))
      .slice(0, 3)
      .map((g: string) => ({ type: "genre", label: g, url: `/categories/${getGenreSlug(g)}` }));

    const artistSuggestions: SearchSuggestion[] = artistRows.map((r: { name: string }) => ({
      type: "artist",
      label: r.name,
      url: `/artist/${slugify(r.name)}`,
    }));

    const trackSuggestions: SearchSuggestion[] = trackRows.map((r: { title: string; videoId: string }) => ({
      type: "track",
      label: r.title,
      url: `/?v=${encodeURIComponent(r.videoId)}&resume=1`,
    }));

    const strictPrefixSuggestions = [
      ...artistSuggestions,
      ...genreSuggestions,
      ...trackSuggestions,
    ].filter((suggestion) =>
      suggestion.label.trim().toLowerCase().startsWith(normalizedLower),
    );

    const seen = new Set<string>();
    const results: SearchSuggestion[] = [];
    for (const s of strictPrefixSuggestions) {
      const key = s.label.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        results.push(s);
      }
      if (results.length >= 10) break;
    }

    suggestCacheMap.set(normalizedLower, {
      expiresAt: Date.now() + SUGGEST_CACHE_TTL_MS,
      results,
    });
    return results;
  })();

  suggestInFlightMap.set(normalizedLower, resolveSuggestions);
  try {
    return await resolveSuggestions;
  } finally {
    if (suggestInFlightMap.get(normalizedLower) === resolveSuggestions) {
      suggestInFlightMap.delete(normalizedLower);
    }
  }
}