import { expect, it } from "vitest";
import {
  createMultiContextTestPools,
  closeMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  rebuildProjectionGroup,
  resetProjectionGroup,
  drainContextProcesses,
} from "@chase-sets/bounded-context-runtime";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import { createPostgresWorkerLeasePort } from "@chase-sets/platform-runtime/worker-lease";
import { createPostgresPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkSignalStore } from "@chase-sets/platform-runtime/work-signal-store";
import { createProjectionWakeSchedulerRunners } from "@chase-sets/platform-runtime/projection-wake-scheduler";
import {
  categoryHostFingerprint,
  createCategoryProjectionSocket,
  createProjectionDispatch,
  IDLE_HOST_PASS_INTERVAL_MS,
  createProjectionReceiptPublisher,
  createCheckpointReadinessRecorder,
  createProjectionDispatchRecovery,
  createNativeProjectionDispatchRecovery,
  createProjectionGroupWorkerRunner,
  createWorkerRunnerLoop,
  ProjectionDispatchRecoveryRequiredError,
  ProjectionRebuildBlockedError,
  startProjectionDispatchPump,
  tryRunWithRenewedLease,
} from "@chase-sets/platform-runtime/worker";
import {
  fixtureRunner,
  data,
  untouched,
  parent,
  child,
  category,
  item,
  itemStream,
  fields,
  key,
  identity,
} from "./category-projection-replay.test-support";
import {
  configuration,
  setup,
  withProbe,
  withCategoryHost,
  hostDatabases,
  leased,
  token,
  checkpoint,
  ledger,
  leaseName,
  holdGate,
  waitFor,
} from "./category-native-runner-parity.test-support";

// Withhold just the optional push hints. Claims, readiness and waiter updates
// still execute on the real control database, including transaction clients.
function withoutNotifications(pool: PgTransactionalPool) {
  let withheld = 0;
  const query =
    (db: PgQueryable) =>
    async <Row>(sql: string, args?: readonly unknown[]) => {
      if (sql === "SELECT pg_notify($1, $2)") {
        withheld++;
        return { rows: [], rowCount: 1 };
      }
      return db.query<Row>(sql, args);
    };
  return {
    pool: {
      query: query(pool),
      connect: async () => {
        const client = await pool.connect();
        return { query: query(client), release: (error?: unknown) => client.release(error) };
      },
    } satisfies PgTransactionalPool,
    withheld: () => withheld,
  };
}

