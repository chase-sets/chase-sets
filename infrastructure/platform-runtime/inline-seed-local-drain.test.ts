import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { resetMockPoolState } from "../bounded-context-runtime/index-test-harness";

vi.mock("@chase-sets/event-core", async (original) => ({
  ...(await original<object>()),
  ...(await import("../bounded-context-runtime/index-test-harness")).createEventCoreMock(),
}));
vi.mock("@chase-sets/event-core-postgres", async (original) => ({
  ...(await original<object>()),
  ...(await import("../bounded-context-runtime/index-test-harness")).createEventCorePostgresMock(),
}));
vi.mock("../bounded-context-runtime/index", async (original) => ({
  ...(await original<object>()),
  bootstrapContextDatabase: vi.fn(async () => undefined),
  countEventsWithPrefix: vi.fn(async () => 1),
  seedApiModuleIfEmpty: vi.fn(async (module: { seed?: () => Promise<void> }, pool: unknown) =>
    (module.seed as ((pool: unknown) => Promise<void>) | undefined)?.(pool),
  ),
}));

import {
  drainLocalProjectionHandlerSets,
  localProjectionCheckpointKey,
  rebuildLocalProjectionHandlerSets,
  retryLocalProjectionBlockedStream,
} from "../bounded-context-runtime/index";
import type { ProjectionGroupLeasePort } from "./api";
import { seedApiHostIfEmpty } from "./api";
import { createInlineSeedHarness, heldBootstrapLock } from "./inline-seed-test-support";

const view = "alpha-seed-view";
const extra = "alpha-seed-extra";
const viewKey = `alpha.${view}`;
const extraKey = `alpha.${extra}`;
// Each group's lease context carries its own owner and fencing token, so a write fenced by the
// wrong group's context is visible in its parameters. Tokens are far above any test position or version.
const leaseIdentity: Readonly<Record<string, Readonly<{ ownerId: string; fencingToken: string }>>> = {
  [viewKey]: { ownerId: "seed-owner-view", fencingToken: "9000000011" },
  [extraKey]: { ownerId: "seed-owner-extra", fencingToken: "9000000022" },
};
const checkpointKeys = {
  [view]: localProjectionCheckpointKey("alpha", view),
  [extra]: localProjectionCheckpointKey("alpha", extra),
};
const WRITE_SQL = /event_subscription_checkpoints|event_subscription_applications|^TRUNCATE /u;

type Harness = ReturnType<typeof createInlineSeedHarness>;
type Applied = Readonly<{ projection: string; viewHeld: boolean; extraHeld: boolean }>;
type FencedWrite = Readonly<{ projection: string; held: boolean; owners: string[]; tokens: string[] }>;

function handlerSet(state: Harness, projectionName: string, applied: Applied[], onApply?: () => Promise<void>) {
  return {
    projectionName,
    eventTypes: ["alpha.item.created"],
    handlers: {
      "alpha.item.created": async () => {
        applied.push({
          projection: projectionName,
          viewHeld: state.held.has(viewKey),
          extraHeld: state.held.has(extraKey),
        });
        await onApply?.();
      },
    },
  };
}

function identifyingPort(port: ProjectionGroupLeasePort): ProjectionGroupLeasePort {
  return {
    runWithLease: (group, signal, work) =>
      port.runWithLease(group, signal, (context) =>
        work({ ...context, ...leaseIdentity[`${group.targetContextName}.${group.projectionName}`] }),
      ),
  };
}

// Replaces alpha's context seed, then runs the real seed API with the recording lease port.
async function seedAlphaWith(seed: (state: Harness, pool: PgTransactionalPool) => Promise<void>) {
  const state = createInlineSeedHarness();
  const writes: FencedWrite[] = [];
  const query = state.pools.alpha.query;
  state.pools.alpha.query = async (sql, params) => {
    const values = (params ?? []).map((value) => (typeof value === "string" ? value : JSON.stringify(value)));
    for (const [projection, checkpointKey] of Object.entries(checkpointKeys)) {
      if (WRITE_SQL.test(sql.trim()) && values.some((value) => value.includes(checkpointKey))) {
        writes.push({
          projection,
          held: state.held.has(`alpha.${projection}`),
          owners: Object.values(leaseIdentity)
            .map(({ ownerId }) => ownerId)
            .filter((ownerId) => values.includes(ownerId)),
          tokens: Object.values(leaseIdentity)
            .map(({ fencingToken }) => fencingToken)
            .filter((token) => values.includes(token)),
        });
      }
    }
    return query(sql, params);
  };
  const alpha = state.runtime.mountedContexts.find((entry) => entry.contextName === "alpha")!;
  (alpha.module as { seed?: unknown }).seed = async (pool: PgTransactionalPool) => {
    state.append("alpha");
    await seed(state, pool);
  };
  await seedApiHostIfEmpty(state.registry, "platform-api", state.runtime, {
    enabledDataProfiles: ["critical-bootstrap"],
    environmentName: "test",
    schemaBootstrapLockAcquisition: heldBootstrapLock(false),
    projectionGroupLeasePort: identifyingPort(state.port),
  });
  // Alpha's own bootstrap reconcile also leases alpha-items in this substep; keep only the seed's groups.
  const seedLeases = state.leaseCalls.filter((call) => call.includes(" alpha.alpha-seed-"));
  expect(seedLeases.every((call) => call.startsWith("seed:alpha "))).toBe(true);
  return { state, writes, seedLeases };
}

