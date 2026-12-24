import { describe, expect, it } from "vitest";
import { createNativeProjectionRecoveryHealth } from "./native-recovery-health";

describe("native projection recovery health", () => {
  it("starts empty and records bounded host state without exception text", () => {
    const health = createNativeProjectionRecoveryHealth({ now: () => 1_700_000_000_000 });

    expect(health.snapshot()).toEqual({ status: "healthy", hosts: [] });

    health.recordRecovery("discovery-category-host", "failed");

    expect(health.snapshot()).toEqual({
      status: "degraded",
      hosts: [
        {
          host: "discovery-category-host",
          status: "degraded",
          recoveryAttempts: 1,
          passFailures: 0,
          lastOutcome: "failed",
          lastChangedAt: "2023-11-14T22:13:20.000Z",
        },
      ],
    });
  });

  it("keeps contended recovery distinct and clears it only after recovery", () => {
    let time = 1_700_000_000_000;
    const health = createNativeProjectionRecoveryHealth({ now: () => time });

    health.recordRecovery("discovery-search-host", "contended");
    time += 1_000;
    health.recordRecovery("discovery-search-host", "recovered");

    expect(health.snapshot()).toEqual({
      status: "healthy",
      hosts: [
        {
          host: "discovery-search-host",
          status: "healthy",
          recoveryAttempts: 2,
          passFailures: 0,
          lastOutcome: "recovered",
          lastChangedAt: "2023-11-14T22:13:21.000Z",
        },
      ],
    });
  });

  it("keeps a host degraded while a blocked stream holds its rebuild open", () => {
    const health = createNativeProjectionRecoveryHealth({ now: () => 1_700_000_000_000 });

    health.recordRecovery("native-group-host", "blocked");
    expect(health.snapshot()).toMatchObject({ status: "degraded", hosts: [{ lastOutcome: "blocked" }] });

    health.recordRecovery("native-group-host", "recovered");
    expect(health.snapshot()).toMatchObject({ status: "healthy", hosts: [{ lastOutcome: "recovered" }] });
  });

  it("keeps a pass failure visible until a later recovery", () => {
    const health = createNativeProjectionRecoveryHealth({ now: () => 1_700_000_000_000 });

    health.recordPassFailure("native-group-host");
    health.recordRecovery("native-group-host", "recovered");

    expect(health.snapshot().hosts[0]).toMatchObject({
      host: "native-group-host",
      status: "healthy",
      recoveryAttempts: 1,
      passFailures: 1,
      lastOutcome: "recovered",
    });
  });
});
