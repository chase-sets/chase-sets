import { describe, expect, it, vi } from "vitest";
import { createTestDatabaseSnapshot } from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import { seedContext as context } from "../../../support/seed-support/context";
import type { ReferenceRecordId } from "../../../ids";
import {
  decideCatalogItem,
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemCommand,
  type CatalogItemEvent,
} from "../../catalog-items/domain/domain";
import { loadCatalogItemPromotionProfile } from "../api/source-observation-promotion-execution";
import { guardPromotionMaterial } from "../api/promotion/promotion-material-guards";
import { usePromotionTargetExclusionFixture } from "./promotion-target-exclusion-fixture";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for promotion target exclusion DB proof.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

describeDb("promotion target exclusion through real Catalog services", () => {
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  const { record, retainedPlan, itemCreations, acquire } = usePromotionTargetExclusionFixture(
    (prepare) => createTestDatabaseSnapshot(databaseBaseUrl!, "catalog", "promotion_target_exclusion", prepare),
    (fresh) => {
      ({ pool, services } = fresh);
    },
  );

  /** What each command decides when the commands run in order from an empty Item. */
  function decidedBatches(commands: readonly CatalogItemCommand[]) {
    const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
    let state = initialCatalogItemState;
    return commands.map((command) => {
      const events = decideCatalogItem(state, command);
      state = events.reduce(evolveCatalogItem, state);
      return events.map(codec.encode);
    });
  }

  const contentOf = (events: readonly Readonly<{ eventType: string; payload: unknown }>[]) =>
    events.map(({ eventType, payload }) => ({ eventType, payload }));

  const itemHistory = (targetId: string) =>
    readCompleteStream(createPostgresEventStore({ pool }), { streamId: `catalog.item-${targetId}` });

  const promote = (observationId: string) =>
    createCatalogServices(pool).sourceObservations.promoteObservation({ observationId, context });

  async function boundSession(id: string, retained: Awaited<ReturnType<typeof retainedPlan>>) {
    const session = await acquire(retained.targetId, [{ level: "member", observationId: id }]);
    await guardPromotionMaterial({
      deps: retained.deps,
      session,
      profile: retained.profile.profile,
      mapping: await loadCatalogItemPromotionProfile(retained.deps, retained.profile.profile),
      normalized: retained.normalized,
    });
    return session;
  }

  /** Earlier releases appended each command's events, also an empty list, in a transaction of its own. */
  async function appendCommandByCommand(
    session: Awaited<ReturnType<typeof acquire>>,
    batches: ReturnType<typeof decidedBatches>,
    expectedVersion = 0,
  ) {
    for (const events of batches) {
      await session.append({ streamId: `catalog.item-${session.targetId}`, expectedVersion, context, events });
      expectedVersion += events.length;
    }
  }

  // The target is bound, then the plan, then every Item event commits at once.
  it.each([
    { commit: 1, crash: "after", applied: false },
    { commit: 2, crash: "after", applied: false },
    { commit: 3, crash: "before", applied: false },
    { commit: 3, crash: "after", applied: true },
  ])("resumes a real guarded promotion that stops $crash commit $commit", async ({ commit, crash, applied }) => {
    const retained = await retainedPlan("crash-A");
    const planned = contentOf(decidedBatches(retained.plan.commands).flat());
    expect(retained.plan.commands).toHaveLength(15);
    const connect = pool.connect.bind(pool);
    let commits = 0;
    const spy = vi.spyOn(pool, "connect").mockImplementation((...args: unknown[]) => {
      if (typeof args[0] === "function") return Reflect.apply(connect, pool, args);
      return connect().then((client) => {
        let promotion = false;
        const originalQuery = client.query.bind(client);
        let query: typeof client.query = async <Row = Record<string, unknown>>(
          sql: string,
          values?: readonly unknown[],
        ) => {
          if (sql === "LOCK TABLE catalog_provider_integration_profile_versions IN SHARE MODE") promotion = true;
          const stops = sql === "COMMIT" && promotion && ++commits === commit;
          if (stops && crash === "before") throw new Error("synthetic-promotion-crash");
          const result = await originalQuery<Row>(sql, values);
          if (stops) throw new Error("synthetic-promotion-crash");
          return result;
        };
        return new Proxy(client, {
          get(target, key) {
            if (key === "query") return query;
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
          // Projection transactions temporarily wrap query. Keep that wrapper
          // visible without mutating the pooled client's underlying method.
          set(target, key, value) {
            if (key === "query") {
              query = value;
              return true;
            }
            return Reflect.set(target, key, value, target);
          },
        });
      });
    });
    try {
      await expect(
        services.sourceObservations.promoteObservation({ observationId: "crash-A", context }),
      ).rejects.toThrow("synthetic-promotion-crash");
    } finally {
      spy.mockRestore();
    }
    expect(commits).toBe(commit);
    const stopped = await itemHistory(retained.targetId);
    expect(contentOf(stopped)).toEqual(applied ? planned : []);

    await expect(promote("crash-A")).resolves.toMatchObject({ catalogItemId: retained.targetId });
    const resumed = await itemHistory(retained.targetId);
    expect(resumed.slice(0, stopped.length)).toEqual(stopped);
    expect(contentOf(resumed)).toEqual(planned);
    expect(await itemCreations()).toHaveLength(1);
  });

  it.each(Array.from({ length: 15 }, (_, index) => index + 1))(
    "resumes a plan an earlier release stopped after command %s",
    async (applied) => {
      const retained = await retainedPlan("half-A");
      const batches = decidedBatches(retained.plan.commands);
      expect(batches).toHaveLength(15);
      const session = await boundSession("half-A", retained);
      await expect(session.preparePlan(retained.plan)).resolves.toBe(0);
      await appendCommandByCommand(session, batches.slice(0, applied));
      const prefix = await itemHistory(retained.targetId);
      expect(contentOf(prefix)).toEqual(contentOf(batches.slice(0, applied).flat()));

      await expect(promote("half-A")).resolves.toMatchObject({ catalogItemId: retained.targetId });
      const resumed = await itemHistory(retained.targetId);
      expect(resumed.slice(0, prefix.length)).toEqual(prefix);
      expect(contentOf(resumed)).toEqual(contentOf(batches.flat()));
      expect(await itemCreations()).toHaveLength(1);
    },
  );

  it("appends none of a plan when a stream it rests on changes first, and all of it on a retry", async () => {
    const retained = await retainedPlan("guarded-A");
    const session = await boundSession("guarded-A", retained);
    await session.preparePlan(retained.plan);
    const referenceRecordId = retained.plan.commands
      .flatMap((command) => (command.type === "SetCatalogItemFieldValue" ? [command.value] : []))
      .map((value) => (value as { referenceId?: ReferenceRecordId } | null)?.referenceId)
      .find((id) => id !== undefined)!;
    await services.referenceData.referenceRecordCommandHandler({
      streamId: `catalog.reference-record-${referenceRecordId}`,
      context,
      command: {
        type: "RecordReferenceRecordAliases",
        referenceRecordId,
        aliasLanguageCode: "en",
        aliases: [],
        resolvedAliasHash: "synthetic-alias-hash",
        resolverVersion: 1,
        resolvedAt: "2026-10-10T00:00:00.000Z",
      },
    });

    await expect(session.applyCommands(retained.plan.commands, context)).rejects.toMatchObject({
      code: "concurrency_conflict",
    });
    expect(await itemHistory(retained.targetId)).toEqual([]);

    await expect(promote("guarded-A")).resolves.toMatchObject({ catalogItemId: retained.targetId });
    expect(contentOf(await itemHistory(retained.targetId))).toEqual(
      contentOf(decidedBatches(retained.plan.commands).flat()),
    );
  });

  it("lets only the worker that bound the target last write, beside an earlier release's worker", async () => {
    const retained = await retainedPlan("beside-A");
    const batches = decidedBatches(retained.plan.commands);
    const earlier = await boundSession("beside-A", retained);
    await earlier.preparePlan(retained.plan);
    await appendCommandByCommand(earlier, batches.slice(0, 3));

    const current = await boundSession("beside-A", retained);
    const completed = await current.preparePlan(retained.plan);
    expect(completed).toBe(3);
    await expect(
      appendCommandByCommand(earlier, batches.slice(3, 4), batches.slice(0, 3).flat().length),
    ).rejects.toMatchObject({ code: "concurrency_conflict" });

    // The earlier worker's job is retried first, so the grouped append is the one that has to give way.
    const retried = await boundSession("beside-A", retained);
    await expect(retried.preparePlan(retained.plan)).resolves.toBe(3);
    await expect(current.applyCommands(retained.plan.commands.slice(completed), context)).rejects.toMatchObject({
      code: "concurrency_conflict",
    });
    expect(contentOf(await itemHistory(retained.targetId))).toEqual(contentOf(batches.slice(0, 3).flat()));
    await appendCommandByCommand(retried, batches.slice(3), batches.slice(0, 3).flat().length);
    expect(contentOf(await itemHistory(retained.targetId))).toEqual(contentOf(batches.flat()));
  });

  it("writes one plan once when two workers promote the same card at the same time", async () => {
    const retained = await retainedPlan("race-A");
    const results = await Promise.allSettled([promote("race-A"), promote("race-A")]);
    expect(results.map(({ status }) => status)).toContain("fulfilled");
    expect(contentOf(await itemHistory(retained.targetId))).toEqual(
      contentOf(decidedBatches(retained.plan.commands).flat()),
    );
    expect(await itemCreations()).toHaveLength(1);
  });

  it("allocates once for a legacy-only shared-port member set", async () => {
    await record("legacy-A");
    await record("legacy-B");
    const keys = [
      { level: "member", observationId: "legacy-A" },
      { level: "member", observationId: "legacy-B" },
    ] as const;
    const session = await acquire("cat_candidate_legacy", keys);
    expect(session.evidence.keys.has(JSON.stringify(["item", "tcgplayer", "product:synthetic-493958"]))).toBe(true);
    await expect(acquire("cat_candidate_other", [...keys].reverse())).rejects.toThrow(
      "promotion-target-bound-elsewhere",
    );
    await session.append({
      streamId: "catalog.item-cat_candidate_legacy",
      expectedVersion: 0,
      context,
      events: [
        {
          eventType: "catalog.catalog-item.created",
          payload: {
            itemId: "cat_candidate_legacy",
            languageCode: "en",
            title: { defaultLocale: "en", values: { en: "Synthetic candidate" } },
            subtitle: null,
            description: null,
          },
        },
      ],
    });
    expect(await itemCreations()).toHaveLength(1);
  });

  it.each([13, 14])("shared-port consumers cannot bypass retained application boundary %s", async (boundary) => {
    const retained = await retainedPlan("shared-port-retained-A");
    for (const command of retained.plan.commands.slice(0, boundary))
      await services.items.commandHandler({ streamId: `catalog.item-${retained.targetId}`, command, context });
    await record("shared-port-incoming-B");
    await expect(
      acquire("cat_candidate_attempted_fork", [{ level: "member", observationId: "shared-port-incoming-B" }]),
    ).rejects.toThrow("promotion-target-bound-elsewhere");
    expect(await itemCreations()).toHaveLength(1);
  });
});
