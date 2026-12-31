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

  finishInvariantCheck({
    failures,
    failureHeader: "Facebook browser poster invariant check failed.",
    successMessage: "Facebook browser poster invariant check passed.",
  });
}

main();
