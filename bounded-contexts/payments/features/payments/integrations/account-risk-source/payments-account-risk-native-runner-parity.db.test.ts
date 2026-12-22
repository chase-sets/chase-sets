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
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as payments } from "../../../../index";
import { paymentsPaymentSchemaSql } from "../../read-model/schema";

const name = "payments_account_risk_runner_parity";
const projection = "payments-account-risk-source-projection";
const keys = [projection + ":settlement:v1", projection + ":payments:v1"] as const;
const leaseName = "projection-group:payments." + projection;
// Settlement and Payments facts live in separate source schemas, each with its own reader.
const roles = [
  "account_risk_settlement_reader",
  "account_risk_target_writer",
  "account_risk_lease_writer",
  "account_risk_payments_reader",
] as const;
const schemas = [
  "account_risk_settlement_events",
  "account_risk_native",
  "account_risk_control",
  "account_risk_payments_events",
  "account_risk_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");
const owned = ["payments_account_risk_sources"] as const;

function configuration() {
  const url = process.env.PAYMENTS_ACCOUNT_RISK_RUNNER_URL,
    marker = process.env.PAYMENTS_ACCOUNT_RISK_RUNNER_MARKER,
    binary = process.env.PAYMENTS_ACCOUNT_RISK_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENTS_ACCOUNT_RISK_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_account_risk_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_account_risk_runner_parity$/u.test(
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
    throw new Error("invalid account risk source runner fixture");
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
          [name, "payments-account-risk-runner-parity:" + marker, roles, major],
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
  const [source, native, control, paySource, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [source, paySource]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Payments positions start past any Settlement position, so each checkpoint names the source its member read.
  await paySource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql({ schemaSql: paymentsPaymentSchemaSql }));
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO account_risk_settlement_reader",
  );
  await paySource.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO account_risk_payments_reader",
  );
  // A pass upserts the group's rows; its reset truncates the table.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON ${owned.join(",")} TO account_risk_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO account_risk_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO account_risk_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO account_risk_lease_writer",
  );
  return { source, paySource, native, control, inc, otherControl, passwords };
}

