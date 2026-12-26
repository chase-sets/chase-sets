import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  drainContextProcesses,
  resolveModuleSubscriptions,
} from "@chase-sets/bounded-context-runtime";
import {
  createTestDatabaseSnapshot,
  type TestDatabaseSnapshot,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../index";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import { buildCatalogAliasCandidate, catalogAliasStreamId } from "../domain/domain";
import {
  enqueueCatalogItemAliasRecomputeWork,
  enqueueReferenceRecordAliasRecomputeWork,
  processCatalogItemAliasRecomputeBatch,
  processReferenceRecordAliasRecomputeBatch,
} from "./alias-recompute";
import type { AliasTargetKind } from "./resolved-aliases";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

const context: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_test" as never },
};

type BeforePublish = () => Promise<void>;

describeDb("resolved alias recompute (DB-backed)", () => {
  let snapshot: TestDatabaseSnapshot | undefined;
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  let subscriptionRunners: ReturnType<typeof resolveModuleSubscriptions>;

  beforeAll(async () => {
    snapshot = await createTestDatabaseSnapshot(adminDatabaseUrl!, "catalog", "catalog_alias_recompute", (fresh) =>
      bootstrapContextDatabase(catalogModule, fresh),
    );
  });

  beforeEach(async () => {
    pool = await snapshot!.restore();
    services = createCatalogServices(pool);
    subscriptionRunners = resolveModuleSubscriptions([
      {
        contextName: "catalog",
        module: catalogModule,
        services,
        pool,
        projectionHandlerSets: catalogModule.projectionHandlerSets?.(services) ?? [],
      },
    ]);
  });

  afterAll(async () => {
    await snapshot?.close();
  });

  const drain = () => drainContextProcesses({ subscriptionRunners });
  const l10n = (en: string) => ({ defaultLocale: "en", values: { en } }) as never;

  /** One bounded pass. `beforePublish` runs just before each append. */
  function processBatch(kind: AliasTargetKind, beforePublish: BeforePublish = async () => undefined) {
    return kind === "catalog-item"
      ? processCatalogItemAliasRecomputeBatch(
          pool,
          async (input) => {
            await beforePublish();
            return services.items.commandHandler(input);
          },
          context,
        )
      : processReferenceRecordAliasRecomputeBatch(
          pool,
          async (input) => {
            await beforePublish();
            return services.referenceData.referenceRecordCommandHandler(input);
          },
          context,
        );
  }

  async function createTarget(kind: AliasTargetKind, targetId: string) {
    if (kind === "catalog-item") {
      await services.items.commandHandler({
        streamId: `catalog.item-${targetId}`,
        command: { type: "CreateCatalogItem", itemId: targetId as never, title: l10n("Charizard") },
        context,
      });
    } else {
      await services.referenceData.referenceRecordCommandHandler({
        streamId: `catalog.reference-record-${targetId}`,
        command: {
          type: "CreateReferenceRecord",
          referenceRecordId: targetId as never,
          typeKey: "expansion",
          key: targetId,
          name: l10n("Triplet Beat"),
        },
        context,
      });
    }
  }

  async function acceptAlias(kind: AliasTargetKind, targetId: string, aliasText: string, aliasLanguageCode = "fr") {
    const candidate = buildCatalogAliasCandidate({
      target: { kind, targetId, targetKey: "name" },
      aliasText,
      aliasLanguageCode,
      aliasType: kind === "catalog-item" ? "official-equivalent" : "set-equivalent",
      confidence: "exact",
      reviewStatus: "auto-accepted",
      provenance: {
        providerKey: "tcgdex",
        observationId: "obs_1",
        sourceCategory: "provider-same-id-localized-endpoint",
        sourceProfileKey: "pokemon-tcg",
        sourceProfileVersion: "2026.06.03",
        mappingFingerprint: "fp-1",
      },
      evidence: {},
    });
    await services.catalogAliases.catalogAliasCommandHandler({
      streamId: catalogAliasStreamId(candidate.aliasHash),
      command: { type: "ProposeCatalogAlias", candidate, actor: "system" },
      context,
    });
    await drain();
    return candidate.aliasHash;
  }

  async function revokeAlias(aliasHash: string) {
    await services.catalogAliases.catalogAliasCommandHandler({
      streamId: catalogAliasStreamId(aliasHash),
      command: { type: "RevokeCatalogAlias", actor: "usr_1", reason: "evidence changed" },
      context,
    });
    await drain();
  }

  /** Every published fact of the target in order, as its language and alias texts. */
  async function publishedAliases(targetId: string) {
    const result = await pool.query<{ language: string; texts: string[] }>(
      `SELECT payload->>'aliasLanguageCode' AS language,
         ARRAY(SELECT jsonb_array_elements(payload->'aliases')->>'aliasText') AS texts
       FROM event_store_events
       WHERE stream_id IN ('catalog.item-' || $1, 'catalog.reference-record-' || $1)
         AND event_type LIKE '%.aliases-resolved'
       ORDER BY stream_version`,
      [targetId],
    );
    return result.rows.map((row) => [row.language, ...row.texts]);
  }

  async function work(kind: AliasTargetKind) {
    const [table, idColumn] =
      kind === "catalog-item"
        ? ["catalog_item_alias_recompute_work", "catalog_item_id"]
        : ["catalog_reference_record_alias_recompute_work", "reference_record_id"];
    const result = await pool.query<{ id: string; status: string; attempts: number; last_error: string | null }>(
      `SELECT ${idColumn} AS id, status, attempts, last_error FROM ${table} ORDER BY ${idColumn}`,
    );
    return result.rows;
  }

  const makeItemWorkDue = () =>
    pool.query(`UPDATE catalog_item_alias_recompute_work SET available_at = now() WHERE status = 'pending'`);

  it.each(["catalog-item", "reference-record"] as const)(
    "publishes a %s change exactly once when its first publish fails",
    async (kind) => {
      await createTarget(kind, "tgt_retry");
      await acceptAlias(kind, "tgt_retry", "Dracaufeu");

      await expect(
        processBatch(kind, async () => {
          throw new Error("append refused");
        }),
      ).resolves.toMatchObject({ selected: 1, processed: 0, failed: 1, newFailures: 1 });
      expect(await publishedAliases("tgt_retry")).toEqual([]);
      expect(await work(kind)).toEqual([
        { id: "tgt_retry", status: "pending", attempts: 1, last_error: "append refused" },
      ]);
      // It waits a minute before it is tried again.
      await expect(processBatch(kind)).resolves.toMatchObject({ selected: 0 });

      await pool.query(`UPDATE catalog_item_alias_recompute_work SET available_at = now()`);
      await pool.query(`UPDATE catalog_reference_record_alias_recompute_work SET available_at = now()`);
      await expect(processBatch(kind)).resolves.toMatchObject({ processed: 1, changed: 1, failed: 0 });
      expect(await publishedAliases("tgt_retry")).toEqual([["fr", "Dracaufeu"]]);

      const enqueue =
        kind === "catalog-item" ? enqueueCatalogItemAliasRecomputeWork : enqueueReferenceRecordAliasRecomputeWork;
      await enqueue(pool, ["tgt_retry"], "repair");
      await expect(processBatch(kind)).resolves.toMatchObject({ processed: 1, changed: 0, unchanged: 1 });
      expect(await publishedAliases("tgt_retry")).toEqual([["fr", "Dracaufeu"]]);
    },
  );

  it("publishes only the languages that are still due after a publish failed halfway", async () => {
    await createTarget("catalog-item", "cat_halfway");
    await acceptAlias("catalog-item", "cat_halfway", "Dracaufeu", "fr");
    await acceptAlias("catalog-item", "cat_halfway", "Glurak", "de");
    let appends = 0;

    await expect(
      processBatch("catalog-item", async () => {
        appends += 1;
        if (appends === 2) throw new Error("append refused");
      }),
    ).resolves.toMatchObject({ failed: 1 });
    expect(await publishedAliases("cat_halfway")).toHaveLength(1);

    await makeItemWorkDue();
    await expect(processBatch("catalog-item")).resolves.toMatchObject({ changed: 1, failed: 0 });
    expect((await publishedAliases("cat_halfway")).sort()).toEqual([
      ["de", "Glurak"],
      ["fr", "Dracaufeu"],
    ]);
  });

  it("does not publish a regional language again when nothing changed", async () => {
    await createTarget("catalog-item", "cat_regional");
    await acceptAlias("catalog-item", "cat_regional", "噴火龍", "zh-TW");
    await expect(processBatch("catalog-item")).resolves.toMatchObject({ changed: 1 });

    await enqueueCatalogItemAliasRecomputeWork(pool, ["cat_regional"], "repair");
    await expect(processBatch("catalog-item")).resolves.toMatchObject({ changed: 0, unchanged: 1 });
    expect(await publishedAliases("cat_regional")).toEqual([["zh-TW", "噴火龍"]]);
  });

  it("retracts a published language once, and publishes nothing for one that was never public", async () => {
    await createTarget("catalog-item", "cat_retracted");
    await createTarget("catalog-item", "cat_never_public");
    const published = await acceptAlias("catalog-item", "cat_retracted", "Dracaufeu");
    await processBatch("catalog-item");
    await revokeAlias(published);
    await revokeAlias(await acceptAlias("catalog-item", "cat_never_public", "Glurak"));

    await expect(processBatch("catalog-item")).resolves.toMatchObject({ processed: 2, changed: 1, unchanged: 1 });
    await enqueueCatalogItemAliasRecomputeWork(pool, ["cat_retracted", "cat_never_public"], "repair");
    await expect(processBatch("catalog-item")).resolves.toMatchObject({ processed: 2, changed: 0, unchanged: 2 });

    expect(await publishedAliases("cat_retracted")).toEqual([["fr", "Dracaufeu"], ["fr"]]);
    expect(await publishedAliases("cat_never_public")).toEqual([]);
  });

  it("closes work for a target that does not exist or whose draft was removed", async () => {
    await createTarget("catalog-item", "cat_removed");
    await acceptAlias("catalog-item", "cat_removed", "Dracaufeu");
    await services.items.commandHandler({
      streamId: "catalog.item-cat_removed",
      command: { type: "RemoveDraftCatalogItem" },
      context,
    });
    await enqueueCatalogItemAliasRecomputeWork(pool, ["cat_unknown"], "repair");

    await expect(processBatch("catalog-item")).resolves.toMatchObject({ selected: 2, processed: 0, missing: 2 });
    expect(await publishedAliases("cat_removed")).toEqual([]);
    expect((await work("catalog-item")).map((row) => row.status)).toEqual(["completed", "completed"]);
  });

  it("puts a target back, without counting a failure, when its stream moves before the publish", async () => {
    await createTarget("catalog-item", "cat_busy");
    await acceptAlias("catalog-item", "cat_busy", "Dracaufeu");

    await expect(
      processBatch("catalog-item", async () => {
        await services.items.commandHandler({
          streamId: "catalog.item-cat_busy",
          command: { type: "ReviseCatalogItemMetadata", title: l10n("Charizard ex"), subtitle: null },
          context,
        });
      }),
    ).resolves.toMatchObject({ processed: 0, postponed: 1, failed: 0, newFailures: 0 });
    expect(await publishedAliases("cat_busy")).toEqual([]);
    expect(await work("catalog-item")).toEqual([{ id: "cat_busy", status: "pending", attempts: 0, last_error: null }]);

    await makeItemWorkDue();
    await expect(processBatch("catalog-item")).resolves.toMatchObject({ changed: 1 });
    expect(await publishedAliases("cat_busy")).toEqual([["fr", "Dracaufeu"]]);
  });

  it("ends with the current aliases public when a worker publishes old ones after losing its claim", async () => {
    await createTarget("catalog-item", "cat_late");
    const old = await acceptAlias("catalog-item", "cat_late", "Dracaufeu");
    // The alias is revoked and that work is finished while the late worker is about to
    // publish it. Nothing was public yet, so the other pass has nothing to retract.
    let interrupted = false;
    await expect(
      processBatch("catalog-item", async () => {
        if (interrupted) return;
        interrupted = true;
        await revokeAlias(old);
        await expect(processBatch("catalog-item")).resolves.toMatchObject({ processed: 1, unchanged: 1 });
      }),
    ).resolves.toMatchObject({ selected: 2, changed: 2, failed: 0 });

    expect(await publishedAliases("cat_late")).toEqual([["fr", "Dracaufeu"], ["fr"]]);
    expect((await work("catalog-item")).map((row) => row.status)).toEqual(["completed"]);
  });

  it("processes each target once when two workers run together", async () => {
    const ids = Array.from({ length: 8 }, (_, index) => `cat_race_${index}`);
    for (const [index, id] of ids.entries()) {
      await createTarget("catalog-item", id);
      await acceptAlias("catalog-item", id, `Alias ${index}`);
    }

    const [first, second] = await Promise.all([processBatch("catalog-item"), processBatch("catalog-item")]);

    expect(first.failed + second.failed).toBe(0);
    expect(first.processed + second.processed).toBe(ids.length);
    for (const id of ids) expect(await publishedAliases(id)).toHaveLength(1);
  });

  it("takes back running work only after the claim expires", async () => {
    for (const id of ["cat_busy", "cat_stuck"]) {
      await createTarget("catalog-item", id);
      await acceptAlias("catalog-item", id, `Alias of ${id}`);
    }
    await pool.query(
      `UPDATE catalog_item_alias_recompute_work
       SET status = 'running',
         updated_at = now() - CASE catalog_item_id WHEN 'cat_stuck' THEN interval '16 minutes' ELSE interval '14 minutes' END`,
    );

    await expect(processBatch("catalog-item")).resolves.toMatchObject({ selected: 1, processed: 1 });
    expect((await work("catalog-item")).map((row) => [row.id, row.status])).toEqual([
      ["cat_busy", "running"],
      ["cat_stuck", "completed"],
    ]);
  });

  it("waits longer after each failure, up to a limit, and reports a repeated error only once", async () => {
    await createTarget("catalog-item", "cat_failing");
    await acceptAlias("catalog-item", "cat_failing", "Dracaufeu");

    const outcomes: unknown[] = [];
    for (const earlierAttempts of [0, 1, 2, 8, 5000]) {
      await pool.query(`UPDATE catalog_item_alias_recompute_work SET attempts = $1, available_at = now()`, [
        earlierAttempts,
      ]);
      const result = await processBatch("catalog-item", async () => {
        throw new Error("append refused");
      });
      const delay = await pool.query<{ minutes: number }>(
        `SELECT (EXTRACT(EPOCH FROM available_at - updated_at) / 60)::int AS minutes FROM catalog_item_alias_recompute_work`,
      );
      outcomes.push([delay.rows[0]!.minutes, result.failed, result.newFailures]);
    }

    expect(outcomes).toEqual([
      [1, 1, 1],
      [2, 1, 0],
      [4, 1, 0],
      [256, 1, 0],
      [256, 1, 0],
    ]);
    await expect(services.catalogAliases.getCatalogItemAliasRecomputeHealth()).resolves.toMatchObject({
      pending: 1,
      pendingWithError: 1,
      latestFailureMessage: "append refused",
    });
  });

  it("stops at the batch limit and at the time limit", async () => {
    for (const id of ["cat_1", "cat_2"]) {
      await createTarget("catalog-item", id);
      await acceptAlias("catalog-item", id, `Alias of ${id}`);
    }

    const process = services.catalogAliases.processCatalogItemAliasRecomputeBatch;
    await expect(process(context, { maxDurationMs: 0 })).resolves.toMatchObject({ selected: 0 });
    await expect(process(context, { limit: 1 })).resolves.toMatchObject({ selected: 1, processed: 1 });
    await expect(process(context)).resolves.toMatchObject({ selected: 1, processed: 1 });
  });
});
