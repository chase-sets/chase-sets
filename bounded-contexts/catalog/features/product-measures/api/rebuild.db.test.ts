import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  localProjectionCheckpointKey,
  rebuildLocalProjectionHandlerSets,
  rebuildProjectionGroup,
  resetProjectionGroup,
  resolveModuleProjectionGroups,
  resolveModuleSubscriptions,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createPgPool, createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { module as catalogModule } from "../../../index";
import { saveTestProfile } from "../read-model/profile-rows.test-support";
import { createProductMeasureRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for Product Measure database tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const context = {
  tenantId: "tnt_product_measures" as never,
  audit: { performedByUserId: "usr_product_measures" as never, forAccountId: "acc_product_measures" as never },
};
const blueprintProjection = "catalog-blueprint-projection";
const dimensionProjection = "catalog-dimension-projection";
const reaction = "catalog-product-measure-resolution";
const sources = ["catalog-item-projection", blueprintProjection, dimensionProjection];
const onlyBgs = [{ dimensionId: "company", optionIds: ["bgs"] }];
const products = (item: string, ...grades: string[]) => grades.map((grade) => `${item}::company:${grade}`);
/** Grade 9.5 applies to BGS only. */
const right = (item: string) => products(item, "psa|grade:10", "bgs|grade:10", "bgs|grade:9-5");
const everyCombination = (item: string) =>
  products(item, "psa|grade:10", "psa|grade:9-5", "bgs|grade:10", "bgs|grade:9-5");
/** What the Blueprint allowed when it was published. */
const onlyGrade10 = (item: string) => products(item, "psa|grade:10", "bgs|grade:10");

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open: () => open(), opened };
}

