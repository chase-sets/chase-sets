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
  localProjectionCheckpointKey,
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
import { syntheticPublication } from "@chase-sets/event-core-postgres/measure-publication-test-support";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as catalogModule } from "../../../index";
import { publishProductMeasures, readProductMeasureHistory } from "../api/publication";
import { compareItemProductMeasuresSql } from "./item-measures-compare.test-support";

const name = "catalog_measures_runner_parity";
const identity = "catalog-product-measures-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
const completed = "catalog.catalog-item.product-measures-publication-completed";
const partRecorded = "catalog.catalog-item.product-measures-publication-part-recorded";
const resolved = "catalog.catalog-item.product-measures-resolved";
const eventTypes = [completed, partRecorded, resolved];
const roles = ["measures_source_reader", "measures_target_writer", "measures_lease_writer"] as const;
const schemas = [
  "measures_events",
  "measures_native",
  "measures_control",
  "measures_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CATALOG_MEASURES_RUNNER_URL,
    marker = process.env.CATALOG_MEASURES_RUNNER_MARKER,
    binary = process.env.CATALOG_MEASURES_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_MEASURES_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_measures_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_measures_runner_parity$/u.test(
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
    throw new Error("invalid catalog measures runner fixture");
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
          [name, "catalog-measures-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(catalogModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO measures_source_reader",
  );
  // A pass deletes and upserts resolved measures, replaces each item's one
  // row and stages, takes and purges publication parts; the group's reset
  // deletes this subscription's staged parts and truncates nothing. The
  // reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON catalog_resolved_product_measures,catalog_item_product_measures,event_projection_measure_publication_parts TO measures_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO measures_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO measures_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO measures_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO measures_lease_writer",
  );
  // The resolved rows reference Catalog Items, which another group projects.
  for (const target of [native, inc])
    await target.query("INSERT INTO catalog_items (catalog_item_id) VALUES ('ci_1'),('ci_2'),('ci_3')");
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Catalog's own measures subscription from its handler set
// and Catalog's code-defined group; the runner reads its source from a
// separate schema here so the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = catalogModule.createServices(createProjectionAwarePool(target), {});
  const sets = catalogModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual([...eventTypes].sort());
  expect(set.inlineApply).not.toBe(true);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("catalog", target, source, {
    subscriptionName: "catalog." + identity,
    handlerKind: "projection",
    sourceContextName: "catalog",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes,
    streamPrefixes: ["catalog."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("catalog", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Catalog defines this group in code: no owned tables, no reset strategy,
  // and a reset that deletes only the subscription's staged parts.
  const groups = catalogModule.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  expect(groups[0]).toMatchObject({ ownedTables: [], projectionRevision: 1 });
  expect(groups[0]!.resetStrategy).toBeUndefined();
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "catalog",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...catalogModule, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the measures lease");
  return result.result;
}
async function token(db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='catalog' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// The checkpoint position and recovery marker, without the lease owner and token.
async function progress(db: PgQueryable) {
  const { pos, marker } = (await checkpoint(db)) ?? {};
  return { pos, marker };
}
// Resolved measures and each item's one row with jsonb as its normalized
// text, the time compared by its relation to the row's write; staged parts
// with their payload text.
async function rows(db: PgQueryable) {
  return {
    measures: (
      await db.query(
        "SELECT product_id,catalog_item_id,selected_options::text AS selected_options,measure_snapshot::text AS measure_snapshot,missing_reason,updated_at<=now() AS stamped FROM catalog_resolved_product_measures ORDER BY product_id",
      )
    ).rows,
    items: (
      await db.query(
        "SELECT catalog_item_id,measures::text AS measures,products::text AS products,updated_at<=now() AS stamped,updated_at>(SELECT max(product.updated_at) FROM catalog_resolved_product_measures product WHERE product.catalog_item_id=item.catalog_item_id) AS later FROM catalog_item_product_measures item ORDER BY catalog_item_id",
      )
    ).rows,
    parts: (
      await db.query(
        "SELECT checkpoint_key,stream_id,stream_version::text AS stream_version,payload::text AS payload FROM event_projection_measure_publication_parts ORDER BY checkpoint_key,stream_id,stream_version",
      )
    ).rows,
  };
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [key],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [key],
      )
    ).rows,
  };
}

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [identity],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-measures-runner-"));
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
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("catalog measures runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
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
  "replays stored Product Measure facts natively with the incumbent's resolved measures, staged parts, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog measures fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_measures_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (item: string) => "catalog.product-measures-" + item;
      const product = (item: string, option: string | null, extra: Record<string, unknown> = {}) => ({
        catalogItemId: item,
        productId: option ? `${item}::d1:${option}` : `${item}::`,
        selectedOptions: option ? [{ dimensionId: "d1", optionId: option }] : [],
        measureVersion: "card-sleeve:v1",
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.03,
        unitWeightOunces: 0.06,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-thickness",
        source: "profile",
        confidence: "conservative-estimate",
        ...extra,
      });
      const publish = async (item: string, products: ReturnType<typeof product>[]) =>
        publishProductMeasures(store, item, await readProductMeasureHistory(store, item), products as never, context);
      const ts = (db = inc, c = otherControl, owner = "catalog-measures-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "catalog-measures-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await progress(native)).toEqual(await progress(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A small publication (one resolved fact), a large one in one fact larger
        // than a part could be, the next of that item as an earlier release
        // stored it, in parts with a completion, so that the rebuilds below end on
        // those, a republication of the first item that drops a product, a part whose completion never arrives (it stays
        // staged), and facts outside the prefix and of another type.
        await publish("ci_1", [product("ci_1", "o1"), product("ci_1", "o2")]);
        // Long option ids make the publication larger than 64 KiB.
        const option = (i: number) => "o" + String(i).padStart(3, "0") + "-" + "x".repeat(300);
        const many = (unitWeightOunces: number) =>
          Array.from({ length: 195 }, (_, i) => product("ci_2", option(i), { unitWeightOunces }));
        await publish("ci_2", many(0.08));
        const { parts, completion } = await syntheticPublication(many(0.06) as never, 1, "ci_2", 65);
        for (const { type, data } of [...parts, completion]) await appendTo(stream("ci_2"), type, data as JsonObject);
        await publish("ci_1", [product("ci_1", "o2", { unitWeightOunces: 0.07 })]);
        await appendTo(stream("ci_4"), partRecorded, {
          catalogItemId: "ci_4",
          partIndex: 0,
          products: [product("ci_4", null)],
        } as JsonObject);
        await appendTo("catalogs.product-measures-ci_3", resolved, {
          catalogItemId: "ci_3",
          products: [product("ci_3", null)],
        } as JsonObject);
        await appendTo(stream("ci_3"), "catalog.catalog-item.published", { catalogItemId: "ci_3" });
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(a.measures.filter((r) => r.catalog_item_id === "ci_1").map((r) => r.product_id)).toEqual([
          "ci_1::d1:o2",
        ]);
        expect(a.measures.filter((r) => r.catalog_item_id === "ci_2")).toHaveLength(195);
        expect(a.measures.every((r) => r.stamped && r.missing_reason === null)).toBe(true);
        expect(JSON.parse(a.measures[0]!.measure_snapshot as string)).toMatchObject({ unitWeightOunces: 0.07 });
        // Each item's one row holds the same products: 195 of them share one
        // measure, and the row is written after its product rows.
        expect(a.items.map((r) => [r.catalog_item_id, r.stamped, r.later])).toEqual([
          ["ci_1", true, true],
          ["ci_2", true, true],
        ]);
        const large = a.items.find((r) => r.catalog_item_id === "ci_2")!;
        expect(JSON.parse(large.measures as string)).toMatchObject([{ unitWeightOunces: 0.06 }]);
        expect(Object.keys(JSON.parse(large.products as string))).toHaveLength(195);
        for (const db of [native, inc])
          expect((await db.query(compareItemProductMeasuresSql)).rows).toEqual([
            { products: 196, only_products: 0, only_items: 0, different: 0 },
          ]);
        // The completion took and purged the large publication's parts; only
        // the unfinished one stays staged.
        expect(a.parts.map((p) => [p.checkpoint_key, p.stream_id, p.stream_version])).toEqual([
          [key, stream("ci_4"), "1"],
        ]);
        console.info("a: resolved and multi-part publications replace each item's measures; an unfinished part stays");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await publish("ci_3", [product("ci_3", null)]);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "catalog-measures-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-measures-incumbent" });
        await publish("ci_1", [product("ci_1", "o3")]);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-measures-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (the group's reset deletes only its staged parts) and settle
        // revision 1, as the incumbent's own sync does on its target. A
        // tampered measure, a deleted one and a tampered staged part on both
        // targets show the replay ran: a staged part that differs would be
        // refused as conflicting had the reset not deleted it.
        const kept = await rows(native);
        const tamper = async (db: PgQueryable) => {
          await db.query(
            "UPDATE catalog_resolved_product_measures SET measure_snapshot='{}' WHERE product_id='ci_1::d1:o3'",
          );
          await db.query("DELETE FROM catalog_resolved_product_measures WHERE product_id LIKE 'ci_2::d1:o007-%'");
          await db.query("UPDATE catalog_item_product_measures SET measures='[]' WHERE catalog_item_id='ci_1'");
          await db.query("DELETE FROM catalog_item_product_measures WHERE catalog_item_id='ci_2'");
          await db.query("UPDATE event_projection_measure_publication_parts SET payload='{}' WHERE checkpoint_key=$1", [
            key,
          ]);
          expect(await rows(db)).not.toEqual(kept);
        };
        for (const db of [native, inc]) {
          await tamper(db);
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-measures-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await rows(native)).toEqual(kept);
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1");

        // An operator's rebuild replays even a current group over its rows,
        // restoring the tampered native rows and staged part.
        await tamper(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note("g-after", await probe());
        await ts();
        await parity();
        expect(await rows(native)).toEqual(kept);
        console.info("g: operator rebuild");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream: products that are not iterable, a null product, an item no
        // Catalog Item row holds (its foreign key), a completion without its
        // parts, a part for another item's stream, and a string whose
        // characters bind no product id (NOT NULL). Each quarantines its
        // stream while ci_3 keeps moving.
        await appendTo("catalog.product-measures-q1", resolved, { catalogItemId: "ci_3", products: null });
        await appendTo("catalog.product-measures-q2", resolved, { catalogItemId: "ci_3", products: {} });
        await appendTo("catalog.product-measures-q3", resolved, { catalogItemId: "ci_3", products: [null] });
        await appendTo("catalog.product-measures-q4", resolved, {
          catalogItemId: "ci_missing",
          products: [product("ci_missing", null), product("ci_missing", "o1")],
        } as JsonObject);
        await appendTo(stream("q5"), completed, {
          catalogItemId: "q5",
          partCount: 1,
          productCount: 1,
          productsDigest: "0".repeat(64),
        });
        await appendTo(stream("q6"), partRecorded, {
          catalogItemId: "ci_3",
          partIndex: 0,
          products: [product("ci_3", null)],
        } as JsonObject);
        await appendTo("catalog.product-measures-q7", resolved, { catalogItemId: "ci_3", products: "ab" });
        await publish("ci_3", [product("ci_3", null, { unitWeightOunces: 0.09 })]);
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: "catalog.product-measures-q1" }));
        note("d-retry-none", await probe({ retry: "catalog.product-measures-none_blocked" }));
        const retried = await leased(otherControl, "catalog-measures-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream("catalog.product-measures-q1", ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An array item id (a PostgreSQL array literal) and an object product
        // id (its JSON.stringify text): the incumbent applies each (the
        // literal deletes no item's rows; the object id is written); the
        // native runner stalls the group without writing, and the incumbent
        // applies each on handback.
        const stalledAt: Record<string, number> = {};
        for (const [label, append, check] of [
          [
            "c",
            () =>
              appendTo("catalog.product-measures-k_c", resolved, {
                catalogItemId: ["ci_3"],
                products: [],
              }),
            // The array literal matches no item, so ci_3's rows stay as they were.
            async (db: PgQueryable, before: Awaited<ReturnType<typeof rows>>) =>
              expect((await rows(db)).measures.filter((r) => r.catalog_item_id === "ci_3")).toEqual(
                before.measures.filter((r) => r.catalog_item_id === "ci_3"),
              ),
          ],
          [
            "o",
            () =>
              appendTo("catalog.product-measures-k_o", resolved, {
                catalogItemId: "ci_3",
                products: [{ productId: { p: 1 }, selectedOptions: [] }],
              }),
            async (db: PgQueryable, _before: Awaited<ReturnType<typeof rows>>) =>
              expect((await rows(db)).measures.filter((r) => r.catalog_item_id === "ci_3")).toMatchObject([
                { product_id: '{"p":1}', selected_options: "[]" },
              ]),
          ],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const rowsBefore = await rows(native);
          const at = await append();
          stalledAt[label] = at;
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the rows unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await rows(native)).toEqual(rowsBefore);
          note(label + "-incumbent", String((await ts(native, control, "catalog-measures-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          await check(native, rowsBefore);
        }
        console.info("c, o: array and object binds stall the native group; the incumbent applies them on handback");

        // A list that names a product twice keeps the later one, and a number is
        // the same product as its text. A longer list than one statement takes
        // also moves a product over from another item.
        await appendTo("catalog.product-measures-k_n", resolved, {
          catalogItemId: "ci_1",
          products: [
            { productId: "n1", selectedOptions: [], unitWeightOunces: 1 },
            { productId: "7", selectedOptions: [], unitWeightOunces: 1 },
            { productId: "n1", selectedOptions: [{ dimensionId: "d1" }], unitWeightOunces: 2 },
            { productId: 7, unitWeightOunces: 2 },
          ].map((entry) => ({ selectedOptions: [], ...entry })),
        });
        await appendTo("catalog.product-measures-k_m", resolved, {
          catalogItemId: "ci_3",
          products: [{ productId: "n1", selectedOptions: [] }].concat(
            Array.from({ length: 700 }, (_, i) => ({ productId: "m" + i, selectedOptions: [] })),
          ),
        });
        note("n", await probe());
        await ts();
        await parity();
        const written = (await rows(native)).measures;
        expect(written.filter((r) => r.catalog_item_id === "ci_1").map((r) => r.product_id)).toEqual(["7"]);
        expect(written.filter((r) => r.catalog_item_id === "ci_3")).toHaveLength(701);
        console.info("n: a product named twice, and more products than one statement writes");

        // A page that ends between a publication's parts leaves those it holds
        // staged, and the next page completes them.
        for (let i = 0; i < 98; i++)
          await appendTo("catalog.product-measures-k_p", resolved, {
            catalogItemId: "ci_3",
            products: [product("ci_3", null)],
          } as JsonObject);
        const publishInParts = async (unitWeightOunces: number) => {
          const { parts, completion } = await syntheticPublication(many(unitWeightOunces) as never, 1, "ci_2", 49);
          expect(parts).toHaveLength(4);
          for (const { type, data } of [...parts, completion]) await appendTo(stream("ci_2"), type, data as JsonObject);
        };
        await publishInParts(0.06);
        note("p-cut", await probe());
        await ts();
        await parity();
        const held = async () => (await rows(native)).parts.filter((part) => part.stream_id === stream("ci_2"));
        expect(await held()).toHaveLength(2);
        note("p-rest", await probe());
        await ts();
        await parity();
        expect(await held()).toEqual([]);
        // Another part is staged already for the second of a publication that
        // one page holds: that part is refused, and nothing else of the page is.
        const second = (await readProductMeasureHistory(store, "ci_2")).length + 2;
        for (const db of [native, inc])
          await db.query(
            "INSERT INTO event_projection_measure_publication_parts (checkpoint_key,stream_id,stream_version,payload) VALUES ($1,$2,$3,'{}')",
            [key, stream("ci_2"), second],
          );
        await publishInParts(0.09);
        await publish("ci_1", [product("ci_1", "o1")]);
        note("p-conflict", await probe());
        await ts();
        await parity();
        expect((await quarantineDetail(native)).blocked.map((b) => b.stream_id)).toContain(stream("ci_2"));
        console.info("p: a page that ends within a publication, and a staged part that differs");
        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild. The native replay
        // stops at the first stalled fact.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "catalog-measures-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect((await checkpoint(native)).pos).toBe(String(stalledAt.c! - 1));
        expect((await ledger(native)).filter((row) => row.global_position === String(stalledAt.c))).toMatchObject([
          { status: "transient" },
        ]);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // Rows are not compared here: the native replay stops before the
        // stalled fact while the incumbent's replay re-applies the later facts
        // (the object product id among them), so the rows those touch
        // legitimately differ. Both block the same streams again, all before
        // the stall, except the last publication of ci_2, which stays blocked since p.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        const later = (await quarantineDetail(native)).blocked.filter(
          (b) => Number(b.first_blocked_global_position) >= stalledAt.c!,
        );
        expect(later.map((b) => b.stream_id)).toEqual([stream("ci_2")]);
        console.info("e: replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  // Two resolved facts, three parts and a completion, a republication, an unfinished part; one fact outside the prefix and one of another type are
  // passed over.
  "a=applied 10 8",
  "b-incumbent=1",
  "b-native=applied 12 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 12 0",
  "g-steps=reset,completed",
  "g-after=applied 12 0",
  // Three throws, the shared staging's two refusals, two rejections and ci_3's republication.
  "d=applied 20 8",
  'd-blocked=[["catalog.product-measures-q1",0],["catalog.product-measures-q2",0],["catalog.product-measures-q3",0],["catalog.product-measures-q4",0],["catalog.product-measures-q5",0],["catalog.product-measures-q6",0],["catalog.product-measures-q7",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 21 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 22 0",
  "n=applied 24 2",
  // Ninety-eight facts and two parts, then the other two and the completion.
  "p-cut=applied 124 100",
  "p-rest=applied 127 3",
  "p-conflict=applied 133 6",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-product-measures-projection' cannot complete rebuild with blocked streams.",
];
