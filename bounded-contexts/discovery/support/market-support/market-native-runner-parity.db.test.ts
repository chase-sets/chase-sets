import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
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
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as discovery } from "../../index";
import { fixtureCaPath } from "../../features/search/read-model/native-suggestion-probe.test-support";
import {
  discoveryGoogleShoppingSchemaMigrations,
  discoveryGoogleShoppingSchemaSql,
} from "../../features/google-shopping-operations/api/schema";
import {
  discoveryItemDetailSchemaMigrations,
  discoveryItemDetailSchemaSql,
} from "../../features/item-detail/read-model/schema";
import { discoverySlugSchemaSql } from "../runtime-support/slug-schema";
import { discoveryMarketSchemaMigrations, discoveryMarketSchemaSql } from "./schema";

const name = "market_runner_parity";
const projection = "discovery-market-projection";
const sourcesInOrder = ["identity", "catalog", "inventory", "checkout", "marketplace", "ordering"] as const;
const keys = [
  projection + ":identity:v2",
  projection + ":catalog:v2",
  projection + ":inventory:v1",
  projection + ":checkout:v1",
  projection + ":marketplace:v3",
  projection + ":ordering:v1",
];
const leaseName = "projection-group:discovery." + projection;
const roles = ["market_source_reader", "market_target_writer", "market_lease_writer"] as const;
const schemas = ["market_events", "market_native", "market_control", "market_incumbent", "incumbent_control"] as const;
// Every table the incumbent's handlers and their feed row, slug and staging
// helpers write.
const written = [
  "discovery_market_accounts",
  "discovery_market_listings",
  "discovery_market_supply_locations",
  "discovery_market_supply_items",
  "discovery_market_supply_holds",
  "discovery_market_account_reviews",
  "discovery_offer_demand_matches",
  "discovery_item_detail_sell_list_lines",
  "discovery_google_shopping_feed_rows",
  "discovery_google_shopping_incremental_sync_requests",
  "discovery_slug_redirects",
  "event_projection_measure_publication_parts",
] as const;
// Only the market signal columns of the search index, which this group
// refreshes and never creates; the search projection owns the rest.
const searchItemsFixtureSql = `CREATE TABLE discovery_search_items (
  catalog_item_id text PRIMARY KEY,
  lowest_price_amount numeric NULL,
  lowest_price_currency_code text NULL,
  visible_quantity integer NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

function configuration() {
  const url = process.env.DISCOVERY_MARKET_RUNNER_URL,
    marker = process.env.DISCOVERY_MARKET_RUNNER_MARKER,
    binary = process.env.DISCOVERY_MARKET_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_MARKET_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/market_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/market_runner_parity$/u.test(url)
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
    throw new Error("invalid market runner fixture");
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
          [name, "market-runner-parity:" + marker, roles, major],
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
  const schemaSql = [
    discoveryMarketSchemaSql,
    discoveryItemDetailSchemaSql,
    discoveryGoogleShoppingSchemaSql,
    discoverySlugSchemaSql,
  ].join("\n");
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql({ schemaSql }));
    for (const migration of [
      ...discoveryMarketSchemaMigrations,
      ...discoveryItemDetailSchemaMigrations,
      ...discoveryGoogleShoppingSchemaMigrations,
    ])
      for (const statement of migration.statements) await target.query(statement);
    await target.query(searchItemsFixtureSql);
    await target.query(realtimeOutboxSchemaSql);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO market_source_reader",
  );
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${written.join(",")} TO market_target_writer;
        GRANT SELECT ON discovery_item_detail_pages,discovery_buyer_offer_standing TO market_target_writer;
        GRANT SELECT,UPDATE ON discovery_search_items TO market_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO market_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO market_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO market_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO market_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO market_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO market_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(target), {});
  const matches = discovery.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  // Declared in manifest file order; the group runs them in each one's manifest order.
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual([...sourcesInOrder].sort());
  const runners = matches.map((s) => createSubscriptionRunner("discovery", target, source, s));
  const groups = discovery.buildProjectionGroups(services).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "discovery",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...discovery,
          eventSubscriptions: discovery.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ projectionRevision: 2 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the market lease");
  return result.result;
}
async function checkpoints(db: PgQueryable) {
  return (
    await db.query<{ checkpoint_key: string; pos: string; owner: string | null }>(
      `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
      [projection],
    )
  ).rows;
}
// The feed row helper stamps these with the server clock (now()), not the
// fact's time, so each pass writes its own; every other column is compared.
const clockColumns: Partial<Record<string, readonly string[]>> = {
  discovery_google_shopping_feed_rows: ["created_at", "updated_at"],
  discovery_google_shopping_incremental_sync_requests: ["updated_at"],
};
// Every row of every written table, as jsonb in a stable order.
async function rows(db: PgQueryable) {
  const tables: Record<string, unknown[]> = {};
  for (const table of [...written, "discovery_search_items"]) {
    const row = ["to_jsonb(t)", ...(clockColumns[table] ?? []).map((c) => `'${c}'`)].join(" - ");
    tables[table] = (
      await db.query<{ row: unknown }>(`SELECT ${row} AS row FROM ${table} t ORDER BY (${row})::text COLLATE "C"`)
    ).rows.map((r) => r.row);
  }
  return tables;
}
// Outbox rows by their identity, not their sequence-assigned id. The payload
// text is compared as jsonb text (exact digits, normalized key order) and by
// its byte count: key order may differ.
async function outbox(db: PgQueryable) {
  return (
    await db.query(
      `SELECT o.source_global_position::text AS position,o.projection_name,o.patch_key,o.topics,
        o.payload_json::jsonb AS payload,o.payload_json::jsonb::text AS payload_text,o.payload_kind,o.payload_context,o.payload_projection,o.payload_bytes,
        octet_length(o.payload_json) AS stored_bytes,o.recorded_at::text AS recorded_at,o.expires_at::text AS expires_at,
        ARRAY(SELECT t.topic FROM realtime_projection_outbox_topics t WHERE t.outbox_id=o.outbox_id ORDER BY t.topic) AS topic_rows
        FROM realtime_projection_outbox o ORDER BY o.source_global_position,o.patch_key`,
    )
  ).rows;
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT h.topic,o.source_global_position::text AS position,o.patch_key,h.updated_at::text AS updated_at
        FROM realtime_projection_topic_heads h JOIN realtime_projection_outbox o ON o.outbox_id=h.outbox_id ORDER BY h.topic`,
    )
  ).rows;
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

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };
type Probe = (indexing?: boolean, input?: ProbeInput) => Promise<string>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "market-runner-"));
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
      const probe: Probe = async (indexing = true, input = {}) => {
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
          if (result.length > 256) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, indexing, ...input }));
        if (!(await done)) throw new Error("market runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 192) throw new Error("invalid runner receipt");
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

// Stored history can still carry the legacy product kind flags (raw-card,
// slab, sealed) that both projections keep readable, so fixtures accept them.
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

const config = configuration();
it.skipIf(!config)(
  "replays all six stored subscriptions of the Discovery market group natively with the incumbent's rows, realtime outbox, wake hints, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing market runner fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    const wakes: string[] = [];
    // A drain commits its own sentinel after the work it drains; PostgreSQL
    // delivers notifications in commit order, so every earlier hint has
    // arrived once the sentinel does.
    let drained = 0;
    let pending: { id: string; resolve: () => void } | undefined;
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      listener.on("notification", (message) => {
        // emittedAt is the emitting clock; identical payloads in one transaction
        // are delivered once, so only the distinct hints are comparable.
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as { emittedAt: unknown };
        if ("drainSentinel" in rest) {
          if (pending && rest.drainSentinel === pending.id) pending.resolve();
          return;
        }
        wakes.push(typeof emittedAt === "string" ? JSON.stringify({ channel: message.channel, ...rest }) : "invalid");
      });
      await listener.query("LISTEN realtime_projection_patch");
      const drainWakes = async () => {
        const id = `drain-${++drained}`;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify('realtime_projection_patch', $1)", [
          JSON.stringify({ drainSentinel: id }),
        ]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error(`wake drain ${id} timed out`)), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        pending = undefined;
        return [...new Set(wakes.splice(0))].sort();
      };
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_market_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function append(streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const ts = (db = inc, c = otherControl, owner = "market-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, source)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "market-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source), ctx));

      // The same item pages and search index on both targets, so feed rows
      // and market signals have items to refresh.
      for (const db of [native, inc]) {
        await db.query(`INSERT INTO discovery_item_detail_pages(catalog_item_id,title,subtitle,description,status,image_urls,product_asset_sets,image_fallback,product_schema) VALUES
          ('cat_a','Charizard','4/102','Fire-type Pok\u00e9mon','published','["https://images.chasesets.com/charizard.jpg"]','[]',NULL,
            '{"productForm":"single","dimensions":[{"dimensionId":"condition","dimensionName":"Condition"}]}'),
          ('cat_b','Booster Box',NULL,'Sealed','published','["https://images.chasesets.com/box.jpg"]','[]',NULL,NULL)`);
        await db.query(`INSERT INTO discovery_search_items(catalog_item_id,updated_at) VALUES
          ('cat_a',timestamptz '2026-01-01 00:00:00+00'),('cat_b',timestamptz '2026-01-01 00:00:00+00')`);
      }
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await outbox(native)).toEqual(await outbox(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        for (const row of await outbox(native)) expect(row.payload_bytes).toBe(row.stored_bytes);
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const listingCreated = (listing: string, extra: JsonObject = {}): JsonObject => ({
        listingId: listing,
        accountId: "acc_s",
        inventoryItemId: "inv_1",
        catalogItemId: "cat_a",
        productId: "prd_1",
        itemTitle: "Charizard",
        itemSubtitle: "4/102",
        selectedOptions: [
          { dimensionId: "condition", optionId: "near-mint", optionCode: "NM", optionLabel: "Near Mint" },
        ],
        productSummary: "Near Mint \u00e9",
        storageLocationName: "Shelf",
        shipFromCode: "78701",
        priceAmount: "51.25",
        priceCurrencyCode: "USD",
        shippingAllowancePercentageBps: 250,
        quantityCap: 3,
        purchaseLimits: { maxUnitsPerOrder: 2, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: 4 },
        ...extra,
      });
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: Probe, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe(true, { step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "market-incumbent", (ctx) => syncProjectionGroup(incumbent(inc, source), ctx)).catch(
          (error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          },
        );
        return settled;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        // One native pass, then the incumbent's on its own target: the same
        // rows and the same distinct wake hints.
        const compare = async (label: string, indexing = true) => {
          if (!indexing) vi.stubEnv("CHASE_SETS_MARKETPLACE_INDEXING", " Off ");
          try {
            note(label, await probe(indexing));
            const nativeWakes = await drainWakes();
            await ts();
            expect(await drainWakes()).toEqual(nativeWakes);
            note(label + "-wakes", String(nativeWakes.length));
          } finally {
            vi.unstubAllEnvs();
          }
          await parity();
        };
        await compare("empty");

        // The booster box's measures, published in two parts.
        const publishBooster = async () => {
          const parts = [
            [measure("cat_b", "prd_b2")],
            [measure("cat_b", "prd_b1", { physicalFlags: ["slab", "metal"] })],
          ];
          for (const [partIndex, products] of parts.entries())
            await append(
              "catalog.product-measures-cat_b",
              "catalog.catalog-item.product-measures-publication-part-recorded",
              { catalogItemId: "cat_b", partIndex, products },
            );
          await append(
            "catalog.product-measures-cat_b",
            "catalog.catalog-item.product-measures-publication-completed",
            {
              catalogItemId: "cat_b",
              partCount: 2,
              productCount: 2,
              productsDigest: await digestProductMeasures(parts.flat()),
            },
          );
        };
        const measureOf = async (listing: string) => {
          const listings = (await rows(native)).discovery_market_listings as {
            listing_id: string;
            product_measure_snapshot: unknown;
          }[];
          return listings.find((r) => r.listing_id === listing)?.product_measure_snapshot;
        };

        // Every member in manifest order in one pass: accounts and a slug
        // change, measures resolved and published in parts, supply, a sell
        // list, listings with and without a measure, an offer, a review
        // and its scoring fact, seller availability and capacity.
        await append("identity.account-acc_s", "identity.account.created", {
          accountId: "acc_s",
          displayName: "Caf\u00e9 Seller",
        });
        await append("identity.account-acc_b", "identity.account.created", {
          accountId: "acc_b",
          displayName: "Buyer",
        });
        await append("identity.account-acc_s", "identity.account.profile-updated", {
          displayName: "Caf\u00e9 Seller Two",
        });
        await append("identity.account-acc_s", "identity.account.badge-assigned", {
          badgeKey: "founder",
          founderNumber: 7,
        });
        await append("catalog.product-measures-cat_a", "catalog.catalog-item.product-measures-resolved", {
          catalogItemId: "cat_a",
          products: [measure("cat_a", "prd_1"), measure("cat_a", "prd_2", { unitWeightOunces: 1e21 })],
        });
        await publishBooster();
        await append("inventory.storage-location-loc_1", "inventory.storage-location.created", {
          storageLocationId: "loc_1",
          accountId: "acc_s",
          name: "Shelf",
          shipFromCode: "78701",
          shipFromAddress: { line1: "1 Main", city: "Austin", region: "TX", postalCode: "78701", country: "US" },
        });
        await append("inventory.item-inv_1", "inventory.item.created", {
          itemId: "inv_1",
          accountId: "acc_s",
          catalogItemId: "cat_a",
          productId: "prd_1",
          selectedOptions: [{ dimensionId: "condition", optionId: "near-mint" }],
          gradedCard: null,
          storageLocationId: "loc_1",
          totalQuantity: 5,
        });
        await append("inventory.item-inv_2", "inventory.item.created", {
          itemId: "inv_2",
          accountId: "acc_s",
          catalogItemId: "cat_b",
          productId: "prd_b1",
          gradedCard: { grader: "PSA", grade: "10" },
          storageLocationId: "loc_1",
          totalQuantity: 1,
        });
        await append("inventory.hold-hold_1", "inventory.hold.placed", {
          holdId: "hold_1",
          itemId: "inv_1",
          quantity: 2,
        });
        await append("inventory.item-inv_1", "inventory.item.adjusted", { itemId: "inv_1", quantityDelta: -1 });
        await append("checkout.sell-list-acc_s", "checkout.sell-list.line-added", {
          sellerAccountId: "acc_s",
          lineId: "line_1",
          lineType: "offer",
          offerId: "off_1",
          catalogItemId: "cat_a",
          productId: "prd_1",
          quantity: 2,
        });
        await append("checkout.sell-list-acc_s", "checkout.sell-list.line-quantity-set", {
          lineId: "line_1",
          quantity: 3,
        });
        await append(
          "marketplace.listing-lst_1",
          "marketplace.listing.created",
          listingCreated("lst_1", { productMeasureSnapshot: measure("cat_a", "prd_1") }),
        );
        await append(
          "marketplace.listing-lst_2",
          "marketplace.listing.created",
          listingCreated("lst_2", {
            inventoryItemId: "inv_2",
            catalogItemId: "cat_b",
            productId: "prd_b1",
            itemTitle: "Booster Box",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            gradedCard: { grader: "PSA", grade: "10" },
            priceAmount: "0.125",
            priceCurrencyCode: null,
          }),
        );
        await append("marketplace.listing-lst_1", "marketplace.listing.price-updated", {
          priceAmount: "49.99",
          priceCurrencyCode: "USD",
        });
        await append("marketplace.offer-off_1", "marketplace.offer.submitted", {
          offerId: "off_1",
          buyerAccountId: "acc_b",
          catalogItemId: "cat_a",
          productId: "prd_1",
          itemTitle: "Charizard",
          itemSubtitle: null,
          selectedOptions: [0.9259338926496359, 12345678901234567890, { b: 1, a: [null, true] }],
          productSummary: null,
          priceAmount: "45.00",
          priceCurrencyCode: "USD",
          quantityRequested: 1,
        });
        await append("marketplace.review-rev_1", "marketplace.review.submitted", {
          reviewId: "rev_1",
          orderId: "ord_1",
          authorAccountId: "acc_b",
          subjectAccountId: "acc_s",
          authorRole: "buyer",
          rating: 5,
          feedback: "Great \u2603",
          submittedAt: "2026-03-01T00:00:00.000Z",
        });
        await append("marketplace.review-scoring-ord_1", "marketplace.review-scoring.disposition-projected.v1", {
          factSchemaVersion: 1,
          orderId: "ord_1",
          policyVersion: "resolution-aware-v1",
          supportFacts: [],
          sourceFactVersions: [{ supportRequestId: "sr_1", sourceStreamVersion: 2, status: "resolved" }],
          buyerToSeller: { scoringDisposition: "context-only", reasonCode: "subject-responsible" },
          sellerToBuyer: { scoringDisposition: "included", reasonCode: "normal-completion" },
          operationalSignal: null,
          projectedAt: "2026-03-02T00:00:00.000Z",
        });
        await append(
          "marketplace.seller-listing-availability_acc_s",
          "marketplace.seller-listing-availability.disabled",
          { accountId: "acc_s", reasonCategory: "vacation", availableAgainOn: "2027-01-05" },
        );
        await append("ordering.seller-capacity-acc_s", "ordering.seller-capacity.reached", { accountId: "acc_s" });
        await compare("a");
        // A listing's measure is the one in its own event, even when its item's were published before.
        expect(await measureOf("lst_1")).toMatchObject({ productId: "prd_1", unitWeightOunces: 0.0625 });
        expect(await measureOf("lst_2")).toBeNull();
        console.info("a: every member in order, measures published in parts, a listing without a measure");

        // Measures re-resolved and published in parts after listings exist, a hold released, the
        // sell list checked out, a withdrawn listing, and availability and
        // capacity restored, with indexing off.
        await append("catalog.product-measures-cat_a", "catalog.catalog-item.product-measures-resolved", {
          catalogItemId: "cat_a",
          products: [measure("cat_a", "prd_1", { unitWeightOunces: 0.5 })],
        });
        await publishBooster();
        await append("inventory.hold-hold_1", "inventory.hold.released", {
          holdId: "hold_1",
          releasedAt: "2026-03-03T00:00:00.000Z",
        });
        await append("checkout.sell-list-acc_s", "checkout.sell-list.checkout-confirmed", {
          sellerAccountId: "acc_s",
          completedLineIds: ["line_1"],
          remainingLineQuantities: [],
        });
        await append("marketplace.listing-lst_2", "marketplace.listing.withdrawn", {});
        await append(
          "marketplace.seller-listing-availability_acc_s",
          "marketplace.seller-listing-availability.enabled",
          { accountId: "acc_s" },
        );
        await append("ordering.seller-capacity-acc_s", "ordering.seller-capacity.cleared", { accountId: "acc_s" });
        await compare("b", false);
        expect(await measureOf("lst_1")).toMatchObject({ productId: "prd_1", unitWeightOunces: 0.5 });
        expect(await measureOf("lst_2")).toMatchObject({ productId: "prd_b1", physicalFlags: ["slab", "metal"] });
        console.info("b: re-resolved measures update listings; indexing off");

        // Every remaining handled type, with listings made active so the
        // buyable upsert, search signals, summaries and active feed rows are
        // compared, and a listing whose snapshot arrives in its payload with
        // keys out of jsonb order.
        const t = (minute: number) => `2026-03-04T00:${String(minute).padStart(2, "0")}:00.000Z`;
        await append("identity.account-acc_s", "identity.account.badge-removed", { badgeKey: "founder" });
        await append("identity.account-acc_x", "identity.account.created", {
          accountId: "acc_x",
          displayName: "Closer",
        });
        await append("identity.account-acc_x", "identity.account.closed", {});
        await append("inventory.storage-location-loc_1", "inventory.storage-location.updated", {
          storageLocationId: "loc_1",
          name: "Shelf B",
          shipFromCode: "78702",
          shipFromAddress: { line1: "2 Main", city: "Austin", region: "TX", postalCode: "78702", country: "US" },
        });
        await append("inventory.storage-location-loc_2", "inventory.storage-location.created", {
          storageLocationId: "loc_2",
          accountId: "acc_s",
          name: "Bin",
          shipFromCode: "78703",
          shipFromAddress: null,
        });
        await append("inventory.storage-location-loc_2", "inventory.storage-location.archived", {
          storageLocationId: "loc_2",
        });
        await append("inventory.hold-hold_2", "inventory.hold.placed", {
          holdId: "hold_2",
          itemId: "inv_1",
          quantity: 1,
        });
        await append("inventory.hold-hold_2", "inventory.hold.extended", { holdId: "hold_2" });
        await append("inventory.hold-hold_2", "inventory.hold.converted", { holdId: "hold_2" });
        await append("inventory.hold-hold_3", "inventory.hold.placed", {
          holdId: "hold_3",
          itemId: "inv_1",
          quantity: 1,
        });
        await append("inventory.hold-hold_3", "inventory.hold.expired", { holdId: "hold_3", expiredAt: t(1) });
        // An order's unit ships: it leaves the total and then its hold.
        await append("inventory.hold-hold_4", "inventory.hold.placed", {
          holdId: "hold_4",
          itemId: "inv_1",
          quantity: 1,
        });
        await append("inventory.item-inv_1", "inventory.item.adjusted", {
          itemId: "inv_1",
          quantityDelta: -1,
          reasonCode: "sale-consumed",
        });
        await append("inventory.hold-hold_4", "inventory.hold.consumed", { holdId: "hold_4", consumedAt: t(1) });
        await append("checkout.sell-list-acc_s", "checkout.sell-list.line-added", {
          sellerAccountId: "acc_s",
          lineId: "line_2",
          lineType: "selected-offer",
          offerId: "off_1",
          catalogItemId: "cat_a",
          productId: "prd_1",
          quantity: 1,
        });
        await append("checkout.sell-list-acc_s", "checkout.sell-list.line-added", {
          sellerAccountId: "acc_s",
          lineId: "line_3",
          lineType: "product",
          offerId: null,
          catalogItemId: "cat_b",
          productId: "prd_b1",
          quantity: 1,
        });
        await append("checkout.sell-list-acc_s", "checkout.sell-list.line-removed", { lineId: "line_3" });
        const snapshot = { productId: "prd_3", z: 1, catalogItemId: "cat_a", unitWeightOunces: 0.1, ab: [true] };
        await append(
          "marketplace.listing-lst_3",
          "marketplace.listing.created",
          listingCreated("lst_3", {
            productId: "prd_3",
            productMeasureSnapshot: snapshot,
            gradedCard: { grader: "BGS", grade: "9.5" },
          }),
        );
        // Measures and a graded card that arrive as JSON text are stored as
        // objects (#12748).
        await append(
          "marketplace.listing-lst_4",
          "marketplace.listing.created",
          listingCreated("lst_4", {
            productId: "prd_3",
            productMeasureSnapshot: JSON.stringify(snapshot),
            gradedCard: JSON.stringify({ grader: "CGC", grade: "8" }),
          }),
        );
        await append("marketplace.listing-lst_3", "marketplace.listing.certification-number-set", {
          certificationNumber: "0012345",
        });
        await append("marketplace.listing-lst_1", "marketplace.listing.published", {});
        await append("marketplace.listing-lst_1", "marketplace.listing.quantity-cap-updated", {
          quantityCap: 2,
          shippingAllowancePercentageBps: 300,
          purchaseLimits: { maxUnitsPerOrder: 1, maxUnitsPerDay: 2, maxUnitsPerCustomerAccount: null },
        });
        await append("marketplace.listing-lst_1", "marketplace.listing.purchase-limits-updated", {
          purchaseLimits: { maxUnitsPerOrder: 2, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: 5 },
        });
        await append("marketplace.listing-lst_1", "marketplace.listing.price-updated", {
          priceAmount: "47.50",
          priceCurrencyCode: "USD",
          shippingAllowancePercentageBps: 125,
        });
        for (const type of ["paused", "auto-unlisted", "operator-unlisted"])
          for (const next of [`marketplace.listing.${type}`, "marketplace.listing.published"])
            await append("marketplace.listing-lst_3", next, {});
        await append("marketplace.offer-off_1", "marketplace.offer.price-updated", {
          offerId: "off_1",
          priceAmount: "46.00",
          priceCurrencyCode: "USD",
        });
        await append("marketplace.offer-off_1", "marketplace.offer.paused", { offerId: "off_1" });
        await append("marketplace.offer-off_1", "marketplace.offer.resumed", { offerId: "off_1" });
        await append("marketplace.offer-off_1", "marketplace.offer.accepted", {
          offerId: "off_1",
          sellerAccountId: "acc_s",
          acceptedAt: t(2),
        });
        await append("marketplace.offer-off_2", "marketplace.offer.submitted", {
          offerId: "off_2",
          buyerAccountId: "acc_b",
          catalogItemId: "cat_b",
          productId: "prd_b1",
          itemTitle: "Booster Box",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          priceAmount: "120.00",
          priceCurrencyCode: "USD",
          quantityRequested: 2,
        });
        await append("marketplace.offer-off_2", "marketplace.offer.withdrawn", { offerId: "off_2" });
        await append("marketplace.review-rev_1", "marketplace.review.updated", {
          reviewId: "rev_1",
          rating: 4,
          feedback: "Good",
          updatedAt: t(3),
        });
        await append("marketplace.review-rev_1", "marketplace.review.revealed", {
          reviewId: "rev_1",
          revealedAt: t(4),
        });
        await append("marketplace.review-rev_1", "marketplace.review.reply-submitted", {
          reviewId: "rev_1",
          replyId: "rep_1",
          feedback: "Thanks",
          submittedAt: t(5),
        });
        await append("marketplace.review-rev_1", "marketplace.review.reply-withdrawn", {
          reviewId: "rev_1",
          withdrawnAt: t(6),
        });
        await append("marketplace.review-rev_1", "marketplace.review.feedback-redacted", {
          reviewId: "rev_1",
          redactedAt: t(7),
        });
        await append("marketplace.review-rev_2", "marketplace.review.submitted", {
          reviewId: "rev_2",
          orderId: "ord_1",
          authorAccountId: "acc_s",
          subjectAccountId: "acc_b",
          authorRole: "seller",
          rating: 3,
          feedback: null,
          submittedAt: t(8),
        });
        const holds = [["buyer-to-seller"], ["buyer-to-seller", "seller-to-buyer"], ["seller-to-buyer"], [], []];
        for (const [index, type] of ["placed", "extended", "reduced", "released", "terminal-recorded"].entries())
          await append("marketplace.review-hold-ord_1", `marketplace.review-hold.${type}`, {
            orderId: "ord_1",
            heldDirections: holds[index]!,
            lifecycleAt: t(10 + index),
          });
        await append("marketplace.review-rev_2", "marketplace.review.withdrawn", {
          reviewId: "rev_2",
          withdrawnAt: t(20),
        });
        await compare("b2");
        const market = await rows(native);
        const active = market.discovery_market_listings.filter(
          (r) => (r as { status: string }).status === "active",
        ) as { listing_id: string; product_measure_snapshot: unknown }[];
        expect(active.map((r) => r.listing_id).sort()).toEqual(["lst_1", "lst_3"]);
        // Payload snapshots, as an object or as JSON text, are stored as the
        // same object, and so is a graded card sent as text.
        const listings = market.discovery_market_listings as {
          listing_id: string;
          product_measure_snapshot: unknown;
          graded_card: unknown;
        }[];
        for (const id of ["lst_3", "lst_4"])
          expect(listings.find((r) => r.listing_id === id)?.product_measure_snapshot).toEqual(snapshot);
        expect(listings.find((r) => r.listing_id === "lst_4")?.graded_card).toEqual({ grader: "CGC", grade: "8" });
        // Parity above would also hold if both sides only removed; pin that
        // b2 reaches the buyable and structurally real upserts and the search
        // signals with a live listing.
        const ops: { op?: unknown; entity?: unknown; id?: unknown }[] = [];
        const collect = (value: unknown): void => {
          if (Array.isArray(value)) value.forEach(collect);
          else if (value && typeof value === "object") {
            if ("op" in value && "entity" in value) ops.push(value as (typeof ops)[number]);
            Object.values(value).forEach(collect);
          }
        };
        for (const row of await outbox(native)) collect(row.payload);
        for (const entity of ["discovery.marketListing", "discovery.publicListingDetail"])
          expect(
            ops.some((o) => o.op === "upsert" && o.entity === entity && o.id === "lst_1"),
            entity,
          ).toBe(true);
        const signal = market.discovery_search_items.find(
          (r) => (r as { catalog_item_id: string }).catalog_item_id === "cat_a",
        ) as { visible_quantity: unknown };
        expect(Number(signal.visible_quantity)).toBeGreaterThan(0);
        console.info("b2: every remaining handled type; active listings and a payload snapshot");

        // Hand the group's leased checkpoints to the incumbent on the native
        // target and back.
        await append("identity.account-acc_b", "identity.account.suspended", {});
        note("c-incumbent", String((await ts(native, control, "market-incumbent")).processed));
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(Array(6).fill("market-incumbent"));
        await append("identity.account-acc_b", "identity.account.reactivated", {});
        await drainWakes();
        await compare("c-native");
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(Array(6).fill("market-native"));
        console.info("c: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step clear the
        // staged measure parts and replay all six subscriptions to the
        // incumbent's rows, outbox and wake hints, then settle revision 2, as the
        // incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[5]]);
        note("x-steps", await recoverUntilSettled(probe));
        const xWakes = await drainWakes();
        note("x-incumbent", await incumbentSync());
        expect(await drainWakes()).toEqual(xWakes);
        note("x-wakes", String(xWakes.length));
        await parity();
        note("x-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("x-current", await probe(true, { step: "recover" }));
        await compare("x-after");
        console.info("x: one member's lost marker replays the whole group to the incumbent's rows");

        // An operator's rebuild replays even a current group, as the incumbent's
        // rebuild does.
        note("y-steps", await recoverUntilSettled(probe, await probe(true, { step: "rebuild" })));
        const yWakes = await drainWakes();
        await leased(otherControl, "market-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, source), ctx));
        expect(await drainWakes()).toEqual(yWakes);
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        await compare("y-after");
        console.info("y: an operator rebuild replays all six subscriptions");

        // A publication whose digest does not match quarantines its Catalog
        // stream on both; the blocked order stops the later orders.
        await append(
          "catalog.product-measures-cat_c",
          "catalog.catalog-item.product-measures-publication-part-recorded",
          {
            catalogItemId: "cat_c",
            partIndex: 0,
            products: [measure("cat_c", "prd_c1")],
          },
        );
        await append("catalog.product-measures-cat_c", "catalog.catalog-item.product-measures-publication-completed", {
          catalogItemId: "cat_c",
          partCount: 1,
          productCount: 1,
          productsDigest: "0".repeat(64),
        });
        await append("marketplace.listing-lst_1", "marketplace.listing.price-updated", { priceAmount: "48.00" });
        await compare("d");
        note(
          "d-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.projection_key, b.stream_id])),
        );
        console.info("d: an invalid publication quarantines Catalog on both and halts the later orders");

        // A display name the incumbent coerces into the slug: the port stalls
        // without writing, the incumbent applies it on handback and the native
        // pass resumes after it.
        const at = await append("identity.account-acc_n", "identity.account.created", {
          accountId: "acc_n",
          displayName: 42,
        });
        note("e-native", await probe());
        expect((await checkpoints(native)).find((c) => c.checkpoint_key === keys[0])?.pos).toBe(String(at - 1));
        note("e-incumbent", String((await ts(native, control, "market-incumbent")).processed));
        // The native resume applies nothing, so the hints are the incumbent's handback.
        const eWakes = await drainWakes();
        note("e-resume", await probe());
        expect(await drainWakes()).toEqual([]);
        await ts();
        expect(await drainWakes()).toEqual(eWakes);
        await parity();
        console.info("e: a payload the port does not decode stalls; the incumbent applies it on handback");

        // An operator's retry of the blocked Catalog stream re-applies the same
        // fact, which still fails; retry counts match. A stream with nothing
        // blocked, and a checkpoint outside the group, too.
        note("r-retry", await probe(true, { retry: "catalog.product-measures-cat_c", checkpoint: keys[1] }));
        note("r-retry-none", await probe(true, { retry: "identity.account-acc_b", checkpoint: keys[0] }));
        note(
          "r-retry-foreign",
          await probe(true, { retry: "catalog.product-measures-cat_c", checkpoint: "other:catalog:v2" }),
        );
        note(
          "r-retry-incumbent",
          (
            await leased(otherControl, "market-incumbent", (ctx) =>
              incumbent(inc, source)
                .subscriptionRunners.find((r) => r.checkpointKey === keys[1])!
                .retryBlockedStream("catalog.product-measures-cat_c", ctx),
            )
          ).state,
        );
        await drainWakes();
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with a blocked stream, and a bind only the incumbent
        // applies: both replay, and neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        await drainWakes();
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 2 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked in manifest
      // order; every member reads the one fixture store.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0",
        "empty-wakes=0",
        "a=applied 23:4:0 23:4:0 23:5:0 23:2:0 23:7:0 23:1:0",
        "a-wakes=5",
        "b=applied 32:0:0 32:4:0 32:1:0 32:1:0 32:2:0 32:1:0",
        "b-wakes=2",
        "b2=applied 80:3:0 80:0:0 80:11:0 80:3:0 80:31:0 80:0:0",
        "b2-wakes=6",
        "c-incumbent=1",
        "c-native=applied 82:1:0 82:0:0 82:0:0 82:0:0 82:0:0 82:0:0",
        "c-native-wakes=1",
        // A lost marker replays all six members in one step and settles, with the
        // incumbent's wake hints, as its sync does; an operator rebuild does the same.
        "x-steps=reset,completed 82:9:0 82:8:0 82:17:0 82:6:0 82:40:0 82:2:0",
        "x-incumbent=completed",
        "x-wakes=7",
        'x-generation={"state":"active","rebuilding":false,"projection_revision":2}',
        "x-current=current",
        "x-after=applied 82:0:0 82:0:0 82:0:0 82:0:0 82:0:0 82:0:0",
        "x-after-wakes=0",
        "y-steps=reset,completed 82:9:0 82:8:0 82:17:0 82:6:0 82:40:0 82:2:0",
        "y-after=applied 82:0:0 82:0:0 82:0:0 82:0:0 82:0:0 82:0:0",
        "y-after-wakes=0",
        // The blocked Catalog order stops every later order.
        "d=applied 85:0:0 85:2:1",
        "d-wakes=0",
        'd-blocked=[["discovery-market-projection:catalog:v2","catalog.product-measures-cat_c"]]',
        // Identity's refused page rolls back the pass; the incumbent applies the
        // fact and the native pass resumes behind the still-blocked Catalog order.
        "e-native=page refused",
        "e-incumbent=1",
        "e-resume=applied 86:0:0 86:0:1",
        // Retrying the blocked Catalog stream re-applies its fact, which still fails.
        "r-retry=still blocked",
        "r-retry-none=already resolved",
        "r-retry-foreign=retry refused",
        "r-retry-incumbent=still-blocked",
        // The native replay stops at the unported bind the incumbent applied on
        // handback; the incumbent at its blocked stream.
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'discovery.discovery-market-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