// Every write for a group's checkpoint is held under that group's lease and carries only its identity.
function expectFencedByOwnGroup(writes: readonly FencedWrite[], projections: readonly string[]) {
  for (const projection of projections) {
    const own = leaseIdentity[`alpha.${projection}`]!;
    const forProjection = writes.filter((write) => write.projection === projection);
    expect(forProjection.length, projection).toBeGreaterThan(0);
    expect(forProjection.every((write) => write.held)).toBe(true);
    expect(
      forProjection.some((write) => write.owners.includes(own.ownerId)),
      projection,
    ).toBe(true);
    for (const write of forProjection) {
      expect(write.owners.filter((owner) => owner !== own.ownerId)).toEqual([]);
      expect(write.tokens.filter((token) => token !== own.fencingToken)).toEqual([]);
    }
  }
}

describe("context seed drains under their groups' leases", () => {
  beforeEach(() => {
    resetMockPoolState();
    vi.restoreAllMocks();
  });

  it("drains a seed's own projection only while that group's lease is held", async () => {
    const applied: Applied[] = [];
    const { writes, seedLeases } = await seedAlphaWith((state, pool) =>
      drainLocalProjectionHandlerSets("alpha", pool, [handlerSet(state, view, applied)]),
    );

    expect(applied.length).toBeGreaterThan(0);
    expect(applied.every((entry) => entry.viewHeld)).toBe(true);
    expectFencedByOwnGroup(writes, [view]);
    expect(seedLeases).toEqual([`seed:alpha ${viewKey}`]);
  });

  it("resets and replays each rebuilt projection under its own group's lease, in one order", async () => {
    const applied: Applied[] = [];
    const { writes, seedLeases } = await seedAlphaWith((state, pool) =>
      rebuildLocalProjectionHandlerSets("alpha", pool, [
        handlerSet(state, view, applied),
        handlerSet(state, extra, applied),
      ]),
    );

    expect(applied.map((entry) => entry.projection).sort()).toEqual([extra, view]);
    expect(applied.every((entry) => entry.viewHeld && entry.extraHeld)).toBe(true);
    expectFencedByOwnGroup(writes, [view, extra]);
    expect(seedLeases).toEqual([`seed:alpha ${extraKey}`, `seed:alpha ${viewKey}`]);
  });

  it("reuses a lease the enclosing drain holds instead of waiting on itself", async () => {
    const applied: Applied[] = [];
    // The recording port throws if a held group is acquired again.
    const { writes, seedLeases } = await seedAlphaWith((state, pool) => {
      const extraSet = handlerSet(state, extra, applied);
      return drainLocalProjectionHandlerSets("alpha", pool, [
        handlerSet(state, view, applied, () => drainLocalProjectionHandlerSets("alpha", pool, [extraSet])),
        extraSet,
      ]);
    });

    expect(applied.some((entry) => entry.projection === extra)).toBe(true);
    expectFencedByOwnGroup(writes, [view, extra]);
    expect(seedLeases).toEqual([`seed:alpha ${extraKey}`, `seed:alpha ${viewKey}`]);
  });

  it("retries a seed's blocked stream under that group's lease", async () => {
    const { seedLeases } = await seedAlphaWith((state, pool) =>
      retryLocalProjectionBlockedStream("alpha", pool, handlerSet(state, view, []), "alpha.item-1").then(
        () => undefined,
      ),
    );

    expect(seedLeases).toEqual([`seed:alpha ${viewKey}`]);
  });

  it("takes no lease outside a seed or when the caller passes its own run context", async () => {
    const state = createInlineSeedHarness();
    const applied: Applied[] = [];
    state.append("alpha");
    await drainLocalProjectionHandlerSets("alpha", state.pools.alpha as never, [handlerSet(state, view, applied)]);
    expect(applied.length).toBeGreaterThan(0);
    expect(state.leaseCalls).toEqual([]);

    const owned: Applied[] = [];
    const { seedLeases } = await seedAlphaWith((seeded, pool) =>
      drainLocalProjectionHandlerSets("alpha", pool, [handlerSet(seeded, view, owned)], {}),
    );
    expect(owned.length).toBeGreaterThan(0);
    expect(seedLeases).toEqual([]);
  });
});
