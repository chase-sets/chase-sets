import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
import { module as platformOperations } from "../../../../index";
import { SUPPORT_DEADLINE_LAUNCH_POLICY_VALUE } from "../../domain/support-deadline-policy";

const name = "support_hold_collision_runner_parity";
const projectionName = "support-inventory-hold-collision";
const key = projectionName + ":inventory:v1";
const leaseName = "projection-group:platform-operations." + projectionName;
const eventTypes = ["inventory.reservation.released"];
const channel = "platform_event_store_commits";
const roles = [
  "support_hold_collision_source_reader",
  "support_hold_collision_target_writer",
  "support_hold_collision_lease_writer",
] as const;
const schemas = [
  "support_hold_collision_events",
  "support_hold_collision_native",
  "support_hold_collision_control",
  "support_hold_collision_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SUPPORT_HOLD_COLLISION_RUNNER_URL,
    marker = process.env.SUPPORT_HOLD_COLLISION_RUNNER_MARKER,
    binary = process.env.SUPPORT_HOLD_COLLISION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SUPPORT_HOLD_COLLISION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/support_hold_collision_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/support_hold_collision_runner_parity$/u.test(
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
    throw new Error("invalid support hold collision runner fixture");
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
          [name, "support-hold-collision-runner-parity:" + marker, roles, major],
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
  // Platform Operations' full schema, its event store among it: the commands
  // read and append to support request streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(platformOperations));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO support_hold_collision_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT ON support_order_sources,support_shipment_sources,support_order_affected_line_amounts,platform_policy_documents TO support_hold_collision_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO support_hold_collision_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO support_hold_collision_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO support_hold_collision_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO support_hold_collision_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO support_hold_collision_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO support_hold_collision_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO support_hold_collision_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the reaction from Platform Operations' manifest and its
// support request runtime; the runner reads its source from a separate schema
// here so the native side can hold a read-only source role. Each call has
// services of its own, as the runtime keeps a policy for up to a second.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const matches = platformOperations.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "platform-operations." + projectionName,
    handlerKind: "reaction",
    sourceContextName: "inventory",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("platform-operations", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
  const groups = (platformOperations.projectionGroups ?? []).filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "platform-operations",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...platformOperations,
          eventSubscriptions: [],
          eventReactions: platformOperations.eventReactions?.filter((r) => r.reactionName === projectionName),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", handlerKind: "reaction" });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the support hold collision lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='inventory' AND subscription_version=1`,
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
  const dir = await mkdtemp(join(tmpdir(), "support-hold-collision-runner-"));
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
        if (!(await done)) throw new Error("support hold collision runner exited without receipt");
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
  "opens and resolves a displaced order's support request natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing support hold collision fixture");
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

      const inventory = createPostgresEventStore({ pool: source });
      const targets = [native, inc];
      const cases = targets.map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_support_hold_collision_fixture",
          audit: { performedByUserId: "usr_agent", forAccountId: "acc_seller" },
          ...extra,
        }) as EventStoreContext;
      const reservation = (label: string) => "inventory.reservation-" + label;
      // The support request a reservation's release opens.
      const request = (label: string) =>
        "support.support-request-sup_" +
        createHash("sha256")
          .update("inventory.reservation.released:" + label)
          .digest("hex")
          .slice(0, 26);
      const appendFact = async (label: string, type: string, payload: JsonObject, extra?: object) => {
        await inventory.appendToStream({
          streamId: reservation(label),
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType: "inventory.reservation." + type, payload }],
        });
      };
      // A reservation released for its own order, ord_<label>.
      const released = (label: string, data: Record<string, unknown> = {}, extra?: object) =>
        appendFact(
          label,
          "released",
          {
            reservationRequestId: label,
            holdId: "hld_" + label,
            orderId: "ord_" + label,
            sellerAccountId: "acc_seller",
            releasedAt: "2026-12-02T10:00:00.000Z",
            releaseReason: "hold-collision",
            ...data,
          } as JsonObject,
          extra,
        );
      // As if these streams' events had been recorded longer ago than one waits for
      // what it needs of another projection.
      const aged = (...streams: string[]) =>
        source.query(
          "UPDATE event_store_events SET recorded_at=recorded_at-interval '16 minutes' WHERE stream_id=ANY($1::text[])",
          [streams],
        );
      type Page = Readonly<{
        total?: string;
        returns?: unknown;
        delivered?: readonly (string | null)[];
        lines?: readonly (readonly [string, string, string | null])[];
      }>;
      // Platform Operations' page of an order, the same on both targets.
      const placed = async (label: string, page: Page = {}) => {
        const id = "ord_" + label;
        const { total = "20.50", returns = [], delivered = [], lines = [["line_1", "20.50", "USD"]] } = page;
        for (const db of targets) {
          await db.query(
            `INSERT INTO support_order_sources (order_id,buyer_account_id,seller_account_id,status,total_amount,return_context,created_at,updated_at)
              VALUES ($1,'acc_buyer','acc_seller','placed',$2,$3::text::jsonb,now(),now())`,
            [id, total, JSON.stringify(returns)],
          );
          for (const [i, at] of delivered.entries())
            await db.query(
              `INSERT INTO support_shipment_sources (shipment_id,order_id,buyer_account_id,seller_account_id,status,created_at,updated_at,delivered_at)
                VALUES ($1,$2,'acc_buyer','acc_seller','delivered',now(),now(),$3)`,
              [`shp_${label}_${i}`, id, at],
            );
          for (const [line, amount, currency] of lines)
            await db.query(
              "INSERT INTO support_order_affected_line_amounts (order_id,line_id,amount,currency_code) VALUES ($1,$2,$3,$4)",
              [id, line, amount, currency],
            );
        }
      };
      // A support request event another command appended, on both targets.
      const caseFact = async (label: string, type: string, payload: Record<string, unknown> = {}) => {
        for (const store of cases)
          await store.appendToStream({
            streamId: request(label),
            expectedVersion: "any",
            context: context(),
            events: [{ eventType: "support.support-request." + type, payload: payload as JsonObject }],
          });
      };
      // Takes a support request back to its first `version` events on both targets.
      const cutBack = async (label: string, version: number) => {
        for (const db of targets) {
          await db.query("DELETE FROM event_store_events WHERE stream_id=$1 AND stream_version>$2", [
            request(label),
            version,
          ]);
          await db.query(
            `UPDATE event_store_streams s SET current_version=$2,updated_at=e.recorded_at FROM event_store_events e
              WHERE s.stream_id=$1 AND e.stream_id=s.stream_id AND e.stream_version=$2`,
            [request(label), version],
          );
        }
      };
      const hours = (review: unknown) => ({
        ...SUPPORT_DEADLINE_LAUNCH_POLICY_VALUE,
        "seller-cannot-fulfill": { sellerResponseHours: null, supportReviewHours: review },
      });
      const policy = async (id: string, status: string, value: unknown, from: string, until: string | null = null) => {
        for (const db of targets)
          await db.query(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at)
              VALUES ($1,'platform-operations.support-deadlines','platform-operations','fixture',$2,$3::text::jsonb,$4,$5,'2026-12-01Z','2026-12-01Z')
              ON CONFLICT (document_id) DO UPDATE SET status=EXCLUDED.status,value=EXCLUDED.value,effective_from=EXCLUDED.effective_from,effective_until=EXCLUDED.effective_until`,
            [id, status, JSON.stringify(value), from, until],
          );
      };
      const ts = (db = inc, c = otherControl, owner = "support-hold-collision-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "support-hold-collision-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      // What ends the incumbent's pass when an event has to wait.
      const waits = () =>
        ts().then(
          () => "applied",
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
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
      // A support request's events, by the name after their prefix.
      const history = async (label: string) =>
        (await events(native))
          .filter((event) => event.stream_id === request(label))
          .map((event) => ({
            type: event.event_type.slice("support.support-request.".length),
            data: JSON.parse(event.payload) as Record<string, unknown>,
          }));
      const steps = async (label: string) => (await history(label)).map(({ type }) => type);
      const reviewDue = async (label: string) => (await history(label))[0]?.data.supportReviewDueAt;
      const whole = ["opened", "affected-line-items-recorded", "evidence-submitted", "resolved"];
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const outputs = async () =>
        JSON.stringify((await ledger(native)).map((row) => (row.output_global_positions as string[] | null)?.length));
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const taken = first ? [first] : [];
        for (let i = 0; i < 20 && !settledSteps.includes(taken.at(-1) ?? ""); i++)
          taken.push(await probe({ step: "recover" }));
        return taken.join(",");
      };
      const dropMarkers = async () => {
        for (const db of targets)
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
      };
      // The events still quarantined: a retry keeps the ones it settled.
      const quarantined = async () => (await quarantineDetail(native)).poison.filter((row) => row.state !== "resolved");
      const syncIncumbent = () =>
        leased(otherControl, "support-hold-collision-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).then(
          () => "completed",
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // a has two shipments, one delivered with a fraction, a return context
        // to normalize and three lines whose page order is not their insert
        // order. b has no lines and is traced. Another reason, no reason and
        // another type pass by, and a repeated release appends nothing.
        await placed("a", {
          total: "9999999999.99",
          delivered: ["2026-11-20T08:00:00Z", "2026-11-21T09:30:00.25+02:00", null],
          returns: [
            {
              lineId: " line_1 ",
              listingId: "lst_1",
              itemTitle: " Umbreon \u2028 ",
              productSummary: "  ",
              quantity: 2.7,
              gradedCard: { gradingCompany: " PSA ", grade: "10", certificationNumber: "", extra: true },
            },
            { lineId: "line_2", listingId: "lst_2", itemTitle: "Pikachu", quantity: 0, gradedCard: null },
            { lineId: "line_3", listingId: "lst_3", itemTitle: "Mew", productSummary: "Holo", extra: 1 },
          ],
          lines: [
            ["line_2", "0", "usd"],
            ["line_1", "12.5", " USD "],
            ["line_10", "7.00", "Usd"],
          ],
        });
        await placed("b", { lines: [] });
        await placed("other");
        await released("a");
        await released(
          "b",
          { releasedAt: "2026-12-02T12:00:00+02:00", orderId: "  ord_b " },
          {
            trace: {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              parentSpanId: "b7ad6b7169203331",
              traceState: "vendor=1",
            },
          },
        );
        // The spaces around b's order id would have it wait.
        await aged(reservation("b"));
        await released("other", { releaseReason: "order-cancelled" });
        await released("other", { releaseReason: null });
        await appendFact("other", "confirmed", { reservationRequestId: "other" });
        await released("a");
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await steps("a")).toEqual(whole);
        expect(await steps("b")).toEqual(whole.filter((type) => type !== "affected-line-items-recorded"));
        expect(await steps("other")).toEqual([]);
        expect((await history("a"))[0]?.data.deliveredAt).toBe("2026-11-21 07:30:00.25+00");
        expect(await reviewDue("a")).toBe("2026-12-02T22:00:00.000Z");
        expect((await events(native)).filter((event) => event.trace_id !== null)).toHaveLength(3);
        note("a-outputs", await outputs());
        console.info("a: a new support request, its page, filters and a repeated release");

        // The deadlines in force set the review time: not a document that is a
        // draft, has ended or is to come. One the policy refuses quarantines
        // the release, and a retry follows the corrected one.
        await policy("pol_draft", "draft", hours(5), "2026-01-01Z");
        await policy("pol_ended", "active", hours(6), "2026-01-02Z", "2026-01-03Z");
        await policy("pol_to_come", "active", hours(7), "2999-01-01Z");
        await placed("p1");
        await released("p1");
        note("p-launch", await probe());
        await ts();
        await policy("pol_older", "active", hours(8), "2026-01-01Z");
        await policy("pol_now", "active", hours(24), "2026-01-04Z", "2999-01-01Z");
        await placed("p2");
        await released("p2");
        note("p-document", await probe());
        await ts();
        expect([await reviewDue("p1"), await reviewDue("p2")]).toEqual([
          "2026-12-02T22:00:00.000Z",
          "2026-12-03T10:00:00.000Z",
        ]);
        await policy("pol_now", "active", hours(3), "2026-01-04Z", "2999-01-01Z");
        await placed("p3");
        await released("p3");
        // The hours are resolved before the request is read, so a repeated
        // release is refused with it.
        await released("p1");
        note("p-refused", await probe());
        await ts();
        await parity();
        const retryIncumbent = async (label: string) =>
          String(
            (
              await leased(otherControl, "support-hold-collision-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(reservation(label), ctx),
              )
            ).state,
          );
        const retry = async (label: string) => {
          note(label + "-retry", await probe({ retry: reservation(label) }));
          note(label + "-retry-incumbent", await retryIncumbent(label));
        };
        await policy("pol_now", "active", hours(48), "2026-01-04Z", "2999-01-01Z");
        await retry("p3");
        await retry("p1");
        await parity();
        expect(await reviewDue("p3")).toBe("2026-12-04T10:00:00.000Z");
        // Text for a number stalls this port where the incumbent converts it.
        await policy("pol_now", "active", hours("48"), "2026-01-04Z", "2999-01-01Z");
        await placed("p4");
        await released("p4");
        note("p-text", await probe());
        await policy("pol_now", "active", hours(48), "2026-01-04Z", "2999-01-01Z");
        note("p-number", await probe());
        await ts();
        await parity();
        console.info("p: the support deadlines in force");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each resolves the next request and finds the other's.
        await placed("e");
        await placed("f");
        await released("e");
        await released("a");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "support-hold-collision-incumbent" });
        await released("f");
        await released("e");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "support-hold-collision-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Platform Operations as a wake context notifies as the
        // incumbent does: once for each command, under the context that owns the
        // support. streams.
        await placed("g");
        await placed("h", { lines: [] });
        await released("g");
        await released("h", {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await released("h");
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        const wake = (correlationId: string, ...types: string[]) => ({
          correlationId,
          emitted: "string",
          payload: {
            sourceContextName: "platform-operations",
            eventTypes: types.map((type) => "support.support-request." + type),
          },
        });
        expect(nativeWakes).toMatchObject([
          wake("event", "opened", "affected-line-items-recorded"),
          wake("event", "evidence-submitted"),
          wake("event", "resolved"),
          ...["opened", "evidence-submitted", "resolved"].map((type) => wake("0af7651916cd43dd8448eb211c80319c", type)),
        ]);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every release. Each request holds
        // what its release decides, so neither side appends anything again.
        await dropMarkers();
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await syncIncumbent());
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

        // A request that holds only the first of its events is carried on. One
        // that was opened without its lines is not given them again.
        await cutBack("a", 1);
        await cutBack("g", 2);
        await cutBack("b", 2);
        await released("a");
        await released("g");
        await released("b", { releasedAt: "2026-12-02T12:00:00+02:00" });
        note("k", await probe());
        await ts();
        await parity();
        expect(await steps("a")).toEqual(whole.filter((type) => type !== "affected-line-items-recorded"));
        expect(await steps("g")).toEqual(whole);
        expect(await steps("b")).toEqual(whole.filter((type) => type !== "affected-line-items-recorded"));
        expect(await quarantined()).toEqual([]);
        console.info("k: partial progress is carried on");

        // The request's stream moves between the read and the append. That
        // page rolls back and quarantines nothing, and the same pass applies
        // the release again by itself, at the stream's new version.
        await cutBack("e", 2);
        await released("e");
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','support','support.support-request','support.support-request.participant-attempt-recorded','{}',h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [request("e")],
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
            if (waited > 400) throw new Error("the native append never waited for the request's stream");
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
        expect(await quarantined()).toEqual([]);
        note("i-again", await probe());
        await move(inc);
        await ts();
        await parity();
        expect(await steps("e")).toEqual([...whole.slice(0, 2), "participant-attempt-recorded", ...whole.slice(2)]);
        console.info("i: a stream that moved under the commands is decided again");

        // The ledger write after the appends fails: every event, the head and
        // the checkpoint roll back with it.
        await placed("j");
        await released("j");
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
        // The refused appends spent positions, which the incumbent did not.
        await native.query(
          "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
        );
        note("j-again", await probe());
        await ts();
        await parity();
        console.info("j: the appends commit only with their ledger row");

        // A time this port does not evaluate stops it and quarantines nothing.
        await placed("t");
        await released("t", { releasedAt: "2 December 2026" });
        note("t-stalled", await probe());
        expect(await quarantined()).toEqual([]);
        await source.query(
          'UPDATE event_store_events SET payload=payload||\'{"releasedAt":"2026-12-02T10:00:00Z"}\' WHERE stream_id=$1',
          [reservation("t")],
        );
        note("t-corrected", await probe());
        await ts();
        await parity();
        console.info("t: an unevaluated time stalls without a quarantine");

        // What the commands throw on, each on its own reservation: no such
        // order (deferring a later release), another seller's order, no time, an
        // id that names no order, a line without a currency, lines in two
        // currencies, which open and attest before the resolution throws, an
        // escalated request, one closed before it was attested, and one
        // attested or resolved differently. One resolved the same for another
        // amount keeps it, and so does one whose return support decided since. k keeps moving.
        for (const label of ["q2", "q3", "q7", "q8", "q9", "q10", "q11", "q12", "k"]) await placed(label);
        await placed("q5", { lines: [["line_1", "20.50", null]] });
        await placed("q6", {
          lines: [
            ["line_1", "20.00", "usd"],
            ["line_2", "0.50", "cad"],
          ],
        });
        const made = ["q7", "q8", "q9", "q10", "q11", "q12"];
        for (const label of made) await released(label);
        note("d-made", await probe());
        await ts();
        const { resolution } = (await history("q11"))[3]!.data as { resolution: JsonObject };
        for (const [label, version] of [
          ["q7", 3],
          ["q8", 2],
          ["q10", 3],
          ["q11", 3],
        ] as const)
          await cutBack(label, version);
        await caseFact("q7", "escalated", { escalatedAt: "2026-12-02T11:00:00Z", reason: "asked" });
        await caseFact("q8", "closed", { closedAt: "2026-12-02T11:00:00Z" });
        await caseFact("q10", "resolved", {
          flowType: "seller-cannot-fulfill",
          resolution: { resolutionType: "full-refund", summary: "Refunded.", refundAmount: "20.50" },
        });
        await caseFact("q11", "resolved", {
          flowType: "seller-cannot-fulfill",
          resolution: { ...resolution, refundAmount: "5.00" },
        });
        await caseFact("q12", "return-decided", {
          supportRequestId: request("q12").slice("support.support-request-".length),
          orderId: "ord_q12",
          outcome: "part",
          refundAmount: "4.00",
          reason: "Seen on the pictures",
          decidedAt: "2026-12-02T11:00:00Z",
          decidedByAccountId: "acc_op",
        });
        await parity();
        await released("q1");
        await released("q1");
        await released("q2", { sellerAccountId: "acc_other" });
        await released("q3", { releasedAt: null });
        await released("q4", { orderId: "sup_q4" });
        await released("q5");
        await released("q6");
        await released("q7");
        await released("q8");
        await released("q9", { holdId: "hld_other" });
        await released("q10");
        await released("q11");
        await released("q12");
        await released("k");
        // Neither of these waits any more for its order.
        await aged(reservation("q1"), reservation("q4"));
        note("d", await probe());
        await ts();
        await parity();
        expect(await steps("k")).toEqual(whole);
        expect(await steps("q6")).toEqual([]);
        expect(await steps("q11")).toEqual(whole);
        expect(await steps("q12")).toEqual([...whole, "return-decided"]);
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              String(b.stream_id).slice(reservation("").length),
              b.deferred_event_count,
            ]),
          ),
        );
        await retry("q6");
        note("d-retry-none", await probe({ retry: reservation("none_blocked") }));
        await parity();
        // The order's page catches up: a retry opens the request and settles
        // the deferred release, which finds it.
        await placed("q1");
        await retry("q1");
        await parity();
        expect(await steps("q1")).toEqual(whole);
        console.info("d: the commands' throws quarantine the same releases; a retry appends");

        // A release that comes before its order waits for it, with whatever comes after
        // it. It opens no request and is not quarantined.
        const reposition = async () => {
          for (const db of targets)
            await db.query(
              "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
            );
        };
        const waiting = async (label: string, refused = 0) => {
          const before = (await quarantined()).length;
          note(label, await probe());
          note(label + "-incumbent", await waits());
          await reposition();
          await parity();
          expect(await quarantined()).toHaveLength(before + refused);
        };
        for (const label of ["c0", "c2"]) await placed(label);
        for (const label of ["c0", "c1", "c2"]) await released(label);
        await waiting("c-waits");
        expect(await steps("c0")).toEqual(whole);
        for (const label of ["c1", "c2"]) expect(await steps(label)).toEqual([]);
        await placed("c1");
        note("c-placed", await probe());
        await ts();
        await reposition();
        await parity();
        for (const label of ["c1", "c2"]) expect(await steps(label)).toEqual(whole);
        // One whose order never comes waits until 15 minutes after it was recorded,
        // and so does one that names none, or has spaces around the id.
        await placed("c5");
        await released("c3");
        await released("c4", { orderId: null });
        await released("c5", { orderId: " ord_c5 " });
        await waiting("c-unplaced");
        await aged(reservation("c3"));
        await waiting("c-unnamed", 1);
        await aged(reservation("c4"));
        await waiting("c-spaced", 1);
        await aged(reservation("c5"));
        note("c-late", await probe());
        await ts();
        await parity();
        for (const label of ["c3", "c4"]) expect(await steps(label)).toEqual([]);
        expect(await steps("c5")).toEqual(whole);
        expect((await quarantineDetail(native)).blocked.map((b) => b.stream_id)).toEqual(
          expect.arrayContaining([reservation("c3"), reservation("c4")]),
        );
        console.info("c: a release waits for its order, for 15 minutes at most");

        // A request that closed on its own after its resolution refuses its
        // release again, so a replay quarantines it on both sides, and with a
        // blocked stream neither completes its rebuild.
        await caseFact("a", "closed", { closedAt: "2026-12-09T10:00:00Z" });
        await dropMarkers();
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await syncIncumbent());
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        expect((await quarantineDetail(native)).blocked.map((b) => b.stream_id)).toContain(reservation("a"));
        console.info("e: a replay refuses a closed request the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 6 5",
        "a-outputs=[4,3,0,0,0]",
        "p-launch=applied 7 1",
        "p-document=applied 8 1",
        "p-refused=applied 10 2",
        "p3-retry=resolved",
        "p3-retry-incumbent=resolved",
        "p1-retry=resolved",
        "p1-retry-incumbent=resolved",
        "p-text=page refused",
        "p-number=applied 11 1",
        "b-incumbent=2",
        "b-native=applied 15 2",
        "w=applied 18 3",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 18 0",
        "g-steps=reset,completed",
        "g-after=applied 18 0",
        "k=applied 21 3",
        "i-raced=applied 22 1",
        "i-again=applied 22 0",
        "j-refused=page refused",
        "j-again=applied 23 1",
        "t-stalled=page refused",
        "t-corrected=applied 24 1",
        "d-made=applied 30 6",
        "d=applied 44 14",
        'd-blocked=[["p1",0],["p3",0],["q1",1],["q10",0],["q2",0],["q3",0],["q4",0],["q5",0],["q6",0],["q7",0],["q8",0],["q9",0]]',
        "q6-retry=still blocked",
        "q6-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "q1-retry=resolved",
        "q1-retry-incumbent=resolved",
        "c-waits=page refused",
        "c-waits-incumbent=Support order source ord_c1 has not been projected yet.",
        "c-placed=applied 47 2",
        "c-unplaced=page refused",
        "c-unplaced-incumbent=Support order source ord_c3 has not been projected yet.",
        "c-unnamed=page refused",
        "c-unnamed-incumbent=Support order source null has not been projected yet.",
        "c-spaced=page refused",
        "c-spaced-incumbent=Support order source  ord_c5  has not been projected yet.",
        "c-late=applied 50 1",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'platform-operations.support-inventory-hold-collision' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
