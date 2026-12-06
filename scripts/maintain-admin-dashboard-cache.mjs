/**
 * Maintain admin dashboard cache — runs as a separate cronjob or scheduled task.
 * Computes all dashboard data and stores it in a simple cache table.
 * This is completely decoupled from request handlers and can't interfere with UX.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";

import { buildBotClassificationSql, BOT_CLASSIFY_WINDOW_DAYS } from "./lib/bot-classifier-sql.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let prisma;

function toNumber(value) {
  if (typeof value === "bigint") return Number(value);
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

async function ensureAdminDashboardCacheTable() {
  // Create a single table to store the complete dashboard payload
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS admin_dashboard_cache (
      id INT PRIMARY KEY DEFAULT 1,
      payload LONGTEXT NOT NULL,
      computed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      CONSTRAINT only_one_row CHECK (id = 1)
    )
  `);
}

// ---------------------------------------------------------------------------
// Rollup table maintenance — runs in the external scheduler process only.
// Keeping this outside the Next.js app prevents health-stream ticks from
// triggering dashboard re-renders while rollups are being written.
// ---------------------------------------------------------------------------

const HOURLY_BUCKET_GROUP_BY_EXPR = "DATE_FORMAT(created_at, '%Y-%m-%d %H:00:00')";
const HOURLY_BUCKET_SELECT_EXPR = `STR_TO_DATE(${HOURLY_BUCKET_GROUP_BY_EXPR}, '%Y-%m-%d %H:%i:%s')`;

async function ensureRollupTables() {
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS admin_dashboard_analytics_daily (
      day_date DATE NOT NULL,
      page_views BIGINT NOT NULL DEFAULT 0,
      video_views BIGINT NOT NULL DEFAULT 0,
      unique_visitors BIGINT NOT NULL DEFAULT 0,
      return_visits BIGINT NOT NULL DEFAULT 0,
      magazine_external_landings BIGINT NOT NULL DEFAULT 0,
      new_visitors BIGINT NOT NULL DEFAULT 0,
      repeat_visitors BIGINT NOT NULL DEFAULT 0,
      total_sessions BIGINT NOT NULL DEFAULT 0,
      auth_events BIGINT NOT NULL DEFAULT 0,
      registrations BIGINT NOT NULL DEFAULT 0,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (day_date)
    )
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS admin_dashboard_analytics_hourly (
      bucket_start DATETIME(0) NOT NULL,
      page_views BIGINT NOT NULL DEFAULT 0,
      video_views BIGINT NOT NULL DEFAULT 0,
      unique_visitors BIGINT NOT NULL DEFAULT 0,
      return_visits BIGINT NOT NULL DEFAULT 0,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (bucket_start)
    )
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS admin_dashboard_auth_hourly (
      bucket_start DATETIME(0) NOT NULL,
      auth_events BIGINT NOT NULL DEFAULT 0,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (bucket_start)
    )
  `);
}

async function getUsersCreatedAtColumn() {
  const rows = await prisma.$queryRawUnsafe(`
    SELECT column_name AS columnName
    FROM information_schema.columns
    WHERE table_schema = DATABASE()
      AND table_name = 'users'
      AND column_name IN ('created_at', 'createdAt')
    ORDER BY CASE column_name WHEN 'created_at' THEN 0 ELSE 1 END
    LIMIT 1
  `).catch(() => []);
  return rows[0]?.columnName ?? null;
}

async function getMagazineLandingsTableExists() {
  const rows = await prisma.$queryRawUnsafe(`
    SELECT COUNT(*) AS count
    FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'magazine_article_external_landings'
  `).catch(() => []);
  return Number(rows[0]?.count ?? 0) > 0;
}

async function ensureMagazineLandingsManualExclusionColumn() {
  if (!(await getMagazineLandingsTableExists())) {
    return;
  }

  const columnRows = await prisma.$queryRawUnsafe(`
    SELECT COUNT(*) AS count
    FROM information_schema.columns
    WHERE table_schema = DATABASE()
      AND table_name = 'magazine_article_external_landings'
      AND column_name = 'manually_excluded'
  `).catch(() => []);

  if (Number(columnRows[0]?.count ?? 0) > 0) {
    return;
  }

  await prisma.$executeRawUnsafe(`
    ALTER TABLE magazine_article_external_landings
    ADD COLUMN manually_excluded BOOLEAN NOT NULL DEFAULT false
  `).catch(() => {
    // Best-effort: retried on the next maintenance run.
  });
}

// ---------------------------------------------------------------------------
// Bot-traffic classification
//
// A distributed botnet (residential proxies + headless browsers) has been
// inflating "unique visitors" by sending a handful of analytics events per
// visitor and per IP, with spoofed-but-plausible browser User-Agents. The
// reliable signal is behavioural; the full rule set lives in
// scripts/lib/bot-classifier-sql.mjs so the maintenance job and the one-off
// reclassification script never drift apart.
//
// This recomputes is_suspected_bot for every row each run, so a real visitor
// whose IP later accumulates more events graduates back out of the suspected
// set. Downstream rollups and series exclude is_suspected_bot = 1 rows.
// ---------------------------------------------------------------------------
// Only (re)classify recent traffic. The previous implementation recomputed the
// bot flag over the entire analytics_events table every maintenance run — a
// full-table GROUP BY plus a full-table UPDATE every 5 minutes, which was the
// dominant source of the production CPU and memory load. The behavioural signals
// are "currently active", so a rolling window is sufficient; older rows keep
// their existing flag.
async function classifySuspectedBotTraffic() {
  const affected = await prisma.$executeRawUnsafe(buildBotClassificationSql(BOT_CLASSIFY_WINDOW_DAYS));
  return Number(affected ?? 0);
}

async function refreshRollupTables() {
  await ensureRollupTables();
  await ensureMagazineLandingsManualExclusionColumn();

  const usersCreatedAtColumn = await getUsersCreatedAtColumn();
  const hasMagazineLandings = await getMagazineLandingsTableExists();

  const registrationsDailyJoinSql = usersCreatedAtColumn
    ? `
      LEFT JOIN (
        SELECT DATE(${usersCreatedAtColumn}) AS day_date, COUNT(*) AS registrations
        FROM users
        WHERE ${usersCreatedAtColumn} >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 45 DAY)
        GROUP BY DATE(${usersCreatedAtColumn})
      ) reg ON reg.day_date = metrics.day_date
    `
    : `
      LEFT JOIN (SELECT NULL AS day_date, 0 AS registrations WHERE 1 = 0) reg ON reg.day_date = metrics.day_date
    `;

  const magazineLandingsDailyJoinSql = hasMagazineLandings
    ? `
    LEFT JOIN (
      SELECT DATE(l.landed_at) AS day_date, COUNT(*) AS magazine_external_landings
      FROM magazine_article_external_landings l
      WHERE l.landed_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 45 DAY)
        AND l.manually_excluded = 0
        AND NOT EXISTS (
          SELECT 1
          FROM analytics_events ae
          WHERE ae.visitor_id = l.visitor_id
            AND ae.is_suspected_bot = 1
          LIMIT 1
        )
      GROUP BY DATE(l.landed_at)
    ) mag_landings ON mag_landings.day_date = metrics.day_date
  `
    : `
      LEFT JOIN (SELECT NULL AS day_date, 0 AS magazine_external_landings WHERE 1 = 0) mag_landings ON mag_landings.day_date = metrics.day_date
    `;

  // Refresh last 45 days of daily rollups from raw analytics_events
  await prisma.$executeRawUnsafe(`
    INSERT INTO admin_dashboard_analytics_daily (
      day_date, page_views, video_views, unique_visitors, return_visits,
      magazine_external_landings, new_visitors, repeat_visitors,
      total_sessions, auth_events, registrations
    )
    SELECT
      metrics.day_date,
      metrics.page_views,
      metrics.video_views,
      metrics.unique_visitors,
      metrics.return_visits,
      COALESCE(mag_landings.magazine_external_landings, 0),
      metrics.new_visitors,
      metrics.repeat_visitors,
      metrics.total_sessions,
      COALESCE(auth.auth_events, 0),
      COALESCE(reg.registrations, 0)
    FROM (
      SELECT
        ev.day_date,
        SUM(CASE WHEN ev.event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views,
        SUM(CASE WHEN ev.event_type = 'video_view' THEN 1 ELSE 0 END) AS video_views,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' THEN ev.visitor_id END) AS unique_visitors,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' AND ev.is_new_visitor = 0 THEN ev.visitor_id END) AS return_visits,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' AND ev.is_new_visitor = 1 THEN ev.visitor_id END) AS new_visitors,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' AND ev.is_new_visitor = 0 THEN ev.visitor_id END) AS repeat_visitors,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' THEN ev.session_id END) AS total_sessions
      FROM (
        SELECT
          DATE(ae.created_at) AS day_date,
          ae.event_type,
          ae.visitor_id,
          ae.session_id,
          ae.is_new_visitor
        FROM analytics_events ae
        WHERE ae.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 45 DAY)
          AND ae.is_suspected_bot = 0
          AND ae.manually_excluded = 0
      ) ev
      GROUP BY ev.day_date
    ) metrics
    LEFT JOIN (
      SELECT DATE(created_at) AS day_date, COUNT(*) AS auth_events
      FROM auth_audit_logs
      WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 45 DAY)
        AND success = 1
        AND action IN ('login', 'register')
        AND manually_excluded = 0
      GROUP BY DATE(created_at)
    ) auth ON auth.day_date = metrics.day_date
    ${registrationsDailyJoinSql}
    ${magazineLandingsDailyJoinSql}
    ON DUPLICATE KEY UPDATE
      page_views = VALUES(page_views),
      video_views = VALUES(video_views),
      unique_visitors = VALUES(unique_visitors),
      return_visits = VALUES(return_visits),
      magazine_external_landings = VALUES(magazine_external_landings),
      new_visitors = VALUES(new_visitors),
      repeat_visitors = VALUES(repeat_visitors),
      total_sessions = VALUES(total_sessions),
      auth_events = VALUES(auth_events),
      registrations = VALUES(registrations),
      updated_at = CURRENT_TIMESTAMP(3)
  `);

  // Refresh last 72 hours of hourly analytics rollups
  await prisma.$executeRawUnsafe(`
    INSERT INTO admin_dashboard_analytics_hourly (
      bucket_start,
      page_views,
      video_views,
      unique_visitors,
      return_visits
    )
    SELECT
      bucket_start,
      SUM(CASE WHEN event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views,
      SUM(CASE WHEN event_type = 'video_view' THEN 1 ELSE 0 END) AS video_views,
      COUNT(DISTINCT CASE WHEN event_type = 'page_view' THEN visitor_id END) AS unique_visitors,
      COUNT(DISTINCT CASE WHEN event_type = 'page_view' AND is_new_visitor = 0 THEN visitor_id END) AS return_visits
    FROM (
      SELECT
        ${HOURLY_BUCKET_SELECT_EXPR} AS bucket_start,
        event_type,
        visitor_id,
        is_new_visitor
      FROM analytics_events
      WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 72 HOUR)
        AND is_suspected_bot = 0
        AND manually_excluded = 0
    ) analytics_events_by_hour
    GROUP BY bucket_start
    ON DUPLICATE KEY UPDATE
      page_views = VALUES(page_views),
      video_views = VALUES(video_views),
      unique_visitors = VALUES(unique_visitors),
      return_visits = VALUES(return_visits),
      updated_at = CURRENT_TIMESTAMP(3)
  `);

  // Refresh last 72 hours of hourly auth rollups
  await prisma.$executeRawUnsafe(`
    INSERT INTO admin_dashboard_auth_hourly (bucket_start, auth_events)
    SELECT
      bucket_start,
      COUNT(*) AS auth_events
    FROM (
      SELECT
        ${HOURLY_BUCKET_SELECT_EXPR} AS bucket_start
      FROM auth_audit_logs
      WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 72 HOUR)
        AND success = 1
        AND action IN ('login', 'register')
        AND manually_excluded = 0
    ) auth_audit_logs_by_hour
    GROUP BY bucket_start
    ON DUPLICATE KEY UPDATE
      auth_events = VALUES(auth_events),
      updated_at = CURRENT_TIMESTAMP(3)
  `);

  // Prune stale hourly rows older than 35 days
  await Promise.all([
    prisma.$executeRawUnsafe(`DELETE FROM admin_dashboard_analytics_hourly WHERE bucket_start < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 35 DAY)`),
    prisma.$executeRawUnsafe(`DELETE FROM admin_dashboard_auth_hourly WHERE bucket_start < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 35 DAY)`),
  ]);
}

// ---------------------------------------------------------------------------
// Audience analytics (frequency distribution + retention cohorts)
//
// Previously computed live inside the Next.js dashboard route on EVERY request
// (apps/web/app/api/admin/dashboard/route.ts `loadAudienceData`) — 11 heavy
// COUNT(DISTINCT ...) full scans over analytics_events per dashboard refresh,
// which was the dominant production DB load (1.2M+ slow queries). Moved here so
// they run once per maintenance tick (every 15 min) and are stored in
// admin_dashboard_cache. The route now reads `payload.audience` from cache
// instead of recomputing. Keep these queries in sync with the route's
// `loadAudienceData` / `loadAudienceWindow` fallback.
// ---------------------------------------------------------------------------

function buildFrequencyLabel(days) {
  if (days >= 21) return "21+ days";
  if (days >= 15) return "15+ days";
  if (days >= 11) return "11+ days";
  if (days >= 8) return "8+ days";
  if (days >= 6) return "6+ days";
  if (days >= 5) return "5+ days";
  if (days >= 4) return "4+ days";
  if (days >= 3) return "3+ days";
  if (days >= 2) return "2+ days";
  return "1+ day";
}

function buildFrequencyDistribution(freqRows) {
  const sorted = [...freqRows].sort(
    (a, b) => Number(b.days_visited) - Number(a.days_visited),
  );

  const thresholds = [21, 15, 11, 8, 6, 5, 4, 3, 2, 1];
  const cumulativeBuckets = [];

  let runningTotal = 0;
  for (const threshold of thresholds) {
    while (sorted.length > 0 && Number(sorted[0].days_visited) >= threshold) {
      runningTotal += Number(sorted[0].people);
      sorted.shift();
    }
    if (runningTotal > 0) {
      cumulativeBuckets.push({
        label: buildFrequencyLabel(threshold),
        daysMin: threshold,
        daysMax: 999,
        people: runningTotal,
      });
    }
  }

  return cumulativeBuckets.reverse();
}

function extractRetention(rows, label) {
  const row = rows[0];
  if (!row) {
    return { label, cohortSize: 0, returned: 0, rate: 0 };
  }

  const cohortSize = Number(row.cohort_size);
  const returned = Number(row.returned);
  const rate = cohortSize > 0 ? Math.round((returned / cohortSize) * 100) : 0;

  return { label, cohortSize, returned, rate };
}

async function computeAudienceWindow(days) {
  const [freqRows, returningCountRows, totalVisitorRows] = await Promise.all([
    prisma.$queryRawUnsafe(`
      SELECT days_visited, COUNT(*) AS people
      FROM (
        SELECT COALESCE(CAST(user_id AS CHAR), visitor_id) AS identity_val,
               COUNT(DISTINCT DATE(created_at)) AS days_visited
        FROM analytics_events
        WHERE event_type = 'page_view'
          AND is_new_visitor = 0
          AND is_suspected_bot = 0
          AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${days} DAY)
        GROUP BY identity_val
      ) t
      GROUP BY days_visited
      ORDER BY days_visited ASC
    `).catch(() => []),
    prisma.$queryRawUnsafe(`
      SELECT COUNT(DISTINCT COALESCE(CAST(user_id AS CHAR), visitor_id)) AS count
      FROM analytics_events
      WHERE event_type = 'page_view'
        AND is_new_visitor = 0
        AND is_suspected_bot = 0
        AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${days} DAY)
    `).catch(() => []),
    prisma.$queryRawUnsafe(`
      SELECT COUNT(DISTINCT COALESCE(CAST(user_id AS CHAR), visitor_id)) AS count
      FROM analytics_events
      WHERE event_type = 'page_view'
        AND is_suspected_bot = 0
        AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ${days} DAY)
    `).catch(() => []),
  ]);

  return {
    frequencyDistribution: buildFrequencyDistribution(freqRows),
    returningVisitorCount: toNumber(returningCountRows[0]?.count),
    totalVisitorCount: toNumber(totalVisitorRows[0]?.count),
  };
}

async function computeAudienceData() {
  const nowIso = new Date().toISOString();

  const [window30, window60, window90, retention7Rows, retention30Rows] = await Promise.all([
    computeAudienceWindow(30),
    computeAudienceWindow(60),
    computeAudienceWindow(90),
    prisma.$queryRawUnsafe(`
      SELECT
        COUNT(DISTINCT cohort.identity_val) AS cohort_size,
        COUNT(DISTINCT returnees.identity_val) AS returned
      FROM (
        SELECT DISTINCT COALESCE(CAST(user_id AS CHAR), visitor_id) AS identity_val
        FROM analytics_events
        WHERE event_type = 'page_view'
          AND is_new_visitor = 1
          AND is_suspected_bot = 0
          AND DATE(created_at) = DATE_SUB(UTC_DATE(), INTERVAL 7 DAY)
      ) cohort
      LEFT JOIN (
        SELECT DISTINCT COALESCE(CAST(user_id AS CHAR), visitor_id) AS identity_val
        FROM analytics_events
        WHERE event_type = 'page_view'
          AND is_new_visitor = 0
          AND is_suspected_bot = 0
          AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)
      ) returnees ON returnees.identity_val = cohort.identity_val
    `).catch(() => []),
    prisma.$queryRawUnsafe(`
      SELECT
        COUNT(DISTINCT cohort.identity_val) AS cohort_size,
        COUNT(DISTINCT returnees.identity_val) AS returned
      FROM (
        SELECT DISTINCT COALESCE(CAST(user_id AS CHAR), visitor_id) AS identity_val
        FROM analytics_events
        WHERE event_type = 'page_view'
          AND is_new_visitor = 1
          AND is_suspected_bot = 0
          AND DATE(created_at) = DATE_SUB(UTC_DATE(), INTERVAL 30 DAY)
      ) cohort
      LEFT JOIN (
        SELECT DISTINCT COALESCE(CAST(user_id AS CHAR), visitor_id) AS identity_val
        FROM analytics_events
        WHERE event_type = 'page_view'
          AND is_new_visitor = 0
          AND is_suspected_bot = 0
          AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)
      ) returnees ON returnees.identity_val = cohort.identity_val
    `).catch(() => []),
  ]);

  const retentionCohorts = [
    extractRetention(retention7Rows, "7-day"),
    extractRetention(retention30Rows, "30-day"),
  ];

  return {
    generatedAt: nowIso,
    frequencyDistribution: window30.frequencyDistribution,
    retentionCohorts,
    returningVisitorCount: window30.returningVisitorCount,
    totalVisitorCount: window30.totalVisitorCount,
    window60: {
      frequencyDistribution: window60.frequencyDistribution,
      returningVisitorCount: window60.returningVisitorCount,
      totalVisitorCount: window60.totalVisitorCount,
    },
    window90: {
      frequencyDistribution: window90.frequencyDistribution,
      returningVisitorCount: window90.returningVisitorCount,
      totalVisitorCount: window90.totalVisitorCount,
    },
  };
}

async function computeAdminDashboardData() {
  const startedAt = Date.now();

  const [userCounts, videos, artists, categories, hourlyAnalyticsRows, hourlyAuthRows] = await Promise.all([
    prisma.$queryRaw`
      SELECT
        COUNT(*) AS users,
        SUM(CASE WHEN email IS NOT NULL AND TRIM(email) <> '' THEN 1 ELSE 0 END) AS registeredUsers,
        SUM(CASE WHEN email IS NULL OR TRIM(email) = '' THEN 1 ELSE 0 END) AS anonymousUsers
      FROM users
    `.catch(() => []),
    prisma.video.count().catch(() => 0),
    prisma.artist.count().catch(() => 0),
    prisma.genreCard.count().catch(() => 0),
    prisma.$queryRaw`
      SELECT
        bucket_start AS bucketStart,
        page_views AS pageViews,
        video_views AS videoViews,
        unique_visitors AS uniqueVisitors,
        return_visits AS returnVisits
      FROM admin_dashboard_analytics_hourly
      WHERE bucket_start >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 72 HOUR)
      ORDER BY bucket_start ASC
    `.catch(() => []),
    prisma.$queryRaw`
      SELECT
        bucket_start AS bucketStart,
        auth_events AS authEvents
      FROM admin_dashboard_auth_hourly
      WHERE bucket_start >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 72 HOUR)
      ORDER BY bucket_start ASC
    `.catch(() => []),
  ]);

  const users = toNumber(userCounts[0]?.users);
  const registeredUsers = toNumber(userCounts[0]?.registeredUsers);
  const anonymousUsers = toNumber(userCounts[0]?.anonymousUsers);

  // Merge hourly analytics/auth into dashboard-compatible buckets
  function toIsoString(value) {
    const parsed = value instanceof Date ? value : new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  }
  function toSafeNumber(value) {
    const numeric = Number(value ?? 0);
    return Number.isFinite(numeric) ? numeric : 0;
  }
  const authByBucketStart = new Map();
  const analyticsByBucketStart = new Map();
  const bucketStarts = new Set();
  for (const row of hourlyAuthRows) {
    const bucketStartIso = toIsoString(row.bucketStart);
    if (!bucketStartIso) continue;
    authByBucketStart.set(bucketStartIso, toSafeNumber(row.authEvents));
    bucketStarts.add(bucketStartIso);
  }
  for (const row of hourlyAnalyticsRows) {
    const bucketStartIso = toIsoString(row.bucketStart);
    if (!bucketStartIso) continue;
    analyticsByBucketStart.set(bucketStartIso, {
      pageViews: toSafeNumber(row.pageViews),
      videoViews: toSafeNumber(row.videoViews),
      uniqueVisitors: toSafeNumber(row.uniqueVisitors),
      returnVisits: toSafeNumber(row.returnVisits),
      magazineExternalLandings: toSafeNumber(row.magazineExternalLandings),
    });
    bucketStarts.add(bucketStartIso);
  }
  const hourlyRecent = Array.from(bucketStarts)
    .map((bucketStartIso) => {
      const analytics = analyticsByBucketStart.get(bucketStartIso);
      return {
        bucketStart: bucketStartIso,
        pageViews: analytics?.pageViews ?? 0,
        videoViews: analytics?.videoViews ?? 0,
        uniqueVisitors: analytics?.uniqueVisitors ?? 0,
        returnVisits: analytics?.returnVisits ?? 0,
        magazineExternalLandings: analytics?.magazineExternalLandings ?? 0,
        authEvents: authByBucketStart.get(bucketStartIso) ?? 0,
      };
    })
    .sort((a, b) => a.bucketStart.localeCompare(b.bucketStart));

  const locations = await prisma.$queryRaw`
    SELECT location, COUNT(*) AS count
    FROM users
    WHERE location IS NOT NULL
      AND TRIM(location) <> ''
    GROUP BY location
    ORDER BY COUNT(*) DESC
    LIMIT 20
  `.catch(() => []);

  const [authAuditCounters, metadataQuality, ingestVelocity, groqDailySpend] = await Promise.all([
    prisma.$queryRaw`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS success,
        SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS failed,
        COUNT(DISTINCT ip_address) AS uniqueIps,
        COUNT(DISTINCT user_id) AS uniqueUsers
      FROM auth_audit_logs
      WHERE created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)
    `.catch(() => []),
    prisma.$queryRaw`
      SELECT
        COUNT(*) AS availableVideos,
        SUM(CASE WHEN parseMethod IS NULL OR parseMethod = '' THEN 1 ELSE 0 END) AS checkFailedEntries,
        SUM(CASE WHEN parseMethod IS NULL OR (
          parseMethod <> 'groq-llm-artist-inference'
          AND parseMethod <> 'groq-llm-track-inference'
          AND parseMethod <> 'groq-llm-album-inference'
          AND parseMethod <> 'groq-llm-live-inference'
          AND parseMethod <> 'groq-error'
        ) THEN 1 ELSE 0 END) AS missingMetadata,
        SUM(CASE WHEN parseConfidence < 0.5 AND parseConfidence > 0 THEN 1 ELSE 0 END) AS lowConfidence,
        SUM(CASE WHEN parsedVideoType = 'unknown-type' THEN 1 ELSE 0 END) AS unknownType
      FROM videos
    `.catch(() => []),
    prisma.$queryRaw`
      SELECT DATE(createdAt) AS day, COUNT(*) AS count
      FROM videos
      WHERE createdAt >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 14 DAY)
      GROUP BY DATE(createdAt)
      ORDER BY day DESC
      LIMIT 14
    `.catch(() => []),
    prisma.$queryRaw`
      SELECT
        DATE(parsedAt) AS day,
        SUM(CASE WHEN parseMethod LIKE 'groq-llm%' THEN 1 ELSE 0 END) AS classified,
        SUM(CASE WHEN parseMethod = 'groq-error' THEN 1 ELSE 0 END) AS errors
      FROM videos
      WHERE parseMethod LIKE 'groq%'
        AND parsedAt >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 14 DAY)
      GROUP BY DATE(parsedAt)
      ORDER BY day DESC
      LIMIT 14
    `.catch(() => []),
  ]);

  const auth24hRow = authAuditCounters[0];
  const metadataRow = metadataQuality[0];

  // Compute analytics from pre-computed daily table
  const dailyAnalyticsRows = await prisma.$queryRaw`
    SELECT
      day_date AS day,
      page_views AS pageViews,
      video_views AS videoViews,
      unique_visitors AS uniqueVisitors,
      return_visits AS returnVisits,
      magazine_external_landings AS magazineExternalLandings,
      new_visitors AS newVisitors,
      repeat_visitors AS repeatVisitors,
      total_sessions AS totalSessions,
      auth_events AS authEvents,
      registrations
    FROM admin_dashboard_analytics_daily
    ORDER BY day_date ASC
  `.catch(() => []);

  // -------------------------------------------------------------------------
  // Compute weekly / monthly / yearly series with genuine distinct counts
  // directly from analytics_events.  "return_visits" counts distinct
  // visitor_ids with is_new_visitor=0 in the period — same definition as
  // the daily rollup table.  This is the standard analytics definition:
  // visitors who have visited before (at any point in history), regardless
  // of how many days they visited this period.
  //
  // NOTE: use $queryRawUnsafe because the time-window literals are
  // hardcoded constants, not user input.
  // -------------------------------------------------------------------------

  const [weeklySeriesRaw, monthlySeriesRaw, yearlySeriesRaw] = await Promise.all([
    // --- Weekly series (90-day window) ----------------------------------
    prisma.$queryRawUnsafe(`
      SELECT
        ev.period_start,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' THEN ev.visitor_id END) AS unique_visitors,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' AND ev.is_new_visitor = 0 THEN ev.visitor_id END) AS return_visits,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' AND ev.is_new_visitor = 1 THEN ev.visitor_id END) AS new_visitors,
        SUM(CASE WHEN ev.event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views,
        SUM(CASE WHEN ev.event_type = 'video_view' THEN 1 ELSE 0 END) AS video_views,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' THEN ev.session_id END) AS total_sessions
      FROM (
        SELECT
          DATE_SUB(DATE(ae.created_at), INTERVAL (DAYOFWEEK(ae.created_at) + 5) % 7 DAY) AS period_start,
          ae.event_type,
          ae.visitor_id,
          ae.session_id,
          ae.is_new_visitor
        FROM analytics_events ae
        WHERE ae.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 90 DAY)
          AND ae.is_suspected_bot = 0
          AND ae.manually_excluded = 0
      ) ev
      GROUP BY ev.period_start
      ORDER BY ev.period_start ASC
    `).catch(() => []),

    // --- Monthly series (~2-year window) --------------------------------
    prisma.$queryRawUnsafe(`
      SELECT
        ev.period_start,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' THEN ev.visitor_id END) AS unique_visitors,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' AND ev.is_new_visitor = 0 THEN ev.visitor_id END) AS return_visits,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' AND ev.is_new_visitor = 1 THEN ev.visitor_id END) AS new_visitors,
        SUM(CASE WHEN ev.event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views,
        SUM(CASE WHEN ev.event_type = 'video_view' THEN 1 ELSE 0 END) AS video_views,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' THEN ev.session_id END) AS total_sessions
      FROM (
        SELECT
          DATE_FORMAT(ae.created_at, '%Y-%m-01') AS period_start,
          ae.event_type,
          ae.visitor_id,
          ae.session_id,
          ae.is_new_visitor
        FROM analytics_events ae
        WHERE ae.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 730 DAY)
          AND ae.is_suspected_bot = 0
          AND ae.manually_excluded = 0
      ) ev
      GROUP BY ev.period_start
      ORDER BY ev.period_start ASC
    `).catch(() => []),

    // --- Yearly series (~5-year window) ---------------------------------
    prisma.$queryRawUnsafe(`
      SELECT
        ev.period_start,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' THEN ev.visitor_id END) AS unique_visitors,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' AND ev.is_new_visitor = 0 THEN ev.visitor_id END) AS return_visits,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' AND ev.is_new_visitor = 1 THEN ev.visitor_id END) AS new_visitors,
        SUM(CASE WHEN ev.event_type = 'page_view' THEN 1 ELSE 0 END) AS page_views,
        SUM(CASE WHEN ev.event_type = 'video_view' THEN 1 ELSE 0 END) AS video_views,
        COUNT(DISTINCT CASE WHEN ev.event_type = 'page_view' THEN ev.session_id END) AS total_sessions
      FROM (
        SELECT
          YEAR(ae.created_at) AS period_start,
          ae.event_type,
          ae.visitor_id,
          ae.session_id,
          ae.is_new_visitor
        FROM analytics_events ae
        WHERE ae.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1825 DAY)
          AND ae.is_suspected_bot = 0
          AND ae.manually_excluded = 0
      ) ev
      GROUP BY ev.period_start
      ORDER BY ev.period_start ASC
    `).catch(() => []),
  ]);

  // Auth events & magazine landings are simple event counts (not distincts),
  // so summing from the daily rollup is correct.  Build a lookup map.
  const dailyAuthLandingsByDay = new Map();
  for (const row of dailyAnalyticsRows) {
    const dayStr = row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day);
    dailyAuthLandingsByDay.set(dayStr, {
      authEvents: toNumber(row.authEvents),
      magazineExternalLandings: toNumber(row.magazineExternalLandings),
    });
  }

  function sumSessionsFromDaily(periodStartIso, periodEndIso) {
    let authEvents = 0;
    let magazineExternalLandings = 0;
    let sessions = 0;
    for (const [dayStr, values] of dailyAuthLandingsByDay) {
      if (dayStr >= periodStartIso && dayStr < periodEndIso) {
        authEvents += values.authEvents;
        magazineExternalLandings += values.magazineExternalLandings;
        sessions += values.sessions;
      }
    }
    return { authEvents, magazineExternalLandings, sessions };
  }

  // Also index sessions from daily rollup
  for (const row of dailyAnalyticsRows) {
    const dayStr = row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day);
    const entry = dailyAuthLandingsByDay.get(dayStr);
    if (entry) {
      entry.sessions = toNumber(row.totalSessions);
    }
  }

  function buildPeriodBucket(periodStart, periodEnd, label, row) {
    const { authEvents, magazineExternalLandings, sessions } = sumSessionsFromDaily(
      periodStart.toISOString().slice(0, 10),
      periodEnd.toISOString().slice(0, 10),
    );
    return {
      bucketStart: periodStart.toISOString(),
      bucketEnd: periodEnd.toISOString(),
      label,
      pageViews: toNumber(row.page_views),
      videoViews: toNumber(row.video_views),
      uniqueVisitors: toNumber(row.unique_visitors),
      returnVisits: toNumber(row.return_visits),
      newVisitors: toNumber(row.new_visitors),
      sessions: sessions || toNumber(row.total_sessions),
      magazineExternalLandings,
      authEvents,
    };
  }

  const weeklySeries = weeklySeriesRaw.reduce((acc, row) => {
    if (row.period_start == null) return acc;
    const periodStart = row.period_start instanceof Date ? row.period_start : new Date(row.period_start);
    if (isNaN(periodStart.getTime())) return acc;
    const periodEnd = new Date(periodStart);
    periodEnd.setUTCDate(periodEnd.getUTCDate() + 7);
    const endLabel = new Date(periodEnd.getTime() - 86400000).toISOString().slice(0, 10);
    acc.push(buildPeriodBucket(periodStart, periodEnd, `${periodStart.toISOString().slice(0, 10)} to ${endLabel}`, row));
    return acc;
  }, []);

  const monthlySeries = monthlySeriesRaw.map((row) => {
    const periodStartStr = String(row.period_start);
    const [year, month] = periodStartStr.split("-").map(Number);
    const periodStart = new Date(Date.UTC(year, month - 1, 1));
    const periodEnd = new Date(Date.UTC(year, month, 1));
    return buildPeriodBucket(periodStart, periodEnd, `${year}-${String(month).padStart(2, "0")}`, row);
  });

  const yearlySeries = yearlySeriesRaw.map((row) => {
    const year = Number(row.period_start);
    const periodStart = new Date(Date.UTC(year, 0, 1));
    const periodEnd = new Date(Date.UTC(year + 1, 0, 1));
    return buildPeriodBucket(periodStart, periodEnd, String(year), row);
  });

  // -------------------------------------------------------------------------

  // Active hours — when are people actually on the site?
  const activeHoursRaw = await prisma.$queryRaw`
    SELECT
      HOUR(created_at) AS hour,
      COUNT(*) AS events
    FROM analytics_events
    WHERE event_type = 'page_view'
      AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 14 DAY)
    GROUP BY HOUR(created_at)
    ORDER BY hour ASC
  `.catch(() => []);
  const activeHours = activeHoursRaw.map((r) => ({ hour: Number(r.hour), events: toNumber(r.events) }));

  const recentCutoffMs = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const recentDailyRows = dailyAnalyticsRows.filter((row) => {
    const rowDate = row.day instanceof Date ? row.day : new Date(row.day);
    return rowDate.getTime() >= recentCutoffMs;
  });

  const wikiCacheCount = await (async () => {
    try {
      const cacheDir = path.join(__dirname, "..", "apps", "web", ".cache", "artist-wiki");
      const files = await fs.readdir(cacheDir).catch(() => []);
      return files.filter((f) => f.endsWith(".json")).length;
    } catch {
      return 0;
    }
  })();

  const audience = await computeAudienceData();

  const payload = {
    ok: true,
    meta: {
      durationMs: Date.now() - startedAt,
      generatedAt: new Date().toISOString(),
      computedAtMs: Date.now(),
    },
    counts: {
      users,
      registeredUsers,
      anonymousUsers,
      videos,
      artists,
      categories,
    },
    locations: locations.map((row) => ({
      location: row.location,
      count: toNumber(row.count),
    })),
    analytics: {
      daily: recentDailyRows.map((row) => ({
        day: row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day),
        pageViews: toNumber(row.pageViews),
        videoViews: toNumber(row.videoViews),
        uniqueVisitors: toNumber(row.uniqueVisitors),
        returnVisits: toNumber(row.returnVisits),
        newVisitors: toNumber(row.newVisitors),
        magazineExternalLandings: toNumber(row.magazineExternalLandings),
        authEvents: toNumber(row.authEvents),
      })),
      hourlyRecent,
      series: {
        allTime: yearlySeries,
        monthly: monthlySeries,
        weekly: weeklySeries,
        daily: dailyAnalyticsRows.map((row) => {
          const dayStr = row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day);
          const dayDate = new Date(`${dayStr}T00:00:00.000Z`);
          const nextDay = new Date(dayDate);
          nextDay.setUTCDate(nextDay.getUTCDate() + 1);
          return {
            bucketStart: dayDate.toISOString(),
            bucketEnd: nextDay.toISOString(),
            label: dayStr,
            pageViews: toNumber(row.pageViews),
            videoViews: toNumber(row.videoViews),
            uniqueVisitors: toNumber(row.uniqueVisitors),
            returnVisits: toNumber(row.returnVisits),
            newVisitors: toNumber(row.newVisitors),
            sessions: toNumber(row.totalSessions),
            magazineExternalLandings: toNumber(row.magazineExternalLandings),
            authEvents: toNumber(row.authEvents),
          };
        }),
      },
      newVsRepeat: {
        newVisitors: recentDailyRows.reduce((sum, row) => sum + toNumber(row.newVisitors), 0),
        repeatVisitors: recentDailyRows.reduce((sum, row) => sum + toNumber(row.repeatVisitors), 0),
      },
      registrationsPerDay: recentDailyRows.map((row) => ({
        day: row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day),
        count: toNumber(row.registrations),
      })),
      totals: {
        pageViews: recentDailyRows.reduce((sum, row) => sum + toNumber(row.pageViews), 0),
        videoViews: recentDailyRows.reduce((sum, row) => sum + toNumber(row.videoViews), 0),
        uniqueVisitors: recentDailyRows.reduce((sum, row) => sum + toNumber(row.uniqueVisitors), 0),
        sessions: recentDailyRows.reduce((sum, row) => sum + toNumber(row.totalSessions), 0),
      },
      engagement: {
        pagesPerSession: recentDailyRows.reduce((sum, row) => sum + toNumber(row.pageViews), 0)
          / Math.max(1, recentDailyRows.reduce((sum, row) => sum + toNumber(row.totalSessions), 0)),
        videosPerSession: recentDailyRows.reduce((sum, row) => sum + toNumber(row.videoViews), 0)
          / Math.max(1, recentDailyRows.reduce((sum, row) => sum + toNumber(row.totalSessions), 0)),
      },
    },
    insights: {
      auth24h: {
        total: toNumber(auth24hRow?.total),
        success: toNumber(auth24hRow?.success),
        failed: toNumber(auth24hRow?.failed),
        uniqueIps: toNumber(auth24hRow?.uniqueIps),
        uniqueUsers: toNumber(auth24hRow?.uniqueUsers),
      },
      metadataQuality: {
        availableVideos: toNumber(metadataRow?.availableVideos),
        checkFailedEntries: toNumber(metadataRow?.checkFailedEntries),
        missingMetadata: toNumber(metadataRow?.missingMetadata),
        lowConfidence: toNumber(metadataRow?.lowConfidence),
        unknownType: toNumber(metadataRow?.unknownType),
      },
      ingestVelocity: ingestVelocity.map((row) => ({
        day: row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day),
        count: toNumber(row.count),
      })),
      groqSpend: {
        wikiCacheCount,
        daily: groqDailySpend.map((row) => ({
          day: row.day instanceof Date ? row.day.toISOString().slice(0, 10) : String(row.day),
          classified: toNumber(row.classified),
          errors: toNumber(row.errors),
        })),
      },
      activeHours,
    },
    audience,
  };

  return payload;
}

async function updateAdminDashboardCache() {
  const payload = await computeAdminDashboardData();
  const payloadJson = JSON.stringify(payload);

  // Insert or update the cache
  await prisma.$executeRawUnsafe(`
    INSERT INTO admin_dashboard_cache (id, payload, computed_at)
    VALUES (1, ?, UTC_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE
      payload = VALUES(payload),
      computed_at = VALUES(computed_at)
  `, payloadJson);

  console.log(`✓ Admin dashboard cache updated (${payloadJson.length} bytes)`);
  return payload;
}

export async function maintainAdminDashboardCache() {
  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set. Cannot maintain admin dashboard cache without a database.");
  }

  prisma = new PrismaClient({
    adapter: new PrismaMariaDb(databaseUrl),
    errorFormat: "pretty",
  });

  try {
    console.log("Ensuring admin dashboard cache table...");
    await ensureAdminDashboardCacheTable();

    console.log("Classifying suspected bot traffic...");
    await classifySuspectedBotTraffic().catch((err) => {
      console.warn("Bot classification failed (non-fatal):", err?.message ?? err);
    });

    console.log("Refreshing analytics rollup tables...");
    await refreshRollupTables().catch((err) => {
      // Non-fatal: stale rollups are better than a failed cache write
      console.warn("Rollup refresh failed (non-fatal):", err?.message ?? err);
    });

    console.log("Computing and storing admin dashboard data...");
    const payload = await updateAdminDashboardCache();

    console.log(`Cache contains ${Object.keys(payload).length} top-level keys`);
    console.log(`✓ Admin dashboard cache maintenance complete`);
  } catch (error) {
    console.error("✗ Error maintaining admin dashboard cache:", error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
    prisma = undefined;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void maintainAdminDashboardCache();
}