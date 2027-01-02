import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as commercialTermsModule } from "@chase-sets/commercial-terms";
import { createCommercialTermsHostResolver } from "@chase-sets/commercial-terms/server";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as identityModule } from "@chase-sets/identity";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY, readIdentityAccounts } from "@chase-sets/identity/server";
import { module as inventoryModule } from "@chase-sets/inventory";
import { createInventoryItemGradedCardAuthority, createInventoryJobRunners } from "@chase-sets/inventory/server";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import {
  bindInventoryDraftListingConsumer,
  readMarketplaceInventoryDraftListingConsumer,
  type InventoryDraftListingConsumer,
} from "@chase-sets/marketplace/server";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";

const name = "inventory_draft_listing_delivery_parity";
/** The worker's lane, and a lease of its own for a second pass at the same time. */
const lanes = ["job:inventory.import-batch-jobs.lane-1", "job:inventory.import-batch-jobs.lane-2"] as const;
/** Every context a delivery reads or writes, and the worker's leases. */
const contexts = ["inventory", "marketplace", "commercial-terms", "identity", "control"] as const;
type Context = (typeof contexts)[number];
const under = (context: Context) => context.replace("-", "_");
const roleOf = (context: Context) => "draft_delivery_" + under(context);
const roles = contexts.map(roleOf);
const channel = "platform_event_store_commits";
const minuteMs = 60_000;

/** One runtime's own copy of everything. */
type Side = Readonly<Record<Context, PgTransactionalPool>>;
type Data = Record<string, unknown>;

