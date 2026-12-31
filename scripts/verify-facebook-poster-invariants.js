#!/usr/bin/env node

// Domain: unified Facebook browser poster composer flow.
// Guards the single-step composer fallback. Facebook periodically flips its
// Create Post dialog between a two-step (Next -> Post) and a single-step
// (Post only) flow. When the script hard-required a "Next" button, every post
// silently failed from 2026-12-09 onward. These assertions keep the fallback
// in place so a DOM change degrades gracefully instead of breaking posting.

const path = require("node:path");
const {
  readFileStrict,
  assertContains,
  assertNotContains,
  finishInvariantCheck,
} = require("./lib/test-harness");

const ROOT = process.cwd();
const FILE = path.join(ROOT, "scripts", "lib", "facebook-browser-utils.js");

function main() {
  const failures = [];
  const source = readFileStrict(FILE, ROOT);

  // clickNextSpan must detect an already-visible submit control when no Next
  // button exists, and must not throw in that case.
  assertContains(
    source,
    "async function clickNextSpan(page, { requireNext = false } = {})",
    "clickNextSpan accepts an optional requireNext guard",
    failures,
  );
  assertContains(
    source,
    'const submitLabelPattern = /^(post|publish|share now)$/i;',
    "clickNextSpan recognises a visible submit control as single-step composer",
    failures,
  );
  assertContains(
    source,
    "return { clicked: false, submitReady: true, match: \"aria-label-submit\" };",
    "clickNextSpan reports submitReady when the composer is single-step",
    failures,
  );
  assertContains(
    source,
    "if (result && result.submitReady && !requireNext)",
    "clickNextSpan returns (does not throw) on single-step composer",
    failures,
  );

  // runBrowserPostFlow must tolerate a missing Next step and continue to Post.
  assertContains(
    source,
    "const nextStep = await clickNextSpan(page);",
    "runBrowserPostFlow captures the Next step result",
    failures,
  );
  assertContains(
    source,
    "if (nextStep.clicked) {",
    "runBrowserPostFlow only waits for a second page when Next was clicked",
    failures,
  );
  assertContains(
    source,
    "Composer is single-step (no Next button) — continuing directly to Post.",
    "runBrowserPostFlow logs the single-step fallback path",
    failures,
  );
  // The old hard-fail must not be restored.
  assertContains(
    source,
    "Could not find the Facebook Next span or a submit control.",
    "clickNextSpan error message names both Next and submit control",
    failures,
  );

  // Failure telemetry: readState must carry consecutiveFailure fields so a
  // silent failure streak is observable in the mode state file.
  assertContains(
    source,
    "consecutiveFailures: 0,",
    "readState defaults consecutiveFailures",
    failures,
  );
  assertContains(
    source,
    "lastFailureMessage:",
    "readState carries lastFailureMessage",
    failures,
  );

  const postFile = path.join(ROOT, "scripts", "facebook-browser-post.js");
  const postSource = readFileStrict(postFile, ROOT);

  assertContains(
    postSource,
    "consecutiveFailures",
    "facebook-browser-post records consecutiveFailures in state",
    failures,
  );
  assertContains(
    postSource,
    "FAILED (consecutive failures:",
    "facebook-browser-post logs a failure streak counter",
    failures,
  );

  // The new-video poster carries its own copy of the composer flow and had the
  // same hard Next-step requirement (plus a probe that clicked Post before the
  // pause check). Guard both fixes there too.
  const newVideoFile = path.join(
    ROOT,
    "scripts",
    "facebook-group-new-video-browser-post.js",
  );
  const newVideoSource = readFileStrict(newVideoFile, ROOT);

  assertContains(
    newVideoSource,
    'const submitLabelPattern = /^(post|publish|share now)$/i;',
    "new-video poster recognises a visible submit control as single-step composer",
    failures,
  );
  assertContains(
    newVideoSource,
    'Could not find the Facebook Next span or a submit control.',
    "new-video poster error message names both Next and submit control",
    failures,
  );
  assertContains(
    newVideoSource,
    "const nextStep = await clickNextSpan(page);",
    "new-video poster checks for Next before submitting",
    failures,
  );
  assertContains(
    newVideoSource,
    "Composer is single-step (no Next button) — continuing directly to Post.",
    "new-video poster logs the single-step fallback path",
    failures,
  );
  assertNotContains(
    newVideoSource,
    'console.log("[new-video-browser-post] Looking for Post button (Page flow).");',
    "new-video poster no longer probes for Post by clicking it",
    failures,
  );

  finishInvariantCheck({
    failures,
    failureHeader: "Facebook browser poster invariant check failed.",
    successMessage: "Facebook browser poster invariant check passed.",
  });
}

main();
