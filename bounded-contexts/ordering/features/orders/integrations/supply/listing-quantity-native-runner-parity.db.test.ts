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
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as orderingModule } from "../../../../index";

const name = "ordering_listing_quantity_runner_parity";
const projection = "ordering-listing-quantity-reaction";
// By manifest order: Marketplace (52), then Ordering (53).
const keys = [projection + ":marketplace:v1", projection + ":ordering:v1"] as const;
const leaseName = "projection-group:ordering." + projection;
// Marketplace's facts and Ordering's own live in separate source schemas, each with its own reader.
const roles = [
  "listing_quantity_listing_reader",
  "listing_quantity_order_reader",
  "listing_quantity_target_writer",
  "listing_quantity_lease_writer",
] as const;
const schemas = [
  "listing_quantity_listing_events",
  "listing_quantity_order_events",
  "listing_quantity_native",
  "listing_quantity_control",
  "listing_quantity_incumbent",
  "incumbent_control",
] as const;
const kept = {
  ordering_listing_quantities: "listing_id",
  ordering_listing_quantity_claims: "claim_id,listing_id,attempt_id",
} as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.ORDERING_LISTING_QUANTITY_RUNNER_URL,
    marker = process.env.ORDERING_LISTING_QUANTITY_RUNNER_MARKER,
    binary = process.env.ORDERING_LISTING_QUANTITY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.ORDERING_LISTING_QUANTITY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/ordering_listing_quantity_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/ordering_listing_quantity_runner_parity$/u.test(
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
    throw new Error("invalid ordering listing quantity runner fixture");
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
          [name, "ordering-listing-quantity-runner-parity:" + marker, roles, major],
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
  const [marketplace, orders, native, control, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [marketplace, orders]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Positions start apart, so each checkpoint names the source its member read.
  await orders.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  // Ordering's full schema: a write to any other table of it would show.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(orderingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [events, role] of [
    [marketplace, "listing_quantity_listing_reader"],
    [orders, "listing_quantity_order_reader"],
  ] as const)
    await events.query(`GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${role}`);
  // A pass upserts quantities, deletes claims and marks the start. It appends
  // nothing, so it is given nothing of the event store.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ordering_listing_quantities TO listing_quantity_target_writer;
        GRANT SELECT,DELETE ON ordering_listing_quantity_claims TO listing_quantity_target_writer;
        GRANT SELECT,UPDATE ON ordering_listing_quantity_start TO listing_quantity_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO listing_quantity_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO listing_quantity_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO listing_quantity_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO listing_quantity_lease_writer",
  );
  return { marketplace, orders, native, control, inc, otherControl, passwords };
}

