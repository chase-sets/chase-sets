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
import {
  fixedEventIdentity,
  openRecordedIncumbent,
} from "@chase-sets/event-core-postgres/recorded-incumbent.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplace } from "../../../index";

const name = "marketplace_offer_payment_authorization_runner_parity";
const identity = "marketplace.offer-payment-authorization-projection";
const key = identity + ":marketplace:v1";
const leaseName = "projection-group:marketplace." + identity;
const eventTypes = [
  "marketplace.offer-payment-authorization.previewed",
  "marketplace.offer-payment-authorization.authorized",
  "marketplace.offer-payment-authorization.resumed",
  "marketplace.offer-payment-authorization.revoked",
  "marketplace.offer-payment-authorization.held",
  "marketplace.offer-payment-authorization.payment-method-unavailable",
  "marketplace.offer-payment-authorization.marked-required",
];
const roles = [
  "offer_payment_authorization_source_reader",
  "offer_payment_authorization_target_writer",
  "offer_payment_authorization_lease_writer",
] as const;
const schemas = [
  "offer_payment_authorization_events",
  "offer_payment_authorization_native",
  "offer_payment_authorization_control",
  "offer_payment_authorization_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_OFFER_PAYMENT_AUTHORIZATION_RUNNER_URL,
    marker = process.env.MARKETPLACE_OFFER_PAYMENT_AUTHORIZATION_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_OFFER_PAYMENT_AUTHORIZATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_OFFER_PAYMENT_AUTHORIZATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_offer_payment_authorization_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_offer_payment_authorization_runner_parity$/u.test(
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
    throw new Error("invalid marketplace offer payment authorization runner fixture");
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
          [name, "marketplace-offer-payment-authorization-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplace));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO offer_payment_authorization_source_reader",
  );
  // A pass upserts authorizations; the reset truncates them.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON marketplace_offer_payment_authorizations TO offer_payment_authorization_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO offer_payment_authorization_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO offer_payment_authorization_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO offer_payment_authorization_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO offer_payment_authorization_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Marketplace's own subscription from its manifest; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplace.createServices(createProjectionAwarePool(target), {});
  const matches = marketplace.buildSubscriptions!(services).filter((s) => s.projectionName === identity);
  expect(matches).toHaveLength(1);
  expect(matches[0]!.sourceContextName).toBe("marketplace");
  expect(Object.keys(matches[0]!.handlers)).toEqual(eventTypes);
  expect(matches[0]!.eventTypes).toEqual(eventTypes);
  expect(matches[0]!.streamPrefixes).toEqual(["marketplace.offer-payment-authorization-"]);
  const runner = createSubscriptionRunner("marketplace", target, source, matches[0]!);
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 1,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  const groups = marketplace.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...marketplace,
          eventSubscriptions: marketplace.eventSubscriptions?.filter((s) => s.projectionName === identity),
          buildProjectionGroups: () => groups,
        },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the offer payment authorization lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='marketplace' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Where the checkpoint and its recovery marker stand, and the group's generation.
async function reached(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker FROM event_subscription_checkpoints c
        LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription' ORDER BY 1`,
  );
  return { checkpoints: rows, generation: await generation(db) };
}
async function rows(db: PgQueryable) {
  return (
    await db.query(
      "SELECT account_id,state,generation,use_balance,instrument_id,instrument_category,consent_version,latest_held_order_id,stream_version FROM marketplace_offer_payment_authorizations ORDER BY account_id",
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
  const dir = await mkdtemp(join(tmpdir(), "offer-payment-authorization-runner-"));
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
        if (!(await done)) throw new Error("offer payment authorization runner exited without receipt");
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
  "replays stored buyer offer payment authorization facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing offer payment authorization fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, otherControl } = fixture;
      const recorded = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        native,
        incumbent: fixture.inc,
      });
      const inc = recorded.pool;
      const store = createPostgresEventStore({ pool: source, ...fixedEventIdentity() });
      const context = {
        tenantId: "tnt_offer_payment_authorization_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const hash = "0123456789abcdef".repeat(4);
      const stream = (account: string) => "marketplace.offer-payment-authorization-" + account;
      const card = { useBalance: false, instrumentId: "card_one", category: "card" };
      const bank = { useBalance: true, instrumentId: "bank_one", category: "bank-account" };
      const balance = { useBalance: true, instrumentId: null, category: null };
      const consentVersion = "offer-automatic-charge-v1";
      const record = (buyerAccountId: string, snapshot: Record<string, unknown> = {}, extra = {}) => ({
        buyerAccountId,
        snapshot: {
          state: "active",
          generation: 1,
          source: card,
          consentVersion,
          latestHeldOrderId: null,
          ...snapshot,
        },
        ...extra,
      });
      const operation = (id: string) => ({ operation: { id, requestHash: hash } });
      const preview = { previewId: hash, source: card, consentVersion, authorityVersion: 3 };
      const fact = (type: string, payload: unknown, streamId: string) =>
        appendTo(streamId, "marketplace.offer-payment-authorization." + type, payload as JsonObject);
      // A lifecycle fact and its standing fact, as the runtime appends them.
      async function lifecycle(type: string, payload: ReturnType<typeof record>) {
        const at = await fact(type, payload, stream(payload.buyerAccountId));
        const { buyerAccountId, snapshot } = payload;
        const standing = { buyerAccountId, state: snapshot.state, available: snapshot.state === "active" };
        await fact("changed", { ...standing, streamVersion: 0 }, stream(buyerAccountId));
        return at;
      }
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "offer-payment-authorization-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "offer-payment-authorization-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "offer-payment-authorization-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(inc, source).group, ctx);
              return "completed";
            }),
          )
          .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await reached(native)).toEqual(await reached(inc));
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
        if (recorded.alone) expect(await recoverUntilSettled(probe)).toMatch(/completed$/u);
        note("empty", await probe());
        // One buyer through every fact: required, previewed, authorized on a
        // card, unavailable, resumed on a bank account with the balance, held,
        // resumed on the balance alone and revoked. A second revoked before a
        // preview, a third whose preview directly follows its authorization, so
        // both name version 2 and the later one is skipped; a fact naming the
        // first buyer from a stream behind it, one outside the prefix and
        // another type.
        const none = { state: "none", generation: 0, source: null, consentVersion: null };
        await lifecycle("marked-required", record("acc_a", none));
        await fact("previewed", record("acc_a", none, { ...operation("op_1"), preview }), stream("acc_a"));
        await lifecycle("authorized", record("acc_a", {}, operation("op_2")));
        await lifecycle("payment-method-unavailable", record("acc_a", { state: "payment-method-unavailable" }));
        await lifecycle("resumed", record("acc_a", { generation: 2, source: bank }, operation("op_3")));
        await lifecycle(
          "held",
          record("acc_a", { state: "held", generation: 2, source: bank, latestHeldOrderId: "ord_1" }),
        );
        const resumed = { generation: 3, source: balance, latestHeldOrderId: "ord_1" };
        await lifecycle("resumed", record("acc_a", resumed, operation("op_4")));
        await lifecycle("authorized", record("acc_b", { source: bank }));
        await lifecycle("revoked", record("acc_b", { state: "revoked", source: bank }));
        const revoked = { state: "revoked", source: bank };
        await fact("previewed", record("acc_b", revoked, { ...operation("op_5"), preview }), stream("acc_b"));
        await fact("authorized", record("acc_c"), stream("acc_c"));
        await fact("previewed", record("acc_c", { state: "held" }, { preview }), stream("acc_c"));
        await fact("revoked", record("acc_a", { state: "revoked" }), stream("acc_a-other"));
        await fact("authorized", record("acc_z"), "marketplace.offer-payment-consent-acc_z");
        note("a", await probe());
        await ts("a");
        await parity();
        const row = (account_id: string, extra: Record<string, unknown>) => ({
          account_id,
          state: "active",
          generation: 1,
          use_balance: false,
          instrument_id: "card_one",
          instrument_category: "card",
          consent_version: consentVersion,
          latest_held_order_id: null,
          ...extra,
        });
        const onBank = { use_balance: true, instrument_id: "bank_one", instrument_category: "bank-account" };
        expect(await rows(native)).toEqual([
          row("acc_a", {
            generation: 3,
            use_balance: true,
            instrument_id: null,
            instrument_category: null,
            latest_held_order_id: "ord_1",
            stream_version: 13,
          }),
          // The preview's own version, one past the revocation's standing fact.
          row("acc_b", { ...onBank, state: "revoked", stream_version: 5 }),
          row("acc_c", { stream_version: 2 }),
        ]);
        console.info("a: every authorization fact, the version guard and the filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await lifecycle("revoked", record("acc_a", { ...resumed, state: "revoked" }));
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "offer-payment-authorization-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await lifecycle("revoked", record("acc_c", { state: "revoked" }));
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "offer-payment-authorization-native" });
        await ts("b");
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await rows(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        note("r", await probe());
        await ts("r");
        await parity();
        expect(await rows(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO marketplace_offer_payment_authorizations (account_id,state,generation,use_balance,stream_version) VALUES ('acc_stray','none',0,false,1)",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect((await rows(native)).map((r) => r.account_id)).toEqual(["acc_a", "acc_b", "acc_c"]);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate, and the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE offer_payment_dependent (account_id text REFERENCES marketplace_offer_payment_authorizations (account_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE offer_payment_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // Refused records quarantine the stream on both sides, whether the
        // schema refuses them or PostgreSQL does (a generation past the integer
        // column). A later fact on a refused stream is deferred while another
        // stream moves.
        await lifecycle("held", record("acc_q", { state: "paused" }));
        await lifecycle("revoked", record("acc_q", { state: "revoked" }));
        await lifecycle("authorized", record("acc_b", { generation: 2 }));
        // Boundary records, each naming its own buyer on its own stream, so the
        // incumbent's zod and PostgreSQL decide which apply and which quarantine.
        const emoji = "\u{1F0CF}";
        const without = (value: object, member: string) =>
          Object.fromEntries(Object.entries(value).filter(([name]) => name !== member));
        const snapshots: Record<string, unknown>[] = [
          { generation: 2147483647 },
          { generation: 2147483648 },
          { generation: 9007199254740992 },
          { generation: -1 },
          { generation: 1.5 },
          { generation: "1" },
          { state: null },
          { source: null },
          { source: balance },
          { source: { ...balance, useBalance: false } },
          { source: { ...balance, instrumentId: "card_one" } },
          { source: { ...balance, category: "card" } },
          { source: without(balance, "category") },
          { source: without(balance, "instrumentId") },
          { source: { ...card, category: "wallet" } },
          { source: { ...card, instrumentId: "" } },
          { source: { ...card, useBalance: "true" } },
          { source: { ...card, displayLabel: "Card" } },
          { source: [] },
          { consentVersion: null },
          { consentVersion: "offer-automatic-charge-v0" },
          { consentVersion: "offer-automatic-charge-v01" },
          { consentVersion: "offer-automatic-charge-v1\n" },
          { consentVersion: "offer-automatic-charge-v" + "9".repeat(40) },
          { consentVersion: "offer-automatic-charge-v" + "9".repeat(41) },
          { latestHeldOrderId: "ord 1 / with spaces" },
          { latestHeldOrderId: "" },
          { latestHeldOrderId: emoji.repeat(128) },
          { latestHeldOrderId: emoji.repeat(129) },
          { heldOrderIds: [] },
          JSON.parse('{"__proto__":{}}') as Record<string, unknown>,
        ];
        for (const [i, snapshot] of snapshots.entries()) {
          const account = "acc_s" + String(i).padStart(2, "0");
          await fact("authorized", record(account, snapshot), stream(account));
        }
        const extras: Record<string, unknown>[] = [
          { operation: null },
          { operation: { id: "op", requestHash: hash.toUpperCase() } },
          { operation: { id: "", requestHash: hash } },
          { operation: { id: "op", requestHash: hash, attemptId: "at" } },
          { preview },
          { preview: null },
          { preview: { ...preview, source: null } },
          { preview: { ...preview, source: bank } },
          { preview: { ...preview, consentVersion: null } },
          { preview: { ...preview, authorityVersion: 0 } },
          { preview: { ...preview, authorityVersion: -1 } },
          { preview: { ...preview, previewId: "short" } },
          { preview: without(preview, "authorityVersion") },
          { note: "x" },
        ];
        for (const [i, extra] of extras.entries()) {
          const account = "acc_x" + String(i).padStart(2, "0");
          await fact("previewed", record(account, {}, extra), stream(account));
        }
        const missing = record("acc_m");
        await fact("held", { ...missing, snapshot: without(missing.snapshot, "consentVersion") }, stream("acc_m1"));
        await fact("held", without(missing, "snapshot"), stream("acc_m2"));
        await fact("held", without(missing, "buyerAccountId"), stream("acc_m3"));
        // The longest buyer id the schema allows, and one longer.
        await fact("authorized", record("x".repeat(128)), stream("acc_l1"));
        await fact("authorized", record("x".repeat(129)), stream("acc_l2"));
        note("d", await probe());
        await ts("d");
        await parity();
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              String(b.stream_id).slice(stream("").length),
              b.deferred_event_count,
            ]),
          ),
        );
        note(
          "d-applied",
          JSON.stringify((await rows(native)).map((r) => String(r.account_id)).filter((id) => /^acc_[sx]/u.test(id))),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("acc_q") }));
        note("d-retry-none", await probe({ retry: stream("none-blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "offer-payment-authorization-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(stream("acc_q"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: schema refusals and PostgreSQL rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams in the history: both
        // truncate and replay to the same rows and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        const refusedGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(refusedGeneration);
        expect(await generation(inc)).toEqual(refusedGeneration);
        await parity();
        console.info("e: truncate and replay with blocked streams refuses the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      // Without TypeScript nothing is handed to it.
      const expected = RECEIPTS.filter((receipt) => !(recorded.alone && receipt.startsWith("b-incumbent=")));
      expect(receipts).toEqual(expected);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  // Thirteen handled facts under the prefix; the standing facts and the one
  // outside it are passed over.
  "a=applied 22 13",
  "b-incumbent=1",
  "b-native=applied 26 1",
  "r=applied 26 15",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 26 0",
  "g-steps=reset,completed",
  "g-after=applied 26 0",
  "h-rebuild=recovery stalled",
  "d=applied 82 53",
  // The refused records; the revocation behind acc_q's refusal is deferred.
  'd-blocked=[["acc_l2",0],["acc_m1",0],["acc_m2",0],["acc_m3",0],["acc_q",1],["acc_s01",0],["acc_s02",0],["acc_s03",0],["acc_s04",0],["acc_s05",0],["acc_s06",0],["acc_s09",0],["acc_s10",0],["acc_s11",0],["acc_s12",0],["acc_s13",0],["acc_s14",0],["acc_s15",0],["acc_s16",0],["acc_s17",0],["acc_s18",0],["acc_s20",0],["acc_s21",0],["acc_s22",0],["acc_s24",0],["acc_s26",0],["acc_s28",0],["acc_s29",0],["acc_s30",0],["acc_x00",0],["acc_x01",0],["acc_x02",0],["acc_x03",0],["acc_x05",0],["acc_x06",0],["acc_x08",0],["acc_x10",0],["acc_x11",0],["acc_x12",0],["acc_x13",0]]',
  'd-applied=["acc_s00","acc_s07","acc_s08","acc_s19","acc_s23","acc_s25","acc_s27","acc_x04","acc_x07","acc_x09"]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "e-steps=reset,recovery stalled",
  "e-incumbent=Projection group 'marketplace.marketplace.offer-payment-authorization-projection' cannot complete rebuild with blocked streams.",
];
