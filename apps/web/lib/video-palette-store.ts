/**
 * Persistent storage for per-video YouTube storyboard data:
 *   - the palette timeline used by the ambient plasma backdrop
 *   - the storyboard descriptor used by the seek-bar preview
 *
 * Both derive purely from the video's (immutable) storyboard, so once computed
 * they never change. Storing them in a DB table keyed by video_id avoids
 * re-fetching/re-decoding YouTube pages and avoids holding per-video data in
 * process RAM for videos nobody is watching.
 *
 * One row holds both values, so "row exists" means both have been computed
 * (a row with empty frames + null descriptor is a negative entry, re-checked
 * after NEGATIVE_TTL_MS). Uses the project's lazy `CREATE TABLE IF NOT EXISTS`
 * pattern (see app/api/videos/flags/route.ts) so no Prisma migration is needed.
 */

import { BoundedMap } from "@/lib/bounded-map";
import type { PaletteFrame, VideoPaletteTimeline } from "@/lib/ambient-plasma";
import type { VideoStoryboardDescriptor } from "@/lib/storyboard-preview";

/** A video with no storyboard is re-checked after this long. */
const NEGATIVE_TTL_MS = 60 * 60 * 1000;
/** Short in-process memo only — avoids repeated reads within one tick. */
const MEMO_TTL_MS = 5 * 60 * 1000;

let hasEnsuredTable = false;
let ensureTablePromise: Promise<boolean> | null = null;

export type StoredStoryboardRow = {
  videoId: string;
  durationSec: number;
  frames: PaletteFrame[];
  descriptor: VideoStoryboardDescriptor | null;
  computedAtMs: number;
};

const memo = new BoundedMap<string, { expiresAt: number; row: StoredStoryboardRow }>(200);

async function getPrismaClient() {
  const { prisma } = await import("@/lib/db");
  return prisma;
}

function hasDatabaseUrl(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

async function ensureTable(): Promise<boolean> {
  if (hasEnsuredTable) {
    return true;
  }
  if (ensureTablePromise) {
    return ensureTablePromise;
  }
  ensureTablePromise = (async () => {
    try {
      const prisma = await getPrismaClient();
      await prisma.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS video_palette_timelines (
          video_id VARCHAR(32) NOT NULL PRIMARY KEY,
          duration_sec INT NOT NULL DEFAULT 0,
          frames_json LONGTEXT NOT NULL,
          descriptor_json LONGTEXT NULL,
          computed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        )
      `);
      hasEnsuredTable = true;
      return true;
    } catch {
      return false;
    } finally {
      ensureTablePromise = null;
    }
  })();
  return ensureTablePromise;
}

function parseFrames(raw: string): PaletteFrame[] {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? (parsed as PaletteFrame[]) : [];
  } catch {
    return [];
  }
}

function parseDescriptor(raw: string | null): VideoStoryboardDescriptor | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as VideoStoryboardDescriptor) : null;
  } catch {
    return null;
  }
}

/**
 * Read the stored storyboard row for a video id. Returns `null` when no row
 * exists, the DB is unavailable, or a negative row is older than
 * NEGATIVE_TTL_MS (a video could gain a storyboard later).
 */
export async function readStoredStoryboardRow(videoId: string): Promise<StoredStoryboardRow | null> {
  const now = Date.now();
  const cached = memo.get(videoId);
  if (cached && cached.expiresAt > now) {
    return cached.row;
  }

  if (!hasDatabaseUrl() || !(await ensureTable())) {
    return null;
  }

  try {
    const prisma = await getPrismaClient();
    const rows = await prisma.$queryRaw<
      Array<{
        duration_sec: number | bigint;
        frames_json: string;
        descriptor_json: string | null;
        computed_at: Date | string;
      }>
    >`
      SELECT duration_sec, frames_json, descriptor_json, computed_at
      FROM video_palette_timelines
      WHERE video_id = ${videoId}
      LIMIT 1
    `;
    const dbRow = rows[0];
    if (!dbRow) {
      return null;
    }

    const computedAt = dbRow.computed_at instanceof Date
      ? dbRow.computed_at
      : new Date(String(dbRow.computed_at));
    const computedAtMs = Number.isFinite(computedAt.getTime()) ? computedAt.getTime() : 0;

    const row: StoredStoryboardRow = {
      videoId,
      durationSec: Number(dbRow.duration_sec) || 0,
      frames: parseFrames(String(dbRow.frames_json || "[]")),
      descriptor: parseDescriptor(dbRow.descriptor_json ? String(dbRow.descriptor_json) : null),
      computedAtMs,
    };

    // A row is only complete when it carries a storyboard descriptor. Empty
    // rows (no storyboard at all) and still-fallback rows (frames from the
    // auto-still fallback, no descriptor) are re-checked after the TTL so a
    // transiently unavailable storyboard can still be picked up later.
    const isComplete = Boolean(row.descriptor) && row.frames.length > 0;
    if (!isComplete && computedAtMs > 0 && now - computedAtMs > NEGATIVE_TTL_MS) {
      return null;
    }

    memo.set(videoId, { expiresAt: now + MEMO_TTL_MS, row });
    return row;
  } catch {
    return null;
  }
}

/**
 * Persist a computed storyboard row keyed by video id. Never throws; storage is
 * best-effort and callers always retain the computed values.
 */
export async function writeStoredStoryboardRow(input: {
  videoId: string;
  durationSec: number;
  frames: PaletteFrame[];
  descriptor: VideoStoryboardDescriptor | null;
}): Promise<void> {
  if (!hasDatabaseUrl() || !(await ensureTable())) {
    return;
  }

  try {
    const prisma = await getPrismaClient();
    const durationSec = Math.round(input.durationSec) || 0;
    const framesJson = JSON.stringify(input.frames);
    const descriptorJson = input.descriptor ? JSON.stringify(input.descriptor) : null;
    await prisma.$executeRaw`
      INSERT INTO video_palette_timelines
        (video_id, duration_sec, frames_json, descriptor_json, computed_at)
      VALUES
        (${input.videoId}, ${durationSec}, ${framesJson}, ${descriptorJson}, NOW(3))
      ON DUPLICATE KEY UPDATE
        duration_sec = VALUES(duration_sec),
        frames_json = VALUES(frames_json),
        descriptor_json = VALUES(descriptor_json),
        computed_at = VALUES(computed_at)
    `;
    memo.set(input.videoId, {
      expiresAt: Date.now() + MEMO_TTL_MS,
      row: {
        videoId: input.videoId,
        durationSec,
        frames: input.frames,
        descriptor: input.descriptor,
        computedAtMs: Date.now(),
      },
    });
  } catch {
    // Best-effort.
  }
}

/** Test/administrative helper — clears the short in-process memo and table flag. */
export function clearVideoPaletteMemo() {
  memo.clear();
  hasEnsuredTable = false;
}

export function timelineFromRow(row: StoredStoryboardRow): VideoPaletteTimeline {
  return { videoId: row.videoId, durationSec: row.durationSec, frames: row.frames };
}
