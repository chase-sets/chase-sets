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
import { createProjectionHandlerSet, type ProjectionRunContext } from "@chase-sets/event-core/projector";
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
import { module as platformOperations } from "../../../index";
import { attachmentManifestReferences, createAttachmentManifest } from "../domain/attachment-operation";
import {
  buildSupportEvidenceCleanupLocatorHandlers,
  supportEvidenceCleanupLocatorProjection,
} from "./cleanup-locator";
import { supportEvidenceCleanupLocatorSchemaSql } from "./cleanup-locator-schema";

const name = "support_cleanup_locator_runner_parity";
const projection = "support-evidence-cleanup-locator-projection";
const key = projection + ":platform-operations:v1";
const leaseName = "projection-group:platform-operations." + projection;
// The worker graph's order: the handler set's sorted names.
const eventTypes = [
  "support.attachment-operation.cleanup-claimed",
  "support.attachment-operation.cleanup-failed",
  "support.attachment-operation.cleanup-required",
  "support.attachment-operation.deleted-unreferenced",
  "support.attachment-operation.put-admitted",
  "support.attachment-operation.put-settled",
  "support.attachment-operation.reference-claim-released",
  "support.attachment-operation.reference-claimed",
  "support.attachment-operation.referenced",
  "support.attachment-operation.staged",
  "support.attachment-operation.stored",
];
const roles = ["locator_source_reader", "locator_target_writer", "locator_lease_writer"] as const;
const schemas = [
  "locator_events",
  "locator_native",
  "locator_control",
  "locator_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SUPPORT_CLEANUP_LOCATOR_RUNNER_URL,
    marker = process.env.SUPPORT_CLEANUP_LOCATOR_RUNNER_MARKER,
    binary = process.env.SUPPORT_CLEANUP_LOCATOR_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SUPPORT_CLEANUP_LOCATOR_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/support_cleanup_locator_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/support_cleanup_locator_runner_parity$/u.test(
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
    throw new Error("invalid support cleanup locator runner fixture");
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
          [name, "support-cleanup-locator-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc])
    await target.query(composeModuleSchemaSql({ schemaSql: supportEvidenceCleanupLocatorSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO locator_source_reader",
  );
  // A pass upserts the locators; its reset truncates them and clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON support_evidence_cleanup_locators TO locator_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO locator_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO locator_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO locator_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO locator_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Platform Operations' own locator subscription from the
// support runtime's handler set, whose histories come from the context's event
// store. The runner reads its source from a separate schema here, so that the
// native side can hold a read-only source role: build the same handlers over
// that schema's store, and check them against the context's own set.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const db = createProjectionAwarePool(target);
  const services = platformOperations.createServices(db, {});
  const own = platformOperations.projectionHandlerSets!(services).filter((s) => s.projectionName === projection);
  expect(own).toHaveLength(1);
  const set = createProjectionHandlerSet({
    ...supportEvidenceCleanupLocatorProjection,
    handlers: buildSupportEvidenceCleanupLocatorHandlers(db, createPostgresEventStore({ pool: source })),
  });
  const settings = ({ handlers, ...rest }: typeof set) => ({ ...rest, handlers: Object.keys(handlers) });
  expect(settings(set)).toEqual(settings(own[0]!));
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toEqual(["support.attachment-operation-"]);
  const runner = createSubscriptionRunner("platform-operations", target, source, {
    subscriptionName: "platform-operations." + projection,
    handlerKind: "projection",
    sourceContextName: "platform-operations",
    projectionName: projection,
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
    checkpointKey: localProjectionCheckpointKey("platform-operations", projection),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = (platformOperations.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "platform-operations",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...platformOperations, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the support cleanup locator lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='platform-operations' AND subscription_version=1`,
    [key, projection],
  );
  return rows[0];
}
// Every column, times as stored text.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT operation_stream_id,support_request_id,operation_id,state,stream_version,last_activity_at::text AS last_activity_at,eligible_at::text AS eligible_at
        FROM support_evidence_cleanup_locators ORDER BY operation_stream_id`,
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
      [projection],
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
  const dir = await mkdtemp(join(tmpdir(), "support-cleanup-locator-runner-"));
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
        if (!(await done)) throw new Error("support cleanup locator runner exited without receipt");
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
  "replays stored attachment operations into the Support evidence cleanup locators natively with the incumbent's rows, ledger, quarantine, reset and handback",
  async () => {
    if (!config) throw new Error("missing support cleanup locator fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_support_locator_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const operationId = (n: number) => "sao_01JZ" + String(n).padStart(22, "0");
      const stream = (n: number) => `support.attachment-operation-sup_req-${n}-${operationId(n)}`;
      async function append(streamId: string, ...facts: [string, unknown][]) {
        const stored = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: facts.map(([type, payload]) => ({
            eventType: "support.attachment-operation." + type,
            payload: payload as JsonObject,
          })),
        });
        return Number(stored.at(-1)!.globalPosition);
      }
      const manifest = (n: number, images = 2) =>
        createAttachmentManifest({
          owner: {
            tenantId: "tnt_1",
            accountId: "acc_1",
            supportRequestId: `sup_req-${n}`,
            operationId: operationId(n),
          },
          profile: "support-evidence-raster/v1",
          encoderFingerprint: {
            profile: "support-evidence-raster/v1",
            sharp: "0.34.1",
            libvips: "8.16.1",
            platform: "linux",
            arch: "x64",
            libc: "glibc \u{1F600}",
          },
          images: Array.from({ length: images }, (_, i) => ({
            canonicalSha256: String(i + 1).repeat(64),
            contentType: (["image/png", "image/jpeg", "image/webp"] as const)[i % 3]!,
            byteSize: 100 + i,
          })),
        });
      const staged = (n: number, images = 2): [string, unknown] => ["staged", manifest(n, images)];
      const put = (index: number, outcome = "completed", attempt = 1): [string, unknown][] => [
        ["put-admitted", { index, attempt }],
        ["put-settled", { index, attempt, outcome }],
      ];
      const complete = (n: number): [string, unknown][] => [
        staged(n),
        ...put(0),
        ["stored", { index: 0 }],
        ...put(1),
        ["stored", { index: 1 }],
      ];
      const required: [string, unknown] = ["cleanup-required", { reason: "abandoned" }];
      const claimed = (n: number, attempt = 1): [string, unknown] => [
        "cleanup-claimed",
        {
          attempt,
          manifestFingerprint: manifest(n).manifestFingerprint,
          bindingId: "primary",
          bindingRevision: 1,
          claimedAt: "2026-12-01T00:00:00.000Z",
        },
      ];
      const held = (n: number, data: Record<string, unknown> = {}): [string, unknown] => [
        "reference-claimed",
        {
          evidenceId: "evidence_1",
          attachments: attachmentManifestReferences(manifest(n)),
          submittedAt: "2026-12-01T00:00:00.000Z",
          ...data,
        },
      ];
      const ts = (db = inc, c = otherControl, owner = "locator-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "locator-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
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
      const states = async () => Object.fromEntries((await rows(native)).map((r) => [r.operation_stream_id, r.state]));
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // Every state the incumbent derives, and the ways into cleanup.
        const evidence = { evidenceId: "evidence_1" };
        const operations: [string, ...[string, unknown][]][] = [
          ["open", ...complete(1)],
          ["open", staged(2, 5)],
          ["open", ...complete(3), held(3), ["reference-claim-released", evidence]],
          ["reference-held", ...complete(4), held(4, { submittedAt: "2026-12-01T02:00:00+02:00" })],
          ["reference-held", ...complete(5), held(5), ["referenced", evidence]],
          ["retained-unsettled", staged(6), ["put-admitted", { index: 1, attempt: 1 }], required],
          ["cleanup-pending", staged(7), required],
          ["cleanup-pending", ...complete(8), required, claimed(8)],
          [
            "deleted-unreferenced",
            ...complete(9),
            required,
            claimed(9),
            ["cleanup-failed", { attempt: 1, reason: "confirm-failed" }],
            claimed(9, 2),
            ["deleted-unreferenced", { attempt: 2 }],
          ],
          ["cleanup-pending", staged(10), ...put(0, "failed"), required],
          ["unstaged", required],
          // Histories the incumbent refuses: another operation's owner is its
          // own manifest and passes, but an edited one, a second stage, a gap in
          // the attempts and a type outside the domain do not.
          ["open", staged(99)],
          ["invalid-history", ["staged", { ...manifest(13), manifestFingerprint: "0".repeat(64) }]],
          ["invalid-history", staged(14), staged(14)],
          ["invalid-history", staged(15), ...put(0, "completed", 2)],
          ["invalid-history", staged(16), ["moved", {}], required],
          ["invalid-history", ...complete(17), held(17, { submittedAt: "" })],
        ];
        const expected: Record<string, string> = {};
        for (const [i, [state, ...facts]] of operations.entries()) {
          await append(stream(i + 1), ...facts);
          expected[stream(i + 1)] = state;
        }
        // Streams the pattern does not name are handled without a row.
        await append("support.attachment-operation-sup_1-sao_short", staged(1));
        await append("support.attachment-operations-1", staged(1));
        note("a", await probe());
        await ts();
        await parity();
        expect(await states()).toEqual(expected);
        console.info("a: every locator state, refused histories and unnamed streams");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back. A later fact moves the locator to its new state.
        await append(stream(1), required);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "locator-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "locator-incumbent" });
        await append(stream(1), claimed(1));
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "locator-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A history longer than one read page, whose locator depends on both
        // pages: 520 attempts at one image, the last left unsettled.
        const attempts = Array.from({ length: 260 }, (_, i) => put(0, "completed", i + 1)).flat();
        await append(stream(20), staged(20), ...attempts, ["put-admitted", { index: 1, attempt: 1 }]);
        for (let i = 0; i < 12; i++) await probe();
        for (let i = 0; i < 12; i++) await ts();
        await parity();
        expect((await rows(native)).find((r) => r.operation_stream_id === stream(20))).toMatchObject({
          state: "retained-unsettled",
          stream_version: 522,
        });
        console.info("p: a history across two read pages");

        // A lost recovery marker makes the native step truncate the table and
        // replay, as the incumbent's own sync does. A row with no history is
        // cleared by both.
        const settledRows = await rows(native);
        for (const db of [native, inc]) {
          await db.query(
            "INSERT INTO support_evidence_cleanup_locators VALUES ('stale','sup_stale','sao_stale','open',1,now(),NULL)",
          );
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "locator-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await rows(native)).toEqual(settledRows);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(settledRows);
        console.info("f, g: a truncating reset and an operator rebuild replay to the same rows");

        // A stored history with a version missing is refused by both readers:
        // it quarantines its stream while another keeps moving.
        await append(stream(21), staged(21), ...put(0));
        await source.query("DELETE FROM event_store_events WHERE stream_id=$1 AND stream_version=2", [stream(21)]);
        await append(stream(2), ...put(0));
        note("d", await probe());
        await ts();
        await parity();
        expect((await rows(native)).map((r) => r.operation_stream_id)).not.toContain(stream(21));
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        note("d-retry", await probe({ retry: stream(21) }));
        const retried = await leased(otherControl, "locator-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream(21), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: a history with a gap quarantines the same stream; retries match");

        // A submission time JavaScript reads and this port does not evaluate
        // stalls the native group without writing; the incumbent applies it on
        // handback.
        await append(stream(22), ...complete(22));
        note("s-setup", await probe());
        await ts();
        await parity();
        const ledgerBefore = await ledger(native);
        const rowsBefore = await rows(native);
        const position = await append(stream(22), held(22, { submittedAt: "1 Dec 2026" }));
        note("s-native", await probe());
        expect((await checkpoint(native)).pos).toBe(String(position - 1));
        const stalled = await ledger(native);
        expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
        expect(stalled.slice(ledgerBefore.length)).toMatchObject([
          { global_position: String(position), status: "transient" },
        ]);
        expect(await rows(native)).toEqual(rowsBefore);
        note("s-incumbent", String((await ts(native, control, "locator-incumbent")).processed));
        note("s-resume", await probe());
        await ts();
        await parity();
        expect((await states())[stream(22)]).toBe("reference-held");
        console.info("s: an unported time stalls the native group; the incumbent applies it on handback");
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

const RECEIPTS = ["empty=applied 0 0",
        "a=applied 85 83",
        "b-incumbent=1",
        "b-native=applied 87 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        "f-generation={\"state\":\"active\",\"rebuilding\":false,\"projection_revision\":1}",
        "f-current=current",
        "g-steps=reset,completed",
        "d=applied 614 4",
        "d-blocked=[[\"support.attachment-operation-sup_req-21-sao_01JZ0000000000000000000021\",1]]",
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "s-setup=applied 621 7",
        "s-native=page refused",
        "s-incumbent=1",
        "s-resume=applied 622 0"];
