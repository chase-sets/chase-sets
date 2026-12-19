import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { digestProductMeasures, type ProductMeasureSnapshot } from "@chase-sets/product-measures";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as checkout } from "../../../../index";

const name = "listing_options_runner_parity";
const projection = "checkout-marketplace-listing-options-projection";
const keys = [projection + ":catalog:v1", projection + ":marketplace:v2", projection + ":ordering:v1"] as const;
const leaseName = "projection-group:checkout." + projection;
// Catalog, Marketplace and Ordering facts live in separate source schemas, each with its own reader.
const roles = [
  "options_catalog_reader",
  "options_target_writer",
  "options_lease_writer",
  "options_market_reader",
  "options_ordering_reader",
] as const;
const schemas = [
  "options_catalog_events",
  "options_native",
  "options_control",
  "options_market_events",
  "options_ordering_events",
  "options_incumbent",
  "incumbent_control",
] as const;
const owned = ["checkout_marketplace_seller_options", "checkout_marketplace_seller_availability"] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.CHECKOUT_LISTING_OPTIONS_RUNNER_URL,
    marker = process.env.CHECKOUT_LISTING_OPTIONS_RUNNER_MARKER,
    binary = process.env.CHECKOUT_LISTING_OPTIONS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHECKOUT_LISTING_OPTIONS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/listing_options_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/listing_options_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid listing options runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "listing-options-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const [catalogSource, native, control, marketSource, orderingSource, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [catalogSource, marketSource, orderingSource])
    await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Positions start apart, so each checkpoint names the source its member read.
  await marketSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  await orderingSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 2001");
  // Checkout's full schema: the seller option and supply tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(checkout));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [events, role] of [
    [catalogSource, "options_catalog_reader"],
    [marketSource, "options_market_reader"],
    [orderingSource, "options_ordering_reader"],
  ] as const)
    await events.query(`GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${role}`);
  // A pass upserts and updates the group's own tables, reads the supply the
  // inventory group keeps, and stages and purges Product Measure parts. It
  // neither deletes nor truncates its own rows.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON ${owned.join(",")} TO options_target_writer;
        GRANT SELECT ON checkout_supply_items,checkout_supply_holds TO options_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_projection_measure_publication_parts TO options_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO options_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO options_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO options_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO options_lease_writer",
  );
  return { catalogSource, marketSource, orderingSource, native, control, inc, otherControl, passwords };
}

