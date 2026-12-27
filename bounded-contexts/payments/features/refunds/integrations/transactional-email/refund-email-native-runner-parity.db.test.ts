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
import { module as paymentsModule } from "../../../../index";

const name = "payments_refund_email_runner_parity";
const identity = "payments-refund-transactional-email-projection";
const key = identity + ":payments:v1";
const leaseName = "projection-group:payments." + identity;
const eventTypes = ["payments.refund-failed", "payments.refund-issued"];

const roles = ["refund_email_source_reader", "refund_email_target_writer", "refund_email_lease_writer"] as const;
const schemas = [
  "refund_email_events",
  "refund_email_native",
  "refund_email_control",
  "refund_email_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PAYMENTS_REFUND_EMAIL_RUNNER_URL,
    marker = process.env.PAYMENTS_REFUND_EMAIL_RUNNER_MARKER,
    binary = process.env.PAYMENTS_REFUND_EMAIL_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENTS_REFUND_EMAIL_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_refund_email_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_refund_email_runner_parity$/u.test(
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
    throw new Error("invalid refund email runner fixture");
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
          [name, "payments-refund-email-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(paymentsModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO refund_email_source_reader",
  );
  // A pass reads the order inputs Payments' order input projection writes and
  // upserts emails into the outbox Payments' other writers share;
  // recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT ON payments_order_inputs TO refund_email_target_writer;
        GRANT SELECT,INSERT,UPDATE ON notification_outbox TO refund_email_target_writer;
        GRANT USAGE ON notification_outbox_outbox_id_seq TO refund_email_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO refund_email_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO refund_email_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO refund_email_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO refund_email_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Payments' own refund email subscription from its handler
// set over the context's order inputs and Postgres outbox; the runner reads its source
// from a separate schema here so the native side can hold a read-only source
// role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = paymentsModule.createServices(createProjectionAwarePool(target), {});
  const all = paymentsModule.projectionHandlerSets!(services);
  const sets = all.filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...(set.eventTypes ?? [])].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("payments", target, source, {
    subscriptionName: "payments." + identity,
    handlerKind: "projection",
    sourceContextName: "payments",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["payments."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: all.indexOf(set),
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("payments", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Payments declares no group for this projection, so the worker runs it as
  // a local group: revision 1, no owned tables and no reset strategy, whose
  // reset clears nothing.
  expect("buildProjectionGroups" in paymentsModule).toBe(false);
  expect((paymentsModule.projectionGroups ?? []).filter((g) => g.projectionName === identity)).toHaveLength(0);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "payments",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...paymentsModule, eventSubscriptions: [], buildProjectionGroups: () => [] },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the refund email lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='payments' AND subscription_version=1`,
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
  const dir = await mkdtemp(join(tmpdir(), "refund-email-runner-"));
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
        if (!(await done)) throw new Error("refund email runner exited without receipt");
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
  "replays stored captured payments natively into the Payments outbox with the incumbent's emails, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing refund email fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_refund_email_fixture",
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
      const stream = (refundId: string) => "payments.refund-" + refundId;
      const issued = "payments.refund-issued";
      const failed = "payments.refund-failed";
      const ulid = "01JZ8Q4V6X3K9M2N5P7R8S9T0W";
      const outcome = (type: string, payload: Record<string, unknown>, streamId: string, traceId?: string) =>
        appendTo(streamId, type, payload as JsonObject, traceId);
      const refund = (refundId: string, orderIds: unknown, rest: Record<string, unknown> = {}, type: string = issued) =>
        outcome(
          type,
          { refundId, paymentId: "pay_" + refundId, orderIds, amount: "1.00", currencyCode: "USD", ...rest },
          stream(refundId),
        );
      // The buyer emails Payments' order input projection keeps, on both targets.
      async function orderInput(orderId: string, email: string | null, account = "acc_" + orderId) {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO payments_order_inputs (order_id,buyer_account_id,buyer_email,total_amount,marketplace_sales_fee_amount,
              marketplace_checkout_fee_amount,seller_net_amount,terms_resolved_at,status,created_at,updated_at)
              VALUES ($1,$2,$3,1,0,0,1,now(),'pending-payment',now(),now())`,
            [orderId, account, email],
          );
      }
      const ts = (db = inc, c = otherControl, owner = "refund-email-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "refund-email-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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
        // An issued refund over one ULID order with a padded email, an account
        // and a trace names the raw order id; a failed refund over two orders,
        // the first without an email, names the payment and reaches the
        // second's; a first order with a blank email hides a later one's (the
        // read takes one row); a numeric refund id over one order whose email,
        // account, amount and trace need escaping; no orders, an unknown order
        // and an empty string read nothing; a repeated failure upserts the same
        // email while the same refund's issue is another; an order id with a
        // quote and a backslash binds as node-postgres renders it and finds its
        // own order input; and another type and a fact outside the prefix are passed over.
        // The first refund names the parts the card and the wallet got back. A wallet part
        // of nothing is not named, and a failed refund never names one.
        await orderInput("ord_" + ulid, "  buyer@example.test\n", "acc_1");
        await orderInput("ord_2", null);
        await orderInput("ord_3", " \t ");
        await orderInput("ord_4", '"q"\\é@x.test', "acc_\n4");
        await orderInput("ord_5", "five@x.test");
        await orderInput("ord_6", "six@x.test");
        await orderInput('ord_"q\\', "q@x.test");
        await outcome(
          issued,
          {
            refundId: "ref_1",
            paymentId: "pay_1",
            orderIds: ["ord_" + ulid],
            amount: "42.50",
            currencyCode: "USD",
            balanceCreditRefundAmount: "12.5",
          },
          stream("ref_1"),
          "trc_1",
        );
        await refund("ref_2", ["ord_2", "ord_5"], { amount: "10.00" }, failed);
        await refund("ref_3", ["ord_3", "ord_6"]);
        await outcome(
          failed,
          { refundId: 7, paymentId: "pay_4", orderIds: ["ord_4"], amount: 'A "q"\\é' },
          stream("ref_4"),
          "trc é",
        );
        await refund("ref_b1", []);
        await refund("ref_b2", ["ord_missing"]);
        await refund("ref_b3", "");
        await refund("ref_2", ["ord_5", "ord_2"], { amount: "11.00", balanceCreditRefundAmount: "1.00" }, failed);
        await refund("ref_2", ["ord_5", "ord_2"], { amount: "11.00", balanceCreditRefundAmount: "0.00" });
        await refund("ref_q", ['ord_"q\\']);
        await appendTo(stream("ref_1"), "payments.refund-requested", { refundId: "ref_1" });
        await outcome(issued, { refundId: "ref_x", orderIds: ["ord_5"] }, "paymentsx.refund-ref_x");
        note("a", await probe());
        await ts();
        await parity();
        note("a-deliveries", String((await rows(native)).length));
        expect((await rows(native)).map((r) => r.correlation_id)).toEqual([
          "trc_1",
          expect.any(String),
          "trc é",
          expect.any(String),
          expect.any(String),
        ]);
        expect(
          (await rows(native)).map((r) => [
            r.idempotency_key,
            (JSON.parse(String(r.message_json)) as { title: string }).title,
          ]),
        ).toEqual([
          ["payments:refund_issued:ref_1", "Refund issued for ord_" + ulid],
          ["payments:refund_failed:ref_2", "Refund needs review for pay_ref_2"],
          ["payments:refund_failed:7", "Refund needs review for ord_4"],
          ["payments:refund_issued:ref_2", "Refund issued for pay_ref_2"],
          ["payments:refund_issued:ref_q", 'Refund issued for ord_"q\\'],
        ]);
        expect(
          (await rows(native)).map((r) => {
            const { templateData } = JSON.parse(String(r.message_json)) as { templateData: Record<string, unknown> };
            return [templateData.processorRefundAmount, templateData.balanceCreditRefundAmount];
          }),
        ).toEqual([["30.00", "12.5"], ...Array.from({ length: 4 }, () => [undefined, undefined])]);
        console.info("a: emails, raw order ids, the first order input, escaping, skips and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await refund("ref_5", ["ord_6"]);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "refund-email-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "refund-email-incumbent" });
        await refund("ref_6", ["ord_6"], {}, failed);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "refund-email-native" });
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
        await leased(otherControl, "refund-email-incumbent", (ctx) =>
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

        // Reading the length of missing or null order ids throws (a later fact
        // on the first stream is deferred), each quarantining its stream while
        // another stream keeps moving. The recipient is read before the
        // message, so an object refund id on the same fact quarantines rather
        // than stalls. A wallet part that is no money, or more than the refund, has
        // no card part to name. The enqueue binds only text the outbox accepts; none of
        // these facts reaches a PostgreSQL rejection.
        await outcome(issued, { refundId: "ref_q1" }, stream("ref_q1"));
        await refund("ref_q1", ["ord_6"]);
        await refund("ref_q2", null, {}, failed);
        await outcome(issued, { refundId: { a: 1 }, amount: "1.00" }, stream("ref_q3"));
        await refund("ref_q4", ["ord_6"], { balanceCreditRefundAmount: "some" });
        await refund("ref_q5", ["ord_6"], { balanceCreditRefundAmount: "1.01" });
        await refund("ref_7", ["ord_6"]);
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("ref_q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "refund-email-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("ref_q2"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: throws quarantine the same streams; retries match");

        // An object refund id rendered into the key and template data, and an
        // array payment id joined into the subject over several orders: the
        // native runner stalls the group without writing, and the incumbent
        // applies each on handback.
        for (const [label, id, payload] of [
          [
            "o",
            "ref_o",
            { refundId: { b: 1, a: 2 }, paymentId: "pay_o", orderIds: ["ord_6", "ord_5"], amount: "1.00" },
          ],
          ["c", "ref_c", { refundId: "ref_c", paymentId: ["a", "b"], orderIds: ["ord_6", "ord_5"] }],
          // An order id list holding a number: node-postgres quotes its text into
          // the array literal, so the incumbent reads the other order's email,
          // and the message joins it.
          ["n", "ref_n", { refundId: "ref_n", paymentId: "pay_ref_n", orderIds: ["ord_6", 5], amount: "1.00" }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const rowsBefore = (await rows(native)).length;
          const at = await outcome(issued, payload, stream(id));
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and writes no email.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await rows(native)).toHaveLength(rowsBefore);
          note(label + "-incumbent", String((await ts(native, control, "refund-email-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          const written = (await rows(native)).find((r) => r.source_global_position === String(at));
          if (!written) throw new Error("no email after handback");
          const message = JSON.parse(String(written.message_json)) as {
            title: string;
            templateData: unknown;
          };
          note(label + "-row", JSON.stringify([message.title, written.idempotency_key, message.templateData]));
        }
        console.info(
          "o, c, n: rendered objects and arrays and a mixed order id list stall the native group; the incumbent applies them on handback",
        );

        // A bare number as the order ids also stalls the native group. On
        // handback the incumbent binds its text as the array, PostgreSQL
        // refuses the literal, and the stream is quarantined.
        {
          const at = await refund("ref_z", 5);
          note("z-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          note("z-incumbent", String((await ts(native, control, "refund-email-incumbent")).processed));
          note("z-resume", await probe());
          await ts();
          await parity();
          note(
            "z-blocked",
            JSON.stringify(
              (await quarantineDetail(native)).blocked
                .map((b) => String(b.stream_id))
                .filter((id) => id.endsWith("ref_z")),
            ),
          );
        }
        console.info("z: a refused order id literal quarantines on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: neither rebuild completes, the native replay stopping
        // at the first stall. A later sync on each target refuses again.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "refund-email-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        const [n, i] = [await rows(native), await rows(inc)];
        expect(n.every((r) => r.stamped)).toBe(true);
        expect(n).toEqual(i);
        // The reset resolves quarantines until a replay reaches them again. The
        // native replay stops at the first stall, before ref_z, so only its
        // quarantine is still resolved there; every other stream matches.
        const [nq, iq] = [await quarantineDetail(native), await quarantineDetail(inc)];
        const isZ = (r: Record<string, unknown>) => String(r.stream_id).endsWith("ref_z");
        const others = (d: typeof nq) => ({
          blocked: d.blocked.filter((r) => !isZ(r)),
          poison: d.poison.filter((r) => !isZ(r)),
        });
        expect(others(nq)).toEqual(others(iq));
        note("e-z", JSON.stringify([...nq.blocked, ...nq.poison].filter(isZ).map((r) => r.state)));
        // The native replay stops again at the first stalled fact, which needs
        // the same handback; the incumbent's replay applies both. Every earlier
        // entry matches.
        const [nl, il] = [await ledger(native), await ledger(inc)];
        expect(nl.slice(0, -1)).toEqual(il.slice(0, nl.length - 1));
        note("e-ledger", JSON.stringify([nl.length, il.length, nl.at(-1)?.stream_id, nl.at(-1)?.status]));
        // Handback: the reset left no recovery requirement and a current
        // revision, so the incumbent's sync on the native target drains,
        // applying the stalls and quarantining ref_z again. With that stream
        // blocked it refuses to complete the rebuild, as its second sync on
        // its own target does, and the generation stays rebuilding.
        let handback = "completed";
        await leased(control, "refund-email-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(native, source).group, ctx),
        ).catch((error: unknown) => {
          handback = error instanceof Error ? error.message : "rejected";
        });
        note("e-handback", handback);
        const hq = await quarantineDetail(native);
        note(
          "e-handback-z",
          JSON.stringify([...hq.blocked, ...hq.poison].filter(isZ).map((r) => [r.state, r.retry_count ?? null])),
        );
        note("e-handback-generation", JSON.stringify(await generation(native)));
        const hl = await ledger(native);
        note("e-handback-ledger", JSON.stringify([hl.length, hl.filter(isZ).map((r) => r.status)]));
        // The incumbent's second sync on its own target takes the same path,
        // so both targets settle alike.
        let incumbentAgain = "completed";
        await leased(otherControl, "refund-email-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentAgain = error instanceof Error ? error.message : "rejected";
        });
        expect(incumbentAgain).toBe(handback);
        expect(await generation(native)).toEqual(await generation(inc));
        const [hn, hi] = [await rows(native), await rows(inc)];
        expect(hn.every((r) => r.stamped)).toBe(true);
        expect(hn).toEqual(hi);
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info(
          "e: a refused rebuild stays rebuilding on the next incumbent sync, which also applies the native stall",
        );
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
  // Ten outcomes; another type and a fact outside the prefix are passed over.
  "a=applied 12 10",
  // The repeated failure upserts one email; the same refund's issue is another.
  "a-deliveries=5",
  "b-incumbent=1",
  "b-native=applied 14 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 14 0",
  "g-steps=reset,completed",
  "g-after=applied 14 0",
  // Three order id throws, two of a wallet part and a moving stream; q1's second outcome is deferred behind its refusal.
  "d=applied 21 7",
  'd-blocked=[["payments.refund-ref_q1",1],["payments.refund-ref_q2",0],["payments.refund-ref_q3",0],["payments.refund-ref_q4",0],["payments.refund-ref_q5",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  // Each stall is a refused page on the native side.
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 22 0",
  // The incumbent renders the object into the key and keeps it in the template data, in the key order
  // the stored jsonb payload reads back with; several orders name the payment.
  'o-row=["Refund issued for pay_o","payments:refund_issued:[object Object]",{"refundId":{"a":2,"b":1},"paymentId":"pay_o","orderIds":"ord_6, ord_5","amount":"1.00"}]',
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 23 0",
  // The incumbent joins the array into the subject.
  'c-row=["Refund issued for a,b","payments:refund_issued:ref_c",{"refundId":"ref_c","paymentId":["a","b"],"orderIds":"ord_6, ord_5"}]',
  "n-native=page refused",
  "n-incumbent=1",
  "n-resume=applied 24 0",
  // Two order ids name the payment; the message joins the number's text.
  'n-row=["Refund issued for pay_ref_n","payments:refund_issued:ref_n",{"refundId":"ref_n","paymentId":"pay_ref_n","orderIds":"ord_6, 5","amount":"1.00"}]',
  "z-native=page refused",
  "z-incumbent=1",
  "z-resume=applied 25 0",
  'z-blocked=["payments.refund-ref_z"]',
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'payments.payments-refund-transactional-email-projection' cannot complete rebuild with blocked streams.",
  'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
  // The reset resolved the z quarantine; the native replay stalls before reaching it.
  'e-z=["resolved","resolved"]',
  // The native replay stops at the first stalled fact again; the incumbent's
  // applies the three stalls and records the quarantined one.
  'e-ledger=[19,22,"payments.refund-ref_o","transient"]',
  // Handing the replay back converges the rows and quarantine; with z blocked
  // again the rebuild stays refused.
  "e-handback=Projection group 'payments.payments-refund-transactional-email-projection' cannot complete rebuild with blocked streams.",
  'e-handback-z=[["blocked",null],["blocked",0]]',
  'e-handback-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
  'e-handback-ledger=[22,["poison"]]',
];
