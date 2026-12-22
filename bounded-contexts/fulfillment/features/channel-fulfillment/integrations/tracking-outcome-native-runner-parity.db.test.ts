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
import { module as fulfillment } from "../../../index";

const name = "fulfillment_tracking_outcome_runner_parity";
const projectionName = "fulfillment-channel-tracking-writeback-subscription";
const key = projectionName + ":channels:v1";
const leaseName = "projection-group:fulfillment." + projectionName;
const REPORTED = "channels.tracking-writeback.reported";
const eventTypes = [REPORTED];
const channel = "platform_event_store_commits";
const roles = [
  "fulfillment_tracking_outcome_source_reader",
  "fulfillment_tracking_outcome_target_writer",
  "fulfillment_tracking_outcome_lease_writer",
] as const;
const schemas = [
  "fulfillment_tracking_outcome_events",
  "fulfillment_tracking_outcome_native",
  "fulfillment_tracking_outcome_control",
  "fulfillment_tracking_outcome_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.FULFILLMENT_TRACKING_OUTCOME_RUNNER_URL,
    marker = process.env.FULFILLMENT_TRACKING_OUTCOME_RUNNER_MARKER,
    binary = process.env.FULFILLMENT_TRACKING_OUTCOME_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.FULFILLMENT_TRACKING_OUTCOME_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/fulfillment_tracking_outcome_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/fulfillment_tracking_outcome_runner_parity$/u.test(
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
    throw new Error("invalid fulfillment tracking outcome runner fixture");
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
          [name, "fulfillment-tracking-outcome-runner-parity:" + marker, roles, major],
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
  // Fulfillment's full schema, its event store among it: the handler reads and
  // appends to package streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(fulfillment));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO fulfillment_tracking_outcome_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO fulfillment_tracking_outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO fulfillment_tracking_outcome_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO fulfillment_tracking_outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO fulfillment_tracking_outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO fulfillment_tracking_outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO fulfillment_tracking_outcome_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO fulfillment_tracking_outcome_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the projection from Fulfillment's manifest and its channel
// package runtime; the runner reads its source from a separate schema here so
// the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = fulfillment.createServices(createProjectionAwarePool(target), {});
  const matches = fulfillment.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "fulfillment.channel-tracking-writeback-subscription",
    handlerKind: "projection",
    sourceContextName: "channels",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("fulfillment", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "fulfillment",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...fulfillment,
          eventSubscriptions: fulfillment.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
          eventReactions: [],
          projectionGroups: fulfillment.projectionGroups?.filter((g) => g.projectionName === projectionName),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the fulfillment tracking outcome lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='channels' AND subscription_version=1`,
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
  const dir = await mkdtemp(join(tmpdir(), "fulfillment-tracking-outcome-runner-"));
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
        if (!(await done)) throw new Error("fulfillment tracking outcome runner exited without receipt");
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
  "records how telling a channel that an order shipped ended natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing fulfillment tracking outcome fixture");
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

      const channels = createPostgresEventStore({ pool: source });
      const packages = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_channels",
          audit: { performedByUserId: "usr_connector", forAccountId: "acc_connector" },
          ...extra,
        }) as EventStoreContext;
      const packageStream = (id: string) => "fulfillment.channel-package-" + id;
      const reports = (id: string) => "channels.tracking-writeback-" + id;
      const appendFact = async (id: string, eventType: string, payload: object = {}, extra?: object) => {
        await channels.appendToStream({
          streamId: reports(id),
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType, payload: payload as JsonObject }],
        });
      };
      // The same stored fact on a package's stream of both targets.
      const stored = async (id: string, type: string, payload: object) => {
        for (const store of packages)
          await store.appendToStream({
            streamId: packageStream(id),
            expectedVersion: "any",
            context: {
              tenantId: "tnt_package",
              audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
            } as EventStoreContext,
            events: [{ eventType: "fulfillment.channel-package." + type, payload: payload as JsonObject }],
          });
      };
      // An order of package `id`, as the dispatch, a retry and a report name it.
      const order = (id: string, n = 1) => ({
        recordId: `${id}-rec-${n}`,
        externalOrderReference: `${id}-ord-${n}`,
        attemptKey: `${id}-try-${n}`,
        kind: "tracking",
      });
      const dispatched = async (id: string, data: object = {}) => {
        await stored(id, "packed", { packageId: id, packageVersion: 1 });
        await stored(id, "dispatched", {
          packageId: id,
          batchId: "bat_" + id,
          purchaseRecordId: "pur_" + id,
          sellerAccountId: "acc_seller",
          occurredAt: "2026-12-01T00:00:00.000Z",
          packageVersion: 2,
          labelReference: "lbl_" + id,
          providerMode: "production",
          members: [{ ...order(id), connectionId: "con_1", providerKey: "tcgplayer", state: "pending", lines: [] }],
          ...data,
        });
      };
      const report = (id: string, data: object = {}, extra?: object, stream = id) =>
        appendFact(
          stream,
          REPORTED,
          {
            operationId: "ctw_" + id,
            connectionId: "con_1",
            sellerAccountId: "acc_seller",
            packageId: id,
            labelReference: "lbl_" + id,
            ...order(id),
            state: "applied",
            occurredAt: "2026-12-02T10:00:00.000Z",
            ...data,
          },
          extra,
        );
      const ts = (db = inc, c = otherControl, owner = "fulfillment-tracking-outcome-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "fulfillment-tracking-outcome-setup", (ctx) =>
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
      // The outcomes recorded so far: package, order, attempt, state and version.
      const outcomes = async () =>
        (await events(native))
          .filter((event) => event.event_type === "fulfillment.channel-package.write-back-recorded")
          .map((event) => {
            const data = JSON.parse(event.payload) as Record<string, unknown>;
            return [data.recordId, data.attemptKey, data.kind, data.state, data.packageVersion, data.reason]
              .filter((value) => value !== undefined)
              .join(" ");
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
        // Package a carries two orders, reported in one page, so the second is
        // recorded after the first. b's letter had no tracking and was refused.
        // c's report names no kind and says nothing in its reason. d is tried
        // again by its seller, and the first try is reported late. e's operation
        // is reported twice, on two streams. f was dispatched again. g keeps
        // numbers JavaScript renders its own way. h's package keeps no tenant or
        // account, so it takes the report's. Another type passes by.
        const trace = {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          parentSpanId: "b7ad6b7169203331",
          traceState: "vendor=1",
        };
        await dispatched("a", { members: [order("a"), "text", order("a", 2), null] });
        await dispatched("b", { members: [{ ...order("b"), kind: "shipped-no-tracking" }] });
        for (const id of ["c", "d", "e", "h"]) await dispatched(id);
        await stored("d", "write-back-retry-queued", { ...order("d"), labelReference: "lbl_d", attemptKey: "again" });
        await dispatched("f", { labelReference: "lbl_old" });
        await dispatched("f", { batchId: 0.1 + 0.2 });
        await dispatched("g", { purchaseRecordId: { at: 1e21, name: "\u2028é" }, sellerAccountId: null });
        for (const db of [native, inc])
          await db.query("UPDATE event_store_events SET tenant_id='',for_account_id='' WHERE stream_id=$1", [
            packageStream("h"),
          ]);
        await report("a", {}, { trace });
        await report("a", { ...order("a", 2), operationId: "ctw_a2", state: "unknown" });
        await report("b", { kind: "shipped-no-tracking", state: "rejected", reason: "not accepted" });
        await report("c", { kind: undefined, reason: "" });
        await report("d", { attemptKey: "again", operationId: "ctw_d2" });
        await report("d", { state: "rejected", reason: "late" });
        await report("e");
        await report("e", { state: "rejected" }, undefined, "e-again");
        await report("f");
        await report("g", { state: undefined, occurredAt: 1e-7 });
        await report("h", {}, { tenantId: "tnt_other" });
        await appendFact("a", "channels.tracking-writeback.claimed", { packageId: "a" });
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await outcomes()).toEqual([
          "a-rec-1 a-try-1 tracking applied 3",
          "a-rec-2 a-try-2 tracking unknown 4",
          "b-rec-1 b-try-1 shipped-no-tracking rejected 3 not accepted",
          "c-rec-1 c-try-1 tracking applied 3",
          "d-rec-1 again tracking applied 4",
          "d-rec-1 d-try-1 tracking rejected 5 late",
          "e-rec-1 e-try-1 tracking applied 3",
          "f-rec-1 f-try-1 tracking applied 5",
          "g-rec-1 g-try-1 tracking 3",
          "h-rec-1 h-try-1 tracking applied 3",
        ]);
        const kept = (id: string) => ({
          stream_id: packageStream(id),
          trace_id: null,
          performed_by_user_id: "usr_connector",
        });
        const appended = (await events(native)).filter((event) => event.event_type.endsWith(".write-back-recorded"));
        // The dispatch's tenant and account, the report's user and no trace.
        expect(appended[0]).toMatchObject({ ...kept("a"), tenant_id: "tnt_package", for_account_id: "acc_seller" });
        expect(appended.at(-1)).toMatchObject({
          ...kept("h"),
          tenant_id: "tnt_other",
          for_account_id: "acc_connector",
        });
        // A projection's ledger records no output, whatever its handler appends.
        for (const row of await ledger(native)) expect(row.output_global_positions).toBeNull();
        console.info("a: each report meets its dispatch, retry or recorded operation, and the filter");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each finds the operation the other recorded.
        await dispatched("x");
        await dispatched("y");
        await report("x");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "fulfillment-tracking-outcome-incumbent" });
        await report("y");
        await report("x", {}, undefined, "x-again");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "fulfillment-tracking-outcome-native" });
        await report("y", {}, undefined, "y-again");
        note("b-incumbent-again", String((await ts(native, control)).processed));
        await ts();
        await parity();
        expect((await outcomes()).slice(-2)).toEqual([
          "x-rec-1 x-try-1 tracking applied 3",
          "y-rec-1 y-try-1 tracking applied 3",
        ]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // Fulfillment's commits are not among the ones the wake registry has the
        // incumbent announce, and the worker tells the host the same. A host
        // told to announces its append, with no trace even from a traced report.
        await dispatched("w");
        await report("w", {}, { trace });
        await report("w", {}, undefined, "w-again");
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(await drainWakes()).toEqual([]);
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "event",
            emitted: "string",
            payload: {
              sourceContextName: "fulfillment",
              eventTypes: ["fulfillment.channel-package.write-back-recorded"],
            },
          },
        ]);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every report. Each operation is
        // recorded by now, so neither side appends anything again.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const settledEvents = await events(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "fulfillment-tracking-outcome-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await events(native)).toEqual(settledEvents);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay appends nothing again");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(settledEvents);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The package's stream moves between the handler's read and its append.
        // That page rolls back and quarantines nothing, and the same pass reads
        // the moved stream and records the outcome at its new version.
        await dispatched("i");
        await report("i");
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','fulfillment','fulfillment.channel-package','fulfillment.channel-package.write-back-recorded','{"operationId":"ctw_other"}',h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [packageStream("i")],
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
            if (waited > 400) throw new Error("the native append never waited for the package's stream");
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
        expect((await outcomes()).at(-1)).toBe("i-rec-1 i-try-1 tracking applied 4");
        console.info("i: a stream that moved under the command is decided again");

        // The ledger write after the append fails: the fact, the head and the
        // checkpoint all roll back with it.
        await dispatched("j");
        await report("j");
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

        // A report that comes before the dispatch it answers stalls both groups
        // and quarantines nothing, and so does one that is no object. The report
        // ahead of each in its page is applied. Each goes on once the dispatch
        // or the source is there.
        const stalls = async (label: string) => {
          note(label, await probe());
          await reposition(native);
          let refused = "applied";
          await ts().catch(() => {
            refused = "stalled";
          });
          await reposition(inc);
          note(label + "-incumbent", refused);
          await parity();
        };
        await dispatched("s0");
        await report("s0");
        await report("s1");
        await report("s0", {}, undefined, "s0-again");
        await stalls("s-early");
        await stored("s1", "packed", { packageId: "s1" });
        await stalls("s-packed");
        await dispatched("s1", { labelReference: "lbl_other" });
        await stalls("s-label");
        await dispatched("s1");
        await report("s2");
        await dispatched("s2");
        const rewrite = (payload: object) =>
          source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1 AND stream_version=1", [
            reports("s2"),
            JSON.stringify(payload),
          ]);
        const { rows: written } = await source.query<{ payload: object }>(
          "SELECT payload FROM event_store_events WHERE stream_id=$1",
          [reports("s2")],
        );
        await rewrite([]);
        await stalls("s-data");
        await rewrite(written[0]!.payload);
        note("s-mended", await probe());
        await ts();
        await parity();
        expect((await outcomes()).slice(-3).map((outcome) => outcome.split(" ")[0])).toEqual([
          "s0-rec-1",
          "s1-rec-1",
          "s2-rec-1",
        ]);
        // So does a package fact that is a list, which the store refuses to read.
        await dispatched("s3");
        const replace = async (from: string, to: string) => {
          for (const db of [native, inc])
            expect(
              (
                await db.query(
                  "UPDATE event_store_events SET payload=$3::jsonb WHERE stream_id=$1 AND stream_version=1 AND payload=$2::jsonb RETURNING 1",
                  [packageStream("s3"), from, to],
                )
              ).rows,
            ).toHaveLength(1);
        };
        const { rows: first } = await native.query<{ payload: object }>(
          "SELECT payload FROM event_store_events WHERE stream_id=$1 AND stream_version=1",
          [packageStream("s3")],
        );
        await replace(JSON.stringify(first[0]!.payload), "[]");
        await report("s3");
        await stalls("s-list");
        await replace("[]", JSON.stringify(first[0]!.payload));
        note("s-listed", await probe());
        await ts();
        await parity();
        expect((await outcomes()).at(-1)).toBe("s3-rec-1 s3-try-1 tracking applied 3");
        console.info("s: a report before its dispatch and a failed read stall");

        // What the handler throws, each on its own stream: orders that are text
        // (deferring a later report), a null order before the one reported, and
        // a package whose versions have a gap. Package k moves on.
        await dispatched("q1", { members: "q1-rec-1" });
        await dispatched("q2", { members: [null, order("q2")] });
        await dispatched("q3");
        for (const db of [native, inc]) {
          await db.query("UPDATE event_store_events SET stream_version=3 WHERE stream_id=$1 AND stream_version=2", [
            packageStream("q3"),
          ]);
          await db.query("UPDATE event_store_streams SET current_version=3 WHERE stream_id=$1", [packageStream("q3")]);
        }
        await dispatched("k");
        for (const id of ["q1", "q1", "q2", "q3", "k"]) await report(id);
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              String(b.stream_id).slice(reports("").length),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (id: string) =>
          String(
            (
              await leased(otherControl, "fulfillment-tracking-outcome-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(reports(id), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: reports("q3") }));
        note("d-retry-incumbent", await retryIncumbent("q3"));
        note("d-retry-none", await probe({ retry: reports("none_blocked") }));
        await parity();
        // The orders are corrected: a retry records the outcome and settles the
        // deferred report, which finds it recorded.
        for (const db of [native, inc])
          await db.query(
            "UPDATE event_store_events SET payload=jsonb_set(payload,'{members}',$2::jsonb) WHERE stream_id=$1 AND stream_version=2",
            [packageStream("q1"), JSON.stringify([order("q1")])],
          );
        note("d-late", await probe({ retry: reports("q1") }));
        note("d-late-incumbent", await retryIncumbent("q1"));
        await parity();
        expect((await outcomes()).at(-1)).toBe("q1-rec-1 q1-try-1 tracking applied 3");
        console.info("d: the throws quarantine the same streams; a retry appends");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "fulfillment-tracking-outcome-incumbent", (ctx) =>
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
        "a=applied 12 11",
        "b-incumbent=1",
        "b-native=applied 15 2",
        "b-incumbent-again=1",
        "w=applied 18 2",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 18 0",
        "g-steps=reset,completed",
        "g-after=applied 18 0",
        "i-raced=applied 19 1",
        "i-again=applied 19 0",
        "j-refused=page refused",
        "j-again=applied 20 1",
        "s-early=page refused",
        "s-early-incumbent=stalled",
        "s-packed=page refused",
        "s-packed-incumbent=stalled",
        "s-label=page refused",
        "s-label-incumbent=stalled",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-mended=applied 24 3",
        "s-list=page refused",
        "s-list-incumbent=stalled",
        "s-listed=applied 25 1",
        "d=applied 30 5",
        'd-blocked=[["q1",1],["q2",0],["q3",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late=resolved",
        "d-late-incumbent=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'fulfillment.fulfillment-channel-tracking-writeback-subscription' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
