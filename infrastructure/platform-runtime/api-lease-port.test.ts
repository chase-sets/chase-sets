import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectionGroupLeasePort } from "./api";
import type { PlatformControlPlane } from "./control-plane";

const group = { targetContextName: "catalog", projectionName: "catalog-items" };

// Always contended. The attempt cap turns a retry loop that skips its wait into a rejection
// instead of an unbounded microtask loop.
function contendedControlPlane(maxAttempts: number) {
  let attempts = 0;
  const acquireLease = vi.fn(async () => {
    attempts += 1;
    if (attempts > maxAttempts) throw new Error("lease acquisition retried without waiting");
    return null;
  });
  const controlPlane = {
    acquireLease,
    renewLease: vi.fn(async () => true),
    releaseLease: vi.fn(async () => undefined),
  } as unknown as PlatformControlPlane;
  return { controlPlane, acquireLease };
}

describe("seed projection group lease port", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("gives each acquisition a distinct owner and retains it for renewal and exact-token release", async () => {
    let token = 0;
    const acquireLease = vi.fn(async (input: Parameters<PlatformControlPlane["acquireLease"]>[0]) => ({
      leaseName: input.leaseName,
      ownerId: input.ownerId,
      fencingToken: String(++token),
      expiresAt: "2026-11-16T00:02:00.000Z",
    }));
    const renewLease = vi.fn(async () => true);
    const releaseLease = vi.fn(async () => undefined);
    const controlPlane = { acquireLease, renewLease, releaseLease } as unknown as PlatformControlPlane;
    const port = createProjectionGroupLeasePort(controlPlane, "platform-api");
    const work = async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    };

    await port.runWithLease(group, undefined, work);
    await port.runWithLease(group, undefined, work);

    const leases = await Promise.all(acquireLease.mock.results.map((result) => result.value));
    expect(new Set(leases.map((lease) => lease.ownerId)).size).toBe(2);
    for (const lease of leases) {
      expect(lease.ownerId).toMatch(/^seed:platform-api:[0-9a-f-]{36}$/);
      expect(renewLease).toHaveBeenCalledWith(lease, 120_000);
      expect(releaseLease).toHaveBeenCalledWith(lease);
    }
  });

  it("checks abort before retrying so no lease or work starts after timeout", async () => {
    const { controlPlane, acquireLease } = contendedControlPlane(20);
    const port = createProjectionGroupLeasePort(controlPlane, "platform-api");
    const abort = new AbortController();
    const work = vi.fn(async () => undefined);
    let settled = false;
    const result = port.runWithLease(group, abort.signal, work).finally(() => {
      settled = true;
    });
    const rejected = expect(result).rejects.toThrow(/cancelled/);

    await vi.advanceTimersByTimeAsync(10);
    abort.abort();
    // Settled state is asserted before awaiting, so a retry loop that ignores the abort fails here.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(true);
    expect(acquireLease).toHaveBeenCalledTimes(1);
    expect(work).not.toHaveBeenCalled();
    await rejected;
  });

  it("retries a contended lease until the caller signal aborts instead of using a fixed 15-second outcome", async () => {
    const { controlPlane, acquireLease } = contendedControlPlane(1_000);
    const port = createProjectionGroupLeasePort(controlPlane, "platform-api");
    const abort = new AbortController();
    const work = vi.fn(async () => undefined);
    let settled = false;
    const result = port.runWithLease(group, abort.signal, work).finally(() => {
      settled = true;
    });
    const rejected = expect(result).rejects.toThrow(/cancelled/);

    await vi.advanceTimersByTimeAsync(16_000);
    expect(settled).toBe(false);
    expect(acquireLease.mock.calls.length).toBeGreaterThan(31);

    abort.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(true);
    expect(work).not.toHaveBeenCalled();
    await rejected;
  });

  describe("a long wait", () => {
    const leaseName = "projection-group:catalog.catalog-items";
    const waitReports = () =>
      vi
        .mocked(console.log)
        .mock.calls.map(([message]) => String(message))
        .filter((message) => message.includes("still waiting for lease"));

    it("names the holder and its runner's last pass, first after 15 seconds and then every minute", async () => {
      const { controlPlane } = contendedControlPlane(1_000);
      const port = createProjectionGroupLeasePort(
        {
          ...controlPlane,
          listLeases: vi.fn(async () => [
            { lease_name: "projection-group:catalog.other", owner_id: "worker-other" },
            { lease_name: leaseName, owner_id: "worker-a", acquired_at: "2026-12-23T22:11:40.000Z" },
          ]),
          listRunnerStatuses: vi.fn(async () => [
            { runner_name: "catalog.other", owner_id: "worker-other", state: "running" },
            {
              runner_name: "catalog.catalog-items",
              owner_id: "worker-a",
              state: "error",
              last_error: "has not applied evt_private yet",
            },
          ]),
        },
        "platform-api",
      );
      const abort = new AbortController();
      const rejected = expect(port.runWithLease(group, abort.signal, async () => undefined)).rejects.toThrow(
        /cancelled/,
      );

      await vi.advanceTimersByTimeAsync(14_000);
      expect(waitReports()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(waitReports()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(58_000);
      expect(waitReports()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(waitReports()).toHaveLength(2);

      const [report] = waitReports();
      expect(report).toContain(`still waiting for lease ${leaseName} after 15000ms: `);
      expect(JSON.parse(report!.slice(report!.indexOf("{")))).toEqual({
        holder: { ownerId: "worker-a", acquiredAt: "2026-12-23T22:11:40.000Z" },
        runner: { ownerId: "worker-a", state: "error", lastErrorPresent: true },
      });
      expect(report).not.toContain("evt_private");

      abort.abort();
      await rejected;
    });

    it("keeps waiting and then runs the work when the holder cannot be read", async () => {
      let attempts = 0;
      const lease = { leaseName, ownerId: "seed", fencingToken: "1", expiresAt: "2026-12-23T22:30:00.000Z" };
      const controlPlane = {
        acquireLease: vi.fn(async () => ((attempts += 1) > 40 ? lease : null)),
        renewLease: vi.fn(async () => true),
        releaseLease: vi.fn(async () => undefined),
        listLeases: vi.fn(async () => {
          throw new Error("control database unavailable");
        }),
        listRunnerStatuses: vi.fn(async () => []),
      } as unknown as PlatformControlPlane;
      const port = createProjectionGroupLeasePort(controlPlane, "platform-api");
      const result = port.runWithLease(group, new AbortController().signal, async () => "done");

      await vi.advanceTimersByTimeAsync(21_000);
      await expect(result).resolves.toBe("done");
      expect(waitReports()).toEqual([
        `[seed-api-host] still waiting for lease ${leaseName} after 15000ms; its holder could not be read.`,
      ]);
    });
  });
});
