import { expect, vi } from "vitest";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { syntheticPublication } from "@chase-sets/event-core-postgres/measure-publication-test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { all, until } from "../../features/source-observations/api/bulk-review-jobs-native-runner-parity.test-support";
import { saveTestProfile } from "../../features/product-measures/read-model/profile-rows.test-support";
import { eventsOf, type Copy, type Pass, type Start } from "./recompute-jobs-native-runner-parity.test-support";
import { createCatalogProductMeasureSweepRunners } from "./worker-jobs";

const SOURCES = ["catalog-item-projection", "catalog-blueprint-projection", "catalog-dimension-projection"] as const;
const JOB = "catalog.product-measure-sweep";
const PREFIX = "catalog.product-measures-";
const LEASE = "job:" + JOB;
const onlyBgs = [{ dimensionId: "company", optionIds: ["bgs"] }];

const option = (optionId: string, appliesWhen?: JsonObject[]): JsonObject => ({
  optionId,
  code: optionId,
  label: optionId,
  displayOrder: 0,
  numericValue: null,
  status: "active",
  ...(appliesWhen ? { appliesWhen } : {}),
});
const rule = (dimensionId: string, ...allowedOptionIds: string[]) => ({
  dimensionId,
  required: true,
  allowedOptionIds,
});
const blueprint = (id: string, ...dimensionRules: ReturnType<typeof rule>[]) =>
  [
    ["catalog.blueprint.created", { blueprintId: id, key: id, name: id, description: "" }],
    ["catalog.blueprint.dimensions-set", { dimensionRules }],
    [
      "catalog.blueprint.product-resolution-rules-set",
      { canonicalDimensionOrder: dimensionRules.map(({ dimensionId }) => dimensionId) },
    ],
    ["catalog.blueprint.published", {}],
  ] as const;

const slab = {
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
} as const;

const swept = (db: PgQueryable) =>
  all(
    db,
    `SELECT blueprint_id,fingerprint,after_item_id,failed_items,last_error,completed_at IS NOT NULL AS completed,
        completed_at=updated_at AS ended_with_it,updated_at>now()-interval '10 minutes' AS recent
      FROM catalog_product_measure_sweeps ORDER BY blueprint_id`,
  );
/** How far each Blueprint's items are checked. */
const places = async (db: PgQueryable) =>
  (await swept(db))
    .map(
      (row) =>
        `${row.blueprint_id} ${row.completed ? "done" : "open"} at ${row.after_item_id || "none"}` +
        (Number(row.failed_items) > 0 ? ` failed ${row.failed_items} ${row.last_error}` : ""),
    )
    .join(", ") || "none";
/** The Products of an item's publications, each as the number its parts or its one event hold. */
const published = async (db: PgQueryable, item: string) =>
  (await eventsOf(db, PREFIX))
    .filter((event) => event.stream_id === PREFIX + item)
    .map((event) => {
      const payload = JSON.parse(String(event.payload)) as { products?: readonly unknown[] };
      return String(event.event_type).split(".").at(-1) + ":" + (payload.products?.length ?? "end");
    })
    .join(" ") || "none";

