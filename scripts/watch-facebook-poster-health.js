#!/usr/bin/env node

"use strict";

// ===========================================================================
// watch-facebook-poster-health.js
//
// Detects a silently-broken Facebook browser poster.
//
// The 2026-12-09 failure mode: Facebook changed its composer from two-step
// (Next -> Post) to single-step (Post only). Every poster run then failed at
// "Could not find the Facebook Next span" for 22 days with no signal, because
// the script only ever wrote state on success. A dying poster looked the same
// as an idle one.
//
// This watchdog reads each mode's state file and flags:
//   1. a failure streak (consecutiveFailures >= threshold), or
//   2. a stale poster (no successful check/post in the expected window).
//
// Exit code 1 when any mode is unhealthy, so a scheduler surfaces it.
// Optional webhook: set FB_POSTER_ALERT_WEBHOOK to POST a JSON summary.
//
// Usage:
//   node scripts/watch-facebook-poster-health.js
//   node scripts/watch-facebook-poster-health.js --state-dir=/path --max-age-hours=24
// ===========================================================================

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

function parseArgs(argv) {
  const args = {};
  for (const arg of argv.slice(2)) {
    const m = arg.match(/^--([a-zA-Z0-9-]+)(?:=(.*))?$/);
    if (m) args[m[1]] = m[2] ?? true;
  }
  return args;
}

const args = parseArgs(process.argv);

const STATE_DIR = path.resolve(
  args["state-dir"] ||
    process.env.FB_BROWSER_POST_STATE_DIR ||
    path.join(os.homedir(), ".local", "state", "yehthatrocks"),
);

// Expected cadence per mode (hours) before a check counts as stale. The
// magazine poster runs every 6h, so a 24h window tolerates a couple of misses
// while still catching a hard failure within a day.
const DEFAULT_MAX_AGE_HOURS = Number(args["max-age-hours"] || 24);
const FAILURE_STREAK_THRESHOLD = Number(args["failure-threshold"] || 2);

const MODE_MAX_AGE_HOURS = {
  magazine: 24,
  spotlight: 12,
  versus: 36,
  discussion: 36,
  roundup: 36,
  trivia: 72,
};

async function postWebhook(webhookUrl, payload) {
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      console.error(`[watch] webhook returned HTTP ${res.status}`);
    }
  } catch (error) {
    console.error(`[watch] webhook failed: ${error && error.message ? error.message : error}`);
  }
}

function readModeState(stateFile) {
  try {
    const raw = fs.readFileSync(stateFile, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function newestPostedAt(state) {
  const posted = Array.isArray(state.posted) ? state.posted : [];
  let newest = 0;
  for (const entry of posted) {
    const ts = Date.parse(entry.postedAt);
    if (Number.isFinite(ts) && ts > newest) newest = ts;
  }
  return newest;
}

function ageHours(timestampMs) {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return null;
  return (Date.now() - timestampMs) / (60 * 60 * 1000);
}

function findStateFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith("-facebook-browser-state.json"))
    .map((name) => ({
      file: path.join(dir, name),
      mode: name.replace(/-facebook-browser-state\.json$/, ""),
    }));
}

async function main() {
  const stateFiles = findStateFiles(STATE_DIR);
  if (stateFiles.length === 0) {
    console.log(`[watch] no poster state files found in ${STATE_DIR}`);
    process.exit(0);
  }

  const problems = [];
  const summary = [];

  for (const { file, mode } of stateFiles) {
    const state = readModeState(file);
    if (!state) {
      problems.push({ mode, reason: "state-file-unreadable", file });
      continue;
    }

    const consecutiveFailures = Number(state.consecutiveFailures || 0);
    const maxAgeHours = MODE_MAX_AGE_HOURS[mode] || DEFAULT_MAX_AGE_HOURS;

    // Prefer lastFailureAt (written on failure) over lastCheckedAt for
    // freshness: lastCheckedAt is only stamped on a successful check/post.
    const lastSuccessMs = newestPostedAt(state);
    const lastCheckedMs = Date.parse(state.lastCheckedAt || "");
    const referenceMs = Math.max(lastSuccessMs || 0, Number.isFinite(lastCheckedMs) ? lastCheckedMs : 0);
    const staleHours = ageHours(referenceMs);

    summary.push({
      mode,
      consecutiveFailures,
      lastFailureAt: state.lastFailureAt || null,
      lastFailureMessage: state.lastFailureMessage || null,
      lastCheckedAt: state.lastCheckedAt || null,
      lastSeenSlug: state.lastSeenSlug || null,
      ageHours: staleHours == null ? null : Number(staleHours.toFixed(1)),
    });

    if (consecutiveFailures >= FAILURE_STREAK_THRESHOLD) {
      problems.push({
        mode,
        reason: "failure-streak",
        consecutiveFailures,
        lastFailureMessage: state.lastFailureMessage || null,
        lastFailureAt: state.lastFailureAt || null,
      });
      continue;
    }

    if (staleHours != null && staleHours > maxAgeHours) {
      problems.push({
        mode,
        reason: "stale",
        ageHours: Number(staleHours.toFixed(1)),
        maxAgeHours,
        lastSeenSlug: state.lastSeenSlug || null,
      });
    }
  }

  console.log(
    JSON.stringify(
      {
        stateDir: STATE_DIR,
        checkedAt: new Date().toISOString(),
        healthy: problems.length === 0,
        problems,
        summary,
      },
      null,
      2,
    ),
  );

  if (problems.length > 0) {
    const webhook = String(process.env.FB_POSTER_ALERT_WEBHOOK || "").trim();
    if (webhook) {
      await postWebhook(webhook, {
        text: `⚠️ Facebook poster unhealthy: ${problems
          .map((p) => `${p.mode} (${p.reason})`)
          .join(", ")}`,
        problems,
        checkedAt: new Date().toISOString(),
      });
    }
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(`[watch] ${error && error.stack ? error.stack : error}`);
  process.exit(2);
});