type Sources = { marketplace: PgTransactionalPool; ordering: PgTransactionalPool };
// The worker builds both subscriptions from Ordering's module; each source is
// read from a schema of its own here, so the native side can hold read-only roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = orderingModule.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  });
  const matches = orderingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual(["marketplace", "ordering"]);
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
          eventSubscriptions: [],
          eventReactions: orderingModule.eventReactions?.filter((r) => r.reactionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group?.subscriptionRunners.map((r) => [r.errorPolicy, r.checkpointBatchSize])).toEqual([
    ["strict-per-stream", 1],
    ["strict-per-stream", 1],
  ]);
  expect(group).toMatchObject({ resetStrategy: "replay-only", handlerKind: "reaction", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the ordering listing quantity lease");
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
// Every column of the quantities and the claims, and the start without the time
// each side set it at.
async function rows(db: PgQueryable) {
  const all: Record<string, string[]> = {};
  for (const [table, order] of Object.entries(kept))
    all[table] = (await db.query<{ row: string }>(`SELECT t::text AS row FROM ${table} t ORDER BY ${order}`)).rows.map(
      ({ row }) => row,
    );
  all.start = (
    await db.query<{ row: string }>(
      "SELECT concat_ws(' ',only_row,started_at,ready_at BETWEEN now()-interval '10 minutes' AND now()) AS row FROM ordering_listing_quantity_start",
    )
  ).rows.map(({ row }) => row);
  return all;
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };
type Probe = (input?: ProbeInput) => Promise<string>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "ordering-listing-quantity-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [marketplace, ordering, target, control] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ marketplace, ordering, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("ordering listing quantity runner exited without receipt");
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
  "keeps what each listing offers and gives back counted and cancelled claims natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing ordering listing quantity fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl } = fixture;
      const sources = { marketplace: fixture.marketplace, ordering: fixture.orders };
      const targets = [native, inc] as const;
      const stores = {
        marketplace: createPostgresEventStore({ pool: sources.marketplace }),
        ordering: createPostgresEventStore({ pool: sources.ordering }),
      };
      const append = (source: keyof Sources, streamId: string, eventType: string, payload: Record<string, unknown>) =>
        stores[source].appendToStream({
          streamId,
          expectedVersion: "any",
          context: {
            tenantId: "tnt_quantity_fixture",
            audit: { performedByUserId: "usr_seller", forAccountId: "acc_s" },
          } as EventStoreContext,
          events: [{ eventType, payload: payload as JsonObject }],
        });
      const listing = (id: string, type: string, payload: Record<string, unknown> = {}) =>
        append("marketplace", "marketplace.listing-" + id, "marketplace.listing." + type, payload);
      const cancelled = (order: string, payload: Record<string, unknown> = { orderId: order }) =>
        append("ordering", "ordering.order-" + order, "ordering.order.cancelled", payload);
      const used = (change: "sold" | "returned", orderId: unknown) => ({
        quantityUse: { change, orderId, units: 1 },
      });
      // What a checkout or an accepted offer leaves behind: a claim an attempt,
      // so one order can hold a listing's units more than once.
      const claimed = async (order: string, id: string, attempt = "att_1") => {
        for (const db of targets)
          await db.query(
            `INSERT INTO ordering_listing_quantity_claims (attempt_id,claim_id,listing_id,source_id,seller_account_id,units,expires_at)
              VALUES ($1,$2,$3,'src_1','acc_s',1,'2026-12-01T00:15:00Z')`,
            [attempt, order, id],
          );
      };
      const started = async (at: string) => {
        for (const db of targets) await db.query("UPDATE ordering_listing_quantity_start SET started_at=$1", [at]);
      };

      const ts = (db = inc, c = otherControl) =>
        leased(c, "listing-quantity-incumbent", (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "listing-quantity-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        const applied = await ledger(native);
        expect(applied).toEqual(await ledger(inc));
        // A reaction's row records what it appended: nothing.
        for (const row of applied)
          expect(row).toMatchObject({ output_global_positions: row.status === "applied" ? [] : null });
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        // Among them the target's own events: neither side appends one.
        expect(await counts(native)).toEqual(await counts(inc));
      }
      const offered = async () =>
        (
          await native.query<{ row: string }>(
            "SELECT concat_ws(' ',listing_id,quantity,follows_stock,stream_version) AS row FROM ordering_listing_quantities ORDER BY listing_id",
          )
        ).rows.map(({ row }) => row);
      const claims = async () =>
        (
          await native.query<{ row: string }>(
            "SELECT concat_ws(' ',claim_id,listing_id,attempt_id) AS row FROM ordering_listing_quantity_claims ORDER BY claim_id,listing_id,attempt_id",
          )
        ).rows.map(({ row }) => row);
      const readyAt = async () =>
        (await native.query<{ at: string | null }>("SELECT ready_at::text AS at FROM ordering_listing_quantity_start"))
          .rows[0]!.at;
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
        await leased(otherControl, "listing-quantity-incumbent", (ctx) =>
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
            await leased(otherControl, "listing-quantity-incumbent", (ctx) =>
              incumbent(inc, sources)
                .subscriptionRunners.find((r) => r.checkpointKey === key)!
                .retryBlockedStream(stream, ctx),
            )
          ).state,
        );
      await withProbe(config, fixture.passwords, async (probe) => {
        // Nothing is refused while the older listings are still being read in: a
        // fact recorded before the quantities were first kept starts nothing.
        await started("2100-01-01T00:00:00Z");
        note("empty", await probe());
        await ts();
        await parity();

        // Listings that offer their cap, everything in stock or a cap of none;
        // caps that say whether they follow stock and ones that do not; a pause
        // that sells a listing out and ones that change no quantity; a fact for a
        // listing never created; a type not subscribed; and a stream whose id
        // lacks the listing prefix.
        await listing("lst_1", "created", { quantityCap: 3 });
        await listing("lst_2", "created", { quantityCap: 5, followsStock: true });
        await listing("lst_3", "created", { quantityCap: "2", followsStock: null });
        await listing("lst_null", "created", { quantityCap: null });
        await listing("lst_2", "quantity-cap-updated", { quantityCap: 6 });
        await listing("lst_3", "quantity-cap-updated", { quantityCap: 4, followsStock: true });
        await listing("lst_3", "quantity-cap-updated", { quantityCap: null, followsStock: false });
        await listing("lst_1", "paused", { reason: "seller" });
        await listing("lst_2", "paused", { reason: "quantity-sold" });
        await listing("lst_late", "quantity-cap-updated", { quantityCap: 1 });
        await listing("lst_1", "published");
        await append("marketplace", "marketplace.listings-lst_9", "marketplace.listing.created", { quantityCap: 9 });
        note("a", await probe());
        await ts();
        await parity();
        expect(await readyAt()).toBeNull();
        note("a-offered", JSON.stringify(await offered()));

        // The first fact recorded after the start makes the quantities ready, and
        // a later one leaves that time alone.
        await started("2026-12-01T00:00:00Z");
        await listing("lst_1", "paused", { reason: "seller" });
        note("b", await probe());
        await ts();
        await parity();
        const ready = await readyAt();
        expect(ready).not.toBeNull();
        console.info("a, b: what each listing offers, and when that is ready");

        // Marketplace counts an order: its claim on that listing goes with the new
        // quantity, whatever number of attempts made one, and no other claim does.
        // One returned gives nothing back, and neither does a fact without an order.
        await claimed("ord_1", "lst_1");
        await claimed("ord_1", "lst_1", "att_2");
        await claimed("ord_1", "lst_2");
        await claimed("ord_2", "lst_1");
        await claimed("ord_3", "lst_3");
        await claimed("7", "lst_1");
        await claimed("", "lst_1");
        await listing("lst_1", "quantity-cap-updated", { quantityCap: 2, ...used("sold", "ord_1") });
        await listing("lst_3", "paused", { reason: "quantity-sold", ...used("sold", "ord_3") });
        await listing("lst_1", "quantity-cap-updated", { quantityCap: 3, ...used("returned", "ord_2") });
        await listing("lst_1", "paused", { reason: "seller", ...used("sold", 7) });
        await listing("lst_1", "paused", { reason: "seller", ...used("sold", "") });
        await listing("lst_1", "paused", { reason: "seller", quantityUse: null });
        await listing("lst_1", "quantity-cap-updated", { quantityCap: 3, quantityUse: { change: "sold" } });
        note("c", await probe());
        await ts();
        await parity();
        expect(await readyAt()).toBe(ready);
        note("c-offered", JSON.stringify(await offered()));
        note("c-claims", JSON.stringify(await claims()));

        // A cancelled order gives back every claim it holds; one without a claim,
        // or without an id, gives back none.
        await claimed("ord_1", "lst_3", "att_3");
        await cancelled("ord_1");
        await cancelled("ord_none");
        await cancelled("ord_odd", {});
        note("d", await probe());
        await ts();
        await parity();
        note("d-claims", JSON.stringify(await claims()));
        console.info("c, d: counted and cancelled orders give their claims back");

        // Another row of the listing at a later version is left as it is, and the
        // claim still goes.
        for (const db of targets)
          await db.query("UPDATE ordering_listing_quantities SET stream_version=100 WHERE listing_id='lst_late'");
        await claimed("ord_4", "lst_late");
        await listing("lst_late", "quantity-cap-updated", { quantityCap: 8, ...used("sold", "ord_4") });
        note("v", await probe());
        await ts();
        await parity();
        expect(await offered()).toContain("lst_late 1 f 100");
        expect(await claims()).not.toContain("ord_4 lst_late att_1");

        // Hand the group's leased checkpoints to the incumbent on the native
        // target and back.
        await claimed("ord_5", "lst_2");
        await listing("lst_2", "quantity-cap-updated", { quantityCap: 1, ...used("sold", "ord_5") });
        await cancelled("ord_2");
        const before = await token(control);
        note("h-incumbent", String((await ts(native, control)).processed));
        const handed = await token(control);
        expect(handed).toBeGreaterThan(before);
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(Array(2).fill("listing-quantity-incumbent"));
        await ts();
        await parity();
        await claimed("ord_6", "lst_2");
        await listing("lst_2", "paused", { reason: "quantity-sold", ...used("sold", "ord_6") });
        await cancelled("ord_7");
        note("h-native", await probe());
        expect(await token(control)).toBeGreaterThan(handed);
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(Array(2).fill("listing-quantity-native"));
        await ts();
        await parity();
        console.info("h: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker on one member replays both over the kept rows: no
        // older quantity comes back, and a claim made since on an order already
        // counted or cancelled goes again.
        const quantities = await offered();
        await claimed("ord_1", "lst_1");
        await claimed("ord_7", "lst_1");
        await claimed("ord_8", "lst_1");
        await loseMarker(keys[1]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await offered()).toEqual(quantities);
        expect(await readyAt()).toBe(ready);
        note("f-claims", JSON.stringify(await claims()));
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        // An operator's rebuild does the same to a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "listing-quantity-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await offered()).toEqual(quantities);
        note("g-after", await probe());
        console.info("f, g: a replay and an operator's rebuild keep the quantities");

        // The ledger write after the statements fails: the quantity, the claim and
        // the checkpoint all roll back with it, so the units never look free.
        await listing("lst_1", "quantity-cap-updated", { quantityCap: 1, ...used("sold", "ord_8") });
        const state = async () => ({ rows: await rows(native), at: (await checkpoints(native)).map((c) => c.pos) });
        const unapplied = await state();
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await state()).toEqual(unapplied);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        note("j-again", await probe());
        await ts();
        await parity();
        expect(await claims()).not.toContain("ord_8 lst_1 att_1");
        console.info("j: a claim goes only with the quantity that counts it");

        // An object bound as text: the incumbent binds its JSON; the native group
        // stalls without writing until a handback applies it.
        await listing("lst_o", "paused", { reason: "seller", ...used("sold", { b: 1 }) });
        note("o-object", await probe());
        note("o-object-incumbent", String((await ts(native, control)).processed));
        await ts();
        note("o-resume", await probe());
        await parity();
        // The stored fact as Marketplace writes it, for the replay below.
        await sources.marketplace.query(
          `UPDATE event_store_events SET payload=jsonb_set(payload,'{quantityUse,orderId}','"ord_o"') WHERE stream_id='marketplace.listing-lst_o'`,
        );
        console.info("o: an unported bind stalls the native group; the incumbent applies it on handback");

        // What each side refuses, on its own stream: a cap that is missing (deferring
        // a later fact), below none, too large or no number, and a follow that is no
        // boolean. A listing after them all still applies.
        await claimed("ord_q", "lst_q1");
        await listing("lst_q1", "created", {});
        await listing("lst_q1", "paused", { reason: "quantity-sold", ...used("sold", "ord_q") });
        await listing("lst_q2", "created", { quantityCap: -1 });
        await listing("lst_q3", "created", { quantityCap: 2147483648 });
        await listing("lst_q4", "created", { quantityCap: 1.5 });
        await listing("lst_q5", "created", { quantityCap: 1, followsStock: "perhaps" });
        await listing("lst_last", "created", { quantityCap: 1 });
        await cancelled("ord_9");
        note("q", await probe());
        await ts();
        await parity();
        note("q-resume", await probe());
        await ts();
        await parity();
        note(
          "q-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        expect(await claims()).toContain("ord_q lst_q1 att_1");
        console.info("q: each refusal quarantines the same streams");

        // An operator's retry re-applies the same fact, and one whose fact was
        // repaired settles with the facts deferred behind it.
        const [first, second] = ["marketplace.listing-lst_q1", "marketplace.listing-lst_q2"] as const;
        note("r-retry", await probe({ checkpoint: keys[0], retry: second }));
        note("r-retry-incumbent", await retryIncumbent(keys[0], second));
        note("r-retry-none", await probe({ checkpoint: keys[0], retry: "marketplace.listing-lst_1" }));
        note("r-retry-foreign", await probe({ checkpoint: "other:marketplace:v1", retry: second }));
        await sources.marketplace.query(
          `UPDATE event_store_events SET payload='{"quantityCap":2}' WHERE stream_id=$1 AND stream_version=1`,
          [first],
        );
        note("r-late", await probe({ checkpoint: keys[0], retry: first }));
        note("r-late-incumbent", await retryIncumbent(keys[0], first));
        await parity();
        expect(await claims()).not.toContain("ord_q lst_q1 att_1");
        console.info("r: retries match the incumbent's, and one settles");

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
      // Each member's receipt is checkpoint:processed:blocked, Marketplace then Ordering.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0",
        "a=applied 12:11:0 0:0:0",
        'a-offered=["lst_1 3 f 1","lst_2 0 t 3","lst_3 4 t 2","lst_late 1 f 1","marketplace.listings-lst_9 9 f 1"]',
        "b=applied 13:1:0 0:0:0",
        "c=applied 20:7:0 0:0:0",
        'c-offered=["lst_1 3 f 10","lst_2 0 t 3","lst_3 0 t 4","lst_late 1 f 1","marketplace.listings-lst_9 9 f 1"]',
        'c-claims=[" lst_1 att_1","ord_1 lst_2 att_1","ord_2 lst_1 att_1"]',
        "d=applied 20:0:0 1003:3:0",
        'd-claims=[" lst_1 att_1","ord_2 lst_1 att_1"]',
        "v=applied 21:1:0 1003:0:0",
        "h-incumbent=2",
        "h-native=applied 23:1:0 1005:1:0",
        "f-steps=reset,completed 23:22:0 1005:5:0",
        "f-incumbent=completed",
        'f-claims=[" lst_1 att_1","ord_8 lst_1 att_1"]',
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 23:0:0 1005:0:0",
        "g-steps=reset,completed 23:22:0 1005:5:0",
        "g-after=applied 23:0:0 1005:0:0",
        "j-refused=page refused",
        "j-again=applied 24:1:0 1005:0:0",
        "o-object=page refused",
        "o-object-incumbent=1",
        "o-resume=applied 25:0:0 1005:0:0",
        "q=applied 32:7:5",
        "q-resume=applied 32:0:5",
        'q-blocked=[["marketplace.listing-lst_q1",1],["marketplace.listing-lst_q2",0],["marketplace.listing-lst_q3",0],["marketplace.listing-lst_q4",0],["marketplace.listing-lst_q5",0]]',
        "r-retry=still blocked",
        "r-retry-incumbent=still-blocked",
        "r-retry-none=already resolved",
        "r-retry-foreign=retry refused",
        "r-late=resolved",
        "r-late-incumbent=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'ordering.ordering-listing-quantity-reaction' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