type Sources = { catalog: PgTransactionalPool; marketplace: PgTransactionalPool; ordering: PgTransactionalPool };
// The worker builds Checkout's three subscriptions from its manifest; the
// runner reads each source from a separate schema here so the native side can
// hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = checkout.createServices(createProjectionAwarePool(target), {});
  const matches = checkout.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual(["catalog", "marketplace", "ordering"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("checkout", target, sources[s.sourceContextName as keyof Sources], s),
  );
  const groups = checkout.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "checkout",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...checkout,
          eventSubscriptions: checkout.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  // By manifest order: Catalog (11), Marketplace (20), then Ordering (21).
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group?.subscriptionRunners.map((r) => [r.errorPolicy, r.checkpointBatchSize])).toEqual([
    ["strict-per-stream", 100],
    ["strict-per-stream", 100],
    ["strict-per-stream", 100],
  ]);
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 3 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the listing options lease");
  return result.result;
}
async function checkpoints(db: PgQueryable) {
  return (
    await db.query(
      `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
      [projection],
    )
  ).rows;
}
// Timestamps as the server renders them and jsonb as stored text.
async function rows(db: PgQueryable) {
  const all = async (sql: string) => (await db.query(sql)).rows;
  return {
    options: await all(
      `SELECT listing_id,seller_account_id,product_id,catalog_catalog_item_id,price_amount::text AS price_amount,price_currency_code,
        listing_stream_version,listing_quantity_cap,product_summary,product_measure_snapshot::text AS product_measure_snapshot,status,
        updated_at::text AS updated_at,seller_slug,seller_display_name,seller_average_rating::text AS seller_average_rating,
        seller_review_count,supply_total_quantity,active_held_quantity,inventory_item_id,
        evidence_requirements::text AS evidence_requirements,evidence::text AS evidence,at_capacity
        FROM checkout_marketplace_seller_options ORDER BY listing_id`,
    ),
    availability: await all(
      `SELECT account_id,available,last_stream_version,updated_at::text AS updated_at
        FROM checkout_marketplace_seller_availability ORDER BY account_id`,
    ),
    parts: await all(
      `SELECT checkpoint_key,stream_id,stream_version,payload::text AS payload
        FROM event_projection_measure_publication_parts ORDER BY checkpoint_key,stream_id,stream_version`,
    ),
  };
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design.
async function quarantine(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
      )
    ).rows,
  };
}

// Stored history can still carry legacy product kind flags, so fixtures accept them.
function measure(
  catalogItemId: string,
  productId: string,
  extra: Omit<Partial<ProductMeasureSnapshot>, "physicalFlags"> & { physicalFlags?: readonly string[] } = {},
) {
  return {
    catalogItemId,
    productId,
    measureVersion: "v1",
    unitLengthInches: 3.5,
    unitWidthInches: 2.5,
    unitHeightInches: 0.012,
    unitWeightOunces: 0.0625,
    selectedOptions: [{ dimensionId: "condition", optionId: "near-mint" }],
    physicalFlags: ["rigid"],
    stackBehavior: "stackable-thickness",
    source: "profile",
    confidence: "measured",
    ...extra,
  } as ProductMeasureSnapshot;
}

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "listing-options-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [catalog, target, control, marketplace, ordering] = roles.map((role, i) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      const probe = async (input: ProbeInput = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({ catalog, marketplace, ordering, target, control, marker: config.marker, ...input }),
        );
        if (!(await done)) throw new Error("listing options runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 64) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "replays all three stored subscriptions of the Checkout listing options group natively with the incumbent's rows, staged parts, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing listing options fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { catalogSource, marketSource, orderingSource, native, control, inc, otherControl } = fixture;
      const sources = { catalog: catalogSource, marketplace: marketSource, ordering: orderingSource };
      const stores = {
        catalog: createPostgresEventStore({ pool: catalogSource }),
        marketplace: createPostgresEventStore({ pool: marketSource }),
        ordering: createPostgresEventStore({ pool: orderingSource }),
      };
      const context = {
        tenantId: "tnt_options_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function append(source: keyof Sources, streamId: string, type: string, payload: JsonObject) {
        const [fact] = await stores[source].appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const listing = (id: string, type: string, payload: JsonObject = {}) =>
        append("marketplace", "marketplace.listing-" + id, "marketplace.listing." + type, payload);
      const availability = (account: string, type: "disabled" | "enabled") =>
        append(
          "marketplace",
          "marketplace.seller-listing-availability-" + account,
          "marketplace.seller-listing-availability." + type,
          { accountId: account },
        );
      const capacity = (account: string | string[], type: "reached" | "cleared") =>
        append("ordering", "ordering.seller-capacity-" + String(account), "ordering.seller-capacity." + type, {
          accountId: account,
        });
      const measures = (item: string, type: string, payload: JsonObject) =>
        append("catalog", "catalog.product-measures-" + item, "catalog.catalog-item.product-measures-" + type, payload);
      const created = (id: string, extra: JsonObject = {}): JsonObject => ({
        listingId: id,
        accountId: "acc_s",
        catalogItemId: "cat_a",
        productId: "prd_1",
        priceAmount: "12.50",
        quantityCap: 3,
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "options-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "options-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));
      // The inventory group's supply, which a listing's recompute reads.
      for (const db of [inc, native])
        await db.query(`INSERT INTO checkout_supply_items (item_id, total_quantity) VALUES ('inv_1', 5), ('inv_2', 4);
          INSERT INTO checkout_supply_holds (hold_id, item_id, quantity, status) VALUES
            ('h1', 'inv_2', 1, 'active'), ('h2', 'inv_2', 2, 'released'), ('h3', 'inv_2', 1, 'active')`);

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "options-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Listings created (with and without an inventory item, an object or
        // text snapshot, evidence or none), their photos added, classified,
        // replaced, removed and reordered, requirements refreshed with and
        // without a change beyond evaluatedAt, price and cap updates, publishes
        // gated by seller availability, availability latches with a stale
        // redelivery, pauses and withdrawals of a listing with no row, and
        // seller capacity.
        await listing(
          "lst_1",
          "created",
          created("lst_1", {
            inventoryItemId: "inv_1",
            productSummary: "Card",
            priceCurrencyCode: "USD",
            productMeasureSnapshot: { productId: "prd_1", stale: true },
            evidenceRequirements: { evaluatedAt: "2026-12-01T00:00:00Z", required: ["front"] },
            evidence: [
              { photoId: "ph_1", sortOrder: 0, altText: "old", slotId: "s0" },
              { photoId: "ph_2", sortOrder: 1, weight: 1.5e-7 },
            ],
          }),
        );
        await listing(
          "lst_2",
          "created",
          created("lst_2", {
            catalogItemId: "cat_b",
            productId: "prd_b1",
            priceAmount: 3,
            quantityCap: 1,
            inventoryItemId: "",
            productMeasureSnapshot: "text",
            evidenceRequirements: [],
            evidence: "x",
          }),
        );
        await listing(
          "lst_3",
          "created",
          created("lst_3", { accountId: "acc_t", inventoryItemId: "inv_2", productId: "prd_2", evidence: [] }),
        );
        await listing("lst_2", "photos-added", {
          evidence: [{ photoId: 1, viewKind: "front" }, { photoId: "1" }, { url: "no id" }],
        });
        await listing("lst_1", "photo-classified", {
          photoId: "ph_1",
          slotId: "s1",
          viewKind: null,
          capturedAt: "2026-12-01T00:00:00Z",
        });
        await listing("lst_2", "photo-classified", { photoId: 1.0, slotId: "s2", altText: { text: "a" } });
        await listing("lst_1", "photo-replaced", { replacedPhotoId: "ph_2", photo: { photoId: "ph_3", sortOrder: 2 } });
        await listing("lst_2", "photo-removed", {});
        await listing("lst_1", "photos-reordered", { orderedPhotoIds: ["ph_3", "ph_1", 7, "ph_3"] });
        await listing("lst_1", "evidence-requirements-refreshed", {
          evidenceRequirements: { evaluatedAt: "2026-12-02T00:00:00Z", required: ["front"] },
        });
        await listing("lst_2", "evidence-requirements-refreshed", { evidenceRequirements: { required: [] } });
        await listing("lst_3", "evidence-requirements-refreshed", {});
        await listing("lst_1", "price-updated", { priceAmount: "11.00", priceCurrencyCode: "EUR" });
        await listing("lst_2", "quantity-cap-updated", { quantityCap: 2 });
        await availability("acc_t", "disabled");
        await listing("lst_1", "published");
        await listing("lst_2", "published");
        await listing("lst_3", "published");
        await availability("acc_s", "disabled");
        await availability("acc_s", "enabled");
        await listing("lst_2", "paused");
        await listing("lst_none", "withdrawn");
        await capacity("acc_s", "reached");
        await capacity("acc_s", "reached");
        await capacity("acc_t", "cleared");
        note("a", await probe());
        await ts();
        await parity();
        const { options } = await rows(native);
        expect(
          options.map((o) => [
            o.listing_id,
            o.status,
            o.price_amount,
            o.supply_total_quantity,
            o.active_held_quantity,
            o.at_capacity,
          ]),
        ).toEqual([
          ["lst_1", "active", "11.00", 5, 0, true],
          ["lst_2", "paused", "3.00", null, null, true],
          ["lst_3", "seller-unavailable", "12.50", 4, 2, false],
        ]);
        console.info("a: listings, photos, availability and capacity");

        // Product Measures, now that the options exist: a resolved item, a
        // two-part publication completed, and a part left staged.
        await measures("cat_a", "resolved", {
          catalogItemId: "cat_a",
          products: [measure("cat_a", "prd_1"), measure("cat_a", "prd_9", { unitWeightOunces: 1e21 })],
        });
        const parts = [
          [measure("cat_b", "prd_b2")],
          [measure("cat_b", "prd_b1", { physicalFlags: ["slab", "metal"] })],
        ];
        for (const [partIndex, products] of parts.entries())
          await measures("cat_b", "publication-part-recorded", { catalogItemId: "cat_b", partIndex, products });
        await measures("cat_b", "publication-completed", {
          catalogItemId: "cat_b",
          partCount: 2,
          productCount: 2,
          productsDigest: await digestProductMeasures(parts.flat()),
        });
        await measures("cat_p", "publication-part-recorded", {
          catalogItemId: "cat_p",
          partIndex: 0,
          products: [measure("cat_p", "prd_p")],
        });
        note("b", await probe());
        await ts();
        await parity();
        expect((await rows(native)).options.map((o) => [o.listing_id, o.product_measure_snapshot !== null])).toEqual([
          ["lst_1", true],
          ["lst_2", true],
          ["lst_3", false],
        ]);
        expect((await rows(native)).parts).toHaveLength(1);
        console.info("b: Product Measures staged, assembled and replaced");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await measures("cat_a", "resolved", { catalogItemId: "cat_a", products: [measure("cat_a", "prd_2")] });
        await listing("lst_2", "price-updated", { priceAmount: "4.00" });
        await capacity("acc_s", "cleared");
        note("c-incumbent", String((await ts(native, control, "options-incumbent")).processed));
        // The incumbent's own target takes the same batches: within one pass it
        // applies Catalog, Marketplace then Ordering, whatever their recorded order.
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "options-incumbent",
          "options-incumbent",
          "options-incumbent",
        ]);
        await measures("cat_b", "resolved", { catalogItemId: "cat_b", products: {} });
        await listing("lst_1", "quantity-cap-updated", { quantityCap: 1 });
        await capacity("acc_t", "reached");
        note("c-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "options-native",
          "options-native",
          "options-native",
        ]);
        await ts();
        await parity();
        console.info("c: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step clear the
        // staged measure parts, truncate the group's tables and replay all three
        // subscriptions to the incumbent's rows and parts, then settle revision 3,
        // as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[2]]);
        note("x-steps", await recoverUntilSettled(probe));
        note("x-incumbent", await incumbentSync());
        await parity();
        note("x-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("x-current", await probe({ step: "recover" }));
        note("x-after", await probe());
        console.info("x: one member's lost marker truncates and replays the whole group to the incumbent's rows");

        // An operator's rebuild truncates and replays even a current group, as the
        // incumbent's rebuild does.
        note("y-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "options-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("y-after", await probe());
        console.info("y: an operator rebuild truncates and replays all three subscriptions");

        // An object bound as text, a stored loose photo an edit matches, and
        // an array bound into a text compare: the incumbent applies them; the
        // native group stalls without writing until a handback applies them.
        await listing("lst_o", "created", created("lst_o", { listingId: { b: 1, ab: 2 } }));
        note("d-object", await probe());
        note("d-object-incumbent", String((await ts(native, control, "options-incumbent")).processed));
        await ts();
        await listing("lst_2", "photos-added", { evidence: ["loose", { photoId: "p" }] });
        await listing("lst_2", "photo-removed", {});
        note("d-spread", await probe());
        note("d-spread-incumbent", String((await ts(native, control, "options-incumbent")).processed));
        await ts();
        await capacity(["acc_s"], "reached");
        note("d-array", await probe());
        note("d-array-incumbent", String((await ts(native, control, "options-incumbent")).processed));
        await ts();
        note("d-resume", await probe());
        await ts();
        await parity();
        console.info("d: unported binds and spreads stall the native group; the incumbent applies them on handback");

        // Throws in the incumbent and PostgreSQL rejections quarantine the same
        // streams on both sides, deferring a stream's later facts; the blocked
        // order halts the later Ordering member in that pass.
        await append("marketplace", "marketplace.listings-lst_1", "marketplace.listing.photo-removed", {
          photoId: "x",
        });
        await listing("lst_1", "photos-reordered", { orderedPhotoIds: "ph_1" });
        await listing("lst_1", "price-updated", { priceAmount: "9.00" });
        await listing("lst_3", "photos-added", { evidence: [{ photoId: "a" }, null] });
        await listing("lst_3", "photo-classified", { photoId: "a", slotId: "s" });
        await listing("lst_bad", "created", created("lst_bad", { priceAmount: "abc" }));
        await capacity("acc_t", "cleared");
        note("e", await probe());
        await ts();
        await parity();
        note("e-resume", await probe());
        await ts();
        await parity();

        // A publication whose digest does not match quarantines its Catalog
        // stream on both; the blocked order halts the later members.
        await measures("cat_c", "publication-part-recorded", {
          catalogItemId: "cat_c",
          partIndex: 0,
          products: [measure("cat_c", "prd_c1")],
        });
        await measures("cat_c", "publication-completed", {
          catalogItemId: "cat_c",
          partCount: 1,
          productCount: 1,
          productsDigest: "0".repeat(64),
        });
        await listing("lst_2", "price-updated", { priceAmount: "5.00" });
        note("f", await probe());
        await ts();
        await parity();
        note("f-resume", await probe());
        await ts();
        await parity();
        note(
          "f-blocked",
          JSON.stringify(
            (await quarantine(native)).blocked.map((b) => [
              String(b.projection_key).split(":")[1],
              b.stream_id,
              b.deferred_event_count,
            ]),
          ),
        );
        console.info("e, f: throws and rejections quarantine the same streams; blocked orders halt later members");

        // An operator's retry of a blocked stream of the Catalog and Marketplace
        // members re-applies the same fact, which still fails; retry counts
        // match. A stream with nothing blocked, and a checkpoint outside the
        // group, too.
        const blocked = [
          ["catalog.product-measures-cat_c", keys[0]],
          ["marketplace.listing-lst_1", keys[1]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: "marketplace.listing-lst_2", checkpoint: keys[1] }));
        note(
          "r-retry-foreign",
          await probe({ retry: "marketplace.listing-lst_1", checkpoint: "other:marketplace:v2" }),
        );
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "options-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with blocked streams, and binds only the incumbent
        // applies: both truncate and replay, and neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 3 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Catalog, Marketplace then Ordering.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0 0:0:0",
        "a=applied 0:0:0 1022:22:0 2003:3:0",
        "b=applied 5:5:0 1022:0:0 2003:0:0",
        "c-incumbent=3",
        "c-native=applied 7:1:0 1024:1:0 2005:1:0",
        // A lost marker truncates and replays all three members in one step and
        // settles, as the incumbent's sync does; an operator rebuild does the same.
        "x-steps=reset,completed 7:7:0 1024:24:0 2005:5:0",
        "x-incumbent=completed",
        'x-generation={"state":"active","rebuilding":false,"projection_revision":3}',
        "x-current=current",
        "x-after=applied 7:0:0 1024:0:0 2005:0:0",
        "y-steps=reset,completed 7:7:0 1024:24:0 2005:5:0",
        "y-after=applied 7:0:0 1024:0:0 2005:0:0",
        "d-object=page refused",
        "d-object-incumbent=1",
        "d-spread=page refused",
        "d-spread-incumbent=1",
        "d-array=page refused",
        "d-array-incumbent=1",
        "d-resume=applied 7:0:0 1027:0:0 2006:0:0",
        // A Marketplace quarantine halts Ordering, and a Catalog one both later members.
        "e=applied 7:0:0 1033:6:4",
        "e-resume=applied 7:0:0 1033:0:4",
        "f=applied 9:2:1",
        "f-resume=applied 9:0:1",
        'f-blocked=[["catalog","catalog.product-measures-cat_c",0],["marketplace","marketplace.listing-lst_1",1],["marketplace","marketplace.listing-lst_3",0],["marketplace","marketplace.listing-lst_bad",0],["marketplace","marketplace.listings-lst_1",0]]',
        // Retrying a blocked stream on each member re-applies its fact, which still fails.
        "r-retry=still blocked",
        "r-retry=still blocked",
        "r-retry-none=already resolved",
        "r-retry-foreign=retry refused",
        "r-retry-incumbent=still-blocked",
        "r-retry-incumbent=still-blocked",
        // The native replay stops at the unported bind the incumbent applied on
        // handback; the incumbent at its blocked streams.
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'checkout.checkout-marketplace-listing-options-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