function configuration() {
  const url = process.env.DRAFT_LISTING_DELIVERY_RUNNER_URL,
    marker = process.env.DRAFT_LISTING_DELIVERY_RUNNER_MARKER,
    binary = process.env.DRAFT_LISTING_DELIVERY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DRAFT_LISTING_DELIVERY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/inventory_draft_listing_delivery_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/inventory_draft_listing_delivery_parity$/u.test(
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
    throw new Error("invalid draft listing delivery runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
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

// Each context has a pool of its own, as in the worker: an acceptance reads the
// others while its own transaction is open.
async function setup(raw: Side, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw.control, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "inventory-draft-listing-delivery-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const [i, context] of contexts.entries()) {
      for (const side of ["native_", "incumbent_"]) await db.query("CREATE SCHEMA " + side + under(context));
      await db.query(`CREATE ROLE ${roles[i]} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(
        `ALTER ROLE ${roles[i]} IN DATABASE ${name} SET search_path TO native_${under(context)},pg_catalog`,
      );
      await db.query(`GRANT USAGE ON SCHEMA native_${under(context)} TO ${roles[i]}`);
    }
  });
  const [native, inc] = ["native_", "incumbent_"].map((side) => {
    const pool = (context: Context) => schemaPool(raw[context], side + under(context));
    return Object.fromEntries(contexts.map((context) => [context, pool(context)])) as Side;
  }) as [Side, Side];
  // Each context's whole deployed schema, its migrations included.
  for (const side of [native, inc]) {
    await bootstrapContextDatabase(inventoryModule, side.inventory);
    await bootstrapContextDatabase(marketplaceModule, side.marketplace);
    await bootstrapContextDatabase(commercialTermsModule, side["commercial-terms"]);
    await bootstrapContextDatabase(identityModule, side.identity);
    await side.control.query(platformControlPlaneSchemaSql);
  }
  await native.inventory
    .query(`GRANT SELECT,UPDATE ON inventory_import_draft_listing_outbox TO draft_delivery_inventory;
        GRANT SELECT ON event_store_events TO draft_delivery_inventory`);
  await native.marketplace
    .query(`GRANT SELECT ON bounded_context_schema_migrations,marketplace_catalog_items,marketplace_account_pages,platform_policy_documents,platform_policy_document_history,event_configuration_store_identity TO draft_delivery_marketplace;
        GRANT SELECT,INSERT ON marketplace_inventory_draft_receipts,event_store_events TO draft_delivery_marketplace;
        GRANT SELECT,INSERT,UPDATE ON marketplace_supply_items,marketplace_supply_locations,event_store_streams,event_owner_stream_invalidations TO draft_delivery_marketplace;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations,event_request_terminals TO draft_delivery_marketplace;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO draft_delivery_marketplace`);
  await native["commercial-terms"].query(
    "GRANT SELECT ON commercial_terms_account_pages,platform_policy_documents TO draft_delivery_commercial_terms",
  );
  await native.identity.query("GRANT SELECT ON event_store_events TO draft_delivery_identity");
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO draft_delivery_control;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO draft_delivery_control`);
  return { native, inc, passwords };
}

async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

type Accept = InventoryDraftListingConsumer["accept"];
type Pass = Readonly<{ pass: string; logged: unknown }>;
/** The worker's own lane over one runtime's databases. `around` stands between it and Marketplace. */
function incumbentLane(side: Side, lane: number, around: (accept: Accept) => Accept) {
  const pool = (context: Context) => createProjectionAwarePool(side[context]);
  const identity = identityModule.createServices(pool("identity"), {
    capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
  });
  const marketplace = marketplaceModule.createServices(pool("marketplace"), {
    commercialTermsResolver: createCommercialTermsHostResolver(pool("commercial-terms"), true, () =>
      readIdentityAccounts(identity),
    )!,
    inventoryItemGradedCardAuthority: {
      resolve: createInventoryItemGradedCardAuthority(pool("inventory")).resolveInventoryItemGradedCard,
    },
  });
  const consumer = bindInventoryDraftListingConsumer(() => readMarketplaceInventoryDraftListingConsumer(marketplace));
  const inventory = inventoryModule.createServices(pool("inventory"), {
    draftListingDelivery: { accept: around(consumer.accept) },
  });
  const said: unknown[] = [];
  const says = (level: string) => (text: string, fields?: object) => void said.push([level, text, fields]);
  const runners = createInventoryJobRunners({
    services: { inventory },
    config: {
      workerId: `draft-delivery-incumbent-${lane}`,
      leaseTtlMs: 20_000,
      inventoryImportBatchJobWorkflowMaxActiveClaims: 2,
      inventoryImportBatchJobMaxActiveClaimsPerJob: 1,
    },
    logger: { warn: says("warn"), error: says("error") },
  });
  expect(runners.map((runner) => [runner.name, runner.kind, runner.leaseName])).toEqual([[lanes[0], "job", undefined]]);
  return { runner: runners[0]!, said };
}

/** One pass of the worker's lane: what it counted and logged. */
async function incumbent(side: Side, lane = 1, around: (accept: Accept) => Accept = (accept) => accept): Promise<Pass> {
  const { runner, said } = incumbentLane(side, lane, around);
  const { processed } = await leased(side.control, "job:" + lanes[lane - 1], "draft-delivery-incumbent", (context) =>
    runner.runOnce(context),
  );
  expect(said.length).toBeLessThan(2);
  return { pass: String(processed), logged: said[0] ?? null };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Data>(sql, values)).rows;

/** A promise that something else settles. */
function signal() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}

const RECENT = "BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute'";
const made = /"(termsResolvedAt|evaluatedAt|acceptedAt)": "(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[.]\d{3}Z)"/gu;
/** A stored value whose own times are the run's. */
const masked = (text: unknown) =>
  typeof text === "string"
    ? text.replace(made, (whole, field: string, time: string) =>
        Math.abs(Date.now() - Date.parse(time)) < 10 * minuteMs ? `"${field}": "made"` : whole,
      )
    : text;
const outbox = (db: PgQueryable) =>
  all(
    db,
    // A claimed row still has the time it was due, which is its enqueuer's and not this delivery's.
    `SELECT message_id,(to_jsonb(o)-ARRAY['receipt','claimed_at','claimed_until','claim_token','next_attempt_at','accepted_at','updated_at'])::text AS kept,
        receipt::text AS receipt,CASE WHEN state<>'sending' THEN extract(epoch FROM next_attempt_at-updated_at)::float8 END AS waits,
        claim_token IS NOT NULL AS claimed,
        extract(epoch FROM claimed_until-claimed_at)::float8 AS claim,accepted_at=updated_at AS settled,claimed_at ${RECENT} AS recent
        FROM inventory_import_draft_listing_outbox o ORDER BY message_id`,
  );
const receiptsOf = (db: PgQueryable) =>
  all(
    db,
    `SELECT message_id,(to_jsonb(r)-ARRAY['accepted_at','receipt'])::text AS kept,receipt::text AS receipt,
        accepted_at=(receipt->>'acceptedAt')::timestamptz AS one_time,accepted_at ${RECENT} AS recent
        FROM marketplace_inventory_draft_receipts r ORDER BY message_id`,
  );
// Every column of the facts in their order but their positions and times. A draft's id is its attempt's,
// and any other the store's own.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(e)-ARRAY['global_position','event_id','occurred_at','recorded_at','payload'])::text AS kept,payload::text AS payload,
        CASE WHEN event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' THEN 'minted' ELSE event_id END AS id,
        occurred_at=recorded_at AS one_time,recorded_at ${RECENT} AS recent,
        payload->'termsResolvedAt' IS NOT DISTINCT FROM payload#>'{feeLocks,0,terms,termsResolvedAt}' AS one_quote
        FROM event_store_events e ORDER BY global_position`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_fact FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
const predicates = (db: PgQueryable) =>
  all(
    db,
    `SELECT owner_stream_id,generation,status,affected_reservation_ids,updated_at ${RECENT} AS recent FROM event_owner_stream_invalidations ORDER BY 1`,
  );
const supplied = (db: PgQueryable, table: string) =>
  all(db, `SELECT (to_jsonb(s)-'updated_at')::text AS kept,updated_at ${RECENT} AS recent FROM ${table} s ORDER BY 1`);
// The row count of every table: a delivery that wrote anywhere else would show. The incumbent also keeps
// aggregate snapshots, a cache the port does not write.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' AND c.relname<>'event_store_aggregate_snapshots' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}

type ProbeInput = Readonly<{ lane?: 1 | 2; interval?: number; meanwhile?: "ends" | "overtaken"; wakes?: true }>;
type Probe = (input?: ProbeInput) => Promise<Pass>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "draft-listing-delivery-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = Object.fromEntries(
        contexts.map((context, i) => {
          const u = new URL(config.url);
          u.username = roles[i]!;
          u.password = passwords[i]!;
          u.hostname = "localhost";
          u.port = String(proxy.port);
          u.search = new URLSearchParams({
            sslmode: "verify-full",
            uselibpqcompat: "true",
            sslrootcert: fixtureCaPath(dir),
          }).toString();
          return [context, u.href];
        }),
      );
      const probe: Probe = async ({ lane = 1, interval = minuteMs, ...input } = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 65_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 1024) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ marker: config.marker, lane, interval, urls, ...input }));
        if (!(await done)) throw new Error("draft listing delivery runner exited without receipt");
        const receipt = JSON.parse(result) as Pass;
        if (typeof receipt.pass !== "string" || !/^[A-Za-z0-9 .=_-]+$/u.test(receipt.pass))
          throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toEqual({ pass: "pass refused", logged: null });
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
  "delivers an import's draft listings natively with the incumbent's outbox rows, drafts, receipts, stock, retries, log lines and handback",
  async () => {
    if (!config) throw new Error("missing draft listing delivery fixture");
    const urls = Object.fromEntries(contexts.map((context) => [context, config.url.href])) as Record<Context, string>;
    const pools = createMultiContextTestPools(urls);
    const listener = (await pools.control.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, inc, passwords } = await setup(pools, config.marker, config.major);
      const sides = [native, inc] as const;

      const at = "2026-12-01T03:00:00.000Z";
      const context = {
        tenantId: "tnt_shop",
        audit: { performedByUserId: "usr_shop", forAccountId: "acc_shop" },
      } as EventStoreContext;
      /** The same facts on a stream of both runtimes. */
      const wrote = async (
        where: "inventory" | "marketplace" | "identity",
        streamId: string,
        facts: readonly (readonly [string, Data])[],
        by = context,
      ) => {
        for (const side of sides)
          await createPostgresEventStore({ pool: side[where] }).appendToStream({
            streamId,
            expectedVersion: "any",
            context: by,
            events: facts.map(([eventType, payload]) => ({ eventType, payload: payload as never })),
          });
      };
      const both = async (where: Context, sql: string, values: readonly unknown[] = []) => {
        for (const side of sides) await side[where].query(sql, values);
      };

      const address = {
        name: " Fixture Shop ",
        line1: "1 Test Way",
        line2: null,
        city: "Testville",
        state: "IL",
        postalCode: "60601",
        country: "US",
      };
      /** A committed row's message, about an item of its own unless it says otherwise. */
      const message = (row: string, snapshot: Data = {}, authority: Data = {}) => ({
        schemaVersion: "inventory-draft-listing/v1",
        messageId: "imr_" + row,
        authority: { tenantId: "tnt_shop", accountId: "acc_shop", performedByUserId: "usr_shop", ...authority },
        snapshot: {
          importBatchId: "imb_1",
          importRowId: "imr_" + row,
          committedAt: at,
          inventoryItemId: "inv_" + row,
          catalogItemId: "cat_card",
          productId: "cat_card::",
          selectedOptions: [],
          storageLocationId: "loc_1",
          storageLocationName: "Shelf",
          shipFromCode: "US-IL",
          shipFromAddress: address,
          totalQuantity: 4,
          acquisitionCostAmount: null,
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityCap: 2,
          ...snapshot,
        },
      });
      type Message = ReturnType<typeof message>;
      let queued = 0;
      /** The message in the outbox, behind those before it. `row` is what its columns say instead. */
      const enqueue = async (sent: Message, row: Data = {}, body: unknown = sent) => {
        queued += 1;
        const { tenantId, accountId, performedByUserId } = { ...sent.authority, ...row };
        await both(
          "inventory",
          `INSERT INTO inventory_import_draft_listing_outbox
              (message_id,tenant_id,account_id,performed_by_user_id,import_batch_id,import_row_id,message,next_attempt_at,created_at,updated_at)
              VALUES ($1,$2,$3,$4,$5,$6,$7::text::jsonb,$8,$8,$8)`,
          [
            sent.messageId,
            tenantId,
            accountId,
            performedByUserId,
            sent.snapshot.importBatchId,
            sent.messageId,
            JSON.stringify(body),
            new Date(Date.parse(at) + queued * 1000).toISOString(),
          ],
        );
      };
      /** The first fact of a stock item, which says what it is, and those after it. */
      const recorded = (
        row: string,
        gradedCard: unknown = null,
        accountId = "acc_shop",
        facts: Data = {},
        ...then: (readonly [string, Data])[]
      ) =>
        wrote("inventory", "inventory.item-inv_" + row, [
          [
            "inventory.item.created",
            {
              itemId: "inv_" + row,
              accountId,
              catalogItemId: "cat_card",
              productId: "cat_card::",
              selectedOptions: [],
              gradedCard,
              storageLocationId: "loc_1",
              totalQuantity: 4,
              acquisitionCostAmount: null,
              acquisitionCostCurrencyCode: null,
              ...facts,
            },
          ],
          ...then,
        ]);
      /** A row whose item is there, and is what the row says. */
      const committed = async (row: string, snapshot: Data = {}, authority: Data = {}, gradedCard: unknown = null) => {
        const sent = message(row, snapshot, authority);
        const { catalogItemId, productId, storageLocationId } = sent.snapshot;
        const facts = { catalogItemId, productId: productId.trim(), storageLocationId };
        await recorded(row, gradedCard, sent.authority.accountId, facts);
        await enqueue(sent);
      };
      const due = (row: string) =>
        both(
          "inventory",
          "UPDATE inventory_import_draft_listing_outbox SET next_attempt_at=updated_at WHERE message_id=$1",
          ["imr_" + row],
        );
      const lapse = (row: string) =>
        both(
          "inventory",
          "UPDATE inventory_import_draft_listing_outbox SET claimed_until=claimed_at WHERE message_id=$1",
          ["imr_" + row],
        );
      /** What was tried and waits stays out of the way of the next step, whatever its back-off was. */
      const park = () =>
        both(
          "inventory",
          "UPDATE inventory_import_draft_listing_outbox SET next_attempt_at=updated_at+interval '1 day' WHERE state='pending' AND attempts>0",
        );

      // Marketplace's copy of the Catalog.
      const measure = (catalogItemId: string, productId: string) => ({
        catalogItemId,
        productId,
        selectedOptions: [],
        measureVersion: "pm_1",
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.01,
        unitWeightOunces: 0.1,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-thickness",
        source: "profile",
        confidence: "measured",
      });
      const foil = "cat_card::Condition:nm|finish:foil";
      const catalog = (id: string, title: string, more: Readonly<{ schema?: Data; products?: string[] }> = {}) =>
        both(
          "marketplace",
          `INSERT INTO marketplace_catalog_items (catalog_item_id,language_code,title,subtitle,blueprint_id,category_ids,status,product_measure_snapshots,product_schema)
              VALUES ($1,'en',$2,$3,'bpt_1','["ctg_1"]','published',$4::text::jsonb,$5::text::jsonb)`,
          [
            id,
            title,
            more.schema ? " Subtitle " : null,
            JSON.stringify((more.products ?? []).map((product) => measure(id, product))),
            more.schema ? JSON.stringify(more.schema) : null,
          ],
        );
      await catalog("cat_card", " Card ", {
        products: ["cat_card::", foil],
        schema: {
          dimensions: [
            {
              dimensionId: "finish",
              dimensionName: "Finish",
              allowedOptions: [{ optionId: "foil", code: "F", labels: [{ locale: "en", value: "Foil" }] }],
            },
            { dimensionId: "Condition", allowedOptions: [{ optionId: "nm", code: "NM" }] },
          ],
        },
      });
      await catalog("cat_bare", "Bare");

      // Commercial Terms.
      const account = (id: string, status = "active", founders = false) =>
        both(
          "commercial-terms",
          `INSERT INTO commercial_terms_account_pages (account_id,name,display_name,account_type,status,founders_window_started_at,founders_window_ends_at,updated_at)
              VALUES ($1,'Shop','Shop','business',$2,$3,$4,$5)`,
          [id, status, founders ? "2026-01-01T00:00:00Z" : null, founders ? "2099-01-01T00:00:00Z" : null, at],
        );
      const terms = (id: string, key: string, value: Data) =>
        both(
          "commercial-terms",
          `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at)
              VALUES ($1,$2,'commercial-terms','fixture','active',$3::text::jsonb,'2026-01-01T00:00:00Z',NULL,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
          [id, "commercial-terms." + key, JSON.stringify(value)],
        );
      for (const id of ["acc_shop", "acc_agreed"]) await account(id);
      await account("acc_founder", "active", true);
      await account("acc_paused", "suspended");
      await terms("cts_now", "marketplace-sales-fee-schedule", {
        label: "Standard",
        marketplaceSalesFeePercentageBps: 950,
        marketplaceSalesFeeFixedAmount: "0.30",
        marketplaceSalesFeeCapAmount: "50.00",
        shippingAllowancePercentageBps: 400,
      });
      await terms("cta_agreed", "agreement.acc-agreed", {
        marketplaceSalesFeePercentageBps: 250,
        marketplaceSalesFeeFixedAmount: "0.05",
      });
      await terms("cta_founder", "agreement.acc-founder", {
        marketplaceSalesFeePercentageBps: 0,
        marketplaceSalesFeeFixedAmount: "0.00",
        shippingAllowancePercentageBps: 700,
      });
      // Accounts only Identity knows yet.
      const registered = (id: string, ...then: (readonly [string, Data])[]) =>
        wrote("identity", "identity.account-" + id, [
          [
            "identity.account.created",
            { accountId: id, name: "New", displayName: "New", accountType: "personal", ownerUserId: "usr_new" },
          ],
          ...then,
        ]);
      await registered("acc_new");
      await registered("acc_closed", ["identity.account.closed", {}]);

      /** Everything a delivery may write, as one runtime has it. */
      const state = async (side: Side) => {
        const mask = (rows: Data[], ...columns: string[]) =>
          rows.map((row) => ({
            ...row,
            ...Object.fromEntries(columns.map((column) => [column, masked(row[column])])),
          }));
        const [sent, kept] = [await outbox(side.inventory), await receiptsOf(side.marketplace)];
        // Inventory keeps the receipt Marketplace gave.
        const given = new Map(kept.map((row) => [row.message_id, row.receipt]));
        for (const row of sent) if (row.receipt !== null) expect(row.receipt).toBe(given.get(row.message_id));
        return {
          outbox: mask(sent, "receipt"),
          receipts: mask(kept, "receipt"),
          events: mask(await events(side.marketplace), "payload"),
          heads: await heads(side.marketplace),
          predicates: await predicates(side.marketplace),
          items: await supplied(side.marketplace, "marketplace_supply_items"),
          locations: await supplied(side.marketplace, "marketplace_supply_locations"),
          counts: [
            await counts(side.inventory),
            await counts(side.marketplace),
            await counts(side["commercial-terms"]),
            await counts(side.identity),
          ],
        };
      };
      async function parity() {
        const ours = await state(native);
        expect(ours).toEqual(await state(inc));
        for (const row of [...ours.receipts, ...ours.events])
          expect(row).toMatchObject({ one_time: true, recent: true });
        for (const event of ours.events) expect(event).toMatchObject({ one_quote: true });
      }

      /** What the native runner added to Marketplace since the last look. */
      let seen = 0;
      const news = async () => {
        const facts = await all(
          native.marketplace,
          "SELECT stream_id,event_type FROM event_store_events ORDER BY global_position",
        );
        return facts
          .slice(seen, (seen = facts.length))
          .map(({ stream_id, event_type }) =>
            [
              String(stream_id).replace(/^marketplace[.](?:inventory-listing-capacity-inv_|listing-)/u, ""),
              String(event_type).replace("marketplace.", ""),
            ].join("+"),
          )
          .join(" ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      const comeDue = () => native.control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      /** The draft a row became. */
      const draft = async (row: string) => {
        const [event] = await all(
          native.marketplace,
          "SELECT payload FROM event_store_events WHERE stream_id=$1 AND stream_version=1",
          ["marketplace.listing-lst_" + row],
        );
        return event!.payload as Data & { evidenceRequirements: Data };
      };
      const never = () => new Promise<never>(() => {});

      await withProbe(config, passwords, async (probe) => {
        /** A pass of each runtime, and the same rows, facts and log line after it. */
        const pair = async (tag: string, ours: () => Promise<Pass>, theirs: () => Promise<Pass>) => {
          await comeDue();
          const [ran, counted] = [await ours(), await theirs()];
          expect(ran.logged, tag).toEqual(counted.logged);
          note(tag, ran.pass, counted.pass, await news());
          await parity();
          await park();
        };
        const deliver = (tag: string) =>
          pair(
            tag,
            () => probe(),
            () => incumbent(inc),
          );
        /** Work done while a lock of Marketplace's is held in the same way for either runtime. */
        const held = async <T>(
          side: Side,
          lock: readonly [string, readonly unknown[]],
          work: (release: () => Promise<void>) => Promise<T>,
        ) => {
          const client = await side.marketplace.connect();
          let open = true;
          const release = async () => {
            if (open) await client.query("ROLLBACK");
            open = false;
          };
          try {
            await client.query("BEGIN");
            await client.query(...lock);
            return await work(release);
          } finally {
            await release();
            client.release();
          }
        };
        const turn = (row: string) =>
          ["SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["inventory-draft:lst_" + row]] as const;
        const waiting = async (sessions: number) => {
          for (let i = 0; i < 400; i++) {
            const [locks] = await all(
              pools.control,
              "SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted",
            );
            if (locks?.n === sessions) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error("no delivery reached Marketplace");
        };

        // One worker runs a lane at a time.
        note(
          "a-contended",
          (await leased(native.control, "job:" + lanes[0], "another-worker", () => probe())).pass,
          (await probe({ lane: 2 })).pass,
        );
        await deliver("a-empty");
        note("a-again", (await probe()).pass);
        console.info("a: schedule");

        // A draft from a message that says things its own way, with every part of an address, and what
        // Marketplace knows of the card and of the seller's fees.
        const wordy: Data = {
          committedAt: "2026-12-24T10:00:00.1239+02:00",
          productId: ` ${foil} `,
          selectedOptions: [
            { dimensionId: "finish", optionId: " foil " },
            { dimensionId: "Condition", optionId: "nm" },
          ],
          storageLocationName: "\u00a0Shelf A\ufeff",
          shipFromAddress: {
            ...address,
            company: " Cards ",
            phone: "555",
            verification: {
              status: "corrected",
              source: " fixture ",
              checkedAt: "2026-12-24T09:00:00Z",
              buyerDecision: null,
              suggestedAddress: { ...address, postalCode: "60601-0001" },
              messages: ["Moved"],
            },
          },
          acquisitionCostAmount: "007.5",
          priceAmount: "0012.5",
          priceCurrencyCode: " usd ",
          quantityCap: 3,
        };
        await committed("b-wordy", wordy);
        await deliver("b-wordy");
        expect(await draft("b-wordy")).toMatchObject({
          itemTitle: "Card",
          productSummary: "Condition: NM | Finish: Foil",
          priceAmount: "12.50",
          marketplaceSalesFeeUnitAmount: "1.49",
        });
        await committed("b-plain");
        await deliver("b-plain");
        // Another row of the same item, and an item that has a listing which was never registered.
        await enqueue(message("b-second", { inventoryItemId: "inv_b-plain", quantityCap: 1 }));
        await deliver("b-second");
        /** A listing of the row's item that its seller made. */
        const own = async (row: string, listingId: string) =>
          wrote("marketplace", "marketplace.listing-" + listingId, [
            ["marketplace.listing.created", { ...(await draft("b-plain")), listingId, inventoryItemId: "inv_" + row }],
          ]);
        const removed = (listingId: string) =>
          wrote("marketplace", "marketplace.listing-" + listingId, [["marketplace.listing.withdrawn", {}]]);
        await own("b-beside", "lst_b-older");
        await news();
        await committed("b-beside");
        await deliver("b-beside");
        await removed("lst_b-older");
        await news();
        await due("b-beside");
        await deliver("b-removed");
        // Fees by agreement and of a founder.
        for (const seller of ["agreed", "founder"]) {
          await committed("b-" + seller, { storageLocationId: "loc_" + seller }, { accountId: "acc_" + seller });
          await deliver("b-" + seller);
        }
        expect(await draft("b-agreed")).toMatchObject({
          marketplaceSalesFeeUnitAmount: "0.30",
          termsAgreementId: "cta_agreed",
        });
        expect(await draft("b-founder")).toMatchObject({
          marketplaceSalesFeeUnitAmount: "0.00",
          shippingAllowancePercentageBps: 700,
        });
        // A message older than what Inventory has said of the place since.
        await both(
          "marketplace",
          `INSERT INTO marketplace_supply_locations (storage_location_id,account_id,name,ship_from_code,ship_from_address,last_stream_version,updated_at)
              VALUES ('loc_moved','acc_shop','Back room','US-WA',$1::text::jsonb,2,$2)`,
          [JSON.stringify({ ...address, city: "Newville", state: "WA", postalCode: "98101" }), at],
        );
        await committed("b-moved", { storageLocationId: "loc_moved" });
        await deliver("b-moved");
        expect(await draft("b-moved")).toMatchObject({
          storageLocationName: "Back room",
          shipFromCode: "US-WA",
          shipFromAddress: { city: "Newville", state: "WA" },
        });
        // What evidence a draft is asked for, by the stored policy in force, and what a PSA card's number is.
        const psa = { selectedOptions: [{ dimensionId: "company", optionId: "psa" }] };
        const policy = {
          schemaVersion: 1,
          policyName: "Fixture",
          lifecycle: "active",
          sourcePolicyDocumentId: null,
          validation: null,
          rules: [
            {
              ruleId: "every",
              explanationCode: "listing-evidence.every",
              priority: 1,
              selector: {
                catalogItemIds: [],
                productIds: [],
                blueprintIds: ["bpt_1"],
                categoryIds: ["ctg_1"],
                options: [],
                gradedItem: null,
                priceBand: { minimumAmount: "5.00", maximumAmount: "20.00" },
                seller: { minimumReviewCount: null, badgeKeys: [], riskLevels: [] },
              },
              outcome: {
                minimumPhotoCount: 3,
                requiredSlots: [
                  {
                    slotId: "front",
                    viewKind: "front",
                    minimumWidthPixels: 1200,
                    minimumHeightPixels: null,
                    maximumAgeHours: 48,
                  },
                ],
                sellerTrust: null,
                buyerAcknowledgment: "required",
              },
            },
            {
              ruleId: "number",
              explanationCode: "listing-evidence.certificate-format",
              priority: 2,
              selector: {
                catalogItemIds: [],
                productIds: [],
                blueprintIds: [],
                categoryIds: [],
                options: psa.selectedOptions,
                gradedItem: null,
                priceBand: null,
                seller: { minimumReviewCount: null, badgeKeys: [], riskLevels: [] },
              },
              outcome: {
                minimumPhotoCount: 0,
                requiredSlots: [],
                sellerTrust: null,
                buyerAcknowledgment: "none",
                certificateNumber: { minimumDigits: 8, maximumDigits: 10 },
              },
            },
          ],
        };
        await both(
          "marketplace",
          `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at)
              VALUES ('pol_now','marketplace.listing-evidence','marketplace','fixture','active',$1::text::jsonb,'2026-01-02T00:00:00Z',NULL,'2026-01-02T00:00:00Z','2026-01-02T00:00:00Z')`,
          [JSON.stringify(policy)],
        );
        for (const write of [1, 2])
          await both(
            "marketplace",
            `INSERT INTO platform_policy_document_history (event_id,document_id,policy_key,event_type,actor_user_id,status,value,effective_from,effective_until,recorded_at)
                VALUES ($1,'pol_now','marketplace.listing-evidence','written','usr_operator','active',$2::text::jsonb,'2026-01-02T00:00:00Z',NULL,'2026-01-02T00:00:00Z')`,
            ["pol_now_" + write, JSON.stringify(policy)],
          );
        await committed("b-asked");
        await deliver("b-asked");
        expect((await draft("b-asked")).evidenceRequirements).toMatchObject({
          policyId: "pol_now",
          policyVersion: 2,
          requirements: { minimumPhotoCount: 3 },
        });
        console.info("b: drafts");

        // The card is the one Inventory recorded. One Marketplace would have to trim is not that card. Its
        // certification number is on the draft of an item the row made, where it holds the company's format.
        const slab = {
          gradingCompany: "PSA",
          grade: "10",
          certificationNumber: "12345678",
          conditionDescriptors: ["Centered"],
          population: { populationAtGrade: 12, populationHigher: null, source: "PSA", asOf: "2026-12-01" },
        };
        await committed("c-graded", psa, {}, slab);
        await deliver("c-graded");
        expect((await draft("c-graded")).gradedCard).toEqual(slab);
        for (const [row, recordedNumber, onDraft] of [
          ["c-spaced", " 1234 5678", "12345678"],
          ["c-short", "1234567", null],
          ["c-control", "1234\u00075678", null],
          ["c-blank", " ", null],
          ["c-numberless", null, null],
        ] as const) {
          await committed(row, psa, {}, { ...slab, certificationNumber: recordedNumber });
          await deliver(row);
          expect((await draft(row)).gradedCard, row).toEqual({ ...slab, certificationNumber: onDraft });
        }
        // A row that only added to the item may have added another card.
        await enqueue(message("c-added", { ...psa, inventoryItemId: "inv_c-graded", quantityCap: 1 }));
        await deliver("c-added");
        expect((await draft("c-added")).gradedCard).toEqual({ ...slab, certificationNumber: null });
        await committed("c-untrimmed", {}, {}, { ...slab, conditionDescriptors: [" Centered "] });
        await deliver("c-untrimmed");
        await committed("c-uncounted", {}, {}, { ...slab, population: { ...slab.population, populationAtGrade: -1 } });
        await deliver("c-uncounted");
        await committed("c-plain-population", {}, {}, { ...slab, population: null });
        await deliver("c-plain-population");
        console.info("c: graded cards");

        // A message that was accepted gets its receipt again, and nothing else does.
        const again = (row: string, body?: Message) =>
          both(
            "inventory",
            `UPDATE inventory_import_draft_listing_outbox SET state='pending',receipt=NULL,accepted_at=NULL,
                message=COALESCE($2::text::jsonb,message) WHERE message_id=$1`,
            ["imr_" + row, body ? JSON.stringify(body) : null],
          );
        await again("b-wordy");
        await deliver("d-again");
        await again("b-plain", message("b-plain", { quantityCap: 1 }));
        await deliver("d-changed");
        await recorded("d-other");
        await enqueue(message("d-other"), { performedByUserId: "usr_other" });
        await deliver("d-other-user");
        for (const [i, body] of [{}, null, "text", { ...message("d-extra"), extra: 1 }].entries()) {
          await enqueue(message("d-malformed-" + i), {}, body);
          await deliver("d-malformed");
        }
        console.info("d: replays and conflicts");

        // The worker ends once Marketplace has the draft: the claim runs out after a minute, and the next
        // delivery finds the receipt.
        await committed("e-ended");
        await pair(
          "e-ended",
          () => probe({ meanwhile: "ends" }),
          async () => {
            const reached = signal();
            const { runner } = incumbentLane(inc, 1, (accept) => async (...sent) => {
              await accept(...sent).then(() => reached.resolve(), reached.reject);
              return never();
            });
            void runner.runOnce().then(() => reached.reject(new Error("no delivery was due")), reached.reject);
            await reached.promise;
            return { pass: "ended", logged: null };
          },
        );
        await deliver("e-claimed");
        await lapse("e-ended");
        await deliver("e-replayed");
        console.info("e: an ended worker");

        // A draft from before its message is taken over while it is untouched.
        const legacy = async (row: string, data: Data = {}, by = context, ...then: (readonly [string, Data])[]) => {
          await wrote(
            "marketplace",
            "marketplace.listing-lst_" + row,
            [
              [
                "marketplace.listing.created",
                { ...(await draft("b-plain")), listingId: "lst_" + row, inventoryItemId: "inv_" + row, ...data },
              ],
              ...then,
            ],
            by,
          );
          await news();
          await committed(row);
        };
        await legacy("f-untouched");
        await deliver("f-untouched");
        await legacy("f-priced", { priceAmount: "11.00" });
        await deliver("f-priced");
        await legacy("f-carded", { gradedCard: slab });
        await deliver("f-carded");
        await legacy("f-other-user", {}, {
          ...context,
          audit: { ...context.audit, performedByUserId: "usr_other" },
        } as EventStoreContext);
        await deliver("f-other-user");
        await legacy("f-moved", {}, context, ["marketplace.listing.withdrawn", {}]);
        await deliver("f-moved");
        console.info("f: drafts from before");

        // What may yet come right is delivered again.
        await committed("g-bare", { catalogItemId: "cat_bare", productId: "cat_bare::" });
        await deliver("g-unmeasured");
        await both(
          "marketplace",
          "UPDATE marketplace_catalog_items SET product_measure_snapshots=$1::text::jsonb WHERE catalog_item_id='cat_bare'",
          [JSON.stringify([measure("cat_bare", "cat_bare::")])],
        );
        await deliver("g-waits");
        await due("g-bare");
        await deliver("g-measured");
        // The seller listed the item themselves before its draft came.
        await committed("g-taken");
        await own("g-taken", "lst_g-own");
        await wrote("marketplace", "marketplace.inventory-listing-capacity-inv_g-taken", [
          ["marketplace.inventory-listings.registered", { inventoryItemId: "inv_g-taken", listingIds: ["lst_g-own"] }],
        ]);
        await news();
        await deliver("g-taken");
        await removed("lst_g-own");
        await news();
        await due("g-taken");
        await deliver("g-untaken");
        await committed("g-unlisted", { catalogItemId: "cat_none", productId: "cat_none::" });
        await deliver("g-unlisted");
        await enqueue(message("g-unrecorded"));
        await deliver("g-unrecorded");
        await recorded("g-theirs", null, "acc_agreed");
        await enqueue(message("g-theirs"));
        await deliver("g-theirs");
        await both(
          "marketplace",
          `INSERT INTO marketplace_supply_items (item_id,account_id,catalog_catalog_item_id,product_id,selected_options,storage_location_id,total_quantity,last_stream_version,updated_at)
              VALUES ('inv_g-supplied','acc_agreed','cat_card','cat_card::','[]','loc_1',1,1,$1)`,
          [at],
        );
        await committed("g-supplied");
        await deliver("g-supplied");
        await committed("g-shelved", { storageLocationId: "loc_agreed" });
        await deliver("g-shelved");
        for (const seller of ["new", "closed", "paused", "nobody"]) {
          await committed("g-" + seller, { storageLocationId: "loc_" + seller }, { accountId: "acc_" + seller });
          await deliver("g-" + seller);
        }
        console.info("g: what may come right");

        // Without its ledger, its Catalog, the seller's fees or the item's own facts Marketplace accepts nothing.
        const missing = async (tag: string, off: readonly [Context, string], on: string) => {
          await committed("h-" + tag);
          await both(off[0], off[1]);
          await deliver("h-" + tag);
          await both(off[0], on);
          await due("h-" + tag);
          await deliver("h-" + tag + "-back");
        };
        const trigger = "TRIGGER marketplace_inventory_draft_receipts_immutable";
        await missing(
          "unguarded",
          ["marketplace", `ALTER TABLE marketplace_inventory_draft_receipts DISABLE ${trigger}`],
          `ALTER TABLE marketplace_inventory_draft_receipts ENABLE ${trigger}`,
        );
        const migration = "20261019_marketplace_inventory_draft_receipts_v1";
        await missing(
          "unmigrated",
          [
            "marketplace",
            `UPDATE bounded_context_schema_migrations SET migration_id='gone' WHERE migration_id='${migration}'`,
          ],
          `UPDATE bounded_context_schema_migrations SET migration_id='${migration}' WHERE migration_id='gone'`,
        );
        for (const [tag, where, table] of [
          ["catalog", "marketplace", "marketplace_catalog_items"],
          ["terms", "commercial-terms", "commercial_terms_account_pages"],
          ["facts", "inventory", "event_store_events"],
        ] as const)
          await missing(tag, [where, `ALTER TABLE ${table} RENAME TO gone`], `ALTER TABLE gone RENAME TO ${table}`);
        console.info("h: what Marketplace needs");

        // The oldest that is due goes first, whatever became of the others.
        for (const row of ["i-first", "i-later", "i-last"]) await committed(row);
        await both(
          "inventory",
          "UPDATE inventory_import_draft_listing_outbox SET next_attempt_at=now()+interval '1 hour',updated_at=now() WHERE message_id='imr_i-first'",
        );
        await deliver("i-later");
        await due("i-first");
        await deliver("i-first");
        await deliver("i-last");
        // Each refusal waits twice as long, up to an hour, and the last is the 84th where Marketplace isn't ready.
        await enqueue(message("i-refused"));
        const triedTimes = (row: string, attempts: number) =>
          both("inventory", "UPDATE inventory_import_draft_listing_outbox SET attempts=$2 WHERE message_id=$1", [
            "imr_" + row,
            attempts,
          ]);
        for (let i = 1; i <= 9; i++) {
          await deliver("i-refused");
          await due("i-refused");
        }
        await triedTimes("i-refused", 82);
        await deliver("i-refused");
        await due("i-refused");
        await deliver("i-refused");
        // A listing that Marketplace won't make is given up after eight.
        await own("i-taken", "lst_i-own");
        await news();
        await committed("i-taken");
        await triedTimes("i-taken", 6);
        await deliver("i-taken");
        await due("i-taken");
        await deliver("i-taken");
        // One that waits for its product's shipping measure is given up after a hundred.
        await committed("i-unmeasured", { catalogItemId: "cat_none", productId: "cat_none::" });
        await triedTimes("i-unmeasured", 98);
        await deliver("i-unmeasured");
        await due("i-unmeasured");
        await deliver("i-unmeasured");
        await deliver("i-none");
        console.info("i: order and retries");

        // Another delivery may have the message by the time Marketplace has answered.
        const overtaken =
          (accept: Accept): Accept =>
          async (...sent) => {
            try {
              return await accept(...sent);
            } finally {
              await inc.inventory.query(
                "UPDATE inventory_import_draft_listing_outbox SET claim_token='another' WHERE state='sending'",
              );
            }
          };
        const overtake = (tag: string) =>
          pair(
            tag,
            () => probe({ meanwhile: "overtaken" }),
            () => incumbent(inc, 1, overtaken),
          );
        await committed("j-taken");
        await overtake("j-taken");
        await lapse("j-taken");
        await deliver("j-taken-again");
        await enqueue(message("j-refused"));
        await overtake("j-refused");
        await lapse("j-refused");
        await deliver("j-refused-again");

        // Two passes deliver at once, and never one message to two.
        await deliver("j-idle");
        for (const row of ["j-one", "j-two"]) await committed(row);
        await comeDue();
        const each = async (passes: Promise<Pass>[]) => (await Promise.all(passes)).map(({ pass }) => pass).join(", ");
        await native.control.query("DELETE FROM platform_scheduled_runners");
        note(
          "j-lanes",
          await each([probe(), probe({ lane: 2 })]),
          await each([incumbent(inc), incumbent(inc, 2)]),
          (await news()).split(" ").sort().join(" "),
        );
        // Their order is the race's.
        const sorted = async (side: Side) => {
          const { events, ...rest } = await state(side);
          return { ...rest, events: events.map((event) => JSON.stringify(event)).sort() };
        };
        expect(await sorted(native)).toEqual(await sorted(inc));
        // One whose claim ran out while Marketplace had it goes to the other pass too, which finds the receipt.
        await committed("j-shared");
        const share = (side: Side, one: () => Promise<Pass>, two: () => Promise<Pass>) =>
          held(side, turn("j-shared"), async (release) => {
            const first = one();
            await waiting(1);
            await side.inventory.query(
              "UPDATE inventory_import_draft_listing_outbox SET claimed_until=claimed_at WHERE message_id='imr_j-shared'",
            );
            const second = two();
            await waiting(2);
            await release();
            return each([first, second]);
          });
        await comeDue();
        note(
          "j-shared",
          await share(
            native,
            () => probe(),
            () => probe({ lane: 2 }),
          ),
          await share(
            inc,
            () => incumbent(inc),
            () => incumbent(inc, 2),
          ),
          await news(),
        );
        expect(await sorted(native)).toEqual(await sorted(inc));

        // A worker that lost its lane meanwhile leaves nothing behind. The incumbent's ends before Marketplace has it.
        await committed("j-lease");
        await comeDue();
        const lost = await held(native, turn("j-lease"), async (release) => {
          const running = probe();
          await waiting(1);
          await native.control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
          );
          await new Promise((resolve) => setTimeout(resolve, 2500));
          await release();
          return running;
        });
        const reached = signal();
        void incumbentLane(inc, 1, () => () => {
          reached.resolve();
          return never();
        })
          .runner.runOnce()
          .then(() => reached.reject(new Error("no delivery was due")), reached.reject);
        await reached.promise;
        note("j-lease", lost.pass, await news());
        expect(await sorted(native)).toEqual(await sorted(inc));
        await native.control.query("DELETE FROM platform_control_leases");
        await lapse("j-lease");
        await comeDue();
        note("j-lease-again", (await probe()).pass, (await incumbent(inc)).pass, await news());

        // Stock another transaction holds on to for longer than five seconds is tried again.
        await enqueue(message("j-locked", { inventoryItemId: "inv_b-plain", quantityCap: 1 }));
        const capacity = [
          "SELECT FROM event_store_streams WHERE stream_id='marketplace.inventory-listing-capacity-inv_b-plain' FOR UPDATE",
          [],
        ] as const;
        await comeDue();
        note(
          "j-locked",
          await held(native, capacity, async () => (await probe()).pass),
          await held(inc, capacity, async () => (await incumbent(inc)).pass),
          await news(),
        );
        await due("j-locked");
        await comeDue();
        note("j-unlocked", (await probe()).pass, (await incumbent(inc)).pass, await news());
        expect(await sorted(native)).toEqual(await sorted(inc));
        console.info("j: lanes, claims and leases");

        // A host given Marketplace as a wake context notifies of the drafts as the incumbent does.
        const wakes: Data[] = [];
        let drained: () => void = () => {};
        listener.on("notification", ({ payload }) => {
          const { emittedAt, ...wake } = JSON.parse(payload ?? "null") as Data;
          if ("drain" in wake) return drained();
          wakes.push({ ...wake, emitted: typeof emittedAt });
        });
        await listener.query("LISTEN " + channel);
        // They arrive in the order of their commits, so once this one does so has every one before it.
        const heard = async () => {
          const { promise, resolve } = signal();
          drained = resolve;
          await pools.control.query("SELECT pg_notify($1,'{\"drain\":true}')", [channel]);
          await promise;
          return wakes.splice(0);
        };
        const named = (heard: Data[]) =>
          heard.map(({ payload, ...wake }) => {
            const { firstGlobalPosition, lastGlobalPosition, ...rest } = payload as Data;
            const span = Number(lastGlobalPosition) - Number(firstGlobalPosition);
            return { ...wake, correlationId: typeof wake.correlationId, payload: { ...rest, span } };
          });
        await committed("k-woken");
        await comeDue();
        await heard();
        const woke = await probe({ wakes: true });
        const [ours, counted] = [named(await heard()), await incumbent(inc)];
        expect(ours).toEqual(named(await heard()));
        note("k-woken", woke.pass, counted.pass, String(ours.length), await news());
        console.info("k: commit wakes");

        // Each runtime takes over what the other left, whichever goes first.
        for (const [row, one, two] of [
          ["l-native", probe, () => incumbent(native)],
          ["l-incumbent", () => incumbent(native), probe],
        ] as const) {
          await enqueue(message(row));
          await comeDue();
          const refused = [await one(), await incumbent(inc)] as const;
          expect(refused[0].logged).toEqual(refused[1].logged);
          await recorded(row);
          await due(row);
          await comeDue();
          note(row, refused[0].pass, (await two()).pass, (await incumbent(inc)).pass, await news());
          expect(await sorted(native)).toEqual(await sorted(inc));
        }
        console.info("l: handover and handback");

        // A price change under way for the new listing is settled before its draft is written. One
        // whose request is not there to be settled holds the draft back.
        await both("marketplace", "DELETE FROM event_configuration_store_identity");
        await both(
          "marketplace",
          "INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')",
        );
        const reserve = async (row: string, asked: boolean) => {
          const predicate = `predicate:["repricing-listing","lst_${row}"]`;
          const reservation = {
            reservationId: "res_" + row,
            operationId: "op_" + row,
            ownerStreamId: predicate,
            purpose: "repricing-listing",
            resourceKey: predicate,
            consumer: { storeId: "marketplace", incarnation: "fixture", requestId: row },
            seal: { version: 2, storeIncarnation: "fixture" },
            target: { listingId: "lst_" + row, priceAmount: "4.50" },
            commandFingerprint: "print_" + row,
          };
          await both(
            "marketplace",
            `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
                VALUES ($1,$2,$3,'repricing-listing',$3,'marketplace','fixture',$4,2,'fixture',$5::text::jsonb,$6,'OPEN',now())`,
            [
              reservation.reservationId,
              reservation.operationId,
              predicate,
              row,
              JSON.stringify(reservation.target),
              reservation.commandFingerprint,
            ],
          );
          if (!asked) return;
          const binding = {
            consumerStoreId: "marketplace",
            consumerIncarnation: "fixture",
            requestId: row,
            commandFingerprint: reservation.commandFingerprint,
            target: reservation.target,
            reservations: [reservation],
            preparationDeadline: "2026-12-02T10:01:00.000Z",
          };
          await both(
            "marketplace",
            "INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at) VALUES ('marketplace',$1,'OPEN',$2::text::jsonb,now(),now())",
            [row, JSON.stringify(binding)],
          );
        };
        /** Each reservation and its request, as one runtime has them. */
        const reserved = (side: Side) =>
          all(
            side.marketplace,
            `SELECT r.request_id,r.status,r.release_status,r.released_at ${RECENT} AS recent,t.status AS request
                FROM event_owner_stream_reservations r LEFT JOIN event_request_terminals t ON t.request_id=r.request_id ORDER BY 1`,
          );
        const deliverBoth = async (tag: string) => {
          await comeDue();
          const [ours, theirs] = [await probe(), await incumbent(inc)];
          expect(ours.logged, tag).toEqual(theirs.logged);
          note(tag, ours.pass, theirs.pass, await news());
          expect(await sorted(native)).toEqual(await sorted(inc));
          expect(await reserved(native)).toEqual(await reserved(inc));
        };
        for (const [row, asked] of [
          ["m-reserved", true],
          ["m-unsettled", false],
        ] as const) {
          await reserve(row, asked);
          await committed(row);
          await deliverBoth(row);
        }
        expect(await reserved(native)).toEqual([
          { request_id: "m-reserved", status: "RELEASED", release_status: "ABORTED", recent: true, request: "ABORTED" },
          { request_id: "m-unsettled", status: "OPEN", release_status: null, recent: null, request: null },
        ]);
        await both(
          "marketplace",
          "UPDATE event_owner_stream_reservations SET status='RELEASED',release_status='ABORTED',released_at=now() WHERE status='OPEN'",
        );
        await due("m-unsettled");
        await deliverBoth("m-settled");

        // One whose request another session keeps for longer than five seconds holds it back as well,
        // and is settled at the next delivery.
        await reserve("m-kept", true);
        await committed("m-kept");
        await comeDue();
        const request = ["SELECT FROM event_request_terminals WHERE request_id='m-kept' FOR UPDATE", []] as const;
        const here = await held(native, request, () => probe());
        const there = await held(inc, request, () => incumbent(inc));
        expect(here.logged).toEqual(there.logged);
        note("m-kept", here.pass, there.pass, await news());
        expect(await reserved(native)).toEqual(await reserved(inc));
        await due("m-kept");
        await deliverBoth("m-let-go");
        console.info("m: a price change under way");

        // The item's row is what Inventory has of it, at the version it was read at, and never the message's.
        const tried = async (tag: string) => {
          await deliverBoth(tag);
          await park();
        };
        const stock = async (row: string) => {
          const [item] = await all(
            native.marketplace,
            `SELECT catalog_catalog_item_id AS card,product_id AS product,total_quantity AS total,last_stream_version AS version,
                acquisition_cost_amount::text AS cost,acquisition_cost_currency_code AS currency
                FROM marketplace_supply_items WHERE item_id=$1`,
            ["inv_" + row],
          );
          return item;
        };
        const adjusted = (quantityDelta: number) => ["inventory.item.adjusted", { quantityDelta }] as const;
        const plain = { card: "cat_card", product: "cat_card::", cost: null, currency: null };
        /** A row Marketplace has already, from the item's own events. */
        const known = (row: string, total: number, version: number, product = "cat_card::", chosen: unknown = []) =>
          both(
            "marketplace",
            `INSERT INTO marketplace_supply_items (item_id,account_id,catalog_catalog_item_id,product_id,selected_options,storage_location_id,total_quantity,last_stream_version,updated_at)
                VALUES ($1,'acc_shop','cat_card',$2,$3::text::jsonb,'loc_1',$4,$5,now())`,
            ["inv_" + row, product, JSON.stringify(chosen), total, version],
          );
        // An item that was adjusted before its draft arrives.
        await recorded("n-adjusted", null, "acc_shop", {}, adjusted(3), ["inventory.item.offline-sale-recorded", {}]);
        await enqueue(message("n-adjusted"));
        await tried("n-adjusted");
        expect(await stock("n-adjusted")).toEqual({ ...plain, total: 7, version: 3 });
        // A row that adds to an item says how many it added.
        await wrote("inventory", "inventory.item-inv_n-adjusted", [adjusted(2)]);
        await enqueue(message("n-added", { inventoryItemId: "inv_n-adjusted", totalQuantity: 2, quantityCap: 1 }));
        await tried("n-added");
        expect(await stock("n-adjusted")).toEqual({ ...plain, total: 9, version: 4 });
        // Only an older row is replaced.
        for (const [row, version, kept] of [
          ["n-older", 1, { total: 5, version: 2 }],
          ["n-equal", 2, { total: 11, version: 2 }],
          ["n-newer", 5, { total: 11, version: 5 }],
        ] as const) {
          await known(row, 11, version);
          await recorded(row, null, "acc_shop", {}, adjusted(1));
          await enqueue(message(row));
          await tried(row);
          expect(await stock(row), row).toEqual({ ...plain, ...kept });
        }
        // The cost has the currency Inventory recorded. One that cannot be read holds the draft back.
        for (const [row, acquisitionCostAmount, acquisitionCostCurrencyCode, cost] of [
          ["n-cost", " 007.5 ", "USD", "7.50"],
          ["n-unnamed", "3", null, "3.00"],
          ["n-free", null, "USD", undefined],
          ["n-lower", "3.00", "usd", undefined],
        ] as const) {
          await recorded(row, null, "acc_shop", { acquisitionCostAmount, acquisitionCostCurrencyCode });
          await enqueue(message(row, { acquisitionCostAmount: "1.00" }));
          await tried(row);
          const expected = { ...plain, total: 4, version: 1, cost, currency: acquisitionCostCurrencyCode };
          expect(await stock(row), row).toEqual(cost === undefined ? undefined : expected);
        }
        // A draft is made from the row that was kept: in its options' order, and only where it is the message's item.
        const [finish, condition] = [
          { dimensionId: "finish", optionId: "foil" },
          { dimensionId: "Condition", optionId: "nm" },
        ];
        const foiled = { productId: foil, selectedOptions: [condition, finish] };
        for (const [row, product, chosen] of [
          ["n-turned", foil, [finish, condition]],
          ["n-unchosen", foil, []],
          ["n-another", "cat_card::", [finish, condition]],
        ] as const) {
          await known(row, 4, 1, product, chosen);
          await recorded(row, null, "acc_shop", { productId: foil });
          await enqueue(message(row, foiled));
          await tried(row);
        }
        expect(await draft("n-turned")).toMatchObject({
          selectedOptions: [finish, condition],
          productSummary: "Finish: Foil | Condition: NM",
        });
        // Inventory has another product for the item than the message.
        await recorded("n-mistaken");
        await enqueue(message("n-mistaken", foiled));
        await tried("n-mistaken");
        // Inventory keeps the item at another place than the message says, and the draft ships from there.
        await recorded("n-elsewhere", null, "acc_shop", { storageLocationId: "loc_moved" });
        await enqueue(message("n-elsewhere"));
        await tried("n-elsewhere");
        expect(await draft("n-elsewhere")).toMatchObject({ storageLocationName: "Back room", shipFromCode: "US-WA" });
        // Nobody has said where this one is.
        await recorded("n-nowhere", null, "acc_shop", { storageLocationId: "loc_nowhere" });
        await enqueue(message("n-nowhere"));
        await tried("n-nowhere");
        // A history that does not begin with the item's creation is nobody's.
        await wrote("inventory", "inventory.item-inv_n-headless", [adjusted(1)]);
        await enqueue(message("n-headless"));
        await tried("n-headless");
        console.info("n: the item as Inventory has it");
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release(true);
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native pass found due, delivered and got accepted, with each message that was not and why; what
// the incumbent's counted; and the facts the native one recorded.
const RECEIPTS: string[] = [
  "a-contended=contended | ran 0 0 0",
  "a-empty=ran 0 0 0 | 0 | ",
  "a-again=not due",
  "b-wordy=ran 1 1 1 | 1 | b-wordy+inventory-listings.registered lst_b-wordy+listing.created",
  "b-plain=ran 1 1 1 | 1 | b-plain+inventory-listings.registered lst_b-plain+listing.created",
  "b-second=ran 1 1 1 | 1 | b-plain+inventory-listings.registered lst_b-second+listing.created",
  "b-beside=ran 1 0 0 requeued.imr_b-beside.1=listing-rejected | 1 | ",
  "b-removed=ran 1 1 1 | 1 | b-beside+inventory-listings.registered lst_b-beside+listing.created",
  "b-agreed=ran 1 1 1 | 1 | b-agreed+inventory-listings.registered lst_b-agreed+listing.created",
  "b-founder=ran 1 1 1 | 1 | b-founder+inventory-listings.registered lst_b-founder+listing.created",
  "b-moved=ran 1 1 1 | 1 | b-moved+inventory-listings.registered lst_b-moved+listing.created",
  "b-asked=ran 1 1 1 | 1 | b-asked+inventory-listings.registered lst_b-asked+listing.created",
  "c-graded=ran 1 1 1 | 1 | c-graded+inventory-listings.registered lst_c-graded+listing.created",
  "c-spaced=ran 1 1 1 | 1 | c-spaced+inventory-listings.registered lst_c-spaced+listing.created",
  "c-short=ran 1 1 1 | 1 | c-short+inventory-listings.registered lst_c-short+listing.created",
  "c-control=ran 1 1 1 | 1 | c-control+inventory-listings.registered lst_c-control+listing.created",
  "c-blank=ran 1 1 1 | 1 | c-blank+inventory-listings.registered lst_c-blank+listing.created",
  "c-numberless=ran 1 1 1 | 1 | c-numberless+inventory-listings.registered lst_c-numberless+listing.created",
  "c-added=ran 1 1 1 | 1 | c-graded+inventory-listings.registered lst_c-added+listing.created",
  "c-untrimmed=ran 1 0 0 failed.imr_c-untrimmed.1=inventory-draft-conflict | 1 | ",
  "c-uncounted=ran 1 0 0 requeued.imr_c-uncounted.1=listing-rejected | 1 | ",
  "c-plain-population=ran 1 1 1 | 1 | c-plain-population+inventory-listings.registered lst_c-plain-population+listing.created",
  "d-again=ran 1 1 1 | 1 | ",
  "d-changed=ran 1 0 0 failed.imr_b-plain.2=inventory-draft-conflict | 1 | ",
  "d-other-user=ran 1 0 0 failed.imr_d-other.1=inventory-draft-conflict | 1 | ",
  "d-malformed=ran 1 0 0 failed.imr_d-malformed-0.1=inventory-draft-conflict | 1 | ",
  "d-malformed=ran 1 0 0 failed.imr_d-malformed-1.1=inventory-draft-conflict | 1 | ",
  "d-malformed=ran 1 0 0 failed.imr_d-malformed-2.1=inventory-draft-conflict | 1 | ",
  "d-malformed=ran 1 0 0 failed.imr_d-malformed-3.1=inventory-draft-conflict | 1 | ",
  "e-ended=drain unconfirmed | ended | e-ended+inventory-listings.registered lst_e-ended+listing.created",
  "e-claimed=ran 0 0 0 | 0 | ",
  "e-replayed=ran 1 1 1 | 1 | ",
  "f-untouched=ran 1 1 1 | 1 | ",
  "f-priced=ran 1 0 0 failed.imr_f-priced.1=inventory-draft-conflict | 1 | ",
  "f-carded=ran 1 0 0 failed.imr_f-carded.1=inventory-draft-conflict | 1 | ",
  "f-other-user=ran 1 0 0 failed.imr_f-other-user.1=inventory-draft-conflict | 1 | ",
  "f-moved=ran 1 0 0 failed.imr_f-moved.1=inventory-draft-conflict | 1 | ",
  "g-unmeasured=ran 1 0 0 requeued.imr_g-bare.1=shipping-measure-pending | 1 | ",
  "g-waits=ran 0 0 0 | 0 | ",
  "g-measured=ran 1 1 1 | 1 | g-bare+inventory-listings.registered lst_g-bare+listing.created",
  "g-taken=ran 1 0 0 requeued.imr_g-taken.1=listing-rejected | 1 | ",
  "g-untaken=ran 1 1 1 | 1 | g-taken+inventory-listings.registered lst_g-taken+listing.created",
  "g-unlisted=ran 1 0 0 requeued.imr_g-unlisted.1=shipping-measure-pending | 1 | ",
  "g-unrecorded=ran 1 0 0 requeued.imr_g-unrecorded.1=unexpected-failure | 1 | ",
  "g-theirs=ran 1 0 0 requeued.imr_g-theirs.1=unexpected-failure | 1 | ",
  "g-supplied=ran 1 0 0 requeued.imr_g-supplied.1=unexpected-failure | 1 | ",
  "g-shelved=ran 1 0 0 requeued.imr_g-shelved.1=unexpected-failure | 1 | ",
  "g-new=ran 1 1 1 | 1 | g-new+inventory-listings.registered lst_g-new+listing.created",
  "g-closed=ran 1 0 0 requeued.imr_g-closed.1=unexpected-failure | 1 | ",
  "g-paused=ran 1 0 0 requeued.imr_g-paused.1=unexpected-failure | 1 | ",
  "g-nobody=ran 1 0 0 requeued.imr_g-nobody.1=unexpected-failure | 1 | ",
  "h-unguarded=ran 1 0 0 requeued.imr_h-unguarded.1=receipt-ledger-not-ready | 1 | ",
  "h-unguarded-back=ran 1 1 1 | 1 | h-unguarded+inventory-listings.registered lst_h-unguarded+listing.created",
  "h-unmigrated=ran 1 0 0 requeued.imr_h-unmigrated.1=receipt-ledger-not-ready | 1 | ",
  "h-unmigrated-back=ran 1 1 1 | 1 | h-unmigrated+inventory-listings.registered lst_h-unmigrated+listing.created",
  "h-catalog=ran 1 0 0 requeued.imr_h-catalog.1=unexpected-failure | 1 | ",
  "h-catalog-back=ran 1 1 1 | 1 | h-catalog+inventory-listings.registered lst_h-catalog+listing.created",
  "h-terms=ran 1 0 0 requeued.imr_h-terms.1=unexpected-failure | 1 | ",
  "h-terms-back=ran 1 1 1 | 1 | h-terms+inventory-listings.registered lst_h-terms+listing.created",
  "h-facts=ran 1 0 0 requeued.imr_h-facts.1=unexpected-failure | 1 | ",
  "h-facts-back=ran 1 1 1 | 1 | h-facts+inventory-listings.registered lst_h-facts+listing.created",
  "i-later=ran 1 1 1 | 1 | i-later+inventory-listings.registered lst_i-later+listing.created",
  "i-first=ran 1 1 1 | 1 | i-first+inventory-listings.registered lst_i-first+listing.created",
  "i-last=ran 1 1 1 | 1 | i-last+inventory-listings.registered lst_i-last+listing.created",
  "i-refused=ran 1 0 0 requeued.imr_i-refused.1=unexpected-failure | 1 | ",
  "i-refused=ran 1 0 0 requeued.imr_i-refused.2=unexpected-failure | 1 | ",
  "i-refused=ran 1 0 0 requeued.imr_i-refused.3=unexpected-failure | 1 | ",
  "i-refused=ran 1 0 0 requeued.imr_i-refused.4=unexpected-failure | 1 | ",
  "i-refused=ran 1 0 0 requeued.imr_i-refused.5=unexpected-failure | 1 | ",
  "i-refused=ran 1 0 0 requeued.imr_i-refused.6=unexpected-failure | 1 | ",
  "i-refused=ran 1 0 0 requeued.imr_i-refused.7=unexpected-failure | 1 | ",
  "i-refused=ran 1 0 0 requeued.imr_i-refused.8=unexpected-failure | 1 | ",
  "i-refused=ran 1 0 0 requeued.imr_i-refused.9=unexpected-failure | 1 | ",
  "i-refused=ran 1 0 0 requeued.imr_i-refused.83=unexpected-failure | 1 | ",
  "i-refused=ran 1 0 0 failed.imr_i-refused.84=unexpected-failure | 1 | ",
  "i-taken=ran 1 0 0 requeued.imr_i-taken.7=listing-rejected | 1 | ",
  "i-taken=ran 1 0 0 failed.imr_i-taken.8=listing-rejected | 1 | ",
  "i-unmeasured=ran 1 0 0 requeued.imr_i-unmeasured.99=shipping-measure-pending | 1 | ",
  "i-unmeasured=ran 1 0 0 failed.imr_i-unmeasured.100=shipping-measure-pending | 1 | ",
  "i-none=ran 0 0 0 | 0 | ",
  "j-taken=ran 1 0 0 | 1 | j-taken+inventory-listings.registered lst_j-taken+listing.created",
  "j-taken-again=ran 1 1 1 | 1 | ",
  "j-refused=ran 1 0 0 | 1 | ",
  "j-refused-again=ran 1 0 0 requeued.imr_j-refused.2=unexpected-failure | 1 | ",
  "j-idle=ran 0 0 0 | 0 | ",
  "j-lanes=ran 1 1 1, ran 1 1 1 | 1, 1 | j-one+inventory-listings.registered j-two+inventory-listings.registered lst_j-one+listing.created lst_j-two+listing.created",
  "j-shared=ran 1 0 0, ran 1 1 1 | 1, 1 | j-shared+inventory-listings.registered lst_j-shared+listing.created",
  "j-lease=lease lost | ",
  "j-lease-again=ran 1 1 1 | 1 | j-lease+inventory-listings.registered lst_j-lease+listing.created",
  "j-locked=ran 1 0 0 requeued.imr_j-locked.1=unexpected-failure | 1 | ",
  "j-unlocked=ran 1 1 1 | 1 | b-plain+inventory-listings.registered lst_j-locked+listing.created",
  "k-woken=ran 1 1 1 | 1 | 2 | k-woken+inventory-listings.registered lst_k-woken+listing.created",
  "l-native=ran 1 0 0 requeued.imr_l-native.1=unexpected-failure | 1 | 1 | l-native+inventory-listings.registered lst_l-native+listing.created",
  "l-incumbent=1 | ran 1 1 1 | 1 | l-incumbent+inventory-listings.registered lst_l-incumbent+listing.created",
  "m-reserved=ran 1 1 1 | 1 | m-reserved+inventory-listings.registered lst_m-reserved+listing.created",
  "m-unsettled=ran 1 0 0 requeued.imr_m-unsettled.1=unexpected-failure | 1 | ",
  "m-settled=ran 1 1 1 | 1 | m-unsettled+inventory-listings.registered lst_m-unsettled+listing.created",
  "m-kept=ran 1 0 0 requeued.imr_m-kept.1=unexpected-failure | 1 | ",
  "m-let-go=ran 1 1 1 | 1 | m-kept+inventory-listings.registered lst_m-kept+listing.created",
  "n-adjusted=ran 1 1 1 | 1 | n-adjusted+inventory-listings.registered lst_n-adjusted+listing.created",
  "n-added=ran 1 1 1 | 1 | n-adjusted+inventory-listings.registered lst_n-added+listing.created",
  "n-older=ran 1 1 1 | 1 | n-older+inventory-listings.registered lst_n-older+listing.created",
  "n-equal=ran 1 1 1 | 1 | n-equal+inventory-listings.registered lst_n-equal+listing.created",
  "n-newer=ran 1 1 1 | 1 | n-newer+inventory-listings.registered lst_n-newer+listing.created",
  "n-cost=ran 1 1 1 | 1 | n-cost+inventory-listings.registered lst_n-cost+listing.created",
  "n-unnamed=ran 1 1 1 | 1 | n-unnamed+inventory-listings.registered lst_n-unnamed+listing.created",
  "n-free=ran 1 0 0 requeued.imr_n-free.1=unexpected-failure | 1 | ",
  "n-lower=ran 1 0 0 requeued.imr_n-lower.1=unexpected-failure | 1 | ",
  "n-turned=ran 1 1 1 | 1 | n-turned+inventory-listings.registered lst_n-turned+listing.created",
  "n-unchosen=ran 1 0 0 failed.imr_n-unchosen.1=inventory-draft-conflict | 1 | ",
  "n-another=ran 1 0 0 failed.imr_n-another.1=inventory-draft-conflict | 1 | ",
  "n-mistaken=ran 1 0 0 failed.imr_n-mistaken.1=inventory-draft-conflict | 1 | ",
  "n-elsewhere=ran 1 1 1 | 1 | n-elsewhere+inventory-listings.registered lst_n-elsewhere+listing.created",
  "n-nowhere=ran 1 0 0 requeued.imr_n-nowhere.1=unexpected-failure | 1 | ",
  "n-headless=ran 1 0 0 requeued.imr_n-headless.1=unexpected-failure | 1 | ",
];
