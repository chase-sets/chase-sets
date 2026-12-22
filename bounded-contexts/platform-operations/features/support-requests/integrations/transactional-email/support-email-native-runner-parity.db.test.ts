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
import { module as platformOperations } from "../../../../index";

const name = "support_request_email_runner_parity";
const identity = "support-request-transactional-email-projection";
const key = identity + ":platform-operations:v1";
const leaseName = "projection-group:platform-operations." + identity;
const eventTypes = ["support.support-request.opened", "support.support-request.resolved"];

const roles = ["support_email_source_reader", "support_email_target_writer", "support_email_lease_writer"] as const;
const schemas = [
  "support_email_events",
  "support_email_native",
  "support_email_control",
  "support_email_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PLATFORM_OPERATIONS_SUPPORT_EMAIL_RUNNER_URL,
    marker = process.env.PLATFORM_OPERATIONS_SUPPORT_EMAIL_RUNNER_MARKER,
    binary = process.env.PLATFORM_OPERATIONS_SUPPORT_EMAIL_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PLATFORM_OPERATIONS_SUPPORT_EMAIL_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/support_request_email_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/support_request_email_runner_parity$/u.test(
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
    throw new Error("invalid support request email runner fixture");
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
          [name, "support-request-email-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(platformOperations));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO support_email_source_reader",
  );
  // A pass reads the order sources Platform Operations' order source
  // projection writes and upserts emails into the outbox Platform Operations'
  // other writers share; recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT ON support_order_sources TO support_email_target_writer;
        GRANT SELECT,INSERT,UPDATE ON notification_outbox TO support_email_target_writer;
        GRANT USAGE ON notification_outbox_outbox_id_seq TO support_email_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO support_email_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO support_email_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO support_email_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO support_email_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Platform Operations' own support request email
// subscription from its handler set over the context's order sources and
// Postgres outbox; the runner reads its source from a separate schema here so
// the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const all = platformOperations.projectionHandlerSets!(services);
  const sets = all.filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  expect([...(set.eventTypes ?? [])].sort()).toEqual(eventTypes);
  // Support requests keep their durable support. streams, not the context's
  // default prefix.
  expect(set.streamPrefixes).toEqual(["support."]);
  const runner = createSubscriptionRunner("platform-operations", target, source, {
    subscriptionName: "platform-operations." + identity,
    handlerKind: "projection",
    sourceContextName: "platform-operations",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: set.streamPrefixes,
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: all.indexOf(set),
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("platform-operations", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Platform Operations declares no group for this projection, so the worker
  // runs it as a local group: revision 1, no owned tables and no reset
  // strategy, whose reset clears nothing.
  expect((platformOperations.projectionGroups ?? []).filter((g) => g.projectionName === identity)).toHaveLength(0);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "platform-operations",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...platformOperations, eventSubscriptions: [], buildProjectionGroups: () => [] },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ projectionRevision: 1, ownedTables: [], requiredDuringBootstrap: false });
  expect(group!.resetStrategy).toBeUndefined();
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the support request email lease");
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
    [key, identity],
  );
  return rows[0];
}
// Every outbox column in insertion order. The outbox stamps its own clock, so
// those three timestamps are checked for agreement, not equality across runs:
// a first insert stamps one time, and a replay's upsert keeps the earlier
// schedule and only moves updated_at.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
        source_global_position::text AS source_global_position,source_occurred_at::text AS source_occurred_at,projection_name,status,attempt_count,
        max_attempts,claim_owner_id,claimed_until,last_error,provider_name,provider_message_id,accepted_at,sent_at::text AS sent_at,
        (next_attempt_at=created_at AND created_at<=updated_at AND created_at > now() - interval '10 minutes') AS stamped
        FROM notification_outbox ORDER BY outbox_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "support-email-runner-"));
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
        if (!(await done)) throw new Error("support request email runner exited without receipt");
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
  "replays stored support requests natively into the Platform Operations outbox with the incumbent's emails, ledger, replay and handback",
  async () => {
    if (!config) throw new Error("missing support request email fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_support_email_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject, traceId?: string) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: (traceId === undefined ? context : { ...context, trace: { traceId } }) as EventStoreContext,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (id: string) => "support.support-request-" + id;
      const opened = "support.support-request.opened";
      const resolved = "support.support-request.resolved";
      const ulid = "01JZ8Q4V6X3K9M2N5P7R8S9T0W";
      const request = (type: string, payload: Record<string, unknown>, streamId: string, traceId?: string) =>
        appendTo(streamId, type, payload as JsonObject, traceId);
      const open = (id: string, orderId: unknown, rest: Record<string, unknown> = {}) =>
        request(opened, { supportRequestId: id, orderId, flowType: "item-not-received", ...rest }, stream(id));
      const resolve = (id: string, orderId: unknown, rest: Record<string, unknown> = {}) =>
        request(resolved, { supportRequestId: id, orderId, flowType: "item-not-received", ...rest }, stream(id));
      // The buyer emails Platform Operations' order source projection keeps, on both targets.
      async function orderSource(orderId: string, email: string | null, account = "acc_" + orderId) {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO support_order_sources (order_id,buyer_account_id,buyer_email,seller_account_id,status,created_at,updated_at)
              VALUES ($1,$2,$3,'acc_seller','placed',now(),now())`,
            [orderId, account, email],
          );
      }
      const ts = (db = inc, c = otherControl, owner = "support-email-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "support-email-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        const [n, i] = [await rows(native), await rows(inc)];
        expect(n.every((r) => r.stamped)).toBe(true);
        expect(n).toEqual(i);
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
        // An opened request over a ULID order with a padded email, an account
        // and a trace borrows its own display reference; an order without an
        // email or with a blank one, a missing order id and an unknown order
        // read nothing; a numeric request id with a flow type and email that
        // need escaping; numeric and boolean order ids bind as their text; a
        // resolution with its type and summary, none, null members or a
        // primitive in its place take the incumbent's defaults; an order id
        // with a quote and a backslash binds as node-postgres renders it; a
        // repeated request upserts the same email; and another type and a
        // fact outside the prefix are passed over.
        await orderSource("ord_" + ulid, "  buyer@example.test\n", "acc_1");
        await orderSource("ord_2", null);
        await orderSource("ord_3", " \t ");
        await orderSource("ord_4", '"q"\\é@x.test', "acc_\n4");
        await orderSource("ord_5", "five@x.test");
        await orderSource("5", "number@x.test");
        await orderSource("true", "boolean@x.test");
        await orderSource('ord_"q\\', "q@x.test");
        await request(
          opened,
          { supportRequestId: "sup_" + ulid, orderId: "ord_" + ulid, flowType: "item-not-received" },
          stream("sup_" + ulid),
          "trc_1",
        );
        await open("sup_2", "ord_2");
        await open("sup_3", "ord_3");
        await request(
          opened,
          { supportRequestId: 7, orderId: "ord_4", flowType: 'A "q"\\é' },
          stream("sup_4"),
          "trc é",
        );
        await request(opened, { supportRequestId: "sup_b1", flowType: "item-not-received" }, stream("sup_b1"));
        await open("sup_b2", "ord_missing");
        await open("sup_n", 5);
        await open("sup_t", true);
        await resolve("sup_" + ulid, "ord_" + ulid, {
          resolution: { resolutionType: "refund", summary: "Refunded in full" },
        });
        await resolve("sup_r1", "ord_5");
        await resolve("sup_r2", "ord_5", { resolution: { resolutionType: null, summary: null } });
        await resolve("sup_r3", "ord_5", { resolution: "closed" });
        await open("sup_q", 'ord_"q\\');
        await open("sup_q", 'ord_"q\\', { flowType: "damaged" });
        await request(
          "support.support-request.escalated",
          { supportRequestId: "sup_n", orderId: "ord_5" },
          stream("sup_n"),
        );
        await request(
          opened,
          { supportRequestId: "sup_x", orderId: "ord_5", flowType: "x" },
          "supportx.support-request-sup_x",
        );
        note("a", await probe());
        await ts();
        await parity();
        note("a-deliveries", String((await rows(native)).length));
        const correlations = (await rows(native)).map((r) => r.correlation_id);
        expect(correlations[0]).toBe("trc_1");
        expect(correlations).toContain("trc é");
        console.info("a: emails, references, recipients, resolutions, escaping, skips and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await open("sup_5", "ord_5");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "support-email-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "support-email-incumbent" });
        await open("sup_6", "ord_5");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "support-email-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");
        // A lost recovery marker makes the native step replay over the kept
        // rows (the group has no reset, so it clears no table) and settle
        // revision 1, as the incumbent's own sync does on its target. An email
        // already sent keeps its message and schedule, and another writer's
        // row survives.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            `UPDATE notification_outbox SET status='sent',attempt_count=1,message_json='{"sent":true}',sent_at='2026-12-01T00:00:00Z'
              WHERE outbox_id=(SELECT min(outbox_id) FROM notification_outbox)`,
          );
          await db.query(
            `INSERT INTO notification_outbox (delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
              source_global_position,source_occurred_at,projection_name,status,attempt_count,max_attempts,next_attempt_at,created_at,updated_at)
              VALUES ('stray','stray','email','other','operational','c','{}','{}','evt_s',1,'2026-12-01T00:00:00Z','other-projection','pending',0,5,now(),now(),now())`,
          );
        }
        const kept = (await rows(native)).map(({ stamped, ...r }) => r);
        // A pending email another writer altered is rewritten by the replay:
        // its message and correlation return and its attempt limit is raised
        // back, while its earlier schedule is kept.
        const tamper = async (targets: readonly PgQueryable[]) => {
          for (const db of targets)
            await db.query(
              `UPDATE notification_outbox SET message_json='{"tampered":true}',correlation_id='tampered',max_attempts=3
                WHERE outbox_id=(SELECT min(outbox_id) FROM notification_outbox WHERE status='pending' AND projection_name=$1)`,
              [identity],
            );
          expect((await rows(native)).map(({ stamped, ...r }) => r)).not.toEqual(kept);
        };
        await tamper([native, inc]);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "support-email-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await rows(native)).map(({ stamped, ...r }) => r)).toEqual(kept);
        expect((await rows(native))[0]).toMatchObject({ status: "sent", message_json: '{"sent":true}' });
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        await tamper([native]);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect((await rows(native)).map(({ stamped, ...r }) => r)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // Nothing these fixtures apply throws in the incumbent: the recipient
        // read binds any value, and the reference derivation falls back to the
        // raw id. (An object or array request id with its own toString can
        // throw there and quarantine; the port stalls on it instead.) An
        // operator's retry with no blocked stream is refused the same way.
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        await parity();
        expect((await quarantineDetail(native)).blocked).toEqual([]);
        console.info("d: no stream quarantines; a retry finds none");

        // An object request id, an object inside a resolution summary and an
        // object flow type rendered into the message stall the native group
        // without writing, and the incumbent applies each on handback.
        for (const [label, id, type, payload] of [
          ["o", "sup_o", opened, { supportRequestId: { b: 1, a: 2 }, orderId: "ord_5", flowType: "x" }],
          [
            "c",
            "sup_c",
            resolved,
            {
              supportRequestId: "sup_c",
              orderId: "ord_5",
              flowType: "x",
              resolution: { resolutionType: "refund", summary: [{}] },
            },
          ],
          ["n", "sup_nf", opened, { supportRequestId: "sup_nf", orderId: "ord_5", flowType: { kind: "x" } }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const rowsBefore = (await rows(native)).length;
          const at = await request(type, payload, stream(id));
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and writes no email.
          expect((await quarantineDetail(native)).blocked).toEqual([]);
          expect(await rows(native)).toHaveLength(rowsBefore);
          note(label + "-incumbent", String((await ts(native, control, "support-email-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          const written = (await rows(native)).find((r) => r.source_global_position === String(at));
          if (!written) throw new Error("no email after handback");
          const message = JSON.parse(String(written.message_json)) as { title: string; templateData: unknown };
          note(label + "-row", JSON.stringify([message.title, written.idempotency_key, message.templateData]));
        }
        console.info("o, c, n: rendered objects stall the native group; the incumbent applies them on handback");

        // An array order id also stalls the native group. On handback the
        // incumbent binds its array literal, which names no order source, so
        // it applies the fact without an email.
        {
          const rowsBefore = (await rows(native)).length;
          const at = await open("sup_z", ["ord_5"]);
          note("z-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          note("z-incumbent", String((await ts(native, control, "support-email-incumbent")).processed));
          note("z-resume", await probe());
          await ts();
          await parity();
          expect(await rows(native)).toHaveLength(rowsBefore);
        }
        console.info("z: an array order id stalls the native group and writes nothing on handback");

        // A lost recovery marker with the stalled facts in the history: the
        // incumbent's replay completes, while the native replay stops at the
        // first stalled fact, writing nothing new, until it is handed back.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "support-email-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify([await generation(native), await generation(inc)]));
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        const [nl, il] = [await ledger(native), await ledger(inc)];
        expect(nl.slice(0, -1)).toEqual(il.slice(0, nl.length - 1));
        note("e-ledger", JSON.stringify([nl.length, il.length, nl.at(-1)?.stream_id, nl.at(-1)?.status]));
        let handback = "completed";
        await leased(control, "support-email-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(native, source).group, ctx),
        ).catch((error: unknown) => {
          handback = error instanceof Error ? error.message : "rejected";
        });
        note("e-handback", handback);
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        note("e-after", await probe());
        console.info("e: the incumbent completes the replay; the native replay stops at the stall until handed back");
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
  // Fourteen requests; another type and a fact outside the prefix are passed over.
  "a=applied 16 14",
  // Ten requests name an order source with an email; the repeated one upserts its email.
  "a-deliveries=9",
  "b-incumbent=1",
  "b-native=applied 18 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 18 0",
  "g-steps=reset,completed",
  "g-after=applied 18 0",
  "d-retry-none=already resolved",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 19 0",
  // The incumbent renders the object into the subject and key and keeps it in the template data, in the
  // key order the stored jsonb payload reads back with.
  'o-row=["Support request [object Object] opened for order ord_5","support:support_request_opened:[object Object]",{"supportRequestId":{"a":2,"b":1},"supportReference":{"a":2,"b":1},"orderId":"ord_5","flowType":"x"}]',
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 20 0",
  'c-row=["Support request sup_c resolved for order ord_5","support:support_request_resolved:sup_c",{"supportRequestId":"sup_c","supportReference":"sup_c","orderId":"ord_5","flowType":"x","resolutionType":"refund","resolutionSummary":[{}]}]',
  "n-native=page refused",
  "n-incumbent=1",
  "n-resume=applied 21 0",
  'n-row=["Support request sup_nf opened for order ord_5","support:support_request_opened:sup_nf",{"supportRequestId":"sup_nf","supportReference":"sup_nf","orderId":"ord_5","flowType":{"kind":"x"}}]',
  "z-native=page refused",
  "z-incumbent=1",
  "z-resume=applied 22 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=completed",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"active","rebuilding":false,"projection_revision":1}]',
  // The native replay stops at the first stalled fact; the incumbent's applies all four.
  'e-ledger=[17,20,"support.support-request-sup_o","transient"]',
  "e-handback=completed",
  "e-after=applied 22 0",
];