type Sources = { settlement: PgTransactionalPool; payments: PgTransactionalPool };
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = payments.createServices(createProjectionAwarePool(target), {});
  const matches = payments.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(["settlement", "payments"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("payments", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "payments",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...payments,
          eventSubscriptions: payments.eventSubscriptions?.filter((s) => s.projectionName === projection),
          projectionGroups: payments.projectionGroups?.filter((g) => g.projectionName === projection),
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the account risk source lease");
  return result.result;
}
async function checkpoints(db: PgQueryable) {
  return (
    await db.query(
      `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
      [projection],
    )
  ).rows;
}
// Every column, times as the server renders them.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT account_id,manual_payout_review,payout_review_hold,stripe_fraud_flag,stripe_fraud_flagged_at::text AS flagged_at,
        stripe_fraud_signal_count AS signals,stripe_review_open_count AS reviews,updated_at::text AS updated_at
        FROM payments_account_risk_sources ORDER BY account_id`,
    )
  ).rows;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design.
async function quarantine(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "account-risk-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control, payments] = roles.map((role, i) => {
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
        proc.stdin.end(
          JSON.stringify({ settlement: source, payments, target, control, marker: config.marker, ...input }),
        );
        if (!(await done)) throw new Error("account risk source runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 64) throw new Error("invalid runner receipt");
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
  "replays both stored subscriptions of the account risk source group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing account risk source fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, paySource, native, control, inc, otherControl } = fixture;
      const sources = { settlement: source, payments: paySource };
      const store = createPostgresEventStore({ pool: source });
      const payStore = createPostgresEventStore({ pool: paySource });
      const context = {
        tenantId: "tnt_account_risk_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function append(s: typeof store, streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await s.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const hold = (kind: "placed" | "released", stream: string, accountId: unknown, payload: JsonObject = {}) =>
        append(store, "settlement.payout-review-hold-" + stream, "settlement.payout-review-hold." + kind, {
          factSchemaVersion: 1,
          accountId: accountId as string,
          reason: "Manual review",
          source: "operator",
          sourceReference: null,
          ...payload,
        });
      const fraud = (
        kind: "warning-received" | "review-opened" | "review-closed",
        payment: string,
        payload: JsonObject,
      ) => append(payStore, "payments.payment-" + payment, "payments.payment-fraud-" + kind, payload);
      const ts = (db = inc, c = otherControl, owner = "account-risk-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "account-risk-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "account-risk-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // A padded account placed then released, a second hold with a
        // reference, repeated fraud warnings that keep the first flag time, a
        // review closed approved with and without earlier warnings, a review
        // closed declined before any row, an offset time and a number account.
        await hold("placed", "h1", " \uFEFFacc_1\t", { sourceReference: " case_1 " });
        await hold("placed", "h2", "acc_2", { source: "risk-alert", reason: "\u{1F600}".repeat(250) });
        await hold("released", "h1", "acc_1", { source: "badge-migration" });
        await fraud("warning-received", "pay_1", { buyerAccountId: "acc_2", receivedAt: "2026-12-01T10:00:00+02:00" });
        await fraud("warning-received", "pay_2", { buyerAccountId: "acc_2", receivedAt: at(12) });
        await fraud("review-opened", "pay_1", { buyerAccountId: "acc_2", openedAt: at(13) });
        await fraud("review-closed", "pay_1", { buyerAccountId: "acc_2", outcome: "approved", closedAt: at(14) });
        await fraud("review-opened", "pay_3", { buyerAccountId: "acc_3", openedAt: at(15) });
        await fraud("review-closed", "pay_3", { buyerAccountId: "acc_3", outcome: "approved", closedAt: at(16) });
        await fraud("review-closed", "pay_4", { buyerAccountId: "acc_4", outcome: "declined", closedAt: at(17) });
        await fraud("review-closed", "pay_5", { buyerAccountId: 42, closedAt: at(18) });
        note("a", await probe());
        await ts();
        await parity();
        const a = Object.fromEntries((await rows(native)).map((r) => [r.account_id, r]));
        expect(Object.keys(a)).toEqual(["42", "acc_1", "acc_2", "acc_3", "acc_4"]);
        expect(a.acc_1).toMatchObject({ payout_review_hold: false, stripe_fraud_flag: false });
        expect(a.acc_2).toMatchObject({ payout_review_hold: true, stripe_fraud_flag: true, signals: 2, reviews: 0 });
        expect(a.acc_3).toMatchObject({ stripe_fraud_flag: false, signals: 0, reviews: 0 });
        expect(a.acc_4).toMatchObject({ stripe_fraud_flag: true, flagged_at: null, reviews: 0 });
        console.info("a: holds, warnings, reviews, an offset time and a number account in both members");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await hold("placed", "h3", "acc_3");
        await fraud("warning-received", "pay_6", { buyerAccountId: "acc_3", receivedAt: at(19) });
        note("b-incumbent", String((await ts(native, control, "account-risk-incumbent")).processed));
        // The incumbent target takes the same batch, so both apply the two
        // sources' facts in the same interleaving.
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "account-risk-incumbent",
          "account-risk-incumbent",
        ]);
        await hold("released", "h3", "acc_3");
        await fraud("review-opened", "pay_7", { buyerAccountId: "acc_4", openedAt: at(20) });
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["account-risk-native", "account-risk-native"]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step truncate
        // the table and replay both subscriptions to the incumbent's rows,
        // then settle revision 1, as the incumbent's own sync does.
        const risk = async () => (await rows(native)).map(({ updated_at: _, ...row }) => row);
        const beforeReset = await risk();
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        // The replay counts every warning and open review once, not on top of the
        // old rows. It reads one source after the other, so the last to touch a row,
        // and with it updated_at, can differ from the live order.
        expect(await risk()).toEqual(beforeReset);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker truncates and replays the whole group to the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it, as
        // the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "account-risk-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays both subscriptions");

        // PostgreSQL's rejections (a time that is not a time, a missing
        // account) quarantine Payments streams on both; a later valid fact applies.
        await fraud("warning-received", "pay_8", { buyerAccountId: "acc_8", receivedAt: "not a time" });
        await fraud("review-opened", "pay_9", { buyerAccountId: null, openedAt: at(21) });
        await fraud("review-closed", "pay_9", { buyerAccountId: "acc_9", outcome: "approved", closedAt: at(21) });
        await fraud("review-closed", "pay_10", { buyerAccountId: "acc_10", outcome: "approved", closedAt: at(22) });
        note("c", await probe());
        await ts();
        await parity();
        console.info("c: PostgreSQL's rejections quarantine the same Payments streams");

        // An account bound as an array stalls Payments after Settlement
        // committed its page; the lease is released and the incumbent applies it.
        const before = await checkpoints(native);
        await hold("placed", "h7", "acc_11");
        await fraud("warning-received", "pay_11", { buyerAccountId: ["acc_11"], receivedAt: at(23) });
        note("d-stall", await probe());
        const stalled = await checkpoints(native);
        expect(Number(stalled[1]!.pos)).toBeGreaterThan(Number(before[1]!.pos));
        expect(stalled[0]!.pos).toEqual(before[0]!.pos);
        note("d-incumbent", String((await ts(native, control, "account-risk-incumbent")).processed));
        await hold("released", "h7", "acc_11");
        note("d-resume", await probe());
        await ts();
        await parity();
        console.info("d: a later member's stall keeps the earlier member's page and hands back");

        // The hold normalizer's refusals throw and quarantine their Settlement
        // streams on both, deferring a later valid hold, and the blocked
        // Settlement streams halt the later Payments member on both.
        await hold("placed", "h4", "acc_8", { reason: "  " });
        await hold("placed", "h4", "acc_8");
        await hold("released", "h5", "acc_12", { sourceReference: 3 });
        await hold("placed", "h6", "   ");
        await fraud("warning-received", "pay_12", { buyerAccountId: "acc_12", receivedAt: at(23) });
        note("e", await probe());
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        console.info("e: normalizer refusals quarantine Settlement streams and halt Payments on both");

        // An operator's retry of a blocked stream of each member re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["settlement.payout-review-hold-h5", keys[0]],
          ["payments.payment-pay_8", keys[1]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: "payments.payment-pay_10", checkpoint: keys[1] }));
        note("r-retry-foreign", await probe({ retry: "payments.payment-pay_8", checkpoint: "other:payments:v1" }));
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "account-risk-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, and
        // neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Settlement then Payments;
      // Payments positions start at 1001, so each checkpoint shows the source its member read.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0",
        "a=applied 3:3:0 1008:8:0",
        "b-incumbent=2",
        "b-native=applied 5:1:0 1010:1:0",
        // A lost marker resets and replays both members in one step and settles,
        // as the incumbent's sync does; an operator rebuild does the same.
        "f-steps=reset,completed 5:5:0 1010:10:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 5:0:0 1010:0:0",
        "g-steps=reset,completed 5:5:0 1010:10:0",
        "g-after=applied 5:0:0 1010:0:0",
        // The missing account quarantines pay_9 and defers its later review.
        "c=applied 5:0:0 1014:4:2",
        // Payments' refused page rolls back only its own member; Settlement's page stands.
        "d-stall=page refused",
        "d-incumbent=1",
        "d-resume=applied 7:1:0 1015:0:2",
        // The blocked Settlement streams stop the group before Payments reads pay_12.
        "e=applied 11:4:3",
        'e-blocked=[["payments.payment-pay_8",0],["payments.payment-pay_9",1],' +
          '["settlement.payout-review-hold-h4",1],["settlement.payout-review-hold-h5",0],' +
          '["settlement.payout-review-hold-h6",0]]',
        // Retrying a blocked stream on each member re-applies its fact, which still fails.
        "r-retry=still blocked",
        "r-retry=still blocked",
        "r-retry-none=already resolved",
        "r-retry-foreign=retry refused",
        "r-retry-incumbent=still-blocked",
        "r-retry-incumbent=still-blocked",
        // The native replay stops at the unported bind the incumbent applied on
        // handback; the incumbent at its blocked streams.
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'payments.payments-account-risk-source-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