const config = configuration();
// Like the other host witness, select this case by name against a fresh fixture.
it.skipIf(!config?.host)(
  "hands category polling and claimed wakes from TS A to socket B and back on one fenced target",
  async () => {
    if (!config?.host) throw new Error("missing category host fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, inc, control, otherControl } = fixture;
      const plane = createPostgresPlatformControlPlane(control);
      const silent = withoutNotifications(control);
      const signals = createPostgresWorkSignalStore(silent.pool);
      const store = createPostgresEventStore({ pool: source });
      async function append(streamId: string, eventType: string, payload: JsonObject) {
        const [event] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: {
            tenantId: "tnt_category_fixture",
            audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
          } as EventStoreContext,
          events: [{ eventType: "catalog." + eventType, payload }],
        });
        return String(event!.globalPosition);
      }
      const assign = (categoryId: string) => append(itemStream, "catalog-item.category-assigned", { categoryId });
      const target = {
        sourceContextName: "catalog",
        targetContextName: "discovery",
        projectionName: identity,
        checkpointKey: key,
      };
      const runnerName = "discovery." + identity;
      let previous = 0n;
      async function confirm(position: string, owner: string, ids: string[]) {
        await leased(otherControl, (ctx) =>
          fixtureRunner(inc, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
        const fence = await token(control);
        expect(fence).toBeGreaterThan(previous);
        previous = fence;
        expect(await checkpoint(native)).toEqual({ pos: position, marker: position, owner, token: String(fence) });
        expect(await checkpoint(inc)).toMatchObject({ pos: position, marker: position });
        const rows = await data(native);
        expect(rows).toEqual(await data(inc));
        expect(rows.items[0]?.category_ids).toEqual(ids);
        const applications = await ledger(native);
        expect(applications).toEqual(await ledger(inc));
        expect(new Set(applications.map((row) => row.event_id)).size).toBe(8 + ids.length);
        expect(applications).toHaveLength(8 + ids.length);
        await untouched(native);
        const receipt = { runner_name: runnerName, owner_id: owner, fencing_token: String(fence) };
        expect(await plane.listRunnerStatuses()).toContainEqual(expect.objectContaining(receipt));
        expect(await plane.listProjectionStatusSnapshots()).toMatchObject([
          { ...receipt, status: { subscriptions: [{ lastGlobalPosition: position }] } },
        ]);
        expect(await plane.listLeases()).toEqual([]);
      }
      async function runA() {
        const group = fixtureRunner(native, source).group;
        const errors: unknown[] = [];
        const loop = createWorkerRunnerLoop({
          workerId: "worker-a",
          controlPlane: plane,
          pollIntervalMs: 60_000,
          maxConcurrentRunners: 1,
          leaseTtlMs: 30_000,
          leaseRenewIntervalMs: 10_000,
          onError: (error) => errors.push(error),
          runners: [
            createProjectionGroupWorkerRunner(group, {
              onCheckpointsAdvanced: createCheckpointReadinessRecorder(signals),
            }),
          ],
        });
        loop.start();
        try {
          await waitFor(
            control,
            `SELECT 1 FROM platform_projection_status_snapshots
            WHERE owner_id='worker-a' AND fencing_token>${previous} AND NOT EXISTS(SELECT FROM platform_control_leases)`,
            15_000,
          );
        } finally {
          await loop.stop();
        }
        expect(errors).toEqual([]);
      }
      try {
        for (const [db, c] of [
          [native, control],
          [inc, otherControl],
        ] as const)
          await leased(c, (ctx) => rebuildProjectionGroup(fixtureRunner(db, source).group, ctx));
        await append(category(parent), "category.created", { categoryId: parent, ...fields("parent", null) });
        await append(category(child), "category.created", { categoryId: child, ...fields("child", parent) });
        await append(itemStream, "catalog-item.created", { itemId: item });
        // One item that ends active and one that ends retired: each rebuild below replays both
        // over what is stored and has to arrive at the same counts.
        await append(itemStream, "catalog-item.published", {});
        await append("catalog.item-item_retired", "catalog-item.created", { itemId: "item_retired" });
        await append("catalog.item-item_retired", "catalog-item.category-assigned", { categoryId: parent });
        await append("catalog.item-item_retired", "catalog-item.published", {});
        await append("catalog.item-item_retired", "catalog-item.retired", {});
        const first = await assign(parent);
        await runA();
        await confirm(first, "worker-a", [parent]);
        await withCategoryHost(config, fixture, async (_, socket, server) => {
          const adapter = createCategoryProjectionSocket(socket);
          const { group } = fixtureRunner(native, source);
          let received!: () => void;
          let failed!: (error: Error) => void;
          let release!: () => void;
          const idleReceived = new Promise<void>((resolve, reject) => {
            received = resolve;
            failed = reject;
          });
          const releaseIdle = new Promise<void>((resolve) => {
            release = resolve;
          });
          let delayIdle = false;
          let supersede = false;
          let clock = 0;
          let owner = "";
          let hostCalls = 0;
          const binding = {
            ...target,
            subscriptionVersion: 2,
            subscriptionName: "discovery.catalog-category-projection",
            projectionRevision: 1,
            order: 10,
            eventTypes: [
              "catalog.category.created",
              "catalog.category.revised",
              "catalog.category.published",
              "catalog.category.deprecated",
              "catalog.category.archived",
              "catalog.catalog-item.created",
              "catalog.catalog-item.category-assigned",
              "catalog.catalog-item.category-removed",
              "catalog.catalog-item.published",
              "catalog.catalog-item.retired",
              "catalog.catalog-item.archived",
            ],
          };
          // A host built with CHASE_SETS_BUILD_ID attests it; a local build does not.
          const build = process.env.CHASE_SETS_BUILD_ID ?? "unversioned";
          const host = { build, allowUnversioned: true, databases: hostDatabases(fixture, server) };
          const fingerprint = categoryHostFingerprint({ ...host, binding });
          expect(await adapter.attest(AbortSignal.timeout(10_000))).toBe(fingerprint);
          // The live host refuses a run for any other expectation before touching a database.
          await expect(
            adapter.run(fingerprint.replace(" build=", " build=x"), AbortSignal.timeout(10_000)),
          ).rejects.toThrow("unavailable");
          const dispatch = createProjectionDispatch({
            projectionGroups: [group],
            publish: createProjectionReceiptPublisher(control),
            binding,
            host,
            now: () => clock,
            port: {
              ...adapter,
              run: async (expected, signal) => {
                hostCalls++;
                const result = await adapter.run(expected, signal);
                if (result.kind === "applied") {
                  owner = result.ownerId;
                  if (delayIdle) {
                    delayIdle = false;
                    received();
                    await releaseIdle;
                  }
                  if (supersede) await leased(control, async () => {});
                }
                return result;
              },
            },
          });
          const [lane] = createProjectionWakeSchedulerRunners({
            workerId: "worker-b",
            controlPlane: plane,
            workSignalStore: signals,
            dispatches: [dispatch],
            projectionGroups: [group],
            lanes: [{ lane: "standard", runnerCount: 1 }],
            maxClaimsPerRun: 1,
            deferredRetryMs: 0,
          });
          const wake = async () => {
            const result = await tryRunWithRenewedLease(
              plane,
              { leaseName: lane!.leaseName!, ownerId: "worker-b", ttlMs: 30000, renewIntervalMs: 10000 },
              (ctx) => lane!.runOnce(ctx),
            );
            if (!result.acquired) throw new Error("lane lease unavailable");
            return result.result.processed;
          };
          const enqueue = async (requiredPosition: string) => {
            const input = { ...target, requiredPosition, origin: "relay" as const };
            await control.query(
              `INSERT INTO platform_projection_checkpoint_waiters
                 (waiter_id, checkpoint_key, source_context_name, target_context_name, projection_name,
                  required_position, origin, expires_at)
               VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, 'relay', now() + interval '5 minutes')`,
              [
                target.checkpointKey,
                target.sourceContextName,
                target.targetContextName,
                target.projectionName,
                requiredPosition,
              ],
            );
            await signals.enqueueProjectionWakeIntent({ ...input, priorityLane: "standard" });
          };
          // No listener or push dispatcher: both durable work and polling must stand alone.
          const second = await assign(child);
          await enqueue(second);
          await leased(control, async () => {
            expect(await wake()).toBe(0);
            expect(
              (await control.query("SELECT state,attempt_count FROM platform_projection_wake_intents")).rows,
            ).toEqual([{ state: "queued", attempt_count: 0 }]);
          });
          expect(await wake()).toBe(1);
          await confirm(second, owner, [parent, child]);
          const idle = await append("catalog.unrelated-fixture", "unrelated.fact", {});
          delayIdle = true;
          const pollReady: string[] = [];
          const pump = startProjectionDispatchPump({
            dispatch,
            workSignalStore: {
              recordCheckpointReady: async (input) => {
                const ready = await signals.recordCheckpointReady(input);
                pollReady.push(String(input.readyPosition));
                return ready;
              },
            },
            pollIntervalMs: 60_000,
            onFailure: () => failed(new Error("poll failed")),
          });
          let concurrent: Promise<number> | undefined;
          try {
            await idleReceived;
            expect(await checkpoint(native)).toMatchObject({ pos: idle, marker: idle, owner });
            const idleToken = await token(control);
            expect(idleToken).toBeGreaterThan(previous);
            previous = idleToken;
            const third = await assign(parent);
            await enqueue(third);
            concurrent = wake();
            await waitFor(control, "SELECT 1 FROM platform_projection_wake_intents WHERE state='claimed'");
            release();
            expect(await concurrent).toBe(1);
            await confirm(third, owner, [parent, child, parent]);
            const stable = await checkpoint(native);
            // A caught-up poll leaves the host alone until the idle interval elapses.
            expect(await dispatch.pass()).toMatchObject({ kind: "satisfied", processed: 0 });
            clock += IDLE_HOST_PASS_INTERVAL_MS;
            expect(await dispatch.pass()).toMatchObject({ kind: "applied", processed: 0 });
            expect(await checkpoint(native)).toEqual(stable);
            // Crash recovery empties the unlogged read model and recovery marker and
            // keeps the logged checkpoint. The same dispatcher asks for recovery
            // without calling the host's pass. The host resets and replays the group
            // under its lease; the TypeScript recovery can finish a rebuild the host
            // started, and the next pass adopts the new generation.
            const recovered = await data(native);
            expect(recovered.output.map((row) => row.item_count)).toEqual([1, 1]);
            const generationOf = async () =>
              (
                await native.query<{ active_generation: string; state: string }>(
                  "SELECT active_generation::text,state FROM event_projection_group_generations WHERE projection_name=$1",
                  [identity],
                )
              ).rows[0]!;
            const crash = () =>
              native.query(
                "TRUNCATE discovery_categories, discovery_category_catalog_categories, discovery_category_catalog_items, event_projection_recovery_markers",
              );
            const crashed = await generationOf();
            await crash();
            const hostRuns = hostCalls;
            await expect(dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
            expect(hostCalls).toBe(hostRuns);
            const recoverNatively = createNativeProjectionDispatchRecovery(dispatch);
            await leased(control, async () => {
              // Another holder keeps the lease: recovery waits without touching the group.
              expect(await recoverNatively(AbortSignal.timeout(30_000))).toBe(false);
            });
            expect(await generationOf()).toEqual(crashed);
            // One native step starts the rebuild and clears the subscription.
            const reset = await dispatch.exclusive(() => dispatch.recoverStep(AbortSignal.timeout(30_000)));
            expect(reset).toMatchObject({ kind: "recovery", step: "reset" });
            expect(await checkpoint(native)).toBeUndefined();
            const rebuilding = await generationOf();
            expect(rebuilding.state).toBe("rebuilding");
            await expect(dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
            const recoverTypeScript = createProjectionDispatchRecovery(dispatch, {
              controlPlane: plane,
              workerId: "worker-recovery",
              leaseTtlMs: 30_000,
              leaseRenewIntervalMs: 10_000,
            });
            expect(await recoverTypeScript(AbortSignal.timeout(30_000))).toBe(true);
            expect(await data(native)).toEqual(recovered);
            await untouched(native);
            expect(await checkpoint(native)).toMatchObject({
              pos: stable!.pos,
              marker: stable!.pos,
              owner: "worker-recovery",
            });
            const finished = await generationOf();
            expect(finished.state).toBe("active");
            expect(BigInt(finished.active_generation)).toBeGreaterThan(BigInt(crashed.active_generation));
            clock += IDLE_HOST_PASS_INTERVAL_MS;
            expect(await dispatch.pass()).toMatchObject({ kind: "applied", processed: 0 });
            // A second crash recovers entirely on the host: reset, replay and settle.
            // The pump's recovery, as main.ts wires it, clears readiness on the reset
            // and records it once healthy: the stale higher position seeded here
            // survives only if the clear is skipped, since readiness never lowers.
            const readiness = async () =>
              (
                await control.query<{ ready_position: string }>(
                  "SELECT ready_position::text FROM platform_projection_checkpoint_readiness WHERE checkpoint_key=$1",
                  [binding.checkpointKey],
                )
              ).rows.map((row) => row.ready_position);
            const staleReady = String(BigInt(stable!.pos) + 1000n);
            await signals.recordCheckpointReady({ ...target, readyPosition: staleReady });
            expect(await readiness()).toEqual([staleReady]);
            const generationNumber = async () => BigInt((await generationOf()).active_generation);
            await crash();
            await expect(dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
            const recoverWithReadiness = createNativeProjectionDispatchRecovery(dispatch, { workSignalStore: signals });
            expect(await recoverWithReadiness(AbortSignal.timeout(60_000))).toBe(true);
            expect(await data(native)).toEqual(recovered);
            await untouched(native);
            expect(await checkpoint(native)).toMatchObject({ pos: stable!.pos, marker: stable!.pos, owner });
            expect(await readiness()).toEqual([stable!.pos]);
            expect(await generationNumber()).toBe(BigInt(finished.active_generation) + 1n);
            // A crash right after a reset leaves no checkpoint, so recovery continues
            // that rebuild from the start in the same generation (a crash after replay
            // progress restarts it instead; see the runner's decide table).
            await crash();
            expect(await dispatch.exclusive(() => dispatch.recoverStep(AbortSignal.timeout(30_000)))).toMatchObject({
              kind: "recovery",
              step: "reset",
            });
            expect((await generationOf()).state).toBe("rebuilding");
            await crash();
            expect(await recoverNatively(AbortSignal.timeout(60_000))).toBe(true);
            expect(await data(native)).toEqual(recovered);
            await untouched(native);
            const recoveredBy = await checkpoint(native);
            expect(recoveredBy).toMatchObject({ pos: stable!.pos, marker: stable!.pos, owner });
            const after = await generationOf();
            expect(after.state).toBe("active");
            expect(BigInt(after.active_generation)).toBe(BigInt(finished.active_generation) + 2n);
            // Healthy again: a further step reports the group current and changes nothing.
            expect(await dispatch.exclusive(() => dispatch.recoverStep(AbortSignal.timeout(30_000)))).toMatchObject({
              kind: "recovery",
              step: "current",
              ownerId: owner,
            });
            expect(await generationOf()).toEqual(after);
            // An operator's rebuild runs on the host too: its first step resets even
            // this current group, and the recovery replays it into a new generation.
            // The group is replay-only, so like the incumbent's rebuild it keeps the
            // rows and replays into them: each item's assignments append once more
            // (issue 12595); readers treat the list as a set.
            const progress = { started: false };
            expect(await recoverNatively(AbortSignal.timeout(60_000), "rebuild", progress)).toBe(true);
            expect(progress.started).toBe(true);
            expect(await data(native)).toEqual({
              ...recovered,
              items: recovered.items.map((row) => ({
                ...row,
                category_ids: [...(row.category_ids as string[]), ...(row.category_ids as string[])],
              })),
            });
            await untouched(native);
            expect(await checkpoint(native)).toMatchObject({ pos: stable!.pos, marker: stable!.pos, owner });
            const rebuilt = await generationOf();
            expect(rebuilt.state).toBe("active");
            expect(BigInt(rebuilt.active_generation)).toBe(BigInt(after.active_generation) + 1n);
            // A repeated rebuild request (a reclaimed operation) on a group already
            // rebuilding continues that rebuild instead of resetting it again.
            expect(
              await dispatch.exclusive(() => dispatch.recoverStep(AbortSignal.timeout(30_000), "rebuild")),
            ).toMatchObject({ kind: "recovery", step: "reset" });
            const restarted = await generationOf();
            expect(restarted).toMatchObject({ state: "rebuilding" });
            const again = await dispatch.exclusive(() => dispatch.recoverStep(AbortSignal.timeout(30_000), "rebuild"));
            expect(again).toMatchObject({ kind: "recovery" });
            expect(["replayed", "completed"]).toContain((again as { step: string }).step);
            expect(await recoverNatively(AbortSignal.timeout(60_000))).toBe(true);
            expect(BigInt((await generationOf()).active_generation)).toBe(BigInt(after.active_generation) + 2n);
            // A crash recovery replays into emptied tables, restoring the rows the
            // incumbent holds for the comparisons below.
            await crash();
            expect(await recoverNatively(AbortSignal.timeout(60_000))).toBe(true);
            expect(await data(native)).toEqual(recovered);
            expect(BigInt((await generationOf()).active_generation)).toBe(BigInt(after.active_generation) + 3n);
            expect(hostCalls).toBe(hostRuns + 1);
            clock += IDLE_HOST_PASS_INTERVAL_MS;
            expect(await dispatch.pass()).toMatchObject({ kind: "applied", processed: 0 });
            expect(await checkpoint(native)).toMatchObject({ pos: stable!.pos, marker: stable!.pos });
            expect(await token(control)).toBeGreaterThan(BigInt(stable!.token));
            const published = await plane.listProjectionStatusSnapshots();
            supersede = true;
            clock += IDLE_HOST_PASS_INTERVAL_MS;
            await expect(dispatch.pass()).rejects.toThrow("handback required");
            expect(await plane.listProjectionStatusSnapshots()).toEqual(published);
            previous = await token(control);
          } finally {
            release();
            await pump.stop();
            await concurrent;
          }
          expect(pollReady).toEqual([idle]);
        });
        const last = await assign(child);
        await runA();
        await confirm(last, "worker-a", [parent, child, parent, child]);
        expect(silent.withheld()).toBeGreaterThanOrEqual(2);
        expect((await control.query("SELECT state FROM platform_projection_wake_intents")).rows).toEqual([
          { state: "completed" },
        ]);
        expect(
          (await control.query("SELECT satisfied_at IS NOT NULL AS ready FROM platform_projection_checkpoint_waiters"))
            .rows,
        ).toEqual([{ ready: true }, { ready: true }]);
        expect(
          (await control.query("SELECT ready_position FROM platform_projection_checkpoint_readiness")).rows,
        ).toEqual([{ ready_position: last }]);
      } finally {
        await plane.stop?.();
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  180_000,
);

it.skipIf(!config?.host)(
  "hands the category checkpoint from the socket host to the incumbent and back with increasing receipt fences",
  async () => {
    if (!config?.host) throw new Error("missing category host fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, inc, control, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_category_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const targets = [
        [native, control],
        [inc, otherControl],
      ] as const;
      for (const [db, lease] of targets)
        await leased(lease, (ctx) => rebuildProjectionGroup(fixtureRunner(db, source).group, ctx));
      const ts = (db: PgTransactionalPool, lease: PgQueryable) =>
        leased(lease, (ctx) => fixtureRunner(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      async function append(streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: "catalog." + eventType, payload }],
        });
        return String(fact!.globalPosition);
      }
      async function compare(position: string, owner: string, fence: bigint) {
        await ts(inc, otherControl);
        expect(await checkpoint(native)).toEqual({ pos: position, marker: position, owner, token: String(fence) });
        expect(await checkpoint(inc)).toMatchObject({ pos: position, marker: position });
        expect(await data(native)).toEqual(await data(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        await untouched(native);
      }
      await withCategoryHost(config, fixture, async (run) => {
        await leased(control, async () => {
          expect(await run()).toBe("contended\n");
        });
        const receipt = async (position: string, processed: number) => {
          const match = /^applied (native-category-[a-f0-9]{32}) ([1-9]\d*) (\d+) (\d+)\n$/u.exec(await run());
          if (!match) throw new Error("expected fenced category receipt");
          const fence = BigInt(match[2]!);
          expect(match[3]).toBe(position);
          expect(match[4]).toBe(String(processed));
          expect(fence).toBe(await token(control));
          await compare(position, match[1]!, fence);
          return { owner: match[1]!, fence };
        };
        await append(category(parent), "category.created", { categoryId: parent, ...fields("parent", null) });
        const first = await receipt(await append(itemStream, "catalog-item.created", { itemId: item }), 2);
        const middle = await append(itemStream, "catalog-item.category-assigned", { categoryId: parent });
        const incumbent = await leased(control, async (ctx) => {
          if (!ctx.fencingToken || ctx.ownerId !== "category-incumbent") throw new Error("missing incumbent fence");
          const result = await fixtureRunner(native, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true });
          expect(result.processed).toBe(1);
          return BigInt(ctx.fencingToken);
        });
        expect(incumbent).toBe(await token(control));
        expect(incumbent).toBeGreaterThan(first.fence);
        await compare(middle, "category-incumbent", incumbent);
        const last = await receipt(
          await append(itemStream, "catalog-item.category-assigned", { categoryId: parent }),
          1,
        );
        expect(last.owner).toBe(first.owner);
        expect(last.fence).toBeGreaterThan(incumbent);
        expect((await data(native)).items[0]?.category_ids).toEqual([parent, parent]);
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  180_000,
);

it.skipIf(!config || config.host)(
  "replays stored Catalog category facts natively and hands the leased checkpoint back in both directions",
  async () => {
    if (!config) throw new Error("missing category fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, inc, native, control, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_category_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function append(streamId: string, type: string, payload: JsonObject = {}) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: "catalog." + type, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const register = (db: PgTransactionalPool) => fixtureRunner(db, source);
      const ts = (db = inc, c = otherControl) =>
        leased(c, (ctx) => register(db).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, (ctx) => rebuildProjectionGroup(register(db).group, ctx));
      const gateWaiting = "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=199351 AND NOT granted";
      async function fence(db: PgQueryable, c: PgQueryable, owner: string, position: number) {
        const p = await checkpoint(db);
        expect(p).toEqual({ pos: String(position), marker: String(position), owner, token: String(await token(c)) });
      }
      // Both engines' cursor and recovery marker, not only rows and ledger.
      async function horizon(position: number) {
        for (const db of [native, inc])
          expect(await checkpoint(db)).toMatchObject({ pos: String(position), marker: String(position) });
      }
      async function parity() {
        expect(await data(native)).toEqual(await data(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        await untouched(native);
        await untouched(inc);
      }
      await withProbe(config, fixture, async (probe) => {
        expect(await probe(0, 0)).toBe("matched");
        // Pause the third event after the first two category mutations, inside the page.
        await native.query(`CREATE FUNCTION pause_revision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
                PERFORM pg_advisory_xact_lock(199351);RETURN NEW; END $$;
                CREATE TRIGGER pause_first_item BEFORE INSERT ON discovery_category_catalog_items FOR EACH ROW EXECUTE FUNCTION pause_revision()`);
        await append(category(parent), "category.created", { categoryId: parent, ...fields("parent", null) });
        await append(category(child), "category.created", { categoryId: child, ...fields("child", parent) });
        await append(itemStream, "catalog-item.created", { itemId: item });
        for (let i = 0; i < 96; i++)
          await append(itemStream, "catalog-item.category-assigned", { categoryId: i % 3 === 0 ? child : parent });
        const pageEnd = await append(category(parent), "category.revised", fields("renamed", null));
        expect(pageEnd).toBe(100);
        await append(itemStream, "catalog-item.published");
        await append("catalog.unrelated-fixture", "unrelated.fact");
        let running: Promise<string> | undefined;
        await holdGate(native, async () => {
          running = probe(pageEnd, 100);
          await Promise.race([
            // The runtime acquires all 100 ledger claims before the first handler.
            waitFor(native, gateWaiting, 25_000),
            running.then((receipt) => {
              throw new Error("batch ended before gate: " + receipt);
            }),
          ]);
          expect((await data(native)).categories).toHaveLength(0);
          expect((await data(native)).items).toHaveLength(0);
          expect(await ledger(native)).toEqual([]);
        }).catch(async (cause: unknown) => {
          // holdGate has released the observer lock; drain before closing its TLS endpoint.
          throw new Error("atomic-page probe after gate release: " + (await running), { cause });
        });
        expect(await running).toBe("matched");
        await ts();
        await parity();
        await fence(native, control, "category-native", 100);
        await fence(inc, otherControl, "category-incumbent", 100);
        for (const [db, c, owner] of [
          [native, control, "category-native"],
          [inc, otherControl, "category-incumbent"],
        ] as const) {
          const { rows } = await db.query(
            "SELECT DISTINCT lease_owner_id,lease_fencing_token FROM event_subscription_applications",
          );
          expect(rows).toEqual([{ lease_owner_id: owner, lease_fencing_token: String(await token(c)) }]);
        }
        const batch = await data(native);
        expect(batch.items[0]?.category_ids).toEqual(
          Array.from({ length: 96 }, (_, i) => (i % 3 === 0 ? child : parent)),
        );
        expect(batch.categories.find((r) => r.category_id === parent)).toMatchObject({ parent_category_id: null });
        expect(batch.redirects).toHaveLength(1);
        await native.query("DROP TRIGGER pause_first_item ON discovery_category_catalog_items");
        expect(await probe(head, 1)).toBe("matched");
        await ts();
        await parity();
        // The unrelated fact is the tail horizon; both settle past it, then idle passes hold it.
        expect(head).toBe(pageEnd + 2);
        await horizon(head);
        expect((await data(native)).output.map((r) => r.item_count)).toEqual([1, 1]);
        expect(await probe(head, 0)).toBe("matched");
        expect((await ts()).processed).toBe(0);
        await parity();
        await horizon(head);
        console.info(
          "a: 100 in one transaction, 101 and unrelated tail, idle; rows, ledger, both real fences and marker",
        );

        // Let a new incumbent acquire the same lease without a new event.
        const before = await data(native),
          claims = await ledger(native),
          prior = await token(control);
        expect((await ts(native, control)).processed).toBe(0);
        expect(await token(control)).toBeGreaterThan(prior);
        expect(await data(native)).toEqual(before);
        expect(await ledger(native)).toEqual(claims);
        await append(itemStream, "catalog-item.category-assigned", { categoryId: child });
        await ts(native, control);
        await ts();
        await fence(native, control, "category-incumbent", head);
        await parity();
        const tsPosition = head,
          tsToken = await token(control),
          tsRows = await data(native),
          tsLedger = await ledger(native);
        expect(await probe(head, 0)).toBe("matched");
        expect(await token(control)).toBeGreaterThan(tsToken);
        expect(await data(native)).toEqual(tsRows);
        expect(await ledger(native)).toEqual(tsLedger);
        await append(itemStream, "catalog-item.category-assigned", { categoryId: parent });
        await native.query(
          "ALTER TABLE event_subscription_checkpoints ADD CONSTRAINT fixture_cursor_stop CHECK(false) NOT VALID",
        );
        expect(await probe(head, 1)).toBe("page refused");
        const committed = await data(native);
        expect(committed.items[0]?.category_ids as string[]).toEqual([
          ...(tsRows.items[0]?.category_ids as string[]),
          parent,
        ]);
        expect(await checkpoint(native)).toMatchObject({ pos: String(tsPosition), marker: String(tsPosition) });
        expect(
          (
            await native.query(
              "SELECT status,lease_owner_id,lease_fencing_token FROM event_subscription_applications WHERE global_position=$1",
              [head],
            )
          ).rows,
        ).toEqual([
          { status: "applied", lease_owner_id: "category-native", lease_fencing_token: String(await token(control)) },
        ]);
        await native.query("ALTER TABLE event_subscription_checkpoints DROP CONSTRAINT fixture_cursor_stop");
        const aheadToken = await token(control);
        await ts(native, control);
        expect(await token(control)).toBeGreaterThan(aheadToken);
        expect(await data(native)).toEqual(committed);
        await fence(native, control, "category-incumbent", head);
        await ts();
        await parity();
        console.info(
          "d/e: applied claim ahead of cursor, both handbacks with increasing tokens, no duplicate assignment",
        );

        const preReset = await data(native);
        const generation = async () =>
          (
            await native.query(
              "SELECT active_generation,rebuilding_generation,state FROM event_projection_group_generations WHERE projection_name=$1",
              [identity],
            )
          ).rows[0]!;
        const previous = await generation();
        const { group, runner } = register(native);
        const reset = await leased(control, (ctx) => resetProjectionGroup(group, ctx));
        expect(reset).not.toBeNull();
        expect(await data(native)).toEqual(preReset);
        expect(await ledger(native)).toEqual([]);
        expect(await checkpoint(native)).toBeUndefined();
        for (const tbl of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
          expect((await native.query("SELECT 1 FROM " + tbl)).rows).toEqual([]);
        const rebuilding = await generation();
        expect(rebuilding.state).toBe("rebuilding");
        expect(BigInt(String(rebuilding.rebuilding_generation))).toBeGreaterThan(
          BigInt(String(previous.active_generation)),
        );
        expect(await probe(head, 0)).toBe("generation refused");
        expect(await data(native)).toEqual(preReset);
        await leased(control, async (ctx) => {
          await drainContextProcesses({ subscriptionRunners: [runner] }, { ...ctx, settleIdleCheckpoints: true });
          await group.markRevisionSynced(reset, ctx);
        });
        expect(await generation()).toMatchObject({
          active_generation: rebuilding.rebuilding_generation,
          state: "active",
          rebuilding_generation: null,
        });
        expect(
          (
            await native.query(
              "SELECT projection_revision FROM event_projection_group_revisions WHERE projection_name=$1",
              [identity],
            )
          ).rows,
        ).toEqual([{ projection_revision: 1 }]);
        await leased(otherControl, (ctx) => rebuildProjectionGroup(register(inc).group, ctx));
        expect(await probe(head, 0)).toBe("matched");
        await parity();
        console.info("f: populated TS reset, generation refusal, TS drain and revision-1 handback");

        // Keep the exact target transaction waiting while Control renews,
        // then revoke that receipt and let the next owner take the row.
        const port = createPostgresWorkerLeasePort(control);
        const take = () => port.acquireLease({ leaseName, ownerId: "category-contender", ttlMs: 20000 });
        const contended = await take();
        if (!contended) throw new Error("contender setup");
        try {
          expect(await probe(head, 0)).toBe("contended");
        } finally {
          await port.releaseLease(contended);
        }
        const old = await data(native),
          oldLedger = await ledger(native),
          oldCursor = await checkpoint(native);
        await append(category(parent), "category.revised", fields("after-loss", null));
        await native.query(
          "CREATE TRIGGER pause_revision BEFORE UPDATE ON discovery_category_catalog_categories FOR EACH ROW EXECUTE FUNCTION pause_revision()",
        );
        await holdGate(native, async () => {
          running = probe(head, 1);
          await waitFor(native, gateWaiting);
          await waitFor(
            control,
            "SELECT 1 FROM platform_control_leases WHERE owner_id='category-native' AND renewed_at>acquired_at",
          );
          const row = (
            await control.query<{ fencing_token: string }>(
              "SELECT fencing_token FROM platform_control_leases WHERE owner_id='category-native'",
            )
          ).rows[0]!;
          const stale = { fencingToken: row.fencing_token, ownerId: "category-native", leaseName, expiresAt: "" };
          await port.releaseLease(stale);
          const next = await take();
          if (!next) throw new Error("handoff contender");
          try {
            expect(BigInt(next.fencingToken)).toBeGreaterThan(BigInt(stale.fencingToken));
            expect(await port.renewLease(stale, 20000)).toBe(false);
            expect(await running).toBe("lease lost");
            expect(await data(native)).toEqual(old);
            expect(await ledger(native)).toEqual(oldLedger);
            expect(await checkpoint(native)).toEqual(oldCursor);
            expect(await port.renewLease(next, 20000)).toBe(true);
          } finally {
            await port.releaseLease(next);
          }
        });
        await native.query("DROP TRIGGER pause_revision ON discovery_category_catalog_categories");
        expect(await probe(head, 1)).toBe("matched");
        await ts();
        await parity();
        console.info(
          "c: contended, renewed while target blocked, higher-token takeover, stale renewal refused, bounded drain with no stale write",
        );

        // A sequence counts attempts even when the page rolls back. The
        // fallback's first event pauses before any individual commit.
        for (const db of [native, inc]) {
          await db.query(`CREATE SEQUENCE fixture_attempt; CREATE TABLE fixture_mode(mode text);
                    INSERT INTO fixture_mode VALUES ('once'); CREATE FUNCTION fail_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
                    DECLARE mode text; n bigint;
                    BEGIN SELECT m.mode INTO mode FROM fixture_mode m;
                    IF NEW.catalog_item_id='overflow' AND mode='overflow' THEN
                        RAISE EXCEPTION USING ERRCODE='22003',MESSAGE='numeric value out of range';
                    ELSIF NEW.catalog_item_id='fault' AND mode<>'off' THEN n:=nextval('fixture_attempt');
                        IF mode='permanent' THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='category mutation rejected'; END IF;
                        IF mode='retry' OR n=1 THEN RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='category transaction interrupted'; END IF;
                    ELSIF NEW.catalog_item_id='early' AND (SELECT is_called FROM fixture_attempt) THEN PERFORM pg_advisory_xact_lock(199351); END IF;
                    RETURN NEW; END $$;
                    CREATE TRIGGER fixture_failure BEFORE INSERT OR UPDATE ON discovery_category_catalog_items FOR EACH ROW EXECUTE FUNCTION fail_fixture()`);
        }
        await native.query(
          "GRANT SELECT ON fixture_mode TO category_target_writer; GRANT SELECT,USAGE ON SEQUENCE fixture_attempt TO category_target_writer",
        );
        const count = (await ledger(native)).length;
        await append("catalog.item-early", "catalog-item.created", { itemId: "early" });
        await append("catalog.item-fault", "catalog-item.created", { itemId: "fault" });
        await holdGate(native, async () => {
          running = probe(head, 2);
          await waitFor(native, gateWaiting);
          expect((await native.query("SELECT last_value,is_called FROM fixture_attempt")).rows).toEqual([
            { last_value: "1", is_called: true },
          ]);
          expect((await ledger(native)).length).toBe(count);
          expect(
            (await native.query("SELECT 1 FROM discovery_category_catalog_items WHERE catalog_item_id='early'")).rows,
          ).toEqual([]);
        });
        expect(await running).toBe("matched");
        await ts();
        await parity();
        for (const db of [native, inc]) await db.query("UPDATE fixture_mode SET mode='retry'");
        const lastGood = head;
        await append("catalog.item-fault", "catalog-item.published");
        expect(await probe(head, 1)).toBe("page refused");
        await expect(ts()).rejects.toThrow();
        for (const db of [native, inc]) {
          expect(await checkpoint(db)).toMatchObject({ pos: String(lastGood), marker: String(lastGood) });
          expect(
            (await db.query("SELECT status FROM event_subscription_applications WHERE global_position=$1", [head]))
              .rows,
          ).toEqual([{ status: "transient" }]);
          await db.query("UPDATE fixture_mode SET mode='off'");
        }
        expect(await probe(head, 1)).toBe("matched");
        await ts();
        await parity();
        for (const db of [native, inc]) await db.query("UPDATE fixture_mode SET mode='permanent'");
        const blocked = await append("catalog.item-fault", "catalog-item.retired");
        await append("catalog.item-fault", "catalog-item.archived");
        await append("catalog.item-early", "catalog-item.published");
        expect(await probe(head, 3)).toBe("matched");
        await ts();
        await parity();
        for (const db of [native, inc]) {
          expect(
            (
              await db.query(
                "SELECT state,stream_id,deferred_event_count FROM event_projection_blocked_streams WHERE projection_key=$1",
                [key],
              )
            ).rows,
          ).toEqual([{ state: "blocked", stream_id: "catalog.item-fault", deferred_event_count: 1 }]);
          expect(
            (
              await db.query(
                "SELECT state,failure_kind,global_position FROM event_projection_poison_events WHERE projection_key=$1",
                [key],
              )
            ).rows,
          ).toEqual([{ state: "blocked", failure_kind: "poison", global_position: String(blocked) }]);
          expect(
            (await db.query("SELECT status FROM discovery_category_catalog_items WHERE catalog_item_id='early'")).rows,
          ).toEqual([{ status: "active" }]);
        }
        await horizon(head);

        // A data exception (22003) is a confirmed rejection the incumbent does not
        // retry, so it also quarantines rather than pinning the cursor.
        for (const db of [native, inc]) await db.query("UPDATE fixture_mode SET mode='overflow'");
        const overflow = await append("catalog.item-overflow", "catalog-item.created", { itemId: "overflow" });
        await append("catalog.item-overflow", "catalog-item.published");
        await append("catalog.item-early", "catalog-item.category-assigned", { categoryId: child });
        expect(await probe(head, 3)).toBe("matched");
        await ts();
        await parity();
        await horizon(head);
        for (const db of [native, inc]) {
          expect(
            (
              await db.query(
                "SELECT state,stream_id,deferred_event_count FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
                [key],
              )
            ).rows,
          ).toEqual([
            { state: "blocked", stream_id: "catalog.item-fault", deferred_event_count: 1 },
            { state: "blocked", stream_id: "catalog.item-overflow", deferred_event_count: 1 },
          ]);
          expect(
            (
              await db.query(
                "SELECT state,failure_kind,global_position FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
                [key],
              )
            ).rows,
          ).toEqual([
            { state: "blocked", failure_kind: "poison", global_position: String(blocked) },
            { state: "blocked", failure_kind: "poison", global_position: String(overflow) },
          ]);
          expect(
            (await db.query("SELECT category_ids FROM discovery_category_catalog_items WHERE catalog_item_id='early'"))
              .rows,
          ).toEqual([{ category_ids: [child] }]);
        }
        console.info(
          "b: failed page rolled back before ordered retry, durable transient then retry, 23514 and 22003 quarantined/deferred streams with independent progress and cursor parity",
        );

        // The native runner moves a stored count by what an item's event changes; the incumbent
        // counts every time. Both must show the same count after every step.
        const shelf = "category_shelf",
          late = "category_late";
        const assigned = (id: string, categoryId: string) =>
          append("catalog.item-" + id, "catalog-item.category-assigned", { categoryId });
        const removed = (id: string, categoryId: string) =>
          append("catalog.item-" + id, "catalog-item.category-removed", { categoryId });
        const turned = (id: string, to: "published" | "retired" | "archived") =>
          append("catalog.item-" + id, "catalog-item." + to);
        const created = (id: string) => append("catalog.item-" + id, "catalog-item.created", { itemId: id });
        async function counts(processed: number, expected: Record<string, number>) {
          expect(await probe(head, processed)).toBe("matched");
          await ts();
          await parity();
          await horizon(head);
          const { output } = await data(native);
          expect(Object.fromEntries(output.map((row) => [row.category_id, row.item_count]))).toMatchObject(expected);
        }
        await append(category(shelf), "category.created", { categoryId: shelf, ...fields("shelf", parent) });
        await created("one");
        await assigned("one", shelf);
        await counts(3, { [shelf]: 0 });
        for (const [to, count] of [
          ["published", 1],
          ["published", 1],
          ["retired", 0],
          ["archived", 0],
          ["published", 1],
        ] as const) {
          await turned("one", to);
          await counts(1, { [shelf]: count });
        }
        // Assigned twice counts once, and one removal takes both away.
        await assigned("one", shelf);
        await counts(1, { [shelf]: 1 });
        await turned("one", "retired");
        await turned("one", "published");
        await counts(2, { [shelf]: 1 });
        await removed("one", shelf);
        await counts(1, { [shelf]: 0 });
        await removed("one", shelf);
        await counts(1, { [shelf]: 0 });
        // Removed while inactive, then active without the category.
        await assigned("one", shelf);
        await turned("one", "retired");
        await counts(2, { [shelf]: 0 });
        await removed("one", shelf);
        await turned("one", "published");
        await counts(2, { [shelf]: 0 });
        // One page in which items take the category before, with and after becoming active.
        for (const id of ["two", "three"]) await created(id);
        await assigned("two", shelf);
        await turned("two", "published");
        await turned("three", "published");
        await assigned("three", shelf);
        await assigned("one", shelf);
        await assigned("one", child);
        await removed("two", shelf);
        await assigned("two", shelf);
        await counts(10, { [shelf]: 3 });
        // The items come before their category, which counts them when it is created.
        await assigned("one", late);
        await assigned("two", late);
        await turned("two", "retired");
        await counts(3, { [shelf]: 2 });
        expect((await data(native)).output.some((row) => row.category_id === late)).toBe(false);
        await append(category(late), "category.created", { categoryId: late, ...fields("late", null) });
        await counts(1, { [late]: 1 });
        await turned("two", "published");
        await counts(1, { [late]: 2, [shelf]: 3 });
        // A page that fails halfway is applied again from rows and counts as they were before it.
        for (const db of [native, inc])
          await db.query(`CREATE SEQUENCE half_attempt; CREATE FUNCTION fail_half() RETURNS trigger LANGUAGE plpgsql AS $$
                    BEGIN IF NEW.catalog_item_id='half' AND NEW.status='active' AND nextval('half_attempt')=1 THEN
                        RAISE EXCEPTION USING ERRCODE='40001',MESSAGE='category transaction interrupted'; END IF;
                    RETURN NEW; END $$;
                    CREATE TRIGGER half_failure BEFORE UPDATE ON discovery_category_catalog_items FOR EACH ROW EXECUTE FUNCTION fail_half()`);
        await native.query("GRANT SELECT,USAGE ON SEQUENCE half_attempt TO category_target_writer");
        await created("whole");
        await assigned("whole", shelf);
        await turned("whole", "published");
        await created("half");
        await assigned("half", shelf);
        await turned("half", "published");
        await turned("three", "archived");
        await counts(7, { [shelf]: 4 });
        for (const db of [native, inc])
          expect(Number((await db.query("SELECT last_value FROM half_attempt")).rows[0]!.last_value)).toBeGreaterThan(
            1,
          );
        // Without a stored count the items are counted, and the event's change is added once.
        await native.query("DELETE FROM discovery_categories WHERE category_id=$1", [shelf]);
        await turned("half", "retired");
        await counts(1, { [shelf]: 3 });
        await native.query("DELETE FROM discovery_categories WHERE category_id=$1", [shelf]);
        await turned("half", "published");
        await counts(1, { [shelf]: 4 });
        // Only an event of the category counts its items again.
        await native.query("UPDATE discovery_categories SET item_count=item_count+5 WHERE category_id=$1", [shelf]);
        await turned("three", "published");
        expect(await probe(head, 1)).toBe("matched");
        await ts();
        const drifted = (await data(native)).output.find((row) => row.category_id === shelf);
        expect(drifted).toMatchObject({ item_count: 10 });
        await append(category(shelf), "category.published");
        await counts(1, { [shelf]: 5 });
        console.info(
          "g: counts moved by item events, in pages, before the category, after a failed page; recounted by it",
        );
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  120000,
);

it.skipIf(!config?.host)(
  "retries a blocked category stream on the socket host as the incumbent's operator retry does",
  async () => {
    if (!config?.host) throw new Error("missing category host fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, inc, control, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_category_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      for (const [db, lease] of [
        [native, control],
        [inc, otherControl],
      ] as const)
        await leased(lease, (ctx) => rebuildProjectionGroup(fixtureRunner(db, source).group, ctx));
      async function append(streamId: string, eventType: string, payload: JsonObject = {}) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: "catalog." + eventType, payload }],
        });
        return String(fact!.globalPosition);
      }
      for (const db of [native, inc]) {
        await db.query(`CREATE TABLE fixture_mode(mode text); INSERT INTO fixture_mode VALUES ('off');
                  CREATE FUNCTION fail_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
                  BEGIN IF NEW.catalog_item_id='fault' AND (SELECT mode FROM fixture_mode)='permanent' THEN
                      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='category mutation rejected'; END IF;
                  RETURN NEW; END $$;
                  CREATE TRIGGER fixture_failure BEFORE INSERT OR UPDATE ON discovery_category_catalog_items FOR EACH ROW EXECUTE FUNCTION fail_fixture()`);
      }
      await native.query("GRANT SELECT ON fixture_mode TO category_target_writer");
      const mode = async (value: "off" | "permanent") => {
        for (const db of [native, inc]) await db.query("UPDATE fixture_mode SET mode=$1", [value]);
      };
      // The operator-visible state both engines keep for blocked streams.
      const blockedState = async (db: PgQueryable) => ({
        streams: (
          await db.query(
            "SELECT stream_id,state,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
            [key],
          )
        ).rows,
        poison: (
          await db.query(
            "SELECT event_id,stream_id,stream_version,global_position,state,failure_kind,retry_count,error_message,resolved_at IS NOT NULL AS resolved FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
            [key],
          )
        ).rows,
      });
      const ts = () =>
        leased(otherControl, (ctx) =>
          fixtureRunner(inc, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      async function parity() {
        expect(await data(native)).toEqual(await data(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await blockedState(native)).toEqual(await blockedState(inc));
        await untouched(native);
      }
      await withCategoryHost(config, fixture, async (run, socket, server) => {
        const adapter = createCategoryProjectionSocket(socket);
        const pass = async (position: string) => {
          const match = /^applied native-category-[a-f0-9]{32} [1-9]\d* (\d+) \d+\n$/u.exec(await run());
          expect(match?.[1]).toBe(position);
          await ts();
          await parity();
        };
        const stream = "catalog.item-fault";
        async function retryBoth() {
          const fingerprint = await adapter.attest(AbortSignal.timeout(10_000));
          const reply = await adapter.retry!(fingerprint, AbortSignal.timeout(90_000), stream);
          if (reply.kind !== "retry") throw new Error("expected a retry receipt, got " + reply.kind);
          expect(reply.fencingToken).toBe(await token(control));
          const incumbent = await leased(otherControl, (ctx) =>
            fixtureRunner(inc, source).runner.retryBlockedStream(stream, ctx),
          );
          expect({ state: reply.state, inspected: reply.inspected, applied: reply.applied }).toEqual({
            state: incumbent.state,
            inspected: incumbent.inspectedEvents,
            applied: incumbent.appliedEvents,
          });
          await parity();
          return reply;
        }
        await append(category(parent), "category.created", { categoryId: parent, ...fields("parent", null) });
        await pass(await append(stream, "catalog-item.created", { itemId: "fault" }));
        // Nothing is blocked yet: the retry changes nothing on either side.
        expect(await retryBoth()).toMatchObject({ state: "already-resolved", inspected: 0, applied: 0 });
        // A rejected event quarantines the stream and defers its next event; other
        // streams keep moving.
        await mode("permanent");
        const blocked = await append(stream, "catalog-item.published");
        await append(stream, "catalog-item.category-assigned", { categoryId: parent });
        await pass(await append("catalog.item-other", "catalog-item.created", { itemId: "other" }));
        expect((await blockedState(native)).streams).toEqual([
          expect.objectContaining({
            state: "blocked",
            first_blocked_global_position: blocked,
            deferred_event_count: 1,
          }),
        ]);
        // A retry while the handler still rejects re-quarantines the same event:
        // the poison row counts the retry and is blocked again.
        expect(await retryBoth()).toMatchObject({ state: "still-blocked", reason: "poison", inspected: 1, applied: 0 });
        expect((await blockedState(native)).poison).toEqual([
          expect.objectContaining({ global_position: blocked, state: "blocked", retry_count: 1 }),
        ]);
        // Once the handler accepts it, the retry reapplies the stream from its first
        // blocked version, including an event deferred meanwhile, and resolves it.
        await mode("off");
        await pass(await append(stream, "catalog-item.retired"));
        expect(await retryBoth()).toMatchObject({ state: "resolved", inspected: 3, applied: 3 });
        expect(await blockedState(native)).toMatchObject({
          streams: [{ state: "resolved" }],
          poison: [{ state: "resolved", retry_count: 2, resolved: true }],
        });
        // The projection records a retired item as archived, as the incumbent does.
        expect((await data(native)).items.find((row) => row.catalog_item_id === "fault")).toMatchObject({
          status: "archived",
          category_ids: [parent],
        });
        expect(await retryBoth()).toMatchObject({ state: "already-resolved", inspected: 0, applied: 0 });
        // Later events on the resolved stream apply in order, past the retried ones.
        await pass(await append(stream, "catalog-item.archived"));
        // Another holder's lease: the host reports contention and changes nothing.
        await leased(control, async () => {
          const fingerprint = await adapter.attest(AbortSignal.timeout(10_000));
          expect(await adapter.retry!(fingerprint, AbortSignal.timeout(30_000), stream)).toEqual({
            kind: "contended",
          });
        });
        // An operator's rebuild that replays into the rejecting handler quarantines
        // the stream again, and the rebuild cannot settle while it is blocked. The
        // retry applies into the rebuilding generation, and the rebuild then settles.
        await mode("permanent");
        const fingerprint = await adapter.attest(AbortSignal.timeout(10_000));
        const generation = async () =>
          (
            await native.query<{ state: string; rebuilding: string | null }>(
              "SELECT state, rebuilding_generation::text AS rebuilding FROM event_projection_group_generations WHERE projection_name=$1",
              [identity],
            )
          ).rows[0]!;
        expect(await adapter.recover!(fingerprint, AbortSignal.timeout(30_000), "rebuild")).toMatchObject({
          kind: "recovery",
          step: "reset",
        });
        const rebuilding = await generation();
        expect(rebuilding.state).toBe("rebuilding");
        async function recoverUntilStopped() {
          for (let step = 0; step < 20; step++) {
            const reply = await adapter.recover!(fingerprint, AbortSignal.timeout(60_000));
            if (reply.kind !== "recovery" || reply.step === "completed" || reply.step === "current") return reply;
          }
          throw new Error("recovery did not stop");
        }
        expect(await recoverUntilStopped()).toEqual({ kind: "failed" });
        expect(await generation()).toEqual(rebuilding);
        expect((await blockedState(native)).streams).toEqual([
          expect.objectContaining({ stream_id: stream, state: "blocked" }),
        ]);
        // The worker's recovery tells that apart from a failed step: each call applies the
        // other streams' new facts, records how far they are current and publishes the state.
        const { group } = fixtureRunner(native, source);
        const [runner] = group.subscriptionRunners;
        const dispatch = createProjectionDispatch({
          projectionGroups: [group],
          publish: createProjectionReceiptPublisher(control),
          binding: { ...runner!, eventTypes: runner!.eventTypes!, projectionRevision: group.projectionRevision },
          host: {
            build: process.env.CHASE_SETS_BUILD_ID ?? "unversioned",
            allowUnversioned: true,
            databases: hostDatabases(fixture, server),
          },
          port: adapter,
        });
        const recover = createNativeProjectionDispatchRecovery(dispatch, {
          workSignalStore: createPostgresWorkSignalStore(control),
          publishBlocked: async (status) => {
            await leased(control, ({ fencingToken }) =>
              createProjectionReceiptPublisher(control)({
                runnerName: leaseName.replace("projection-group:", ""),
                ownerId: "worker-blocked",
                fencingToken: BigInt(fencingToken!),
                processed: 0,
                status,
              }),
            );
          },
        });
        const reached = async () => ({
          ready: (
            await control.query<{ ready_position: string }>(
              "SELECT ready_position::text FROM platform_projection_checkpoint_readiness WHERE checkpoint_key=$1",
              [key],
            )
          ).rows.map((row) => row.ready_position),
          published: (
            await control.query<{ state: string }>("SELECT state FROM platform_runner_statuses WHERE owner_id=$1", [
              "worker-blocked",
            ])
          ).rows,
        });
        for (const other of ["other", "another"]) {
          const position = await append("catalog.item-" + other, "catalog-item.created", { itemId: other });
          const refused = await dispatch.pass().catch((error: unknown) => error);
          expect(refused).toBeInstanceOf(ProjectionDispatchRecoveryRequiredError);
          expect((refused as ProjectionDispatchRecoveryRequiredError).rebuiltTo?.get(key)).toBeLessThan(
            BigInt(position),
          );
          await expect(recover(AbortSignal.timeout(60_000))).rejects.toBeInstanceOf(ProjectionRebuildBlockedError);
          expect((await data(native)).items.map((row) => row.catalog_item_id)).toContain(other);
          expect(await reached()).toEqual({ ready: [position], published: [{ state: "degraded" }] });
          const after = await dispatch.pass().catch((error: unknown) => error);
          expect((after as ProjectionDispatchRecoveryRequiredError).rebuiltTo?.get(key)).toBe(BigInt(position));
        }
        expect(await generation()).toEqual(rebuilding);
        await mode("off");
        const intoRebuild = await adapter.retry!(fingerprint, AbortSignal.timeout(90_000), stream);
        expect(intoRebuild).toMatchObject({ kind: "retry", state: "resolved" });
        if (intoRebuild.kind !== "retry") throw new Error("expected a retry receipt");
        expect(intoRebuild.applied).toBe(intoRebuild.inspected);
        expect(await generation()).toEqual(rebuilding);
        expect(await recoverUntilStopped()).toMatchObject({ kind: "recovery", step: "completed" });
        expect(await generation()).toMatchObject({ state: "active", rebuilding: null });
        expect((await blockedState(native)).streams.every((row) => row.state === "resolved")).toBe(true);
        // The incumbent's own rebuild, with the handler accepting, reaches the same rows.
        await leased(otherControl, (ctx) => rebuildProjectionGroup(fixtureRunner(inc, source).group, ctx));
        expect(await data(native)).toEqual(await data(inc));
        await untouched(native);
        console.info(
          "retry: already-resolved, re-quarantined, resolved with a deferred tail, contended, into a rebuild",
        );
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  180_000,
);
