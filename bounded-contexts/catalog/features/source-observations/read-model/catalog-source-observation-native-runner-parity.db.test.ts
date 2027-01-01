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

const name = "catalog_source_observation_runner_parity";
const identity = "catalog-source-observation-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
const eventTypes = [
  "catalog.merge-candidate.created",
  "catalog.merge-candidate.deferred",
  "catalog.merge-candidate.ignored",
  "catalog.merge-candidate.marked-stale",
  "catalog.merge-candidate.observation-added",
  "catalog.merge-candidate.observation-removed",
  "catalog.merge-candidate.promoted",
  "catalog.merge-candidate.promotion-applied",
  "catalog.merge-candidate.refreshed",
  "catalog.merge-candidate.split",
  "catalog.merge-candidate.superseded",
  "catalog.merge-candidate.updated",
  "catalog.source-observation.changed",
  "catalog.source-observation.deferred",
  "catalog.source-observation.normalized-evidence-chunk-recorded",
  "catalog.source-observation.promoted",
  "catalog.source-observation.promotion-plan-recorded",
  "catalog.source-observation.recorded",
  "catalog.source-observation.reference-promoted",
  "catalog.source-observation.reference-promotion-plan-recorded",
  "catalog.source-observation.refreshed",
  "catalog.source-observation.rejected",
  "catalog.source-observation.source-payload-chunk-recorded",
];
const roles = ["observation_source_reader", "observation_target_writer", "observation_lease_writer"] as const;
const schemas = [
  "observation_events",
  "observation_native",
  "observation_control",
  "observation_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CATALOG_SOURCE_OBSERVATION_RUNNER_URL,
    marker = process.env.CATALOG_SOURCE_OBSERVATION_RUNNER_MARKER,
    binary = process.env.CATALOG_SOURCE_OBSERVATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_SOURCE_OBSERVATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_source_observation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_source_observation_runner_parity$/u.test(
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
    throw new Error("invalid catalog source observation runner fixture");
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
          [name, "catalog-source-observation-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO observation_source_reader",
  );
  // A pass writes the four owned tables, the two payload assemblies and the
  // realtime outbox, and recovery truncates the owned ones. The reset clears
  // the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON catalog_source_observations,catalog_merge_candidates TO observation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON catalog_source_observation_integration_scope_summaries,catalog_merge_candidate_observations TO observation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON catalog_source_observation_payload_assemblies,catalog_source_observation_normalized_evidence_assemblies TO observation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO observation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO observation_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO observation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO observation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO observation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO observation_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO observation_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the Catalog subscription from its handler set. The runner
// reads its source from a separate schema here so the native side can hold a
// read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = catalogModule.createServices(createProjectionAwarePool(target), {});
  const sets = catalogModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local
  // subscription defaults the prefix to the context's own.
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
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
  expect(runner.checkpointKey).toBe(identity + ":catalog:v1");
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
  expect(group).toMatchObject({
    resetStrategy: "truncate-owned-tables",
    projectionRevision: 1,
    ownedTables: [
      "catalog_source_observations",
      "catalog_source_observation_integration_scope_summaries",
      "catalog_merge_candidates",
      "catalog_merge_candidate_observations",
    ],
  });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the lease");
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
// Every column of the tables a pass writes. Timestamps as the server renders
// them; jsonb as its normalized text.
const written = {
  observations: ["catalog_source_observations", "observation_id"],
  summaries: [
    "catalog_source_observation_integration_scope_summaries",
    "provider_key,language_code,product_line_id,series_id,expansion_id",
  ],
  candidates: ["catalog_merge_candidates", "candidate_id"],
  members: ["catalog_merge_candidate_observations", "candidate_id,observation_id"],
  payloads: ["catalog_source_observation_payload_assemblies", "observation_id"],
  evidence: ["catalog_source_observation_normalized_evidence_assemblies", "observation_id"],
} as const;
type StoredRow = Record<string, string | null>;
async function rows(db: PgQueryable) {
  const out = {} as Record<keyof typeof written, StoredRow[]>;
  for (const [label, [table, order]] of Object.entries(written)) {
    const { rows: columns } = await db.query<{ name: string }>(
      `SELECT attname AS name FROM pg_attribute WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attname`,
      [table],
    );
    expect(columns.length).toBeGreaterThan(6);
    out[label as keyof typeof written] = (
      await db.query<StoredRow>(
        `SELECT ${columns.map((c) => `${c.name}::text AS ${c.name}`).join(",")} FROM ${table} ORDER BY ${order}`,
      )
    ).rows;
  }
  return out;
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
  const dir = await mkdtemp(join(tmpdir(), "catalog-source-observation-runner-"));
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
        if (!(await done)) throw new Error("catalog source observation runner exited without receipt");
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
  "projects source observations and merge candidates natively with the incumbent's rows, realtime patches, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog source observation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const targets = [
        [inc, otherControl],
        [native, control],
      ] as const;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_source_observation_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      type Payload = Record<string, unknown>;
      async function appendTo(streamId: string, type: string, payload: Payload) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: "catalog." + type, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const observationStream = (id: string) => "catalog.source-observation-" + id;
      const candidateStream = (id: string) => "catalog.merge-candidate-" + id;
      const at = "2026-12-01T00:00:00.000Z";
      const observation = (id: string, payload: Payload = {}): Payload => ({
        observationId: id,
        syncRunId: "run_1",
        providerKey: "prov",
        externalKey: "ext:" + id,
        sourceUrl: "https://prov.example/" + id,
        languageCode: "en",
        sourceRecordHash: "sha256:" + id,
        sourceUpdatedAt: null,
        observedAt: at,
        sourceProfileKey: "Set-Data",
        sourceProfileVersion: "1",
        sourceMappingFingerprint: "sha256:map",
        normalized: { name: "Name " + id, seriesId: "s1", seriesName: "Series", expansionId: "e1", setName: "Base" },
        sourcePayload: { productLineId: "pl", productLineName: "Line" },
        ...payload,
      });
      const observe = (id: string, type: string, payload: Payload, streamId = observationStream(id)) =>
        appendTo(streamId, "source-observation." + type, payload);
      const record = (id: string, payload: Payload = {}, type = "recorded") =>
        observe(id, type, observation(id, payload));
      const promotion = {
        promotedAt: "2026-12-02T00:00:00.000Z",
        promotionProfileKey: " Promote ",
        promotionProfileVersion: "2",
        promotionPlanFingerprint: "sha256:plan",
      };
      // A header that announces one or both payloads in chunks, as the domain
      // stores an oversized observation.
      const encoding = "json-utf8-base64-v1";
      const chunked = (counts: { source?: unknown; evidence?: unknown }, payload: Payload = {}): Payload => ({
        ...("source" in counts
          ? { sourcePayload: undefined, sourcePayloadEncoding: encoding, sourcePayloadChunkCount: counts.source }
          : {}),
        ...("evidence" in counts
          ? {
              normalized: undefined,
              normalizedEvidenceEncoding: encoding,
              normalizedEvidenceChunkCount: counts.evidence,
            }
          : {}),
        ...payload,
      });
      const split = (value: unknown, count: number) => {
        const bytes = Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8");
        const size = Math.ceil(bytes.length / count);
        return Array.from({ length: count }, (_, i) => bytes.subarray(i * size, (i + 1) * size).toString("base64"));
      };
      const chunk = (
        id: string,
        half: "source" | "evidence",
        chunkIndex: number,
        chunkCount: number,
        encoded: unknown,
        payload: Payload = {},
      ) =>
        observe(id, half === "source" ? "source-payload-chunk-recorded" : "normalized-evidence-chunk-recorded", {
          observationId: id,
          sourceRecordHash: "sha256:" + id,
          chunkIndex,
          chunkCount,
          [half === "source" ? "encodedPayload" : "encodedNormalizedEvidence"]: encoded,
          ...payload,
        });
      const member = (id: string, payload: Payload = {}) => ({
        observationId: id,
        syncRunId: "run_1",
        providerKey: "prov",
        externalKey: "ext:" + id,
        sourceRecordHash: "sha256:" + id,
        sourceProfileKey: "set-data",
        sourceProfileVersion: "1",
        sourceMappingFingerprint: "sha256:map",
        observedAt: at,
        addedAt: at,
        ...payload,
      });
      const snapshot = (ids: string[], payload: Payload = {}) => ({
        identity: { scopeRecordId: "scope_1", tcg: "pokemon", number: 4.5 },
        identityFingerprint: "sha256:identity",
        syncRunIds: ["run_1"],
        matches: { catalogItemId: "item_1", productIds: ["item_1::"] },
        proposedCatalogItemFacts: { title: "Charizard", big: 1e21, "\u2028": "\u00e9" },
        proposedExternalCatalogItemReferences: [{ providerKey: "prov", externalKey: "x" }],
        proposedExternalProductReferences: [],
        conflicts: [],
        warnings: [{ code: "w" }],
        fieldProvenance: [],
        promotionIntent: "create-catalog-item",
        membership: ids.map((id) => member(id)),
        ...payload,
      });
      const audit = (reason: unknown) => ({ audit: { reason, performedByUserId: "usr_audit" } });
      const candidate = (id: string, type: string, payload: Payload = {}, streamId = candidateStream(id)) =>
        appendTo(streamId, "merge-candidate." + type, { candidateId: id, ...payload });
      const create = (id: string, ids: string[], payload: Payload = {}) =>
        candidate(id, "created", { status: "ready", createdAt: at, snapshot: snapshot(ids), ...payload });
      // The incumbent on a target, under its own lease.
      const ts = (db: PgTransactionalPool = inc, c: PgQueryable = otherControl) =>
        leased(c, "catalog-source-observation-incumbent", (ctx) =>
          incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of targets)
        await leased(c, "catalog-source-observation-setup", (ctx) =>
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
      const stored = async (table: keyof typeof written, id: string, column = "observation_id") =>
        (await rows(native))[table].find((r) => r[column] === id);
      const patches = async (id: string) =>
        (await outbox(native)).filter((r) => (r as { patch_key: string }).patch_key.endsWith(id)).length;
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
      const sync = (db: PgTransactionalPool, c: PgQueryable) =>
        leased(c, "catalog-source-observation-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(db, source).group, ctx),
        ).then(
          () => "completed",
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );

      await withProbe(config, fixture.passwords, async (probe) => {
        // Both sides apply what is stored and must agree.
        const both = async (label: string) => {
          note(label, await probe());
          note(label + "-incumbent", "processed " + (await ts()).processed);
          await parity();
        };
        note("empty", await probe());
        // Observations through every review state and between integration
        // scopes, the two repaired provider shapes, and facts the stream and
        // type filters skip.
        await record("o_a");
        await record("o_b", { sourceUpdatedAt: "2026-11-30T10:00:00.123Z", syncRunId: "  " });
        await record("o_c", { languageCode: "ja", syncRunId: undefined });
        await record("o_d", {
          sourcePayload: { detail: { productLineId: "pl2", productLineName: "Detail" }, n: 1e21, z: -0.0 },
          normalized: { mergeIdentity: { productLineId: "no" }, setId: "e2", t: "\u2028\u00e9", small: 1.5e-7 },
        });
        await record("o_e", { normalized: null, sourcePayload: [1, "x"] });
        await observe("o_a", "promoted", { catalogItemId: "item_1", ...promotion });
        await observe("o_b", "reference-promoted", { referenceRecordId: "ref_1", ...promotion });
        await observe("o_c", "rejected", { reason: "Not a card" });
        await observe("o_d", "deferred", { reviewStatus: "observed", reason: null });
        await observe("o_e", "promotion-plan-recorded", { catalogItemId: "item_2", ...promotion });
        await observe("o_e", "reference-promotion-plan-recorded", { referenceRecordId: "ref_2", ...promotion });
        await record("o_a", { normalized: { setName: "Jungle" }, sourceRecordHash: "sha256:o_a2" }, "changed");
        await record(
          "o_b",
          {
            syncRunId: "  ",
            status: "promoted",
            statusReason: "kept",
            promotedCatalogItemId: null,
            promotedReferenceRecordId: "ref_1",
            ...promotion,
          },
          "refreshed",
        );
        await record("o_y", {
          providerKey: "ygojson",
          normalized: { kind: "yugioh-set-reference", ygojsonId: "yg_1", setId: "" },
        });
        await record("o_m", {
          providerKey: "mtgjson",
          sourcePayload: { set: { code: "5DN", cards: [{ name: "Vedalken" }], languages: ["en"] }, meta: { v: 1 } },
        });
        await observe("o_gone", "rejected", { reason: "Never recorded" });
        await observe("o_z", "recorded", observation("o_z"), "catalogs.source-observation-o_z");
        await observe("o_a", "viewed", {});
        await both("a");
        expect(await quarantineDetail(native)).toMatchObject({ blocked: [], poison: [] });
        expect(await stored("observations", "o_a")).toMatchObject({
          status: "changed",
          promoted_catalog_item_id: "item_1",
          source_profile_key: "set-data",
          promotion_profile_key: "promote",
        });
        expect(await stored("observations", "o_b")).toMatchObject({ sync_run_id: null, status_reason: "kept" });
        expect(await stored("observations", "o_y")).toMatchObject({
          normalized: '{"kind": "yugioh-set-reference", "setId": "yg_1", "ygojsonId": "yg_1"}',
        });
        expect((await stored("observations", "o_m"))!.source_payload).not.toContain("Vedalken");
        expect(await stored("summaries", "e1", "expansion_id")).toMatchObject({ total_observations: "1" });
        expect(await patches("o_gone")).toBe(1);
        console.info("a: review states, scope moves and repaired provider shapes match");

        // An oversized payload in chunks, read between them: the header and
        // the first chunks leave an assembly and no patch, and the last chunk
        // writes the observation, drops the assemblies and records the patch.
        const text = "\u00e9\u65e7\u{1f0cf}".repeat(40);
        const payload = { productLineId: "pl", text, n: 0.1, nested: [null, true, 12345678901234567890] };
        const [first, second, third] = split(payload, 3);
        await record("c_a", chunked({ source: 3 }));
        await chunk("c_a", "source", 0, 3, first);
        await chunk("c_a", "source", 1, 3, second);
        await both("c-part");
        expect(await stored("payloads", "c_a")).toMatchObject({ expected_chunk_count: "3" });
        expect(await stored("observations", "c_a")).toBeUndefined();
        expect(await patches("c_a")).toBe(0);
        await chunk("c_a", "source", 2, 3, third);
        await both("c-last");
        expect(await stored("payloads", "c_a")).toBeUndefined();
        expect((await stored("observations", "c_a"))!.source_payload).toContain(text);
        expect(await patches("c_a")).toBe(1);
        // Both payloads in chunks, each finishing last once; a header sent
        // again starts over; a changed and a refreshed fact in chunks; and a
        // payload of null, which leaves its assembly.
        const evidence = { name: "Split", setId: "e3" };
        for (const [id, last] of [
          ["c_b", "source"],
          ["c_c", "evidence"],
        ] as const) {
          const [other, otherValue, value] =
            last === "source" ? (["evidence", evidence, payload] as const) : (["source", payload, evidence] as const);
          await record(id, chunked({ source: 2, evidence: 2 }));
          await chunk(id, other, 0, 2, split(otherValue, 2)[0]);
          await chunk(id, last, 0, 2, split(value, 2)[0]);
          await chunk(id, other, 1, 2, split(otherValue, 2)[1]);
          await both("c-half-" + last);
          expect(await stored("observations", id)).toBeUndefined();
          await chunk(id, last, 1, 2, split(value, 2)[1]);
          await both("c-whole-" + last);
          expect(await stored("observations", id)).toMatchObject({ normalized: '{"name": "Split", "setId": "e3"}' });
        }
        await record("c_a", chunked({ evidence: 2 }), "changed");
        await chunk("c_a", "evidence", 0, 2, split({ setName: "abandoned" }, 2)[0]);
        await record("c_a", chunked({ evidence: 1 }), "changed");
        await chunk("c_a", "evidence", 0, 1, split(evidence, 1)[0]);
        await record("c_b", chunked({ source: 1 }, { status: "rejected", statusReason: "why" }), "refreshed");
        await chunk("c_b", "source", 0, 1, split({ productLineId: "pl9" }, 1)[0]);
        await record("c_d", chunked({ source: 1 }));
        await chunk("c_d", "source", 0, 1, split(null, 1)[0]);
        await both("c-again");
        expect(await stored("observations", "c_a")).toMatchObject({ status: "changed" });
        expect(await stored("observations", "c_b")).toMatchObject({ status: "rejected", status_reason: "why" });
        expect(await stored("observations", "c_d")).toBeUndefined();
        expect((await rows(native)).payloads.map((r) => r.observation_id)).toEqual(["c_d"]);
        expect(await quarantineDetail(native)).toMatchObject({ blocked: [], poison: [] });
        console.info("c: chunked payloads assemble alike, and only the last chunk records a patch");

        // Merge candidates through every review state, membership and split.
        await create("m_a", ["o_a", "o_b"]);
        await create("m_b", ["o_c"], { createdAt: undefined, status: "has-conflicts" });
        await create("m_c", []);
        await create("m_d", ["o_d"]);
        await candidate("m_a", "refreshed", { status: "has-conflicts", snapshot: snapshot(["o_b"]) });
        await candidate("m_a", "updated", { status: "ready", ...audit("Better"), snapshot: snapshot(["o_a", "o_b"]) });
        await candidate("m_a", "observation-added", { member: member("o_e", { syncRunId: null }), updatedAt: at });
        await candidate("m_a", "observation-removed", { observationId: "o_b", reason: "Rejected", removedAt: at });
        await candidate("m_b", "marked-stale", { reason: "Older", staleAt: at });
        await candidate("m_b", "deferred", audit("Later"));
        await candidate("m_c", "ignored", audit(undefined));
        await candidate("m_d", "promoted", audit("Good"));
        await candidate("m_d", "promotion-applied", {
          catalogItemId: "item_9",
          appliedMode: "create-catalog-item",
          approvalVersion: 3,
          planFingerprint: "sha256:plan",
        });
        await both("m");
        expect(await stored("candidates", "m_a", "candidate_id")).toMatchObject({
          status: "stale",
          last_stream_version: "5",
        });
        expect(await stored("candidates", "m_c", "candidate_id")).toMatchObject({
          status_reason: "Candidate ignored: undefined",
        });
        expect(await stored("candidates", "m_d", "candidate_id")).toMatchObject({
          applied_catalog_item_id: "item_9",
          application_approval_version: "3",
        });
        await candidate("m_a", "split", {
          status: "ready",
          splitCandidateId: "m_a2",
          splitAt: "2026-12-03T00:00:00.000Z",
          remainingSnapshot: snapshot(["o_a"]),
          splitSnapshot: snapshot(["o_e"], { conflicts: [{ severity: "warning" }, { severity: "blocking" }] }),
          ...audit("Two cards"),
        });
        await candidate("m_c", "superseded", { reason: "Merged", supersededAt: at });
        // A fact that names no candidate takes it from its stream.
        await appendTo(candidateStream("m_b"), "merge-candidate.superseded", { reason: null, supersededAt: null });
        await both("m-split");
        expect(await stored("candidates", "m_a2", "candidate_id")).toMatchObject({
          status: "has-conflicts",
          status_reason: "Candidate split from m_a: Two cards",
          last_stream_version: "0",
        });
        expect((await rows(native)).members.map((r) => r.candidate_id + ":" + r.observation_id)).toEqual([
          "m_a:o_a",
          "m_a2:o_e",
          "m_d:o_d",
        ]);
        console.info("m: candidate review states, membership and split match");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back, each time in the middle of an assembly.
        await record("b_a", chunked({ source: 3 }));
        await chunk("b_a", "source", 0, 3, first);
        await both("b-first");
        await chunk("b_a", "source", 1, 3, second);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-source-observation-incumbent" });
        await ts();
        await parity();
        await chunk("b_a", "source", 2, 3, third);
        const handedBack = await token(control);
        await both("b-native");
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-source-observation-native" });
        expect((await stored("observations", "b_a"))!.source_payload).toContain(text);
        console.info("b: handback both ways inside one assembly, with increasing tokens");

        // A lost recovery marker truncates the four owned tables, not the
        // assemblies, and replays every fact, as the incumbent's sync does.
        await record("f_a", chunked({ source: 2 }));
        await chunk("f_a", "source", 0, 2, split(payload, 2)[0]);
        await both("f-before");
        for (const [db] of targets) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query("UPDATE catalog_source_observations SET status_reason = 'tampered'");
          await db.query("UPDATE catalog_merge_candidates SET status_reason = 'tampered'");
        }
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await sync(inc, otherControl));
        await parity();
        expect(JSON.stringify(await rows(native))).not.toContain("tampered");
        expect((await rows(native)).payloads.map((r) => r.observation_id)).toEqual(["c_d", "f_a"]);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        await chunk("f_a", "source", 1, 2, split(payload, 2)[1]);
        await both("f-finish");
        console.info("f: truncating replay settles revision 1 and an open assembly finishes after it");

        // An operator's rebuild truncates and replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note("g-after", await probe());
        await leased(otherControl, "catalog-source-observation-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        );
        await ts();
        await parity();
        console.info("g: operator rebuild");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream, which quarantines while o_a keeps moving.
        await record("q_none", { normalized: undefined });
        await record("q_count", chunked({ source: 0 }));
        await record("q_legacy", { sourceProfileVersion: " Legacy " });
        await record("q_run", { syncRunId: 7 });
        await record("q_null", { providerKey: "ygojson", normalized: null });
        await record("q_twin", { externalKey: "ext:o_a" });
        await record("q_time", { observedAt: "not a time" });
        await chunk("q_orphan", "source", 0, 1, first);
        await record("q_order", chunked({ source: 2 }));
        await chunk("q_order", "source", 1, 2, second);
        await record("q_hash", chunked({ evidence: 1 }));
        await chunk("q_hash", "evidence", 0, 1, first, { sourceRecordHash: "sha256:other" });
        await record("q_json", chunked({ source: 1 }));
        await chunk("q_json", "source", 0, 1, split("{not json", 1)[0]);
        await record("q_index", chunked({ source: 1 }));
        await chunk("q_index", "source", 0, 1, first, { chunkIndex: "0" });
        await observe("o_a", "promoted", { catalogItemId: "item_1", ...promotion }, "catalog.observation-o_a");
        // A rejection that ends: this fixture's own check, dropped before the retry.
        for (const [db] of targets)
          await db.query(
            "ALTER TABLE catalog_merge_candidates ADD CONSTRAINT parity_refused_scope CHECK (scope_record_id <> 'scope_2')",
          );
        await create("q_scope", ["o_a"], { snapshot: snapshot(["o_a"], { identity: { scopeRecordId: "scope_2" } }) });
        await candidate("q_scope", "promoted", audit("Deferred"));
        await create("q_status", [], { status: "unknown" });
        await create("q_snapshot", [], { snapshot: null });
        await create("q_member", [], { snapshot: snapshot([], { membership: [member("o_a"), {}] }) });
        await candidate("q_reason", "ignored", {});
        await create("q_facts", [], { snapshot: snapshot([], { proposedCatalogItemFacts: undefined }) });
        await record("o_a", { sourceRecordHash: "sha256:moving" }, "changed");
        await both("q");
        expect(await stored("observations", "o_a")).toMatchObject({ source_record_hash: "sha256:moving" });
        expect(await stored("candidates", "q_member", "candidate_id")).toBeUndefined();
        const names = (await quarantineDetail(native)).blocked.map(
          (b) => String(b.stream_id).replace(/^catalog\./u, "") + ":" + String(b.deferred_event_count),
        );
        note("q-blocked", names.join(" "));
        // An operator's retry re-applies the same fact: one still fails, and
        // one succeeds with its deferred fact once the table takes its row.
        const retry = async (label: string, stream: string) => {
          note(label, await probe({ retry: stream }));
          const retried = await leased(otherControl, "catalog-source-observation-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(stream, ctx),
          );
          note(label + "-incumbent", String(retried.state));
          await parity();
        };
        await retry("q-retry", observationStream("q_twin"));
        for (const [db] of targets)
          await db.query("ALTER TABLE catalog_merge_candidates DROP CONSTRAINT parity_refused_scope");
        await retry("q-resolved", candidateStream("q_scope"));
        expect(await stored("candidates", "q_scope", "candidate_id")).toMatchObject({ status: "promoted" });
        console.info("q: throws and rejections quarantine the same streams; retries match");

        // Shapes no command writes: an array where a scalar is bound and base64
        // without its padding. The incumbent writes each; the native runner stalls the group without
        // writing, and the incumbent applies each on handback.
        const unpadded = split({ productLineId: "pl" }, 1)[0]!;
        expect(unpadded).toMatch(/=$/u);
        const stalledAt: number[] = [];
        for (const [label, id, prepare, append] of [
          [
            "k-array",
            "k_a",
            () => record("k_a"),
            () => observe("k_a", "deferred", { reviewStatus: "observed", reason: ["x"] }),
          ],
          [
            "k-base64",
            "k_b",
            () => record("k_b", chunked({ source: 1 })),
            () => chunk("k_b", "source", 0, 1, unpadded.replaceAll("=", "")),
          ],
        ] as const) {
          await prepare();
          await both(label);
          const ledgerBefore = await ledger(native);
          const blockedBefore = await quarantineDetail(native);
          const position = await append();
          stalledAt.push(position);
          const rowsBefore = await rows(native);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(position - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(position), status: "transient" },
          ]);
          expect(await quarantineDetail(native)).toEqual(blockedBefore);
          expect(await rows(native)).toEqual(rowsBefore);
          note(label + "-handback", String((await ts(native, control)).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect(await stored("observations", id)).toBeDefined();
        }
        expect(await stored("observations", "k_a")).toMatchObject({ status_reason: '{"x"}' });
        console.info("k: unported shapes stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: the native replay stops at the first stalled fact, and
        // neither side completes a rebuild over a blocked stream.
        for (const [db] of targets)
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect((await checkpoint(native)).pos).toBe(String(stalledAt[0]! - 1));
        for (const [db, c] of targets) note("e-incumbent", await sync(db, c));
        expect(await generation(inc)).toEqual(stalledGeneration);
        expect(await generation(native)).toEqual(stalledGeneration);
        // The rows are edited directly here, standing in for retries after a fix.
        for (const [db, c] of targets) {
          await db.query("UPDATE event_projection_blocked_streams SET state='resolved' WHERE projection_key=$1", [key]);
          note("e-resolved", await sync(db, c));
        }
        expect(await generation(native)).toEqual({ state: "active", rebuilding: false, projection_revision: 1 });
        expect(await generation(inc)).toEqual(await generation(native));
        await parity();
        console.info("e: a replay over stalled facts stops natively and completes on handback");

        // One page with facts of many scopes, whose summaries the native side writes once for
        // several facts: new observations, moves between scopes and rejections.
        const scoped = (id: string, scope: number, type = "recorded") =>
          record(
            id,
            {
              normalized: { seriesId: "ser_" + scope, seriesName: "Series " + id, expansionId: "exp_" + scope },
              sourceRecordHash: "sha256:" + id + type,
            },
            type,
          );
        for (let i = 0; i < 24; i++) await scoped("s_" + i, i % 12);
        for (let i = 0; i < 12; i++) await scoped("s_" + i, (i + 1) % 12, "changed");
        for (let i = 0; i < 4; i++) await observe("s_" + i, "rejected", { reason: "Not a card" });
        await both("s-clean");
        expect((await rows(native)).summaries.filter((r) => String(r.series_id).startsWith("ser_"))).toHaveLength(12);
        // A fact that is refused inside a page, one of its stream after it, and, in the next page,
        // one of a stream that is blocked by then. Each scope still gets its summary.
        for (let i = 0; i < 10; i++) await scoped("s_t" + i, 20 + i);
        await record("s_bad", { sourceProfileVersion: " Legacy " });
        for (let i = 0; i < 9; i++) await scoped("s_u" + i, 24 + i);
        await scoped("s_bad", 24);
        await both("s-refused");
        await scoped("s_v", 40);
        await scoped("s_bad", 40);
        await scoped("s_w", 41);
        await both("s-blocked");
        expect((await rows(native)).summaries.filter((r) => String(r.series_id).startsWith("ser_"))).toHaveLength(27);
        console.info("s: facts of many scopes in one page leave every scope its summary");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused pass is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS: string[] = [
  "empty=applied 0 0",
  "a=applied 18 16",
  "a-incumbent=processed 16",
  "c-part=applied 21 3",
  "c-part-incumbent=processed 3",
  "c-last=applied 22 1",
  "c-last-incumbent=processed 1",
  "c-half-source=applied 26 4",
  "c-half-source-incumbent=processed 4",
  "c-whole-source=applied 27 1",
  "c-whole-source-incumbent=processed 1",
  "c-half-evidence=applied 31 4",
  "c-half-evidence-incumbent=processed 4",
  "c-whole-evidence=applied 32 1",
  "c-whole-evidence-incumbent=processed 1",
  "c-again=applied 40 8",
  "c-again-incumbent=processed 8",
  "m=applied 53 13",
  "m-incumbent=processed 13",
  "m-split=applied 56 3",
  "m-split-incumbent=processed 3",
  "b-first=applied 58 2",
  "b-first-incumbent=processed 2",
  "b-incumbent=1",
  "b-native=applied 60 1",
  "b-native-incumbent=processed 1",
  "f-before=applied 62 2",
  "f-before-incumbent=processed 2",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 62 0",
  "f-finish=applied 63 1",
  "f-finish-incumbent=processed 1",
  "g-steps=reset,completed",
  "g-after=applied 63 0",
  "q=applied 88 25",
  "q-incumbent=processed 25",
  "q-blocked=merge-candidate-q_facts:0 merge-candidate-q_member:0 merge-candidate-q_reason:0 merge-candidate-q_scope:1 merge-candidate-q_snapshot:0 merge-candidate-q_status:0 observation-o_a:0 source-observation-q_count:0 source-observation-q_hash:0 source-observation-q_index:0 source-observation-q_json:0 source-observation-q_legacy:0 source-observation-q_none:0 source-observation-q_null:0 source-observation-q_order:0 source-observation-q_orphan:0 source-observation-q_run:0 source-observation-q_time:0 source-observation-q_twin:0",
  "q-retry=still blocked",
  "q-retry-incumbent=still-blocked",
  "q-resolved=resolved",
  "q-resolved-incumbent=resolved",
  "k-array=applied 89 1",
  "k-array-incumbent=processed 1",
  "k-array-native=page refused",
  "k-array-handback=1",
  "k-array-resume=applied 90 0",
  "k-base64=applied 91 1",
  "k-base64-incumbent=processed 1",
  "k-base64-native=page refused",
  "k-base64-handback=1",
  "k-base64-resume=applied 92 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-source-observation-projection' cannot complete rebuild with blocked streams.",
  "e-incumbent=Projection group 'catalog.catalog-source-observation-projection' cannot complete rebuild with blocked streams.",
  "e-resolved=completed",
  "e-resolved=completed",
  "s-clean=applied 132 40",
  "s-clean-incumbent=processed 40",
  "s-refused=applied 153 21",
  "s-refused-incumbent=processed 21",
  "s-blocked=applied 156 3",
  "s-blocked-incumbent=processed 3",
];
