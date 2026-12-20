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

const name = "catalog_display_template_runner_parity";
const identity = "catalog-display-template-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
const eventTypes = [
  "catalog.display-template.archived",
  "catalog.display-template.created",
  "catalog.display-template.deprecated",
  "catalog.display-template.published",
  "catalog.display-template.revised",
];
const roles = ["template_source_reader", "template_target_writer", "template_lease_writer"] as const;
const schemas = [
  "template_events",
  "template_native",
  "template_control",
  "template_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CATALOG_DISPLAY_TEMPLATE_RUNNER_URL,
    marker = process.env.CATALOG_DISPLAY_TEMPLATE_RUNNER_MARKER,
    binary = process.env.CATALOG_DISPLAY_TEMPLATE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_DISPLAY_TEMPLATE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_display_template_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_display_template_runner_parity$/u.test(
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
    throw new Error("invalid catalog display template runner fixture");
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
          [name, "catalog-display-template-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO template_source_reader",
  );
  // A pass upserts and updates display templates and writes the realtime outbox;
  // replay-only recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON catalog_display_templates TO template_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO template_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO template_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO template_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO template_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO template_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO template_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO template_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Catalog's own display template subscription from its wrapped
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
  // Catalog builds its groups from context.json plus code-defined ones.
  const groups = catalogModule.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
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
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the display template lease");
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
      "SELECT display_template_id,key,name_i18n::text AS name_i18n,name,description_i18n::text AS description_i18n,description,target_kind,target_id,priority,title_template,subtitle_template,required_field_keys::text AS required_field_keys,status,updated_at::text AS updated_at FROM catalog_display_templates ORDER BY display_template_id",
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
  const dir = await mkdtemp(join(tmpdir(), "catalog-display-template-runner-"));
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
        if (!(await done)) throw new Error("catalog display template runner exited without receipt");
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
  "replays stored display template facts natively with the incumbent's rows, admin invalidations, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog display template fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_display_template_fixture",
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
      const stream = (id: string) => "catalog.display-template-" + id;
      const facts = (id: string, payload: Record<string, unknown>) =>
        ({
          displayTemplateId: id,
          key: "key_" + id,
          name: { defaultLocale: "en", values: { en: "Name " + id } },
          description: { defaultLocale: "en", values: { en: "About " + id } },
          target: { kind: "category", id: "cat_" + id },
          priority: 1,
          titleTemplate: "{{name}}",
          subtitleTemplate: null,
          requiredFieldKeys: ["set"],
          ...payload,
        }) as JsonObject;
      const create = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.display-template.created", facts(id, payload));
      const revise = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.display-template.revised", facts(id, payload));
      const status = (id: string, change: "published" | "deprecated" | "archived", streamId = stream(id)) =>
        appendTo(streamId, "catalog.display-template." + change, { displayTemplateId: id });
      const ts = (db = inc, c = otherControl, owner = "catalog-display-template-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "catalog-display-template-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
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
        // A template through its whole lifecycle with a revision that binds
        // an empty name, a numeric description value, a numeric title, a
        // priority PostgreSQL parses from text and object field keys; a global
        // target that drops its id and a name resolved from its default
        // locale; a revision of a template never created (a draft row); a
        // second creation after publishing (back to draft) with an array
        // description; a numeric target id; a fact outside the prefix and
        // another type.
        await create("t_a");
        await create("t_b", {
          name: { defaultLocale: "fr-CA", values: { "fr-CA": "Nom" } },
          description: null,
          target: { kind: "global", id: "ignored" },
          subtitleTemplate: "Sub",
        });
        await revise("t_a", {
          name: "",
          description: { values: { en: 3 } },
          priority: "5",
          titleTemplate: 7,
          requiredFieldKeys: { a: 1 },
        });
        await status("t_a", "published");
        await status("t_a", "deprecated");
        await status("t_a", "archived");
        await revise("t_new");
        await create("t_c", { target: { kind: "category", id: 12 } });
        await status("t_c", "published");
        await create("t_c", { description: ["x"] });
        await create("t_z", {}, "catalogs.display-template-t_z");
        await appendTo(stream("t_a"), "catalog.display-template.viewed", { displayTemplateId: "t_a" });
        note("a", await probe());
        await ts();
        await parity();
        expect(
          (await rows(native)).map((r) => [
            r.display_template_id,
            r.key,
            r.name,
            r.description,
            r.status,
            r.target_kind,
            r.target_id,
            r.priority,
            r.title_template,
            r.subtitle_template,
            r.required_field_keys,
          ]),
        ).toEqual([
          ["t_a", "key_t_a", "", "3", "archived", "category", "cat_t_a", 5, "7", null, '{"a": 1}'],
          ["t_b", "key_t_b", "Nom", "", "draft", "global", null, 1, "{{name}}", "Sub", '["set"]'],
          ["t_c", "key_t_c", "Name t_c", "", "draft", "category", "cat_t_c", 1, "{{name}}", null, '["set"]'],
          [
            "t_new",
            "key_t_new",
            "Name t_new",
            "About t_new",
            "draft",
            "category",
            "cat_t_new",
            1,
            "{{name}}",
            null,
            '["set"]',
          ],
        ]);
        expect((await rows(native)).find((r) => r.display_template_id === "t_b")?.description_i18n).toBe("null");
        // One invalidation per handled fact, on the one admin topic.
        expect((await outbox(native)).map((o) => o.patch_key)).toEqual([
          "display-templates:catalog.display-template-t_a",
          "display-templates:catalog.display-template-t_b",
          "display-templates:catalog.display-template-t_a",
          "display-templates:catalog.display-template-t_a",
          "display-templates:catalog.display-template-t_a",
          "display-templates:catalog.display-template-t_a",
          "display-templates:catalog.display-template-t_new",
          "display-templates:catalog.display-template-t_c",
          "display-templates:catalog.display-template-t_c",
          "display-templates:catalog.display-template-t_c",
        ]);
        expect(await heads(native)).toMatchObject([
          { topic: "catalog:admin:display-templates", patch_key: "display-templates:catalog.display-template-t_c" },
        ]);
        console.info(
          "a: lifecycle, localized texts, an unknown template, scalars and filters, with their invalidations",
        );

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await revise("t_b", { key: "set_b" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "catalog-display-template-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-display-template-incumbent" });
        await status("t_b", "published");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-display-template-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-display-template-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await rows(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());
        await parity();
        console.info("g: operator rebuild");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream: no key (deferring a later revision), a name without
        // localized values, a revision under another stream family, a null
        // target, a priority PostgreSQL cannot read as an integer, a target
        // that is not an object (no kind) and another template's key. Each
        // quarantines its stream while t_b keeps moving.
        await create("q1", { key: undefined });
        await revise("q1");
        await create("q2", { name: "Plain" });
        await revise("q3", {}, "catalog.display-templatex-q3");
        await create("q4", { target: null });
        await create("q5", { priority: "high" });
        await create("q6", { target: "category" });
        await create("q7", { key: "key_t_a" });
        await status("t_b", "deprecated");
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
        const retried = await leased(otherControl, "catalog-display-template-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("q2"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An array member (a PostgreSQL array literal), an object member (its
        // JSON.stringify text) and a name whose values is a string (a lookup
        // JavaScript answers on the string): the incumbent writes each; the
        // native runner stalls the group without writing, and the incumbent
        // applies each on handback.
        const stalledAt: Record<string, number> = {};
        for (const [label, id, extra, stored] of [
          ["c", "k_c", { key: ["x"] }, { key: '{"x"}' }],
          ["o", "k_o", { titleTemplate: { en: "x" } }, { title_template: '{"en":"x"}' }],
          ["u", "k_u", { name: { values: "abc" } }, { name: "", name_i18n: '{"values": "abc"}' }],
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
          expect((await rows(native)).map((r) => r.display_template_id)).not.toContain(id);
          note(
            label + "-incumbent",
            String((await ts(native, control, "catalog-display-template-incumbent")).processed),
          );
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await rows(native)).find((r) => r.display_template_id === id)).toMatchObject(stored);
        }
        console.info(
          "c, o, u: array, object and lookup binds stall the native group; the incumbent applies them on handback",
        );

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild. The native replay
        // stops at the first stalled fact.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "catalog-display-template-incumbent", (ctx) =>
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
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await outbox(native)).toEqual(await outbox(inc));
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
  // The stream and type filters pass over two facts.
  "a=applied 12 10",
  "b-incumbent=1",
  "b-native=applied 14 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 14 0",
  "g-steps=reset,completed",
  "g-after=applied 14 0",
  // Three throws, four rejections, the revision q1 defers and t_b's change.
  "d=applied 23 9",
  'd-blocked=[["catalog.display-template-q1",1],["catalog.display-template-q2",0],["catalog.display-template-q4",0],["catalog.display-template-q5",0],["catalog.display-template-q6",0],["catalog.display-template-q7",0],["catalog.display-templatex-q3",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 24 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 25 0",
  "u-native=page refused",
  "u-incumbent=1",
  "u-resume=applied 26 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-display-template-projection' cannot complete rebuild with blocked streams.",
];
