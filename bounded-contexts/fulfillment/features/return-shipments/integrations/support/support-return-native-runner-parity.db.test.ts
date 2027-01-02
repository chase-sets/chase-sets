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
import { module as fulfillmentModule } from "../../../../index";

const name = "fulfillment_support_return_runner_parity";
const projection = "fulfillment-support-return-source-projection";
const key = projection + ":platform-operations:v2";
const leaseName = "projection-group:fulfillment." + projection;
// The manifest subscription's order.
const eventTypes = [
  "support.support-request.opened",
  "support.support-request.affected-line-items-recorded",
  "support.support-request.remedy-authorized.v1",
  "support.support-request.resolved",
  "support.support-request.cancelled",
];
const roles = [
  "fulfillment_support_return_source_reader",
  "fulfillment_support_return_target_writer",
  "fulfillment_support_return_lease_writer",
] as const;
const schemas = [
  "fulfillment_support_return_events",
  "fulfillment_support_return_native",
  "fulfillment_support_return_control",
  "fulfillment_support_return_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.FULFILLMENT_SUPPORT_RETURN_RUNNER_URL,
    marker = process.env.FULFILLMENT_SUPPORT_RETURN_RUNNER_MARKER,
    binary = process.env.FULFILLMENT_SUPPORT_RETURN_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.FULFILLMENT_SUPPORT_RETURN_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/fulfillment_support_return_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/fulfillment_support_return_runner_parity$/u.test(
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
    throw new Error("invalid fulfillment support return runner fixture");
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
          [name, "fulfillment-support-return-runner-parity:" + marker, roles, major],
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
  // Fulfillment's full schema: the return sources and the label work are in it.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(fulfillmentModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO fulfillment_support_return_source_reader",
  );
  // A pass upserts the return sources and queues label work, which it never
  // changes; replay-only recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON fulfillment_support_return_sources,fulfillment_support_return_remedy_sources TO fulfillment_support_return_target_writer;
        GRANT SELECT,INSERT ON fulfillment_support_return_label_work TO fulfillment_support_return_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO fulfillment_support_return_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO fulfillment_support_return_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO fulfillment_support_return_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO fulfillment_support_return_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Fulfillment's support return subscription from its
// manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = fulfillmentModule.createServices(createProjectionAwarePool(target), {});
  const matches = fulfillmentModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "fulfillment.support-return-source-projection",
    handlerKind: "projection",
    sourceContextName: "platform-operations",
    subscriptionVersion: 2,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("fulfillment", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (fulfillmentModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "fulfillment",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...fulfillmentModule,
          eventSubscriptions: fulfillmentModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the fulfillment support return lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='platform-operations' AND subscription_version=2`,
    [key, projection],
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
// Every column, the times as the server renders them. The queue's own times are
// its writer's clock, so only their relation is compared.
async function rows(db: PgQueryable) {
  const read = async (sql: string) => (await db.query(sql)).rows as Record<string, unknown>[];
  return {
    cases: await read("SELECT t::text AS row FROM fulfillment_support_return_sources t ORDER BY 1"),
    remedies: await read("SELECT t::text AS row FROM fulfillment_support_return_remedy_sources t ORDER BY 1"),
    work: await read(
      `SELECT support_request_id,operation,flow_type,resolved_at::text AS resolved_at,context_json,attempts,
        due_at=queued_at AS due_at_once FROM fulfillment_support_return_label_work ORDER BY 1,2`,
    ),
  };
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
      [projection],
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
  const dir = await mkdtemp(join(tmpdir(), "fulfillment-support-return-runner-"));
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
        if (!(await done)) throw new Error("fulfillment support return runner exited without receipt");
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
  "replays stored support cases into Fulfillment's return sources natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing fulfillment support return fixture");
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
        tenantId: "tnt_fulfillment_support_return_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject, trace?: EventStoreContext["trace"]) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: trace ? { ...context, trace } : context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (id: string) => "support.support-request-" + id;
      const fact = (id: string, name: string, data: Record<string, unknown>, trace?: EventStoreContext["trace"]) =>
        appendTo(stream(id), "support.support-request." + name, { supportRequestId: id, ...data } as JsonObject, trace);
      const opened = (id: string, orderId: unknown = "ord_" + id) =>
        fact(id, "opened", { orderId, openedAt: "2026-07-14T09:30:00.123Z", flowType: "return-request" });
      const resolved = (id: string, resolutionType: string, trace?: EventStoreContext["trace"]) =>
        fact(
          id,
          "resolved",
          { flowType: "return-request", resolution: { resolutionType, resolvedAt: "2026-07-15T12:00:00.000Z" } },
          trace,
        );
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "fulfillment-support-return-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "fulfillment-support-return-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "fulfillment-support-return-incumbent", async (ctx) => {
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
        // sup_a names its lines and is resolved with a return, traced. sup_b's
        // remedy is authorized before it is resolved with a refund that returns
        // nothing. sup_c is cancelled without ever being opened, and sup_d is
        // resolved with a return twice. Lines of a missing case update nothing,
        // and another type passes by.
        await opened("sup_a");
        await opened("sup_b");
        await fact("sup_a", "affected-line-items-recorded", {
          affectedLineItems: [{ lineId: " oli_1 ", quantity: 1 }, { lineId: "oli_\u00e9" }],
        });
        await fact("sup_b", "remedy-authorized.v1", {
          remedyId: "rmd_own",
          returnDirective: "return-to-platform",
          occurredAt: "2026-07-14T10:00:00Z",
        });
        await resolved("sup_a", "return-for-refund", {
          traceId: "0af7651916cd43dd8448eb211c80319c" as never,
          spanId: "b7ad6b7169203331" as never,
          traceState: "vendor=1",
        });
        await resolved("sup_b", "full-refund");
        await fact("sup_c", "cancelled", { reason: "buyer changed their mind" });
        await fact("sup_missing", "affected-line-items-recorded", { affectedLineItems: [] });
        await fact("sup_a", "closed", { closedAt: "2026-07-16T00:00:00.000Z" });
        await resolved("sup_d", "return-for-refund");
        await fact("sup_d", "resolved", {
          flowType: "product-damaged",
          resolution: { resolutionType: "return-for-refund", resolvedAt: "2026-07-16T12:00:00.000Z" },
        });
        note("a", await probe());
        await ts("a");
        await parity();
        const first = await rows(native);
        expect(first.cases).toHaveLength(2);
        expect(first.remedies).toHaveLength(3);
        const audit = context.audit;
        expect(first.work).toEqual([
          {
            support_request_id: "sup_a",
            operation: "issue",
            flow_type: "return-request",
            resolved_at: "2026-07-15 12:00:00+00",
            context_json: {
              tenantId: context.tenantId,
              audit,
              trace: {
                traceId: "0af7651916cd43dd8448eb211c80319c",
                spanId: "b7ad6b7169203331",
                traceState: "vendor=1",
              },
            },
            attempts: 0,
            due_at_once: true,
          },
          {
            support_request_id: "sup_c",
            operation: "void",
            flow_type: null,
            resolved_at: null,
            context_json: { tenantId: context.tenantId, audit, trace: {} },
            attempts: 0,
            due_at_once: true,
          },
          {
            support_request_id: "sup_d",
            operation: "issue",
            flow_type: "return-request",
            resolved_at: "2026-07-15 12:00:00+00",
            context_json: { tenantId: context.tenantId, audit, trace: {} },
            attempts: 0,
            due_at_once: true,
          },
        ]);
        console.info("a: sources, remedies, queued labels and voids with their contexts, and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await fact("sup_d", "affected-line-items-recorded", { affectedLineItems: [{ lineId: "oli_9" }] });
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "fulfillment-support-return-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await opened("sup_d");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "fulfillment-support-return-native" });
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
        // incumbent's own sync does on its target. Work the job has settled since
        // stays settled. sup_d's lines arrived before the case did, so only the
        // replay finds the row they belong to.
        for (const db of [native, inc])
          await db.query(
            "UPDATE fulfillment_support_return_label_work SET attempts=1, due_at=NULL WHERE support_request_id<>'sup_c'",
          );
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        const replayed = await rows(native);
        expect({ ...replayed, cases: [] }).toEqual({ ...kept, cases: [] });
        expect(kept.cases[2]).toEqual({ row: '(sup_d,ord_sup_d,[],"2026-07-14 09:30:00.123+00")' });
        expect(replayed.cases).toEqual([
          ...kept.cases.slice(0, 2),
          { row: '(sup_d,ord_sup_d,"[""oli_9""]","2026-07-14 09:30:00.123+00")' },
        ]);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(replayed);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL's rejections and the handler's throws, each on its own
        // stream: a case without an order (deferring its lines), a time that is
        // none, lines that are no list, a resolution that is missing, and an id
        // without a suffix. Each failure quarantines its stream while sup_a keeps
        // moving, and none leaves work behind.
        await opened("sup_q1", null);
        await fact("sup_q1", "affected-line-items-recorded", { affectedLineItems: [] });
        await fact("sup_q2", "resolved", {
          flowType: "return-request",
          resolution: { resolutionType: "return-for-refund", resolvedAt: "soon" },
        });
        await fact("sup_q3", "affected-line-items-recorded", { affectedLineItems: "oli_1" });
        await fact("sup_q4", "resolved", { flowType: "return-request" });
        await resolved("sup_", "return-for-refund");
        await opened("sup_a", "ord_moved");
        note("d", await probe());
        await ts("d");
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("sup_q2") }));
        note("d-retry-none", await probe({ retry: stream("sup_none") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "fulfillment-support-return-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(stream("sup_q2"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: PostgreSQL's rejections and the handler's throws quarantine the same streams; retries match");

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
        "a=applied 11 10",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 13 1",
        "r=applied 13 12",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 13 0",
        "g-steps=reset,completed",
        "g-after=applied 13 0",
        "d=applied 20 7",
        'd-blocked=[["support.support-request-sup_",0],["support.support-request-sup_q1",1],["support.support-request-sup_q2",0],["support.support-request-sup_q3",0],["support.support-request-sup_q4",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'fulfillment.fulfillment-support-return-source-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
