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
import { module as commercialTermsModule } from "@chase-sets/commercial-terms";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplaceModule } from "../../../../index";
import { createMarketplaceCommercialTermsResolver } from "../../../../api";

const name = "marketplace_listing_stock_runner_parity";
const projection = "marketplace-listing-stock-reaction";
const keys = [projection + ":inventory:v1", projection + ":marketplace:v1"] as const;
const leaseName = "projection-group:marketplace." + projection;
/** The projection the reaction reads stock from, which TypeScript runs on both targets here. */
const supplyProjection = "marketplace-inventory-supply-projection";
const roles = [
  "listing_stock_inventory_reader",
  "listing_stock_marketplace_reader",
  "listing_stock_terms_reader",
  "listing_stock_target_writer",
  "listing_stock_lease_writer",
] as const;
const schemas = [
  "listing_stock_inventory_events",
  "listing_stock_native",
  "listing_stock_terms",
  "listing_stock_control",
  "listing_stock_incumbent",
  "incumbent_control",
] as const;
/** The schema each role reads or writes: the group reads the store it writes to. */
const reaches = [schemas[0], schemas[1], schemas[2], schemas[1], schemas[3]] as const;

function configuration() {
  const url = process.env.MARKETPLACE_LISTING_STOCK_RUNNER_URL,
    marker = process.env.MARKETPLACE_LISTING_STOCK_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_LISTING_STOCK_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_LISTING_STOCK_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_listing_stock_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_listing_stock_runner_parity$/u.test(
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
    throw new Error("invalid marketplace listing stock runner fixture");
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

// Commercial Terms has a pool of its own, as in the worker: a raise reads it
// while its own transaction is open.
async function setup(raw: PgTransactionalPool, termsRaw: PgTransactionalPool, marker: string, major: number) {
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
          [name, "marketplace-listing-stock-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${reaches[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${reaches[i]} TO ${role}`);
    }
  });
  const [inventory, native, terms, control, inc, otherControl] = schemas.map((schema) =>
    schemaPool(schema === "listing_stock_terms" ? termsRaw : raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  await inventory.query(composeModuleSchemaSql({ schemaSql: "" }));
  await terms.query(composeModuleSchemaSql(commercialTermsModule));
  // Marketplace's full schema, its event store among it: the group reads and
  // appends to listing streams there. Migrations, not that schema, create the
  // owner predicates' tables and the store's identity.
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(marketplaceModule));
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await target.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
    await target.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
    // Positions do not overlap, so each checkpoint names the source its member read.
    await target.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [store, reader] of [
    [inventory, roles[0]],
    [native, roles[1]],
  ] as const)
    await store.query(`GRANT SELECT ON event_store_events,event_store_events_global_position_seq TO ${reader}`);
  await terms.query(
    "GRANT SELECT ON commercial_terms_account_pages,platform_policy_documents TO listing_stock_terms_reader",
  );
  // The reaction reads the stock the supply projection keeps and that
  // projection's progress, and writes no projected row.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO listing_stock_target_writer;
        GRANT SELECT ON marketplace_supply_items,marketplace_supply_holds,marketplace_supply_locations TO listing_stock_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO listing_stock_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO listing_stock_target_writer;
        GRANT SELECT ON event_configuration_store_identity TO listing_stock_target_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations,event_request_terminals TO listing_stock_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_owner_stream_invalidations TO listing_stock_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO listing_stock_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO listing_stock_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO listing_stock_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO listing_stock_lease_writer",
  );
  return { inventory, native, terms, control, inc, otherControl, passwords };
}