describeDb("the measures of items whose Blueprint's or Options' rows are rebuilt", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "catalog_measures_rebuild");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createPgPool(urls.catalog, { max: 6 });
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ catalog: pool });
    await pool.query(composeModuleSchemaSql(catalogModule));
  });

  afterAll(async () => closeMultiContextTestPools({ catalog: pool }));

  /** The worker's own groups and sweep job over real Dimension, Blueprint and item events. */
  async function setup() {
    const eventStore = createPostgresEventStore({ pool });
    const services = catalogModule.createServices(createProjectionAwarePool(pool), {});
    const append = (streamId: string, ...events: readonly (readonly [string, JsonObject])[]) =>
      eventStore.appendToStream({
        streamId,
        expectedVersion: "any",
        context,
        events: events.map(([eventType, payload]) => ({ eventType, payload })),
      });
    /** Without clauses, as an event from before Options had them. */
    const option = (optionId: string, appliesWhen?: JsonObject[]): JsonObject => ({
      optionId,
      code: optionId,
      label: optionId,
      displayOrder: 0,
      numericValue: null,
      status: "active",
      ...(appliesWhen ? { appliesWhen } : {}),
    });

    const groups = (projectors = services.projectors) => {
      const entry = {
        contextName: "catalog",
        mountRole: "active" as const,
        module: catalogModule,
        services,
        pool,
        projectionHandlerSets: projectors,
      };
      return resolveModuleProjectionGroups([entry], resolveModuleSubscriptions([entry]));
    };
    const group = (projectionName: string, from = groups()) =>
      from.find((candidate) => candidate.projectionName === projectionName)!;
    const sync = (projectionName: string) => syncProjectionGroup(group(projectionName));

    /** An item event as the reaction gets it: its projection has applied it, and then the reaction runs. */
    async function itemEvent(item: string, categoryId: string) {
      await append(`catalog.item-${item}`, ["catalog.catalog-item.category-assigned", { categoryId }]);
      await sync("catalog-item-projection");
      await sync(reaction);
    }

    /**
     * The worker's job with its own hold on the projections it reads, until a run checks nothing. Each publication
     * puts those projections behind, so they catch up before every run, except the ones that the test keeps back.
     */
    async function sweep(...keptBack: string[]) {
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const [runner] = catalogModule.workerJobFactories.createCatalogProductMeasureSweepRunners({
        services: { catalog: services },
        controlPlane: {
          claimScheduledRunner: async () => true,
          recordScheduledRunnerCompleted: async () => undefined,
        },
        logger,
        runtime: { projectionGroups: groups() },
      } as never);
      const total = { checked: 0, resolved: 0, held: null as string | null };
      for (;;) {
        for (const projection of sources) if (!keptBack.includes(projection)) await sync(projection);
        logger.info.mockClear();
        await runner!.runOnce();
        const logged = logger.info.mock.calls[0]?.[1] as
          | { result: { checked: number; resolved: number }; held: string | null }
          | undefined;
        total.held = logged?.held ?? null;
        if (!logged?.result.checked) return total;
        total.checked += logged.result.checked;
        total.resolved += logged.result.resolved;
      }
    }

    await append(
      "catalog.dimension-company",
      ["catalog.dimension.created", { dimensionId: "company", key: "company", name: "Company", description: "" }],
      ["catalog.dimension.option-added", option("psa")],
      ["catalog.dimension.option-added", option("bgs", [])],
    );
    await append(
      "catalog.dimension-grade",
      ["catalog.dimension.created", { dimensionId: "grade", key: "grade", name: "Grade", description: "" }],
      ["catalog.dimension.option-added", option("10")],
      ["catalog.dimension.option-added", option("9-5", onlyBgs)],
    );
    const rule = (dimensionId: string, ...allowedOptionIds: string[]) => ({
      dimensionId,
      required: true,
      allowedOptionIds,
    });
    const publishBlueprint = (blueprintId: string, ...dimensionRules: ReturnType<typeof rule>[]) =>
      append(
        `catalog.blueprint-${blueprintId}`,
        ["catalog.blueprint.created", { blueprintId, key: blueprintId, name: blueprintId, description: "" }],
        ["catalog.blueprint.dimensions-set", { dimensionRules }],
        [
          "catalog.blueprint.product-resolution-rules-set",
          { canonicalDimensionOrder: dimensionRules.map(({ dimensionId }) => dimensionId) },
        ],
        ["catalog.blueprint.published", {}],
      );
    await publishBlueprint("bp_plain", rule("company", "psa", "bgs"));
    await publishBlueprint("bp_slab", rule("company", "psa", "bgs"), rule("grade", "10"));
    await append("catalog.blueprint-bp_slab", [
      "catalog.blueprint.dimensions-set",
      { dimensionRules: [rule("company", "psa", "bgs"), rule("grade", "10", "9-5")] },
    ]);
    await pool.query(
      `INSERT INTO catalog_items (catalog_item_id, status, blueprint_id)
       VALUES ('plain_1', 'active', 'bp_plain'), ('slab_1', 'active', 'bp_slab'), ('slab_2', 'active', 'bp_slab')`,
    );
    await saveTestProfile(pool, {
      profileId: "p_slab",
      key: "slab",
      name: "Slab",
      unitLengthInches: 5.3,
      unitWidthInches: 3.2,
      unitHeightInches: 0.25,
      unitWeightOunces: 2,
      physicalFlags: ["rigid"],
      stackBehavior: "stackable-thickness",
      confidence: "measured",
    });
    for (const projection of sources) await sync(projection);

    /**
     * Runs a rebuild that commits each Blueprint event on its own, as pages do in a longer history, and that waits for
     * `midway` before `bp_slab` allows grade 9.5.
     */
    async function rebuildAround(
      rebuild: (projectors: typeof services.projectors) => Promise<unknown>,
      midway: () => Promise<void>,
    ) {
      const reached = gate();
      const resumed = gate();
      const rebuilding = rebuild(
        services.projectors.map((set) => {
          if (set.projectionName !== blueprintProjection) return set;
          const handler = set.handlers["catalog.blueprint.dimensions-set"]!;
          return {
            ...set,
            batchSize: 1,
            handlers: {
              ...set.handlers,
              "catalog.blueprint.dimensions-set": async (...args: Parameters<typeof handler>) => {
                if (JSON.stringify(args[0].data).includes("9-5")) {
                  reached.open();
                  await resumed.opened;
                }
                await handler(...args);
              },
            },
          };
        }),
      );
      await Promise.race([reached.opened, rebuilding]);
      try {
        await midway();
      } finally {
        resumed.open();
        await rebuilding;
      }
    }

    /** A reaction that has read its rows and whose publication lands when the test releases it. */
    async function latePublication(item: string) {
      const decided = gate();
      const released = gate();
      const publication = createProductMeasureRuntime({
        db: pool,
        eventStore: {
          ...eventStore,
          appendToStream: async (input) => {
            decided.open();
            await released.opened;
            return eventStore.appendToStream(input);
          },
        },
        checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
      }).resolveCatalogItemMeasures(item, context);
      await decided.opened;
      return async () => {
        released.open();
        await publication;
      };
    }

    return { append, group, groups, itemEvent, latePublication, option, rebuildAround, services, sweep, sync };
  }

  /**
   * What a database crash empties: the tables are unlogged, the checkpoint and the generation are not. A crash empties
   * every projection; here it is one, so that a test shows what the rebuild of that one repairs.
   */
  async function crash(projection: string) {
    await pool.query(
      `TRUNCATE ${projection === blueprintProjection ? "catalog_blueprints" : "catalog_dimensions"} CASCADE`,
    );
    const marker = await pool.query(
      "DELETE FROM event_projection_recovery_markers WHERE projection_kind = 'subscription' AND projection_key = $1",
      [localProjectionCheckpointKey("catalog", projection)],
    );
    expect(marker.rowCount).toBe(1);
  }

  const minutesPass = () =>
    pool.query("UPDATE event_projection_group_generations SET cutover_at = cutover_at - interval '3 minutes'");

  async function published(item: string) {
    const result = await pool.query<{ ids: string[] }>(
      `SELECT ARRAY(SELECT product ->> 'productId' FROM jsonb_array_elements(payload -> 'products') AS product) AS ids
       FROM event_store_events WHERE stream_id = 'catalog.product-measures-' || $1 ORDER BY stream_version`,
      [item],
    );
    return result.rows.map((row) => row.ids);
  }

  const savedSweeps = async () =>
    (await pool.query("SELECT * FROM catalog_product_measure_sweeps ORDER BY blueprint_id")).rows;

  /** Every item is published from complete rows and checked, and nothing is left to check. */
  async function settled(sweep: Awaited<ReturnType<typeof setup>>["sweep"]) {
    await expect(sweep()).resolves.toEqual({ checked: 3, resolved: 3, held: null });
    await minutesPass();
    await expect(sweep()).resolves.toEqual({ checked: 3, resolved: 0, held: null });
    await expect(sweep()).resolves.toEqual({ checked: 0, resolved: 0, held: null });
    expect(await published("slab_1")).toEqual([right("slab_1")]);
    return savedSweeps();
  }

  async function repairedOnce(sweep: Awaited<ReturnType<typeof setup>>["sweep"], before: readonly unknown[]) {
    await expect(sweep()).resolves.toEqual({ checked: 2, resolved: 1, held: null });
    expect((await published("slab_1")).at(-1)).toEqual(right("slab_1"));
    await minutesPass();
    // Once more for a reaction that was still publishing, which finds nothing here.
    await expect(sweep()).resolves.toEqual({ checked: 2, resolved: 0, held: null });
    await expect(sweep()).resolves.toEqual({ checked: 0, resolved: 0, held: null });
    expect(await published("slab_2")).toEqual([right("slab_2")]);
    expect(await published("plain_1")).toHaveLength(1);
    const [plain] = await savedSweeps();
    expect(plain).toEqual(before[0]);
  }

  it("repairs an item whose event was resolved between a crash and the end of its recovery", async () => {
    const { itemEvent, sweep, sync } = await setup();
    const before = await settled(sweep);

    await crash(dimensionProjection);
    await itemEvent("slab_1", "ctg_new");
    expect((await published("slab_1")).at(-1)).toEqual(everyCombination("slab_1"));
    // Nothing is checked or saved from the emptied rows.
    await expect(sweep(dimensionProjection)).resolves.toMatchObject({
      checked: 0,
      held: expect.stringContaining(dimensionProjection),
    });
    expect(await savedSweeps()).toEqual(before);

    await sync(dimensionProjection);
    await repairedOnce(sweep, before);
  });

  it("repairs an item whose event was resolved from clauses that an operator's rebuild had yet to lift", async () => {
    const { append, group, groups, itemEvent, option, services, sweep, sync } = await setup();
    await append("catalog.dimension-grade", ["catalog.dimension.option-revised", option("9-5", [])]);
    await sync(dimensionProjection);
    await expect(sweep()).resolves.toMatchObject({ checked: 3, resolved: 3 });
    await minutesPass();
    await sweep();
    const before = await savedSweeps();
    expect(await published("slab_1")).toEqual([everyCombination("slab_1")]);

    // Each event commits on its own, as pages do in a longer history.
    const onePerPage = services.projectors.map((set) => ({ ...set, batchSize: 1 }));
    const rebuilding = group(dimensionProjection, groups(onePerPage));
    await resetProjectionGroup(rebuilding);
    const clausesAreBack = async () =>
      (await pool.query("SELECT 1 FROM catalog_dimension_options WHERE applies_when <> '[]'::jsonb")).rowCount === 1;
    while (!(await clausesAreBack())) await rebuilding.subscriptionRunners[0]!.runOnce();
    await itemEvent("slab_1", "ctg_new");
    expect((await published("slab_1")).at(-1)).toEqual(right("slab_1"));
    await expect(sweep(dimensionProjection)).resolves.toMatchObject({
      checked: 0,
      held: expect.stringContaining(dimensionProjection),
    });
    expect(await savedSweeps()).toEqual(before);

    await syncProjectionGroup(rebuilding);
    await expect(sweep()).resolves.toEqual({ checked: 2, resolved: 1, held: null });
    expect((await published("slab_1")).at(-1)).toEqual(everyCombination("slab_1"));
    expect(await published("slab_2")).toHaveLength(1);
    expect((await savedSweeps())[0]).toEqual(before[0]);
  });

  it("repairs an item whose event was resolved before the seed rebuilt the rows itself", async () => {
    const { itemEvent, services, sweep } = await setup();
    const before = await settled(sweep);

    await crash(dimensionProjection);
    await itemEvent("slab_1", "ctg_new");
    await rebuildLocalProjectionHandlerSets(
      "catalog",
      pool,
      services.projectors.filter((set) => set.projectionName === dimensionProjection),
    );
    await repairedOnce(sweep, before);
  });

  it("repairs an item whose publication from the emptied rows lands after the sweep had passed it", async () => {
    const { latePublication, sweep } = await setup();
    await settled(sweep);

    await crash(dimensionProjection);
    const land = await latePublication("slab_1");
    await expect(sweep()).resolves.toEqual({ checked: 2, resolved: 0, held: null });

    await land();
    expect((await published("slab_1")).at(-1)).toEqual(everyCombination("slab_1"));
    await minutesPass();
    await expect(sweep()).resolves.toEqual({ checked: 2, resolved: 1, held: null });
    expect((await published("slab_1")).at(-1)).toEqual(right("slab_1"));
  });

  it("checks the items again after a rebuild that changed nothing, and publishes nothing", async () => {
    const { group, sweep } = await setup();
    const before = await settled(sweep);
    const events = (await pool.query("SELECT count(*) FROM event_store_events")).rows;

    await rebuildProjectionGroup(group(dimensionProjection));
    await expect(sweep()).resolves.toEqual({ checked: 2, resolved: 0, held: null });
    expect((await savedSweeps())[0]).toEqual(before[0]);

    await rebuildProjectionGroup(group(blueprintProjection));
    await expect(sweep()).resolves.toEqual({ checked: 3, resolved: 0, held: null });

    expect((await pool.query("SELECT count(*) FROM event_store_events")).rows).toEqual(events);
  });

  type Setup = Awaited<ReturnType<typeof setup>>;
  it.each<[string, (setup: Setup, projectors: Setup["services"]["projectors"]) => Promise<unknown>]>([
    [
      "an operator rebuilds the Blueprints",
      ({ group, groups }, projectors) => rebuildProjectionGroup(group(blueprintProjection, groups(projectors))),
    ],
    [
      "the Blueprints recover from a crash",
      async ({ group, groups }, projectors) => {
        await crash(blueprintProjection);
        await syncProjectionGroup(group(blueprintProjection, groups(projectors)));
      },
    ],
    [
      "the seed replays the Blueprints over the rows that are there",
      (_setup, projectors) =>
        rebuildLocalProjectionHandlerSets(
          "catalog",
          pool,
          projectors.filter((set) => set.projectionName === blueprintProjection),
        ),
    ],
  ])("repairs an item whose event was resolved from older rules while %s", async (_name, rebuild) => {
    const all = await setup();
    const { itemEvent, rebuildAround, sweep } = all;
    const before = await settled(sweep);

    const midway = async () => {
      await itemEvent("slab_1", "ctg_new");
      expect((await published("slab_1")).at(-1)).toEqual(onlyGrade10("slab_1"));
      // Nothing is checked or saved from the older rules.
      await expect(sweep(blueprintProjection)).resolves.toMatchObject({
        checked: 0,
        held: expect.stringContaining(blueprintProjection),
      });
      expect(await savedSweeps()).toEqual(before);
    };
    await rebuildAround((projectors) => rebuild(all, projectors), midway);

    await expect(sweep()).resolves.toEqual({ checked: 3, resolved: 1, held: null });
    expect((await published("slab_1")).at(-1)).toEqual(right("slab_1"));
    await minutesPass();
    // Once more for a reaction that was still publishing, which finds nothing here.
    await expect(sweep()).resolves.toEqual({ checked: 3, resolved: 0, held: null });
    await expect(sweep()).resolves.toEqual({ checked: 0, resolved: 0, held: null });
    expect(await published("slab_2")).toEqual([right("slab_2")]);
    expect(await published("plain_1")).toHaveLength(1);
  });

  it("repairs items whose publications from missing or older Blueprint rows land after the sweep had passed", async () => {
    const { group, groups, latePublication, rebuildAround, sweep } = await setup();
    await settled(sweep);

    await crash(blueprintProjection);
    // The rules of this Blueprint never changed. A reaction can still find its row missing, after it saw the
    // Blueprint as published.
    const land = [await latePublication("plain_1")];
    await rebuildAround(
      (projectors) => syncProjectionGroup(group(blueprintProjection, groups(projectors))),
      async () => void land.push(await latePublication("slab_1")),
    );
    await expect(sweep()).resolves.toEqual({ checked: 3, resolved: 0, held: null });

    for (const publish of land) await publish();
    expect((await published("plain_1")).at(-1)).toEqual(["plain_1::"]);
    expect((await published("slab_1")).at(-1)).toEqual(onlyGrade10("slab_1"));
    await minutesPass();
    await expect(sweep()).resolves.toEqual({ checked: 3, resolved: 2, held: null });
    expect((await published("plain_1")).at(-1)).toEqual(products("plain_1", "psa", "bgs"));
    expect((await published("slab_1")).at(-1)).toEqual(right("slab_1"));
  });
});
