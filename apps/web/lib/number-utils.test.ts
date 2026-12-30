import { afterEach, describe, expect, it } from "vitest";

import { readPositiveIntEnv, readPositiveNumberEnv } from "@/lib/number-utils";

describe("readPositiveNumberEnv", () => {
  afterEach(() => {
    delete process.env.TEST_POSITIVE_NUMBER;
  });

  it("returns the fallback when the env var is missing", () => {
    expect(readPositiveNumberEnv("TEST_POSITIVE_NUMBER", 3_600_000, 60_000)).toBe(3_600_000);
  });

  it("parses a valid numeric env value", () => {
    process.env.TEST_POSITIVE_NUMBER = "3600000";
    expect(readPositiveNumberEnv("TEST_POSITIVE_NUMBER", 1_000, 60_000)).toBe(3_600_000);
  });

  it("falls back when an env value uses numeric separators (Number -> NaN)", () => {
    process.env.TEST_POSITIVE_NUMBER = ["3", "600", "000"].join("_");
    expect(readPositiveNumberEnv("TEST_POSITIVE_NUMBER", 3_600_000, 60_000)).toBe(3_600_000);
  });

  it("falls back for empty or malformed env values", () => {
    process.env.TEST_POSITIVE_NUMBER = "";
    expect(readPositiveNumberEnv("TEST_POSITIVE_NUMBER", 1_000, 100)).toBe(1_000);

    process.env.TEST_POSITIVE_NUMBER = "not-a-number";
    expect(readPositiveNumberEnv("TEST_POSITIVE_NUMBER", 1_000, 100)).toBe(1_000);
  });

  it("clamps values below the minimum", () => {
    process.env.TEST_POSITIVE_NUMBER = "1";
    expect(readPositiveNumberEnv("TEST_POSITIVE_NUMBER", 1_000, 100)).toBe(100);
  });
});

describe("readPositiveIntEnv", () => {
  afterEach(() => {
    delete process.env.TEST_POSITIVE_INT;
  });

  it("returns the fallback when the env var is missing", () => {
    expect(readPositiveIntEnv("TEST_POSITIVE_INT", 30_000, 5_000, 120_000)).toBe(30_000);
  });

  it("parses, floors, and clamps valid values", () => {
    process.env.TEST_POSITIVE_INT = "120000.9";
    expect(readPositiveIntEnv("TEST_POSITIVE_INT", 30_000, 5_000, 120_000)).toBe(120_000);

    process.env.TEST_POSITIVE_INT = "0";
    expect(readPositiveIntEnv("TEST_POSITIVE_INT", 30_000, 0, 120_000)).toBe(0);
  });

  it("falls back for malformed values instead of producing NaN", () => {
    process.env.TEST_POSITIVE_INT = ["30", "000"].join("_");
    expect(readPositiveIntEnv("TEST_POSITIVE_INT", 30_000, 5_000, 120_000)).toBe(30_000);

    process.env.TEST_POSITIVE_INT = "";
    expect(readPositiveIntEnv("TEST_POSITIVE_INT", 30_000, 5_000, 120_000)).toBe(30_000);
  });
});
