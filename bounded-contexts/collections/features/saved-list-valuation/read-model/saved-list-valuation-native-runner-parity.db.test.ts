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
import { module as collectionsModule } from "../../../index";

const name = "saved_list_valuation_runner_parity";
const projection = "collections-saved-list-valuation-projection";
const keys = [projection + ":collections:v1", projection + ":pricing:v1"] as const;
const leaseName = "projection-group:collections." + projection;
const tables = [
  "collections_saved_list_valuation_lists",
  "collections_saved_list_valuation_lines",
  "collections_saved_list_market_estimates",
] as const;
// Each source's facts live in their own schema, read by their own role.
const roles = [
  "valuation_list_reader",
  "valuation_target_writer",
  "valuation_lease_writer",
  "valuation_estimate_reader",
] as const;
const schemas = [
  "valuation_list_events",
  "valuation_native",
  "valuation_control",
  "valuation_estimate_events",
  "valuation_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.SAVED_LIST_VALUATION_RUNNER_URL,
    marker = process.env.SAVED_LIST_VALUATION_RUNNER_MARKER,
    binary = process.env.SAVED_LIST_VALUATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SAVED_LIST_VALUATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/saved_list_valuation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/saved_list_valuation_runner_parity$/u.test(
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
    throw new Error("invalid saved list valuation runner fixture");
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
          [name, "saved-list-valuation-runner-parity:" + marker, roles, major],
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
  const [lists, native, control, estimates, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [lists, estimates]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Positions do not overlap, so each checkpoint names the source its member read.
  await estimates.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  // Collections' full schema: the three valuation tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(collectionsModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [events, role] of [
    [lists, "valuation_list_reader"],
    [estimates, "valuation_estimate_reader"],
  ] as const)
    await events.query(`GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${role}`);
  // A pass upserts and updates the group's rows; its reset truncates the three tables.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON ${tables.join(",")} TO valuation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO valuation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO valuation_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO valuation_lease_writer",
  );
  return { lists, estimates, native, control, inc, otherControl, passwords };
}

