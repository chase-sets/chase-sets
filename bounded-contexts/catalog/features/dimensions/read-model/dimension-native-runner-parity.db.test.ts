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

const name = "catalog_dimension_runner_parity";
const identity = "catalog-dimension-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
const eventTypes = [
  "catalog.dimension.activated",
  "catalog.dimension.archived",
  "catalog.dimension.created",
  "catalog.dimension.deprecated",
  "catalog.dimension.option-added",
  "catalog.dimension.option-deprecated",
  "catalog.dimension.option-reactivated",
  "catalog.dimension.option-revised",
  "catalog.dimension.options-reordered",
  "catalog.dimension.revised",
];
const roles = ["dimension_source_reader", "dimension_target_writer", "dimension_lease_writer"] as const;
const schemas = [
  "dimension_events",
  "dimension_native",
  "dimension_control",
  "dimension_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CATALOG_DIMENSION_RUNNER_URL,
    marker = process.env.CATALOG_DIMENSION_RUNNER_MARKER,
    binary = process.env.CATALOG_DIMENSION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_DIMENSION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_dimension_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_dimension_runner_parity$/u.test(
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
    throw new Error("invalid catalog dimension runner fixture");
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
          [name, "catalog-dimension-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO dimension_source_reader",
  );
  // A pass upserts and updates dimensions and their options and writes the realtime outbox;
  // replay-only recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON catalog_dimensions,catalog_dimension_options TO dimension_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO dimension_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO dimension_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO dimension_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO dimension_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO dimension_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO dimension_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO dimension_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Catalog's own dimension subscription from its wrapped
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
  if (!result.acquired) throw new Error("incumbent could not acquire the dimension lease");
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
      "SELECT dimension_id,key,name_i18n::text AS name_i18n,name,description_i18n::text AS description_i18n,description,value_kind,option_matching,status,updated_at::text AS updated_at FROM catalog_dimensions ORDER BY dimension_id",
    )
  ).rows;
}
async function options(db: PgQueryable) {
  return (
    await db.query(
      "SELECT dimension_id,option_id,code,label_i18n::text AS label_i18n,label,display_order,numeric_value::text AS numeric_value,status,applies_when::text AS applies_when FROM catalog_dimension_options ORDER BY dimension_id,option_id",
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
  const dir = await mkdtemp(join(tmpdir(), "catalog-dimension-runner-"));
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
        if (!(await done)) throw new Error("catalog dimension runner exited without receipt");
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
  "replays stored dimension facts natively with the incumbent's rows, admin invalidations, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog dimension fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_dimension_fixture",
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
      const stream = (id: string) => "catalog.dimension-" + id;
      const facts = (id: string, payload: Record<string, unknown>) =>
        ({
          dimensionId: id,
          key: "key_" + id,
          name: "Name " + id,
          description: "About " + id,
          ...payload,
        }) as JsonObject;
      const create = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.dimension.created", facts(id, payload));
      const revise = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id), type = "revised") =>
        appendTo(streamId, "catalog.dimension." + type, facts(id, payload));
      const change = (id: string, type: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.dimension." + type, payload as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "catalog-dimension-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "catalog-dimension-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await options(native)).toEqual(await options(inc));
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
        // A dimension through its whole lifecycle: a revision with localized
        // texts, a null description, a numeric key and a value kind that keeps
        // the stored option matching. Options added with a label, a labels
        // array and a localized map (a numeric code, a text order and a text
        // value), revised with and without their applicability, an option
        // never added, reorders by list (with unknown and null ids), empty,
        // by number and by string, and option status changes. Another
        // dimension whose revision omits its value kind, which resets its
        // option matching, and another whose revision keeps it. A revision
        // and an activation of a dimension never created (no row, still
        // invalidations); a second creation that keeps the active status; a
        // fact outside the prefix and another type.
        await create("c_a");
        await revise("c_a", {
          name: { defaultLocale: "en", values: { en: " Finish ", "fr-ca": "Fini", de: "  " } },
          description: null,
          key: 7,
          valueKind: "ordered",
        });
        await change("c_a", "option-added", {
          optionId: "o1",
          code: "holo",
          label: " Holo ",
          displayOrder: 0,
          numericValue: 1.5,
          status: "active",
          appliesWhen: [{ dimensionId: "d2", optionIds: ["x"] }],
        });
        await change("c_a", "option-added", {
          optionId: "o2",
          code: "foil",
          labels: [
            { locale: "en", value: "Foil" },
            { locale: "fr-ca", value: "Brillant" },
          ],
          displayOrder: 1,
          numericValue: null,
          status: "active",
        });
        await change("c_a", "option-added", {
          optionId: "o3",
          code: 7,
          label: { values: { en: "Three" } },
          displayOrder: "2",
          numericValue: "10.250",
          status: "active",
        });
        await change("c_a", "option-revised", {
          optionId: "o1",
          code: "holo2",
          label: "Holo 2",
          displayOrder: 5,
          numericValue: 2,
          status: "active",
        });
        await change("c_a", "option-revised", {
          optionId: "o2",
          code: "foil",
          label: null,
          labels: [{ locale: "en", value: "Foil 2" }],
          displayOrder: 1,
          numericValue: 3,
          status: "active",
          appliesWhen: [],
        });
        await change("c_a", "option-revised", { optionId: "missing", code: "x", displayOrder: 1, status: "active" });
        await change("c_a", "options-reordered", { optionIds: ["o3", "o1", "o2", "missing", null] });
        await change("c_a", "options-reordered", { optionIds: [] });
        await change("c_a", "options-reordered", { optionIds: 3 });
        await change("c_a", "option-deprecated", { optionId: "o2" });
        await change("c_a", "option-reactivated", { optionId: "o2" });
        await change("c_a", "option-deprecated", { optionId: "o3" });
        await change("c_a", "activated");
        await change("c_a", "deprecated");
        await change("c_a", "archived");
        await create("c_b", { valueKind: "ordered", optionMatching: "nearest" });
        await revise("c_b", { name: { values: { en: "B" } } });
        await create("c_c", { valueKind: "ordered", optionMatching: "nearest" });
        await revise("c_c", { valueKind: "ordered" });
        for (const id of ["a", "b", "\uFFFD"])
          await change("c_c", "option-added", { optionId: id, code: id, displayOrder: 9, status: "active" });
        await change("c_c", "options-reordered", { optionIds: "b\u{1F3B4}a" });
        await revise("c_missing");
        await change("c_missing", "activated");
        await create("c_d");
        await change("c_d", "activated");
        await create("c_d", { key: "key_d2" });
        await create("c_z", {}, "catalogs.dimension-c_z");
        await change("c_a", "viewed");
        note("a", await probe());
        await ts();
        await parity();
        expect(
          (await rows(native)).map((r) => [
            r.dimension_id,
            r.key,
            r.name,
            r.description,
            r.value_kind,
            r.option_matching,
            r.status,
          ]),
        ).toEqual([
          ["c_a", "7", "Finish", "", "ordered", "exact", "archived"],
          // An omitted value kind keeps the kind and resets the matching.
          ["c_b", "key_c_b", "B", "About c_b", "ordered", "exact", "draft"],
          // A value kind other than unordered keeps the stored matching.
          ["c_c", "key_c_c", "Name c_c", "About c_c", "ordered", "nearest", "draft"],
          ["c_d", "key_d2", "Name c_d", "About c_d", "unordered", "exact", "active"],
        ]);
        expect((await rows(native)).find((r) => r.dimension_id === "c_a")?.name_i18n).toBe(
          '{"values": {"en": "Finish", "fr-CA": "Fini"}, "defaultLocale": "en"}',
        );
        // The reorder sets each listed option's place; a revision without
        // applicability keeps it.
        expect(
          (await options(native))
            .filter((o) => o.dimension_id === "c_a")
            .map((o) => [
            o.option_id,
            o.code,
            o.label,
            o.display_order,
            o.numeric_value,
            o.status,
            o.applies_when,
          ]),
        ).toEqual([
          ["o1", "holo2", "Holo 2", 1, "2", "active", '[{"optionIds": ["x"], "dimensionId": "d2"}]'],
          ["o2", "foil", "Foil 2", 2, "3", "active", "[]"],
          ["o3", "7", "Three", 0, "10.250", "deprecated", "[]"],
        ]);
        // A string reorders by its UTF-16 code units: the astral character's
        // two lone surrogates are each sent as U+FFFD.
        const order = Object.fromEntries(
          (await options(native)).filter((o) => o.dimension_id === "c_c").map((o) => [o.option_id, o.display_order]),
        );
        expect(order).toEqual({ a: 3, b: 0, "\uFFFD": 2 });
        // One invalidation per handled fact, on the one admin topic.
        const outboxKeys = (await outbox(native)).map((o) => o.patch_key);
        expect(outboxKeys).toHaveLength(30);
        expect(new Set(outboxKeys)).toEqual(
          new Set(["c_a", "c_b", "c_c", "c_missing", "c_d"].map((id) => "dimensions:" + stream(id))),
        );
        expect(await heads(native)).toMatchObject([
          { topic: "catalog:admin:dimensions", patch_key: "dimensions:catalog.dimension-c_d" },
        ]);
        console.info("a: lifecycle, options, unknown dimensions and filters, with their invalidations");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await revise("c_b", { key: "set_b" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "catalog-dimension-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-dimension-incumbent" });
        await change("c_b", "activated");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-dimension-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. For each stream that starts
        // with its creation, every write is an upsert or an update to the
        // fact's values, so the replay restores the rows as they were, even
        // where they were changed out of band.
        const kept = { rows: await rows(native), options: await options(native) };
        const tamper = async () => {
          for (const db of [native, inc]) {
            await db.query("UPDATE catalog_dimensions SET name='tampered', option_matching='range' WHERE dimension_id='c_a'");
            await db.query(
              "UPDATE catalog_dimension_options SET label='tampered', applies_when='[9]', display_order=99 WHERE option_id='o1'",
            );
          }
          expect({ rows: await rows(native), options: await options(native) }).not.toEqual(kept);
        };
        await tamper();
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-dimension-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect({ rows: await rows(native), options: await options(native) }).toEqual(kept);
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
        await leased(otherControl, "catalog-dimension-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        );
        await parity();
        expect({ rows: await rows(native), options: await options(native) }).toEqual(kept);
        console.info("g: operator rebuild");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream: no key (deferring a later revision), a localized key that
        // cannot be normalized, a revision under another stream family, an
        // option without an order, no dimension id, an option on a dimension
        // never created (its foreign key), a reorder without a list and an
        // order that is not an integer. Each
        // quarantines its stream while c_b keeps moving.
        await create("q1", { key: undefined });
        await revise("q1");
        await create("q2", { name: { values: { english: "x" } } });
        await revise("q3", {}, "catalog.dimensionx-q3");
        await create("q4");
        await change("q4", "option-added", { optionId: "o", code: "c", status: "active" });
        await create("q5", { dimensionId: undefined });
        await change("q6", "option-added", { optionId: "o", code: "c", displayOrder: 0, status: "active" });
        await create("q7");
        await change("q7", "options-reordered", {});
        await create("q8");
        await change("q8", "option-added", { optionId: "o", code: "c", displayOrder: 1.5, status: "active" });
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
        const retried = await leased(otherControl, "catalog-dimension-incumbent", (ctx) =>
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
        for (const [label, id, append, stored] of [
          ["c", "k_c", () => create("k_c", { key: ["x"] }), { key: '{"x"}' }],
          ["o", "k_o", () => create("k_o", { key: { en: "x" } }), { key: '{"en":"x"}' }],
          ["u", "k_u", () => create("k_u", { name: { values: { en: "U", "en-ſt": "x" } } }), { name: "U" }],
          // A reorder by an object with a length on an existing dimension:
          // the incumbent's loop binds optionIds[0], undefined, and matches
          // no option.
          ["l", "c_b", () => change("c_b", "options-reordered", { optionIds: { length: 1 } }), { dimension_id: "c_b" }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await append();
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
          if (label !== "l") expect((await rows(native)).map((r) => r.dimension_id)).not.toContain(id);
          note(label + "-incumbent", String((await ts(native, control, "catalog-dimension-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await rows(native)).find((r) => r.dimension_id === id)).toMatchObject(stored);
        }
        console.info(
          "c, o, u, l: array, object, foreign-locale and length-bearing shapes stall the native group; the incumbent applies them on handback",
        );

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild. The native replay
        // stops at the first stalled fact.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "catalog-dimension-incumbent", (ctx) =>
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
        // handback facts, so dimensions those touch legitimately differ.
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
  "a=applied 32 30",
  "b-incumbent=1",
  "b-native=applied 34 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  "f-generation={\"state\":\"active\",\"rebuilding\":false,\"projection_revision\":1}",
  "f-current=current",
  "f-after=applied 34 0",
  "g-steps=reset,completed",
  "g-after=applied 34 0",
  "d=applied 47 13",
  "d-blocked=[[\"catalog.dimension-q1\",1],[\"catalog.dimension-q2\",0],[\"catalog.dimension-q4\",0],[\"catalog.dimension-q5\",0],[\"catalog.dimension-q6\",0],[\"catalog.dimension-q7\",0],[\"catalog.dimension-q8\",0],[\"catalog.dimensionx-q3\",0]]",
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 48 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 49 0",
  "u-native=page refused",
  "u-incumbent=1",
  "u-resume=applied 50 0",
  "l-native=page refused",
  "l-incumbent=1",
  "l-resume=applied 51 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-dimension-projection' cannot complete rebuild with blocked streams.",
];
