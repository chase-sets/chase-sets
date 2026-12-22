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
import { module as channels } from "../../../index";
import type { ChannelSyncRunComposedEvent, ChannelSyncRunTransitionedEvent } from "../domain/contracts";
import { canonicalManualClaimLeasePolicySnapshotDigest } from "../domain/validation";
import { projectChannelSyncRunComposed, projectChannelSyncRunTransitioned } from "./projection";

const name = "channels_sync_run_runner_parity";
const identity = "tcgplayer-csv-projection";
const key = identity + ":channels:v1";
const leaseName = "projection-group:channels." + identity;
const eventTypes = ["composed", "connector-bound", "move-admitted", "transitioned"].map(
  (type) => "channels.tcgplayer-sync-run." + type,
);
const roles = [
  "channel_sync_run_source_reader",
  "channel_sync_run_target_writer",
  "channel_sync_run_lease_writer",
] as const;
const schemas = [
  "channel_sync_run_events",
  "channel_sync_run_native",
  "channel_sync_run_control",
  "channel_sync_run_incumbent",
  "incumbent_control",
] as const;

type Json = Record<string, unknown>;
const at = "2026-12-01T00:00:00.000Z";
const stream = (id: string) => "channels.tcgplayer-sync-run-" + id;

function member(kind: string, ordinal: number, id: string, changes: Json = {}): Json {
  const composed = kind === "composed";
  return {
    operationId: "op_" + String(ordinal),
    attemptId: "att_" + String(ordinal),
    claimGeneration: 1,
    reservationId: "res_" + id,
    channelListingId: "chl_" + String(ordinal),
    listingId: "lst_" + String(ordinal),
    desiredStateSequence: 2,
    listingRevision: 3,
    payloadDigest: "b".repeat(64),
    ordinal,
    memberKind: kind,
    externalKey: "product:" + String(ordinal),
    conditionText: "Near Mint",
    basisSnapshotId: "snp_1",
    basisSnapshotGeneration: 4,
    basisTotalQuantity: 2,
    basisPriceAmountMinor: 100,
    targetQuantity: composed ? 1 : 2,
    targetPriceAmountMinor: composed ? 125 : 100,
    csvRow: composed ? { "TCGplayer Id": "1", "Add to Quantity": "-1", "TCG Marketplace Price": "1.25" } : null,
    refusalReason: kind === "refused" ? "staged-basis-row-absent" : null,
    mappingDimension: null,
    mappingSourceKey: null,
    ...(kind === "already-satisfied" ? { providerAction: "not-attempted-already-satisfied" } : {}),
    ...changes,
  };
}

const header = ["TCGplayer Id", "Add to Quantity", "TCG Marketplace Price"];

function leasePolicy() {
  const tuple = {
    policyKey: "channels.tcgplayer-manual-claim-lease" as const,
    value: { leaseMs: 1_800_000 },
    source: "policy" as const,
    documentId: "doc_1",
    effectiveFrom: "2026-11-01T00:00:00Z",
    effectiveUntil: null,
    resolvedAt: at,
  };
  return { ...tuple, digest: canonicalManualClaimLeasePolicySnapshotDigest(tuple) };
}

/** A server-composed run held by hand, on a connection of its own. */
function composed(id: string, run: Json = {}, members?: Json[]): Json {
  const all = members ?? [member("composed", 0, id), member("already-satisfied", 1, id), member("refused", 2, id)];
  return {
    run: {
      runId: "run_" + id,
      revision: 0,
      sequence: 1,
      connectionId: "chn_" + id,
      providerKey: "tcgplayer",
      reservationId: "res_" + id,
      claimant: { claimantKind: "manual", claimantId: "usr_1" },
      leaseExpiresAt: "2026-12-01T00:30:00.000Z",
      manualClaimLeasePolicySnapshot: leasePolicy(),
      state: "composed",
      basisKind: "snapshot",
      basisSnapshotId: "snp_1",
      basisSnapshotGeneration: 4,
      basisDigest: null,
      verificationSnapshotId: null,
      verificationSnapshotGeneration: null,
      uploadAttemptedAt: null,
      uploadFileName: null,
      importSummary: null,
      stagedReadback: null,
      createdAt: at,
      updatedAt: at,
      membershipCompleteness: { kind: "complete", total: all.length },
      members: all,
      ...run,
    },
    csvHeader: header,
  };
}

