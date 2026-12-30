#!/usr/bin/env node

// Domain: Numeric env parsing safety.
//
// Guards against numeric-separator string literals such as "3_600_000" being
// parsed with Number(). Numeric separators are only valid in JS numeric
// literals, not strings: Number("3_600_000") is NaN. A NaN delay passed to
// setTimeout fires after ~1ms — this previously closed every SSE chat stream
// immediately and broke live chat delivery.
//
// Also asserts the files that previously used raw `Number(process.env.X || "...")`
// parse env values through the NaN-safe helpers in lib/number-utils.ts.

const fs = require("node:fs");
const path = require("node:path");
const {
  readFileStrict,
  mapRelativeFiles,
  assertContains,
  assertNotContains,
  finishInvariantCheck,
} = require("./lib/test-harness");

const ROOT = process.cwd();
const APP_ROOT = path.join(ROOT, "apps", "web");

const SCAN_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const EXCLUDED_DIR_NAMES = new Set([
  ".next",
  "node_modules",
  ".turbo",
  "coverage",
  "dist",
  "build",
]);

// String literals like "3_600_000" or '30_000' — Number() returns NaN for these.
const NUMERIC_SEPARATOR_STRING_PATTERN = /(['"`])[0-9]+(?:_[0-9]+)+\1/;

const files = mapRelativeFiles(ROOT, {
  numberUtils: "apps/web/lib/number-utils.ts",
  chatStreamRoute: "apps/web/app/api/chat/stream/route.ts",
  categoriesNewSnapshots: "apps/web/lib/categories-new-snapshots.ts",
  catalogVisibilityInvalidation: "apps/web/lib/catalog-visibility-invalidation.ts",
});

function collectSourceFiles(dirPath, acc = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);

    if (entry.isDirectory()) {
      if (EXCLUDED_DIR_NAMES.has(entry.name)) {
        continue;
      }

      collectSourceFiles(fullPath, acc);
      continue;
    }

    if (entry.isFile() && SCAN_EXTENSIONS.has(path.extname(entry.name))) {
      acc.push(fullPath);
    }
  }

  return acc;
}

function findNumericSeparatorStringLiterals(source) {
  const findings = [];
  const lines = source.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trimStart();

    // Ignore comment lines that document the hazard (e.g. // Number("3_600_000")).
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
      continue;
    }

    const match = line.match(NUMERIC_SEPARATOR_STRING_PATTERN);
    if (match) {
      findings.push({ lineNumber: index + 1, literal: match[0] });
    }
  }

  return findings;
}

function main() {
  const failures = [];

  // 1. Repo-wide scan: no numeric-separator string literals in app source.
  for (const filePath of collectSourceFiles(APP_ROOT)) {
    const source = fs.readFileSync(filePath, "utf8");
    const findings = findNumericSeparatorStringLiterals(source);

    for (const finding of findings) {
      failures.push(
        `${path.relative(ROOT, filePath)}:${finding.lineNumber} contains numeric-separator string ${finding.literal} (Number() parses it as NaN)`,
      );
    }
  }

  // 2. number-utils helpers must exist and must reject unparseable env values.
  const numberUtilsSource = readFileStrict(files.numberUtils, ROOT);
  assertContains(numberUtilsSource, "function parseEnvNumber(", "number-utils guards env parsing with parseEnvNumber", failures);
  assertContains(numberUtilsSource, "Number.isFinite(parsed)", "number-utils rejects non-finite parsed env values", failures);
  assertContains(numberUtilsSource, "return fallback;", "number-utils falls back on malformed env values", failures);

  // 3. Previously-failing call sites must use the helpers, not raw Number(process.env...).
  const chatStreamRouteSource = readFileStrict(files.chatStreamRoute, ROOT);
  const categoriesNewSnapshotsSource = readFileStrict(files.categoriesNewSnapshots, ROOT);
  const catalogVisibilityInvalidationSource = readFileStrict(files.catalogVisibilityInvalidation, ROOT);

  assertContains(chatStreamRouteSource, "readPositiveNumberEnv(", "chat stream route uses readPositiveNumberEnv", failures);
  assertNotContains(chatStreamRouteSource, "Number(process.env.", "chat stream route avoids raw Number(process.env...)", failures);

  assertContains(categoriesNewSnapshotsSource, "readPositiveIntEnv(", "categories-new snapshots use readPositiveIntEnv", failures);
  assertNotContains(categoriesNewSnapshotsSource, "Number(process.env.", "categories-new snapshots avoid raw Number(process.env...)", failures);

  assertContains(catalogVisibilityInvalidationSource, "readPositiveIntEnv(", "catalog visibility invalidation uses readPositiveIntEnv", failures);
  assertNotContains(catalogVisibilityInvalidationSource, "Number(process.env.", "catalog visibility invalidation avoids raw Number(process.env...)", failures);

  finishInvariantCheck({
    failures,
    failureHeader: "Env numeric-parsing invariant check failed.",
    successMessage: "Env numeric-parsing invariant check passed.",
  });
}

main();
