import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  bootstrapContextDatabase,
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
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as settlement } from "../../../../index";

const name = "settlement_account_risk_runner_parity";
const projection = "settlement-account-risk-source-projection";
const contexts = ["identity", "marketplace", "payments", "settlement"] as const;
const keys = [
  projection + ":identity:v1",
  projection + ":marketplace:v3",
  projection + ":payments:v1",
  projection + ":settlement:v1",
] as const;
const leaseName = "projection-group:settlement." + projection;
// Each source's facts live in their own schema, read by their own role.
const roles = [
  "risk_identity_reader",
  "risk_marketplace_reader",
  "risk_payments_reader",
  "risk_settlement_reader",
  "risk_target_writer",
  "risk_lease_writer",
] as const;
const schemas = [
  "risk_identity_events",
  "risk_marketplace_events",
  "risk_payments_events",
  "risk_settlement_events",
  "risk_native",
  "risk_control",
  "risk_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.SETTLEMENT_ACCOUNT_RISK_RUNNER_URL,
    marker = process.env.SETTLEMENT_ACCOUNT_RISK_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_ACCOUNT_RISK_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_ACCOUNT_RISK_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_account_risk_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_account_risk_runner_parity$/u.test(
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
    throw new Error("invalid settlement account risk runner fixture");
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
          [name, "settlement-account-risk-runner-parity:" + marker, roles, major],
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
  // Settlement's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(settlement, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // A pass inserts and updates the group's four tables and reads which orders carry trust signals; replay-only
  // recovery truncates nothing.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON settlement_account_risk_sources,settlement_account_review_sources,settlement_account_instrument_risk_sources,settlement_account_address_risk_sources TO risk_target_writer;
        GRANT SELECT ON settlement_order_trust_signal_sources TO risk_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO risk_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO risk_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO risk_lease_writer",
  );
  return { sources, native, control, inc, otherControl, passwords };
}