/** A run the seller's extension composed, bound with its upload already recorded. */
function bound(id: string, run: Json = {}): Json {
  const none = { basisSnapshotId: null, basisSnapshotGeneration: null };
  const members = [member("composed", 0, id, none), member("already-satisfied", 1, id, none)];
  return composed(
    id,
    {
      claimant: { claimantKind: "connector", claimantId: "con_1" },
      manualClaimLeasePolicySnapshot: null,
      state: "awaiting-verification",
      basisKind: "connector-readback",
      ...none,
      basisDigest: "0123456789abcdef".repeat(4),
      uploadAttemptedAt: "2026-12-01T00:01:00Z",
      uploadFileName: "chase-sets-staged-0123456789abcdef.csv",
      ...run,
    },
    members,
  );
}

const stagedVerdict = (kind: string) => ({
  kind,
  ...(kind === "outcome-unknown" ? { reason: "id-set-changed" } : {}),
  counts: { preRows: 10, postRows: 11, members: 1 },
});
const liveVerdict = (kind: string) => ({
  kind,
  ...(kind === "outcome-unknown" ? { reason: "price-mismatch" } : {}),
  counts: { postRows: 11, members: 2, soldUnits: 1 },
});
const uploadEvidence = { uploadAttemptedAt: "2026-12-01T00:05:00.5+00:00", uploadFileName: "upload.csv" };
const summaryEvidence = {
  importSummary: { fileName: "upload.csv", dateImportedText: "12/1/2026", numberOfProducts: 1, recordedAt: at },
};
const snapshotEvidence = { verificationSnapshotId: "snp_2", verificationSnapshotGeneration: 5, ...summaryEvidence };

function transitioned(id: string, expectedRevision: number, fromState: string, toState: string, evidence: Json = {}) {
  return {
    runId: "run_" + id,
    reservationId: "res_" + id,
    expectedRevision,
    fromState,
    toState,
    verificationSnapshotId: null,
    verificationSnapshotGeneration: null,
    uploadAttemptedAt: null,
    uploadFileName: null,
    importSummary: null,
    ...evidence,
  };
}

const moveAdmitted = (id: string, expectedRevision = 0, changes: Json = {}): Json => ({
  runId: "run_" + id,
  reservationId: "res_" + id,
  expectedRevision,
  stagedReadback: stagedVerdict("applied"),
  moveAttemptedAt: "2026-12-01T00:02:00Z",
  ...changes,
});

