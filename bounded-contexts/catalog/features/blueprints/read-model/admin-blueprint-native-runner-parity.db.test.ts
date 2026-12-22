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

const name = "catalog_admin_blueprint_runner_parity";
const identity = "catalog-admin-blueprint-detail-projection";
const adminIdentity = identity;
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
// The projections the handlers here wait on, run by their incumbents on each target.
const sourceIdentities = [
  "catalog-blueprint-projection",
  "catalog-component-projection",
  "catalog-field-projection",
  "catalog-dimension-projection",
];
const eventTypes = [
  "catalog.blueprint.archived",
  "catalog.blueprint.component-attached",
  "catalog.blueprint.component-detached",
  "catalog.blueprint.created",
  "catalog.blueprint.deprecated",
  "catalog.blueprint.dimensions-set",
  "catalog.blueprint.fields-set",
  "catalog.blueprint.product-resolution-rules-set",
  "catalog.blueprint.published",
  "catalog.blueprint.revised",
  "catalog.component.activated",
  "catalog.component.archived",
  "catalog.component.created",
  "catalog.component.deprecated",
  "catalog.component.revised",
  "catalog.component.rules-configured",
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
  "catalog.field.activated",
  "catalog.field.archived",
  "catalog.field.configured",
  "catalog.field.created",
  "catalog.field.deprecated",
];
const roles = [
  "admin_blueprint_source_reader",
  "admin_blueprint_target_writer",
  "admin_blueprint_lease_writer",
] as const;
const schemas = [
  "admin_blueprint_events",
  "admin_blueprint_native",
  "admin_blueprint_control",
  "admin_blueprint_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CATALOG_ADMIN_BLUEPRINT_RUNNER_URL,
    marker = process.env.CATALOG_ADMIN_BLUEPRINT_RUNNER_MARKER,
    binary = process.env.CATALOG_ADMIN_BLUEPRINT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_ADMIN_BLUEPRINT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_admin_blueprint_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_admin_blueprint_runner_parity$/u.test(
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
    throw new Error("invalid catalog admin blueprint runner fixture");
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
          [name, "catalog-admin-blueprint-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO admin_blueprint_source_reader",
  );
  // A pass reads blueprints and the names their lists use, and refreshes and
  // deletes page rows; recovery truncates nothing. The gate reads the source
  // projections' checkpoints, markers, ledgers and blocked streams, which the
  // writer can read already. The reset clears the subscription's ledger,
  // checkpoint and marker.
  await native.query(`GRANT SELECT ON catalog_blueprints,catalog_components,catalog_fields,catalog_dimensions,catalog_dimension_options TO admin_blueprint_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON catalog_admin_blueprint_detail_pages TO admin_blueprint_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO admin_blueprint_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO admin_blueprint_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO admin_blueprint_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO admin_blueprint_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds each Catalog subscription from its handler set: the detail
// page's gated one, and the source projections' that it waits on. The runner reads its source from a separate schema here so the native
// side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, identity = adminIdentity) {
  const services = catalogModule.createServices(createProjectionAwarePool(target), {});
  const sets = catalogModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  const admin = identity === adminIdentity;
  if (admin) {
    expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
    expect(set.inlineApply).not.toBe(true);
    // The handler set lists its handlers' types; the worker's local
    // subscription defaults the prefix to the context's own.
    expect(set.eventTypes).toEqual(eventTypes);
    expect(set.streamPrefixes).toBeUndefined();
  }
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
  expect(runner.checkpointKey).toBe(identity + ":catalog:v1");
  // Catalog declares no group for the detail page projection, so the runtime
  // gives it a local one: revision 1, no owned tables and no reset strategy.
  if (admin) expect(catalogModule.buildProjectionGroups().filter((g) => g.projectionName === identity)).toEqual([]);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "catalog",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...catalogModule, eventSubscriptions: [], buildProjectionGroups: () => [] },
      },
    ],
    [runner],
  );
  if (admin) expect(group).toMatchObject({ resetStrategy: undefined, projectionRevision: 1, ownedTables: [] });
  return { runner, group: group! };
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
  if (!result.acquired) throw new Error("incumbent could not acquire the lease " + lease);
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
// The page table. Timestamps as the server renders them; jsonb as its
// normalized text.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT blueprint_id,key,name_i18n::text AS name_i18n,name,description_i18n::text AS description_i18n,description,status,components::text AS components,field_rules::text AS field_rules,dimension_rules::text AS dimension_rules,canonical_dimension_order::text AS canonical_dimension_order,updated_at::text AS updated_at FROM catalog_admin_blueprint_detail_pages ORDER BY blueprint_id`,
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
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications WHERE projection_key=$1 ORDER BY global_position",
      [key],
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
  const dir = await mkdtemp(join(tmpdir(), "catalog-admin-blueprint-runner-"));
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
        if (!(await done)) throw new Error("catalog admin blueprint runner exited without receipt");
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
  "refreshes admin blueprint detail pages natively after the source projections, with the incumbent's rows, ledger, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog admin blueprint fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_admin_blueprint_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: Record<string, unknown>) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const text = (id: string) => ({ key: "key_" + id, name: "Name " + id, description: "About " + id });
      const behavior = { filterable: false, searchable: false, sortable: false };
      const field = (id: string, payload: Record<string, unknown> = {}) =>
        appendTo("catalog.field-" + id, "catalog.field.created", {
          fieldId: id,
          ...text(id),
          valueType: "string",
          behavior,
          ...payload,
        });
      const configureField = (id: string, payload: Record<string, unknown>, streamId = "catalog.field-" + id) =>
        appendTo(streamId, "catalog.field.configured", { ...text(id), valueType: "string", behavior, ...payload });
      const dimension = (id: string, payload: Record<string, unknown> = {}) =>
        appendTo("catalog.dimension-" + id, "catalog.dimension.created", { dimensionId: id, ...text(id), ...payload });
      const option = (dim: string, id: string, payload: Record<string, unknown> = {}, change = "option-added") =>
        appendTo("catalog.dimension-" + dim, "catalog.dimension." + change, {
          optionId: id,
          code: id.toUpperCase(),
          label: "Label " + id,
          displayOrder: 1,
          numericValue: null,
          status: "active",
          ...payload,
        });
      const component = (id: string, payload: Record<string, unknown> = {}, streamId = "catalog.component-" + id) =>
        appendTo(streamId, "catalog.component.created", { componentId: id, ...text(id), ...payload });
      const blueprint = (id: string, payload: Record<string, unknown> = {}, streamId = "catalog.blueprint-" + id) =>
        appendTo(streamId, "catalog.blueprint.created", { blueprintId: id, ...text(id), ...payload });
      const shape = (id: string, type: string, payload: Record<string, unknown> = {}) =>
        appendTo("catalog.blueprint-" + id, "catalog.blueprint." + type, payload);
      // The detail page incumbent on a target, under its own lease.
      const ts = (db = inc, c = otherControl, owner = "catalog-admin-blueprint-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      // The same, answering a dependency wait's message instead of throwing it.
      // The incumbent's dependency wait names the event, so only its kind is kept.
      const tsWait = (db = inc, c = otherControl) =>
        ts(db, c).then(
          (r) => "processed " + r.processed,
          (error: unknown) =>
            error instanceof Error &&
            /^catalog-(blueprint|component|field|dimension)-projection has not applied /u.test(error.message)
              ? "dependency wait"
              : error instanceof Error
                ? error.message
                : "rejected",
        );
      // The source projections' incumbents, which write what the page reads.
      const src = (db: PgTransactionalPool, c: PgQueryable, sourceIdentity: string) =>
        leased(
          c,
          "catalog-source-incumbent",
          (ctx) => incumbent(db, source, sourceIdentity).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          "projection-group:catalog." + sourceIdentity,
        );
      const sources = async () => {
        for (const sourceIdentity of sourceIdentities) {
          await src(inc, otherControl, sourceIdentity);
          await src(native, control, sourceIdentity);
        }
      };
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const) {
        await leased(c, "catalog-admin-blueprint-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
        for (const sourceIdentity of sourceIdentities)
          await leased(
            c,
            "catalog-source-setup",
            (ctx) => rebuildProjectionGroup(incumbent(db, source, sourceIdentity).group, ctx),
            "projection-group:catalog." + sourceIdentity,
          );
      }
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await progress(native)).toEqual(await progress(inc));
        expect(await outbox(native)).toEqual(await outbox(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const page = async (id: string) => (await rows(native)).find((r) => r.blueprint_id === id);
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
        // Fields, dimensions and options, components, a blueprint whose lists
        // name them (with a component, option and dimensions that have no row
        // and a canonical member that is not a string), one whose field rules
        // are odd (a primitive rule, a numeric id and required and an extra
        // member), renames that refresh dependents by component, field, clause
        // dimension, canonical dimension and option, a status change of a
        // blueprint never created, a blueprint created on another stream
        // family, one outside the prefix and another type.
        await field("fld_a", { name: { defaultLocale: "en", values: { en: "Grade", "fr-ca": "Note" } } });
        await field("fld_b");
        await dimension("dim_a", { name: "Condition" });
        await dimension("dim_b");
        await dimension("dim_c", { name: "Language" });
        await option("dim_a", "opt_nm", { label: "Near Mint", displayOrder: 2, numericValue: 9.5 });
        await option("dim_a", "opt_lp", { displayOrder: 1 });
        await option("dim_b", "opt_holo", { numericValue: 0.1 });
        await component("cmp_a", { name: { defaultLocale: "en", values: { en: " Card ", de: "Karte" } } });
        await component("cmp_b");
        await blueprint("bp_a", {
          name: { defaultLocale: "en", values: { en: "Single", de: "Einzel" } },
          description: null,
        });
        await shape("bp_a", "component-attached", { componentId: "cmp_a" });
        await shape("bp_a", "component-attached", { componentId: "cmp_gone" });
        await shape("bp_a", "component-attached", { componentId: "cmp_b" });
        await shape("bp_a", "component-detached", { componentId: "cmp_b" });
        await shape("bp_a", "fields-set", { fieldRules: [{ fieldId: "fld_a", required: true }] });
        await shape("bp_a", "dimensions-set", {
          dimensionRules: [
            {
              dimensionId: "dim_a",
              required: true,
              allowedOptionIds: ["opt_nm", "opt_lp", "opt_gone"],
              appliesWhen: [{ dimensionId: "dim_b", optionIds: ["opt_holo"] }, { dimensionId: "dim_gone" }],
            },
          ],
        });
        await shape("bp_a", "product-resolution-rules-set", {
          canonicalDimensionOrder: ["dim_c", "dim_a", "dim_lost", 7],
        });
        await shape("bp_a", "published");
        const bpB = await blueprint("bp_b");
        await shape("bp_b", "fields-set", {
          fieldRules: [{ fieldId: "fld_b" }, "odd", { fieldId: 7, required: 1.5 }, { fieldId: "fld_a", extra: [1] }],
        });
        await shape("bp_ghost", "published");
        await configureField("fld_a", { name: "Grade Label" });
        for (const [dim, name] of [
          ["dim_b", "Finish"],
          ["dim_c", "Idiom"],
        ])
          await appendTo("catalog.dimension-" + dim, "catalog.dimension.revised", {
            ...text(dim),
            name,
            valueKind: "unordered",
            optionMatching: "exact",
          });
        await option("dim_a", "opt_nm", { label: "NM", displayOrder: 2, numericValue: 9.75 }, "option-revised");
        await appendTo("catalog.dimension-dim_a", "catalog.dimension.options-reordered", {
          optionIds: ["opt_lp", "opt_nm"],
        });
        await appendTo("catalog.component-cmp_a", "catalog.component.revised", { ...text("cmp_a"), name: "Card Face" });
        await blueprint("bp_f", {}, "catalog.elsewhere-bp_f");
        await blueprint("bp_z", {}, "catalogs.blueprint-bp_z");
        await appendTo("catalog.blueprint-bp_a", "catalog.blueprint.viewed", {});
        await sources();
        // A blueprint time with microseconds: node-postgres reads it as a
        // JavaScript Date, so the incumbent writes whole milliseconds.
        for (const db of [native, inc])
          await db.query(
            "UPDATE catalog_blueprints SET updated_at = updated_at + interval '0.000789 seconds' WHERE blueprint_id = 'bp_a'",
          );
        note("a", await probe());
        note("a-incumbent", await tsWait());
        await parity();
        expect((await rows(native)).map((r) => r.blueprint_id)).toEqual(["bp_a", "bp_b", "bp_f"]);
        const a = (await page("bp_a"))!;
        const lists = [a.components, a.field_rules, a.dimension_rules, a.canonical_dimension_order]
          .map(String)
          .join("");
        for (const part of [
          '"name": "Card Face"',
          '"name": "cmp_gone"',
          '"fieldName": "Grade Label"',
          '"dimensionName": "Condition"',
          '"dimensionName": "Finish"',
          '"dimensionName": "Idiom"',
          '"dimensionName": "dim_lost"',
          '"label": "NM"',
          '"numericValue": 9.75',
          '"numericValue": 0.1',
          '"code": "opt_gone"',
          '"dimensionName": "dim_gone"',
        ])
          expect(lists).toContain(part);
        expect((JSON.parse(String(a.components)) as { componentId: string }[]).map((c) => c.componentId)).toEqual([
          "cmp_a",
          "cmp_gone",
        ]);
        expect(
          (JSON.parse(String(a.canonical_dimension_order)) as { dimensionId: string }[]).map((d) => d.dimensionId),
        ).toEqual(["dim_c", "dim_a", "dim_lost"]);
        expect(JSON.parse(String((await page("bp_b"))!.dimension_rules))).toEqual([]);
        expect(await quarantineDetail(native)).toEqual({ blocked: [], poison: [] });
        expect(
          (
            await native.query(
              `SELECT extract(microseconds FROM b.updated_at)::bigint % 1000 AS sub, p.updated_at = date_trunc('milliseconds', b.updated_at) AS whole
              FROM catalog_blueprints b JOIN catalog_admin_blueprint_detail_pages p USING (blueprint_id) WHERE blueprint_id = 'bp_a'`,
            )
          ).rows,
        ).toEqual([{ sub: "789", whole: true }]);
        console.info(
          "a: blueprints, component, field, dimension, canonical and option dependents, odd rules and filters",
        );

        // A fact the field projection has not applied yet: both groups wait
        // on it as transient and apply it once that projection has.
        await configureField("fld_a", { name: "Grade Name" });
        note("w-native", await probe());
        note("w-incumbent", await tsWait());
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect((await ledger(native)).at(-1)).toMatchObject({ status: "transient" });
        expect(await rows(native)).toEqual(await rows(inc));
        await sources();
        note("w-resume", await probe());
        note("w-resume-incumbent", await tsWait());
        await parity();
        expect((await page("bp_a"))!.field_rules).toContain('"fieldName": "Grade Name"');
        console.info("w: both wait for the field projection, then refresh");

        // Each dependents lookup on its own, once the pages exist: blank the
        // list the lookup must restore, then rename one dependency the lookup
        // alone reaches (a component, a canonical-only dimension, a
        // clause-only dimension and an allowed option).
        for (const [label, column, append, name] of [
          [
            "component",
            "components",
            () =>
              appendTo("catalog.component-cmp_a", "catalog.component.revised", { ...text("cmp_a"), name: "Card Back" }),
            '"name": "Card Back"',
          ],
          [
            "canonical",
            "canonical_dimension_order",
            () =>
              appendTo("catalog.dimension-dim_c", "catalog.dimension.revised", {
                ...text("dim_c"),
                name: "Tongue",
                valueKind: "unordered",
                optionMatching: "exact",
              }),
            '"dimensionName": "Tongue"',
          ],
          [
            "clause",
            "dimension_rules",
            () =>
              appendTo("catalog.dimension-dim_b", "catalog.dimension.revised", {
                ...text("dim_b"),
                name: "Sheen",
                valueKind: "unordered",
                optionMatching: "exact",
              }),
            '"dimensionName": "Sheen"',
          ],
          [
            "option",
            "dimension_rules",
            () => option("dim_a", "opt_nm", { label: "Mint", displayOrder: 2, numericValue: 9.75 }, "option-revised"),
            '"label": "Mint"',
          ],
        ] as const) {
          for (const db of [native, inc])
            await db.query(
              `UPDATE catalog_admin_blueprint_detail_pages SET ${column} = '[]'::jsonb WHERE blueprint_id = 'bp_a'`,
            );
          await append();
          await sources();
          note("d-" + label, await probe());
          note("d-" + label + "-incumbent", await tsWait());
          await parity();
          expect(String((await page("bp_a"))![column])).toContain(name);
        }
        console.info("d: each dependents lookup alone restores the page it names");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await shape("bp_a", "deprecated");
        await sources();
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-admin-blueprint-incumbent" });
        await option("dim_b", "opt_holo", {}, "option-deprecated");
        await sources();
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-admin-blueprint-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay every fact over
        // the kept rows (the group owns no tables), which restores a page row
        // changed out of band from its blueprint, as the incumbent's sync does.
        const kept = await rows(native);
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "UPDATE catalog_admin_blueprint_detail_pages SET name = 'tampered' WHERE blueprint_id = 'bp_b'",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-admin-blueprint-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        expect(await rows(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await progress(native)).toEqual(await progress(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 and restores the pages");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // A created array id (a PostgreSQL array literal) and object id (its
        // JSON.stringify text), and field rules with a null rule: the
        // blueprint projection writes each, the incumbent refreshes or
        // quarantines; the native runner stalls the group without writing,
        // and the incumbent applies each on handback.
        for (const [label, stream, type, payload] of [
          ["c", "catalog.blueprint-k_c", "catalog.blueprint.created", { ...text("x"), blueprintId: ["bp_k"] }],
          ["o", "catalog.blueprint-k_o", "catalog.blueprint.created", { ...text("x"), blueprintId: { b: "k" } }],
          ["r", "catalog.blueprint-bp_b", "catalog.blueprint.fields-set", { fieldRules: [null] }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const pagesBefore = await rows(native);
          const at = await appendTo(stream, type, payload);
          await sources();
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          expect(await rows(native)).toEqual(pagesBefore);
          note(label + "-incumbent", String((await ts(native, control)).processed));
          note(label + "-resume", await probe());
          await ts();
        }
        const ids = (await rows(native)).map((r) => r.blueprint_id);
        expect(ids).toContain('{"bp_k"}');
        expect(ids).toContain('{"b":"k"}');
        expect((await quarantineDetail(native)).blocked.map((b) => b.stream_id)).toEqual(["catalog.blueprint-bp_b"]);
        await parity();
        console.info(
          "c, o, r: array and object ids and a null rule stall the native group; the incumbent applies them on handback",
        );

        // A lost recovery marker with the stalled facts in the history: the
        // native replay stops at the first fact that refreshes a stalling page,
        // bp_b's creation, since a refresh reads the blueprint's current rules.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        expect(await generation(native)).toEqual({ state: "rebuilding", rebuilding: true, projection_revision: 1 });
        expect((await checkpoint(native)).pos).toBe(String(bpB - 1));
        // The incumbent quarantines bp_b's stream again in either replay, and
        // neither its rebuild nor a later sync completes over a blocked stream.
        const sync = (db: typeof native, c: typeof control) =>
          leased(c, "catalog-admin-blueprint-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(db, source).group, ctx),
          ).then(
            () => "completed",
            (error: unknown) => (error instanceof Error ? error.message : "rejected"),
          );
        for (const [db, c] of [
          [inc, otherControl],
          [inc, otherControl],
          [native, control],
        ] as const)
          note("e-incumbent", await sync(db, c));
        expect(await generation(native)).toEqual({ state: "rebuilding", rebuilding: true, projection_revision: 1 });
        expect(await generation(inc)).toEqual(await generation(native));
        expect((await quarantineDetail(native)).blocked.map((b) => b.stream_id)).toEqual(["catalog.blueprint-bp_b"]);
        await parity();
        // With no blocked stream left, the next sync completes both. The row is edited directly here,
        // standing in for a retry after a fix.
        for (const [db, c] of [
          [inc, otherControl],
          [native, control],
        ] as const) {
          await db.query("UPDATE event_projection_blocked_streams SET state='resolved' WHERE projection_key=$1", [key]);
          note("e-resolved", await sync(db, c));
        }
        expect(await generation(native)).toEqual({ state: "active", rebuilding: false, projection_revision: 1 });
        expect(await generation(inc)).toEqual(await generation(native));
        await parity();
        console.info(
          "e: a replay over stalled facts stops natively and completes on handback once its stream is resolved",
        );

        // A field change under another stream family: the field projection
        // quarantines it, so its checkpoint never covers the fact and both
        // detail page groups hold on it until an operator resolves that stream.
        await configureField("q", {}, "catalog.fieldx-q");
        await sources();
        note("z-native", await probe());
        note("z-incumbent", await tsWait());
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("z: a fact the field projection quarantined holds both groups");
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
  // The stream and type filters pass over two facts.
  "a=applied 31 29",
  "a-incumbent=processed 29",
  // The dependency wait: the native pass stops on it as transient, the
  // incumbent throws it; both resume once the field projection applies it.
  "w-native=page refused",
  "w-incumbent=dependency wait",
  "w-resume=applied 32 1",
  "w-resume-incumbent=processed 1",
  "d-component=applied 33 1",
  "d-component-incumbent=processed 1",
  "d-canonical=applied 34 1",
  "d-canonical-incumbent=processed 1",
  "d-clause=applied 35 1",
  "d-clause-incumbent=processed 1",
  "d-option=applied 36 1",
  "d-option-incumbent=processed 1",
  "b-incumbent=1",
  "b-native=applied 38 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 38 0",
  "g-steps=reset,completed",
  "g-after=applied 38 0",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 39 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 40 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 41 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-admin-blueprint-detail-projection' cannot complete rebuild with blocked streams.",
  "e-incumbent=Projection group 'catalog.catalog-admin-blueprint-detail-projection' cannot complete rebuild with blocked streams.",
  "e-incumbent=Projection group 'catalog.catalog-admin-blueprint-detail-projection' cannot complete rebuild with blocked streams.",
  "e-resolved=completed",
  "e-resolved=completed",
  "z-native=page refused",
  "z-incumbent=dependency wait",
];