type Sources = { collections: PgTransactionalPool; pricing: PgTransactionalPool };
// The worker builds both subscriptions from Collections' manifest; each reads its source from its own schema here so
// the native side can hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = collectionsModule.createServices(createProjectionAwarePool(target), {});
  const matches = collectionsModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(["collections", "pricing"]);
  expect(matches.map((s) => s.projectionCascadeChunkSize)).toEqual([undefined, 100]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("collections", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const groups = (collectionsModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "collections",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...collectionsModule,
          eventSubscriptions: collectionsModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the saved list valuation lease");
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
// Every column of the three tables, times and amounts as the server renders them.
async function rows(db: PgQueryable) {
  const read = async (sql: string) => (await db.query(sql)).rows;
  return {
    lists: await read(
      `SELECT list_id,owner_account_id,visibility,lifecycle,source_version,changed_at::text AS changed_at
        FROM collections_saved_list_valuation_lists ORDER BY list_id`,
    ),
    lines: await read(
      `SELECT list_id,line_id,catalog_catalog_item_id,product_id,tracked_quantity,active,source_version,
        changed_at::text AS changed_at FROM collections_saved_list_valuation_lines ORDER BY list_id,line_id`,
    ),
    estimates: await read(
      `SELECT catalog_catalog_item_id,product_id,estimate_version,window_started_at::text AS window_started_at,
        window_ended_at::text AS window_ended_at,amount::text AS amount,currency_code,
        band_low_amount::text AS band_low_amount,band_high_amount::text AS band_high_amount,confidence,
        estimated_at::text AS estimated_at,fresh_until::text AS fresh_until,disclosure,
        source_global_position::text AS source_global_position,recorded_at::text AS recorded_at
        FROM collections_saved_list_market_estimates ORDER BY catalog_catalog_item_id,product_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "saved-list-valuation-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [lists, target, control, estimates] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ lists, estimates, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("saved list valuation runner exited without receipt");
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
  "replays both stored subscriptions of the Saved List valuation group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing saved list valuation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl } = fixture;
      const sources = { collections: fixture.lists, pricing: fixture.estimates };
      const stores = {
        lists: createPostgresEventStore({ pool: fixture.lists }),
        estimates: createPostgresEventStore({ pool: fixture.estimates }),
      };
      const context = {
        tenantId: "tnt_valuation_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function append(source: keyof typeof stores, streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await stores[source].appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const list = (id: string, type: string, payload: JsonObject) =>
        append("lists", "collections.saved-list-" + id, "collections.saved-list." + type, payload);
      const T = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
      const priced = (overrides: JsonObject = {}): JsonObject => ({
        schemaVersion: 1,
        catalogItemId: "ci_1",
        productId: "prd_1",
        estimateVersion: "1",
        window: { startedAt: "2026-11-01T00:00:00.000Z", endedAt: "2026-12-01T00:00:00.000Z" },
        amount: "12.5",
        currencyCode: "USD",
        band: { lowAmount: "10", highAmount: "15.00" },
        confidence: "medium",
        estimatedAt: "2026-12-01T00:00:00.000Z",
        freshUntil: "2026-12-03T00:00:00.000Z",
        disclosure: "account",
        previousAmount: null,
        inputs: { sales: 4 },
        ...overrides,
      });
      const estimate = (product: string, payload: JsonObject, eventType = "pricing.market-price.estimated") =>
        append("estimates", "pricing.market-price-" + product, eventType, payload);
      const ts = (db = inc, c = otherControl, owner = "valuation-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "valuation-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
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
      const incumbentSync = async (db = inc, c = otherControl) => {
        let settled = "completed";
        await leased(c, "valuation-incumbent", (ctx) => syncProjectionGroup(incumbent(db, sources), ctx)).catch(
          (error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          },
        );
        return settled;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Lists: a creation, visibility, lines added, changed, removed and
        // re-added, a recreation over kept lines, a number list id, a text
        // quantity, writes for unknown lists and lines, and a type the filter
        // drops.
        await list("list_1", "created", {
          listId: "list_1",
          ownerAccountId: "acc_1",
          title: "Binder",
          visibility: "private",
          createdAt: T(1),
        });
        await list("list_1", "visibility-changed", { listId: "list_1", visibility: "public", changedAt: T(2) });
        const line = (id: string, product: JsonObject | string, quantity: unknown = 2) => ({
          listId: "list_1",
          lineId: id,
          product: product as JsonObject,
          trackedQuantity: quantity as number,
          addedAt: T(3),
        });
        await list("list_1", "line-added", line("line_1", { catalogItemId: "ci_1", productId: "prd_1" }));
        await list("list_1", "line-added", line("line_2", { catalogItemId: "ci_1", productId: "prd_2" }, "3"));
        await list("list_1", "line-changed", {
          listId: "list_1",
          lineId: "line_1",
          trackedQuantity: 5,
          changedAt: T(4),
        });
        await list("list_1", "line-removed", { listId: "list_1", lineId: "line_2", changedAt: T(5) });
        await list("list_1", "line-added", line("line_2", { catalogItemId: "ci_2", productId: "prd_3" }, 1));
        await list("list_1", "details-changed", { listId: "list_1", title: "Renamed", changedAt: T(6) });
        await list("list_1", "line-changed", {
          listId: "list_1",
          lineId: "line_x",
          trackedQuantity: 1,
          changedAt: T(6),
        });
        await list("list_1", "created", {
          listId: "list_1",
          ownerAccountId: "acc_1",
          visibility: "unlisted",
          createdAt: T(7),
        });
        await list("list_2", "created", { listId: 7, ownerAccountId: "acc_2", visibility: "private", createdAt: T(1) });
        await list("list_2", "archived", { listId: 7, archivedAt: T(8) });
        await list("list_9", "visibility-changed", { listId: "list_9", visibility: "public", changedAt: T(2) });
        await list("list_9", "line-removed", { listId: "list_9", lineId: "line_1", changedAt: T(2) });

        // Estimates: a canonical one, its replacement without a band and with
        // a padded currency, equal band bounds and instants across offsets,
        // trimmed ids, and a type the filter drops.
        await estimate("prd_1", priced());
        await estimate("prd_1", priced({ estimateVersion: "2", amount: "13", band: null, currencyCode: " eur " }));
        await estimate(
          "prd_2",
          priced({
            catalogItemId: " ci_1 ",
            productId: "prd_2\n",
            band: { lowAmount: "12.50", highAmount: "12.5" },
            estimatedAt: "2026-11-30T19:00:00.000Z",
            freshUntil: "2026-12-01T00:00:00.000+05:00",
            confidence: "high",
            disclosure: "public",
          }),
        );
        await estimate("prd_3", priced({ productId: "prd_3", catalogItemId: "ci_2" }), "pricing.market-price.expired");
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        note("a-rows", [a.lists.length, a.lines.length, a.estimates.length].join(":"));
        console.info("a: list, line and estimate writes");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await list("list_1", "line-changed", {
          listId: "list_1",
          lineId: "line_2",
          trackedQuantity: 4,
          changedAt: T(9),
        });
        await estimate("prd_1", priced({ estimateVersion: "3", amount: "14" }));
        note("b-incumbent", String((await ts(native, control, "valuation-incumbent")).processed));
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["valuation-incumbent", "valuation-incumbent"]);
        await list("list_1", "line-removed", { listId: "list_1", lineId: "line_1", changedAt: T(10) });
        await estimate("prd_2", priced({ productId: "prd_2", estimateVersion: "4", amount: "11" }));
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["valuation-native", "valuation-native"]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step truncate
        // the three tables and replay both subscriptions to the incumbent's
        // rows, then settle revision 1, as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker truncates and replays the whole group");

        // An operator's rebuild resets even a current group and replays it, as the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "valuation-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays both subscriptions");

        // Facts this port does not write: a line id bound as an array, which
        // node-postgres sends as an array literal, and an estimate time V8
        // reads in its legacy form. Each stalls the native pass without
        // writing; the incumbent applies it on handback and the native runner
        // continues after it.
        await list("list_1", "line-changed", {
          listId: "list_1",
          lineId: ["line_2"],
          trackedQuantity: 6,
          changedAt: T(11),
        });
        note("d-array", await probe());
        note("d-array-incumbent", String((await ts(native, control, "valuation-incumbent")).processed));
        await estimate("prd_1", priced({ estimateVersion: "5", estimatedAt: "2026-12-01", amount: "15" }));
        note("d-time", await probe());
        note("d-time-incumbent", String((await ts(native, control, "valuation-incumbent")).processed));
        await list("list_1", "line-changed", {
          listId: "list_1",
          lineId: "line_2",
          trackedQuantity: 7,
          changedAt: T(12),
        });
        note("d-native", await probe());
        await ts();
        await parity();
        console.info("d: stalls hand back to the incumbent");

        // Pricing, the later member: decoder refusals throw on both, and a
        // later estimate on that stream is deferred.
        await estimate("prd_8", priced({ productId: "prd_8", schemaVersion: 2 }));
        await estimate("prd_8", priced({ productId: "prd_8", estimateVersion: "2" }));
        await estimate("prd_9", priced({ productId: "prd_9", band: { lowAmount: "13", highAmount: "15" } }));
        await estimate("prd_7", priced({ productId: "prd_7", freshUntil: "2026-11-30T00:00:00.000Z" }));
        note("c", await probe());
        await ts();
        await parity();
        console.info("c: Pricing's throws quarantine the same streams");

        // Collections, the earlier member: a line without a product throws; a
        // fractional quantity, a product that is not an object (its item id
        // binds NULL) and an unknown visibility are rejected by PostgreSQL;
        // the blocked streams halt Pricing on both.
        await list("list_3", "line-added", { listId: "list_3", lineId: "line_1", trackedQuantity: 1, addedAt: T(3) });
        await list("list_3", "line-added", line("line_2", { catalogItemId: "ci_1", productId: "prd_1" }));
        await list("list_4", "line-added", {
          ...line("line_1", { catalogItemId: "ci_1", productId: "prd_1" }, 2.5),
          listId: "list_4",
        });
        await list("list_6", "line-added", { ...line("line_1", "prd_text"), listId: "list_6" });
        await list("list_5", "created", {
          listId: "list_5",
          ownerAccountId: "acc_5",
          visibility: "secret",
          createdAt: T(1),
        });
        await estimate("prd_6", priced({ productId: "prd_6" }));
        note("e", await probe());
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        console.info("e: Collections' throws and rejections quarantine their streams and halt Pricing");

        // An operator's retry of a blocked stream of each member re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["collections.saved-list-list_3", keys[0]],
          ["pricing.market-price-prd_8", keys[1]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: "collections.saved-list-list_1", checkpoint: keys[0] }));
        note(
          "r-retry-foreign",
          await probe({ retry: "collections.saved-list-list_3", checkpoint: "other:collections:v1" }),
        );
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "valuation-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with blocked streams: both truncate and replay, and neither completes the rebuild. The
        // native replay halts at Collections' blocked streams; the incumbent's also replays Pricing.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // The native replay stops at the database error of the first rejected fact it re-applies, leaving the
        // reset's resolved blocked streams and the rows before that fact, and never reaches Pricing. Handed back,
        // the incumbent resumes the same rebuild on the native target, blocks the same streams again and, like the
        // incumbent's own second sync, refuses to complete it; both leave the same rows, checkpoints, ledger,
        // quarantine and rebuilding generation.
        const own = (row: Record<string, unknown>) => row.projection_key === keys[0];
        note(
          "h-native-blocked",
          JSON.stringify((await quarantine(native)).blocked.filter(own).map((b) => [b.stream_id, b.state])),
        );
        note("h-native-estimates", String((await rows(native)).estimates.length));
        note("h-handback", await incumbentSync(native, control));
        note("h-incumbent-again", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info(
          "h: a reset with blocked streams fails natively and a handback refuses to complete it as the incumbent does",
        );
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// Each member's receipt is checkpoint:processed:blocked, Collections then Pricing; their positions start at 1 and
// 1001, so each checkpoint shows the source its member read.
const RECEIPTS = [
  "empty=applied 0:0:0 0:0:0",
  // Fourteen list facts, one of them a type the filter drops; four estimates, one dropped.
  "a=applied 14:13:0 1004:3:0",
  // Lists, lines and estimates kept.
  "a-rows=2:2:2",
  "b-incumbent=2",
  "b-native=applied 16:1:0 1006:1:0",
  // A lost marker truncates and replays both members in one step and settles, as the incumbent's sync does; an
  // operator rebuild does the same.
  "f-steps=reset,completed 16:15:0 1006:5:0",
  "f-incumbent=completed",
  "f-current=current",
  "f-after=applied 16:0:0 1006:0:0",
  "g-steps=reset,completed 16:15:0 1006:5:0",
  "g-after=applied 16:0:0 1006:0:0",
  // The array bind and the unparsed time stall the native pass; the incumbent applies each on handback.
  "d-array=page refused",
  "d-array-incumbent=1",
  "d-time=page refused",
  "d-time-incumbent=1",
  "d-native=applied 18:1:0 1007:0:0",
  // Three refused estimates block their streams and defer one later estimate.
  "c=applied 18:0:0 1011:4:3",
  // Four list streams block and halt Pricing before its estimate.
  "e=applied 23:5:4",
  'e-blocked=[["collections.saved-list-list_3",1],["collections.saved-list-list_4",0],["collections.saved-list-list_5",0],["collections.saved-list-list_6",0],["pricing.market-price-prd_7",0],["pricing.market-price-prd_8",1],["pricing.market-price-prd_9",0]]',
  // Retrying a blocked stream on each member re-applies its fact, which still fails.
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry-none=already resolved",
  "r-retry-foreign=retry refused",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  // The native replay stops at the blocked streams; the incumbent at completion.
  "h-steps=reset,recovery database error",
  "h-incumbent=Projection group 'collections.collections-saved-list-valuation-projection' cannot complete rebuild with blocked streams.",
  // The native replay leaves the reset's resolved streams and no Pricing estimates; a handback resumes the
  // rebuild and, with streams blocked again, refuses to complete it, as the incumbent's own next sync does.
  'h-native-blocked=[["collections.saved-list-list_3","resolved"],["collections.saved-list-list_4","resolved"],["collections.saved-list-list_5","resolved"],["collections.saved-list-list_6","resolved"]]',
  "h-native-estimates=0",
  "h-handback=Projection group 'collections.collections-saved-list-valuation-projection' cannot complete rebuild with blocked streams.",
  "h-incumbent-again=Projection group 'collections.collections-saved-list-valuation-projection' cannot complete rebuild with blocked streams.",
];