type Stores = Readonly<{ inventory: PgTransactionalPool; terms: PgTransactionalPool }>;
// The worker builds both subscriptions from Marketplace's manifest and its
// listing services, whose fee terms come from Commercial Terms' own database.
function incumbent(target: PgTransactionalPool, { inventory, terms }: Stores) {
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createMarketplaceCommercialTermsResolver(terms),
  });
  const subscriptions = marketplaceModule.buildSubscriptions!(services);
  const matches = subscriptions.filter((s) => s.projectionName === projection);
  expect(matches.map((s) => [s.sourceContextName, s.handlerKind])).toEqual([
    ["inventory", "reaction"],
    ["marketplace", "reaction"],
  ]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("marketplace", target, s.sourceContextName === "inventory" ? inventory : target, s),
  );
  expect(runners.map((r) => [r.checkpointKey, r.checkpointBatchSize, r.errorPolicy])).toEqual(
    keys.map((key) => [key, 1, "strict-per-stream"]),
  );
  const groups = marketplaceModule.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const group = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...marketplaceModule,
          eventSubscriptions: [],
          eventReactions: marketplaceModule.eventReactions?.filter((r) => r.reactionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  ).find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1, handlerKind: "reaction" });
  const [supply, ...others] = subscriptions.filter((s) => s.projectionName === supplyProjection);
  expect(others).toEqual([]);
  return { group: group!, supply: createSubscriptionRunner("marketplace", target, inventory, supply!) };
}

async function leased<T>(
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
  lease = leaseName,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: lease, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the listing stock lease");
  return result.result;
}
const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const token = async (db: PgQueryable) =>
  String(
    (
      await all(db, "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1", [leaseName])
    )[0]?.fencing_token,
  );
const checkpoints = (db: PgQueryable) =>
  all(
    db,
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE projection_name=$1 ORDER BY c.checkpoint_key`,
    [projection],
  );
type StoredEvent = Record<string, unknown> & { stream_id: string; event_type: string; payload: string };
const resolved = /"termsResolvedAt": "([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}[.][0-9]{3}Z)"/gu;
// Every column of the target's events in the order of their positions. An id and
// a time are the appender's own: an id must have the store's shape and an event
// one time. So is the time a raise resolves its fee terms at, which is masked
// where the run made it.
async function events(db: PgQueryable) {
  const rows = (await all(
    db,
    `SELECT global_position::text,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload::text AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
  )) as StoredEvent[];
  return rows.map(
    (row): StoredEvent => ({
      ...row,
      payload: row.payload.replace(resolved, (text, time: string) =>
        Math.abs(Date.now() - Date.parse(time)) < 600_000 ? '"termsResolvedAt": "made"' : text,
      ),
    }),
  );
}
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
const predicates = (db: PgQueryable) =>
  all(
    db,
    "SELECT owner_stream_id,generation,status,affected_reservation_ids,updated_at>now()-interval '10 minutes' AS recent FROM event_owner_stream_invalidations ORDER BY owner_stream_id",
  );
// The row count of every table: a raise that wrote anywhere else would show. The
// incumbent also keeps a listing's snapshot, a cache the port does not write.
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
const ledger = (db: PgQueryable) =>
  all(
    db,
    "SELECT projection_key,event_id IS NOT NULL AS named,stream_id,stream_version,global_position,event_type,status FROM event_subscription_applications ORDER BY projection_key,global_position",
  );
