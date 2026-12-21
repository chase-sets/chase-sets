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

const name = "catalog_alias_runner_parity";
const identity = "catalog-alias-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
const eventTypes = [
  "catalog.alias.accepted",
  "catalog.alias.proposed",
  "catalog.alias.rejected",
  "catalog.alias.revoked",
];
const roles = ["alias_source_reader", "alias_target_writer", "alias_lease_writer"] as const;
const schemas = ["alias_events", "alias_native", "alias_control", "alias_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.CATALOG_ALIAS_RUNNER_URL,
    marker = process.env.CATALOG_ALIAS_RUNNER_MARKER,
    binary = process.env.CATALOG_ALIAS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_ALIAS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_alias_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_alias_runner_parity$/u.test(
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
    throw new Error("invalid catalog alias runner fixture");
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
          [name, "catalog-alias-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO alias_source_reader",
  );
  // A pass upserts and updates aliases, enqueues recompute work and writes the
  // realtime outbox; replay-only recovery truncates nothing. The reset clears
  // the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON catalog_item_aliases,catalog_reference_record_aliases TO alias_target_writer;
        GRANT SELECT,INSERT,UPDATE ON catalog_item_alias_recompute_work,catalog_reference_record_alias_recompute_work TO alias_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO alias_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO alias_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO alias_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO alias_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO alias_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO alias_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO alias_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Catalog's own alias subscription from its wrapped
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
  if (!result.acquired) throw new Error("incumbent could not acquire the alias lease");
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
  return {
    items: (
      await db.query(
        "SELECT alias_hash,catalog_item_id,target_field,alias_text,normalized_alias_text,alias_language_code,source_language_code,alias_type,confidence,review_status,provider_key,observation_id,source_category,source_profile_key,source_profile_version,mapping_fingerprint,evidence::text AS evidence,last_actor,last_reason,policy_version,proposed_at::text AS proposed_at,reviewed_at::text AS reviewed_at,updated_at::text AS updated_at FROM catalog_item_aliases ORDER BY alias_hash",
      )
    ).rows,
    references: (
      await db.query(
        "SELECT alias_hash,reference_record_id,type_key,alias_text,normalized_alias_text,alias_language_code,source_language_code,alias_type,confidence,review_status,provider_key,observation_id,source_category,source_profile_key,source_profile_version,mapping_fingerprint,evidence::text AS evidence,last_actor,last_reason,policy_version,proposed_at::text AS proposed_at,reviewed_at::text AS reviewed_at,updated_at::text AS updated_at FROM catalog_reference_record_aliases ORDER BY alias_hash",
      )
    ).rows,
  };
}
// Recompute work, whose times are the writing transaction's now(): compared
// by every other column and by their relation within the row.
async function work(db: PgQueryable) {
  return {
    items: (
      await db.query(
        "SELECT catalog_item_id AS id,reason,source_event_type,source_stream_id,source_recorded_at::text AS source_recorded_at,status,attempts,last_error,completed_at,available_at=updated_at AND created_at<=updated_at AS stamped FROM catalog_item_alias_recompute_work ORDER BY catalog_item_id",
      )
    ).rows,
    references: (
      await db.query(
        "SELECT reference_record_id AS id,reason,source_event_type,source_stream_id,source_recorded_at::text AS source_recorded_at,status,attempts,last_error,completed_at,available_at=updated_at AND created_at<=updated_at AS stamped FROM catalog_reference_record_alias_recompute_work ORDER BY reference_record_id",
      )
    ).rows,
  };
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
  const dir = await mkdtemp(join(tmpdir(), "catalog-alias-runner-"));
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
        if (!(await done)) throw new Error("catalog alias runner exited without receipt");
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
  "replays stored alias facts natively with the incumbent's rows, recompute work, admin invalidations, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog alias fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_alias_fixture",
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
      const stream = (hash: string) => "catalog.alias-" + hash;
      const proposal = (hash: string, target: Record<string, unknown>, payload: Record<string, unknown>) =>
        ({
          aliasHash: hash,
          target,
          aliasText: "Alias " + hash,
          normalizedAliasText: "alias " + hash,
          aliasLanguageCode: "en",
          sourceLanguageCode: null,
          aliasType: "name-equivalent",
          confidence: "high",
          reviewStatus: "pending",
          provenance: {
            providerKey: "tcgdex",
            observationId: "obs_" + hash,
            sourceCategory: "card",
            sourceProfileKey: "tcgdex-card",
            sourceProfileVersion: "3",
            mappingFingerprint: "fp_" + hash,
          },
          evidence: { field: "name", raw: [hash] },
          actor: "system",
          policyVersion: "alias-policy/1",
          ...payload,
        }) as JsonObject;
      const item = (id: unknown) => ({ kind: "catalog-item", targetId: id, targetKey: "name" });
      const record = (id: unknown) => ({ kind: "reference-record", targetId: id, targetKey: "set" });
      const propose = (
        hash: string,
        target: Record<string, unknown>,
        payload: Record<string, unknown> = {},
        streamId = stream(hash),
      ) => appendTo(streamId, "catalog.alias.proposed", proposal(hash, target, payload));
      const review = (
        hash: string,
        change: "accepted" | "rejected" | "revoked",
        payload: Record<string, unknown> = {},
        streamId = stream(hash),
      ) =>
        appendTo(streamId, "catalog.alias." + change, {
          reviewStatus: change,
          actor: "usr_reviewer",
          reason: change === "accepted" ? null : "not equivalent",
          policyVersion: "alias-policy/1",
          ...payload,
        } as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "catalog-alias-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "catalog-alias-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await work(native)).toEqual(await work(inc));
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
        // An auto-accepted Catalog Item alias (reviewed on proposal); a
        // pending Reference Record alias; one with no record id (no
        // recompute work); a Catalog Item id the enqueue trims, with numeric
        // and boolean scalars; reviews routed by the stored row (accepted,
        // revoked, a review of an alias never proposed and one whose row has
        // no record id); a second proposal of the first alias; and a fact
        // outside the prefix and another type.
        await propose("h_a", item("ci_1"), { reviewStatus: "auto-accepted" });
        await propose("h_b", record("rr_1"), { aliasType: "set-equivalent" });
        await propose("h_c", record(null), { aliasType: "series-equivalent", evidence: {} });
        await propose("h_d", item("  ci_2\t"), { confidence: 0.5, sourceLanguageCode: true });
        await review("h_b", "accepted");
        await review("h_a", "revoked");
        await review("h_none", "rejected");
        await review("h_c", "accepted", { reason: 7 });
        await propose("h_a", item("ci_1"), { aliasText: "Alias A2", policyVersion: 2 });
        await propose("h_z", item("ci_z"), {}, "catalogs.alias-h_z");
        await appendTo(stream("h_a"), "catalog.alias.viewed", { aliasHash: "h_a" });
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(
          a.items.map((r) => [r.alias_hash, r.catalog_item_id, r.alias_text, r.review_status, r.reviewed_at !== null]),
        ).toEqual([
          ["h_a", "ci_1", "Alias A2", "pending", false],
          ["h_d", "  ci_2\t", "Alias h_d", "pending", false],
        ]);
        expect(a.references.map((r) => [r.alias_hash, r.reference_record_id, r.review_status, r.last_reason])).toEqual([
          ["h_b", "rr_1", "accepted", null],
          ["h_c", null, "accepted", "7"],
        ]);
        expect(a.items.find((r) => r.alias_hash === "h_d")).toMatchObject({
          confidence: "0.5",
          source_language_code: "true",
        });
        const w = await work(native);
        expect(w.items.map((r) => [r.id, r.reason, r.source_event_type, r.source_stream_id])).toEqual([
          ["ci_1", "alias-proposed", "catalog.alias.proposed", stream("h_a")],
          ["ci_2", "alias-proposed", "catalog.alias.proposed", stream("h_d")],
        ]);
        expect(w.references.map((r) => [r.id, r.reason, r.source_event_type, r.stamped])).toEqual([
          ["rr_1", "alias-accepted", null, true],
        ]);
        // One invalidation per handled fact, on the one admin topic.
        expect((await outbox(native)).map((o) => o.patch_key)).toEqual(
          ["h_a", "h_b", "h_c", "h_d", "h_b", "h_a", "h_none", "h_c", "h_a"].map((h) => "catalog-aliases:" + stream(h)),
        );
        expect(await heads(native)).toMatchObject([
          { topic: "catalog:admin:catalog-aliases", patch_key: "catalog-aliases:" + stream("h_a") },
        ]);
        console.info("a: proposals, reviews routed by the stored row, recompute work and invalidations");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await review("h_d", "accepted");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "catalog-alias-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-alias-incumbent" });
        await review("h_b", "revoked");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-alias-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. A tampered alias and
        // finished recompute work on both targets show the replay ran: it
        // restores the row and enqueues the same work again as pending.
        const kept = await rows(native);
        const keptWork = await work(native);
        const tamper = async (db: PgQueryable) => {
          await db.query("UPDATE catalog_item_aliases SET review_status='accepted' WHERE alias_hash='h_a'");
          await db.query(
            "UPDATE catalog_item_alias_recompute_work SET status='completed',attempts=2,completed_at=now() WHERE catalog_item_id='ci_1'",
          );
          expect(await rows(db)).not.toEqual(kept);
          expect(await work(db)).not.toEqual(keptWork);
        };
        for (const db of [native, inc]) {
          await tamper(db);
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-alias-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await rows(native)).toEqual(kept);
        expect(await work(native)).toEqual(keptWork);
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1");

        // An operator's rebuild replays even a current group over its rows,
        // restoring the tampered native alias and work.
        await tamper(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note("g-after", await probe());
        await ts();
        await parity();
        expect(await rows(native)).toEqual(kept);
        expect(await work(native)).toEqual(keptWork);
        console.info("g: operator rebuild");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream: a Catalog Item alias with no id (deferring a later review),
        // no provenance, a review under another stream family, no target, a
        // numeric id the enqueue cannot trim after its upsert, a Reference
        // Record alias type the table refuses, no evidence (NOT NULL) and a
        // review status the table refuses. Each quarantines its stream while
        // h_d keeps moving.
        await propose("q1", item(""));
        await review("q1", "accepted");
        await propose("q2", record("rr_q2"), { provenance: null });
        await review("q3", "accepted", {}, "catalog.aliases-q3");
        await propose("q4", null as unknown as Record<string, unknown>);
        await propose("q5", record(5), { aliasType: "set-equivalent" });
        await propose("q6", record("rr_q6"));
        await propose("q7", item("ci_q7"), { evidence: undefined });
        await propose("q8", item("ci_q8"));
        await review("q8", "accepted", { reviewStatus: "bogus" });
        await review("h_d", "rejected");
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
        const retried = await leased(otherControl, "catalog-alias-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("q2"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An array member (a PostgreSQL array literal), an object member (its
        // JSON.stringify text) and a review reason array: the incumbent
        // writes each; the native runner stalls the group without writing,
        // and the incumbent applies each on handback.
        const stalledAt: Record<string, number> = {};
        for (const [label, append, check] of [
          [
            "c",
            () => propose("k_c", item("ci_k_c"), { aliasText: ["x"] }),
            async (db: PgQueryable) =>
              expect((await rows(db)).items.find((r) => r.alias_hash === "k_c")).toMatchObject({ alias_text: '{"x"}' }),
          ],
          [
            "o",
            () => propose("k_o", record("rr_k_o"), { aliasType: "set-equivalent", actor: { id: "usr_1" } }),
            async (db: PgQueryable) =>
              expect((await rows(db)).references.find((r) => r.alias_hash === "k_o")).toMatchObject({
                last_actor: '{"id":"usr_1"}',
              }),
          ],
          [
            "r",
            () => review("h_b", "revoked", { reason: ["dup", "other"] }),
            async (db: PgQueryable) =>
              expect((await rows(db)).references.find((r) => r.alias_hash === "h_b")).toMatchObject({
                last_reason: '{"dup","other"}',
              }),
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
          note(label + "-incumbent", String((await ts(native, control, "catalog-alias-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          await check(native);
        }
        console.info("c, o, r: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild. The native replay
        // stops at the first stalled fact.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "catalog-alias-incumbent", (ctx) =>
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
        // Rows and recompute work are not compared here: the native replay
        // stops before the stalled fact while the incumbent's replay
        // re-applies the later facts (the revocation of h_b with an array
        // reason among them), so the rows those touch legitimately differ.
        // Both block the same streams again, all before the stall.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(
          (await quarantineDetail(native)).blocked.every((b) => Number(b.first_blocked_global_position) < stalledAt.c!),
        ).toBe(true);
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
  "a=applied 11 9",
  "b-incumbent=1",
  "b-native=applied 13 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 13 0",
  "g-steps=reset,completed",
  "g-after=applied 13 0",
  // Four throws, four rejections, the review q1 defers, q8's proposal and h_d's review.
  "d=applied 24 11",
  'd-blocked=[["catalog.aliases-q3",0],["catalog.alias-q1",1],["catalog.alias-q2",0],["catalog.alias-q4",0],["catalog.alias-q5",0],["catalog.alias-q6",0],["catalog.alias-q7",0],["catalog.alias-q8",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 25 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 26 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 27 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-alias-projection' cannot complete rebuild with blocked streams.",
];