function configuration() {
  const url = process.env.CHANNELS_SYNC_RUN_RUNNER_URL,
    marker = process.env.CHANNELS_SYNC_RUN_RUNNER_MARKER,
    binary = process.env.CHANNELS_SYNC_RUN_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_SYNC_RUN_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_sync_run_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_sync_run_runner_parity$/u.test(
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
    throw new Error("invalid channels sync run runner fixture");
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
          [name, "channels-sync-run-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(channels));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO channel_sync_run_source_reader",
  );
  // A pass writes the runs and their members; the reset truncates both and
  // clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON channel_sync_runs,channel_sync_run_rows TO channel_sync_run_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO channel_sync_run_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO channel_sync_run_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO channel_sync_run_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO channel_sync_run_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Channels' own sync run subscription from its handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  // Construction only stores the sale recorder; this projection never calls it.
  const services = channels.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: (() => {
      throw new Error("unused sale recorder");
    }) as never,
  });
  const sets = channels.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toEqual(["channels.tcgplayer-sync-run-"]);
  const runner = createSubscriptionRunner("channels", target, source, {
    subscriptionName: "channels." + identity,
    handlerKind: "projection",
    sourceContextName: "channels",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: set.streamPrefixes,
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("channels", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = (channels.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "channels",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...channels, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return { runner, group: group! };
}
async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the channel sync run lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='channels' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Every column as the server's JSON text, so numeric scale, jsonb rendering
// and timestamptz normalization are the stored ones.
async function pages(db: PgQueryable) {
  return (
    await db.query(
      "SELECT r.run_id || ' ' || to_jsonb(r)::text AS page FROM channel_sync_runs r UNION ALL SELECT m.run_id || '/' || m.ordinal || ' ' || to_jsonb(m)::text FROM channel_sync_run_rows m ORDER BY 1",
    )
  ).rows.map((row) => String(row.page));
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
  const dir = await mkdtemp(join(tmpdir(), "channel-sync-run-runner-"));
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
        if (!(await done)) throw new Error("channel sync run runner exited without receipt");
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
  "replays stored channel sync run facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing channel sync run fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_channel_sync_run_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return fact!;
      }
      const append = (type: string, id: string, payload: Json, streamId = stream(id)) =>
        appendTo(streamId, "channels.tcgplayer-sync-run." + type, payload as JsonObject);
      // A run's facts in order: its creation, then each change at the revision before it.
      type Step = [from: string, to: string, evidence?: Json] | "move";
      async function lifecycle(id: string, created: Json, steps: Step[]) {
        await append(
          (created.run as Json).basisKind === "connector-readback" ? "connector-bound" : "composed",
          id,
          created,
        );
        for (const [revision, step] of steps.entries())
          await (step === "move"
            ? append("move-admitted", id, moveAdmitted(id, revision))
            : append("transitioned", id, transitioned(id, revision, ...step)));
      }
      const ts = (db = inc, c = otherControl, owner = "channel-sync-run-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "channel-sync-run-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await pages(native)).toEqual(await pages(inc));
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
      const page = async (id: string) => {
        const row = (await pages(native)).find((p) => p.startsWith(id + " "));
        return row === undefined ? undefined : (JSON.parse(row.slice(id.length + 1)) as Record<string, unknown>);
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A run recorded before connector readbacks existed, to a proven result.
        const { basisKind, basisDigest, stagedReadback, ...legacyRun } = composed("legacy").run as Json;
        expect([basisKind, basisDigest, stagedReadback]).toEqual(["snapshot", null, null]);
        await lifecycle("legacy", { run: legacyRun, csvHeader: header }, [
          ["composed", "claimed"],
          ["claimed", "awaiting-verification", uploadEvidence],
          ["awaiting-verification", "applied", snapshotEvidence],
        ]);
        // A snapshot run held by a connector, settled by its Staged readback.
        const connector = {
          claimant: { claimantKind: "connector", claimantId: "con_1" },
          manualClaimLeasePolicySnapshot: null,
        };
        for (const [id, verdict, to] of [
          ["staged", "applied", "applied"],
          ["unproven", "outcome-unknown", "application-unknown"],
        ] as const)
          await lifecycle(id, composed(id, connector), [
            ["composed", "claimed", { stagedReadback: null }],
            ["claimed", "awaiting-verification", uploadEvidence],
            ["awaiting-verification", to, { stagedReadback: stagedVerdict(verdict) }],
          ]);
        // Every way a snapshot run ends without an upload.
        for (const to of ["superseded", "stale-basis", "abandoned"])
          await lifecycle("composed-" + to, composed("composed-" + to), [["composed", to]]);
        for (const to of ["validation-rejected", "stale-basis", "abandoned"])
          await lifecycle("claimed-" + to, composed("claimed-" + to), [
            ["composed", "claimed"],
            ["claimed", to],
          ]);
        // A bound run: left Staged, moved and proven, moved and unknown, moved and lapsed, never proven, still moving.
        await lifecycle("bound-staged", bound("bound-staged"), [
          ["awaiting-verification", "staged-applied", { stagedReadback: stagedVerdict("applied") }],
        ]);
        await lifecycle("bound-live", bound("bound-live"), [
          "move",
          ["awaiting-live-verification", "applied", { stagedReadback: null, liveReadback: liveVerdict("applied") }],
        ]);
        await lifecycle("bound-unknown", bound("bound-unknown"), [
          "move",
          ["awaiting-live-verification", "application-unknown", { liveReadback: liveVerdict("outcome-unknown") }],
        ]);
        await lifecycle("bound-lapsed", bound("bound-lapsed"), [
          "move",
          ["awaiting-live-verification", "application-unknown"],
        ]);
        await lifecycle("bound-unproven", bound("bound-unproven"), [["awaiting-verification", "application-unknown"]]);
        await lifecycle("bound-moving", bound("bound-moving"), ["move"]);
        // A connection's next run, once its last one ended.
        await append("composed", "next", composed("next", { connectionId: "chn_legacy", sequence: 2 }));
        // Row keys JavaScript orders as array indexes, and one it keeps as its own, change the member digest.
        const csvRow = JSON.parse(
          '{"10":"ten","9":"nine","01":"lead","4294967294":"max","4294967295":"over","Z":"z","\\uff61":"half","\\ud83d\\ude00":"face","__proto__":"own"}',
        ) as Json;
        const odd = (id: string) =>
          composed(id, {}, [
            member("composed", 0, id, { csvRow, conditionText: null }),
            // The codec does not check these fields of a refused member; PostgreSQL reads them.
            member("refused", 1, id, {
              externalKey: 5,
              conditionText: { grade: 1.5 },
              basisSnapshotId: "snp_other",
              basisSnapshotGeneration: "7",
              basisTotalQuantity: "12",
              basisPriceAmountMinor: null,
              targetQuantity: null,
              targetPriceAmountMinor: null,
              mappingDimension: "category",
              mappingSourceKey: ["a", "b"],
            }),
          ]);
        await append("composed", "odd", odd("odd"));
        // Texts PostgreSQL reads as the same instants the codec does.
        await append(
          "composed",
          "times",
          composed("times", {
            sequence: 9007199254740991,
            leaseExpiresAt: "2026-12-01T06:00:00.123456789+05:30",
            createdAt: "2026-12-01T00:00:00-06:00",
          }),
        );
        // The same creation at the same version of another stream writes nothing.
        await append("composed", "next_copy", composed("next", { connectionId: "chn_legacy", sequence: 2 }));
        // A fact outside the prefix and another type are passed over.
        await append("composed", "outside", composed("outside"), "channels.sync-run-outside");
        await append("renamed", "legacy", { at });
        note("a", await probe());
        await ts();
        await parity();
        expect(await page("run_legacy")).toMatchObject({
          state: "applied",
          revision: 3,
          verification_snapshot_generation: 5,
          upload_file_name: "upload.csv",
          staged_readback: null,
        });
        expect(await page("run_staged")).toMatchObject({ state: "applied", staged_readback: stagedVerdict("applied") });
        expect(await page("run_bound-staged")).toMatchObject({ state: "staged-applied", move_attempted_at: null });
        expect(await page("run_bound-live")).toMatchObject({ state: "applied", live_readback: liveVerdict("applied") });
        expect(await page("run_bound-lapsed")).toMatchObject({ state: "application-unknown", live_readback: null });
        expect(await page("run_bound-moving")).toMatchObject({ state: "awaiting-live-verification", revision: 1 });
        expect(await page("run_next")).toMatchObject({ connection_id: "chn_legacy", state: "composed" });
        expect(await page("run_odd/0")).toMatchObject({ csv_row_json: csvRow, condition_text: null });
        expect(await page("run_odd/1")).toMatchObject({
          external_key: "5",
          condition_text: '{"grade": 1.5}',
          basis_total_quantity: 12,
          mapping_source_key: '["a", "b"]',
        });
        expect(await page("run_outside")).toBeUndefined();
        expect((await quarantineDetail(native)).blocked).toEqual([]);
        note("a-rows", String((await pages(native)).length));
        console.info("a: every run, member, transition and filter");

        // Commands write these rows inline, so the runner usually finds its work done. It must recognize the
        // incumbent's digest and versions, even when the page is already ahead of the fact it reads.
        for (const id of ["inline", "ahead"]) {
          const created = await append("composed", id, odd(id));
          const claim = transitioned(id, 0, "composed", "claimed", { stagedReadback: null });
          const claimed = await append("transitioned", id, claim);
          for (const db of [native, inc]) {
            await projectChannelSyncRunComposed(
              db,
              odd(id) as unknown as ChannelSyncRunComposedEvent["data"],
              Number(created.streamVersion),
            );
            if (id === "ahead")
              await projectChannelSyncRunTransitioned(
                db,
                claim as unknown as ChannelSyncRunTransitionedEvent["data"],
                Number(claimed.streamVersion),
                claimed.recordedAt,
              );
          }
        }
        note("w", await probe());
        await ts();
        await parity();
        for (const id of ["inline", "ahead"])
          expect(await page("run_" + id)).toMatchObject({ state: "claimed", revision: 1, last_stream_version: 2 });
        expect((await quarantineDetail(native)).blocked).toEqual([]);
        console.info("w: rows a command already wrote are recognized by digest and version");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await append("transitioned", "inline", transitioned("inline", 1, "claimed", "abandoned"));
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "channel-sync-run-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "channel-sync-run-incumbent" });
        await append("transitioned", "ahead", transitioned("ahead", 1, "claimed", "stale-basis"));
        const handedBack = await token(control);
        note("b-native", await probe());
        // A probe that raised no token would leave the row unwritten.
        expect(await page("run_ahead")).toMatchObject({ state: "stale-basis" });
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "channel-sync-run-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await projectChannelSyncRunComposed(
            db,
            composed("stray") as unknown as ChannelSyncRunComposedEvent["data"],
            1,
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "channel-sync-run-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        for (const id of ["run_stray", "run_stray/0"]) expect(await page(id)).toBeUndefined();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await pages(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pages(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched.
        await native.query("CREATE TABLE channel_sync_run_dependent (id text REFERENCES channel_sync_runs (run_id))");
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await pages(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE channel_sync_run_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // V8 reads midnight as 24:00; the shared parser does not, so the native group stalls without writing until the
        // incumbent takes it back. The stream then leaves the fixture, since a replay here would stall on it.
        const unread = composed("unread", { leaseExpiresAt: "2026-12-01T24:00:00Z" });
        await append("composed", "unread", unread);
        note("s", await probe());
        expect(await page("run_unread")).toBeUndefined();
        note("s-handback", String((await ts(native, control)).processed));
        await ts();
        await parity();
        expect(await page("run_unread")).toMatchObject({ state: "composed" });
        note("s-after", await probe());
        await source.query("DELETE FROM event_store_events WHERE stream_id=$1", [stream("unread")]);
        console.info("s: a time this port does not read stalls until the incumbent takes the group back");

        // The incumbent's codec throws on each of these, which quarantines its
        // stream on both sides. The native plan must refuse exactly the same.
        const change = (payload: Json, path: string, value: unknown): Json => {
          const copy = structuredClone(payload);
          const keys = path.split("/");
          let at: Json = copy;
          for (const key of keys.slice(0, -1)) at = at[key] as Json;
          if (value === undefined) delete at[keys.at(-1)!];
          else at[keys.at(-1)!] = value;
          return copy;
        };
        const refusals: [name: string, type: string, payload: (id: string) => Json][] = [
          ["extra", "composed", (id) => change(composed(id), "run/liveMove", null)],
          ["missing", "composed", (id) => change(composed(id), "run/updatedAt", undefined)],
          ["half-legacy", "composed", (id) => change(composed(id), "run/basisDigest", undefined)],
          ["long", "composed", (id) => composed(id, { connectionId: "\u{1f600}".repeat(257) })],
          ["revision", "composed", (id) => composed(id, { revision: 1 })],
          ["unsafe", "composed", (id) => composed(id, { sequence: 9007199254740992 })],
          ["state", "composed", (id) => composed(id, { state: "claimed" })],
          ["zoneless", "composed", (id) => composed(id, { createdAt: "2026-12-01T00:00:00" })],
          ["lowercase", "composed", (id) => composed(id, { createdAt: "2026-12-01T00:00:00z" })],
          [
            "unsigned",
            "composed",
            (id) => change(composed(id), "run/manualClaimLeasePolicySnapshot/value/leaseMs", 60000),
          ],
          ["policyless", "composed", (id) => composed(id, { manualClaimLeasePolicySnapshot: null })],
          ["total", "composed", (id) => composed(id, { membershipCompleteness: { kind: "complete", total: 2 } })],
          ["fence", "composed", (id) => change(composed(id), "run/members/1/reservationId", "res_other")],
          ["twice", "composed", (id) => change(composed(id), "run/members/1/operationId", "op_0")],
          ["ordinal", "composed", (id) => change(composed(id), "run/members/1/ordinal", 2)],
          ["snapshot", "composed", (id) => change(composed(id), "run/members/0/basisSnapshotGeneration", 5)],
          ["cell", "composed", (id) => change(composed(id), "run/members/0/csvRow/TCGplayer Id", 1)],
          ["unsatisfied", "composed", (id) => change(composed(id), "run/members/1/targetQuantity", 3)],
          ["reason", "composed", (id) => change(composed(id), "run/members/2/refusalReason", "other")],
          ["dimension", "composed", (id) => change(composed(id), "run/members/2/mappingDimension", "category")],
          ["header", "composed", (id) => change(composed(id), "csvHeader/0", 1)],
          ["bound-kind", "composed", (id) => bound(id)],
          ["bound-late", "connector-bound", (id) => bound(id, { uploadAttemptedAt: "2026-12-01T00:30:00.001Z" })],
          ["bound-name", "connector-bound", (id) => bound(id, { uploadFileName: "upload.csv" })],
          ["bound-header", "connector-bound", (id) => change(bound(id), "csvHeader/0", "Id")],
          ["bound-snapshot", "connector-bound", (id) => change(bound(id), "run/members/1/basisSnapshotId", "snp_1")],
          [
            "move-unproven",
            "move-admitted",
            (id) => moveAdmitted(id, 0, { stagedReadback: stagedVerdict("outcome-unknown") }),
          ],
          ["move-counts", "move-admitted", (id) => change(moveAdmitted(id), "stagedReadback/counts/members", 501)],
          ["move-time", "move-admitted", (id) => moveAdmitted(id, 0, { moveAttemptedAt: null })],
          ["illegal", "transitioned", (id) => transitioned(id, 0, "composed", "applied")],
          ["terminal", "transitioned", (id) => transitioned(id, 0, "applied", "abandoned")],
          ["unnamed", "transitioned", (id) => transitioned(id, 0, "composed", "other")],
          [
            "half-upload",
            "transitioned",
            (id) => transitioned(id, 1, "claimed", "awaiting-verification", { uploadAttemptedAt: at }),
          ],
          ["no-upload", "transitioned", (id) => transitioned(id, 1, "claimed", "awaiting-verification")],
          ["unrelated", "transitioned", (id) => transitioned(id, 0, "composed", "claimed", summaryEvidence)],
          ["no-staged", "transitioned", (id) => transitioned(id, 0, "awaiting-verification", "staged-applied")],
          [
            "diverged",
            "transitioned",
            (id) =>
              transitioned(id, 0, "awaiting-verification", "application-unknown", {
                stagedReadback: stagedVerdict("basis-diverged"),
              }),
          ],
          ["no-live", "transitioned", (id) => transitioned(id, 1, "awaiting-live-verification", "applied")],
          ["null-live", "transitioned", (id) => transitioned(id, 0, "composed", "claimed", { liveReadback: null })],
          [
            "wrong-live",
            "transitioned",
            (id) =>
              transitioned(id, 1, "awaiting-live-verification", "applied", {
                liveReadback: liveVerdict("outcome-unknown"),
              }),
          ],
        ];
        for (const [name, type, payload] of refusals) await append(type, "p_" + name, payload("p_" + name));
        // The codec accepts these; the page's fences refuse them.
        await append("transitioned", "q_unknown", transitioned("q_unknown", 0, "composed", "claimed"));
        await append("move-admitted", "q_move", moveAdmitted("q_move"));
        await lifecycle("q_revision", composed("q_revision"), []);
        await append("transitioned", "q_revision", transitioned("q_revision", 4, "composed", "claimed"));
        // The same creation again, at a version its page has not reached.
        await append("composed", "next", composed("next", { connectionId: "chn_legacy", sequence: 2 }));
        await append(
          "composed",
          "q_collision",
          composed("next", { connectionId: "chn_legacy", sequence: 2 }, [member("composed", 0, "next")]),
        );
        // PostgreSQL refuses these: a connection's second open run, a used reservation, a quantity past int4, a text
        // that is no quantity, an offset it does not read, and a Live result without a move.
        await append("composed", "q_open", composed("q_open", { connectionId: "chn_times" }));
        await append("composed", "q_reserved", composed("legacy", { runId: "run_q_reserved", connectionId: "chn_q" }));
        await append(
          "composed",
          "q_int4",
          composed("q_int4", {}, [member("composed", 0, "q_int4", { targetQuantity: 2147483648 })]),
        );
        await append(
          "composed",
          "q_text",
          composed("q_text", {}, [member("refused", 0, "q_text", { targetQuantity: "many" })]),
        );
        await append("composed", "q_offset", composed("q_offset", { createdAt: "2026-12-01T00:00:00+23:59" }));
        await lifecycle("q_unmoved", bound("q_unmoved"), [["awaiting-verification", "applied"]]);
        // A later fact on a blocked stream is deferred while others move.
        await append("transitioned", "q_open", transitioned("q_open", 0, "composed", "claimed"));
        await append("transitioned", "times", transitioned("times", 0, "composed", "superseded"));
        note("d", await probe());
        await ts();
        await parity();
        const blocked = (await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count]);
        expect(blocked).toEqual(
          [
            ...refusals.map(([name]) => [stream("p_" + name), 0]),
            [stream("next"), 0],
            [stream("q_open"), 1],
            ...["unknown", "move", "revision", "collision", "reserved", "int4", "text", "offset", "unmoved"].map(
              (name) => [stream("q_" + name), 0],
            ),
          ].sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
        );
        for (const id of ["run_q_int4", "run_q_int4/0", "run_q_reserved"]) expect(await page(id)).toBeUndefined();
        expect(await page("run_times")).toMatchObject({ state: "superseded" });
        note("d-blocked", String(blocked.length));
        // An operator's retry on each side re-applies the same fact. Two still
        // fail; the connection's other run has since ended, so the third writes
        // its run and the claim that was deferred. Retry counts match too.
        note("d-retry", await probe({ retry: stream("p_unsigned") }));
        note("d-retry-rejected", await probe({ retry: stream("q_int4") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note("d-retry-open", await probe({ retry: stream("q_open") }));
        for (const id of ["p_unsigned", "q_int4", "q_open"]) {
          const retried = await leased(otherControl, "channel-sync-run-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(stream(id), ctx),
          );
          note("d-retry-incumbent", String(retried.state));
        }
        await parity();
        note("d-after", await probe());
        await ts();
        await parity();
        expect(await page("run_q_open")).toMatchObject({ connection_id: "chn_times" });
        console.info("d: codec throws, fences and PostgreSQL rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both truncate, replay
        // every other stream and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "channel-sync-run-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify([await generation(native), await generation(inc)]));
        await parity();
        console.info("e: truncate and replay with blocked streams");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  "a=applied 48 46",
  "a-rows=65",
  "w=applied 52 4",
  "b-incumbent=1",
  "b-native=applied 54 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 54 0",
  "g-steps=reset,completed",
  "g-after=applied 54 0",
  "h-rebuild=recovery stalled",
  "s=page refused",
  "s-handback=1",
  "s-after=applied 55 0",
  "d=applied 110 55",
  "d-blocked=51",
  "d-retry=still blocked",
  "d-retry-rejected=still blocked",
  "d-retry-none=already resolved",
  "d-retry-open=resolved",
  "d-retry-incumbent=still-blocked",
  "d-retry-incumbent=still-blocked",
  "d-retry-incumbent=resolved",
  "d-after=applied 110 0",
  "e-steps=reset,recovery stalled",
  "e-incumbent=Projection group 'channels.tcgplayer-csv-projection' cannot complete rebuild with blocked streams.",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
];
