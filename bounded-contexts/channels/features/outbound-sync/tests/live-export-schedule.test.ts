import { describe, expect, it, vi } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { connectorPolicyDefaults } from "../../connector-feed/domain/policy";
import { channelProviderRegistry } from "../../publication-port/api/registry";
import { advanceScheduledBoundary, createDueScanCursor, isScheduleDue } from "../api/due-schedule";
import { scheduleDueLiveExports } from "../api/live-export";
import { assertAdditionalOutboundHold, liveExportAdmittedUnderHold } from "../domain/admission";
import type { AdditionalOutboundHold, OutboundSyncRuntimeDependencies } from "../domain/contracts";

const at = "2026-10-10T12:00:00Z";
function fixture() {
  const query = vi.fn<PgTransactionalPool["query"]>().mockResolvedValue({ rows: [] });
  const dependencies: OutboundSyncRuntimeDependencies = {
    db: {
      query,
      connect: async () => {
        throw new Error("unexpected-transaction");
      },
    },
    liveExport: { resolveConnectorPolicy: async () => connectorPolicyDefaults },
    readAdditionalOutboundHold: async () => ({ held: false, sources: [] }),
  };
  const scan = createDueScanCursor();
  return {
    query,
    dependencies,
    scan,
    tick: (deps = dependencies) => scheduleDueLiveExports(deps, { registry: channelProviderRegistry }, () => at, scan),
  };
}

describe("live-export-schedule-due-boundary", () => {
  it("fails safely on unavailable policy and never queries with an impossible lease budget", async () => {
    const h = fixture();
    await expect(
      h.tick({
        ...h.dependencies,
        liveExport: {
          resolveConnectorPolicy: async () => {
            throw new Error("sensitive-policy-detail");
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "live-export-schedule-unavailable",
      message: "The connector transport policy could not be resolved.",
    });
    await expect(
      h.tick({
        ...h.dependencies,
        liveExport: { resolveConnectorPolicy: async () => ({ ...connectorPolicyDefaults, leaseMs: 140_000 }) },
      }),
    ).resolves.toBe(0);
    await expect(h.tick({ ...h.dependencies, liveExport: undefined })).resolves.toBe(0);
    expect(h.query).not.toHaveBeenCalled();
  });
  it("caps due scans at 100 with a keyset cursor and resets an exhausted scan", async () => {
    const h = fixture();
    h.scan.advance(h.scan.current(), "connection_previous");
    expect(await h.tick()).toBe(0);
    expect(h.query).toHaveBeenCalledOnce();
    expect(h.query.mock.calls[0]![0]).toContain("connection.connection_id > $3");
    expect(h.query.mock.calls[0]![0]).toContain("LIMIT $4");
    expect(h.query.mock.calls[0]![1]).toEqual([at, "2026-10-10T06:00:00.000Z", "connection_previous", 100]);
    expect(h.scan.current().after).toBeNull();
  });
  it("states the cadence law as pure boundary arithmetic", () => {
    const iso = (offsetMs: number) => new Date(Date.parse(at) + offsetMs).toISOString();
    const persisted = { nextDueAt: iso(60_000), lastScheduledAt: iso(0) };
    expect(isScheduleDue(persisted, iso(60_000), 60_000)).toBe(true);
    expect(isScheduleDue(persisted, iso(60_000), 300_000)).toBe(false);
    expect(isScheduleDue(persisted, iso(299_999), 300_000)).toBe(false);
    expect(isScheduleDue(persisted, iso(300_000), 300_000)).toBe(true);
    expect(isScheduleDue({ nextDueAt: iso(300_000), lastScheduledAt: iso(0) }, iso(60_000), 60_000)).toBe(false);
    expect(advanceScheduledBoundary(iso(0), iso(300_000), 300_000)).toBe(iso(300_000));
    expect(advanceScheduledBoundary(iso(0), iso(245_000), 60_000)).toBe(iso(240_000));
  });
  it("drops an advance computed from a superseded position, so a late tick never moves the scan backwards", () => {
    const scan = createDueScanCursor();
    const start = scan.current();
    scan.advance(start, "connection_99");
    expect(scan.current()).toEqual({ lap: 0, step: 1, after: "connection_99" });
    scan.advance(start, "connection_40");
    expect(scan.current()).toEqual({ lap: 0, step: 1, after: "connection_99" });
    const resumed = scan.current();
    scan.advance(resumed, null);
    expect(scan.current()).toEqual({ lap: 1, step: 0, after: null });
    scan.advance(resumed, "connection_150");
    expect(scan.current()).toEqual({ lap: 1, step: 0, after: null });
  });
});

describe("live-export-held-recovery", () => {
  it.each([
    [[], true],
    [["health"], true],
    [["cutover"], true],
    [["health", "cutover"], true],
    [["operator-kill"], false],
    [["health", "operator-kill"], false],
    [["cutover", "operator-kill"], false],
  ] satisfies readonly (readonly [AdditionalOutboundHold["sources"], boolean])[])(
    "hold sources %j admit Live export %s",
    (sources, liveExport) => {
      const hold = { held: sources.length > 0, sources };
      expect(() => assertAdditionalOutboundHold(hold)).not.toThrow();
      expect(liveExportAdmittedUnderHold(hold)).toBe(liveExport);
    },
  );
  it("refuses a hold it cannot name", () => {
    expect(() => assertAdditionalOutboundHold({ held: true, sources: ["unknown-hold"] })).toThrow();
    expect(() => assertAdditionalOutboundHold({ held: true, sources: [] })).toThrow();
  });
});
