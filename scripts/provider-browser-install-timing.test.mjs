import { describe, expect, it } from "vitest";
import { isValidTimingRecord, TIMING_RECORD_PREFIX, timingRecordLine } from "./provider-browser-install-timing.mjs";

const record = {
  runId: "39824283716",
  jobId: "120004594778",
  runAttempt: 1,
  elapsedMs: 600000,
  step: "Install provider browser boundary",
  headSha: "a".repeat(40),
  startedAt: "2026-10-22T18:23:08.000Z",
  endedAt: "2026-10-22T18:33:08.000Z",
  phase: "runner-identity",
  source: "provider-download",
  cache: "miss",
  retryCount: 0,
  terminalOutcome: "timeout",
};

describe("provider-browser-install-timing/v1", () => {
  it("writes a valid record as one prefixed JSON line", () => {
    expect(isValidTimingRecord(record)).toBe(true);
    const line = timingRecordLine(record);
    expect(line.startsWith("provider-browser-install-timing/v1 ")).toBe(true);
    expect(line).not.toContain("\n");
    expect(JSON.parse(line.slice(TIMING_RECORD_PREFIX.length))).toEqual(record);
  });
  it.each([
    { ...record, runId: 123 },
    { ...record, jobId: "x" },
    { ...record, runAttempt: -1 },
    { ...record, elapsedMs: 1.5 },
    { ...record, elapsedMs: 1 },
    { ...record, headSha: "main" },
    { ...record, phase: "unknown" },
    { ...record, step: "setup" },
    { ...record, startedAt: "2026-02-30T18:23:08.000Z" },
    { ...record, endedAt: "2026-10-22T18:23:07.000Z" },
    { ...record, startedAt: "2026-10-22T18:23:08-05:00" },
    { ...record, retryCount: 1 },
    { ...record, terminalOutcome: "skipped" },
    { ...record, terminalOutcome: "cancelled-before-step" },
    { ...record, extra: "PRIVATE" },
  ])("refuses to write a malformed record", (value) => {
    expect(isValidTimingRecord(value)).toBe(false);
    expect(() => timingRecordLine(value)).toThrow("Invalid provider-browser-install-timing/v1 record");
  });
  it("rejects missing fields", () => {
    for (const field of Object.keys(record)) {
      const value = { ...record };
      delete value[field];
      expect(isValidTimingRecord(value), field).toBe(false);
    }
  });
  it("validates source/cache classification", () => {
    for (const cache of ["miss", "not-applicable"]) expect(isValidTimingRecord({ ...record, cache })).toBe(true);
    for (const [source, cache] of [
      ["provider-download", "hit"],
      ["raw-provider", "miss"],
      ["cache", "not-applicable"],
    ]) {
      expect(isValidTimingRecord({ ...record, source, cache })).toBe(false);
    }
  });
});
