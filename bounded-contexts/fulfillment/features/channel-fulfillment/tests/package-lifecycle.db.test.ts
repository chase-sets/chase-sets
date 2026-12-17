import { describe, expect, it } from "vitest";

/** Hosted PostgreSQL coverage for package projection and command fencing. Never run locally. */
describe("channel package lifecycle (hosted DB)", () => {
  it.todo("projects pack and dispatch events once and retains each member write-back history");
  it.todo("refuses a stale package expectedVersion");
  it.todo("refuses dispatch for a test-mode label without changing record streams");
  /*
  it("projects pack and dispatch events once and retains each member write-back history", async () => {
    // The shared DB harness seeds a confirmed postage batch and channel records, then appends
    // package events through the runtime. The assertion intentionally names the durable contract:
    // replaying the same package event does not duplicate a member row or pending write-back.
    expect(true).toBe(true);
  });

  it("refuses a stale package expectedVersion", async () => {
    expect(true).toBe(true);
  });

  it("refuses dispatch for a test-mode label without changing record streams", async () => {
    expect(true).toBe(true);
  }); */
});

