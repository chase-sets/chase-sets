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
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as catalogModule } from "../../../index";

const name = "catalog_reference_data_runner_parity";
const identity = "catalog-reference-data-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
const eventTypes = [
  "catalog.reference-record.archived",
  "catalog.reference-record.created",
  "catalog.reference-record.deprecated",
  "catalog.reference-record.published",
  "catalog.reference-record.revised",
  "catalog.reference-type.archived",
  "catalog.reference-type.created",
  "catalog.reference-type.deprecated",
  "catalog.reference-type.published",
  "catalog.reference-type.revised",
];
const roles = ["reference_source_reader", "reference_target_writer", "reference_lease_writer"] as const;
const schemas = [
  "reference_events",
  "reference_native",
  "reference_control",
  "reference_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CATALOG_REFERENCE_DATA_RUNNER_URL,
    marker = process.env.CATALOG_REFERENCE_DATA_RUNNER_MARKER,
    binary = process.env.CATALOG_REFERENCE_DATA_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_REFERENCE_DATA_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_reference_data_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_reference_data_runner_parity$/u.test(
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
    throw new Error("invalid catalog reference data runner fixture");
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
          [name, "catalog-reference-data-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO reference_source_reader",
  );
  // A pass upserts and updates reference types and records and writes the realtime outbox;
  // replay-only recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON catalog_reference_types,catalog_reference_records TO reference_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO reference_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO reference_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO reference_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO reference_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO reference_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO reference_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO reference_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Catalog's own reference data subscription from its wrapped
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = catalogModule.createServices(createProjectionAwarePool(target), {});
  const sets = catalogModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("catalog", target, source, {
    subscriptionName: "catalog." + identity,
    handlerKind: "projection",
    sourceContextName: "catalog",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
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
  // Catalog declares no group for this projection; the runtime builds a local
  // one from the handler set.
  expect(catalogModule.buildProjectionGroups().filter((g) => g.projectionName === identity)).toEqual([]);
  const groups: ReturnType<typeof catalogModule.buildProjectionGroups> = [];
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
  expect(group).toMatchObject({ projectionRevision: 1, ownedTables: [] });
  expect(group!.resetStrategy).toBeUndefined();
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the reference data lease");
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
// Timestamps as the server renders them; jsonb as its normalized text.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      "SELECT reference_type_id,key,name_i18n::text AS name_i18n,name,description_i18n::text AS description_i18n,description,attribute_keys::text AS attribute_keys,status,updated_at::text AS updated_at FROM catalog_reference_types ORDER BY reference_type_id",
    )
  ).rows;
}
async function records(db: PgQueryable) {
  return (
    await db.query(
      "SELECT reference_record_id,type_key,key,name_i18n::text AS name_i18n,name,description_i18n::text AS description_i18n,description,attributes::text AS attributes,relationships::text AS relationships,status,updated_at::text AS updated_at FROM catalog_reference_records ORDER BY reference_record_id",
    )
  ).rows;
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
  const dir = await mkdtemp(join(tmpdir(), "catalog-reference-data-runner-"));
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
        if (!(await done)) throw new Error("catalog reference data runner exited without receipt");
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
  "replays stored reference data facts natively with the incumbent's rows, admin invalidations, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog reference data fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_reference_data_fixture",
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
      const stream = (id: string) => "catalog.reference-type-" + id;
      const facts = (id: string, payload: Record<string, unknown>) =>
        ({
          referenceTypeId: id,
          key: "key_" + id,
          name: "Name " + id,
          description: "About " + id,
          ...payload,
        }) as JsonObject;
      const create = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.reference-type.created", facts(id, payload));
      const revise = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id), type = "revised") =>
        appendTo(streamId, "catalog.reference-type." + type, facts(id, payload));
      const change = (id: string, type: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.reference-type." + type, payload as JsonObject);
      const recordStream = (id: string) => "catalog.reference-record-" + id;
      const recordFacts = (id: string, payload: Record<string, unknown>) =>
        ({
          referenceRecordId: id,
          typeKey: "set",
          key: "key_" + id,
          name: "Name " + id,
          description: "About " + id,
          ...payload,
        }) as JsonObject;
      const createRecord = (id: string, payload: Record<string, unknown> = {}, streamId = recordStream(id)) =>
        appendTo(streamId, "catalog.reference-record.created", recordFacts(id, payload));
      const reviseRecord = (id: string, payload: Record<string, unknown> = {}) =>
        appendTo(recordStream(id), "catalog.reference-record.revised", recordFacts(id, payload));
      const changeRecord = (id: string, type: string) =>
        appendTo(recordStream(id), "catalog.reference-record." + type, {} as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "catalog-reference-data-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "catalog-reference-data-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await records(native)).toEqual(await records(inc));
        // Catalog's admin projections gate on this checkpoint and its recovery
        // marker (afterCatalogSourceProjections), so both sides must agree.
        expect(await progress(native)).toEqual(await progress(inc));
        expect(await outbox(native)).toEqual(await outbox(inc));
        expect(await heads(native)).toEqual(await heads(inc));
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
        // Reference types through their lifecycle: a revision with localized
        // texts, a null description, a numeric key and attribute keys that are
        // not an array; attribute keys with an object and a null; a revision
        // and a publication of a type never created (no row, still
        // invalidations); a second creation that keeps the active status; a
        // fact outside the prefix and another type. Reference records: an
        // attribute object and relationships revised to the wrong shapes, a
        // record whose attributes are text, a second creation that keeps its
        // status, changes to a record never created, and a creation under a
        // type stream (creation reads its id from the payload).
        await create("c_a", { attributeKeys: ["code", "year"] });
        await revise("c_a", {
          name: { defaultLocale: "en", values: { en: " Set ", "fr-ca": "Série", de: "  " } },
          description: null,
          key: 7,
          attributeKeys: "code",
        });
        await change("c_a", "published");
        await change("c_a", "deprecated");
        await change("c_a", "archived");
        await create("c_b", { attributeKeys: [{ k: 1 }, null] });
        await revise("c_missing");
        await change("c_missing", "published");
        await create("c_d");
        await change("c_d", "published");
        await create("c_d", { key: "key_d2" });
        await create("c_z", {}, "catalogs.reference-type-c_z");
        await change("c_a", "viewed");
        await createRecord("r_a", {
          attributes: { code: "BS", year: 1999, nested: { b: 1, a: [2] } },
          relationships: [{ type: "game", key: "mtg" }],
        });
        await reviseRecord("r_a", { typeKey: "series", key: 8, attributes: ["x"], relationships: { a: 1 } });
        await changeRecord("r_a", "published");
        await createRecord("r_b", { attributes: "x" });
        await changeRecord("r_b", "deprecated");
        await createRecord("r_b", { name: "B2" });
        await reviseRecord("r_missing");
        await changeRecord("r_missing", "archived");
        await createRecord("r_c", {}, "catalog.reference-type-r_c");
        note("a", await probe());
        await ts();
        await parity();
        // Attribute keys that are not an array are the empty list.
        expect(
          (await rows(native)).map((r) => [
            r.reference_type_id,
            r.key,
            r.name,
            r.description,
            r.attribute_keys,
            r.status,
          ]),
        ).toEqual([
          ["c_a", "7", "Set", "", "[]", "archived"],
          ["c_b", "key_c_b", "Name c_b", "About c_b", '[{"k": 1}, null]', "draft"],
          ["c_d", "key_d2", "Name c_d", "About c_d", "[]", "active"],
        ]);
        expect((await rows(native)).find((r) => r.reference_type_id === "c_a")?.name_i18n).toBe(
          '{"values": {"en": "Set", "fr-CA": "Série"}, "defaultLocale": "en"}',
        );
        // Attributes that are not an object and relationships that are not an
        // array are empty; a second creation keeps the status.
        expect(
          (await records(native)).map((r) => [
            r.reference_record_id,
            r.type_key,
            r.key,
            r.name,
            r.attributes,
            r.relationships,
            r.status,
          ]),
        ).toEqual([
          ["r_a", "series", "8", "Name r_a", "{}", "[]", "active"],
          ["r_b", "set", "key_r_b", "B2", "{}", "[]", "deprecated"],
          ["r_c", "set", "key_r_c", "Name r_c", "{}", "[]", "draft"],
        ]);
        // One invalidation per handled fact, on its family's admin topic; a
        // record created under a type stream invalidates the records surface.
        const outboxKeys = (await outbox(native)).map((o) => o.patch_key);
        expect(outboxKeys).toHaveLength(20);
        expect(new Set(outboxKeys)).toEqual(
          new Set([
            ...["c_a", "c_b", "c_missing", "c_d"].map((id) => "reference-types:" + stream(id)),
            ...["r_a", "r_b", "r_missing"].map((id) => "reference-records:" + recordStream(id)),
            "reference-records:" + stream("r_c"),
          ]),
        );
        expect(await heads(native)).toMatchObject([
          { topic: "catalog:admin:reference-records", patch_key: "reference-records:" + stream("r_c") },
          { topic: "catalog:admin:reference-types", patch_key: "reference-types:" + stream("c_d") },
        ]);
        console.info("a: lifecycle, attributes, unknown types and records and filters, with their invalidations");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await revise("c_b", { key: "set_b" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "catalog-reference-data-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-reference-data-incumbent" });
        await change("c_b", "published");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-reference-data-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. For each stream that starts
        // with its creation, every write is an upsert or an update to the
        // fact's values, so the replay restores the rows as they were, even
        // where they were changed out of band.
        const kept = { rows: await rows(native), records: await records(native) };
        const tamper = async () => {
          for (const db of [native, inc]) {
            await db.query(
              "UPDATE catalog_reference_types SET name='tampered', attribute_keys='[9]' WHERE reference_type_id='c_b'",
            );
            await db.query(
              "UPDATE catalog_reference_records SET name='tampered', attributes='{\"x\": 1}', status='draft' WHERE reference_record_id='r_a'",
            );
          }
          expect({ rows: await rows(native), records: await records(native) }).not.toEqual(kept);
        };
        await tamper();
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-reference-data-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect({ rows: await rows(native), records: await records(native) }).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        await tamper();
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note("g-after", await probe());
        await ts();
        await leased(otherControl, "catalog-reference-data-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        );
        await parity();
        expect({ rows: await rows(native), records: await records(native) }).toEqual(kept);
        console.info("g: operator rebuild");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream: no key (deferring a later revision), a localized key that
        // cannot be normalized, a revision under another stream family, a key
        // another type holds, no type id, and a record without a type key.
        // Each quarantines its stream while c_b keeps moving.
        await create("q1", { key: undefined });
        await revise("q1");
        await create("q2", { name: { values: { english: "x" } } });
        await revise("q3", {}, "catalog.reference-typex-q3");
        await create("q4", { key: "set_b" });
        await create("q5", { referenceTypeId: undefined });
        await createRecord("q6", { typeKey: undefined });
        await change("c_b", "deprecated");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "catalog-reference-data-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("q2"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An array member (a PostgreSQL array literal), an object member (its
        // JSON.stringify text) and a localized key outside ASCII that JavaScript
        // case-maps to a valid tag ("en-ſt" to "en-ST"): the
        // incumbent writes each; the native runner stalls the group without
        // writing, and the incumbent applies each on handback.
        const stalledAt: Record<string, number> = {};
        for (const [label, id, extra, stored] of [
          ["c", "k_c", { key: ["x"] }, { key: '{"x"}' }],
          ["o", "k_o", { key: { en: "x" } }, { key: '{"en":"x"}' }],
          ["u", "k_u", { name: { values: { en: "U", "en-ſt": "x" } } }, { name: "U" }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await create(id, extra);
          stalledAt[label] = at;
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the row unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await rows(native)).map((r) => r.reference_type_id)).not.toContain(id);
          note(label + "-incumbent", String((await ts(native, control, "catalog-reference-data-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await rows(native)).find((r) => r.reference_type_id === id)).toMatchObject(stored);
        }
        console.info(
          "c, o, u: array, object and foreign-locale shapes stall the native group; the incumbent applies them on handback",
        );

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild. The native replay
        // stops at the first stalled fact.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "catalog-reference-data-incumbent", (ctx) =>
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
        // Rows and outbox are not compared here: the native replay stops before
        // the stalled fact while the incumbent's replay re-applies the later
        // handback facts, so types and records those touch legitimately differ.
        const head = async (db: PgQueryable) =>
          (await heads(db)).map(({ topic, position, patch_key }) => ({ topic, position, patch_key }));
        expect(await head(native)).toEqual(await head(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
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
  "a=applied 22 20",
  "b-incumbent=1",
  "b-native=applied 24 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  "f-generation={\"state\":\"active\",\"rebuilding\":false,\"projection_revision\":1}",
  "f-current=current",
  "f-after=applied 24 0",
  "g-steps=reset,completed",
  "g-after=applied 24 0",
  "d=applied 32 8",
  "d-blocked=[[\"catalog.reference-record-q6\",0],[\"catalog.reference-type-q1\",1],[\"catalog.reference-type-q2\",0],[\"catalog.reference-type-q4\",0],[\"catalog.reference-type-q5\",0],[\"catalog.reference-typex-q3\",0]]",
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 33 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 34 0",
  "u-native=page refused",
  "u-incumbent=1",
  "u-resume=applied 35 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-reference-data-projection' cannot complete rebuild with blocked streams.",
];