// Every deterministic column. Only error_message differs by design. An event of
// the target's own store has its appender's id.
const quarantine = async (db: PgQueryable) => ({
  blocked: await all(
    db,
    "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
  ),
  poison: await all(
    db,
    "SELECT projection_key,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
  ),
});
const generation = async (db: PgQueryable) =>
  (
    await all(
      db,
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  )[0];

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "marketplace-listing-stock-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [inventory, marketplace, terms, target, control] = roles.map((role, i) => {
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
          JSON.stringify({ inventory, marketplace, terms, target, control, marker: config.marker, ...input }),
        );
        if (!(await done)) throw new Error("marketplace listing stock runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 96) throw new Error("invalid runner receipt");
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
  "raises listings that offer everything in stock natively with the incumbent's events, stream heads, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing marketplace listing stock fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href, terms: config.url.href });
    try {
      const { native, control, inc, otherControl, passwords, ...stores } = await setup(
        pools.admin,
        pools.terms,
        config.marker,
        config.major,
      );
      const { inventory, terms } = stores;
      const stock = createPostgresEventStore({ pool: inventory });
      const listings = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = {
        tenantId: "tnt_listing_stock_fixture",
        audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
      } as EventStoreContext;
      const at = "2026-12-01T03:00:00.000Z";
      type Data = Record<string, unknown>;
      type StoredFact = readonly [string, Data];
      const lst = (label: string) => "lst_01ARZ3NDEKTSV4RRFFQ69G" + label.padStart(4, "0");
      const listing = (label: string) => "marketplace.listing-" + lst(label);
      const inv = (label: string) => "inv_" + label;
      const item = (label: string) => "inventory.item-" + inv(label);
      const capacity = (label: string) => "marketplace.inventory-listing-capacity-" + inv(label);

      // Inventory's facts, which both sides read.
      const stored = (streamId: string, eventType: string, payload: Data, extra: object = {}) =>
        stock.appendToStream({
          streamId,
          expectedVersion: "any",
          context: { ...context, ...extra },
          events: [{ eventType, payload: payload as JsonObject }],
        });
      const stocked = (label: string, totalQuantity: number, accountId = "acc_seller") =>
        stored(item(label), "inventory.item.created", {
          itemId: inv(label),
          accountId,
          catalogItemId: "cat_1",
          productId: "cat_1::",
          selectedOptions: [],
          gradedCard: null,
          storageLocationId: "loc_1",
          totalQuantity,
          acquisitionCostAmount: null,
          acquisitionCostCurrencyCode: null,
        });
      const moved = (label: string, quantityDelta: unknown, extra?: object) =>
        stored(item(label), "inventory.item.adjusted", { itemId: inv(label), quantityDelta, reason: "count" }, extra);
      const hold = (id: string, kind: string, data: Data = {}) =>
        stored("inventory.hold-" + id, "inventory.hold." + kind, { holdId: id, ...data });
      const held = (id: string, label: string, quantity: number) =>
        hold(id, "placed", { accountId: "acc_seller", itemId: inv(label), quantity, purpose: "checkout", notes: null });

      // Marketplace's facts, the same on both targets.
      const wrote = async (streamId: string, prefix: string, ...facts: StoredFact[]) => {
        for (const store of listings)
          await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context,
            events: facts.map(([type, payload]) => ({ eventType: prefix + type, payload: payload as JsonObject })),
          });
      };
      const did = (label: string, ...facts: StoredFact[]) => wrote(listing(label), "marketplace.listing.", ...facts);
      const registered = (stockLabel: string, ...labels: string[]) =>
        wrote(capacity(stockLabel), "marketplace.", [
          "inventory-listings.registered",
          { inventoryItemId: inv(stockLabel), listingIds: labels.map(lst) },
        ]);
      const unlimited = { maxUnitsPerOrder: null, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null };
      const lock = (unitCount: number) => ({
        unitCount,
        terms: {
          marketplaceSalesFeePercentageBps: 500,
          marketplaceSalesFeeFixedAmount: "0.00",
          marketplaceSalesFeeCapAmount: null,
          shippingAllowancePercentageBps: 0,
          termsScheduleId: "cts_old",
          termsAgreementId: null,
          termsResolvedAt: at,
        },
        marketplaceSalesFeeUnitAmount: "0.50",
        sellerNetUnitAmount: "9.50",
        feeQuoteFingerprint: "10.00|0.50|9.50|0|cts_old|",
      });
      const quoted = {
        marketplaceSalesFeeUnitAmount: "0.50",
        sellerNetUnitAmount: "9.50",
        shippingAllowancePercentageBps: 0,
        termsScheduleId: "cts_old",
        termsAgreementId: null,
        termsResolvedAt: at,
        feeQuoteFingerprint: "10.00|0.50|9.50|0|cts_old|",
      };
      const address = {
        name: "Shop",
        company: null,
        line1: "1 Main St",
        line2: null,
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        country: "US",
        phone: null,
        email: null,
      };
      const created = (label: string, stockLabel: string, quantityCap: number, data: Data = {}): StoredFact => [
        "created",
        {
          listingId: lst(label),
          accountId: "acc_seller",
          inventoryItemId: inv(stockLabel),
          catalogItemId: "cat_1",
          productId: "cat_1::",
          itemLanguageCode: "en",
          itemTitle: "Card",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          productMeasureSnapshot: null,
          gradedCard: null,
          storageLocationName: "Main",
          shipFromCode: "AUS",
          shipFromAddress: address,
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          ...quoted,
          feeLocks: [lock(quantityCap)],
          quantityCap,
          followsStock: true,
          purchaseLimits: unlimited,
          evidenceRequirements: null,
          evidence: [],
          ...data,
        },
      ];
      const published = (label: string, sellerAccountId = "acc_seller"): StoredFact => [
        "published",
        { listingId: lst(label), sellerAccountId, publishedAt: at },
      ];
      /** A listing on sale that offers everything in stock, alone on an item of `total`. */
      const alone = async (label: string, total: number, data: Data = {}, cap = total) => {
        const accountId = (data.accountId as string | undefined) ?? "acc_seller";
        await did(label, created(label, label, cap, data), published(label, accountId));
        await registered(label, label);
        await stocked(label, total, accountId);
      };

      // Commercial Terms' tables, which both sides read.
      const account = (id: string, status = "active", founders: readonly [string, string] | [] = []) =>
        terms.query(
          `INSERT INTO commercial_terms_account_pages (account_id,name,display_name,account_type,status,founders_window_started_at,founders_window_ends_at,updated_at)
            VALUES ($1,'Shop','Shop','business',$2,$3,$4,$5)`,
          [id, status, founders[0] ?? null, founders[1] ?? null, at],
        );
      const policy = (
        id: string,
        key: string,
        value: Data,
        from = "2026-01-01T00:00:00Z",
        until: string | null = null,
      ) =>
        terms.query(
          `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at)
            VALUES ($1,$2,'commercial-terms','fixture','active',$3::text::jsonb,$4,$5,$4,$4)`,
          [id, "commercial-terms." + key, JSON.stringify(value), from, until],
        );
      const schedule = (fixed: string) => ({
        label: "Standard",
        marketplaceSalesFeePercentageBps: 950,
        marketplaceSalesFeeFixedAmount: fixed,
        marketplaceSalesFeeCapAmount: "50.00",
        shippingAllowancePercentageBps: 400,
      });
      const window = ["2026-01-01T00:00:00Z", "2099-01-01T00:00:00Z"] as const;
      /** A window that opened a minute ago and closes within the hour, mostly on one day. */
      const today = [-1, 59].map((minutes) => new Date(Date.now() + minutes * 60_000).toISOString());
      await account("acc_seller");
      await account("acc_agreed");
      await account("acc_founder", "active", window);
      await account("acc_unready", "active", [today[0]!, today[1]!]);
      await account("acc_closed", "suspended");
      await policy("cts_ended", "marketplace-sales-fee-schedule", schedule("9.99"), "2025-01-01T00:00:00Z", at);
      await policy("cts_now", "marketplace-sales-fee-schedule", schedule("0.30"), at);
      await policy("cts_later", "marketplace-sales-fee-schedule", schedule("9.99"), "2099-01-01T00:00:00Z");
      await policy("cta_agreed", "agreement.acc-agreed", {
        marketplaceSalesFeePercentageBps: 250,
        marketplaceSalesFeeFixedAmount: "0.05",
      });
      await policy("cta_founder", "agreement.acc-founder", {
        marketplaceSalesFeePercentageBps: 0,
        marketplaceSalesFeeFixedAmount: "0.00",
        shippingAllowancePercentageBps: 700,
      });

      // The supply projection both sides read stock from.
      const supplies = async () => {
        for (const [db, c] of [
          [native, control],
          [inc, otherControl],
        ] as const)
          await leased(
            c,
            "listing-stock-supply",
            (ctx) => incumbent(db, stores).supply.runOnce({ ...ctx, settleIdleCheckpoints: true }),
            "projection-group:marketplace." + supplyProjection,
          );
      };
      const ts = (db = inc, c = otherControl) =>
        leased(c, "listing-stock-incumbent", (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, stores).group).runOnce({
            ...ctx,
            settleIdleCheckpoints: true,
          }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "listing-stock-setup", (ctx) => rebuildProjectionGroup(incumbent(db, stores).group, ctx));

      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await predicates(native)).toEqual(await predicates(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        const reached = async (db: PgQueryable) => (await checkpoints(db)).map(({ owner: _, ...row }) => row);
        expect(await reached(native)).toEqual(await reached(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        // One raise resolves its terms once.
        for (const db of [native, inc])
          expect(
            await all(
              db,
              `SELECT stream_id FROM event_store_events WHERE event_type='marketplace.listing.quantity-cap-updated'
                AND performed_by_user_id='usr_marketplace_system' AND payload->'termsResolvedAt' IS DISTINCT FROM payload#>'{feeLocks,-1,terms,termsResolvedAt}'`,
            ),
          ).toEqual([]);
      }
      /** What each listing offers, with the units it locked fees for. */
      const offers = async (...labels: string[]) => {
        const last = new Map<string, string>();
        for (const event of await events(native)) {
          const data = JSON.parse(event.payload) as { quantityCap?: number; feeLocks?: { unitCount: number }[] };
          if (/[.]listing[.](created|quantity-cap-updated)$/u.test(event.event_type))
            last.set(
              event.stream_id,
              data.quantityCap + "=" + data.feeLocks?.map(({ unitCount }) => unitCount).join("+"),
            );
        }
        return labels.map((label) => last.get(listing(label)));
      };
      /** The fee, net and terms the last raise of a listing locked. */
      const locked = async (label: string) => {
        const raises = (await events(native)).filter(
          (event) =>
            event.stream_id === listing(label) && event.event_type === "marketplace.listing.quantity-cap-updated",
        );
        const data = JSON.parse(raises.at(-1)!.payload) as Data;
        return [
          data.marketplaceSalesFeeUnitAmount,
          data.sellerNetUnitAmount,
          data.shippingAllowancePercentageBps,
          data.termsScheduleId,
          data.termsAgreementId,
        ];
      };
      const raises = async () =>
        (await events(native)).filter((event) => event.performed_by_user_id === "usr_marketplace_system").length;
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
        return receipt;
      };
      await withProbe(config, passwords, async (probe) => {
        // The stock first, then two passes of each side: the second reads what the
        // first appended. The incumbent runs its two subscriptions at once, so a step
        // gives only one of them something to raise.
        const both = async (tag: string) => {
          await supplies();
          note(tag, await probe());
          note(tag + "-own", await probe());
          for (let i = 0; i < 2; i++) await ts();
          await parity();
        };
        const recoverUntilSettled = async (first?: string) => {
          const steps = first ? [first] : [];
          const settled = (step: string) =>
            step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
          for (let i = 0; i < 8 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
          return steps.join(",");
        };
        const incumbentSync = async () => {
          let settled = "completed";
          await leased(otherControl, "listing-stock-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, stores).group, ctx),
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          return settled;
        };
        const retryIncumbent = async (checkpoint: string, stream: string) =>
          String(
            (
              await leased(otherControl, "listing-stock-incumbent", (ctx) =>
                incumbent(inc, stores)
                  .group.subscriptionRunners.find((r) => r.checkpointKey === checkpoint)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );

        await both("empty");

        // Stock that is added raises the listing by what is not offered yet, and
        // the added units take the fee terms in force. A sale or a recount that
        // adds nothing raises nothing. The command leaves a fact's trace behind.
        await stored("inventory.storage-location-loc_1", "inventory.storage-location.created", {
          storageLocationId: "loc_1",
          accountId: "acc_seller",
          name: "Main",
          shipFromCode: "AUS",
          shipFromAddress: address,
        });
        await alone("A", 3);
        await both("a");
        await moved("A", 2, { trace: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" } });
        await both("a-added");
        expect(await offers("A")).toEqual(["5=3+2"]);
        expect(await locked("A")).toEqual(["1.25", "8.75", 400, "cts_now", null]);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toEqual([]);
        const kept = await raises();
        await moved("A", 0);
        await moved("none", null);
        await moved("none", 1);
        await moved("A", -1);
        await both("a-less");
        expect(await raises()).toBe(kept);
        await did("A", [
          "price-updated",
          { priceAmount: "1000.00", priceCurrencyCode: "USD", ...quoted, feeLocks: [lock(5)] },
        ]);
        await moved("A", 2);
        await both("a-priced");
        expect(await offers("A")).toEqual(["6=5+1"]);
        // The schedule's share of a dear card is capped.
        expect(await locked("A")).toEqual(["50.00", "950.00", 400, "cts_now", null]);
        console.info("a: added stock, its fee terms and what raises nothing");

        // A hold that ends frees its units, whichever way it ends.
        await alone("H", 4, {}, 1);
        await held("h1", "H", 2);
        await alone("K", 5, {}, 3);
        await held("h2", "K", 2);
        await both("h");
        expect(await offers("H", "K")).toEqual(["2=1+1", "3=3"]);
        await hold("h1", "released", { releasedAt: at, releaseReason: "checkout-cancelled" });
        await hold("h2", "expired", { expiredAt: at });
        await hold("h9", "released", { releasedAt: at, releaseReason: "manual" });
        await both("h-ended");
        expect(await offers("H", "K")).toEqual(["4=1+1+2", "5=3+2"]);
        console.info("h: a hold that ends");

        // Beside another listing of its item: B offers what C leaves, more once C
        // offers fewer or is withdrawn. Of two that follow stock the first in id
        // order takes it all. N was never registered, so its going on sale
        // registers it. D has a purchase limit, which a raise keeps. M is off sale,
        // and P sells a set number.
        await did("B", created("B", "S", 1), published("B"));
        await did("C", created("C", "S", 3, { followsStock: false }), published("C"));
        await registered("S", "B", "C");
        await stocked("S", 5);
        await did("E", created("E", "T", 1), published("E"));
        await did("F", created("F", "T", 1), published("F"));
        await registered("T", "E", "F");
        await stocked("T", 2);
        await did("N", created("N", "N", 1), published("N"));
        await stocked("N", 4);
        await alone("D", 2, { purchaseLimits: { ...unlimited, maxUnitsPerOrder: 1, maxUnitsPerDay: 2 } });
        await did("M", created("M", "M", 1), published("M"), ["paused", { reason: "seller" }]);
        await registered("M", "M");
        await stocked("M", 3);
        await alone("P", 3, { followsStock: false }, 1);
        await both("b");
        expect(await offers("B", "C", "E", "F", "N", "M", "P")).toEqual([
          "2=1+1",
          "3=3",
          "1=1",
          "1=1",
          "4=1+3",
          "1=1",
          "1=1",
        ]);
        await did("C", [
          "quantity-cap-updated",
          { quantityCap: 2, purchaseLimits: unlimited, ...quoted, feeLocks: [lock(2)] },
        ]);
        await both("b-beside");
        expect(await offers("B")).toEqual(["3=1+1+1"]);
        await moved("T", 3);
        await moved("D", 1);
        await moved("M", 1);
        await moved("P", 1);
        await both("b-fewer");
        expect(await offers("B", "E", "F", "D", "M", "P")).toEqual(["3=1+1+1", "4=1+3", "1=1", "3=2+1", "1=1", "1=1"]);
        await did("C", ["withdrawn", {}]);
        // P turns to offering everything, M goes back on sale.
        await did("P", [
          "quantity-cap-updated",
          { quantityCap: 1, followsStock: true, purchaseLimits: unlimited, ...quoted, feeLocks: [lock(1)] },
        ]);
        await did("M", published("M"));
        await both("b-withdrawn");
        expect(await offers("B", "M", "P")).toEqual(["5=1+1+1+2", "4=1+3", "4=1+3"]);
        console.info("b: other listings of the item, and one that goes on sale");

        // One that waits for photos follows stock for its seller's channels, and QB leaves QC what it offers there.
        const waits: StoredFact = ["paused", { reason: "photos-missing" }];
        await alone("QA", 4, {}, 1);
        await did("QA", waits);
        await did("QB", created("QB", "QC", 1), published("QB"));
        await did("QC", created("QC", "QC", 2, { followsStock: false }), published("QC"), waits);
        await registered("QC", "QB", "QC");
        await stocked("QC", 5);
        await both("q");
        expect(await offers("QA", "QB", "QC")).toEqual(["4=1+3", "3=1+2", "2=2"]);
        await moved("QA", 2);
        await both("q-added");
        expect(await offers("QA")).toEqual(["6=1+3+2"]);
        console.info("q: listings that wait for photos");

        // Each account's own terms: an agreement before the schedule, one value
        // at a time, and a founder's.
        await alone("G", 1, { accountId: "acc_agreed" });
        await alone("J", 1, { accountId: "acc_founder" });
        await both("t");
        await moved("G", 1);
        await moved("J", 1);
        await both("t-added");
        expect(await locked("G")).toEqual(["0.30", "9.70", 400, "cts_now", "cta_agreed"]);
        expect(await locked("J")).toEqual(["0.00", "10.00", 700, "cts_now", "cta_founder"]);
        console.info("t: an agreement's terms and a founder's");

        // The stock is another projection's. A fact it has not applied yet waits,
        // without a quarantine.
        await moved("A", 1);
        const waiting = await events(native);
        note("w", await probe());
        expect(await events(native)).toEqual(waiting);
        expect((await quarantine(native)).poison).toEqual([]);
        await both("w-supplied");
        expect(await offers("A")).toEqual(["7=5+1+1"]);
        // So does a seller Commercial Terms does not have yet, for whom the
        // incumbent's worker asks Identity.
        await alone("V", 1, { accountId: "acc_new" });
        await both("v");
        await moved("V", 1);
        await supplies();
        note("v-unknown", await probe());
        expect((await quarantine(native)).poison).toEqual([]);
        await account("acc_new");
        await both("v-known");
        expect(await offers("V")).toEqual(["2=1+1"]);
        console.info("w: what a fact waits for");

        // Hand the leased checkpoints to the incumbent on the native target and back.
        const before = await token(control);
        await moved("A", 1);
        await supplies();
        for (let i = 0; i < 2; i++) {
          await ts(native, control);
          await ts();
        }
        await parity();
        expect(BigInt(await token(control))).toBeGreaterThan(BigInt(before));
        for (const row of await checkpoints(native)) expect(row.owner).toBe("listing-stock-incumbent");
        const handedBack = await token(control);
        await moved("A", 1);
        await both("i");
        expect(BigInt(await token(control))).toBeGreaterThan(BigInt(handedBack));
        for (const row of await checkpoints(native)) expect(row.owner).toBe("listing-stock-native");
        expect(await offers("A")).toEqual(["9=5+1+1+1+1"]);
        console.info("i: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker replays every fact. Everything in stock is
        // offered already, so a replay raises nothing.
        const lost = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=ANY($1::text[])", [
              keys,
            ]);
        };
        const settled = await events(native);
        await lost();
        note("f-steps", await recoverUntilSettled());
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("g-steps", await recoverUntilSettled(await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(settled);
        note("g-after", await probe());
        console.info("f: replay and an operator's rebuild raise nothing");

        // A value no command writes stops the native group and quarantines nothing.
        await moved("K", { added: 1 });
        note("s", await probe());
        expect((await quarantine(native)).poison).toEqual([]);
        await inventory.query(
          `UPDATE event_store_events SET payload=payload||'{"quantityDelta":1}' WHERE stream_id=$1 AND jsonb_typeof(payload->'quantityDelta')='object'`,
          [item("K")],
        );
        await both("s-corrected");
        expect(await offers("K")).toEqual(["6=3+2+1"]);
        console.info("s: a value this port does not bind stalls without a quarantine");

        // What the incumbent refuses quarantines the fact's stream on both sides: a
        // founder without a free agreement, a suspended seller, a listing without a
        // price and fee locks that do not cover the cap.
        const refused = ["U", "W", "Q", "R"] as const;
        await alone("U", 1, { accountId: "acc_unready" });
        await alone("W", 1, { accountId: "acc_closed" });
        await alone("Q", 1, { priceAmount: null });
        await alone("R", 2, { feeLocks: [lock(1)] });
        await both("r");
        for (const label of refused) await moved(label, 1);
        await both("r-refused");
        expect(await offers(...refused)).toEqual(["1=1", "1=1", "1=1", "2=1"]);
        const quarantined = async () =>
          (await quarantine(native)).blocked.filter((row) => row.state === "blocked").map((row) => row.stream_id);
        expect(await quarantined()).toEqual([...refused].sort().map(item));
        // Two schedules in force are refused too. Once one is gone, a retry applies
        // the fact and what it deferred.
        await policy("cts_twice", "marketplace-sales-fee-schedule", schedule("0.40"), at);
        await moved("D", 1);
        await both("r-twice");
        await terms.query("UPDATE platform_policy_documents SET status='archived' WHERE document_id='cts_twice'");
        await moved("D", 1);
        await both("r-deferred");
        expect(await offers("D")).toEqual(["3=2+1"]);
        for (const label of ["D", "U", "A"]) {
          note("r-retry-" + label, await probe({ retry: item(label), checkpoint: keys[0] }));
          note("r-retry-incumbent-" + label, await retryIncumbent(keys[0], item(label)));
        }
        await parity();
        expect(await offers("D", "U")).toEqual(["5=2+1+2", "1=1"]);
        expect(await quarantined()).toEqual([...refused].sort().map(item));
        console.info("r: refusals quarantine the same streams; a retry applies the fact and what it deferred");

        // A lost recovery marker with blocked streams.
        await lost();
        note("e-steps", await recoverUntilSettled());
        note("e-incumbent", await incumbentSync());
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0",
        "empty-own=applied 0:0:0 0:0:0",
        "a=applied 2:0:0 1003:1:0",
        "a-own=applied 2:0:0 1003:0:0",
        "a-added=applied 3:1:0 1005:1:0",
        "a-added-own=applied 3:0:0 1005:0:0",
        "a-less=applied 7:4:0 1005:0:0",
        "a-less-own=applied 7:0:0 1005:0:0",
        "a-priced=applied 8:1:0 1008:1:0",
        "a-priced-own=applied 8:0:0 1008:0:0",
        "h=applied 12:0:0 1014:2:0",
        "h-own=applied 12:0:0 1016:1:0",
        "h-ended=applied 15:3:0 1020:2:0",
        "h-ended-own=applied 15:0:0 1020:0:0",
        "b=applied 21:0:0 1042:8:0",
        "b-own=applied 21:0:0 1047:2:0",
        "b-beside=applied 21:0:0 1048:1:0",
        "b-beside-own=applied 21:0:0 1050:1:0",
        "b-fewer=applied 25:4:0 1054:2:0",
        "b-fewer-own=applied 25:0:0 1054:0:0",
        "b-withdrawn=applied 25:0:0 1057:3:0",
        "b-withdrawn-own=applied 25:0:0 1063:3:0",
        "q=applied 27:0:0 1073:3:0",
        "q-own=applied 27:0:0 1077:2:0",
        "q-added=applied 28:1:0 1079:1:0",
        "q-added-own=applied 28:0:0 1079:0:0",
        "t=applied 30:0:0 1085:2:0",
        "t-own=applied 30:0:0 1085:0:0",
        "t-added=applied 32:2:0 1089:2:0",
        "t-added-own=applied 32:0:0 1089:0:0",
        "w=waiting",
        "w-supplied=applied 33:1:0 1091:1:0",
        "w-supplied-own=applied 33:0:0 1091:0:0",
        "v=applied 34:0:0 1094:1:0",
        "v-own=applied 34:0:0 1094:0:0",
        "v-unknown=page refused",
        "v-known=applied 35:1:0 1096:1:0",
        "v-known-own=applied 35:0:0 1096:0:0",
        "i=applied 37:1:0 1100:1:0",
        "i-own=applied 37:0:0 1100:0:0",
        "f-steps=reset,completed 37:20:0 1100:43:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "g-steps=reset,completed 37:20:0 1100:43:0",
        "g-after=applied 37:0:0 1100:0:0",
        "s=page refused",
        "s-corrected=applied 38:1:0 1102:1:0",
        "s-corrected-own=applied 38:0:0 1102:0:0",
        "r=applied 42:0:0 1114:4:0",
        "r-own=applied 42:0:0 1114:0:0",
        "r-refused=applied 46:4:4 1114:0:0",
        "r-refused-own=applied 46:0:4 1114:0:0",
        "r-twice=applied 47:1:5 1114:0:0",
        "r-twice-own=applied 47:0:5 1114:0:0",
        "r-deferred=applied 48:1:5 1114:0:0",
        "r-deferred-own=applied 48:0:5 1114:0:0",
        "r-retry-D=resolved",
        "r-retry-incumbent-D=resolved",
        "r-retry-U=still blocked",
        "r-retry-incumbent-U=still-blocked",
        "r-retry-A=already resolved",
        "r-retry-incumbent-A=already-resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'marketplace.marketplace-listing-stock-reaction' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
