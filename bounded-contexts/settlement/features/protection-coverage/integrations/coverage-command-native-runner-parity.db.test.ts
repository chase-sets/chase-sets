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
import { module as settlementModule } from "../../../index";

const name = "settlement_coverage_command_runner_parity";
type GroupName = "reserve" | "recover";
/** In the order each side runs them. */
const groupNames = ["reserve", "recover"] as const;
const projection = (name: string, sourceContextName: string, eventTypes: string[]) => ({
  projectionName: "settlement-" + name,
  subscriptionName: "settlement." + name,
  sourceContextName,
  eventTypes,
  key: `settlement-${name}:${sourceContextName}:v1`,
  leaseName: "projection-group:settlement.settlement-" + name,
});
const projections = {
  reserve: projection("liability-allocation-reserve-projection", "platform-operations", [
    "support.support-request.platform-coverage-requested.v1",
  ]),
  recover: projection("inventory-recovery-workflow", "inventory", ["inventory.recovered-item.value-reported.v1"]),
};
const channel = "platform_event_store_commits";
const roles = [
  "settlement_coverage_command_source_reader",
  "settlement_coverage_command_target_writer",
  "settlement_coverage_command_lease_writer",
] as const;
const schemas = [
  "settlement_coverage_command_events",
  "settlement_coverage_command_native",
  "settlement_coverage_command_control",
  "settlement_coverage_command_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SETTLEMENT_COVERAGE_COMMAND_RUNNER_URL,
    marker = process.env.SETTLEMENT_COVERAGE_COMMAND_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_COVERAGE_COMMAND_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_COVERAGE_COMMAND_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_coverage_command_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_coverage_command_runner_parity$/u.test(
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
    throw new Error("invalid settlement coverage command runner fixture");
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
          [name, "settlement-coverage-command-runner-parity:" + marker, roles, major],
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
  // Settlement's full schema, its event store among it: the commands read and
  // append to reserve streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(settlementModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO settlement_coverage_command_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO settlement_coverage_command_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO settlement_coverage_command_target_writer;
        GRANT SELECT ON settlement_protection_reserve_facts,settlement_protection_coverage,settlement_protection_coverage_rejections TO settlement_coverage_command_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO settlement_coverage_command_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO settlement_coverage_command_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO settlement_coverage_command_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO settlement_coverage_command_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO settlement_coverage_command_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds both projections from Settlement's manifest and its
// protection coverage services; the runner reads its source from a separate
// schema here so the native side can hold a read-only source role. One schema
// serves both sources.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, name: GroupName) {
  const { projectionName, subscriptionName, sourceContextName, eventTypes, key } = projections[name];
  const services = settlementModule.createServices(createProjectionAwarePool(target), {});
  const matches = settlementModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName,
    handlerKind: "projection",
    sourceContextName,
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

async function leased<T>(
  control: PgQueryable,
  group: GroupName,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: projections[group].leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the settlement coverage command lease");
  return result.result;
}
async function token(db: PgQueryable, group: GroupName) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [projections[group].leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable, group: GroupName) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name=$3 AND subscription_version=1`,
    [projections[group].key, projections[group].projectionName, projections[group].sourceContextName],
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
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable, group: GroupName) {
  const { key } = projections[group];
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

async function generation(db: PgQueryable, group: GroupName) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projections[group].projectionName],
    )
  ).rows[0];
}

type ProbeInput = { group: GroupName; step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "settlement-coverage-command-runner-"));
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
      const probe = async (input: ProbeInput) => {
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
        if (!(await done)) throw new Error("settlement coverage command runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ group: "reserve" })).toBe("pass refused");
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
  "reserves protection coverage and posts recovered value natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing settlement coverage command fixture");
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

      const facts = createPostgresEventStore({ pool: source });
      const settlements = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_coverage_command_fixture",
          audit: { performedByUserId: "usr_operator", forAccountId: "acc_operator" },
          ...extra,
        }) as EventStoreContext;
      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`;
      const append = async (streamId: string, eventType: string, payload: object, extra?: object) => {
        await facts.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(extra),
          // A member given as undefined is one the fact does not have.
          events: [{ eventType, payload: JSON.parse(JSON.stringify(payload)) as JsonObject }],
        });
      };
      const request = (id: string) => "support.support-request-" + id;
      const asked = (id: string, requestedAmount: unknown, data: object = {}, extra?: object) =>
        append(
          request(id),
          projections.reserve.eventTypes[0]!,
          {
            factSchemaVersion: 1,
            supportRequestId: "sup_" + id,
            remedyId: "rmd_" + id,
            idempotencyKey: "key_" + id,
            causationId: null,
            policyVersion: "coverage-1",
            occurredAt: day(1),
            coverageId: "cov_" + id,
            requestedAmount,
            currencyCode: "usd",
            reasonCode: "late-delivery",
            ...data,
          },
          extra,
        );
      const item = (id: string) => "inventory.recovered-item-" + id;
      const reported = (id: string, remedy: string, data: object = {}, extra?: object) =>
        append(
          item(id),
          projections.recover.eventTypes[0]!,
          {
            factSchemaVersion: 1,
            recoveredItemId: "rcv_" + id,
            returnShipmentId: "rsh_" + id,
            remedyId: "rmd_" + remedy,
            recoveryId: "rec_" + id,
            recoveryType: "resale-proceeds",
            grossAmount: "30.00",
            costAmount: "8.50",
            currencyCode: "usd",
            policyVersion: "returns-1",
            evidenceReferences: ["receipt"],
            recordedAt: day(3),
            ...data,
          },
          extra,
        );
      // What other Settlement projections keep, the same on both targets: the
      // funded pool, and each coverage's row.
      let funds = 0;
      const fund = async (amount: string, kind: "contribution" | "reversal" = "contribution") => {
        const id = "fund_" + ++funds;
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO settlement_protection_reserve_facts (fact_id,fact_kind,order_id,payment_id,payment_stream_version,protection_amount,allowance_amount,overage_amount,recorded_at)
              VALUES ($1,$2,$1,'pay',1,$3,$3,0,now())`,
            [id, kind, amount],
          );
      };
      const row = async (id: string, status: string, coverageId = "cov_" + id, reservedAt = day(1)) => {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO settlement_protection_coverage (coverage_id,remedy_id,support_request_id,currency_code,reserved_amount,status,policy_version,reserved_at,updated_at)
              VALUES ($1,$2,'sup','usd',1,$3,'coverage-1',$4,$4) ON CONFLICT (coverage_id) DO UPDATE SET status=excluded.status`,
            [coverageId, "rmd_" + id, status, reservedAt],
          );
      };
      // As if these streams' events had been recorded longer ago than one waits for
      // what it needs of another projection.
      const aged = (...streams: string[]) =>
        source.query(
          "UPDATE event_store_events SET recorded_at=recorded_at-interval '16 minutes' WHERE stream_id=ANY($1::text[])",
          [streams],
        );
      // The same stored fact on a currency's reserve stream of both targets.
      const reserve = (currency: string) => "settlement.protection-reserve-" + currency;
      const stored = async (type: string, payload: object, currency = "usd") => {
        for (const store of settlements)
          await store.appendToStream({
            streamId: reserve(currency),
            expectedVersion: "any",
            context: context(),
            events: [{ eventType: "settlement.protection-coverage." + type + ".v1", payload: payload as JsonObject }],
          });
      };
      const settle = async (id: string, amount: string) => {
        await stored("settled", { coverageId: "cov_" + id, allocation: { platformFundedAmount: amount } });
        await row(id, "settled");
      };
      const held = (id: string, reservedAmount: string, currencyCode = "usd", currency = currencyCode) =>
        stored("reserved", { coverageId: "cov_" + id, remedyId: "rmd_" + id, reservedAmount, currencyCode }, currency);
      // Each side runs the reservations and then the recoveries, so the events
      // both append to the one store take the same positions.
      const ts = async (db = inc, c = otherControl, owner = "settlement-coverage-command-incumbent") => {
        const processed: number[] = [];
        for (const group of groupNames) {
          const result = await leased(c, group, owner, (ctx) =>
            incumbent(db, source, group).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          );
          processed.push(result.processed);
        }
        return processed;
      };
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        for (const group of groupNames)
          await leased(c, group, "settlement-coverage-command-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(db, source, group).group, ctx),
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
        // A projection's ledger records no output, whatever its handler appends.
        const applied = await ledger(native);
        expect(applied).toEqual(await ledger(inc));
        for (const entry of applied) expect(entry.output_global_positions).toBeNull();
        for (const group of groupNames) {
          expect(await quarantineDetail(native, group)).toEqual(await quarantineDetail(inc, group));
          expect((await checkpoint(native, group))?.pos).toEqual((await checkpoint(inc, group))?.pos);
        }
        expect(await counts(native)).toEqual(await counts(inc));
      }
      const payload = (event: { payload: string }) => JSON.parse(event.payload) as Record<string, unknown>;
      // What the target's events from a position on say: the coverage or
      // recovery, what became of it, and its reason or amount.
      const outcomes = async (after = 0) =>
        (await events(native)).slice(after).map((event) => {
          const data = payload(event);
          return [
            data.recoveryId ?? data.coverageId,
            event.event_type.split(".")[2],
            data.reasonCode ?? data.reservedAmount ?? data.netAmount ?? "",
          ].join(" ");
        });
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      await withProbe(config, fixture.passwords, async (probe) => {
        // One native pass of each projection, in the incumbent's order.
        const pass = async (input: Omit<ProbeInput, "group"> = {}) => {
          const seen: string[] = [];
          for (const group of groupNames) seen.push(await probe({ group, ...input }));
          return seen.join("; ");
        };
        // Recovery steps of each projection until one settles or refuses.
        const recoverUntilSettled = async (step: "recover" | "rebuild") => {
          const seen: string[] = [];
          for (const group of groupNames) {
            const steps = [await probe({ group, step })];
            for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
              steps.push(await probe({ group, step: "recover" }));
            seen.push(steps.join(","));
          }
          return seen.join("; ");
        };
        const dropMarkers = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=ANY($1::text[])", [
              groupNames.map((group) => projections[group].key),
            ]);
        };
        const syncIncumbent = async () => {
          const seen: string[] = [];
          for (const group of groupNames) {
            let settled = "completed";
            await leased(otherControl, group, "settlement-coverage-command-incumbent", (ctx) =>
              syncProjectionGroup(incumbent(inc, source, group).group, ctx),
            ).catch((error: unknown) => {
              settled = error instanceof Error ? error.message : "rejected";
            });
            seen.push(settled);
          }
          return seen.join("; ");
        };
        const generations = async () => {
          for (const group of groupNames) expect(await generation(native, group)).toEqual(await generation(inc, group));
          return JSON.stringify(await Promise.all(groupNames.map((group) => generation(native, group))));
        };
        const trace = {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          parentSpanId: "b7ad6b7169203331",
          traceState: "vendor=1",
        };

        note("empty", await pass());
        // 90.00 is funded. A coverage is reserved, asked for again on the same
        // terms and on others, and refused when the funds run out. Each currency
        // has its own stream against the one funded amount, and a stream begun in
        // another currency refuses. A coverage released or expired gives back.
        await fund("100.00");
        await fund("10.00", "reversal");
        await held("old", "50.00");
        await stored("released", { coverageId: "cov_old" });
        await held("lapsed", "50.00");
        await stored("expired", { coverageId: "cov_lapsed" });
        await held("cad", "1.00", "gbp", "cad");
        await asked(
          "a1",
          " 0040.0 ",
          {
            coverageId: " cov_a1\n",
            remedyId: "\u00a0rmd_a1",
            causationId: " evt_0 ",
            currencyCode: " USD ",
            note: "x",
          },
          { tenantId: "tnt_other", trace },
        );
        await asked("a1", "40");
        await asked("a1", "41.00");
        await asked("a2", "50.01");
        await asked("a3", "50.00", { occurredAt: " 2026-12-01T12:00:00+02:00 " });
        await asked("a4", "0.01");
        await asked("e1", "90.00", { currencyCode: "eur" });
        await asked("c1", "1.00", { currencyCode: "cad" });
        await append(request("a1"), "support.support-request.opened", {});
        await drainWakes();
        const begun = (await events(native)).length;
        note("a", await pass());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        note("a-incumbent", String(await ts()));
        await parity();
        expect(await outcomes(begun)).toEqual([
          "cov_a1 reserved 40.00",
          "cov_a1 rejected conflicting-terms",
          "cov_a2 rejected insufficient-reserve",
          "cov_a3 reserved 50.00",
          "cov_a4 rejected insufficient-reserve",
          "cov_e1 reserved 90.00",
          "cov_c1 rejected currency-mismatch",
        ]);
        const first = (await events(native))[begun]!;
        expect(first).toMatchObject({
          stream_id: reserve("usd"),
          tenant_id: "tnt_other",
          performed_by_user_id: "usr_operator",
          for_account_id: "acc_operator",
          trace_id: trace.traceId,
          parent_span_id: trace.parentSpanId,
        });
        expect(payload(first)).toEqual({
          factSchemaVersion: 1,
          supportRequestId: "sup_a1",
          remedyId: "rmd_a1",
          idempotencyKey: "key_a1",
          causationId: "evt_0",
          policyVersion: "coverage-1",
          occurredAt: day(1),
          coverageId: "cov_a1",
          reservedAmount: "40.00",
          currencyCode: "usd",
        });
        expect(payload((await events(native))[begun + 3]!).occurredAt).toBe("2026-12-01T12:00:00+02:00");
        console.info("a: reserved, kept and refused");

        // Recovered value of a settled coverage is posted once, a cost alone
        // takes away, and both change what may be reserved next: 90 less 50 held
        // and 40 spent, plus 21.50 less 5. The remedy's latest coverage counts.
        await settle("a1", "40.00");
        await row("a1", "expired", "cov_before", "2026-11-01T00:00:00Z");
        const spent = (await events(native)).length;
        await reported("v1", "a1", {
          recoveredItemId: " rcv_v1 ",
          evidenceReferences: [" photo ", "", "receipt", "photo"],
          currencyCode: "USD",
          recordedAt: "2026-12-03T12:00:00+02:00",
        });
        await reported("v2", "a1", { grossAmount: "0", costAmount: "5", recoveryType: "disposition-cost" }, { trace });
        await reported("v2", "a1", {
          grossAmount: "0.00",
          costAmount: " 5.0 ",
          recoveryType: "disposition-cost",
          evidenceReferences: [],
          recordedAt: null,
        });
        await append(item("v1"), "inventory.recovered-item.sold", {});
        note("v", await pass());
        await ts();
        await parity();
        expect(await outcomes(spent)).toEqual(["rec_v1 recovery-posted 21.50", "rec_v2 recovery-posted -5.00"]);
        const { rows: caused } = await source.query<{ event_id: string }>(
          "SELECT event_id FROM event_store_events WHERE stream_id=$1 AND stream_version=1",
          [item("v1")],
        );
        expect(payload((await events(native))[spent]!)).toEqual({
          factSchemaVersion: 1,
          recoveryId: "rec_v1",
          coverageId: "cov_a1",
          remedyId: "rmd_a1",
          recoveredItemId: "rcv_v1",
          returnShipmentId: "rsh_v1",
          recoveryType: "resale-proceeds",
          grossAmount: "30.00",
          costAmount: "8.50",
          netAmount: "21.50",
          currencyCode: "usd",
          policyVersion: "returns-1",
          evidenceReferences: ["photo", "receipt"],
          causationId: caused[0]!.event_id,
          occurredAt: "2026-12-03T12:00:00+02:00",
        });
        await asked("a5", "16.51");
        await asked("a6", "16.50");
        await asked("a7", "0.01");
        note("v-reserve", await pass());
        await ts();
        await parity();
        expect(await outcomes(spent + 2)).toEqual([
          "cov_a5 rejected insufficient-reserve",
          "cov_a6 reserved 16.50",
          "cov_a7 rejected insufficient-reserve",
        ]);
        console.info("v: recovered value is posted and may be reserved again");

        // Hand the leased checkpoints to the incumbent on the native target and
        // back; each decides over the events the other left.
        await fund("100.00");
        await asked("b1", "60.00");
        await reported("b2", "a1", { grossAmount: "1.00", costAmount: "0" });
        const before = await Promise.all(groupNames.map((group) => token(control, group)));
        note("b-incumbent", String(await ts(native, control)));
        await ts();
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(before[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "settlement-coverage-command-incumbent" });
        }
        await asked("b1", "60.00");
        await asked("b3", "41.01");
        await asked("b4", "41.00");
        await reported("b2", "a1", { grossAmount: "1.00", costAmount: "0" });
        await reported("b5", "a1", { grossAmount: "2.00", costAmount: "0" });
        const handedBack = await Promise.all(groupNames.map((group) => token(control, group)));
        const left = (await events(native)).length;
        note("b-native", await pass());
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(handedBack[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "settlement-coverage-command-native" });
        }
        await ts();
        await parity();
        expect(await outcomes(left)).toEqual([
          "cov_b3 rejected insufficient-reserve",
          "cov_b4 reserved 41.00",
          "rec_b5 recovery-posted 2.00",
        ]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Settlement as a wake context notifies as the incumbent does.
        await asked("w1", "0.50", {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await asked("w1", "0.50");
        await reported("w2", "a1", { grossAmount: "0.10", costAmount: "0" });
        await drainWakes();
        note("w", await pass({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "0af7651916cd43dd8448eb211c80319c",
            payload: {
              sourceContextName: "settlement",
              eventTypes: ["settlement.protection-coverage.reserved.v1"],
            },
          },
          {
            correlationId: "event",
            emitted: "string",
            payload: { eventTypes: ["settlement.protection-coverage.recovery-posted.v1"] },
          },
        ]);
        await parity();
        console.info("w: commit wakes");

        // Lost recovery markers replay every fact. A coverage already reserved
        // and a value already posted append nothing. A refusal is decided again,
        // on both sides, against the funds there are by then: a4 and a7 now fit.
        await dropMarkers();
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled("recover"));
        note("f-incumbent", await syncIncumbent());
        await parity();
        expect((await events(native)).slice(0, kept.length)).toEqual(kept);
        expect(await outcomes(kept.length)).toEqual([
          "cov_a1 rejected conflicting-terms",
          "cov_a2 rejected insufficient-reserve",
          "cov_a4 reserved 0.01",
          "cov_c1 rejected currency-mismatch",
          "cov_a5 rejected insufficient-reserve",
          "cov_a7 reserved 0.01",
          "cov_b3 rejected insufficient-reserve",
        ]);
        note("f-generation", await generations());
        note("f-current", await pass({ step: "recover" }));
        note("f-after", await pass());
        console.info("f: a replay keeps what was reserved or posted and decides each refusal again");

        // An operator's rebuild replays even a current group.
        const replayed = (await events(native)).length;
        note("g-steps", await recoverUntilSettled("rebuild"));
        for (const group of groupNames)
          await leased(otherControl, group, "settlement-coverage-command-incumbent", (ctx) =>
            rebuildProjectionGroup(incumbent(inc, source, group).group, ctx),
          );
        await parity();
        expect(await outcomes(replayed)).toHaveLength(5);
        note("g-after", await pass());
        console.info("g: operator rebuild");

        // The reserve's stream moves between the command's load and its append.
        // That page rolls back and quarantines nothing, and the same pass reads
        // the moved stream, whose reservation took what this one asks for.
        await fund("10.00");
        await asked("i1", "10.00");
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','settlement','settlement.protection-reserve','settlement.protection-coverage.reserved.v1',$2::jsonb,h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [
              reserve("usd"),
              JSON.stringify({
                coverageId: "cov_rival",
                remedyId: "rmd_rival",
                reservedAmount: "10.00",
                currencyCode: "usd",
              }),
            ],
          );
        const rival = await native.connect();
        let raced: Promise<string>;
        try {
          await rival.query("BEGIN");
          await move(rival);
          raced = probe({ group: "reserve" });
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
              [roles[1]],
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the reserve's stream");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await rival.query("COMMIT");
        } catch (error) {
          await rival.query("ROLLBACK");
          throw error;
        } finally {
          rival.release();
        }
        note("i-raced", await raced);
        expect((await quarantineDetail(native, "reserve")).poison).toEqual([]);
        note("i-again", await pass());
        await move(inc);
        await ts();
        await parity();
        expect((await outcomes()).slice(-2)).toEqual([
          "cov_rival reserved 10.00",
          "cov_i1 rejected insufficient-reserve",
        ]);
        console.info("i: two coverages cannot both take the last of the reserve");

        // The ledger write after the append fails: the fact, the head and the
        // checkpoint all roll back with it.
        await asked("j1", "900.00");
        const unapplied = {
          events: await events(native),
          heads: await heads(native),
          at: await checkpoint(native, "reserve"),
        };
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe({ group: "reserve" }));
        expect(await events(native)).toEqual(unapplied.events);
        expect(await heads(native)).toEqual(unapplied.heads);
        expect((await checkpoint(native, "reserve"))?.pos).toEqual(unapplied.at?.pos);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        // The refused append spent a position, which the incumbent did not.
        await reposition(native);
        note("j-again", await pass());
        await ts();
        await parity();
        console.info("j: an append commits only with its ledger row");

        // A time this port does not evaluate, or lacks, stops the native groups and
        // quarantines nothing. Once the fact holds one it does, both go on.
        const settled = await events(native);
        await asked("t1", "900.00", { occurredAt: "3 December 2026" });
        await reported("t2", "a1", { grossAmount: "0.20", costAmount: "0", recordedAt: undefined });
        note("t-stalled", await pass());
        for (const group of groupNames) expect((await quarantineDetail(native, group)).poison).toEqual([]);
        expect(await events(native)).toEqual(settled);
        const correct = (streamId: string, data: object) =>
          source.query(
            "UPDATE event_store_events SET payload=payload||$2::jsonb WHERE stream_id=$1 AND stream_version=1",
            [streamId, JSON.stringify(data)],
          );
        await correct(request("t1"), { occurredAt: day(3) });
        await correct(item("t2"), { recordedAt: day(3) });
        note("t-corrected", await pass());
        await ts();
        await parity();
        // A fact that is no object stalls both sides.
        await asked("s1", "900.00");
        const rewrite = (data: unknown) =>
          source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1", [
            request("s1"),
            JSON.stringify(data),
          ]);
        const { rows: whole } = await source.query<{ payload: unknown }>(
          "SELECT payload FROM event_store_events WHERE stream_id=$1",
          [request("s1")],
        );
        await rewrite([]);
        note("s", await probe({ group: "reserve" }));
        const listed = await ts().then(
          () => "applied",
          () => "stalled",
        );
        note("s-incumbent", listed);
        await parity();
        await rewrite(whole[0]!.payload);
        note("s-mended", await pass());
        await ts();
        await parity();
        console.info("t: an unevaluated time stalls, and a list stalls both");

        // What the handlers and commands throw, each on its own stream: a blank
        // coverage (deferring a later request), no amount, another schema, an id
        // every object inherits, and a currency whose reserve holds a list. For
        // recovered value: a remedy without a coverage (deferring a later value),
        // one still reserved, an id reused on other terms and no evidence. The k
        // streams keep moving.
        await held("sek", "1.00", "sek");
        for (const db of [native, inc])
          await db.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [reserve("sek")]);
        await row("p2", "reserved");
        await asked("q1", "900.00", { coverageId: " " });
        await asked("q1", "900.00", { coverageId: "cov_q1_later" });
        await asked("q2", "0.00");
        await asked("q3", "1.00", { factSchemaVersion: 2 });
        await asked("q4", "1.00", { coverageId: "constructor" });
        await asked("q5", "1.00", { currencyCode: "sek" });
        await asked("k1", "900.00");
        await reported("p1", "p1", { grossAmount: "0.30", costAmount: "0" });
        await reported("p1", "p1", { recoveryId: "rec_p1_later", grossAmount: "0.40", costAmount: "0" });
        await reported("p2", "p2");
        await reported("p3", "a1", { recoveryId: "rec_v2", costAmount: "5.01" });
        await reported("p4", "a1", { evidenceReferences: [" "] });
        // Neither of these waits any more for its coverage.
        await aged(item("p1"), item("p2"));
        await reported("k2", "a1", { grossAmount: "0.50", costAmount: "0", recordedAt: "3 December 2026" });
        note("d", await pass());
        await ts();
        await parity();
        for (const group of groupNames)
          note(
            "d-blocked-" + group,
            JSON.stringify(
              (await quarantineDetail(native, group)).blocked.map((b) => [b.stream_id, b.deferred_event_count]),
            ),
          );
        const retryIncumbent = async (group: GroupName, streamId: string) =>
          String(
            (
              await leased(otherControl, group, "settlement-coverage-command-incumbent", (ctx) =>
                incumbent(inc, source, group).runner.retryBlockedStream(streamId, ctx),
              )
            ).state,
          );
        const retry = async (label: string, group: GroupName, streamId: string) => {
          note(label, await probe({ group, retry: streamId }));
          note(label + "-incumbent", await retryIncumbent(group, streamId));
          await parity();
        };
        await retry("d-retry-reserve", "reserve", request("q2"));
        await retry("d-retry-recover", "recover", item("p2"));
        note("d-retry-none", await pass({ retry: request("none_blocked") }));
        // The request is corrected, or the coverage settles: a retry decides it
        // and the fact it had deferred.
        const late = (await events(native)).length;
        await correct(request("q1"), { coverageId: "cov_q1" });
        await retry("d-late-reserve", "reserve", request("q1"));
        await held("p1", "1.00");
        await settle("p1", "1.00");
        await retry("d-late-recover", "recover", item("p1"));
        expect(await outcomes(late)).toEqual([
          "cov_q1 rejected insufficient-reserve",
          "cov_q1_later rejected insufficient-reserve",
          "cov_p1 reserved 1.00",
          "cov_p1 settled ",
          "rec_p1 recovery-posted 0.30",
          "rec_p1_later recovery-posted 0.40",
        ]);
        console.info("d: the throws quarantine the same streams; a retry decides");

        // More taken back than was ever funded: both sides quarantine every new
        // request, and a retry decides it once the pool is funded again.
        await fund("5000.00", "reversal");
        await asked("n1", "1.00");
        note("n", await pass());
        await ts();
        await parity();
        await fund("6000.00");
        await retry("n-funded", "reserve", request("n1"));
        expect((await outcomes()).slice(-1)).toEqual(["cov_n1 reserved 1.00"]);
        console.info("n: an overdrawn pool");

        // A value told before its coverage has settled waits for that, with whatever
        // comes after it, and is not quarantined.
        const waiting = async (label: string, refused = 0) => {
          const blocked = (await quarantineDetail(native, "recover")).blocked.length;
          const at = (await events(native)).length;
          note(label, await pass());
          note(label + "-incumbent", await waits());
          for (const db of [native, inc]) await reposition(db);
          await parity();
          expect((await quarantineDetail(native, "recover")).blocked).toHaveLength(blocked + refused);
          return outcomes(at);
        };
        const passed = async (label: string) => {
          const at = (await events(native)).length;
          note(label, await pass());
          await ts();
          for (const db of [native, inc]) await reposition(db);
          await parity();
          return outcomes(at);
        };
        const worth = (grossAmount: string) => ({ grossAmount, costAmount: "0" });
        await reported("c0", "a1", worth("0.60"));
        await reported("c1", "c1", worth("0.70"));
        await reported("c2", "a1", worth("0.80"));
        expect(await waiting("c-missing")).toEqual(["rec_c0 recovery-posted 0.60"]);
        await held("c1", "1.00");
        await row("c1", "reserved");
        expect(await waiting("c-reserved")).toEqual([]);
        await settle("c1", "1.00");
        expect(await passed("c-settled")).toEqual(["rec_c1 recovery-posted 0.70", "rec_c2 recovery-posted 0.80"]);
        // A refused coverage and one that ended otherwise are quarantined at once.
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO settlement_protection_coverage_rejections (coverage_id,remedy_id,support_request_id,requested_amount,currency_code,reason_code,idempotency_key,rejected_at)
              VALUES ('cov_c3','rmd_c3','sup',1,'usd','insufficient-reserve','key_c3',$1)`,
            [day(2)],
          );
        await row("c4", "released");
        await reported("c3", "c3");
        await reported("c4", "c4");
        expect(await passed("c-refused")).toEqual([]);
        // One that nobody answers waits until 15 minutes after it was recorded.
        await reported("c5", "c5");
        await row("c6", "reserved");
        await reported("c6", "c6");
        expect(await waiting("c-unanswered")).toEqual([]);
        await aged(item("c5"));
        expect(await waiting("c-unsettled", 1)).toEqual([]);
        await aged(item("c6"));
        expect(await passed("c-late")).toEqual([]);
        note(
          "c-blocked",
          JSON.stringify((await quarantineDetail(native, "recover")).blocked.map((b) => b.stream_id).slice(-9)),
        );
        console.info("c: a value waits for its coverage to settle, for 15 minutes at most");

        // Lost recovery markers with blocked streams: both replay and complete
        // no rebuild.
        await dropMarkers();
        note("e-steps", await recoverUntilSettled("recover"));
        note("e-incumbent", await syncIncumbent());
        note("e-generation", await generations());
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each pass receipt is checkpoint and processed count, reserve then recover.
      expect(receipts).toEqual([
        "empty=applied 0 0; applied 0 0",
        "a=applied 9 8; applied 9 0",
        "a-incumbent=8,0",
        "v=applied 13 0; applied 13 3",
        "v-reserve=applied 16 3; applied 16 0",
        "b-incumbent=1,1",
        "b-native=applied 23 3; applied 23 2",
        "w=applied 26 2; applied 26 1",
        "f-steps=reset,completed; reset,completed",
        "f-incumbent=completed; completed",
        'f-generation=[{"state":"active","rebuilding":false,"projection_revision":1},{"state":"active","rebuilding":false,"projection_revision":1}]',
        "f-current=current; current",
        "f-after=applied 26 0; applied 26 0",
        "g-steps=reset,completed; reset,completed",
        "g-after=applied 26 0; applied 26 0",
        "i-raced=applied 27 1",
        "i-again=applied 27 0; applied 27 0",
        "j-refused=page refused",
        "j-again=applied 28 1; applied 28 0",
        "t-stalled=page refused; page refused",
        "t-corrected=applied 30 1; applied 30 1",
        "s=source refused",
        "s-incumbent=stalled",
        "s-mended=applied 31 1; applied 31 0",
        "d=applied 44 7; applied 44 6",
        'd-blocked-reserve=[["support.support-request-q1",1],["support.support-request-q2",0],["support.support-request-q3",0],["support.support-request-q4",0],["support.support-request-q5",0]]',
        'd-blocked-recover=[["inventory.recovered-item-p1",1],["inventory.recovered-item-p2",0],["inventory.recovered-item-p3",0],["inventory.recovered-item-p4",0]]',
        "d-retry-reserve=still blocked",
        "d-retry-reserve-incumbent=still-blocked",
        "d-retry-recover=still blocked",
        "d-retry-recover-incumbent=still-blocked",
        "d-retry-none=already resolved; already resolved",
        "d-late-reserve=resolved",
        "d-late-reserve-incumbent=resolved",
        "d-late-recover=resolved",
        "d-late-recover-incumbent=resolved",
        "n=applied 45 1; applied 45 0",
        "n-funded=resolved",
        "n-funded-incumbent=resolved",
        "c-missing=applied 48 0; page refused",
        "c-missing-incumbent=Protection coverage for remedy rmd_c1 has not been projected yet.",
        "c-reserved=applied 48 0; page refused",
        "c-reserved-incumbent=Protection coverage for remedy rmd_c1 is not settled yet.",
        "c-settled=applied 48 0; applied 48 2",
        "c-refused=applied 50 0; applied 50 2",
        "c-unanswered=applied 52 0; page refused",
        "c-unanswered-incumbent=Protection coverage for remedy rmd_c5 has not been projected yet.",
        "c-unsettled=applied 52 0; page refused",
        "c-unsettled-incumbent=Protection coverage for remedy rmd_c6 is not settled yet.",
        "c-late=applied 52 0; applied 52 1",
        'c-blocked=["inventory.recovered-item-c3","inventory.recovered-item-c4","inventory.recovered-item-c5","inventory.recovered-item-c6","inventory.recovered-item-p1","inventory.recovered-item-p2","inventory.recovered-item-p3","inventory.recovered-item-p4"]',
        "e-steps=reset,recovery stalled; reset,recovery stalled",
        "e-incumbent=Projection group 'settlement.settlement-liability-allocation-reserve-projection' cannot complete rebuild with blocked streams.; Projection group 'settlement.settlement-inventory-recovery-workflow' cannot complete rebuild with blocked streams.",
        'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
