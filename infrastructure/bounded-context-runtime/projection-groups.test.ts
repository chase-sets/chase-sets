import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  defineBcProjectionGroupReset,
  type BcApiModule,
  type BcProjectionGroup,
} from "@chase-sets/bounded-context-module";
import {
  createEventCoreMock,
  createEventCorePostgresMock,
  createMockPool,
  createStoredEvent,
  getCheckpointStore,
  getGenerationRetentionStore,
  getProjectionGroupGenerationStore,
  getProjectionRevisionStore,
  getTruncateLog,
  resetMockPoolState,
  sourceEventsByPool,
} from "./index-test-harness";

vi.mock("@chase-sets/event-core", () => createEventCoreMock());
vi.mock("@chase-sets/event-core-postgres", () => createEventCorePostgresMock());

import { createMountedRuntime, createProjectionGroupRuntime } from "./index-test-runtime-helpers";

import {
  cleanupRuntimeProjectionGenerations,
  createProjectionDrainMemory,
  createProjectionDependencyWaitError,
  createSubscriptionRunner,
  loadProjectionGroupGeneration,
  rebuildProjectionGroup,
  refreshProjectionGroupStatuses,
  resetProjectionGroup,
  drainProjectionGroups,
  summarizeProjectionReplayStatuses,
  syncContextProjectionGroups,
  type ProjectionGroupLeaseRunner,
} from "./index";

