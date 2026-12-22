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
import { module as customerFeedback } from "../../../index";

const name = "customer_feedback_csat_outcome_fact_runner_parity";
const projection = "customer-feedback-csat-outcome-fact-projection";
const contexts = [
  "auth",
  "identity",
  "discovery",
  "fulfillment",
  "payments",
  "settlement",
  "platform-operations",
  "marketplace",
  "inventory",
] as const;
type Source = (typeof contexts)[number];
const keyOf = (source: Source) => projection + ":" + source + ":v1";
const keys = contexts.map(keyOf);
const leaseName = "projection-group:customer-feedback." + projection;
const underscored = contexts.map((source) => source.replaceAll("-", "_"));
// Each source's facts live in their own schema, read by their own role.
const roles = [
  ...underscored.map((source) => "outcome_" + source + "_reader"),
  "outcome_target_writer",
  "outcome_lease_writer",
];
const schemas = [
  ...underscored.map((source) => "outcome_" + source + "_events"),
  "outcome_native",
  "outcome_control",
  "outcome_incumbent",
  "incumbent_control",
];
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.CSAT_OUTCOME_FACT_RUNNER_URL,
    marker = process.env.CSAT_OUTCOME_FACT_RUNNER_MARKER,
    binary = process.env.CSAT_OUTCOME_FACT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CSAT_OUTCOME_FACT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/customer_feedback_csat_outcome_fact_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/customer_feedback_csat_outcome_fact_runner_parity$/u.test(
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
    throw new Error("invalid csat outcome fact runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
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
          [name, "customer-feedback-csat-outcome-fact-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc])
    await target.query(composeModuleSchemaSql({ schemaSql: customerFeedback.schemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // A pass only inserts into its one table; the reset truncates it.
  await native.query(`GRANT SELECT,INSERT,TRUNCATE ON customer_feedback_csat_outcome_facts TO outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO outcome_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO outcome_lease_writer",
  );
  return { sources, native, control, inc, otherControl, passwords };
}

type Sources = Record<Source, PgTransactionalPool>;
// The worker builds the nine subscriptions from Customer Feedback's manifest; each reads its source from its own schema
// here so the native side can hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = customerFeedback.createServices(createProjectionAwarePool(target), {});
  const matches = customerFeedback.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(contexts);
  const runners = matches.map((s) =>
    createSubscriptionRunner("customer-feedback", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const groups = (customerFeedback.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "customer-feedback",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...customerFeedback,
          eventSubscriptions: customerFeedback.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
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
  if (!result.acquired) throw new Error("incumbent could not acquire the csat outcome fact lease");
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
async function facts(db: PgQueryable) {
  const { rows } = await db.query<{ row: Record<string, unknown> }>(
    "SELECT to_jsonb(f) AS row FROM customer_feedback_csat_outcome_facts f ORDER BY idempotency_key",
  );
  return rows.map(({ row }) => row);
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
  const dir = await mkdtemp(join(tmpdir(), "csat-outcome-fact-runner-"));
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
      const endpoints = Object.fromEntries([...underscored, "target", "control"].map((key, i) => [key, urls[i]]));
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
          if (result.length > 256) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({
            ...endpoints,
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("csat outcome fact runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 224) throw new Error("invalid runner receipt");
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
  "replays the nine stored subscriptions of the CSAT outcome fact group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing csat outcome fact fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl, sources } = fixture;
      // Each source's events carry their own audit: the actor and one account come from it.
      const append = async (source: Source, streamId: string, eventType: string, payload: Record<string, unknown>) => {
        const context = {
          tenantId: "tnt_outcome_fixture",
          audit: { performedByUserId: "usr_" + source, forAccountId: "acc_" + source },
        } as EventStoreContext;
        await createPostgresEventStore({ pool: sources[source] }).appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload: payload as JsonObject }],
        });
        return streamId;
      };
      const AT = "2026-11-30T12:00:00.000Z";
      const LATER = "2026-12-01T12:00:00.000Z";
      const session = (id: string, more: Record<string, unknown> = {}) =>
        append("auth", "auth.session-" + id, "auth.session.started", {
          sessionId: id,
          accountId: "acc_1",
          authenticationMethod: "password",
          ...more,
        });
      const onboarded = (id: string, more: Record<string, unknown>) =>
        append("identity", "identity.user-" + id, "identity.onboarding.completed", {
          accountId: "acc_" + id,
          userId: "usr_" + id,
          onboardingPath: "guest-account",
          ...more,
        });
      const payout = (id: string, more: Record<string, unknown> = {}) =>
        append("settlement", "settlement.payout-" + id, "settlement.payout.completed", {
          payoutId: id,
          accountId: "acc_1",
          completedAt: AT,
          ...more,
        });
      const captured = (id: string, more: Record<string, unknown> = {}) =>
        append("payments", "payments.payment-" + id, "payments.payment-captured", {
          paymentId: id,
          buyerAccountId: "acc_1",
          capturedAt: AT,
          ...more,
        });
      const resolved = (id: string, more: Record<string, unknown> = {}) =>
        append("platform-operations", "support.support-request-" + id, "support.support-request.resolved", {
          supportRequestId: id,
          buyerAccountId: "acc_1",
          flowType: "order-issue",
          resolution: { resolvedAt: AT },
          ...more,
        });
      const listed = (id: string, more: Record<string, unknown>) =>
        append("marketplace", "marketplace.listing-" + id, "marketplace.listing.published", more);
      const legacy = (id: string, more: Record<string, unknown> = {}) =>
        listed(id, {
          listingId: "",
          csatOutcomeFact: {
            outcomeCode: "listing.published",
            sourceContext: "marketplace",
            subjectAccountId: "acc_legacy",
            subjectKind: "seller",
            subject: { entityType: "listing", entityId: "lst_" + id },
            outcomeOccurredAt: AT,
            idempotencyKey: "legacy:" + id,
            ...more,
          },
        });
      const item = (id: string, type: "created" | "adjusted", more: Record<string, unknown> = {}) =>
        append("inventory", "inventory.item-" + id, "inventory.item." + type, {
          itemId: id,
          accountId: "acc_1",
          ...more,
        });
      const ts = (db = inc, c = otherControl, owner = "outcome-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "outcome-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await facts(native)).toEqual(await facts(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const factRow = async (id: string) => (await facts(native)).find((row) => row.idempotency_key === id);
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
      const incumbentSync = async (db = inc, c = otherControl) => {
        let settled = "completed";
        await leased(c, "outcome-incumbent", (ctx) => syncProjectionGroup(incumbent(db, sources), ctx)).catch(
          (error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          },
        );
        return settled;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Every outcome, and the members JavaScript reads loosely: a missing method, numbers and booleans as text, an
        // unnamed key, and an invitation the guest path still names.
        await session("ses_1");
        await session("ses_2", { authenticationMethod: undefined });
        await session("ses_3", { sessionId: 1e21, accountId: true, authenticationMethod: 0.1 });
        await append("identity", "identity.account-1", "identity.registration.completed", { accountId: "acc_1" });
        await onboarded("guest", {});
        await onboarded("invited", { onboardingPath: "invitation", invitationId: "ivt_1" });
        await onboarded("named", { invitationId: "ivt_2" });
        await onboarded("uninvited", { onboardingPath: "invitation", invitationId: null });
        await append("discovery", "discovery.search-1", "discovery.search-session.started", {
          sessionId: "ses_1",
          accountId: "acc_1",
        });
        await append("fulfillment", "fulfillment.shipment-1", "fulfillment.shipment.delivered", {
          orderId: "ord_1",
          buyerAccountId: "acc_1",
          deliveredAt: "2026-11-30 12:00:00.123456+05:30",
        });
        await captured("pay_none");
        await captured("pay_null", { sourceContext: null });
        await captured("pay_recovery", { sourceContext: "checkout-recovery" });
        await captured("pay_other", { sourceContext: ["checkout-recovery"] });
        await payout("po_1");
        await resolved("sr_1");
        await resolved("sr_return", { flowType: "return-request" });
        await listed("own", { listingId: "lst_own", sellerAccountId: "acc_1", publishedAt: AT });
        await append("marketplace", "marketplace.offer-1", "marketplace.offer.accepted", {
          offerId: "off_1",
          sellerAccountId: "acc_1",
          acceptedAt: AT,
        });
        await append("marketplace", "marketplace.review-1", "marketplace.review.submitted", {
          reviewId: "rev_1",
          authorAccountId: "acc_1",
          authorRole: "buyer",
          submittedAt: AT,
        });
        await item("inv_1", "created", { reasonCode: "ignored" });
        await item("inv_1", "adjusted", { reasonCode: "intake" });
        await item("inv_1", "adjusted");
        note("a", await probe());
        await ts();
        await parity();
        // The actor is each event's own, and only an adjustment takes its account from the audit too.
        expect(await factRow("auth:authentication:1e+21")).toMatchObject({
          subject_account_id: "true",
          authentication_method: "0.1",
          performed_by_user_id: "usr_auth",
        });
        expect(await factRow("identity:onboarding:invitation:null:usr_uninvited")).toMatchObject({
          subject_entity_type: "invitation",
          subject_entity_id: "acc_uninvited",
        });
        expect(await factRow("payment:pay_other:checkout.completed")).toMatchObject({ source_context: "checkout" });
        expect((await facts(native)).filter((row) => row.source_context === "inventory")).toMatchObject(
          expect.arrayContaining([
            expect.objectContaining({ subject_account_id: "acc_inventory", reason_code: "intake" }),
            expect.objectContaining({ subject_account_id: "acc_1", reason_code: null }),
          ]),
        );
        console.info("a: every outcome with its own audit");

        // A listing without its own members is written from an embedded legacy fact only when each checked member holds.
        await legacy("sound");
        await legacy("spaced", { idempotencyKey: " legacy:spaced ", subjectAccountId: "\u00a0acc_spaced" });
        await legacy("offset", { outcomeOccurredAt: "2026-11-30T12:00:00.5+05:30" });
        const unsound: [string, Record<string, unknown>][] = [
          ["code", { outcomeCode: "listing.sold" }],
          ["source", { sourceContext: "checkout" }],
          ["kind", { subjectKind: "buyer" }],
          ["account", { subjectAccountId: " \ufeff" }],
          ["subject", { subject: { entityType: "offer", entityId: "lst_x" } }],
          ["entity", { subject: { entityType: "listing", entityId: 7 } }],
          ["key", { idempotencyKey: "" }],
          ["blank-time", { outcomeOccurredAt: "" }],
          ["number-time", { outcomeOccurredAt: 1796119200000 }],
        ];
        for (const [id, more] of unsound) await legacy(id, more);
        await listed("bare", { listingId: "lst_bare", sellerAccountId: "", publishedAt: AT, csatOutcomeFact: [] });
        // A key already stored keeps its first row, from whichever stream.
        await payout("po_1", { accountId: "acc_other", completedAt: LATER });
        await legacy("again", { idempotencyKey: "legacy:sound", subjectAccountId: "acc_other" });
        note("l", await probe());
        await ts();
        await parity();
        expect(await factRow("settlement:payout.completed:po_1")).toMatchObject({ subject_account_id: "acc_1" });
        expect(
          (await facts(native))
            .map((row) => String(row.idempotency_key))
            .filter((id) => id.includes("legacy"))
            .sort(),
        ).toEqual([" legacy:spaced ", "legacy:offset", "legacy:sound"]);
        console.info("l: legacy listings and repeated keys");

        // Hand the group's leased checkpoints to the incumbent on the native target and back. A pass takes over the
        // checkpoints of the members it applied facts for.
        const heldByIncumbent = async () =>
          (await checkpoints(native)).filter((c) => c.owner === "outcome-incumbent").map((c) => c.checkpoint_key);
        await session("ses_hand");
        await item("inv_hand", "adjusted");
        note("b-incumbent", String((await ts(native, control, "outcome-incumbent")).processed));
        await ts();
        expect(await heldByIncumbent()).toEqual([keyOf("auth"), keyOf("inventory")]);
        await session("ses_back");
        await item("inv_back", "adjusted");
        await payout("po_back");
        note("b-native", await probe());
        expect(await heldByIncumbent()).toEqual([]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member truncates the table and replays all nine subscriptions, as the incumbent's
        // own sync does. A stray row shows the truncate ran.
        const settled = await facts(native);
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keyOf("inventory")]);
          await db.query(
            `INSERT INTO customer_feedback_csat_outcome_facts VALUES ('stray','c','s','a','k','t','e',now(),'evt','usr')`,
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await facts(native)).toEqual(settled);
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        // An operator's rebuild truncates even a current group and replays it.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "outcome-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await facts(native)).toEqual(settled);
        expect(await generation(native)).toEqual(await generation(inc));
        // A foreign key from a table outside the group refuses the native truncate and leaves everything as it was.
        await native.query(
          "CREATE TABLE outcome_dependent (k text REFERENCES customer_feedback_csat_outcome_facts (idempotency_key))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await facts(native)).toEqual(settled);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE outcome_dependent");
        note("h-after", await probe());
        console.info("f, g, h: a lost marker, an operator's rebuild and a refused truncate");

        // What this port does not evaluate stalls its member without writing, and the incumbent applies it on handback.
        const stalls: [string, () => Promise<string>][] = [
          ["array", () => payout("po_array", { payoutId: ["a", 1] })],
          ["object", () => item("inv_object", "adjusted", { reasonCode: { k: 1 } })],
          ["time", () => legacy("spoken", { outcomeOccurredAt: "Dec 1, 2026" })],
        ];
        for (const [tag, stall] of stalls) {
          const before = await facts(native);
          await stall();
          note("s-" + tag, await probe());
          expect(await facts(native)).toEqual(before);
          note("s-handback", String((await ts(native, control, "outcome-incumbent")).processed));
          await ts();
          await parity();
          expect(await facts(native)).toHaveLength(before.length + 1);
          note("s-after", await probe());
        }
        console.info("s: unevaluated values stall until the incumbent takes the group back");

        // The last member's missing account is refused by PostgreSQL; a later fact on the stream is deferred.
        await item("inv_blocked", "created", { accountId: null });
        await item("inv_blocked", "adjusted");
        await item("inv_fine", "created");
        note("p", await probe());
        await ts();
        await parity();
        // A member before it: a missing resolution throws, a resolution without a time and an unreadable time are
        // refused. Marketplace and Inventory, after it, halt on both sides.
        await resolved("sr_missing", { resolution: null });
        await resolved("sr_timeless", { resolution: "done" });
        await resolved("sr_time", { resolution: { resolvedAt: "2026-13-01" } });
        await legacy("halted");
        note("q", await probe());
        await ts();
        await parity();
        // The first member's blocked stream halts all the others.
        await session("ses_blocked", { accountId: null });
        await payout("po_halted");
        note("o", await probe());
        await ts();
        await parity();
        note(
          "o-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        console.info("p, q, o: each member's refusals quarantine the same streams and halt the later ones");

        // An operator's retry of a blocked stream re-applies the same fact, which still fails; retry counts match. A stream
        // with nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["auth.session-ses_blocked", keyOf("auth")],
          ["support.support-request-sr_missing", keyOf("platform-operations")],
          ["inventory.item-inv_blocked", keyOf("inventory")],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: "auth.session-ses_1", checkpoint: keyOf("auth") }));
        note("r-retry-foreign", await probe({ retry: "auth.session-ses_1", checkpoint: "other:auth:v1" }));
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "outcome-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with a blocked first member: both truncate and replay the group, and neither completes the
        // rebuild. The native replay goes on past the blocked stream, then meets Settlement's stored array again and
        // stalls there, so the incumbent takes the rebuild over.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keyOf("auth")]);
        note("e-steps", await recoverUntilSettled(probe));
        const replayed = new Set((await facts(native)).map((row) => row.source_context));
        expect([...replayed].sort()).toEqual([
          "auth",
          "checkout",
          "discovery",
          "fulfillment",
          "identity",
          "settlement",
        ]);
        expect(await factRow("settlement:payout.completed:po_back")).toBeDefined();
        note("e-handback", await incumbentSync(native, control));
        note("e-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        await parity();
        console.info("e: a stalled native rebuild is finished by the incumbent, as far as blocked streams allow");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// Each member's receipt is checkpoint:processed:blocked in member order. Positions start at 1, 1001, 2001 and so on, so
// each checkpoint shows the source its member read.
const RECEIPTS = ["empty=applied 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0",
        "a=applied 3:3:0 1005:5:0 2001:1:0 3001:1:0 4004:4:0 5001:1:0 6002:2:0 7003:3:0 8003:3:0",
        "l=applied 3:0:0 1005:0:0 2001:0:0 3001:0:0 4004:0:0 5002:1:0 6002:0:0 7017:14:0 8003:0:0",
        "b-incumbent=2",
        "b-native=applied 5:1:0 1005:0:0 2001:0:0 3001:0:0 4004:0:0 5003:1:0 6002:0:0 7017:0:0 8005:1:0",
        "f-steps=reset,completed 5:5:0 1005:5:0 2001:1:0 3001:1:0 4004:4:0 5003:3:0 6002:2:0 7017:17:0 8005:5:0",
        "f-incumbent=completed",
        "f-current=current",
        "g-steps=reset,completed 5:5:0 1005:5:0 2001:1:0 3001:1:0 4004:4:0 5003:3:0 6002:2:0 7017:17:0 8005:5:0",
        "h-rebuild=recovery stalled",
        "h-after=applied 5:0:0 1005:0:0 2001:0:0 3001:0:0 4004:0:0 5003:0:0 6002:0:0 7017:0:0 8005:0:0",
        "s-array=page refused",
        "s-handback=1",
        "s-after=applied 5:0:0 1005:0:0 2001:0:0 3001:0:0 4004:0:0 5004:0:0 6002:0:0 7017:0:0 8005:0:0",
        "s-object=page refused",
        "s-handback=1",
        "s-after=applied 5:0:0 1005:0:0 2001:0:0 3001:0:0 4004:0:0 5004:0:0 6002:0:0 7017:0:0 8006:0:0",
        "s-time=page refused",
        "s-handback=1",
        "s-after=applied 5:0:0 1005:0:0 2001:0:0 3001:0:0 4004:0:0 5004:0:0 6002:0:0 7018:0:0 8006:0:0",
        "p=applied 5:0:0 1005:0:0 2001:0:0 3001:0:0 4004:0:0 5004:0:0 6002:0:0 7018:0:0 8009:3:1",
        "q=applied 5:0:0 1005:0:0 2001:0:0 3001:0:0 4004:0:0 5004:0:0 6005:3:3",
        "o=applied 6:1:1",
        "o-blocked=[[\"auth.session-ses_blocked\",0],[\"inventory.item-inv_blocked\",1],[\"support.support-request-sr_missing\",0],[\"support.support-request-sr_time\",0],[\"support.support-request-sr_timeless\",0]]",
        "r-retry=still blocked",
        "r-retry=still blocked",
        "r-retry=still blocked",
        "r-retry-none=already resolved",
        "r-retry-foreign=retry refused",
        "r-retry-incumbent=still-blocked",
        "r-retry-incumbent=still-blocked",
        "r-retry-incumbent=still-blocked",
        "e-steps=reset,recovery database error",
        "e-handback=Projection group 'customer-feedback.customer-feedback-csat-outcome-fact-projection' cannot complete rebuild with blocked streams.",
        "e-incumbent=Projection group 'customer-feedback.customer-feedback-csat-outcome-fact-projection' cannot complete rebuild with blocked streams."];
