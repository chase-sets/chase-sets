import { expect, it } from "vitest";
import { connectorPolicyDefaults } from "../../connector-feed/domain/policy";
import { describeDb, target, transportDatabase } from "../../connector-feed/tests/transport-test-support";
import { channelProviderRegistry } from "../../publication-port/api/registry";
import { scheduleDueLiveExports } from "../api/live-export";
import { createOrderPullScanCursor, scheduleDueOrderPulls } from "../api/order-pull";
import type { OutboundSyncRuntimeDependencies } from "../domain/contracts";
import { syntheticAuthority } from "./order-pull-fixtures";

type Outcome = Readonly<{ status: "fulfilled"; value: unknown } | { status: "rejected"; code: unknown }>;

// The connector authority locks the connection stream, then the pairing row. A scheduler that locked the pairing row
// before the hold read locked the stream could deadlock with it. Each test parks a scheduler at its hold read on one
// client, runs a connector authority transaction on another, then lets the scheduler continue.
describeDb("outbound schedulers lock the connection stream before the pairing row", { timeout: 30_000 }, () => {
  const h = transportDatabase("schedule_authority_lock_order_12536");

  function gatedHold() {
    let reached!: () => void;
    let open!: () => void;
    const entered = new Promise<void>((resolve) => (reached = resolve));
    const gate = new Promise<void>((resolve) => (open = resolve));
    const read: OutboundSyncRuntimeDependencies["readAdditionalOutboundHold"] = async ({ connectionId }, db) => {
      reached();
      await gate;
      // The production hold's health read-through, on the scheduler's transaction.
      const health = await h.services.connectionHealth.readConnectionHealth(
        { connectionId, accountId: target.accountId },
        db,
      );
      return health.systemPaused ? { held: true, sources: ["health"] } : { held: false, sources: [] };
    };
    return { read, entered, open };
  }

  async function settledOrBlocked(work: Promise<unknown>): Promise<"settled" | "blocked"> {
    let settled = false;
    work.then(
      () => (settled = true),
      () => (settled = true),
    );
    for (let attempt = 0; attempt < 200; attempt++) {
      if (settled) return "settled";
      const waiting = await h.db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM pg_locks AS lock JOIN pg_stat_activity AS activity ON activity.pid = lock.pid
         WHERE NOT lock.granted AND activity.datname = current_database()`,
      );
      if (waiting.rows[0]!.count > 0) return "blocked";
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("The authority transaction neither settled nor waited on a lock.");
  }

  async function interleave(schedule: (hold: ReturnType<typeof gatedHold>) => Promise<number>) {
    const hold = gatedHold();
    const scheduler = schedule(hold);
    let authority: Promise<unknown> = Promise.resolve(null);
    let authorityWhileParked: "settled" | "blocked" | undefined;
    let interleavingFailure: unknown;
    try {
      const first = await Promise.race([
        hold.entered.then(() => "hold" as const),
        scheduler.then(() => "scheduler" as const),
      ]);
      if (first !== "hold") throw new Error("The scheduler settled before reaching its hold read.");
      authority = h.services.connectorFeed.withAuthority(
        { token: h.token, connectionId: target.connectionId, operation: "claim" },
        async () => "authorized",
      );
      authorityWhileParked = await settledOrBlocked(authority);
    } catch (error) {
      interleavingFailure = error;
    } finally {
      // Never leave the scheduler's transaction parked into teardown.
      hold.open();
    }
    const settled = await Promise.allSettled([scheduler, authority]);
    if (interleavingFailure) throw interleavingFailure;
    const outcomes: Outcome[] = settled.map((outcome) =>
      outcome.status === "fulfilled"
        ? { status: "fulfilled", value: outcome.value }
        : { status: "rejected", code: (outcome.reason as { code?: unknown }).code ?? String(outcome.reason) },
    );
    return { authorityWhileParked, scheduler: outcomes[0], authority: outcomes[1] };
  }

  it("schedules a live export while a connector authority transaction runs", async () => {
    const scan = createOrderPullScanCursor();
    const result = await interleave((hold) =>
      scheduleDueLiveExports(
        {
          db: h.db,
          liveExport: { resolveConnectorPolicy: async () => connectorPolicyDefaults },
          readAdditionalOutboundHold: hold.read,
        },
        { registry: channelProviderRegistry },
        () => new Date().toISOString(),
        scan,
      ),
    );

    expect(result).toEqual({
      authorityWhileParked: "settled",
      scheduler: { status: "fulfilled", value: 1 },
      authority: { status: "fulfilled", value: "authorized" },
    });
  });

  it("schedules an order pull while a connector authority transaction runs", async () => {
    const scan = createOrderPullScanCursor();
    const result = await interleave((hold) =>
      scheduleDueOrderPulls(
        {
          db: h.db,
          orderPull: {
            resolveAuthority: async () => syntheticAuthority,
            resolveConnectorPolicy: async () => connectorPolicyDefaults,
          },
          readAdditionalOutboundHold: hold.read,
        },
        { registry: channelProviderRegistry },
        () => new Date().toISOString(),
        scan,
      ),
    );

    expect(result).toEqual({
      authorityWhileParked: "settled",
      scheduler: { status: "fulfilled", value: 1 },
      authority: { status: "fulfilled", value: "authorized" },
    });
  });
});
