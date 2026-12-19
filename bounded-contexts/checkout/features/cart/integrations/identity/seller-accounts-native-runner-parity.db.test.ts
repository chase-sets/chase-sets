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
import { module as checkout } from "../../../../index";

const name = "seller_accounts_runner_parity";
const projection = "checkout-seller-accounts-projection";
const keys = [projection + ":identity:v2", projection + ":marketplace:v2"] as const;
const leaseName = "projection-group:checkout." + projection;
// Identity and Marketplace facts live in separate source schemas, each with its own reader.
const roles = [
  "accounts_source_reader",
  "accounts_target_writer",
  "accounts_lease_writer",
  "accounts_market_reader",
] as const;
const schemas = [
  "accounts_events",
  "accounts_native",
  "accounts_control",
  "accounts_market_events",
  "accounts_incumbent",
  "incumbent_control",
] as const;
const owned = ["checkout_seller_accounts", "checkout_ship_from_addresses", "checkout_seller_account_reviews"] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");
const policy = "resolution-aware-v1";

function configuration() {
  const url = process.env.CHECKOUT_SELLER_ACCOUNTS_RUNNER_URL,
    marker = process.env.CHECKOUT_SELLER_ACCOUNTS_RUNNER_MARKER,
    binary = process.env.CHECKOUT_SELLER_ACCOUNTS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHECKOUT_SELLER_ACCOUNTS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/seller_accounts_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/seller_accounts_runner_parity$/u.test(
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
    throw new Error("invalid seller accounts runner fixture");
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
          [name, "seller-accounts-runner-parity:" + marker, roles, major],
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
  const [source, native, control, marketSource, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [source, marketSource]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Marketplace positions start past any Identity position, so each checkpoint names the source its member read.
  await marketSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  // Checkout's full schema: the seller account tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(checkout));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO accounts_source_reader",
  );
  await marketSource.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO accounts_market_reader",
  );
  // A pass upserts and updates the group's own tables; nothing is deleted.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${owned.join(",")} TO accounts_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO accounts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO accounts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO accounts_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO accounts_lease_writer",
  );
  return { source, marketSource, native, control, inc, otherControl, passwords };
}

