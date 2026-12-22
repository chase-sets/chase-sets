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
import { module as orderingModule } from "../../../../index";

const name = "ordering_marketplace_supply_runner_parity";
const projection = "ordering-marketplace-supply-input-projection";
// By manifest order: Marketplace (30), then Catalog (31).
const keys = [projection + ":marketplace:v3", projection + ":catalog:v1"] as const;
const leaseName = "projection-group:ordering." + projection;
const channel = "platform_event_store_commits";
// Marketplace and Catalog facts live in separate source schemas, each with its own reader.
const roles = [
  "market_supply_listing_reader",
  "market_supply_measure_reader",
  "market_supply_target_writer",
  "market_supply_lease_writer",
] as const;
const schemas = [
  "market_supply_listing_events",
  "market_supply_measure_events",
  "market_supply_native",
  "market_supply_control",
  "market_supply_incumbent",
  "incumbent_control",
] as const;
const inputs = {
  ordering_market_listing_inputs: "listing_id",
  ordering_seller_listing_availability_inputs: "account_id",
  ordering_seller_order_capacity_inputs: "seller_account_id",
  ordering_seller_open_order_claims: "order_id",
} as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.ORDERING_MARKETPLACE_SUPPLY_RUNNER_URL,
    marker = process.env.ORDERING_MARKETPLACE_SUPPLY_RUNNER_MARKER,
    binary = process.env.ORDERING_MARKETPLACE_SUPPLY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.ORDERING_MARKETPLACE_SUPPLY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/ordering_marketplace_supply_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/ordering_marketplace_supply_runner_parity$/u.test(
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
    throw new Error("invalid ordering marketplace supply runner fixture");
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
          [name, "ordering-marketplace-supply-runner-parity:" + marker, roles, major],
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
  const [marketplace, catalog, native, control, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [marketplace, catalog]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Positions start apart, so each checkpoint names the source its member read.
  await catalog.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  // Ordering's full schema, its event store among it: the seller's signal is
  // read and appended there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(orderingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [events, role] of [
    [marketplace, "market_supply_listing_reader"],
    [catalog, "market_supply_measure_reader"],
  ] as const)
    await events.query(`GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${role}`);
  // A pass upserts and updates its inputs, counts the claims the command side
  // keeps, stages and purges Product Measure parts, and appends the signal. It
  // never deletes a row of its own, nor changes a stored event.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ordering_market_listing_inputs,ordering_seller_listing_availability_inputs,ordering_seller_order_capacity_inputs TO market_supply_target_writer;
        GRANT SELECT ON ordering_seller_open_order_claims TO market_supply_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO market_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO market_supply_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO market_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_projection_measure_publication_parts TO market_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO market_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO market_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO market_supply_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO market_supply_lease_writer",
  );
  return { marketplace, catalog, native, control, inc, otherControl, passwords };
}

