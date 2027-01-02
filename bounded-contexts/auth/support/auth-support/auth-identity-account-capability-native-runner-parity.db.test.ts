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
import { module as authModule } from "../../index";

const name = "auth_capability_runner_parity";
const identity = "auth-identity-account-capability-projection";
const key = identity + ":identity:v1";
const leaseName = "projection-group:auth." + identity;
// The manifest subscription's order.
const eventTypes = ["identity.account-capability.granted", "identity.account-capability.revoked"];
const roles = [
  "auth_capability_source_reader",
  "auth_capability_target_writer",
  "auth_capability_lease_writer",
] as const;
const schemas = [
  "auth_capability_events",
  "auth_capability_native",
  "auth_capability_control",
  "auth_capability_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.AUTH_ACCOUNT_CAPABILITY_RUNNER_URL,
    marker = process.env.AUTH_ACCOUNT_CAPABILITY_RUNNER_MARKER,
    binary = process.env.AUTH_ACCOUNT_CAPABILITY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.AUTH_ACCOUNT_CAPABILITY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/auth_capability_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/auth_capability_runner_parity$/u.test(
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
    throw new Error("invalid auth account capability runner fixture");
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
          [name, "auth-capability-runner-parity:" + marker, roles, major],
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
  // Auth's full schema: the account capabilities are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(authModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO auth_capability_source_reader",
  );
  // A pass upserts the capability table; replay-only recovery truncates
  // nothing. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON auth_identity_account_capabilities TO auth_capability_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO auth_capability_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO auth_capability_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO auth_capability_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO auth_capability_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Auth's Identity capability subscription from its
// manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = authModule.createServices(createProjectionAwarePool(target), {});
  const matches = authModule.buildSubscriptions!(services).filter((s) => s.projectionName === identity);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "auth.identity-account-capability-projection",
    handlerKind: "projection",
    sourceContextName: "identity",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("auth", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (authModule.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "auth",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...authModule,
          eventSubscriptions: authModule.eventSubscriptions?.filter((s) => s.projectionName === identity),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the auth account capability lease");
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
// Every column, with the time as the server renders it.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      "SELECT tenant_id,account_id,capability_key,assignment_id,version,status,updated_at::text AS updated_at FROM auth_identity_account_capabilities ORDER BY tenant_id,account_id,capability_key",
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
  const dir = await mkdtemp(join(tmpdir(), "auth-capability-runner-"));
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
        if (!(await done)) throw new Error("auth account capability runner exited without receipt");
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
  "replays stored Identity capability grants into Auth natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing auth account capability fixture");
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
      const tenant = "tnt_auth_capability_fixture";
      const otherTenant = "tnt_auth_capability_other";
      const contextOf = (tenantId: string) =>
        ({
          tenantId,
          audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
        }) as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject, tenantId = tenant) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: contextOf(tenantId),
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (id: string) => "identity.account-capability-" + id;
      // A well-formed assignment of the stored event's tenant, overridden per case.
      const assign = (kind: "granted" | "revoked", id: string, data: Record<string, unknown>, tenantId = tenant) =>
        appendTo(
          stream(id),
          "identity.account-capability." + kind,
          {
            tenantId,
            accountId: "acc_a",
            capabilityKey: "support.evidence.any-case",
            assignmentId: "asg_" + id,
            version: 1,
            ...data,
          } as JsonObject,
          tenantId,
        );
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "auth-capability-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "auth-capability-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "auth-capability-incumbent", async (ctx) => {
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
        // The evidence capability is granted, revoked at version 2, and a
        // delayed version 1 grant and a repeated version 2 revoke are no-ops;
        // it is regranted at 3. A second key is granted at a large version
        // still within int4, a second tenant's grant of the same key keeps its
        // own row, and other Identity types pass by.
        await assign("granted", "a1", { version: 1 });
        await assign("revoked", "a1", { version: 2 });
        await assign("granted", "a1", { version: 1, assignmentId: "asg_stale" });
        await assign("granted", "a2", { capabilityKey: "seller.bulk-import", version: 1073741824 });
        await assign("granted", "t2", {}, otherTenant);
        await assign("revoked", "a1", { version: 2, assignmentId: "asg_same" });
        await assign("granted", "a1", { version: 3, assignmentId: "asg_regrant" });
        await appendTo("identity.account-acc_a", "identity.account.created", { accountId: "acc_a" });
        note("a", await probe());
        await ts("a");
        await parity();
        expect(
          (await rows(native)).map((r) => [r.tenant_id, r.capability_key, r.assignment_id, r.version, r.status]),
        ).toEqual([
          [tenant, "seller.bulk-import", "asg_a2", 1073741824, "granted"],
          [tenant, "support.evidence.any-case", "asg_regrant", 3, "granted"],
          [otherTenant, "support.evidence.any-case", "asg_t2", 1, "granted"],
        ]);
        console.info("a: grants, revokes, stale and equal versions, tenants and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await assign("revoked", "a2", { capabilityKey: "seller.bulk-import", version: 1073741825 });
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "auth-capability-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await assign("revoked", "a1", { version: 4 });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "auth-capability-native" });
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
        // incumbent's own sync does on its target.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await rows(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The parse's throws and PostgreSQL's rejection, each on its own
        // stream: no account (deferring a later valid grant), version 0, a
        // payload tenant other than the event's, a version as text, an event
        // stored under another tenant than its payload names, and a version
        // beyond int4. Each quarantines its stream while a1 keeps moving.
        await assign("granted", "q1", { accountId: undefined });
        await assign("granted", "q1", { accountId: "acc_q" });
        await assign("granted", "q2", { version: 0 });
        await assign("granted", "q3", { tenantId: otherTenant });
        await assign("granted", "q4", { version: "2" });
        await appendTo(
          stream("q5"),
          "identity.account-capability.granted",
          { tenantId: tenant, accountId: "acc_q", capabilityKey: "x", assignmentId: "asg_q5", version: 1 },
          otherTenant,
        );
        await assign("granted", "q6", { accountId: "acc_q6", version: 2147483648 });
        await assign("granted", "a1", { version: 5 });
        note("d", await probe());
        await ts("d");
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q3") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "auth-capability-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(stream("q3"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: the parse's throws and PostgreSQL's rejection quarantine the same streams; retries match");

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
  // The type filter passes over one fact.
  "a=applied 8 7",
  "b-incumbent=1",
  "b-native=applied 10 1",
  "r=applied 10 9",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 10 0",
  "g-steps=reset,completed",
  "g-after=applied 10 0",
  // Five throws and one rejection, the grant q1 defers and a1's revision.
  "d=applied 18 8",
  'd-blocked=[["identity.account-capability-q1",1],["identity.account-capability-q2",0],["identity.account-capability-q3",0],["identity.account-capability-q4",0],["identity.account-capability-q5",0],["identity.account-capability-q6",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  // Replay stops at the first blocked stream on each side.
  "e-steps=reset,recovery stalled",
  "e-incumbent=Projection group 'auth.auth-identity-account-capability-projection' cannot complete rebuild with blocked streams.",
  'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
];