describe("bounded context projection groups", () => {
  beforeEach(() => {
    resetMockPoolState();
  });

  it("repeats ordered group passes until a later group leaves no earlier work", async () => {
    const calls: string[] = [];
    const makeRunner = (checkpointKey: string, order: number, processed: readonly number[]) => {
      let index = 0;
      return {
        checkpointKey,
        order,
        targetContextName: "synthetic",
        projectionName: checkpointKey,
        runOnce: vi.fn(async () => {
          calls.push(`${checkpointKey}:${index}`);
          return { processed: processed[index++] ?? 0, lastGlobalPosition: "0" as never };
        }),
      };
    };
    const consumer = makeRunner("aa-synthetic-consumer", 20, [0, 1, 0]);
    const producer = makeRunner("zz-synthetic-producer", 40, [1, 0, 0]);
    const groups = [
      { targetContextName: "synthetic", projectionName: "consumer", subscriptionRunners: [consumer] },
      { targetContextName: "synthetic", projectionName: "producer", subscriptionRunners: [producer] },
    ] as never;

    await drainProjectionGroups({ projectionGroups: groups });

    expect(calls.indexOf("aa-synthetic-consumer:1")).toBeGreaterThan(calls.indexOf("zz-synthetic-producer:0"));
    expect(calls.filter((call) => call.startsWith("aa-synthetic-consumer")).length).toBeGreaterThan(1);
    expect(calls.filter((call) => call.startsWith("zz-synthetic-producer")).length).toBeGreaterThan(1);
  });

  it.each(["leased global drain", "leased no-groups context sync"] as const)(
    "repeats %s passes until a later group leaves no earlier work, running each group under its lease",
    async (path) => {
      const calls: string[] = [];
      let held: string | null = null;
      const makeRunner = (
        checkpointKey: string,
        projectionName: string,
        order: number,
        processed: readonly number[],
      ) => {
        let index = 0;
        return {
          checkpointKey,
          order,
          sourceContextName: "synthetic",
          targetContextName: "synthetic",
          projectionName,
          runOnce: vi.fn(async () => {
            calls.push(`${checkpointKey}:${index}:${held === `synthetic.${projectionName}` ? "held" : "unheld"}`);
            return { processed: processed[index++] ?? 0, lastGlobalPosition: "0" as never };
          }),
        };
      };
      const consumer = makeRunner("aa-synthetic-consumer", "consumer", 20, [0, 1, 0]);
      const producer = makeRunner("zz-synthetic-producer", "producer", 40, [1, 0, 0]);
      const groups = [
        {
          targetContextName: "synthetic",
          projectionName: "consumer",
          requiredDuringBootstrap: false,
          subscriptionRunners: [consumer],
        },
        {
          targetContextName: "synthetic",
          projectionName: "producer",
          requiredDuringBootstrap: false,
          subscriptionRunners: [producer],
        },
      ] as never;
      let leaseCalls = 0;
      const runWithLease: ProjectionGroupLeaseRunner = async (group, _signal, work) => {
        leaseCalls += 1;
        held = `${group.targetContextName}.${group.projectionName}`;
        try {
          return await work({});
        } finally {
          held = null;
        }
      };

      if (path === "leased global drain") {
        await drainProjectionGroups({ projectionGroups: groups }, undefined, runWithLease);
      } else {
        await syncContextProjectionGroups(
          { mountedContexts: [{ contextName: "synthetic" }] as never, projectionGroups: groups },
          "synthetic",
          { requiredOnly: true, runWithLease },
        );
      }

      expect(calls.indexOf("aa-synthetic-consumer:1:held")).toBeGreaterThan(
        calls.indexOf("zz-synthetic-producer:0:held"),
      );
      expect(calls.filter((call) => call.startsWith("aa-synthetic-consumer")).length).toBeGreaterThan(1);
      expect(calls.filter((call) => call.startsWith("zz-synthetic-producer")).length).toBeGreaterThan(1);
      expect(calls.filter((call) => call.endsWith(":unheld"))).toEqual([]);
      expect(leaseCalls).toBeGreaterThan(2);
    },
  );

  describe("a source that appends between two groups", () => {
    const itemKey = "catalog-item-projection:catalog:v1";
    const reactionKey = "catalog-measure-resolution:catalog:v1";

    /** The reaction applies an item event only once the item projection's checkpoint has reached it. */
    function liveCatalog(options: Readonly<{ stuck?: "items" | "reaction"; reactionRevision?: number }> = {}) {
      const pool = createMockPool();
      const events = [createStoredEvent("1", "catalog.item.published", {})];
      sourceEventsByPool.set(pool, events);
      const append = () => events.push(createStoredEvent(String(events.length + 1), "catalog.item.published", {}));
      const revisions = getProjectionRevisionStore(pool);
      revisions.set("catalog:catalog-item-projection", 1);
      revisions.set("catalog:catalog-measure-resolution", 1);
      const checkpoint = (key: string) => Number(getCheckpointStore(pool).get(key) ?? "0");
      const resolved: string[] = [];
      const subscription = (projectionName: string, order: number, handle: (position: string) => void) =>
        createSubscriptionRunner("catalog", pool as never, pool as never, {
          subscriptionName: `catalog.${projectionName}`,
          sourceContextName: "catalog",
          projectionName,
          subscriptionVersion: 1,
          handlers: { "catalog.item.published": async (event) => handle(event.globalPosition) },
          eventTypes: ["catalog.item.published"],
          checkpointBatchSize: 1,
          order,
        });
      const items = subscription("catalog-item-projection", 1, (position) => {
        if (options.stuck === "items" && position !== "1")
          throw createProjectionDependencyWaitError("items stuck", "stuck");
      });
      const reaction = subscription("catalog-measure-resolution", 100, (position) => {
        if (options.stuck === "reaction" && position !== "1") {
          throw createProjectionDependencyWaitError("reaction stuck", "stuck");
        }
        if (checkpoint(itemKey) < Number(position)) {
          throw createProjectionDependencyWaitError(`items have not applied evt_${position} yet.`, `evt_${position}`);
        }
        resolved.push(position);
      });
      const group = (projectionName: string, projectionRevision: number) => ({
        projectionName,
        projectionRevision,
        sourceContextNames: ["catalog"],
        ownedTables: [],
        resetStrategy: "replay-only" as const,
        requiredDuringBootstrap: true,
      });
      const runtime = createMountedRuntime(
        "catalog",
        pool,
        [group("catalog-item-projection", 1), group("catalog-measure-resolution", options.reactionRevision ?? 1)],
        [items, reaction],
      );
      // The import appends after the item group released its lease and before the reaction reads.
      const appendBeforeReaction =
        (times: number): ProjectionGroupLeaseRunner =>
        async (leased, signal, work) => {
          if (leased.projectionName === "catalog-measure-resolution" && times > 0) {
            times -= 1;
            append();
          }
          return work({ signal });
        };
      return { append, checkpoint, events, resolved, runtime, appendBeforeReaction };
    }

    it.each(["sync", "drain"] as const)("gives both groups another pass in a leased %s", async (path) => {
      const catalog = liveCatalog();
      const runWithLease = catalog.appendBeforeReaction(1);

      if (path === "sync") await syncContextProjectionGroups(catalog.runtime, "catalog", { runWithLease });
      else await drainProjectionGroups(catalog.runtime, undefined, runWithLease);

      expect(catalog.resolved).toEqual(["1", "2"]);
      expect(catalog.checkpoint(itemKey)).toBe(2);
      expect(catalog.checkpoint(reactionKey)).toBe(2);
    });

    it("finishes a sync while the source keeps appending, once the first wait's facts are applied", async () => {
      const catalog = liveCatalog();

      await syncContextProjectionGroups(catalog.runtime, "catalog", {
        runWithLease: catalog.appendBeforeReaction(Number.POSITIVE_INFINITY),
      });

      expect(catalog.events).toHaveLength(3);
      expect(catalog.resolved).toEqual(["1", "2"]);
    });

    it.each(["sync", "drain"] as const)("fails a %s whose dependency never applies the event", async (path) => {
      const catalog = liveCatalog({ stuck: "items" });
      catalog.append();

      await expect(
        path === "sync"
          ? syncContextProjectionGroups(catalog.runtime, "catalog")
          : drainProjectionGroups(catalog.runtime),
      ).rejects.toThrow("items stuck");
      expect(catalog.resolved).not.toContain("2");
    });

    it.each(["sync", "drain"] as const)(
      "fails a %s held twice on one event while another group progresses",
      async (path) => {
        const catalog = liveCatalog({ stuck: "reaction" });
        const runWithLease = catalog.appendBeforeReaction(5);

        await expect(
          path === "sync"
            ? syncContextProjectionGroups(catalog.runtime, "catalog", { runWithLease })
            : drainProjectionGroups(catalog.runtime, undefined, runWithLease),
        ).rejects.toThrow("reaction stuck");
        expect(catalog.checkpoint(itemKey)).toBe(2);
        expect(catalog.events).toHaveLength(3);
      },
    );

    it("fails a rebuild that a second attempt leaves unfinished, without recording its revision", async () => {
      const catalog = liveCatalog({ reactionRevision: 2 });

      await expect(
        syncContextProjectionGroups(catalog.runtime, "catalog", {
          runWithLease: catalog.appendBeforeReaction(Number.POSITIVE_INFINITY),
        }),
      ).rejects.toThrow("items have not applied evt_3 yet.");

      await refreshProjectionGroupStatuses(catalog.runtime);
      expect(catalog.runtime.projectionGroups[1]!.getStatus().revisionStale).toBe(true);
    });
  });

  describe("repeated runtime-wide drains that share a memory", () => {
    const upstreamKey = "upstream-items:upstream:v1";
    const viewKey = "downstream-view:upstream:v1";

    function repeatedDrains() {
      const pools = { upstream: createMockPool(), downstream: createMockPool() };
      const append = (context: keyof typeof pools, position: string) => {
        const events = sourceEventsByPool.get(pools[context]) ?? [];
        events.push(createStoredEvent(position, `${context}.item.created`, {}));
        sourceEventsByPool.set(pools[context], events);
      };
      const applied: string[] = [];
      const reactions: { onUpstreamItem?: () => void } = {};
      const runner = (target: keyof typeof pools, source: keyof typeof pools, projectionName: string, order: number) =>
        createSubscriptionRunner(target, pools[target] as never, pools[source] as never, {
          subscriptionName: `${target}.${projectionName}`,
          sourceContextName: source,
          projectionName,
          subscriptionVersion: 1,
          handlers: {
            [`${source}.item.created`]: async (event) => {
              applied.push(`${projectionName}:${event.globalPosition}`);
              if (projectionName === "downstream-view") reactions.onUpstreamItem?.();
            },
          },
          eventTypes: [`${source}.item.created`],
          order,
        });
      const groups = [
        ["downstream", "downstream", "downstream-items", 1],
        ["upstream", "upstream", "upstream-items", 2],
        ["downstream", "upstream", "downstream-view", 3],
      ] as const;
      const projectionGroups = groups.map(([target, source, projectionName, order]) => ({
        targetContextName: target,
        projectionName,
        subscriptionRunners: [runner(target, source, projectionName, order)],
      })) as never;
      const memory = createProjectionDrainMemory(
        Object.entries(pools).map(([contextName, pool]) => ({ contextName, pool: pool as never })),
      );
      /** The groups a drain took a lease for, in order. */
      const drain = async (context?: { settleIdleCheckpoints: true }) => {
        const visited: string[] = [];
        const runWithLease: ProjectionGroupLeaseRunner = async (group, _signal, work) => {
          visited.push(group.projectionName);
          return work({});
        };
        await drainProjectionGroups({ projectionGroups }, context, runWithLease, memory);
        return visited;
      };
      append("upstream", "1");
      append("downstream", "1");
      return { append, applied, drain, pools, reactions };
    }

    it("visits only the groups whose source changed", async () => {
      const f = repeatedDrains();
      expect(new Set(await f.drain())).toEqual(new Set(["downstream-items", "upstream-items", "downstream-view"]));
      expect(await f.drain()).toEqual([]);

      f.append("downstream", "2");
      expect(new Set(await f.drain())).toEqual(new Set(["downstream-items"]));
      expect(f.applied.filter((entry) => entry === "downstream-items:2")).toHaveLength(1);
      expect(await f.drain()).toEqual([]);
    });

    it("returns to a group that another group's handler gives work within the same drain", async () => {
      const f = repeatedDrains();
      await f.drain();
      f.reactions.onUpstreamItem = () => {
        f.reactions.onUpstreamItem = undefined;
        f.append("downstream", "2");
      };
      f.append("upstream", "2");

      await f.drain();

      expect(f.applied).toContain("downstream-items:2");
    });

    it.each(["deleted", "rewound"] as const)("visits a group whose checkpoint was %s", async (change) => {
      const f = repeatedDrains();
      f.append("upstream", "2");
      await f.drain();
      if (change === "deleted") getCheckpointStore(f.pools.downstream).delete(viewKey);
      else getCheckpointStore(f.pools.downstream).set(viewKey, "1");

      expect(new Set(await f.drain())).toEqual(new Set(["downstream-view"]));
      expect(getCheckpointStore(f.pools.downstream).get(viewKey)).toBe("2");
    });

    it("visits every group when it settles idle checkpoints", async () => {
      const f = repeatedDrains();
      await f.drain();

      expect(await f.drain({ settleIdleCheckpoints: true })).toEqual([
        "downstream-items",
        "upstream-items",
        "downstream-view",
      ]);
      expect(getCheckpointStore(f.pools.upstream).get(upstreamKey)).toBe("1");
    });

    it("settles every group once, then only the groups whose source grew", async () => {
      const f = repeatedDrains();
      await f.drain();
      f.reactions.onUpstreamItem = () => {
        f.reactions.onUpstreamItem = undefined;
        f.append("downstream", "2");
      };
      f.append("upstream", "2");

      expect(await f.drain({ settleIdleCheckpoints: true })).toEqual([
        "downstream-items",
        "upstream-items",
        "downstream-view",
        "downstream-items",
      ]);
      expect(getCheckpointStore(f.pools.downstream).get("downstream-items:downstream:v1")).toBe("2");
      expect(getCheckpointStore(f.pools.upstream).get(upstreamKey)).toBe("2");
      expect(getCheckpointStore(f.pools.downstream).get(viewKey)).toBe("2");
    });
  });

  it("resetting a projection group clears every contributing checkpoint", async () => {
    const identitySourcePool = createMockPool();
    const marketplaceSourcePool = createMockPool();
    const targetPool = createMockPool();

    sourceEventsByPool.set(identitySourcePool, [
      createStoredEvent("1", "identity.account.created", { accountId: "acc_1" }),
    ]);
    sourceEventsByPool.set(marketplaceSourcePool, [
      createStoredEvent("1", "marketplace.listing.created", { listingId: "lst_1" }),
    ]);

    const identityRunner = createSubscriptionRunner("discovery", targetPool as never, identitySourcePool as never, {
      subscriptionName: "discovery.identity-market-projection",
      sourceContextName: "identity",
      projectionName: "discovery-market-projection",
      subscriptionVersion: 1,
      handlers: {
        "identity.account.created": async () => undefined,
      },
      eventTypes: ["identity.account.created"],
      order: 20,
    });
    const marketplaceRunner = createSubscriptionRunner(
      "discovery",
      targetPool as never,
      marketplaceSourcePool as never,
      {
        subscriptionName: "discovery.marketplace-market-projection",
        sourceContextName: "marketplace",
        projectionName: "discovery-market-projection",
        subscriptionVersion: 1,
        handlers: {
          "marketplace.listing.created": async () => undefined,
        },
        eventTypes: ["marketplace.listing.created"],
        order: 30,
      },
    );

    await identityRunner.runOnce();
    await marketplaceRunner.runOnce();

    const [group] = createProjectionGroupRuntime(
      "discovery",
      targetPool,
      [
        {
          projectionName: "discovery-market-projection",
          sourceContextNames: ["identity", "marketplace"],
          ownedTables: ["discovery_market_accounts", "discovery_market_listings"],
          resetStrategy: "replay-only",
          requiredDuringBootstrap: true,
        },
      ],
      [identityRunner, marketplaceRunner],
    );

    await resetProjectionGroup(group);

    expect(getCheckpointStore(targetPool).get("discovery-market-projection:identity:v1")).toBeUndefined();
    expect(getCheckpointStore(targetPool).get("discovery-market-projection:marketplace:v1")).toBeUndefined();
    expect(getTruncateLog(targetPool)).toEqual([]);
  });

  it("fails closed when an owned-table projection group omits reset strategy", async () => {
    const targetPool = createMockPool();

    expect(() =>
      createProjectionGroupRuntime(
        "inventory",
        targetPool,
        [
          {
            projectionName: "inventory-catalog-item-projection",
            sourceContextNames: ["catalog"],
            ownedTables: ["inventory_catalog_items"],
            requiredDuringBootstrap: true,
          },
        ],
        [],
      ),
    ).toThrow("owns read-model tables but does not declare resetStrategy");
  });

  it("allows projection groups to omit explicitly optional unmounted sources", () => {
    const targetPool = createMockPool();
    const runner = createSubscriptionRunner("platform-operations", targetPool as never, targetPool as never, {
      subscriptionName: "platform-operations.reported-content-queue-projection",
      sourceContextName: "platform-operations",
      projectionName: "reported-content-queue-projection",
      subscriptionVersion: 1,
      handlers: {
        "platform-operations.reported-content.action-recorded": async () => undefined,
      },
      eventTypes: ["platform-operations.reported-content.action-recorded"],
    });

    const [group] = createProjectionGroupRuntime(
      "platform-operations",
      targetPool,
      [
        {
          projectionName: "reported-content-queue-projection",
          sourceContextNames: ["marketplace", "platform-operations"],
          optionalSourceContextNames: ["marketplace"],
          ownedTables: ["platform_operations_reported_content_queue_pages"],
          resetStrategy: "replay-only",
          requiredDuringBootstrap: true,
        },
      ],
      [runner],
    );

    expect(group.sourceContextNames).toEqual(["marketplace", "platform-operations"]);
    expect(group.subscriptionRunners.map((entry) => entry.sourceContextName)).toEqual(["platform-operations"]);
  });

  it("omits projection groups whose only sources are explicitly optional and unmounted", () => {
    const targetPool = createMockPool();

    const groups = createProjectionGroupRuntime(
      "inventory",
      targetPool,
      [
        {
          projectionName: "inventory-fulfillment-restock-workflow",
          sourceContextNames: ["fulfillment"],
          optionalSourceContextNames: ["fulfillment"],
          ownedTables: ["inventory_fulfillment_shipment_sources"],
          resetStrategy: "truncate-owned-tables",
          requiredDuringBootstrap: false,
        },
      ],
      [],
    );

    expect(groups).toEqual([]);
  });

  it("omits all-sources-mounted projection groups when any source context is unmounted", () => {
    const targetPool = createMockPool();

    const groups = createProjectionGroupRuntime(
      "auth",
      targetPool,
      [
        {
          projectionName: "auth-agent-order-webhook-projection",
          sourceContextNames: ["ordering", "payments"],
          sourceContextMount: "when-all-sources-mounted",
          ownedTables: ["identity_agent_webhook_deliveries"],
          resetStrategy: "append-only-no-reset",
          requiredDuringBootstrap: false,
        },
      ],
      [],
    );

    expect(groups).toEqual([]);
  });

  it("fails closed when a side-effect projection group declares owned tables", async () => {
    const targetPool = createMockPool();

    expect(() =>
      createProjectionGroupRuntime(
        "ordering",
        targetPool,
        [
          {
            projectionName: "ordering-inventory-reservation-outcomes",
            sourceContextNames: ["inventory"],
            ownedTables: ["ordering_order_hold_pages"],
            resetStrategy: "replay-only",
            requiredDuringBootstrap: false,
            sideEffectOnly: true,
          },
        ],
        [],
      ),
    ).toThrow(
      "Context 'ordering' projection group 'ordering-inventory-reservation-outcomes' is side-effect-only and cannot own read-model tables: ordering_order_hold_pages.",
    );
  });

  it("preserves a custom truncate-strategy reset guard without pre-truncating its owned tables", async () => {
    const pool = createMockPool();
    const query = pool.query;
    pool.query = async (sql, params) =>
      sql.includes("FROM pg_constraint")
        ? { rows: [{ referenced_table: "guarded_rows", dependent_table: "child_rows" }] }
        : query(sql, params);
    const runner = createSubscriptionRunner("target", pool as never, pool as never, {
      subscriptionName: "target.guarded",
      sourceContextName: "target",
      projectionName: "guarded",
      subscriptionVersion: 1,
      eventTypes: ["target.recorded"],
      handlers: { "target.recorded": async () => undefined },
    });
    const child = createSubscriptionRunner("target", pool as never, pool as never, {
      subscriptionName: "target.child",
      sourceContextName: "target",
      projectionName: "child",
      subscriptionVersion: 1,
      eventTypes: ["target.recorded"],
      handlers: { "target.recorded": async () => undefined },
    });
    const guardedGroup: BcProjectionGroup = {
      projectionName: "guarded",
      sourceContextNames: ["target"],
      ownedTables: ["guarded_rows"],
      resetStrategy: "truncate-owned-tables",
      reset: defineBcProjectionGroupReset(async (_database: unknown) => {
        throw new Error("custom dependent guard");
      }),
    };
    const groups = createProjectionGroupRuntime(
      "target",
      pool,
      [
        guardedGroup,
        {
          projectionName: "child",
          sourceContextNames: ["target"],
          ownedTables: ["child_rows"],
          resetStrategy: "truncate-owned-tables",
        },
      ],
      [runner, child],
    );
    const group = groups.find((candidate) => candidate.projectionName === "guarded")!;
    await expect(resetProjectionGroup(group)).rejects.toThrow("custom dependent guard");
    expect(getTruncateLog(pool)).toEqual([]);
  });

  it("truncates the complete validated owned-table closure in one statement without cascade", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
    });
    const [group] = createProjectionGroupRuntime(
      "inventory",
      targetPool,
      [
        {
          projectionName: "inventory-catalog-item-projection",
          sourceContextNames: ["catalog"],
          ownedTables: ["inventory_catalog_items", "inventory_catalog_blueprints"],
          resetStrategy: "truncate-owned-tables",
          requiredDuringBootstrap: true,
        },
      ],
      [runner],
    );

    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    await group.reset(undefined, { db: { query } as never });

    expect(query).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith("TRUNCATE TABLE inventory_catalog_items, inventory_catalog_blueprints");

    const revisionSyncToken = await resetProjectionGroup(group);

    expect(getTruncateLog(targetPool)).toEqual([["inventory_catalog_items", "inventory_catalog_blueprints"]]);
    expect(revisionSyncToken).toMatchObject({ generation: "2" });
    expect(
      getProjectionGroupGenerationStore(targetPool).get("inventory:inventory-catalog-item-projection"),
    ).toMatchObject({ target_projection_revision: 1 });
    await expect(
      loadProjectionGroupGeneration(targetPool as never, {
        targetContextName: "inventory",
        projectionName: "inventory-catalog-item-projection",
      }),
    ).resolves.toEqual({ activeGeneration: "1", rebuildingGeneration: "2", state: "rebuilding" });

    const ordinaryStatus = await group.refreshStatus();
    expect(Object.hasOwn(ordinaryStatus, "revisionSyncToken")).toBe(false);
    await expect(group.refreshStatus({ captureRevisionSyncToken: true })).resolves.toMatchObject({
      revisionSyncToken: { generation: "2" },
      rebuildingProjectionRevision: 1,
    });

    await group.markRevisionSynced(revisionSyncToken);
    expect(
      getProjectionGroupGenerationStore(targetPool).get("inventory:inventory-catalog-item-projection"),
    ).toMatchObject({
      active_generation: "2",
      rebuilding_generation: null,
      state: "active",
    });
  });

  it.each(["markRevisionSynced", "completeGenerationRebuild"] as const)(
    "completion fence rejects a stale token through %s without claiming the revision",
    async (method) => {
      const pool = createMockPool();
      const runner = createSubscriptionRunner("discovery", pool as never, pool as never, {
        subscriptionName: "discovery.items",
        sourceContextName: "discovery",
        projectionName: "items",
        subscriptionVersion: 1,
        handlers: {},
      });
      const [group] = createProjectionGroupRuntime(
        "discovery",
        pool,
        [
          {
            projectionName: "items",
            sourceContextNames: ["discovery"],
            ownedTables: [],
            projectionRevision: 2,
          },
        ],
        [runner],
      );
      const stale = await group.startGenerationRebuild!();
      const current = await group.startGenerationRebuild!();
      await expect(group[method]!(stale)).rejects.toThrow("stale rebuild token");
      expect(getProjectionRevisionStore(pool).get("discovery:items")).toBeUndefined();
      expect(group.getStatus().storedProjectionRevision).toBeNull();
      expect(getProjectionGroupGenerationStore(pool).get("discovery:items")).toMatchObject({
        active_generation: "1",
        rebuilding_generation: current.generation,
        state: "rebuilding",
      });
    },
  );

  it.each([1, null])(
    "rejects completion for target revision %s and records the replacement target",
    async (targetRevision) => {
      const pool = createMockPool();
      const runner = createSubscriptionRunner("discovery", pool as never, pool as never, {
        subscriptionName: "discovery.items",
        sourceContextName: "discovery",
        projectionName: "items",
        subscriptionVersion: 1,
        handlers: {},
      });
      const [group] = createProjectionGroupRuntime(
        "discovery",
        pool,
        [
          {
            projectionName: "items",
            sourceContextNames: ["discovery"],
            ownedTables: [],
            projectionRevision: 2,
          },
        ],
        [runner],
      );
      const stale = await group.startGenerationRebuild!();
      const generations = getProjectionGroupGenerationStore(pool);
      generations.get("discovery:items")!.target_projection_revision = targetRevision;
      await expect(group.refreshStatus({ captureRevisionSyncToken: true })).resolves.toMatchObject({
        rebuildingProjectionRevision: targetRevision,
        revisionSyncToken: stale,
      });
      await expect(group.markRevisionSynced(stale)).rejects.toThrow("stale rebuild token");
      await expect(group.completeGenerationRebuild!(stale)).rejects.toThrow("stale rebuild token");
      expect(getProjectionRevisionStore(pool).get("discovery:items")).toBeUndefined();
      const replacement = await resetProjectionGroup(group);
      expect(replacement).toMatchObject({ generation: "3" });
      expect(generations.get("discovery:items")).toMatchObject({ target_projection_revision: 2 });
      await group.markRevisionSynced(replacement);
      expect(getProjectionRevisionStore(pool).get("discovery:items")).toBe(2);
    },
  );

  it("explicit rebuild starts a new target generation rather than resuming the existing one", async () => {
    const pool = createMockPool();
    const runner = createSubscriptionRunner("discovery", pool as never, pool as never, {
      subscriptionName: "discovery.items",
      sourceContextName: "discovery",
      projectionName: "items",
      subscriptionVersion: 1,
      handlers: {},
    });
    const [group] = createProjectionGroupRuntime(
      "discovery",
      pool,
      [
        {
          projectionName: "items",
          sourceContextNames: ["discovery"],
          ownedTables: [],
          projectionRevision: 2,
        },
      ],
      [runner],
    );
    await resetProjectionGroup(group);
    await rebuildProjectionGroup(group);
    expect(getProjectionGroupGenerationStore(pool).get("discovery:items")).toMatchObject({
      active_generation: "3",
      rebuilding_generation: null,
      target_projection_revision: 2,
      state: "active",
    });
  });

  it("load-projection-group-generation preserves decimal identity and fails closed for partial or invalid rows", async () => {
    const load = (row: Record<string, unknown>) =>
      loadProjectionGroupGeneration(
        {
          query: async () => ({ rows: [row] }),
        } as never,
        { targetContextName: "inventory", projectionName: "inventory-catalog-item-projection" },
      );

    await expect(
      load({
        active_generation: "9223372036854775806",
        rebuilding_generation: "9223372036854775807",
        state: "rebuilding",
      }),
    ).resolves.toEqual({
      activeGeneration: "9223372036854775806",
      rebuildingGeneration: "9223372036854775807",
      state: "rebuilding",
    });

    const invalidRows = [
      { active_generation: "1", rebuilding_generation: null },
      { active_generation: "1", rebuilding_generation: null, state: "unknown" },
      { active_generation: "0", rebuilding_generation: null, state: "active" },
      { active_generation: Number.MAX_SAFE_INTEGER + 1, rebuilding_generation: null, state: "active" },
      { active_generation: "2", rebuilding_generation: "2", state: "rebuilding" },
      { active_generation: "2", rebuilding_generation: null, state: "rebuilding" },
      { active_generation: "2", rebuilding_generation: "3", state: "active" },
      { active_generation: "2", rebuilding_generation: null, state: "active", unexpected: true },
    ];

    for (const row of invalidRows) {
      await expect(load(row)).resolves.toBeNull();
    }
  });

  it("rebuilding a projection group replays from origin without truncating live read tables", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_2" }),
    ]);

    const seenPositions: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          seenPositions.push(event.globalPosition);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      order: 10,
    });

    await runner.runOnce();

    const [group] = createProjectionGroupRuntime(
      "inventory",
      targetPool,
      [
        {
          projectionName: "inventory-catalog-item-projection",
          sourceContextNames: ["catalog"],
          ownedTables: ["inventory_catalog_items", "inventory_catalog_blueprints"],
          resetStrategy: "replay-only",
          requiredDuringBootstrap: true,
        },
      ],
      [runner],
    );

    await rebuildProjectionGroup(group);

    expect(seenPositions).toEqual(["1", "2", "1", "2"]);
    expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe("2");
    expect(getTruncateLog(targetPool)).toEqual([]);
    expect(group.getStatus().caughtUp).toBe(true);
  });

  it("retains previous projection generations until the retention cleanup job runs", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" })]);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
    });
    const [group] = createProjectionGroupRuntime(
      "inventory",
      targetPool,
      [
        {
          projectionName: "inventory-catalog-item-projection",
          sourceContextNames: ["catalog"],
          ownedTables: ["inventory_catalog_items"],
          resetStrategy: "generation-cutover",
          reset: defineBcProjectionGroupReset(async (_database: unknown) => undefined),
          requiredDuringBootstrap: true,
        } as BcProjectionGroup,
      ],
      [runner],
    );

    await rebuildProjectionGroup(group, { operationId: "projection-operation-test" });

    expect(getGenerationRetentionStore(targetPool)).toEqual(new Set(["inventory:inventory-catalog-item-projection"]));
    await expect(
      cleanupRuntimeProjectionGenerations({
        mountedContexts: [
          {
            contextName: "inventory",
            module: {} as unknown as BcApiModule,
            services: {},
            pool: targetPool as never,
            projectionHandlerSets: [],
          },
        ],
      }),
    ).resolves.toBe(1);
    expect(getGenerationRetentionStore(targetPool)).toEqual(new Set());
  });

  it("cleans projection generations only for mounted contexts that own projection groups", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const analyticalPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" })]);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
    });
    const [group] = createProjectionGroupRuntime(
      "inventory",
      targetPool,
      [
        {
          projectionName: "inventory-catalog-item-projection",
          sourceContextNames: ["catalog"],
          ownedTables: ["inventory_catalog_items"],
          resetStrategy: "generation-cutover",
          reset: defineBcProjectionGroupReset(async (_database: unknown) => undefined),
          requiredDuringBootstrap: true,
        } as BcProjectionGroup,
      ],
      [runner],
    );

    await rebuildProjectionGroup(group, { operationId: "projection-operation-test" });
    getGenerationRetentionStore(analyticalPool).add("insights:stale-analytical-projection");

    await expect(
      cleanupRuntimeProjectionGenerations({
        mountedContexts: [
          {
            contextName: "inventory",
            module: {} as unknown as BcApiModule,
            services: {},
            pool: targetPool as never,
            projectionHandlerSets: [],
          },
          {
            contextName: "insights",
            module: {} as unknown as BcApiModule,
            services: {},
            pool: analyticalPool as never,
            projectionHandlerSets: [],
          },
        ],
        projectionGroups: [group],
      }),
    ).resolves.toBe(1);

    expect(getGenerationRetentionStore(targetPool)).toEqual(new Set());
    expect(getGenerationRetentionStore(analyticalPool)).toEqual(new Set(["insights:stale-analytical-projection"]));
  });

  it("keeps the active projection generation retained when a generation rebuild fails", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" })]);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          throw new Error("projection failed");
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      errorPolicy: "global-strict",
    });
    const [group] = createProjectionGroupRuntime(
      "inventory",
      targetPool,
      [
        {
          projectionName: "inventory-catalog-item-projection",
          sourceContextNames: ["catalog"],
          ownedTables: ["inventory_catalog_items"],
          resetStrategy: "generation-cutover",
          reset: defineBcProjectionGroupReset(async (_database: unknown) => undefined),
          requiredDuringBootstrap: true,
        } as BcProjectionGroup,
      ],
      [runner],
    );

    await expect(rebuildProjectionGroup(group, { operationId: "projection-operation-test" })).rejects.toThrow(
      "projection failed",
    );

    expect(getGenerationRetentionStore(targetPool)).toEqual(new Set());
    expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBeUndefined();
  });

  it("marks a projection revision after a successful sync without rebuilding unchanged projections", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" })]);
    getProjectionRevisionStore(targetPool).set("inventory:inventory-catalog-item-projection", 2);

    const seenPositions: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          seenPositions.push(event.globalPosition);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
    });
    const runtime = createMountedRuntime(
      "inventory",
      targetPool,
      [
        {
          projectionName: "inventory-catalog-item-projection",
          projectionRevision: 2,
          sourceContextNames: ["catalog"],
          ownedTables: ["inventory_catalog_items"],
          resetStrategy: "replay-only",
          requiredDuringBootstrap: true,
        },
      ],
      [runner],
    );

    await syncContextProjectionGroups(runtime, "inventory");

    expect(seenPositions).toEqual(["1"]);
    expect(getTruncateLog(targetPool)).toEqual([]);
    expect(getProjectionRevisionStore(targetPool).get("inventory:inventory-catalog-item-projection")).toBe(2);
    expect(runtime.projectionGroups[0].getStatus().revisionStale).toBe(false);
  });

  it("automatically rebuilds a projection group when the declared projection revision changes", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_2" }),
    ]);
    getCheckpointStore(targetPool).set("inventory-catalog-item-projection:catalog:v1", "2");
    getProjectionRevisionStore(targetPool).set("inventory:inventory-catalog-item-projection", 1);

    const seenPositions: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          seenPositions.push(event.globalPosition);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
    });
    const runtime = createMountedRuntime(
      "inventory",
      targetPool,
      [
        {
          projectionName: "inventory-catalog-item-projection",
          projectionRevision: 2,
          sourceContextNames: ["catalog"],
          ownedTables: ["inventory_catalog_items"],
          resetStrategy: "replay-only",
          requiredDuringBootstrap: true,
        },
      ],
      [runner],
    );

    await syncContextProjectionGroups(runtime, "inventory");

    expect(seenPositions).toEqual(["1", "2"]);
    expect(getTruncateLog(targetPool)).toEqual([]);
    expect(getProjectionRevisionStore(targetPool).get("inventory:inventory-catalog-item-projection")).toBe(2);
    expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe("2");
    expect(runtime.projectionGroups[0].getStatus().revisionStale).toBe(false);
  });

  it.each(["global-strict", "strict-per-stream"] as const)(
    "does not mark the new projection revision when automatic rebuild fails with %s",
    async (errorPolicy) => {
      const sourcePool = createMockPool();
      const targetPool = createMockPool();
      sourceEventsByPool.set(sourcePool, [
        createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }),
      ]);
      getCheckpointStore(targetPool).set("inventory-catalog-item-projection:catalog:v1", "1");
      getProjectionRevisionStore(targetPool).set("inventory:inventory-catalog-item-projection", 1);
      let failReplay = true;

      const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
        subscriptionName: "inventory.catalog-item-projection",
        sourceContextName: "catalog",
        projectionName: "inventory-catalog-item-projection",
        subscriptionVersion: 1,
        handlers: {
          "catalog.catalog-item.published": async () => {
            if (failReplay) throw new Error("projection handler failed");
          },
        },
        eventTypes: ["catalog.catalog-item.published"],
        errorPolicy,
      });
      const runtime = createMountedRuntime(
        "inventory",
        targetPool,
        [
          {
            projectionName: "inventory-catalog-item-projection",
            projectionRevision: 2,
            sourceContextNames: ["catalog"],
            ownedTables: ["inventory_catalog_items"],
            resetStrategy: "replay-only",
            requiredDuringBootstrap: true,
          },
        ],
        [runner],
      );

      await expect(syncContextProjectionGroups(runtime, "inventory")).rejects.toThrow(
        errorPolicy === "global-strict" ? "projection handler failed" : "blocked streams",
      );

      expect(getTruncateLog(targetPool)).toEqual([]);
      expect(getProjectionRevisionStore(targetPool).get("inventory:inventory-catalog-item-projection")).toBe(1);

      await refreshProjectionGroupStatuses(runtime);
      expect(runtime.projectionGroups[0].getStatus()).toMatchObject({
        revisionStale: true,
        state: errorPolicy === "global-strict" ? "error" : "degraded",
        lastError: errorPolicy === "global-strict" ? "projection handler failed" : null,
        blockedStreamCount: errorPolicy === "global-strict" ? 0 : 1,
      });
      failReplay = false;
      await syncContextProjectionGroups(runtime, "inventory");
      expect(getProjectionRevisionStore(targetPool).get("inventory:inventory-catalog-item-projection")).toBe(2);
      expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe("1");
      expect(runtime.projectionGroups[0].getStatus()).toMatchObject({ revisionStale: false, blockedStreamCount: 0 });
    },
  );

  it("reports degraded replay status while a required projection group is still catching up", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" })]);

    let releaseHandler: () => void = () => undefined;
    const handlerBlocked = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });

    const runner = createSubscriptionRunner("pricing", targetPool as never, sourcePool as never, {
      subscriptionName: "pricing.catalog-input-projection",
      sourceContextName: "catalog",
      projectionName: "pricing-catalog-input-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          await handlerBlocked;
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      order: 10,
    });

    const [group] = createProjectionGroupRuntime(
      "pricing",
      targetPool,
      [
        {
          projectionName: "pricing-catalog-input-projection",
          sourceContextNames: ["catalog"],
          ownedTables: ["pricing_catalog_item_inputs"],
          resetStrategy: "replay-only",
          requiredDuringBootstrap: true,
        },
      ],
      [runner],
    );

    const runPromise = runner.runOnce();
    await Promise.resolve();

    const runningSummary = summarizeProjectionReplayStatuses(
      await refreshProjectionGroupStatuses({ projectionGroups: [group] }, { requiredOnly: true }),
    );
    expect(runningSummary).toMatchObject({
      status: "degraded",
      totalGroups: 1,
      requiredGroups: 1,
      runningGroups: 1,
      caughtUpGroups: 0,
      behindGroups: 1,
    });

    releaseHandler?.();
    await runPromise;

    const caughtUpSummary = summarizeProjectionReplayStatuses(
      await refreshProjectionGroupStatuses({ projectionGroups: [group] }, { requiredOnly: true }),
    );
    expect(caughtUpSummary).toMatchObject({
      status: "ok",
      totalGroups: 1,
      requiredGroups: 1,
      runningGroups: 0,
      caughtUpGroups: 1,
      behindGroups: 0,
    });
  });

  it("syncs only required projection groups during bootstrap catch-up", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", "marketplace.listing.created", { listingId: "lst_1" })]);

    const requiredSeen: string[] = [];
    const optionalSeen: string[] = [];
    const requiredRunner = createSubscriptionRunner("pricing", targetPool as never, sourcePool as never, {
      subscriptionName: "pricing.market-input-projection",
      sourceContextName: "marketplace",
      projectionName: "pricing-market-input-projection",
      subscriptionVersion: 1,
      handlers: {
        "marketplace.listing.created": async (event) => {
          requiredSeen.push(event.globalPosition);
        },
      },
      eventTypes: ["marketplace.listing.created"],
      order: 10,
    });
    const optionalRunner = createSubscriptionRunner("pricing", targetPool as never, sourcePool as never, {
      subscriptionName: "pricing.market-analytics-projection",
      sourceContextName: "marketplace",
      projectionName: "pricing-market-analytics-projection",
      subscriptionVersion: 1,
      handlers: {
        "marketplace.listing.created": async (event) => {
          optionalSeen.push(event.globalPosition);
        },
      },
      eventTypes: ["marketplace.listing.created"],
      order: 20,
    });

    const runtime = createMountedRuntime(
      "pricing",
      targetPool,
      [
        {
          projectionName: "pricing-market-input-projection",
          sourceContextNames: ["marketplace"],
          ownedTables: ["pricing_market_listing_inputs"],
          resetStrategy: "replay-only",
          requiredDuringBootstrap: true,
        },
        {
          projectionName: "pricing-market-analytics-projection",
          sourceContextNames: ["marketplace"],
          ownedTables: ["pricing_market_analytics"],
          resetStrategy: "replay-only",
          requiredDuringBootstrap: false,
        },
      ],
      [requiredRunner, optionalRunner],
    );

    await syncContextProjectionGroups(runtime, "pricing", { requiredOnly: true });

    expect(requiredSeen).toEqual(["1"]);
    expect(optionalSeen).toEqual([]);
    expect(getCheckpointStore(targetPool).get("pricing-market-input-projection:marketplace:v1")).toBe("1");
    expect(getCheckpointStore(targetPool).get("pricing-market-analytics-projection:marketplace:v1")).toBeUndefined();
  });
});
