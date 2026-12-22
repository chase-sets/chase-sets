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
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as settlementModule } from "../../../../index";

const name = "settlement_support_hold_facts_runner_parity";
const projectionName = "settlement-support-hold-lifecycle-projection";
const key = projectionName + ":platform-operations:v1";
const leaseName = "projection-group:settlement." + projectionName;
const eventTypes = ["opened", "resolved", "closed", "cancelled"].map((type) => "support.support-request." + type);
const channel = "platform_event_store_commits";
const roles = [
  "settlement_support_hold_facts_source_reader",
  "settlement_support_hold_facts_target_writer",
  "settlement_support_hold_facts_lease_writer",
] as const;
const schemas = [
  "settlement_support_hold_facts_events",
  "settlement_support_hold_facts_native",
  "settlement_support_hold_facts_control",
  "settlement_support_hold_facts_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SETTLEMENT_SUPPORT_HOLD_FACTS_RUNNER_URL,
    marker = process.env.SETTLEMENT_SUPPORT_HOLD_FACTS_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_SUPPORT_HOLD_FACTS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_SUPPORT_HOLD_FACTS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_support_hold_facts_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_support_hold_facts_runner_parity$/u.test(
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
    throw new Error("invalid settlement support hold facts runner fixture");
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
          [name, "settlement-support-hold-facts-runner-parity:" + marker, roles, major],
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
  // Settlement's full schema, its event store among it: the command reads and
  // appends to hold streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(settlementModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO settlement_support_hold_facts_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO settlement_support_hold_facts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO settlement_support_hold_facts_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO settlement_support_hold_facts_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO settlement_support_hold_facts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO settlement_support_hold_facts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO settlement_support_hold_facts_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO settlement_support_hold_facts_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the projection from Settlement's manifest and its hold
// aggregate; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = settlementModule.createServices(createProjectionAwarePool(target), {});
  const matches = settlementModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "settlement.support-hold-lifecycle-projection",
    handlerKind: "projection",
    sourceContextName: "platform-operations",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("settlement", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "settlement",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...settlementModule,
          eventSubscriptions: settlementModule.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
          eventReactions: [],
          projectionGroups: settlementModule.projectionGroups?.filter((g) => g.projectionName === projectionName),
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only" });
  expect(group?.handlerKind).not.toBe("reaction");
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the settlement support hold facts lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='platform-operations' AND subscription_version=1`,
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time.
async function events(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; event_type: string; payload: string; trace_id: string | null }>(
      `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
    )
  ).rows;
}
// A rolled back append spends positions. The next one then follows the last event.
async function reposition(db: PgQueryable) {
  await db.query(
    "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
  );
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
    )
  ).rows;
}
// The row count of every table: a command that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const { rows } = await db.query<{ name: string }>(
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const { rows: counted } = await db.query(
    rows.map(({ name }) => `SELECT '${name}' AS name,count(*)::int AS count FROM "${name}"`).join(" UNION ALL "),
  );
  return counted;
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
      [projectionName],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "settlement-support-hold-facts-runner-"));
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
        if (!(await done)) throw new Error("settlement support hold facts runner exited without receipt");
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
  "places and ends a support case's hold natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing settlement support hold facts fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: unknown[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        // An untraced append's correlation is its first event's id.
        const minted = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(String(rest.correlationId));
        wakes.push({ ...rest, correlationId: minted ? "event" : rest.correlationId, emitted: typeof emittedAt });
      });
      await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return wakes.splice(0);
      };

      const support = createPostgresEventStore({ pool: source });
      const holds = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_support_hold_facts_fixture",
          audit: { performedByUserId: "usr_agent", forAccountId: "acc_support" },
          ...extra,
        }) as EventStoreContext;
      const request = (id: string) => "support.support-request-" + id;
      const hold = (id: string) => "settlement.support-hold-lifecycle-hold_" + id;
      const appendFact = async (id: string, type: string, data: Record<string, unknown> = {}, extra?: object) => {
        await support.appendToStream({
          streamId: request(id),
          expectedVersion: "any",
          context: context(extra),
          events: [
            {
              eventType: "support.support-request." + type,
              payload: { supportRequestId: "sup_" + id, ...data } as JsonObject,
            },
          ],
        });
      };
      const opened = (id: string, data: Record<string, unknown> = {}, extra?: object) =>
        appendFact(
          id,
          "opened",
          {
            orderId: "ord_" + id,
            buyerAccountId: "acc_buyer",
            sellerAccountId: "acc_seller",
            flowType: "item-not-received",
            openedAt: "2026-12-01T10:00:00.000Z",
            description: "kept out",
            ...data,
          },
          extra,
        );
      const resolved = (id: string, resolutionType: unknown, data: object = {}, extra?: object) =>
        appendFact(
          id,
          "resolved",
          { resolution: { resolutionType, resolvedAt: "2026-12-02T10:00:00.000Z", ...data } },
          extra,
        );
      const closed = (id: string, closedAt: unknown = "2026-12-03T10:00:00.000Z", data: object = {}) =>
        appendFact(id, "closed", { closedAt, ...data });
      const cancelled = (id: string) => appendFact(id, "cancelled", { cancelledAt: "2026-12-04T10:00:00+02:00" });
      // The same stored fact on a hold's stream of both targets.
      const stored = async (id: string, eventType: string, payload: JsonObject) => {
        for (const store of holds)
          await store.appendToStream({
            streamId: hold(id),
            expectedVersion: "any",
            context: context(),
            events: [{ eventType, payload }],
          });
      };
      const ts = (db = inc, c = otherControl, owner = "settlement-support-hold-facts-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "settlement-support-hold-facts-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // Each hold's facts: the kind, and why it ended.
      const facts = async () =>
        (await events(native)).map((event) => {
          const data = JSON.parse(event.payload) as Record<string, unknown>;
          return [
            event.stream_id.slice(hold("").length),
            event.event_type.split(".")[2],
            ...[data.resolutionType ?? data.releaseReason].filter((reason) => reason !== undefined),
          ].join(" ");
        });
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // Each way a hold ends: two refunds spend it, another resolution, a
        // close and a cancellation release it. A trailing close, a case opened
        // twice and an end without a hold append nothing, whatever else such an
        // end holds. Members are trimmed, times are kept as they stand, and
        // another type passes by.
        const trace = {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          parentSpanId: "b7ad6b7169203331",
          traceState: "vendor=1",
        };
        await opened("a", { orderId: " ord_a\u2003", flowType: "\ufeffitem-not-as-described ", holdId: "ignored" });
        await opened("b", { openedAt: "2026-12-01T12:00:00.5+02:00" }, { trace });
        await opened("c");
        await opened("d", { supportRequestId: "sup_sup_d" });
        await opened("e", { supportRequestId: "e " });
        await opened("e", { supportRequestId: "sup_e", flowType: "again" });
        await appendFact("a", "escalated", { escalatedAt: "2026-12-01T11:00:00.000Z" });
        await resolved("a", " full-refund\n");
        await closed("a");
        await resolved("b", "cancel-order", { resolvedAt: "2026-12-02T10:00:00Z" }, { trace });
        await resolved("c", "Full-Refund");
        await closed("d", undefined, { supportRequestId: "sup_sup_d" });
        await cancelled("e");
        await opened("e");
        await closed("none", 5);
        await resolved("none", null);
        await appendFact("none", "resolved", { resolution: "text" });
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await facts()).toEqual([
          "a placed",
          "b placed",
          "c placed",
          "sup_d placed",
          "e placed",
          "a consumed full-refund",
          "b consumed cancel-order",
          "c released support-resolved",
          "sup_d released support-closed",
          "e released support-cancelled",
        ]);
        expect(JSON.parse((await events(native))[0]!.payload)).toEqual({
          factSchemaVersion: 1,
          holdId: "hold_a",
          supportRequestId: "sup_a",
          orderId: "ord_a",
          buyerAccountId: "acc_buyer",
          sellerAccountId: "acc_seller",
          flowType: "item-not-as-described",
          occurredAt: "2026-12-01T10:00:00.000Z",
        });
        expect((await events(native)).filter((event) => event.trace_id !== null)).toMatchObject([
          { event_type: "settlement.support-hold.placed.v1", trace_id: trace.traceId },
          { event_type: "settlement.support-hold.consumed.v1", trace_id: trace.traceId },
        ]);
        // A projection's ledger records no output, whatever its handler appends.
        for (const row of await ledger(native)) expect(row.output_global_positions).toBeNull();
        console.info("a: each end of a hold, repeats, ends without one and filters");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each ends a hold the other placed.
        await opened("f");
        note("b-placed", await probe());
        await resolved("f", "partial-refund");
        await opened("g");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "settlement-support-hold-facts-incumbent" });
        await closed("g");
        // The end the incumbent recorded is found natively.
        await closed("f");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "settlement-support-hold-facts-native" });
        await ts();
        await parity();
        expect((await facts()).slice(-4)).toEqual([
          "f placed",
          "f consumed partial-refund",
          "g placed",
          "g released support-closed",
        ]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Settlement as a wake context notifies as the incumbent does.
        await opened("h", {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await closed("h");
        await closed("h");
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "0af7651916cd43dd8448eb211c80319c",
            payload: { sourceContextName: "settlement", eventTypes: ["settlement.support-hold.placed.v1"] },
          },
          {
            correlationId: "event",
            emitted: "string",
            payload: { eventTypes: ["settlement.support-hold.released.v1"] },
          },
        ]);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every case. The holds stand as they
        // ended, so neither side appends anything again.
        await opened("i");
        note("f-placed", await probe());
        await ts();
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "settlement-support-hold-facts-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await events(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay appends nothing again");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The hold's stream moves between the command's load and its append.
        // That page rolls back and quarantines nothing, and the same pass
        // applies the close again by itself: it loads the moved stream and
        // releases the hold with the routing that now stands.
        await closed("i");
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','settlement','settlement.support-hold-lifecycle','settlement.support-hold.placed.v1',$2::jsonb,h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [
              hold("i"),
              JSON.stringify({
                holdId: "hold_i",
                supportRequestId: "sup_i",
                orderId: "ord_moved",
                buyerAccountId: "acc_buyer",
                sellerAccountId: "acc_seller",
                flowType: "moved",
              }),
            ],
          );
        const held = await native.connect();
        let raced: Promise<string>;
        try {
          await held.query("BEGIN");
          await move(held);
          raced = probe();
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
              [roles[1]],
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the hold's stream");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await held.query("COMMIT");
        } catch (error) {
          await held.query("ROLLBACK");
          throw error;
        } finally {
          held.release();
        }
        note("i-raced", await raced);
        expect((await quarantineDetail(native)).poison).toEqual([]);
        note("i-again", await probe());
        await move(inc);
        await ts();
        await parity();
        expect(JSON.parse((await events(native)).at(-1)!.payload)).toMatchObject({
          orderId: "ord_moved",
          releaseReason: "support-closed",
        });
        console.info("i: a stream that moved under the command is decided again");

        // The ledger write after the append fails: the fact, the head and the
        // checkpoint all roll back with it.
        await opened("j");
        const unapplied = { events: await events(native), heads: await heads(native), at: await checkpoint(native) };
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await events(native)).toEqual(unapplied.events);
        expect(await heads(native)).toEqual(unapplied.heads);
        expect((await checkpoint(native))?.pos).toEqual(unapplied.at?.pos);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        // The refused append spent a position, which the incumbent did not.
        await reposition(native);
        note("j-again", await probe());
        await ts();
        await parity();
        console.info("j: an append commits only with its ledger row");

        // A time the port cannot say JavaScript reads, and a payload that is no
        // object, stall the group before the fact until the source is mended.
        // The incumbent stalls on the second alone.
        await opened("s");
        note("s-placed", await probe());
        await closed("s", 5);
        note("s-time", await probe());
        await source.query(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{closedAt}','\"2026-12-03T10:00:00.000Z\"') WHERE stream_id=$1 AND stream_version=2",
          [request("s")],
        );
        await opened("t");
        const { rows: whole } = await source.query<{ payload: string }>(
          "SELECT payload::text AS payload FROM event_store_events WHERE stream_id=$1",
          [request("t")],
        );
        await source.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [request("t")]);
        note("s-data", await probe());
        await reposition(native);
        let refused = "applied";
        await ts().catch(() => {
          refused = "stalled";
        });
        note("s-data-incumbent", refused);
        await reposition(inc);
        await source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1", [
          request("t"),
          whole[0]!.payload,
        ]);
        note("s-mended", await probe());
        await ts();
        expect((await facts()).slice(-3)).toEqual(["s placed", "s released support-closed", "t placed"]);
        await parity();
        console.info("s: a time this port does not judge and a payload that is no object stall");

        // The command's rejections, each on its own case: a blank flow
        // (deferring a later close), no order, no time, an id that is a number,
        // no resolution, a resolution that is not text, a blank time on a
        // placed hold, a hold with a fact the aggregate does not know and one
        // whose ignored fact holds a list, which the store refuses to read.
        // Case k keeps moving.
        await stored("q8", "settlement.support-hold.archived.v1", {});
        await stored("q9", "settlement.support-hold.released.v1", {});
        for (const db of [native, inc])
          await db.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [hold("q9")]);
        await opened("q1", { flowType: " " });
        await closed("q1");
        await opened("q2", { orderId: null });
        await opened("q3", { openedAt: null });
        await opened("q4", { supportRequestId: 4 });
        await appendFact("q5", "resolved", { resolution: null });
        await opened("q6");
        await resolved("q6", null);
        await opened("q7");
        await closed("q7", "  ");
        await opened("q8");
        await opened("q9");
        await opened("k");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              String(b.stream_id).slice(request("").length),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (id: string) =>
          String(
            (
              await leased(otherControl, "settlement-support-hold-facts-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(request(id), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: request("q2") }));
        note("d-retry-incumbent", await retryIncumbent("q2"));
        note("d-retry-none", await probe({ retry: request("none_blocked") }));
        await parity();
        // The case's flow is corrected: a retry places its hold and settles the
        // deferred close, which releases it.
        await source.query(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{flowType}','\"corrected\"') WHERE stream_id=$1 AND stream_version=1",
          [request("q1")],
        );
        note("d-late", await probe({ retry: request("q1") }));
        note("d-late-incumbent", await retryIncumbent("q1"));
        await parity();
        expect((await facts()).slice(-2)).toEqual(["q1 placed", "q1 released support-closed"]);
        console.info("d: the command's throws quarantine the same cases; a retry appends");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "settlement-support-hold-facts-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 17 16",
        "b-placed=applied 18 1",
        "b-incumbent=2",
        "b-native=applied 22 2",
        "w=applied 25 3",
        "f-placed=applied 26 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 26 0",
        "g-steps=reset,completed",
        "g-after=applied 26 0",
        "i-raced=applied 27 1",
        "i-again=applied 27 0",
        "j-refused=page refused",
        "j-again=applied 28 1",
        "s-placed=applied 29 1",
        "s-time=page refused",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-mended=applied 31 2",
        "d=applied 44 13",
        'd-blocked=[["q1",1],["q2",0],["q3",0],["q4",0],["q5",0],["q6",0],["q7",0],["q8",0],["q9",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late=resolved",
        "d-late-incumbent=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'settlement.settlement-support-hold-lifecycle-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
