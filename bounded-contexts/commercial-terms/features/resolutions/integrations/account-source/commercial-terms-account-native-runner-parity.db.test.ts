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
import { module as commercialTermsModule } from "../../../../index";

const name = "terms_account_runner_parity";
const identity = "commercial-terms-account-projection";
const key = identity + ":identity:v1";
const leaseName = "projection-group:commercial-terms." + identity;
// The manifest subscription's order.
const eventTypes = [
  "identity.account.created",
  "identity.account.profile-updated",
  "identity.account.founders-window-opened",
  "identity.account.suspended",
  "identity.account.reactivated",
  "identity.account.closed",
];
const roles = ["terms_account_source_reader", "terms_account_target_writer", "terms_account_lease_writer"] as const;
const schemas = [
  "terms_account_events",
  "terms_account_native",
  "terms_account_control",
  "terms_account_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.COMMERCIAL_TERMS_ACCOUNT_RUNNER_URL,
    marker = process.env.COMMERCIAL_TERMS_ACCOUNT_RUNNER_MARKER,
    binary = process.env.COMMERCIAL_TERMS_ACCOUNT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.COMMERCIAL_TERMS_ACCOUNT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/terms_account_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/terms_account_runner_parity$/u.test(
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
    throw new Error("invalid commercial terms account runner fixture");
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
          [name, "terms-account-runner-parity:" + marker, roles, major],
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
  // Commercial Terms' full schema: the account pages are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(commercialTermsModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO terms_account_source_reader",
  );
  // A pass upserts and updates account pages; replay-only recovery
  // truncates nothing. The reset clears the subscription's ledger, checkpoint
  // and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON commercial_terms_account_pages TO terms_account_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO terms_account_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO terms_account_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO terms_account_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO terms_account_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Commercial Terms' Identity account subscription from its
// manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = commercialTermsModule.createServices(createProjectionAwarePool(target));
  const matches = commercialTermsModule.buildSubscriptions!(services).filter((s) => s.projectionName === identity);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "commercial-terms.account-projection",
    handlerKind: "projection",
    sourceContextName: "identity",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("commercial-terms", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (commercialTermsModule.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "commercial-terms",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...commercialTermsModule,
          eventSubscriptions: commercialTermsModule.eventSubscriptions?.filter((s) => s.projectionName === identity),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the commercial terms account lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='identity' AND subscription_version=1`,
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
// Every column, the time as the server renders it.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      "SELECT account_id,name,display_name,account_type,status,founders_window_started_at::text AS founders_window_started_at,founders_window_ends_at::text AS founders_window_ends_at,updated_at::text AS updated_at FROM commercial_terms_account_pages ORDER BY account_id",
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
  const dir = await mkdtemp(join(tmpdir(), "terms-account-runner-"));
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
        if (!(await done)) throw new Error("commercial terms account runner exited without receipt");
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
  "replays stored Identity account facts into Commercial Terms natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing commercial terms account fixture");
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
        tenantId: "tnt_terms_account_fixture",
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
      const stream = (id: string) => "identity.account-" + id;
      const created = (id: string, data: Record<string, unknown>, streamId = stream(id)) =>
        appendTo(streamId, "identity.account.created", {
          accountId: id,
          email: id + "@example.test",
          ...data,
        } as JsonObject);
      const profile = (id: string, data: Record<string, unknown>, streamId = stream(id)) =>
        appendTo(streamId, "identity.account.profile-updated", data as JsonObject);
      const founders = (id: string, data: Record<string, unknown>, streamId = stream(id)) =>
        appendTo(streamId, "identity.account.founders-window-opened", data as JsonObject);
      const status = (kind: "suspended" | "reactivated" | "closed", id: string, streamId = stream(id)) =>
        appendTo(streamId, "identity.account." + kind, { accountId: id, reason: "fixture" });
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "terms-account-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "terms-account-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "terms-account-incumbent", async (ctx) => {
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
        // acc_a is created, renamed, given a founders window (an offset time
        // with microseconds) and reactivated while active. acc_b is suspended
        // and keeps that status through a rename. acc_c is renamed and given a
        // window before it is created (both touch nothing), then created with
        // a number for its type and closed. A suspension of a missing account
        // and a closure on a stream that only contains the prefix update
        // nothing, and other Identity types pass by.
        const window = { betaAccessStartedAt: "2026-12-01T10:00:00.123456+05:30", foundersWindowEndsAt: "2027-01-30" };
        await created("acc_a", { name: "Ann", displayName: "Alice's Cards", accountType: "seller" });
        await created("acc_b", {
          name: "Bob",
          displayName: "  Caf\u00e9 & \uff26\uff4f\uff49\uff4c  ",
          accountType: "buyer",
        });
        await profile("acc_a", { name: "Ann B", displayName: "Alice & Co" });
        await founders("acc_a", window);
        await status("suspended", "acc_b");
        await profile("acc_b", { name: "Bobby", displayName: true });
        await profile("acc_c", { name: "Carol", displayName: "Carol" });
        await founders("acc_c", window);
        await created("acc_c", { name: "Carol", displayName: "Carol Ann", accountType: 7 });
        await status("closed", "acc_c");
        await status("reactivated", "acc_a");
        await status("suspended", "acc_missing");
        await status("closed", "acc_b", "other.identity.account-acc_b");
        await appendTo(stream("acc_a"), "identity.account.email-verified", { accountId: "acc_a" });
        await appendTo("identity.shipping-address-x", "identity.shipping-address.added", { accountId: "acc_a" });
        note("a", await probe());
        await ts("a");
        await parity();
        expect(
          (await rows(native)).map((r) => [r.account_id, r.name, r.display_name, r.account_type, r.status]),
        ).toEqual([
          ["acc_a", "Ann B", "Alice & Co", "seller", "active"],
          ["acc_b", "Bobby", "true", "buyer", "suspended"],
          ["acc_c", "Carol", "Carol Ann", "7", "closed"],
        ]);
        expect((await rows(native)).map((r) => r.founders_window_started_at !== null)).toEqual([true, false, false]);
        console.info("a: creation, updates before and after creation, founders windows, statuses, scalars and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await profile("acc_c", { name: "Carol", displayName: "Cee" });
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "terms-account-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await status("suspended", "acc_c");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "terms-account-native" });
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

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. The replay re-applies
        // acc_c's founders window, which arrived before its creation and
        // touched nothing then, onto the row that now exists.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        const replayed = await rows(native);
        expect(replayed.map((r) => [r.account_id, r.founders_window_started_at !== null])).toEqual([
          ["acc_a", true],
          ["acc_b", false],
          ["acc_c", true],
        ]);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows,
        // which a second replay leaves as they are.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(replayed);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL's rejections, each on its own stream: a creation without
        // a name (deferring a later valid creation), a creation without an
        // account id, a founders time it cannot parse and a rename to a null
        // display name. Each quarantines its stream while acc_a keeps moving.
        await created("q1", { displayName: "Q One", accountType: "buyer" });
        await created("q1", { name: "Q", displayName: "Q One", accountType: "buyer" });
        await created("q2", { accountId: undefined, name: "Q", displayName: "Q Two", accountType: "buyer" });
        await created("q3", { name: "Q", displayName: "Q Three", accountType: "buyer" });
        await founders("q3", { betaAccessStartedAt: "not a time", foundersWindowEndsAt: "2027-01-30" });
        await created("q4", { name: "Q", displayName: "Q Four", accountType: "buyer" });
        await profile("q4", { name: "Q" });
        await profile("acc_a", { name: "Ann C", displayName: "Alice Again" });
        note("d", await probe());
        await ts("d");
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "terms-account-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(stream("q2"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: PostgreSQL's rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify(await generation(native)));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The type filter passes over two facts.
        "a=applied 15 13",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 17 1",
        "r=applied 17 15",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 17 0",
        "g-steps=reset,completed",
        "g-after=applied 17 0",
        // Four rejections, the creation q1 defers, the creations of q3 and q4, and acc_a's rename.
        "d=applied 25 8",
        'd-blocked=[["identity.account-q1",1],["identity.account-q2",0],["identity.account-q3",0],["identity.account-q4",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'commercial-terms.commercial-terms-account-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