type Sources = { marketplace: PgTransactionalPool; catalog: PgTransactionalPool };
// The worker builds both subscriptions from Ordering's module, with the
// seller's capacity signal; the runner reads each source from a separate schema
// here so the native side can hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = orderingModule.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  });
  const matches = orderingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual(["catalog", "marketplace"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("ordering", target, sources[s.sourceContextName as keyof Sources], s),
  );
  const groups = orderingModule.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "ordering",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...orderingModule,
          eventSubscriptions: orderingModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          eventReactions: [],
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group?.subscriptionRunners.map((r) => [r.errorPolicy, r.checkpointBatchSize])).toEqual([
    ["strict-per-stream", 100],
    ["strict-per-stream", 100],
  ]);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the ordering marketplace supply lease");
  return result.result;
}
async function token(db: PgQueryable) {
  const { rows } = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return BigInt(rows[0]?.fencing_token ?? 0);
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
// Every column of the inputs, the claims and the staged parts, as text.
async function rows(db: PgQueryable) {
  const all: Record<string, string[]> = {};
  for (const [table, order] of Object.entries(inputs))
    all[table] = (await db.query<{ row: string }>(`SELECT t::text AS row FROM ${table} t ORDER BY ${order}`)).rows.map(
      ({ row }) => row,
    );
  all.parts = (
    await db.query<{ row: string }>(
      `SELECT concat_ws(' ',checkpoint_key,stream_id,stream_version,payload::text) AS row
        FROM event_projection_measure_publication_parts ORDER BY checkpoint_key,stream_id,stream_version`,
    )
  ).rows.map(({ row }) => row);
  return all;
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time.
async function events(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; event_type: string; payload: string; trace_id: string | null }>(
      `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
    )
  ).rows;
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
    )
  ).rows;
}
// The row count of every table: a write anywhere else would show.
async function counts(db: PgQueryable) {
  const { rows } = await db.query<{ name: string }>(
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const { rows: counted } = await db.query(
    rows.map(({ name }) => `SELECT '${name}' AS name,count(*)::int AS count FROM "${name}"`).join(" UNION ALL "),
  );
  return counted;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantine(db: PgQueryable) {
  return {
    blocked: (
      await db.query<{ projection_key: string; stream_id: string; deferred_event_count: number }>(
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

function measure(catalogItemId: string, productId: string, extra: Partial<ProductMeasureSnapshot> = {}) {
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string; wakes?: true };
type Probe = (input?: ProbeInput) => Promise<string>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "ordering-marketplace-supply-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [marketplace, catalog, target, control] = roles.map((role, i) => {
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
      const probe: Probe = async (input = {}) => {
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
        proc.stdin.end(JSON.stringify({ marketplace, catalog, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("ordering marketplace supply runner exited without receipt");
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
  "keeps Ordering's Marketplace supply inputs natively with the incumbent's rows, staged parts, capacity signals, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing ordering marketplace supply fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl } = fixture;
      const sources = { marketplace: fixture.marketplace, catalog: fixture.catalog };
      const targets = [native, inc] as const;

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it. The fixture's own facts
      // wake too; only Ordering's are the group's.
      const wakes: unknown[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        // An untraced append's correlation is its first event's id.
        const minted = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(String(rest.correlationId));
        wakes.push({ ...rest, correlationId: minted ? "event" : rest.correlationId, emitted: typeof emittedAt });
      });
      await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return wakes.splice(0);
      };

      const stores = {
        marketplace: createPostgresEventStore({ pool: sources.marketplace }),
        catalog: createPostgresEventStore({ pool: sources.catalog }),
      };
      const ordering = createPostgresEventStore({ pool: native });
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_supply_fixture",
          audit: { performedByUserId: "usr_seller", forAccountId: "acc_s" },
          ...extra,
        }) as EventStoreContext;
      const append = (
        source: keyof Sources,
        streamId: string,
        eventType: string,
        payload: Record<string, unknown>,
        extra?: object,
      ) =>
        stores[source].appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType, payload: payload as JsonObject }],
        });
      const listing = (id: string, type: string, payload: Record<string, unknown> = {}) =>
        append("marketplace", "marketplace.listing-" + id, "marketplace.listing." + type, payload);
      const availability = (account: string, type: "disabled" | "enabled") =>
        append(
          "marketplace",
          "marketplace.seller-listing-availability-" + account,
          "marketplace.seller-listing-availability." + type,
          { accountId: account },
        );
      const capacity = (seller: unknown, cap: unknown, extra?: object) =>
        append(
          "marketplace",
          "marketplace.seller-order-capacity-" + String(seller),
          "marketplace.seller-order-capacity." + (cap === null ? "cleared" : "set"),
          { accountId: seller, ...(cap === null ? {} : { maxOpenOrders: cap }) },
          extra,
        );
      const measures = (item: string, type: string, payload: Record<string, unknown>) =>
        append("catalog", "catalog.product-measures-" + item, "catalog.catalog-item.product-measures-" + type, payload);
      // Only what a created listing must have: each fallback applies.
      const created = (id: string, data: object = {}) => ({
        listingId: id,
        accountId: "acc_s",
        inventoryItemId: "itm_1",
        catalogItemId: "cat_a",
        productId: "prd_1",
        shipFromAddress: { postalCode: "10001", b: 1, a: [1, null] },
        priceAmount: "12.50",
        termsResolvedAt: "2026-12-01T00:00:00.123Z",
        quantityCap: 3,
        ...data,
      });
      const fees = {
        marketplaceSalesFeeUnitAmount: "1.25",
        sellerNetUnitAmount: "11.25",
        shippingAllowancePercentageBps: 0,
        termsScheduleId: "sch_1",
        termsAgreementId: "agr_1",
        termsResolvedAt: "2026-12-02T00:00:00Z",
        feeLocks: [{ quantity: 1, bps: 0, note: "\u00e9\u2028" }],
      };
      // What the checkout command leaves behind.
      const claimed = async (seller: string, ...ids: string[]) => {
        for (const db of targets)
          for (const id of ids)
            await db.query(
              "INSERT INTO ordering_seller_open_order_claims VALUES ($1,$2,'claimed','2026-12-01T00:00:00Z',NULL)",
              [id, seller],
            );
      };
      const signals = (seller: string) => "ordering.seller-capacity-" + seller;
      // Ordering's own facts are appended to the native target's store, and the
      // same rows copied to the incumbent's, so both allocate the same positions
      // to the signals they append next.
      const signalled = async (seller: string, type: string) => {
        const streamId = signals(seller);
        await ordering.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(),
          events: [{ eventType: "ordering.seller-capacity." + type, payload: { accountId: seller } }],
        });
        await pools.admin.query(
          `INSERT INTO market_supply_incumbent.event_store_streams SELECT * FROM market_supply_native.event_store_streams WHERE stream_id=$1
            ON CONFLICT (stream_id) DO UPDATE SET current_version=EXCLUDED.current_version,updated_at=EXCLUDED.updated_at`,
          [streamId],
        );
        await pools.admin.query(
          `INSERT INTO market_supply_incumbent.event_store_events SELECT * FROM market_supply_native.event_store_events e WHERE stream_id=$1
            AND NOT EXISTS (SELECT FROM market_supply_incumbent.event_store_events o WHERE o.stream_id=e.stream_id AND o.stream_version=e.stream_version)`,
          [streamId],
        );
        await pools.admin.query(
          "SELECT setval('market_supply_incumbent.event_store_events_global_position_seq',(SELECT last_value FROM market_supply_native.event_store_events_global_position_seq))",
        );
      };

      const ts = (db = inc, c = otherControl) =>
        leased(c, "market-supply-incumbent", (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "market-supply-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        const applied = await ledger(native);
        expect(applied).toEqual(await ledger(inc));
        // A projection's row records no positions, whatever it appended.
        for (const row of applied) expect(row).toMatchObject({ output_global_positions: null });
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      const listings = async () =>
        (
          await native.query<{ row: string }>(
            `SELECT concat_ws(' ',listing_id,status,seller_listing_availability_status,price_amount,listing_stream_version,quantity_cap,
              coalesce(max_units_per_order::text,'-'),coalesce(graded_card::text,'-'),product_measure_snapshot->>'measureVersion') AS row
              FROM ordering_market_listing_inputs ORDER BY listing_id`,
          )
        ).rows.map(({ row }) => row);
      // The signals so far, in order.
      const signalsSoFar = async () =>
        (await events(native)).map((event) => [
          event.stream_id.slice("ordering.seller-capacity-".length),
          event.event_type.slice("ordering.seller-capacity.".length),
        ]);
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: Probe, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "market-supply-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      const loseMarker = async (key: string) => {
        for (const db of targets)
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
      };
      const retryIncumbent = async (key: string, stream: string) =>
        String(
          (
            await leased(otherControl, "market-supply-incumbent", (ctx) =>
              incumbent(inc, sources)
                .subscriptionRunners.find((r) => r.checkpointKey === key)!
                .retryBlockedStream(stream, ctx),
            )
          ).state,
        );
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Listings created in full, with only what they must have, and with
        // members of other shapes; created again over an older version and
        // under a newer one; prices, caps, limits and certifications with and
        // without their optional members; every status; facts for no row; a
        // stream whose id lacks the listing prefix; and a type not subscribed.
        await listing(
          "lst_1",
          "created",
          created("lst_1", {
            itemTitle: "Card \u00e9\u2028",
            itemSubtitle: null,
            selectedOptions: [{ optionId: "nm", dimensionId: "condition" }],
            productSummary: "Foil",
            productMeasureSnapshot: { productId: "prd_1", stale: true, weight: 1.5e-7 },
            gradedCard: { grade: "9", certificationNumber: null, b: 1, a: 1e21 },
            storageLocationName: "Shelf 1",
            shipFromCode: "NYC",
            priceCurrencyCode: "USD",
            purchaseLimits: { maxUnitsPerOrder: 1, maxUnitsPerDay: 2, maxUnitsPerCustomerAccount: 3 },
            ...fees,
          }),
        );
        await listing("lst_2", "created", created("lst_2", { catalogItemId: "cat_b", productId: "prd_b1" }));
        await listing(
          "lst_3",
          "created",
          created("lst_3", {
            accountId: "acc_t",
            selectedOptions: "x",
            productMeasureSnapshot: "text",
            gradedCard: [],
            shippingAllowancePercentageBps: null,
            feeLocks: {},
            purchaseLimits: 5,
            priceAmount: 3,
            quantityCap: "2",
          }),
        );
        await listing("lst_1", "created", created("lst_1", { ...fees, priceAmount: "13.00", gradedCard: { b: 1 } }));
        await listing("lst_other", "created", created("lst_1", { priceAmount: "99.00" }));
        await listing("lst_1", "price-updated", { priceAmount: "11.00", priceCurrencyCode: "EUR", ...fees });
        await listing("lst_2", "price-updated", { priceAmount: 4, termsResolvedAt: "2026-12-03T00:00:00Z" });
        await listing("lst_1", "quantity-cap-updated", { quantityCap: 7, ...fees });
        await listing("lst_2", "quantity-cap-updated", {
          quantityCap: 0,
          termsResolvedAt: "2026-12-03T00:00:00Z",
          purchaseLimits: { maxUnitsPerOrder: 4, maxUnitsPerDay: null },
        });
        await listing("lst_3", "quantity-cap-updated", {
          quantityCap: 5,
          termsResolvedAt: "2026-12-03T00:00:00Z",
          purchaseLimits: null,
        });
        await listing("lst_1", "purchase-limits-updated", {
          purchaseLimits: { maxUnitsPerOrder: 5, maxUnitsPerDay: 6, maxUnitsPerCustomerAccount: 7 },
        });
        await listing("lst_3", "purchase-limits-updated", { purchaseLimits: {} });
        await listing("lst_1", "certification-number-set", { certificationNumber: 123 });
        await listing("lst_2", "certification-number-set", { certificationNumber: "A1" });
        await listing("lst_1", "published");
        await listing("lst_1", "paused");
        await listing("lst_2", "published");
        await listing("lst_3", "withdrawn");
        await listing("lst_none", "withdrawn");
        await listing("lst_1", "photos-added", { evidence: [] });
        await append("marketplace", "marketplace.listings-lst_1", "marketplace.listing.withdrawn", {});
        note("a", await probe());
        await ts();
        await parity();
        note("a-listings", JSON.stringify(await listings()));

        // A seller who stops listing hides what they have and what they create
        // next, a listing created again keeps the row's own availability, and a
        // seller who lists again shows both.
        await availability("acc_t", "disabled");
        await listing("lst_4", "created", created("lst_4", { accountId: "acc_t" }));
        await availability("acc_u", "disabled");
        await listing("lst_5", "created", created("lst_5", { accountId: "acc_u" }));
        await availability("acc_u", "enabled");
        await listing("lst_5", "created", created("lst_5", { accountId: "acc_t", priceAmount: "6.00" }));
        note("b", await probe());
        await ts();
        await parity();
        note("b-listings", JSON.stringify(await listings()));
        console.info("a, b: listings and seller availability");

        // A cap below, above and at the seller's Open Orders, a cap of none at
        // all, one cleared for a seller never signalled, and one that changes
        // without a crossing. A host given no wake contexts notifies nobody.
        await claimed("acc_s", "ord_1", "ord_2");
        await capacity("acc_s", 1);
        await capacity("acc_s", 2);
        await capacity("acc_s", 3);
        const traced = "4bf92f3577b34da6a3ce929d0e0e4736";
        await capacity("acc_s", "2", {
          trace: {
            traceId: traced,
            spanId: "00f067aa0ba902b7",
            parentSpanId: "b7ad6b7169203331",
            traceState: "vendor=1",
          },
        });
        await capacity("acc_t", 0);
        await capacity("acc_t", null);
        await capacity("acc_new", null);
        await capacity("acc_uncrossed", 5);
        await drainWakes();
        note("c", await probe());
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await signalsSoFar()).toEqual([
          ["acc_s", "reached"],
          ["acc_s", "cleared"],
          ["acc_s", "reached"],
          ["acc_t", "reached"],
          ["acc_t", "cleared"],
        ]);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toMatchObject([
          { stream_id: signals("acc_s"), trace_id: traced },
        ]);
        console.info("c: each crossing of a seller's cap is signalled once");

        // Product Measures: a resolved item, a listing of it whose product has
        // none, a two-part publication completed, and a part left staged.
        await listing(
          "lst_6",
          "created",
          created("lst_6", { productId: "prd_gone", productMeasureSnapshot: { a: 1 } }),
        );
        await measures("cat_a", "resolved", {
          catalogItemId: "cat_a",
          products: [measure("cat_a", "prd_1", { unitWeightOunces: 1e21 }), measure("cat_a", "prd_9")],
        });
        const parts = [[measure("cat_b", "prd_b2")], [measure("cat_b", "prd_b1")]];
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
        note("d", await probe());
        await ts();
        await parity();
        expect((await rows(native)).parts).toHaveLength(1);
        note("d-listings", JSON.stringify(await listings()));
        console.info("d: Product Measures staged, assembled and replaced");

        // Hand the group's leased checkpoints to the incumbent on the native
        // target and back; each side signals the crossing that follows the other's.
        await listing("lst_2", "paused");
        await capacity("acc_s", null);
        await measures("cat_a", "resolved", { catalogItemId: "cat_a", products: {} });
        const before = await token(control);
        note("h-incumbent", String((await ts(native, control)).processed));
        const handed = await token(control);
        expect(handed).toBeGreaterThan(before);
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(Array(2).fill("market-supply-incumbent"));
        await ts();
        await parity();
        await listing("lst_2", "published");
        await capacity("acc_s", 2);
        await measures("cat_a", "resolved", { catalogItemId: "cat_a", products: [measure("cat_a", "prd_1")] });
        note("h-native", await probe());
        expect(await token(control)).toBeGreaterThan(handed);
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(Array(2).fill("market-supply-native"));
        await ts();
        await parity();
        expect((await signalsSoFar()).slice(5)).toEqual([
          ["acc_s", "cleared"],
          ["acc_s", "reached"],
        ]);
        console.info("h: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Ordering as a wake context notifies as the incumbent does.
        await capacity("acc_s", 9);
        await capacity("acc_t", 0, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toMatchObject([
          { correlationId: "event", emitted: "string", payload: { eventTypes: ["ordering.seller-capacity.cleared"] } },
          { correlationId: "0af7651916cd43dd8448eb211c80319c", payload: { sourceContextName: "ordering" } },
        ]);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker on one member clears the staged parts and
        // replays both over the kept rows. Each cap is set again in turn, so
        // both sides signal its crossings again.
        const kept = (await events(native)).length;
        await loseMarker(keys[1]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        note("f-signals", String((await events(native)).length - kept));
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        // An operator's rebuild does the same to a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "market-supply-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("f, g: a replay and an operator's rebuild repeat the incumbent's rows and signals");

        // The seller's stream moves between the read and the append. The page
        // rolls back and quarantines nothing, and the same pass applies the cap
        // again: it reads the moved stream and signals at its new version.
        await signalled("acc_race", "reached");
        await capacity("acc_race", null);
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','ordering','ordering.seller-capacity','ordering.seller-capacity.reached','{"accountId":"acc_race"}',h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [signals("acc_race")],
          );
        const holder = await native.connect();
        let raced: Promise<string>;
        try {
          await holder.query("BEGIN");
          await move(holder);
          raced = probe();
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename='market_supply_target_writer' AND wait_event_type='Lock'",
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the seller's stream");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await holder.query("COMMIT");
        } catch (error) {
          await holder.query("ROLLBACK");
          throw error;
        } finally {
          holder.release();
        }
        note("i-raced", await raced);
        expect((await quarantine(native)).poison).toEqual([]);
        note("i-again", await probe());
        await move(inc);
        await ts();
        await ts();
        await parity();
        expect((await signalsSoFar()).slice(-3)).toEqual([
          ["acc_race", "reached"],
          ["acc_race", "reached"],
          ["acc_race", "cleared"],
        ]);
        console.info("i: a stream that moved under the signal is read again");

        // The ledger write after the signal fails: the row, the event, the head
        // and the checkpoint all roll back with it.
        await capacity("acc_race", 0);
        const state = async () => ({
          rows: await rows(native),
          events: await events(native),
          heads: await heads(native),
          at: (await checkpoints(native)).map((c) => c.pos),
        });
        const unapplied = await state();
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await state()).toEqual(unapplied);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        // The refused append spent positions, which the incumbent did not.
        await native.query(
          "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
        );
        note("j-again", await probe());
        await ts();
        await parity();
        console.info("j: a signal commits only with its row and ledger entry");

        // An object bound as text: the incumbent binds its JSON; the native
        // group stalls without writing until a handback applies it.
        await listing("lst_o", "created", created("lst_o", { itemTitle: { b: 1, ab: 2 } }));
        note("o-object", await probe());
        note("o-object-incumbent", String((await ts(native, control)).processed));
        await ts();
        note("o-resume", await probe());
        await ts();
        await parity();
        // The stored fact as Marketplace writes it, for the replay below.
        await sources.marketplace.query(
          `UPDATE event_store_events SET payload=jsonb_set(payload,'{itemTitle}','"Repaired"') WHERE stream_id='marketplace.listing-lst_o'`,
        );
        console.info("o: an unported bind stalls the native group; the incumbent applies it on handback");

        // A publication whose digest does not match quarantines its Catalog
        // stream, and Marketplace, the earlier member, carries on.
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
        await listing("lst_1", "published");
        note("m", await probe());
        await ts();
        await parity();
        note("m-resume", await probe());
        await ts();
        await parity();

        // What each side refuses, on its own stream: no account (deferring a
        // later fact), a zero limit, a cap below none, a price that is not one,
        // no address, a certification for a list, no limits, a seller that is a
        // number, blank or missing, and a signal stream with an event the signal
        // does not know. A listing after them all still applies.
        await listing("lst_q1", "created", created("lst_q1", { accountId: null }));
        await listing("lst_q1", "published");
        await listing("lst_q2", "created", created("lst_q2", { purchaseLimits: { maxUnitsPerOrder: 0 } }));
        await listing("lst_q3", "created", created("lst_q3", { quantityCap: -1 }));
        await listing("lst_q4", "created", created("lst_q4", { priceAmount: "abc" }));
        await listing("lst_q5", "created", created("lst_q5", { shipFromAddress: undefined }));
        await listing("lst_3", "certification-number-set", { certificationNumber: "A1" });
        await listing("lst_2", "purchase-limits-updated", {});
        await capacity(5, 1);
        await capacity(" ", 1);
        await capacity(null, 1);
        await signalled("acc_odd", "paused");
        await capacity("acc_odd", 0);
        await listing("lst_last", "created", created("lst_last"));
        await measures("cat_a", "resolved", { catalogItemId: "cat_a", products: [] });
        note("q", await probe());
        await ts();
        await parity();
        note("q-resume", await probe());
        await ts();
        await parity();
        note(
          "q-blocked",
          JSON.stringify(
            (await quarantine(native)).blocked.map((b) => [b.stream_id.replace(/^.*?-/u, ""), b.deferred_event_count]),
          ),
        );
        console.info("m, q: each refusal quarantines the same streams");

        // An operator's retry of a blocked stream of either member re-applies
        // the same fact. The seller's odd event becomes the one it should have
        // been, so that retry settles and signals.
        const stillBlocked = [
          [keys[1], "catalog.product-measures-cat_c"],
          [keys[0], "marketplace.listing-lst_q1"],
        ] as const;
        for (const [checkpoint, retry] of stillBlocked) {
          note("r-retry", await probe({ checkpoint, retry }));
          note("r-retry-incumbent", await retryIncumbent(checkpoint, retry));
        }
        note("r-retry-none", await probe({ checkpoint: keys[0], retry: "marketplace.listing-lst_1" }));
        note("r-retry-foreign", await probe({ checkpoint: "other:marketplace:v3", retry: stillBlocked[1][1] }));
        for (const db of targets)
          await db.query(
            "UPDATE event_store_events SET event_type='ordering.seller-capacity.cleared' WHERE stream_id=$1",
            [signals("acc_odd")],
          );
        note("r-late", await probe({ checkpoint: keys[0], retry: "marketplace.seller-order-capacity-acc_odd" }));
        note("r-late-incumbent", await retryIncumbent(keys[0], "marketplace.seller-order-capacity-acc_odd"));
        await parity();
        expect((await signalsSoFar()).at(-1)).toEqual(["acc_odd", "reached"]);
        console.info("r: member retries match the incumbent's, and one settles and signals");

        // A lost marker with blocked streams: both replay and complete no rebuild.
        await loseMarker(keys[0]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await incumbentSync());
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info("e: a replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Marketplace then Catalog.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0",
        "a=applied 21:20:0 0:0:0",
        'a-listings=["lst_1 paused available 11.00 3 7 5 {\\"b\\": 1, \\"certificationNumber\\": \\"123\\"}","lst_2 active available 4.00 2 0 4 -","lst_3 withdrawn available 3.00 1 5 - []"]',
        "b=applied 27:6:0 0:0:0",
        'b-listings=["lst_1 paused available 11.00 3 7 5 {\\"b\\": 1, \\"certificationNumber\\": \\"123\\"}","lst_2 active available 4.00 2 0 4 -","lst_3 withdrawn unavailable 3.00 1 5 - []","lst_4 draft unavailable 12.50 1 3 - -","lst_5 draft available 6.00 2 3 - -"]',
        // Eight caps, five crossings.
        "c=applied 35:8:0 0:0:0",
        "d=applied 36:1:0 1005:5:0",
        'd-listings=["lst_1 paused available 11.00 3 7 5 {\\"b\\": 1, \\"certificationNumber\\": \\"123\\"} v1","lst_2 active available 4.00 2 0 4 - v1","lst_3 withdrawn unavailable 3.00 1 5 - [] v1","lst_4 draft unavailable 12.50 1 3 - - v1","lst_5 draft available 6.00 2 3 - - v1","lst_6 draft available 12.50 1 3 - -"]',
        "h-incumbent=3",
        "h-native=applied 40:2:0 1007:1:0",
        "w=applied 42:2:0 1007:0:0",
        // Both replays set every cap again in turn and signal what it crosses.
        "f-steps=reset,completed 42:41:0 1007:7:0",
        "f-incumbent=completed",
        "f-signals=8",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 42:0:0 1007:0:0",
        "g-steps=reset,completed 42:41:0 1007:7:0",
        "g-after=applied 42:0:0 1007:0:0",
        "i-raced=applied 43:1:0 1007:0:0",
        "i-again=applied 43:0:0 1007:0:0",
        "j-refused=page refused",
        "j-again=applied 44:1:0 1007:0:0",
        "o-object=page refused",
        "o-object-incumbent=1",
        "o-resume=applied 45:0:0 1007:0:0",
        // The Catalog quarantine halts nothing before it; a Marketplace one halts Catalog.
        "m=applied 46:1:0 1009:2:1",
        "m-resume=applied 46:0:0 1009:0:1",
        "q=applied 59:13:11",
        "q-resume=applied 59:0:11",
        'q-blocked=[["measures-cat_c",0],["lst_2",0],["lst_3",0],["lst_q1",1],["lst_q2",0],["lst_q3",0],["lst_q4",0],["lst_q5",0],["order-capacity- ",0],["order-capacity-5",0],["order-capacity-acc_odd",0],["order-capacity-null",0]]',
        "r-retry=still blocked",
        "r-retry-incumbent=still-blocked",
        "r-retry=still blocked",
        "r-retry-incumbent=still-blocked",
        "r-retry-none=already resolved",
        "r-retry-foreign=retry refused",
        "r-late=resolved",
        "r-late-incumbent=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'ordering.ordering-marketplace-supply-input-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