export async function measureSweeps(
  start: Start,
  copies: Readonly<{ native: Copy; inc: Copy; control: PgTransactionalPool; raw: PgTransactionalPool }>,
  note: (label: string, line: string) => void,
) {
  const { native, inc, control, raw } = copies;
  const both = [native, inc] as const;
  const onBoth = async (sql: string, values: readonly unknown[] = []) => {
    for (const { db } of both) await all(db, sql, values);
  };
  const current = async (only: readonly Copy[] = both, but?: string) => {
    for (const copy of only) await copy.sync(SOURCES.filter((source) => source !== but));
  };
  const appended = async (...append: Parameters<Copy["append"]>) => {
    for (const copy of both) await copy.append(...append);
  };
  const pass = (): Pass => start({ job: "measures" });

  /** The worker's own job over a copy: what it logged, and what it threw. */
  const incumbent = async (copy: Copy) => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const [runner] = createCatalogProductMeasureSweepRunners({
      services: { catalog: copy.services },
      controlPlane: { claimScheduledRunner: async () => true, recordScheduledRunnerCompleted: async () => undefined },
      logger,
      runtime: { projectionGroups: copy.groups() },
    } as never);
    const threw = await runner!.runOnce().then(
      () => false,
      () => true,
    );
    const logged = logger.info.mock.calls[0]?.[1] as
      | { result: { checked: number; resolved: number; failed: number }; held: string | null }
      | undefined;
    const { checked, resolved, failed } = logged?.result ?? { checked: 0, resolved: 0, failed: 0 };
    expect(threw).toBe(failed > 0);
    const waits = logged?.held?.split("; ").length ?? 0;
    return `ran ${checked + waits} ${checked - failed} ${resolved} failed ${failed}`;
  };
  const same = async (label: string) => {
    expect(await swept(native.db), label).toEqual(await swept(inc.db));
    expect(await eventsOf(native.db, PREFIX), label).toEqual(await eventsOf(inc.db, PREFIX));
    note(label + "-places", await places(native.db));
  };
  /** One pass of each over current projections, which must do and leave the same. */
  const agreed = async (label: string, ready: () => Promise<void> = current) => {
    await ready();
    const ran = await pass().receipt();
    expect(ran, label).toBe(await incumbent(inc));
    note(label, ran);
    await same(label);
  };
  const run = (copy: Copy, natively = copy === native) => (natively ? pass().receipt() : incumbent(copy));
  /**
   * Passes over one copy until nothing is left, by the runtimes in turn if asked, and the items they checked and published.
   * A slow machine may need more of them, since a pass begins no item after its five seconds.
   */
  const finished = async (copy: Copy, natively: (n: number) => boolean = () => copy === native) => {
    const sums = [0, 0];
    for (let n = 0; ; n++) {
      await current([copy]);
      const ran = await run(copy, natively(n));
      if (ran === "ran 0 0 0 failed 0") return `checked ${sums[0]} published ${sums[1]}`;
      const counts = /^ran \d+ (\d+) (\d+) failed 0$/.exec(ran);
      if (!counts) throw new Error(ran);
      sums.forEach((sum, i) => (sums[i] = sum + Number(counts[i + 1])));
      if (n > 30) throw new Error("it never settled");
    }
  };
  const settled = async (label: string) => {
    const ran = await finished(native);
    expect(ran, label).toBe(await finished(inc));
    note(label, ran);
    await same(label);
  };
  const items = (blueprintId: string, prefix: string, count: number, status = "active") =>
    onBoth(
      `INSERT INTO catalog_items (catalog_item_id,status,blueprint_id)
        SELECT $1 || lpad(n::text,3,'0'),$2,$3 FROM generate_series(1,$4::int) AS n`,
      [prefix, status, blueprintId, count],
    );

  // a: from an empty store to every item published once.
  await agreed("a-empty");
  await appended(
    "catalog.dimension-company",
    ["catalog.dimension.created", { dimensionId: "company", key: "company", name: "Company", description: "" }],
    ["catalog.dimension.option-added", option("psa")],
    ["catalog.dimension.option-added", option("bgs", [])],
  );
  await appended(
    "catalog.dimension-grade",
    ["catalog.dimension.created", { dimensionId: "grade", key: "grade", name: "Grade", description: "" }],
    ["catalog.dimension.option-added", option("10")],
    ["catalog.dimension.option-added", option("9-5", onlyBgs)],
  );
  await appended("catalog.blueprint-bp_plain", ...blueprint("bp_plain", rule("company", "psa", "bgs")));
  await appended(
    "catalog.blueprint-bp_slab",
    ...blueprint("bp_slab", rule("company", "psa", "bgs"), rule("grade", "10")),
  );
  await appended("catalog.blueprint-bp_draft", ...blueprint("bp_draft", rule("company", "psa")).slice(0, 3));
  await current();
  await items("bp_plain", "plain_", 2);
  await items("bp_slab", "slab_", 53);
  await items("bp_slab", "gone_", 1, "archived");
  await items("bp_draft", "draft_", 1);
  await agreed("a-no-profile");
  for (const { db } of both) await saveTestProfile(db, slab);
  await settled("a-first");
  note("a-first-item", await published(native.db, "slab_001"));
  await agreed("a-again");

  // b: what changes a Blueprint's Products, and what does not.
  await appended("catalog.blueprint-bp_slab", [
    "catalog.blueprint.dimensions-set",
    { dimensionRules: [rule("company", "psa", "bgs"), rule("grade", "10", "9-5")] },
  ]);
  await settled("b-option");
  note("b-option-item", await published(native.db, "slab_053"));
  await appended("catalog.dimension-grade", ["catalog.dimension.option-revised", option("9-5", [])]);
  await settled("b-clauses");
  note("b-clauses-item", await published(native.db, "slab_053"));
  for (const { db } of both)
    await saveTestProfile(db, {
      ...slab,
      profileId: "p_plain",
      key: "plain",
      matchBlueprintId: "bp_plain",
      matchCategoryIds: ["ctg_a"],
      matchSelectedOptions: [{ dimensionId: "company", optionId: "psa" }],
      matchFieldValues: [{ fieldId: "form", value: "box" }],
      precedence: 10,
    });
  await agreed("b-profile-of-one");
  await onBoth(
    `UPDATE catalog_items SET category_ids='["ctg_a"]',field_values='[{"fieldId":"form","value":"box"}]' WHERE catalog_item_id='plain_002'`,
  );
  await onBoth("DELETE FROM catalog_product_measure_sweeps WHERE blueprint_id='bp_plain'");
  await agreed("b-matched");
  const versions = async (db: PgQueryable) =>
    JSON.stringify(
      (await eventsOf(db, PREFIX + "plain_002"))
        .map((event) => JSON.parse(String(event.payload)) as { products: readonly { measureVersion: string }[] })
        .at(-1)!
        .products.map(({ measureVersion }) => measureVersion),
    );
  note("b-matched-item", await versions(native.db));

  // c: a rebuild of the rows a Blueprint's items are resolved from.
  const rebuilt = (projection: string, generation: number, age: string) =>
    onBoth(
      `INSERT INTO event_projection_group_generations (target_context_name,projection_name,state,active_generation,cutover_at,updated_at)
        VALUES ('catalog',$1,'active',$2,now()-$3::interval,now())
        ON CONFLICT (target_context_name,projection_name) DO UPDATE SET active_generation=EXCLUDED.active_generation,cutover_at=EXCLUDED.cutover_at`,
      [projection, generation, age],
    );
  await rebuilt("catalog-dimension-projection", 4, "1 minute");
  await settled("c-options-rebuilt");
  await rebuilt("catalog-dimension-projection", 4, "3 minutes");
  await settled("c-options-rebuilt-a-while-ago");
  await rebuilt("catalog-blueprint-projection", 7, "1 minute");
  await settled("c-blueprints-rebuilt");
  await rebuilt("catalog-blueprint-projection", 7, "3 minutes");
  await settled("c-blueprints-rebuilt-a-while-ago");

  // d: nothing is checked while a projection is not current.
  const anew = () => onBoth("UPDATE catalog_product_measure_sweeps SET fingerprint='other'");
  await anew();
  for (const source of SOURCES) {
    await appended("catalog.item-other", ["catalog.catalog-item.noted", { note: source }]);
    await agreed("d-behind-" + source, () => current(both, source));
  }
  const held = async (label: string, change: string, back: string) => {
    await current();
    await onBoth(change);
    await agreed(label, async () => undefined);
    await onBoth(back);
  };
  const keys = await all(
    native.db,
    "SELECT checkpoint_key FROM event_subscription_checkpoints WHERE checkpoint_key LIKE '%catalog-dimension-projection%'",
  );
  expect(keys).toHaveLength(1);
  const key = String(keys[0]!.checkpoint_key);
  await held(
    "d-marker-behind",
    `UPDATE event_projection_recovery_markers SET last_global_position=last_global_position-1 WHERE projection_key='${key}'`,
    `UPDATE event_projection_recovery_markers SET last_global_position=last_global_position+1 WHERE projection_key='${key}'`,
  );
  await held(
    "d-older-revision",
    "UPDATE event_projection_group_revisions SET projection_revision=projection_revision+7 WHERE projection_name='catalog-dimension-projection'",
    "UPDATE event_projection_group_revisions SET projection_revision=projection_revision-7 WHERE projection_name='catalog-dimension-projection'",
  );
  await settled("d-current");

  // e: items whose last event is not a complete publication of theirs.
  for (const copy of both) {
    await copy.append(PREFIX + "plain_001", ["catalog.catalog-item.product-measures-noted", { catalogItemId: "x" }]);
    await copy.append(PREFIX + "slab_002", [
      "catalog.catalog-item.product-measures-resolved",
      { catalogItemId: "slab_002", products: [] },
    ]);
  }
  await anew();
  await settled("e-another-event");
  note("e-another-event-plain", await published(native.db, "plain_001"));
  note("e-another-event-slab", await published(native.db, "slab_002"));

  // f: a large publication, the same one stored in parts by an earlier release, and one no event can hold.
  const sized = (bytes: number) =>
    onBoth(
      "UPDATE catalog_product_measure_profiles SET measure_snapshot=measure_snapshot || jsonb_build_object('note',repeat('x',$1::int)) WHERE key='slab'",
      [bytes],
    );
  await onBoth(
    "UPDATE catalog_items SET status='archived' WHERE catalog_item_id LIKE 'slab%' AND catalog_item_id>'slab_003'",
  );
  await sized(30_000);
  await settled("f-large");
  const large = (await eventsOf(native.db, PREFIX)).filter((event) => event.stream_id === PREFIX + "slab_003").at(-1);
  const { products } = JSON.parse(String(large!.payload));
  const { parts, completion } = await syntheticPublication(products, 1, "slab_003", 2);
  await appended(
    PREFIX + "slab_003",
    ...[...parts, completion].map(({ type, data }) => [type, data as JsonObject] as const),
  );
  await anew();
  await settled("f-parts");
  await sized(1_100_000);
  await agreed("f-too-large");
  await agreed("f-too-large-next");
  await agreed("f-too-large-not-before-an-hour");
  await onBoth("UPDATE catalog_product_measure_sweeps SET completed_at=completed_at-interval '61 minutes'");
  await sized(1);
  await onBoth("UPDATE catalog_product_measure_sweeps SET completed_at=completed_at-interval '61 minutes'");
  await settled("f-after-an-hour");
  note("f-after-an-hour-item", await published(native.db, "slab_003"));

  // g: what one runtime began, the other goes on with.
  await onBoth("UPDATE catalog_items SET status='active' WHERE catalog_item_id LIKE 'slab%'");
  await sized(2);
  await current();
  note("g-first", await run(native));
  await run(inc);
  await same("g-first");
  note("g-crossed", await finished(native, (n) => n % 2 === 1));
  note("g-alone", await finished(inc));
  await same("g-settled");
  // h: slow appends end the pass between two items of a page, with its place saved.
  await onBoth(
    `CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.25); RETURN NEW; END $$`,
  );
  await onBoth(
    `CREATE TRIGGER slow BEFORE INSERT ON event_store_events FOR EACH ROW WHEN (starts_with(NEW.stream_id,'${PREFIX}')) EXECUTE FUNCTION slow()`,
  );
  await sized(3);
  await onBoth("DELETE FROM catalog_product_measure_sweeps WHERE blueprint_id='bp_plain'");
  await current();
  const openAt = async (db: PgQueryable) => {
    const slabs = (await swept(db)).find((row) => row.blueprint_id === "bp_slab")!;
    const at = Number(String(slabs.after_item_id).slice(-3));
    return !slabs.completed && at > 0 && at < 50;
  };
  // The first Blueprint's two items, then as many of the second's as fit.
  for (const copy of both) {
    const ran = await run(copy);
    await current([copy]);
    const next = await run(copy);
    note(copy === native ? "h-native" : "h-incumbent", `${ran} then ${/^ran \d+ \d+ \d+ failed 0$/u.test(next)}`);
    expect(await openAt(copy.db)).toBe(true);
  }
  await onBoth("DROP TRIGGER slow ON event_store_events; DROP FUNCTION slow()");
  for (const copy of both) await finished(copy);

  await same("h-settled");

  // i: another writer publishes first. The item is decided again over what it wrote.
  const racing = async (label: string, payload: JsonObject) => {
    await onBoth("DELETE FROM catalog_product_measure_sweeps WHERE blueprint_id='bp_plain'");
    for (const { db } of both)
      await all(db, "UPDATE catalog_items SET category_ids='[]' WHERE catalog_item_id='plain_002'");
    await native.append(PREFIX + "plain_002", ["catalog.catalog-item.product-measures-noted", {}]);
    await inc.append(PREFIX + "plain_002", ["catalog.catalog-item.product-measures-noted", {}]);
    await current();
    const client = await native.db.connect();
    try {
      await all(client, "BEGIN");
      await all(client, "SELECT current_version FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", [
        PREFIX + "plain_002",
      ]);
      const running = pass();
      await until("a waiting append", async () => {
        const waiting = await all(
          raw,
          "SELECT 1 FROM pg_stat_activity WHERE usename='recompute_target_writer' AND wait_event_type='Lock'",
        );
        return waiting.length > 0;
      });
      await all(
        client,
        `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
          INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
          SELECT $2,$1,moved.current_version,e.tenant_id,e.stream_context_name,e.stream_category,'catalog.catalog-item.product-measures-noted',$3::text::jsonb,e.recorded_at,e.recorded_at,'usr_other','acc_other'
            FROM moved JOIN event_store_events e ON e.stream_id=$1 AND e.stream_version=moved.current_version-1`,
        [
          PREFIX + "plain_002",
          "evt_" + label.replaceAll("-", "").padEnd(26, "0").toUpperCase(),
          JSON.stringify(payload),
        ],
      );
      await all(client, "COMMIT");
      note(label, await running.receipt());
    } finally {
      client.release();
    }
    await inc.append(PREFIX + "plain_002", ["catalog.catalog-item.product-measures-noted", payload]);
    await current();
    await incumbent(inc);
    note(label + "-item", await published(native.db, "plain_002"));
  };
  await racing("i-raced", { of: "another" });
  await settled("i-raced-settled");

  // An append the database refuses is tried once, and the items behind it get their turn.
  await onBoth("CREATE SEQUENCE refusals");
  await onBoth(
    `CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN PERFORM nextval(TG_TABLE_SCHEMA || '.refusals'); RAISE EXCEPTION 'refused'; END $$`,
  );
  await onBoth(
    `CREATE TRIGGER refuse BEFORE INSERT ON event_store_events FOR EACH ROW WHEN (NEW.stream_id='${PREFIX}plain_001') EXECUTE FUNCTION refuse()`,
  );
  await sized(4);
  await current();
  const refused = async (label: string, copy: Copy) => {
    const ran = await run(copy);
    const [asked] = await all(copy.db, "SELECT last_value FROM refusals");
    const place = (await places(copy.db)).split(", ").find((at) => at.startsWith("bp_plain "))!;
    const [at] = place.split(" failed ");
    note(label, `${ran.split(" failed ")[1]} failed, asked ${String(asked!.last_value)}, ${at}`);
  };
  await refused("i-refused-native", native);
  await refused("i-refused-incumbent", inc);
  // One that takes longer than a statement may is that item's failure too, and the next pass goes on behind it.
  await all(
    native.db,
    `CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN PERFORM nextval(TG_TABLE_SCHEMA || '.refusals'); PERFORM pg_sleep(45); RETURN NEW; END $$`,
  );
  await sized(5);
  await current();
  await refused("i-timed-out-native", native);
  await current([native]);
  await refused("i-timed-out-native-next", native);
  await refused("i-timed-out-incumbent", inc);
  await onBoth("DROP TRIGGER refuse ON event_store_events; DROP FUNCTION refuse(); DROP SEQUENCE refusals");
  await onBoth("UPDATE catalog_product_measure_sweeps SET completed_at=completed_at-interval '61 minutes'");
  await settled("i-refused-settled");

  // j: a lost lease, a second worker and a killed one leave the item as it was.
  const stuck = async (size: number, then: (running: Pass) => Promise<void>) => {
    await sized(size);
    await current();
    const client = await native.db.connect();
    try {
      await all(client, "BEGIN");
      await all(client, "SELECT current_version FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", [
        PREFIX + "plain_001",
      ]);
      const running = pass();
      await until("a waiting append", async () => {
        const waiting = await all(
          raw,
          "SELECT 1 FROM pg_stat_activity WHERE usename='recompute_target_writer' AND wait_event_type='Lock'",
        );
        return waiting.length > 0;
      });
      await then(running);
    } finally {
      await all(client, "ROLLBACK");
      client.release();
    }
  };
  const before = () => published(native.db, "plain_001");
  let was = await before();
  let ending: Promise<string> | undefined;
  await stuck(11, async (running) => {
    await all(
      control,
      "UPDATE platform_control_leases SET owner_id='another',fencing_token=fencing_token+1 WHERE lease_name=$1",
      [LEASE],
    );
    ending = running.receipt();
    await new Promise((resolve) => setTimeout(resolve, 6_000));
  });
  note("j-lease", await ending!);
  expect(await before()).toBe(was);
  await all(control, "DELETE FROM platform_control_leases");
  await settled("j-lease-next");
  await stuck(12, async (running) => {
    note("j-second", await start({ job: "measures", owner: "second-worker" }).receipt());
    ending = running.receipt();
  });
  note("j-first", await ending!);
  await current([inc]);
  await incumbent(inc);
  await settled("j-both");
  was = await before();
  await stuck(13, async (running) => running.crash());
  await until("the end of its session", async () => {
    const left = await all(raw, "SELECT 1 FROM pg_stat_activity WHERE usename='recompute_target_writer'");
    return left.length === 0;
  });
  expect(await before()).toBe(was);
  await all(control, "DELETE FROM platform_control_leases");
  await settled("j-killed-next");
  // The interval of the pass that ran last decides.
  const hourly = () => start({ job: "measures", interval: 3_600_000 }).receipt();
  note("j-hourly", await hourly());
  note("j-not-due", await hourly());
}