type Sources = { identity: PgTransactionalPool; marketplace: PgTransactionalPool };
// The worker builds Checkout's two subscriptions from its manifest; the runner
// reads each source from a separate schema here so the native side can hold
// read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = checkout.createServices(createProjectionAwarePool(target), {});
  const matches = checkout.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual(["identity", "marketplace"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("checkout", target, sources[s.sourceContextName as keyof Sources], s),
  );
  const groups = checkout.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "checkout",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...checkout,
          eventSubscriptions: checkout.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  // Equal orders run by source context name: Identity, then Marketplace.
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group?.subscriptionRunners.map((r) => [r.errorPolicy, r.checkpointBatchSize])).toEqual([
    ["strict-per-stream", 100],
    ["strict-per-stream", 100],
  ]);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 2 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the seller accounts lease");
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
// Timestamps as the server renders them and jsonb as stored text. A ship-from
// address's updated_at is left out: clearing other defaults stamps now(), on
// both sides, in each side's own transaction.
async function rows(db: PgQueryable) {
  const all = async (sql: string) => (await db.query(sql)).rows;
  return {
    accounts: await all(
      `SELECT account_id,display_name,slug,average_rating::text AS average_rating,review_count,rating_count,status,
        status_stream_version,last_stream_version,updated_at::text AS updated_at FROM checkout_seller_accounts ORDER BY account_id`,
    ),
    addresses: await all(
      `SELECT shipping_address_id,account_id,label,recipient_name,company,line1,line2,city,state,postal_code,country,phone,email,
        is_default,is_archived,last_stream_version FROM checkout_ship_from_addresses ORDER BY shipping_address_id`,
    ),
    reviews: await all(
      `SELECT review_id,order_id,subject_account_id,author_role,rating,status,last_stream_version,submitted_at::text AS submitted_at,
        updated_at::text AS updated_at,held,scoring_disposition,scoring_reason_code,scoring_policy_version,
        scoring_source_fact_versions::text AS scoring_source_fact_versions,scoring_operational_signal,last_scoring_stream_version,
        revealed_at::text AS revealed_at FROM checkout_seller_account_reviews ORDER BY review_id`,
    ),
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
  const dir = await mkdtemp(join(tmpdir(), "seller-accounts-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [identity, target, control, marketplace] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ identity, marketplace, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("seller accounts runner exited without receipt");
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
  "replays both stored subscriptions of the Checkout seller accounts group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing seller accounts fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, marketSource, native, control, inc, otherControl } = fixture;
      const sources = { identity: source, marketplace: marketSource };
      const identityStore = createPostgresEventStore({ pool: source });
      const marketStore = createPostgresEventStore({ pool: marketSource });
      const context = {
        tenantId: "tnt_accounts_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function identity(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await identityStore.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      async function market(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await marketStore.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const account = (id: string) => "identity.account-" + id;
      const review = (id: string) => "marketplace.review-" + id;
      const order = (id: string) => "marketplace.review-order-" + id;
      const address = (extra: JsonObject = {}): JsonObject => ({
        accountId: "acc_s",
        shippingAddressId: "adr_1",
        label: "Home",
        address: {
          name: "N",
          company: null,
          line1: "1 Main",
          line2: "Apt 2",
          city: "C",
          state: "S",
          postalCode: "12345",
          country: "US",
          phone: null,
          email: "e@example.test",
        },
        isDefault: true,
        addedAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T01:00:00Z",
        ...extra,
      });
      const submitted = (id: string, extra: JsonObject = {}): JsonObject => ({
        reviewId: id,
        orderId: "ord_" + id,
        subjectAccountId: "acc_s",
        authorRole: "buyer",
        rating: 5,
        submittedAt: "2026-12-02T00:00:00Z",
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "accounts-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "accounts-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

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
        await leased(otherControl, "accounts-incumbent", (ctx) =>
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

        // Accounts created, renamed and slugged (accents, a blank name),
        // a status before its account exists and the creation that follows,
        // each status, and ship-from addresses: defaults cleared by a truthy
        // flag, an update, a default set, an archive that promotes another
        // address and one that promotes none.
        await identity(account("acc_s"), "identity.account.created", {
          accountId: "acc_s",
          displayName: "Caf\u00e9 Stra\u00dfe & Co",
        });
        await identity(account("acc_b"), "identity.account.created", { accountId: "acc_b", displayName: "   " });
        await identity(account("acc_s"), "identity.account.profile-updated", { displayName: "Seller Two" });
        await identity(account("acc_x"), "identity.account.suspended", {});
        await identity(account("acc_x"), "identity.account.created", { accountId: "acc_x", displayName: "Late" });
        await identity(account("acc_s"), "identity.account.suspended", {});
        await identity(account("acc_s"), "identity.account.reactivated", {});
        await identity(account("acc_b"), "identity.account.closed", {});
        await identity(account("acc_s"), "identity.shipping-address.added", address());
        await identity(
          account("acc_s"),
          "identity.shipping-address.added",
          address({
            shippingAddressId: "adr_2",
            isDefault: "yes",
            address: { name: "M", line1: "2 Side", city: "D", state: "T", postalCode: 2.0, country: "CA" },
          }),
        );
        await identity(
          account("acc_s"),
          "identity.shipping-address.updated",
          address({ isDefault: false, label: "Old home" }),
        );
        await identity(account("acc_s"), "identity.shipping-address.default-set", {
          accountId: "acc_s",
          shippingAddressId: "adr_1",
          setAt: "2026-12-01T02:00:00Z",
        });
        await identity(account("acc_s"), "identity.shipping-address.archived", {
          accountId: "acc_s",
          shippingAddressId: "adr_1",
          promotedDefaultShippingAddressId: "adr_2",
          archivedAt: "2026-12-01T03:00:00Z",
        });
        await identity(account("acc_b"), "identity.shipping-address.archived", {
          accountId: "acc_b",
          shippingAddressId: "adr_none",
          promotedDefaultShippingAddressId: "",
          archivedAt: "2026-12-01T03:00:00Z",
        });
        // Reviews submitted with each scoring shape, revealed, updated,
        // rescored, held and released, withdrawn; a seller-authored review that
        // never counts toward Checkout's as-seller rating; an update of an
        // unknown review; and a subject with no account row yet.
        await market(review("r1"), "marketplace.review.submitted", submitted("r1"));
        await market(
          review("r2"),
          "marketplace.review.submitted",
          submitted("r2", {
            rating: 3,
            scoringPolicyVersion: policy,
            scoringDisposition: "context-only",
            scoringReasonCode: "subject-responsible",
            scoringSourceFactVersions: [{ supportRequestId: "s1", sourceStreamVersion: 2, status: "open", extra: 1 }],
            scoringOperationalSignal: "responsibility-missing",
          }),
        );
        await market(
          review("r3"),
          "marketplace.review.submitted",
          submitted("r3", { subjectAccountId: "acc_b", authorRole: "seller", rating: 1, resolutionContext: {} }),
        );
        await market(review("r4"), "marketplace.review.submitted", submitted("r4", { subjectAccountId: "acc_new" }));
        for (const id of ["r1", "r2", "r3", "r4"])
          await market(review(id), "marketplace.review.revealed", {
            reviewId: id,
            revealedAt: "2026-12-04T00:00:00Z",
          });
        await market(review("r1"), "marketplace.review.updated", {
          reviewId: "r1",
          rating: 4,
          updatedAt: "2026-12-05T00:00:00Z",
        });
        await market(order("ord_r2"), "marketplace.review-scoring.disposition-projected.v1", {
          orderId: "ord_r2",
          projectedAt: "2026-12-06T00:00:00Z",
          factSchemaVersion: 1,
          policyVersion: policy,
          sourceFactVersions: [{ supportRequestId: "s1", sourceStreamVersion: 3, status: "resolved" }],
          buyerToSeller: { scoringDisposition: "included", reasonCode: "normal-completion" },
          sellerToBuyer: { scoringDisposition: "context-only", reasonCode: "reviewer-responsible" },
        });
        await market(order("ord_r1"), "marketplace.review-hold.placed", {
          orderId: "ord_r1",
          heldDirections: ["buyer-to-seller"],
          lifecycleAt: "2026-12-07T00:00:00Z",
        });
        await market(order("ord_r4"), "marketplace.review-hold.placed", {
          orderId: "ord_r4",
          heldDirections: ["seller-to-buyer", 'quote"d'],
          lifecycleAt: "2026-12-07T00:00:00Z",
        });
        await market(order("ord_r1"), "marketplace.review-hold.released", {
          orderId: "ord_r1",
          heldDirections: [],
          lifecycleAt: "2026-12-08T00:00:00Z",
        });
        await market(review("r3"), "marketplace.review.withdrawn", {
          reviewId: "r3",
          withdrawnAt: "2026-12-09T00:00:00Z",
        });
        await market(review("r_none"), "marketplace.review.updated", {
          reviewId: "r_none",
          rating: 2,
          updatedAt: "2026-12-09T00:00:00Z",
        });
        note("a", await probe());
        await ts();
        await parity();
        const { accounts } = await rows(native);
        expect(accounts.map((a) => [a.account_id, a.status, a.average_rating, a.review_count, a.rating_count])).toEqual(
          [
            ["acc_b", "closed", null, 0, 0],
            ["acc_new", "active", "5.00", 1, 1],
            ["acc_s", "active", "3.50", 2, 2],
            ["acc_x", "suspended", null, 0, 0],
          ],
        );
        console.info("a: accounts, addresses and reviews in both subscriptions");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await identity(account("acc_b"), "identity.account.reactivated", {});
        await market(review("r5"), "marketplace.review.submitted", submitted("r5", { rating: 2 }));
        note("b-incumbent", String((await ts(native, control, "accounts-incumbent")).processed));
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["accounts-incumbent", "accounts-incumbent"]);
        await identity(account("acc_b"), "identity.account.profile-updated", { displayName: "Back" });
        await market(review("r5"), "marketplace.review.revealed", {
          reviewId: "r5",
          revealedAt: "2026-12-10T00:00:00Z",
        });
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["accounts-native", "accounts-native"]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay both subscriptions to the incumbent's rows,
        // then settle revision 2, as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker resets and replays the whole group to the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it, as
        // the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "accounts-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays both subscriptions");

        // An array bound into a text compare and an object bound into a key:
        // the incumbent writes or compares their node-postgres text; the
        // native group stalls without writing until a handback applies them.
        await identity(account("acc_s"), "identity.shipping-address.default-set", {
          accountId: ["acc_s"],
          shippingAddressId: "adr_2",
          setAt: "2026-12-11T00:00:00Z",
        });
        note("c-identity", await probe());
        note("c-identity-incumbent", String((await ts(native, control, "accounts-incumbent")).processed));
        await market(review("r1"), "marketplace.review.updated", {
          reviewId: { b: 1, ab: 2 },
          rating: 1,
          updatedAt: "2026-12-11T00:00:00Z",
        });
        note("c-market", await probe());
        note("c-market-incumbent", String((await ts(native, control, "accounts-incumbent")).processed));
        note("c-resume", await probe());
        await ts();
        await parity();
        console.info("c: unported binds stall the native group; the incumbent applies them on handback");

        // Throws in the incumbent and PostgreSQL rejections quarantine the same
        // streams on both sides, deferring a stream's later facts. Identity's
        // blocked streams do not stop Marketplace: both share one order.
        await identity(account("acc_p"), "identity.account.created", { accountId: "acc_p", displayName: 7 });
        await identity(account("acc_p"), "identity.account.profile-updated", { displayName: "Later" });
        await identity("identity.user-u1", "identity.account.closed", {});
        await identity(account("acc_q"), "identity.shipping-address.added", address({ address: null }));
        await identity(
          account("acc_r"),
          "identity.shipping-address.added",
          address({ accountId: "acc_r", shippingAddressId: "adr_r", address: "street" }),
        );
        await market(review("r6"), "marketplace.review.submitted", submitted("r6", { rating: "many" }));
        await market(order("ord_bad"), "marketplace.review-scoring.disposition-projected.v1", { orderId: 5 });
        await market(order("ord_r2"), "marketplace.review-hold.placed", {
          orderId: "ord_r2",
          heldDirections: "buyer-to-seller",
          lifecycleAt: "2026-12-12T00:00:00Z",
        });
        await market(review("r2"), "marketplace.review.withdrawn", {
          reviewId: "r2",
          withdrawnAt: "2026-12-12T00:00:00Z",
        });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantine(native)).blocked.map((b) => [
              String(b.projection_key).split(":")[1],
              b.stream_id,
              b.deferred_event_count,
            ]),
          ),
        );
        console.info("d: throws and rejections quarantine the same streams; the later member still runs");

        // An operator's retry of a blocked stream on each side re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        note("e-retry", await probe({ retry: account("acc_p"), checkpoint: keys[0] }));
        note("e-retry-market", await probe({ retry: review("r6"), checkpoint: keys[1] }));
        note("e-retry-none", await probe({ retry: account("acc_s"), checkpoint: keys[0] }));
        note("e-retry-foreign", await probe({ retry: account("acc_p"), checkpoint: "other:identity:v2" }));
        for (const [stream, key] of [
          [account("acc_p"), keys[0]],
          [review("r6"), keys[1]],
        ] as const)
          note(
            "e-retry-incumbent",
            (
              await leased(otherControl, "accounts-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("e: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, and
        // neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 2 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Identity then Marketplace.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0",
        "a=applied 14:14:0 1015:15:0",
        "b-incumbent=2",
        "b-native=applied 16:1:0 1017:1:0",
        "f-steps=reset,completed 16:16:0 1017:17:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":2}',
        "f-current=current",
        "f-after=applied 16:0:0 1017:0:0",
        "g-steps=reset,completed 16:16:0 1017:17:0",
        "g-after=applied 16:0:0 1017:0:0",
        "c-identity=page refused",
        "c-identity-incumbent=1",
        "c-market=page refused",
        "c-market-incumbent=1",
        "c-resume=applied 17:0:0 1018:0:0",
        "d=applied 22:5:4 1022:4:3",
        'd-blocked=[["identity","identity.account-acc_p",1],["identity","identity.account-acc_q",0],["identity","identity.account-acc_r",0],["identity","identity.user-u1",0],["marketplace","marketplace.review-order-ord_bad",0],["marketplace","marketplace.review-order-ord_r2",0],["marketplace","marketplace.review-r6",0]]',
        "e-retry=still blocked",
        "e-retry-market=still blocked",
        "e-retry-none=already resolved",
        "e-retry-foreign=retry refused",
        "e-retry-incumbent=still-blocked",
        "e-retry-incumbent=still-blocked",
        // The native replay stops at the unported binds the incumbent applied on
        // handback; the incumbent at its blocked streams.
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'checkout.checkout-seller-accounts-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