type Sources = Record<(typeof contexts)[number], PgTransactionalPool>;
// The worker builds the four subscriptions from Settlement's manifest; each reads its source from its own schema
// here so the native side can hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = settlement.createServices(createProjectionAwarePool(target), {});
  const matches = settlement.buildSubscriptions!(services)
    .filter((s) => s.projectionName === projection)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  expect(matches.map((s) => s.sourceContextName)).toEqual(contexts);
  const runners = matches.map((s) =>
    createSubscriptionRunner("settlement", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const groups = (settlement.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "settlement",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...settlement,
          eventSubscriptions: settlement.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 3 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the settlement account risk lease");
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
// Every column of the group's four tables, as the server renders them.
async function rows(db: PgQueryable) {
  const all = async (table: string, key: string) =>
    (await db.query<{ row: JsonObject }>(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY ${key}`)).rows.map(
      (r) => r.row,
    );
  return {
    accounts: await all("settlement_account_risk_sources", "account_id"),
    reviews: await all("settlement_account_review_sources", "review_id"),
    instruments: await all("settlement_account_instrument_risk_sources", "account_id,instrument_id"),
    addresses: await all("settlement_account_address_risk_sources", "account_id,shipping_address_id"),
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
  const dir = await mkdtemp(join(tmpdir(), "settlement-risk-runner-"));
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
      const [identity, marketplace, payments, settlementSource, target, control] = urls;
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
            settlement: settlementSource,
            target,
            control,
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("settlement account risk runner exited without receipt");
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
  "replays the four stored subscriptions of the Settlement account risk group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing settlement account risk fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl, sources } = fixture;
      const context = {
        tenantId: "tnt_settlement_risk_fixture",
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
      const at = (day: number) => `2026-12-0${String(day)}T00:00:00.000Z`;
      const account = (accountId: string, more: JsonObject = {}) =>
        append("identity", "identity.account-" + accountId, "identity.account.created", { accountId, ...more });
      const badge = (accountId: string, change: string, badgeKey = "trusted-seller") =>
        append("identity", "identity.account-" + accountId, "identity.account.badge-" + change, { badgeKey });
      const home = {
        country: "US",
        postalCode: "97201",
        state: "OR",
        city: "Portland",
        line1: "1 Main St",
        line2: null,
      };
      const address = (change: string, accountId: string, shippingAddressId: string, value?: JsonValue) =>
        append(
          "identity",
          `identity.shipping-address-${accountId}_${shippingAddressId}`,
          "identity.shipping-address." + change,
          {
            accountId,
            shippingAddressId,
            ...(value === undefined ? {} : { address: value }),
            [change + "At"]: at(4),
          },
        );
      const submitted = (id: string): JsonObject => ({
        reviewId: id,
        orderId: "ord_" + id,
        subjectAccountId: "acc_a",
        authorRole: "buyer",
        rating: 5,
        submittedAt: at(4),
      });
      const policyVersion = "resolution-aware-v1";
      const contextOnly = {
        scoringPolicyVersion: policyVersion,
        scoringDisposition: "context-only",
        scoringReasonCode: "subject-responsible",
        scoringSourceFactVersions: [{ supportRequestId: "s1", sourceStreamVersion: 2, status: "open", extra: 1 }],
        scoringOperationalSignal: "responsibility-missing",
      };
      const review = (id: string, change: string, payload: JsonObject) =>
        append("marketplace", "marketplace.review-" + id, "marketplace.review." + change, payload);
      const scored = (orderId: string, more: JsonObject) =>
        append(
          "marketplace",
          "marketplace.review-order-" + orderId,
          "marketplace.review-scoring.disposition-projected.v1",
          {
            orderId,
            projectedAt: at(6),
            factSchemaVersion: 1,
            policyVersion,
            sourceFactVersions: [{ supportRequestId: "s1", sourceStreamVersion: 3, status: "resolved" }],
            buyerToSeller: { scoringDisposition: "included", reasonCode: "normal-completion" },
            sellerToBuyer: { scoringDisposition: "included", reasonCode: "normal-completion" },
            ...more,
          },
        );
      const held = (change: string, orderId: string, heldDirections: JsonValue) =>
        append("marketplace", "marketplace.review-order-" + orderId, "marketplace.review-hold." + change, {
          orderId,
          heldDirections,
          lifecycleAt: at(7),
        });
      const fraud = (change: string, buyerAccountId: string, more: JsonObject, paymentId = "pay_" + buyerAccountId) =>
        append("payments", "payments.payment-" + paymentId, "payments.payment-fraud-" + change, {
          paymentId,
          buyerAccountId,
          ...more,
        });
      const card = (instrumentId: string, instrumentRiskClusterKey: JsonValue, readiness = "ready"): JsonObject => ({
        instrumentId,
        instrumentRiskClusterKey,
        readiness,
      });
      const affordances = (accountId: string, savedCheckoutInstruments: JsonValue) =>
        append("payments", "payments.checkout-affordances-" + accountId, "payments.checkout-affordances-published", {
          accountId,
          savedCheckoutInstruments,
          publishedAt: at(8),
        });
      const hold = (accountId: string, change: string, stream = accountId) =>
        append("settlement", "settlement.payout-review-hold-" + stream, "settlement.payout-review-hold." + change, {
          accountId,
        });
      const ts = (db = inc, c = otherControl, owner = "settlement-risk-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      // The orders another group marks as carrying a trust signal, and for which seller.
      for (const db of [native, inc])
        await db.query(
          `INSERT INTO settlement_order_trust_signal_sources (order_id,seller_account_id,trust_signal_eligible,updated_at)
            SELECT v.order_id,v.seller,v.eligible,timestamptz '2026-12-01 00:00:00+00' FROM (VALUES
              ('ord_r1','acc_a',true),('ord_r2','acc_a',true),('ord_r3','acc_a',false),('ord_r4','acc_b',true),
              ('ord_r5','acc_b',true),('ord_r7','acc_b',true),('ord_r8','acc_new',true),('ord_r9','acc_a',true)
            ) AS v(order_id,seller,eligible)`,
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "settlement-risk-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const risk = async (accountId: string) =>
        (await rows(native)).accounts.find((row) => row.account_id === accountId);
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
        await leased(otherControl, "settlement-risk-incumbent", (ctx) =>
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

        // Accounts with and without a creation time, one created twice, and badges: Trusted Seller given, taken and
        // given before the account exists, and one this group does not read.
        await account("acc_a", { createdAt: at(1) });
        await account("acc_a", { createdAt: at(3) });
        await account("acc_b");
        await account("acc_c", { createdAt: null });
        await badge("acc_a", "assigned");
        await badge("acc_b", "assigned");
        await badge("acc_b", "removed");
        await badge("acc_c", "assigned", "founding-account");
        await badge("acc_early", "assigned");
        // One home written four ways, an apartment that moves into it, an address archived, one updated and one
        // archived before anything was added, case folding outside ASCII, and an address that is only text.
        await address("added", "acc_a", "adr_1", home);
        await address("added", "acc_b", "adr_1", {
          country: " us ",
          postalCode: "97201",
          state: "or",
          city: "PORTLAND",
          line1: "1  Main\u00a0St\t",
        });
        await address("added", "acc_c", "adr_1", { ...home, line2: "Apt 2" });
        await address("updated", "acc_c", "adr_1", { ...home, line2: "" });
        await address("archived", "acc_b", "adr_1");
        await address("updated", "acc_d", "adr_9", { ...home, line1: "1 MAIN ST" });
        await address("updated", "acc_d", "adr_9", { ...home, line1: "2 Main St" });
        await address("archived", "acc_e", "adr_9");
        await address("added", "acc_f", "adr_1", { ...home, city: "\u039f\u0394\u039f\u03a3 \u0130X" });
        await address("added", "acc_g", "adr_1", { ...home, city: "\u03bf\u03b4\u03bf\u03c2 i\u0307x" });
        await address("added", "acc_f", "adr_2", "home");
        await address("added", "acc_g", "adr_2", 7);
        // Reviews on sales that count and do not, one of a buyer, one resubmitted, a second reveal and unknown ones.
        for (const [id, more] of [
          ["r1", { rating: 5 }],
          ["r2", { rating: 1, resolutionContext: {} }],
          ["r3", { rating: 2 }],
          ["r4", { rating: 2 }],
          ["r5", { rating: "4", subjectAccountId: "acc_b" }],
          ["r6", { orderId: "ord_r1", rating: 1, subjectAccountId: "acc_c", authorRole: "seller" }],
          ["r7", { rating: 3, subjectAccountId: "acc_b", ...contextOnly }],
          ["r8", { rating: 4, subjectAccountId: "acc_new" }],
        ] as const)
          await review(id, "submitted", { ...submitted(id), ...more });
        await review("r3", "submitted", { ...submitted("r3"), rating: 3 });
        for (const id of ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r1", "r_none"])
          await review(id, "revealed", { reviewId: id, revealedAt: at(5) });
        await review("r1", "updated", { reviewId: "r1", rating: 3, updatedAt: at(6) });
        await review("r_none", "updated", { reviewId: "r_none", rating: 3, updatedAt: at(6) });
        await review("r2", "withdrawn", { reviewId: "r2", withdrawnAt: at(6) });
        await scored("ord_r7", {});
        await scored("ord_r5", { projectedAt: at(1), policyVersion: "later" });
        await scored("ord_r1", {
          sellerToBuyer: {
            scoringDisposition: "context-only",
            reasonCode: "reviewer-responsible",
            operationalSignal: "responsibility-missing",
          },
        });
        await scored("ord_none", {});
        for (const [type, orderId, heldDirections] of [
          ["placed", "ord_r1", ["buyer-to-seller"]],
          ["extended", "ord_r1", ["seller-to-buyer", "buyer-to-seller", 'quote"d', "back\\slash", null, 7]],
          ["reduced", "ord_r1", ["seller-to-buyer"]],
          ["placed", "ord_r5", "{buyer-to-seller}"],
          ["placed", "ord_r7", ["buyer-to-seller"]],
          ["released", "ord_r7", []],
          ["terminal-recorded", "ord_r4", []],
          ["placed", "ord_none", ["buyer-to-seller"]],
        ] as const)
          await held(type, orderId, heldDirections as JsonValue);
        // Fraud signals: a warning, a review approved, one refunded, one approved after a warning, and two closed that
        // were never opened here.
        await fraud("warning-received", "acc_a", { receivedAt: at(7) });
        await fraud("review-opened", "acc_b", { openedAt: at(7) });
        await fraud("review-closed", "acc_b", { outcome: "approved", closedAt: at(8) });
        await fraud("review-opened", "acc_c", { openedAt: at(7) });
        await fraud("review-closed", "acc_c", { outcome: "refunded", closedAt: at(8) });
        await fraud("warning-received", "acc_d", { receivedAt: at(7) });
        await fraud("review-opened", "acc_d", { openedAt: at(8) });
        await fraud("review-closed", "acc_d", { outcome: "approved", closedAt: at(9) });
        await fraud("review-closed", "acc_h", { closedAt: at(8) });
        await fraud("review-closed", "acc_i", { outcome: "approved", closedAt: at(8) });
        // Saved instruments: shared, unshared, removed, without a key, replaced, and with keys that are not text.
        await affordances("acc_a", [
          card("pi_1", "k1"),
          card("pi_2", null),
          card("pi_3", "k2", "removed"),
          { instrumentId: "pi_4", readiness: "ready" },
        ]);
        await affordances("acc_b", [card("pi_1", "k1"), card("pi_2", "k2")]);
        await affordances("acc_f", [card("pi_1", "k1")]);
        await affordances("acc_f", [card("pi_1", "k3")]);
        await affordances("acc_c", [card("pi_1", ""), card("pi_2", 0), card("pi_3", false)]);
        await affordances("acc_d", [card("pi_1", 12), card("pi_2", true)]);
        await affordances("acc_e", [card("pi_1", "12"), card("pi_2", "true"), card("pi_3", ""), card("pi_4", "0")]);
        await affordances("acc_g", []);
        await affordances("acc_h", "");
        // Payout review holds: placed, released, and a second stream no newer than the first.
        await hold("acc_a", "placed");
        await hold("acc_b", "placed");
        await hold("acc_b", "released");
        await hold("acc_a", "released", "acc_a_other");
        note("a", await probe());
        await ts();
        await parity();
        expect(await risk("acc_a")).toMatchObject({
          account_created_at: "2026-12-01T00:00:00+00:00",
          trusted_seller: true,
          stripe_fraud_flag: true,
          stripe_fraud_signal_count: 1,
          shared_instrument_cluster_count: 1,
          shared_address_cluster_count: 1,
          review_count: 1,
          average_rating: 3,
          payout_review_hold: true,
          payout_review_hold_stream_version: 1,
        });
        expect(await risk("acc_b")).toMatchObject({
          trusted_seller: false,
          stripe_fraud_flag: false,
          stripe_review_open_count: 0,
          shared_address_cluster_count: 0,
          review_count: 1,
          average_rating: 3,
          payout_review_hold: false,
          payout_review_hold_stream_version: 2,
        });
        expect(await risk("acc_c")).toMatchObject({ stripe_fraud_flag: true, shared_address_cluster_count: 1 });
        expect(await risk("acc_d")).toMatchObject({ stripe_fraud_flag: true, shared_instrument_cluster_count: 2 });
        expect(await risk("acc_f")).toMatchObject({
          shared_instrument_cluster_count: 0,
          shared_address_cluster_count: 2,
        });
        expect(await risk("acc_i")).toMatchObject({ stripe_fraud_flag: false });
        console.info("a: accounts, badges, addresses, reviews, fraud signals, instruments and holds");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await address("added", "acc_b", "adr_2", home);
        await review("r8", "revealed", { reviewId: "r8", revealedAt: at(9) });
        await fraud("warning-received", "acc_b", { receivedAt: at(9) });
        await hold("acc_c", "placed");
        note("b-incumbent", String((await ts(native, control, "settlement-risk-incumbent")).processed));
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(keys.map(() => "settlement-risk-incumbent"));
        await address("archived", "acc_b", "adr_2");
        await review("r8", "updated", { reviewId: "r8", rating: 2, updatedAt: at(9) });
        await affordances("acc_b", [card("pi_1", "k1", "removed")]);
        await hold("acc_c", "released");
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(keys.map(() => "settlement-risk-native"));
        await ts();
        await parity();
        expect(await risk("acc_a")).toMatchObject({
          shared_instrument_cluster_count: 0,
          shared_address_cluster_count: 1,
        });
        console.info("b: handback to the incumbent and back on one fenced target");

        // An array the incumbent binds as a PostgreSQL array literal stalls the member without writing.
        const before = await rows(native);
        await append("payments", "payments.payment-pay_array", "payments.payment-fraud-warning-received", {
          buyerAccountId: ["acc_array"],
          receivedAt: at(9),
        });
        note("s-array", await probe());
        expect(await rows(native)).toEqual(before);
        note("s-handback", String((await ts(native, control, "settlement-risk-incumbent")).processed));
        await ts();
        await parity();
        note("s-after", await probe());
        console.info("s: an unported coercion stalls until the incumbent takes the group back");

        // A lost recovery marker on one member makes the native step reset the whole group and replay its four
        // subscriptions over the rows both keep, so the fraud counts and revisions grow alike, then settle revision 3,
        // as the incumbent's own sync does. The array fact stalls that replay, so its stream is dropped first.
        await sources.payments.query("DELETE FROM event_store_events WHERE stream_id=$1", [
          "payments.payment-pay_array",
        ]);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await risk("acc_a")).toMatchObject({ stripe_fraud_signal_count: 2 });
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker resets and replays the whole group to the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it, as the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "settlement-risk-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays the four subscriptions");

        // A list too long for one event arrives as consecutive events in one append, each with the kept instruments and
        // a part of the removed ones. Every removed instrument is in one of them, so each becomes inactive.
        await affordances("acc_split", [card("pi_1", "k8"), card("pi_2", "k3"), card("pi_3", "k8")]);
        await createPostgresEventStore({ pool: sources.payments }).appendToStream({
          streamId: "payments.checkout-affordances-acc_split",
          expectedVersion: "any",
          context,
          events: [card("pi_2", "k3", "removed"), card("pi_3", "k8", "removed")].map((gone) => ({
            eventType: "payments.checkout-affordances-published",
            payload: {
              accountId: "acc_split",
              savedCheckoutInstruments: [card("pi_1", "k8"), gone],
              publishedAt: at(9),
            },
          })),
        });
        note("p", await probe());
        await ts();
        await parity();
        expect((await rows(native)).instruments.filter((row) => row.account_id === "acc_split")).toMatchObject([
          { instrument_id: "pi_1", active: true },
          { instrument_id: "pi_2", active: false },
          { instrument_id: "pi_3", active: false },
        ]);
        expect(await risk("acc_split")).toMatchObject({ shared_instrument_cluster_count: 0 });
        console.info("p: a publication split over two events makes every removed instrument inactive");

        // Settlement, the last member: a hold without an account is rejected by PostgreSQL on both, and a later fact on
        // that stream is deferred.
        await append("settlement", "settlement.payout-review-hold-acc_q", "settlement.payout-review-hold.placed", {});
        await hold("acc_q", "placed");
        note("c", await probe());
        await ts();
        await parity();
        console.info("c: Settlement's rejection quarantines the same stream");

        // Payments: a warning without a time, instruments that are missing, null or not an object, each rolled back
        // whole. Its blocked streams halt Settlement on both.
        await fraud("warning-received", "acc_w", {}, "pay_w");
        await fraud("warning-received", "acc_w", { receivedAt: at(9) }, "pay_w");
        await affordances("acc_w1", null);
        await affordances("acc_w2", [card("pi_1", "k1"), null]);
        await affordances("acc_w3", [card("pi_1", "k1"), 7]);
        await affordances("acc_w4", "ab");
        await fraud("warning-received", "acc_ok", { receivedAt: at(9) });
        await hold("acc_ok", "placed");
        note("d", await probe());
        await ts();
        await parity();
        console.info("d: Payments' rejections quarantine their streams and halt Settlement");

        // Marketplace: a rating that is no integer, a scoring fact with no decision, which only gives context, one with no
        // time, and held directions that are null or no array.
        await review("r9", "submitted", { ...submitted("r9"), rating: "five" });
        await review("r9", "revealed", { reviewId: "r9", revealedAt: at(9) });
        await scored("ord_r8", { buyerToSeller: null });
        await scored("ord_r8", { projectedAt: null });
        await held("terminal-recorded", "ord_r4", null);
        await held("placed", "ord_r3", { 0: "buyer-to-seller" });
        await held("placed", "ord_r2", [["buyer-to-seller"], []]);
        await review("r1", "updated", { reviewId: "r1", rating: 4, updatedAt: at(9) });
        note("e", await probe());
        await ts();
        await parity();
        console.info("e: Marketplace's rejections quarantine their streams and halt the later members");

        // Identity: a badge on another stream, an address that is missing, a part that is not text and a bad time.
        await append("identity", "identity.user-usr_1", "identity.account.badge-assigned", { badgeKey: "other" });
        await address("added", "acc_n1", "adr_1", null);
        await address("updated", "acc_n2", "adr_1", { ...home, state: 41 });
        await account("acc_n3", { createdAt: "not a time" });
        await badge("acc_n3", "assigned");
        await account("acc_ok2", { createdAt: at(9) });
        note("i", await probe());
        await ts();
        await parity();
        note(
          "i-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        console.info("i: Identity's rejections quarantine their streams and halt the later members");

        // An operator's retry of a blocked stream of each member re-applies the same fact, which still fails; retry
        // counts match. A stream with nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["identity.account-acc_n3", keys[0]],
          ["marketplace.review-r9", keys[1]],
          ["payments.payment-pay_w", keys[2]],
          ["settlement.payout-review-hold-acc_q", keys[3]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: "marketplace.review-r1", checkpoint: keys[1] }));
        note("r-retry-foreign", await probe({ retry: "marketplace.review-r9", checkpoint: "other:marketplace:v3" }));
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "settlement-risk-incumbent", (ctx) =>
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
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 3 };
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
  "a=applied 21:21:0 1033:33:0 2019:19:0 3004:4:0",
  "b-incumbent=4",
  "b-native=applied 23:1:0 1035:1:0 2021:1:0 3006:1:0",
  "s-array=page refused",
  "s-handback=1",
  "s-after=applied 23:0:0 1035:0:0 2022:0:0 3006:0:0",
  "f-steps=reset,completed 23:23:0 1035:35:0 2022:21:0 3006:6:0",
  "f-incumbent=completed",
  "f-current=current",
  "f-after=applied 23:0:0 1035:0:0 2022:0:0 3006:0:0",
  "g-steps=reset,completed 23:23:0 1035:35:0 2022:21:0 3006:6:0",
  "g-after=applied 23:0:0 1035:0:0 2022:0:0 3006:0:0",
  "p=applied 23:0:0 1035:0:0 2025:3:0 3006:0:0",
  "c=applied 23:0:0 1035:0:0 2025:0:0 3008:2:1",
  "d=applied 23:0:0 1035:0:0 2032:7:5",
  "e=applied 23:0:0 1043:8:5",
  "i=applied 29:6:4",
  'i-blocked=[["identity.account-acc_n3",1],["identity.shipping-address-acc_n1_adr_1",0],["identity.shipping-address-acc_n2_adr_1",0],["identity.user-usr_1",0],["marketplace.review-order-ord_r2",0],["marketplace.review-order-ord_r3",0],["marketplace.review-order-ord_r4",0],["marketplace.review-order-ord_r8",0],["marketplace.review-r9",1],["payments.checkout-affordances-acc_w1",0],["payments.checkout-affordances-acc_w2",0],["payments.checkout-affordances-acc_w3",0],["payments.checkout-affordances-acc_w4",0],["payments.payment-pay_w",1],["settlement.payout-review-hold-acc_q",1]]',
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry-none=already resolved",
  "r-retry-foreign=retry refused",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  "h-steps=reset,recovery stalled",
  "h-incumbent=Projection group 'settlement.settlement-account-risk-source-projection' cannot complete rebuild with blocked streams.",
];
