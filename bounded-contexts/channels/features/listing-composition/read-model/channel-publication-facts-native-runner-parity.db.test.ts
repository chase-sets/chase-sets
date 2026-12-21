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
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channelsModule } from "../../../index";

const name = "channel_publication_facts_runner_parity";
// One native crate runs any of the three groups, chosen by the probe's group.
const groups = {
  catalog: {
    projection: "channel-catalog-publication-facts",
    version: 1,
    eventTypes: [
      "catalog.catalog-item.category-assigned",
      "catalog.catalog-item.category-removed",
      "catalog.catalog-item.external-product-reference-linked",
      "catalog.catalog-item.external-product-reference-unlinked",
      "catalog.catalog-item.external-catalog-item-reference-linked",
      "catalog.catalog-item.external-catalog-item-reference-unlinked",
    ],
  },
  inventory: {
    projection: "channel-inventory-publication-facts",
    version: 2,
    eventTypes: [
      "inventory.item.created",
      "inventory.item.adjusted",
      "inventory.hold.placed",
      "inventory.hold.converted",
      "inventory.hold.extended",
      "inventory.hold.released",
      "inventory.hold.expired",
      "inventory.hold.consumed",
      "inventory.channel-stock-allocation.set",
    ],
  },
  marketplace: {
    projection: "channel-marketplace-publication-facts",
    version: 1,
    eventTypes: [
      "marketplace.listing.created",
      "marketplace.listing.price-updated",
      "marketplace.listing.quantity-cap-updated",
      "marketplace.listing.certification-number-set",
      "marketplace.listing.published",
      "marketplace.listing.paused",
      "marketplace.listing.auto-unlisted",
      "marketplace.listing.withdrawn",
      "marketplace.seller-listing-availability.enabled",
      "marketplace.seller-listing-availability.disabled",
    ],
  },
} as const;
type Group = keyof typeof groups;
const groupNames = Object.keys(groups) as Group[];
const key = (g: Group) => `${groups[g].projection}:${g}:v${groups[g].version}`;
const leaseName = (g: Group) => "projection-group:channels." + groups[g].projection;
const roles = ["channel_facts_source_reader", "channel_facts_target_writer", "channel_facts_lease_writer"] as const;
const schemas = [
  "channel_facts_events",
  "channel_facts_native",
  "channel_facts_control",
  "channel_facts_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CHANNEL_PUBLICATION_FACTS_RUNNER_URL,
    marker = process.env.CHANNEL_PUBLICATION_FACTS_RUNNER_MARKER,
    binary = process.env.CHANNEL_PUBLICATION_FACTS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNEL_PUBLICATION_FACTS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channel_publication_facts_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channel_publication_facts_runner_parity$/u.test(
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
    throw new Error("invalid channel publication facts runner fixture");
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
          [name, "channel-publication-facts-runner-parity:" + marker, roles, major],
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
  const [source, native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Channels' full schema: the publication facts are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(channelsModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO channel_facts_source_reader",
  );
  // A pass upserts and updates facts; replay-only recovery truncates nothing.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON channels_catalog_item_category_facts,channels_external_product_reference_facts,channels_external_catalog_item_reference_facts,
          channels_inventory_item_facts,channels_inventory_hold_facts,channels_inventory_allocation_facts,
          channels_listing_publication_facts,channels_seller_availability_facts TO channel_facts_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO channel_facts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO channel_facts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO channel_facts_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO channel_facts_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds each Channels facts subscription from its manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(g: Group, target: PgTransactionalPool, source: PgTransactionalPool) {
  const { projection, version, eventTypes } = groups[g];
  // Construction only stores the sale recorder; these projections never call it.
  const services = channelsModule.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: (() => {
      throw new Error("unused sale recorder");
    }) as never,
  });
  const matches = channelsModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "channels." + projection,
    handlerKind: "projection",
    sourceContextName: g,
    subscriptionVersion: version,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers).sort()).toEqual([...eventTypes].sort());
  const runner = createSubscriptionRunner("channels", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key(g), errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const declared = (channelsModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(declared).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "channels",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...channelsModule,
          eventSubscriptions: channelsModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => declared,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(
  g: Group,
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: leaseName(g), ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the channel publication facts lease");
  return result.result;
}
async function token(g: Group, db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName(g)],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(g: Group, db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name=$3 AND subscription_version=$4`,
    [key(g), groups[g].projection, g, groups[g].version],
  );
  return rows[0];
}
// Every column, jsonb and timestamps as the server renders them.
const tables: Record<Group, readonly string[]> = {
  catalog: [
    `SELECT catalog_item_id,category_id,assigned,updated_at::text AS updated_at,catalog_item_stream_version AS version
        FROM channels_catalog_item_category_facts ORDER BY catalog_item_id COLLATE "C",category_id COLLATE "C"`,
    `SELECT provider_key,external_key,catalog_item_id,selected_options::text AS selected_options,selected_option_key,link_state,
        updated_at::text AS updated_at,reference_stream_version AS version
        FROM channels_external_product_reference_facts ORDER BY provider_key COLLATE "C",external_key COLLATE "C"`,
    `SELECT provider_key,external_key,catalog_item_id,link_state,updated_at::text AS updated_at,reference_stream_version AS version
        FROM channels_external_catalog_item_reference_facts ORDER BY provider_key COLLATE "C",external_key COLLATE "C"`,
  ],
  inventory: [
    `SELECT item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at::text AS updated_at,item_stream_version AS version
        FROM channels_inventory_item_facts ORDER BY item_id COLLATE "C"`,
    `SELECT hold_id,item_id,quantity,status,updated_at::text AS updated_at,hold_stream_version AS version
        FROM channels_inventory_hold_facts ORDER BY hold_id COLLATE "C"`,
    `SELECT item_id,account_id,mode,partitions::text AS partitions,updated_at::text AS updated_at,allocation_stream_version AS version
        FROM channels_inventory_allocation_facts ORDER BY item_id COLLATE "C"`,
  ],
  marketplace: [
    `SELECT listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
        selected_options::text AS selected_options,selected_option_key,listing_status,pause_reason,item_title,item_subtitle,
        product_summary,graded_card::text AS graded_card,updated_at::text AS updated_at,listing_stream_version AS version
        FROM channels_listing_publication_facts ORDER BY listing_id COLLATE "C"`,
    `SELECT account_id,status,reason_category,available_again_at::text AS available_again_at,updated_at::text AS updated_at,
        availability_stream_version AS version
        FROM channels_seller_availability_facts ORDER BY account_id COLLATE "C"`,
  ],
};
async function rows(g: Group, db: PgQueryable) {
  const found: Record<string, unknown>[][] = [];
  for (const sql of tables[g]) found.push((await db.query<Record<string, unknown>>(sql)).rows);
  return found;
}
async function ledger(g: Group, db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications WHERE projection_key=$1 ORDER BY global_position",
      [key(g)],
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent its handler's or PostgreSQL's message.
async function quarantineDetail(g: Group, db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [key(g)],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [key(g)],
      )
    ).rows,
  };
}

async function generation(g: Group, db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [groups[g].projection],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };
type Probe = (g: Group, input?: ProbeInput) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channel-facts-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control] = roles.map((role, i) => {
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
      const probe: Probe = async (group, input = {}) => {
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
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, group, ...input }));
        if (!(await done)) throw new Error("channel publication facts runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      for (const g of groupNames) expect(await probe(g)).toBe("pass refused");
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
  "replays stored Catalog, Inventory and Marketplace facts into Channels natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing channel publication facts fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_channel_facts_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      // Every fact of the three sources shares one event store here, so each
      // group's page also passes over the others' types.
      async function append(streamId: string, type: string, payload: Record<string, unknown>) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const catalog = (id: string, type: string, payload: Record<string, unknown>) =>
        append("catalog.item-" + id, "catalog.catalog-item." + type, payload);
      const item = (id: string, type: string, payload: Record<string, unknown>) =>
        append("inventory.item-" + id, "inventory.item." + type, { itemId: id, ...payload });
      const hold = (id: string, type: string, payload: Record<string, unknown> = {}) =>
        append("inventory.hold-" + id, "inventory.hold." + type, { holdId: id, ...payload });
      const allocation = (id: string, payload: Record<string, unknown>) =>
        append("inventory.channel-stock-allocation-" + id, "inventory.channel-stock-allocation.set", {
          inventoryItemId: id,
          accountId: "acc_1",
          ...payload,
        });
      const listing = (id: string, type: string, payload: Record<string, unknown> = {}) =>
        append("marketplace.listing-" + id, "marketplace.listing." + type, payload);
      const created = (id: string, payload: Record<string, unknown> = {}) =>
        listing(id, "created", {
          listingId: id,
          accountId: "acc_1",
          inventoryItemId: "itm_" + id,
          catalogItemId: "cat_" + id,
          priceAmount: "4.50",
          priceCurrencyCode: "USD",
          quantityCap: 3,
          selectedOptions: [],
          ...payload,
        });
      const availability = (account: string, type: string, payload: Record<string, unknown> = {}) =>
        append(
          "marketplace.seller-listing-availability-" + account,
          "marketplace.seller-listing-availability." + type,
          {
            accountId: account,
            ...payload,
          },
        );
      const ts = (g: Group, db = inc, c = otherControl) =>
        leased(g, c, "channel-facts-incumbent", (ctx) =>
          incumbent(g, db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const g of groupNames)
        for (const [db, c] of [
          [inc, otherControl],
          [native, control],
        ] as const)
          await leased(g, c, "channel-facts-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(g, db, source).group, ctx),
          );
      async function parity() {
        for (const g of groupNames) {
          expect(await rows(g, native)).toEqual(await rows(g, inc));
          expect(await ledger(g, native)).toEqual(await ledger(g, inc));
          expect(await quarantineDetail(g, native)).toEqual(await quarantineDetail(g, inc));
        }
      }
      const receipts: Record<Group, string[]> = { catalog: [], inventory: [], marketplace: [] };
      const note = (g: Group, label: string, receipt: string) => {
        receipts[g].push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: Probe, g: Group, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe(g, { step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async (g: Group) => {
        let settled = "completed";
        await leased(g, otherControl, "channel-facts-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(g, inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      const loseMarker = async (g: Group) => {
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key(g)]);
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        for (const g of groupNames) note(g, "empty", await probe(g));
        // Catalog: categories assigned and removed; a product reference whose
        // options are padded, unordered, beyond ASCII, blank or not options at
        // all; an unlink, which keeps the options, and a relink without any;
        // the same reference on another item's younger stream, which the
        // version guard refuses; a number provider key; a catalog reference.
        await catalog("cat_1", "category-assigned", { categoryId: "singles" });
        await catalog("cat_1", "category-assigned", { categoryId: "graded" });
        await catalog("cat_1", "category-removed", { categoryId: "singles" });
        await catalog("cat_1", "category-removed", { categoryId: "never-assigned" });
        await catalog("cat_1", "external-product-reference-linked", {
          providerKey: "tcgplayer",
          externalKey: "100",
          selectedOptions: [
            { dimensionId: " \ufefffinish ", optionId: "foil\u00a0" },
            { dimensionId: "\u{1f600}", optionId: "z" },
            { dimensionId: "\uff61", optionId: "y" },
            { dimensionId: "condition", optionId: "nm", extra: 1 },
            { dimensionId: "condition", optionId: "lp" },
            { dimensionId: "  ", optionId: "blank" },
            { dimensionId: 7, optionId: "number" },
            "text",
            ["array"],
          ],
        });
        await catalog("cat_1", "external-product-reference-linked", { providerKey: "tcgplayer", externalKey: "101" });
        await catalog("cat_1", "external-product-reference-unlinked", {
          providerKey: "tcgplayer",
          externalKey: "100",
          selectedOptions: [null],
        });
        await catalog("cat_1", "external-product-reference-linked", {
          providerKey: 12,
          externalKey: "102",
          selectedOptions: { dimensionId: "a", optionId: "b" },
        });
        await catalog("cat_2", "external-product-reference-linked", {
          providerKey: "tcgplayer",
          externalKey: "100",
          selectedOptions: [],
        });
        await catalog("cat_1", "external-catalog-item-reference-linked", {
          providerKey: "scryfall",
          externalKey: "s1",
        });
        await catalog("cat_1", "external-catalog-item-reference-linked", {
          providerKey: "scryfall",
          externalKey: "s2",
        });
        await catalog("cat_1", "external-catalog-item-reference-unlinked", {
          providerKey: "scryfall",
          externalKey: "s1",
        });
        await catalog("cat_1", "published", {});
        // Inventory: quantities as numbers and text, a change to an unknown
        // item, a second creation, each hold status, an unknown hold, and both
        // allocation modes with nested values.
        await item("itm_1", "created", {
          accountId: "acc_1",
          catalogItemId: "cat_1",
          storageLocationId: "loc_1",
          totalQuantity: 5,
        });
        await item("itm_1", "adjusted", { quantityDelta: -2 });
        await item("itm_1", "adjusted", { quantityDelta: "4" });
        await item("itm_2", "created", { accountId: "acc_1", catalogItemId: "cat_2", totalQuantity: "1" });
        await item("itm_2", "created", {
          accountId: "acc_2",
          catalogItemId: "cat_3",
          storageLocationId: null,
          totalQuantity: 9,
        });
        await item("itm_none", "adjusted", { quantityDelta: 1 });
        for (const status of ["converted", "extended", "released", "expired", "consumed"]) {
          await hold("hld_" + status, "placed", { itemId: "itm_1", quantity: 1 });
          await hold("hld_" + status, status);
        }
        await hold("hld_open", "placed", { itemId: "itm_2", quantity: 2 });
        await hold("hld_none", "released");
        await allocation("itm_1", {
          mode: "partitioned",
          partitions: [{ channel: "ebay", share: 0.1, "\u00e9": [1e21, -0, 1.5e-7, true, null, '\u2028"\\'] }],
        });
        await allocation("itm_1", { mode: "shared-pool", partitions: [] });
        await allocation("itm_2", { mode: "shared-pool", partitions: null });
        // Marketplace: a graded listing through every change, listings whose
        // optional members are other types, a certification number on a
        // listing without a card, an unknown listing, a listing whose stream
        // names the prefix later, and a seller away and back.
        await created("lst_1", {
          selectedOptions: [
            { dimensionId: "grade", optionId: "10" },
            { dimensionId: "company", optionId: "psa" },
          ],
          itemTitle: "Pikachu",
          itemSubtitle: "Base Set",
          productSummary: "PSA 10",
          gradedCard: { gradingCompany: "PSA", grade: "10", certificationNumber: null, scores: [9.5, 10] },
        });
        await listing("lst_1", "published");
        await listing("lst_1", "price-updated", { priceAmount: "5.25", priceCurrencyCode: "CAD" });
        await listing("lst_1", "price-updated", { priceAmount: 6.5, priceCurrencyCode: 7 });
        await listing("lst_1", "quantity-cap-updated", { quantityCap: "8" });
        await listing("lst_1", "certification-number-set", { certificationNumber: "123\u00e9" });
        await listing("lst_1", "paused", { reason: "vacation" });
        await created("lst_2", { priceAmount: null, priceCurrencyCode: undefined, itemTitle: 5, gradedCard: [] });
        await listing("lst_2", "paused", { reason: 5 });
        await created("lst_3", { selectedOptions: undefined, gradedCard: "PSA 10" });
        await listing("lst_3", "certification-number-set", { certificationNumber: "9" });
        await listing("lst_3", "auto-unlisted");
        await created("lst_4", { gradedCard: false });
        await listing("lst_4", "withdrawn");
        await listing("lst_none", "published");
        await created("lst_5");
        await append("other.marketplace.listing-lst_5", "marketplace.listing.published", {});
        await created("other.lst_5");
        await append("other.marketplace.listing-lst_5", "marketplace.listing.published", {});
        await availability("acc_1", "disabled", {
          reasonCategory: "vacation",
          availableAgainAt: "2026-12-31T00:00:00.000Z",
        });
        await availability("acc_2", "disabled", { reasonCategory: 3, availableAgainAt: null });
        await availability("acc_1", "enabled", { reasonCategory: "vacation" });
        for (const g of groupNames) {
          note(g, "a", await probe(g));
          await ts(g);
        }
        await parity();
        const reference = (await rows("catalog", native))[1]!.find((r) => r.external_key === "100");
        expect(reference).toMatchObject({
          catalog_item_id: "cat_1",
          link_state: "unlinked",
          selected_option_key: "condition:lp|condition:nm|finish:foil|\uff61:y|\u{1f600}:z",
        });
        expect((await rows("inventory", native))[0]!.map((r) => [r.item_id, r.account_id, r.total_quantity])).toEqual([
          ["itm_1", "acc_1", 7],
          ["itm_2", "acc_2", 9],
        ]);
        expect(
          (await rows("marketplace", native))[0]!.map((r) => [r.listing_id, r.listing_status, r.price_amount]),
        ).toEqual([
          ["lst_1", "paused", "6.5"],
          ["lst_2", "paused", null],
          ["lst_3", "auto-unlisted", "4.50"],
          ["lst_4", "withdrawn", "4.50"],
          ["lst_5", "draft", "4.50"],
          ["other.lst_5", "active", "4.50"],
        ]);
        console.info("a: every fact type, guards, options, bound types and filters");

        // Hand each leased checkpoint to the incumbent on the native target and back.
        await catalog("cat_3", "category-assigned", { categoryId: "sealed" });
        await item("itm_1", "adjusted", { quantityDelta: 1 });
        await listing("lst_1", "published");
        for (const g of groupNames) {
          const before = await token(g, control);
          note(g, "b-incumbent", String((await ts(g, native, control)).processed));
          expect(BigInt((await token(g, control))!)).toBeGreaterThan(BigInt(before!));
          expect(await checkpoint(g, native)).toMatchObject({ owner: "channel-facts-incumbent" });
        }
        await catalog("cat_3", "category-removed", { categoryId: "sealed" });
        await item("itm_1", "adjusted", { quantityDelta: 1 });
        await listing("lst_1", "withdrawn");
        for (const g of groupNames) {
          const handedBack = await token(g, control);
          note(g, "b-native", await probe(g));
          expect(BigInt((await token(g, control))!)).toBeGreaterThan(BigInt(handedBack!));
          expect(await checkpoint(g, native)).toMatchObject({ owner: "channel-facts-native" });
          await ts(g);
        }
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table, and the version guards keep each
        // row, so no quantity is added twice) and settle revision 1, as the
        // incumbent's own sync does on its target. Then an operator's rebuild
        // replays even a current group.
        for (const g of groupNames) {
          const kept = await rows(g, native);
          await loseMarker(g);
          note(g, "f-steps", await recoverUntilSettled(probe, g));
          note(g, "f-incumbent", await incumbentSync(g));
          expect(await rows(g, native)).toEqual(kept);
          note(g, "f-generation", JSON.stringify(await generation(g, native)));
          expect(await generation(g, native)).toEqual(await generation(g, inc));
          note(g, "f-current", await probe(g, { step: "recover" }));
          note(g, "f-after", await probe(g));
          note(g, "g-steps", await recoverUntilSettled(probe, g, await probe(g, { step: "rebuild" })));
          expect(await rows(g, native)).toEqual(kept);
          note(g, "g-after", await probe(g));
        }
        await parity();
        console.info("f, g: replay in place and operator rebuild settle revision 1 over the kept rows");

        // An array or object bound as a scalar: this port stalls without
        // writing, and the incumbent takes the group over and passes the fact.
        const uncoerced = [
          await catalog("cat_1", "category-assigned", { categoryId: ["array", 1] }),
          await item("itm_3", "created", { accountId: { id: 1 }, catalogItemId: "cat_1", totalQuantity: 1 }),
          await listing("lst_1", "price-updated", { priceAmount: ["7"] }),
        ];
        for (const g of groupNames) {
          const kept = await rows(g, native);
          note(g, "s", await probe(g));
          expect(await rows(g, native)).toEqual(kept);
          expect((await quarantineDetail(g, native)).blocked).toEqual([]);
          note(g, "s-incumbent", String((await ts(g, native, control)).processed));
          await ts(g);
        }
        await parity();
        // The replay below would stall on these facts again, so they leave the history.
        await source.query(
          "UPDATE event_store_events SET event_type='fixture.passed' WHERE global_position=ANY($1::bigint[])",
          [uncoerced],
        );
        console.info("s: an uncoerced bind stalls the group, and the incumbent takes over");

        // The handlers' throws (a Catalog fact on another stream, a null
        // selection, an empty certification number) and PostgreSQL's
        // rejections, each on its own stream and one deferring a later valid
        // fact, while other streams keep moving.
        await append("catalog.product-q1", "catalog.catalog-item.category-assigned", { categoryId: "singles" });
        await catalog("q2", "external-product-reference-linked", {
          providerKey: "tcgplayer",
          externalKey: "q2",
          selectedOptions: [null],
        });
        await catalog("q3", "category-assigned", {});
        await catalog("q3", "category-assigned", { categoryId: "singles" });
        await catalog("cat_4", "category-assigned", { categoryId: "singles" });
        await item("q1", "created", { accountId: "acc_1", catalogItemId: "cat_1", totalQuantity: 1.5 });
        await item("q1", "adjusted", { quantityDelta: 1 });
        await allocation("q2", { mode: "exclusive", partitions: [] });
        await allocation("q3", { mode: "shared-pool" });
        await item("itm_4", "created", { accountId: "acc_1", catalogItemId: "cat_4", totalQuantity: 1 });
        await listing("q1", "certification-number-set", { certificationNumber: "" });
        await listing("q1", "published");
        await created("q2", { quantityCap: null });
        await availability("q3", "disabled", { availableAgainAt: "soon" });
        await created("lst_6");
        const retried = {
          catalog: "catalog.item-q2",
          inventory: "inventory.channel-stock-allocation-q2",
          marketplace: "marketplace.listing-q2",
        };
        for (const g of groupNames) {
          note(g, "d", await probe(g));
          await ts(g);
        }
        await parity();
        for (const g of groupNames) {
          const { blocked } = await quarantineDetail(g, native);
          note(g, "d-blocked", JSON.stringify(blocked.map((b) => [b.stream_id, b.deferred_event_count])));
          // An operator's retry on each side re-applies the same fact, which
          // still fails; retry counts match too.
          note(g, "d-retry", await probe(g, { retry: retried[g] }));
          note(g, "d-retry-none", await probe(g, { retry: "none-blocked" }));
          const onIncumbent = await leased(g, otherControl, "channel-facts-incumbent", (ctx) =>
            incumbent(g, inc, source).runner.retryBlockedStream(retried[g], ctx),
          );
          note(g, "d-retry-incumbent", String(onIncumbent.state));
        }
        await parity();
        console.info("d: throws and PostgreSQL's rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const g of groupNames) {
          await loseMarker(g);
          note(g, "e-steps", await recoverUntilSettled(probe, g));
          note(g, "e-incumbent", await incumbentSync(g));
          note(g, "e-generation", JSON.stringify(await generation(g, native)));
          expect(await generation(g, native)).toEqual(await generation(g, inc));
        }
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual({
        catalog: [
          "empty=applied 0 0",
          "a=applied 56 12",
          "b-incumbent=1",
          "b-native=applied 62 1",
          "f-steps=reset,completed",
          "f-incumbent=completed",
          'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
          "f-current=current",
          "f-after=applied 62 0",
          "g-steps=reset,completed",
          "g-after=applied 62 0",
          "s=page refused",
          "s-incumbent=1",
          "d=applied 80 5",
          'd-blocked=[["catalog.item-q2",0],["catalog.item-q3",1],["catalog.product-q1",0]]',
          "d-retry=still blocked",
          "d-retry-none=already resolved",
          "d-retry-incumbent=still-blocked",
          "e-steps=reset,recovery stalled",
          "e-incumbent=Projection group 'channels.channel-catalog-publication-facts' cannot complete rebuild with blocked streams.",
          'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        ],
        inventory: [
          "empty=applied 0 0",
          "a=applied 56 21",
          "b-incumbent=1",
          "b-native=applied 62 1",
          "f-steps=reset,completed",
          "f-incumbent=completed",
          'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
          "f-current=current",
          "f-after=applied 62 0",
          "g-steps=reset,completed",
          "g-after=applied 62 0",
          "s=page refused",
          "s-incumbent=1",
          "d=applied 80 5",
          'd-blocked=[["inventory.channel-stock-allocation-q2",0],["inventory.channel-stock-allocation-q3",0],["inventory.item-q1",1]]',
          "d-retry=still blocked",
          "d-retry-none=already resolved",
          "d-retry-incumbent=still-blocked",
          "e-steps=reset,recovery stalled",
          "e-incumbent=Projection group 'channels.channel-inventory-publication-facts' cannot complete rebuild with blocked streams.",
          'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        ],
        marketplace: [
          "empty=applied 0 0",
          "a=applied 56 22",
          "b-incumbent=1",
          "b-native=applied 62 1",
          "f-steps=reset,completed",
          "f-incumbent=completed",
          'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
          "f-current=current",
          "f-after=applied 62 0",
          "g-steps=reset,completed",
          "g-after=applied 62 0",
          "s=page refused",
          "s-incumbent=1",
          "d=applied 80 5",
          'd-blocked=[["marketplace.listing-q1",1],["marketplace.listing-q2",0],["marketplace.seller-listing-availability-q3",0]]',
          "d-retry=still blocked",
          "d-retry-none=already resolved",
          "d-retry-incumbent=still-blocked",
          "e-steps=reset,recovery stalled",
          "e-incumbent=Projection group 'channels.channel-marketplace-publication-facts' cannot complete rebuild with blocked streams.",
          'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        ],
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
