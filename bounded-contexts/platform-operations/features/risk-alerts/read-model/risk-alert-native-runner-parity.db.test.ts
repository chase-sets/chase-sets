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
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import { platformPolicySchemaSql } from "@chase-sets/platform-policy/schema";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as platformOperations } from "../../../index";
import { RISK_ALERT_THRESHOLD_LAUNCH_POLICY_VALUE } from "../domain/risk-alert-threshold-policy";
import { riskAlertsSchemaSql } from "./schema";

const name = "risk_alert_runner_parity";
const projection = "risk-alert-queue-projection";
const contexts = ["identity", "marketplace", "payments", "platform-operations"] as const;
const keys = [
  projection + ":identity:v1",
  projection + ":marketplace:v2",
  projection + ":payments:v1",
  projection + ":platform-operations:v1",
] as const;
const leaseName = "projection-group:platform-operations." + projection;
// Each source's facts live in their own schema, read by their own role.
const roles = [
  "risk_identity_reader",
  "risk_marketplace_reader",
  "risk_payments_reader",
  "risk_operations_reader",
  "risk_target_writer",
  "risk_lease_writer",
] as const;
const schemas = [
  "risk_identity_events",
  "risk_marketplace_events",
  "risk_payments_events",
  "risk_operations_events",
  "risk_native",
  "risk_control",
  "risk_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.RISK_ALERT_RUNNER_URL,
    marker = process.env.RISK_ALERT_RUNNER_MARKER,
    binary = process.env.RISK_ALERT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.RISK_ALERT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/risk_alert_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/risk_alert_runner_parity$/u.test(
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
    throw new Error("invalid risk alert runner fixture");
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
          [name, "risk-alert-runner-parity:" + marker, roles, major],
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
  const pools = schemas.map((schema) => schemaPool(raw, schema));
  const [native, control, inc, otherControl] = pools.slice(contexts.length) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  const sources = Object.fromEntries(contexts.map((source, i) => [source, pools[i]!])) as Sources;
  for (const [i, source] of contexts.entries()) {
    await sources[source].query(composeModuleSchemaSql({ schemaSql: "" }));
    // Positions do not overlap, so each checkpoint names the source its member read.
    if (i > 0)
      await sources[source].query(
        `ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH ${String(i * 1000 + 1)}`,
      );
    await sources[source].query(
      `GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${roles[i]!}`,
    );
  }
  // The risk alert tables and the threshold policy's documents.
  for (const target of [native, inc])
    await target.query(composeModuleSchemaSql({ schemaSql: riskAlertsSchemaSql + platformPolicySchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // A pass inserts and updates its sources and alerts and reads the threshold policy; replay-only recovery
  // truncates nothing.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON platform_operations_risk_alert_account_sources,platform_operations_risk_alert_velocity_sources,platform_operations_risk_alert_queue_pages TO risk_target_writer;
        GRANT SELECT ON platform_policy_documents TO risk_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO risk_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO risk_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO risk_lease_writer",
  );
  return { sources, native, control, inc, otherControl, passwords };
}

type Sources = Record<(typeof contexts)[number], PgTransactionalPool>;
// The worker builds the four subscriptions from Platform Operations' manifest; each reads its source from its own schema
// here so the native side can hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const matches = platformOperations.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(contexts);
  const runners = matches.map((s) =>
    createSubscriptionRunner("platform-operations", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const groups = (platformOperations.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "platform-operations",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...platformOperations,
          eventSubscriptions: platformOperations.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the risk alert lease");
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
// Every column of the three tables, times as the server renders them.
async function rows(db: PgQueryable) {
  return {
    accounts: (
      await db.query(
        `SELECT account_id,account_created_at::text AS account_created_at,updated_at::text AS updated_at
          FROM platform_operations_risk_alert_account_sources ORDER BY account_id`,
      )
    ).rows,
    sources: (
      await db.query(
        `SELECT source_kind,source_id,account_id,occurred_at::text AS occurred_at,amount_cents::text AS amount_cents,
          amount_currency_code,source_stream_version,reviewer_account_id,
          reviewer_account_created_at::text AS reviewer_account_created_at,updated_at::text AS updated_at
          FROM platform_operations_risk_alert_velocity_sources ORDER BY source_kind,source_id,account_id`,
      )
    ).rows,
    alerts: (
      await db.query<{ alert_id: string; account_id: string; alert_kind: string; status: string; evidence: string }>(
        `SELECT alert_id,account_id,alert_kind,status,severity,manual_payout_review_candidate,evidence::text AS evidence,
          threshold::text AS threshold,first_triggered_at::text AS first_triggered_at,
          last_triggered_at::text AS last_triggered_at,last_action,last_action_at::text AS last_action_at,
          last_action_note,last_action_by_user_id,updated_at::text AS updated_at
          FROM platform_operations_risk_alert_queue_pages ORDER BY account_id,alert_kind`,
      )
    ).rows,
  };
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
  const dir = await mkdtemp(join(tmpdir(), "risk-alert-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = roles.map((role, i) => {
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
      const [identity, marketplace, payments, operations, target, control] = urls;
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
          JSON.stringify({
            identity,
            marketplace,
            payments,
            operations,
            target,
            control,
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("risk alert runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 96) throw new Error("invalid runner receipt");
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
  "replays the four stored subscriptions of the risk alert group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing risk alert fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl, sources } = fixture;
      const context = {
        tenantId: "tnt_risk_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const append = async (source: keyof Sources, streamId: string, eventType: string, payload: JsonObject) => {
        await createPostgresEventStore({ pool: sources[source] }).appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
      };
      // The windows end at each fact's recorded time, so its own times are set back from now.
      const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
      const account = (accountId: JsonValue, createdAt?: string | null) =>
        append("identity", "identity.account-" + String(accountId), "identity.account.created", {
          accountId,
          ...(createdAt === undefined ? {} : { createdAt }),
        });
      const listing = (listingId: JsonValue, accountId: string, more: JsonObject = {}) =>
        append("marketplace", "marketplace.listing-" + String(listingId), "marketplace.listing.created", {
          listingId,
          accountId,
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          ...more,
        });
      const review = (reviewId: string, author: string | null, subject: string, submittedAt = ago(0.1)) =>
        append("marketplace", "marketplace.review-" + reviewId, "marketplace.review.submitted", {
          reviewId,
          ...(author === null ? {} : { authorAccountId: author }),
          subjectAccountId: subject,
          submittedAt,
        });
      const payment = (paymentId: string, buyer: string, more: JsonObject = {}) =>
        append("payments", "payments.payment-" + paymentId, "payments.payment-created", {
          paymentId,
          buyerAccountId: buyer,
          amount: "20.00",
          ...more,
        });
      const dispute = (paymentId: string, more: JsonObject) =>
        append("payments", "payments.payment-" + paymentId, "payments.payment-disputed", { paymentId, ...more });
      const act = (alertId: string, action: JsonValue, more: JsonObject = {}) =>
        append(
          "platform-operations",
          "platform-operations.risk-alert-" + alertId,
          "platform-operations.risk-alert.action-recorded",
          {
            alertId,
            action,
            note: "seen",
            operatorUserId: "usr_op",
            recordedAt: "2026-12-04T05:06:07.000Z",
            ...more,
          },
        );
      const sellers = (...accounts: JsonValue[]) => ({
        sellerPayouts: accounts.map((sellerAccountId, i) => ({ orderId: "ord_" + String(i), sellerAccountId })),
      });
      const thresholds = RISK_ALERT_THRESHOLD_LAUNCH_POLICY_VALUE;
      async function policy(id: string, value: unknown, from: string, until: string | null = null) {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at)
             VALUES ($1,'platform-operations.risk-alert-thresholds','platform-operations','fixture','active',$2::jsonb,$3,$4,now(),now())`,
            [id, JSON.stringify(value), from, until],
          );
      }
      async function retire(...ids: string[]) {
        for (const db of [native, inc])
          await db.query("UPDATE platform_policy_documents SET status='retired' WHERE document_id=ANY($1::text[])", [
            ids,
          ]);
      }
      const ts = (db = inc, c = otherControl, owner = "risk-alert-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "risk-alert-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const raised = async (...accounts: string[]) =>
        (await rows(native)).alerts
          .filter((alert) => accounts.length === 0 || accounts.includes(alert.account_id))
          .map((alert) => `${alert.account_id}:${alert.alert_kind}:${alert.status}`);
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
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
        await leased(otherControl, "risk-alert-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Accounts of every age the alerts compare, one without a time and one whose time is no JavaScript date.
        await account("acc_new", ago(1.25));
        await account("acc_mid", ago(10));
        await account("acc_old", ago(400));
        await account("acc_undated");
        await account("acc_null", null);
        await account("acc_infinite", "infinity");
        await account("acc_future", ago(-2));
        await account("acc.é😀", ago(2));
        for (let i = 0; i < 3; i++) await account("acc_author" + String(i), ago(i + 1.123456));
        // Listing values at and under the threshold, in other currencies, an absent amount and a second version of one
        // listing.
        await listing("lst_1", "acc_new", { priceAmount: "2499.99" });
        await listing("lst_2", "acc_new", { priceAmount: " 9000 ", priceCurrencyCode: "EUR" });
        await listing("lst_3", "acc_new", { priceAmount: "0.01", priceCurrencyCode: " usd " });
        await listing("lst_4", "acc_mid", { priceAmount: "9999999999.99" });
        await listing("lst_4", "acc_mid", { priceAmount: "2500.5" });
        for (const id of ["acc_old", "acc_undated", "acc_null", "acc_infinite", "acc_future", "acc.é😀", "acc_absent"])
          await listing("lst_" + id, id, { priceAmount: "3000", priceCurrencyCode: "USD" });
        await listing("lst_5", "acc_new", { priceAmount: null, priceCurrencyCode: 840 });
        // Five reviews of one seller by young authors, one of them unnamed and one not yet an account.
        for (let i = 0; i < 3; i++) await review("rev_" + String(i), "acc_author" + String(i), "acc_reviewed");
        await review("rev_3", null, "acc_reviewed");
        await review("rev_4", "acc_late", "acc_reviewed");
        await review("rev_5", "acc_old", "acc_reviewed", ago(3));
        for (let i = 0; i < 4; i++) await review("rev_l" + String(i), "acc_late", "acc_later");
        // Spending at the threshold, payouts in every shape and disputes by count and by rate.
        await payment("pay_1", "acc_new", { amount: "1999.99", ...sellers("acc_s1", "acc_s1", "acc_s2") });
        await payment("pay_2", "acc_new", { amount: "0.01", createdAt: ago(0.5) });
        await payment("pay_3", "acc_mid", { amount: "5000", createdAt: null, sellerPayouts: "none" });
        await payment("pay_4", "acc_future", { amount: "2000", ...sellers(7, true, 0, "", null, false) });
        await payment("pay_5", "acc_new", {
          amount: null,
          createdAt: ago(40),
          sellerPayouts: [
            null,
            "x",
            ["y"],
            {},
            { sellerAccountId: "acc_s2" },
            { orderId: 2.5, sellerAccountId: "acc_s3" },
          ],
        });
        await dispute("pay_1", { providerDisputeId: "dp_1", disputedAt: ago(1), ...sellers("acc_s1", "acc_s1") });
        await dispute("pay_4", { providerDisputeId: null, ...sellers("acc_s2") });
        await dispute("pay_5", { disputedAt: ago(35), ...sellers("acc_s3") });
        await dispute("pay_5", { disputedAt: ago(1) });
        // Actions on two of those alerts, an unknown action, one that is not a string and an unknown alert.
        await act("risk_acc_s1_chargeback-velocity", "request-manual-payout-review");
        await act("risk_acc_new_new-seller-listing-velocity", "acknowledge", { note: null, operatorUserId: null });
        await act("risk_acc_mid_new-seller-listing-velocity", "dismiss");
        await act("risk_acc_mid_new-seller-listing-velocity", ["acknowledge"]);
        await act("risk_acc_none_review-velocity", "acknowledge");
        note("a", await probe());
        await ts();
        await parity();
        expect(await raised()).toEqual([
          "acc.é😀:new-seller-listing-velocity:needs-review",
          "acc_future:new-seller-listing-velocity:needs-review",
          "acc_future:young-buyer-spend-velocity:needs-review",
          "acc_mid:new-seller-listing-velocity:needs-review",
          "acc_new:new-seller-listing-velocity:acknowledged",
          "acc_new:young-buyer-spend-velocity:needs-review",
          "acc_null:new-seller-listing-velocity:needs-review",
          "acc_reviewed:review-velocity:needs-review",
          "acc_s1:chargeback-velocity:manual-payout-review-requested",
          "acc_s2:chargeback-velocity:needs-review",
          "acc_undated:new-seller-listing-velocity:needs-review",
        ]);
        // `.`, `é` and both UTF-16 units of the emoji are replaced.
        expect((await rows(native)).alerts[0]!.alert_id).toBe("risk_acc_____new-seller-listing-velocity");
        console.info("a: every alert kind, currency, age, payout shape and action");

        // An author's account after their reviews ages those reviews and recounts the seller; the fifth review and a
        // new listing re-raise; an acknowledged alert needs review again while a requested payout review stays.
        await account("acc_late", ago(2));
        await account("acc_late", ago(1));
        await review("rev_l4", "acc_late", "acc_later");
        await listing("lst_6", "acc_new");
        await dispute("pay_1", { providerDisputeId: "dp_2", ...sellers("acc_s1") });
        note("a2", await probe());
        await ts();
        await parity();
        expect(await raised("acc_later", "acc_new", "acc_s1")).toEqual([
          "acc_later:review-velocity:needs-review",
          "acc_new:new-seller-listing-velocity:needs-review",
          "acc_new:young-buyer-spend-velocity:needs-review",
          "acc_s1:chargeback-velocity:manual-payout-review-requested",
        ]);
        console.info("a2: a late author, re-raised and held alerts");

        // The active threshold policy: a revision whose window has passed and one still ahead are not used, and one the
        // incumbent refuses falls back to the compiled default.
        const strict = {
          ...thresholds,
          chargebackMinCount: 1,
          newSellerAgeDays: 180,
          newSellerListingValue24hCents: 0,
          newSellerListingValueCurrencyCode: "eur",
          review24hCount: 1,
          medianReviewerAgeDays: 180,
          youngBuyerAgeDays: 180,
          youngBuyerSpendWindowHours: 168,
          youngBuyerSpend24hCents: null,
        };
        await policy("pol_strict", strict, ago(1));
        await policy("pol_past", thresholds, ago(0.9), ago(0.8));
        await policy("pol_ahead", thresholds, ago(-1));
        await account("acc_p", ago(100));
        await listing("lst_p", "acc_p", { priceCurrencyCode: "EUR" });
        await review("rev_p", "acc_mid", "acc_p");
        await payment("pay_p", "acc_p", sellers("acc_p"));
        await dispute("pay_p", sellers("acc_p"));
        note("p", await probe());
        await ts();
        await parity();
        expect(await raised("acc_p")).toHaveLength(4);
        await retire("pol_strict", "pol_past", "pol_ahead");
        for (const [i, refused] of [
          { ...strict, extra: 1 },
          { ...strict, chargebackMinCount: 0 },
          { ...strict, newSellerListingValueCurrencyCode: "EURO" },
          [strict],
        ].entries()) {
          await policy("pol_bad" + String(i), refused, ago(1));
          await account("acc_bad" + String(i), ago(100));
          await listing("lst_bad" + String(i), "acc_bad" + String(i), { priceCurrencyCode: "EUR" });
          note("p-refused", await probe());
          await ts();
          await parity();
          expect(await raised("acc_bad" + String(i))).toEqual([]);
          await retire("pol_bad" + String(i));
        }
        console.info("p: the active threshold policy, and the default for one the incumbent refuses");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await account("acc_h", ago(1));
        await listing("lst_h", "acc_h", { priceAmount: "3000.00" });
        await payment("pay_h", "acc_h", { amount: "3000.00" });
        await act("risk_acc_mid_new-seller-listing-velocity", "acknowledge");
        note("b-incumbent", String((await ts(native, control, "risk-alert-incumbent")).processed));
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(keys.map(() => "risk-alert-incumbent"));
        await account("acc_h2", ago(1));
        await listing("lst_h2", "acc_h2", { priceAmount: "3000.00" });
        await payment("pay_h2", "acc_h2", { amount: "3000.00" });
        await act("risk_acc_h_young-buyer-spend-velocity", "acknowledge");
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(keys.map(() => "risk-alert-native"));
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // Coercions this port does not do stall the member without writing: a threshold written as a string, and an
        // array the incumbent binds as a PostgreSQL array literal.
        await policy("pol_text", { ...strict, chargebackLookbackDays: "30" }, ago(1));
        await listing("lst_s", "acc_s");
        const before = await rows(native);
        note("s-policy", await probe());
        expect(await rows(native)).toEqual(before);
        await retire("pol_text");
        note("s-policy-retired", await probe());
        await ts();
        await parity();
        await listing(["lst_t"], "acc_s");
        const held = await rows(native);
        note("s-array", await probe());
        expect(await rows(native)).toEqual(held);
        note("s-handback", String((await ts(native, control, "risk-alert-incumbent")).processed));
        await ts();
        await parity();
        note("s-after", await probe());
        console.info("s: unported coercions stall until the incumbent takes the group back");

        // A lost recovery marker on one member makes the native step reset the whole group and replay its four
        // subscriptions to the incumbent's rows, then settle revision 1, as the incumbent's own sync does. The array
        // fact stalls that replay, so its stream is dropped from the fixture first.
        await sources.marketplace.query("DELETE FROM event_store_events WHERE stream_id=$1", [
          "marketplace.listing-lst_t",
        ]);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker resets and replays the whole group to the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it, as the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "risk-alert-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays the four subscriptions");

        // Platform Operations, the last member: an action time that is not a time on an alert it matches is rejected by
        // PostgreSQL on both, and a later fact on that stream is deferred.
        await act("risk_acc_s2_chargeback-velocity", "acknowledge", { recordedAt: "not a time" });
        await act("risk_acc_s2_chargeback-velocity", "acknowledge");
        note("c", await probe());
        await ts();
        await parity();
        console.info("c: Platform Operations' rejection quarantines the same stream");

        // Marketplace, an earlier member: an amount the handler refuses, a listing without an id and a review without a
        // time each block their stream, and the blocked streams halt the later members on both.
        await listing("lst_e1", "acc_e", { priceAmount: "1.234" });
        await listing("lst_e1", "acc_e");
        await listing("lst_e2", "acc_e", { listingId: null });
        await append("marketplace", "marketplace.review-rev_e", "marketplace.review.submitted", {
          reviewId: "rev_e",
          subjectAccountId: "acc_e",
        });
        await listing("lst_e3", "acc_e", { priceAmount: 12 });
        await listing("lst_e4", "acc_e");
        await payment("pay_e", "acc_e");
        note("e", await probe());
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        console.info("e: Marketplace's rejections quarantine their streams and halt the later members");

        // An operator's retry of a blocked stream of each member re-applies the same fact, which still fails; retry
        // counts match. A stream with nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["marketplace.listing-lst_e1", keys[1]],
          ["platform-operations.risk-alert-risk_acc_s2_chargeback-velocity", keys[3]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: "marketplace.listing-lst_e4", checkpoint: keys[1] }));
        note(
          "r-retry-foreign",
          await probe({ retry: "marketplace.listing-lst_e1", checkpoint: "other:marketplace:v2" }),
        );
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "risk-alert-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, and neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        await parity();
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// Each member's receipt is checkpoint:processed:blocked in member order; their positions start at 1, 1001, 2001 and
// 3001, so each checkpoint shows the source its member read.
const RECEIPTS = [
  "empty=applied 0:0:0 0:0:0 0:0:0 0:0:0",
  "a=applied 11:11:0 1023:23:0 2009:9:0 3005:5:0",
  "a2=applied 13:2:0 1025:2:0 2010:1:0 3005:0:0",
  "p=applied 14:1:0 1027:2:0 2012:2:0 3005:0:0",
  "p-refused=applied 15:1:0 1028:1:0 2012:0:0 3005:0:0",
  "p-refused=applied 16:1:0 1029:1:0 2012:0:0 3005:0:0",
  "p-refused=applied 17:1:0 1030:1:0 2012:0:0 3005:0:0",
  "p-refused=applied 18:1:0 1031:1:0 2012:0:0 3005:0:0",
  "b-incumbent=4",
  "b-native=applied 20:1:0 1033:1:0 2014:1:0 3007:1:0",
  "s-policy=page refused",
  "s-policy-retired=applied 20:0:0 1034:1:0 2014:0:0 3007:0:0",
  "s-array=page refused",
  "s-handback=1",
  "s-after=applied 20:0:0 1035:0:0 2014:0:0 3007:0:0",
  "f-steps=reset,completed 20:20:0 1035:34:0 2014:14:0 3007:7:0",
  "f-incumbent=completed",
  "f-current=current",
  "f-after=applied 20:0:0 1035:0:0 2014:0:0 3007:0:0",
  "g-steps=reset,completed 20:20:0 1035:34:0 2014:14:0 3007:7:0",
  "g-after=applied 20:0:0 1035:0:0 2014:0:0 3007:0:0",
  "c=applied 20:0:0 1035:0:0 2014:0:0 3009:2:1",
  "e=applied 20:0:0 1041:6:4",
  'e-blocked=[["marketplace.listing-lst_e1",1],["marketplace.listing-lst_e2",0],["marketplace.listing-lst_e3",0],["marketplace.review-rev_e",0],["platform-operations.risk-alert-risk_acc_s2_chargeback-velocity",1]]',
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry-none=already resolved",
  "r-retry-foreign=retry refused",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  "h-steps=reset,recovery stalled",
  "h-incumbent=Projection group 'platform-operations.risk-alert-queue-projection' cannot complete rebuild with blocked streams.",
];
