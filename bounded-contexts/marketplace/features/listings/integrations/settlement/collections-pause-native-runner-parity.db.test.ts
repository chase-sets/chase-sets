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
import type { EventId } from "@chase-sets/primitives/typed-ids";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplaceModule } from "../../../../index";

const name = "marketplace_collections_pause_runner_parity";
const projectionName = "marketplace-settlement-negative-balance-projection";
const key = projectionName + ":settlement:v1";
const leaseName = "projection-group:marketplace." + projectionName;
const eventTypes = ["settlement.wallet.negative-balance-collections-opened"];
const availability = "marketplace.seller-listing-availability.";
const channel = "platform_event_store_commits";
const roles = [
  "marketplace_collections_pause_source_reader",
  "marketplace_collections_pause_target_writer",
  "marketplace_collections_pause_lease_writer",
] as const;
const schemas = [
  "marketplace_collections_pause_events",
  "marketplace_collections_pause_native",
  "marketplace_collections_pause_control",
  "marketplace_collections_pause_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_COLLECTIONS_PAUSE_RUNNER_URL,
    marker = process.env.MARKETPLACE_COLLECTIONS_PAUSE_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_COLLECTIONS_PAUSE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_COLLECTIONS_PAUSE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_collections_pause_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_collections_pause_runner_parity$/u.test(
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
    throw new Error("invalid marketplace collections pause runner fixture");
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
          [name, "marketplace-collections-pause-runner-parity:" + marker, roles, major],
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
  // Marketplace's full schema, its event store among it: the command reads and
  // appends to the sellers' availability streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplaceModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO marketplace_collections_pause_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO marketplace_collections_pause_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO marketplace_collections_pause_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO marketplace_collections_pause_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO marketplace_collections_pause_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO marketplace_collections_pause_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO marketplace_collections_pause_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO marketplace_collections_pause_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the projection from Marketplace's manifest and its listing
// services; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const matches = marketplaceModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "marketplace.settlement-negative-balance-projection",
    handlerKind: "projection",
    sourceContextName: "settlement",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("marketplace", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = marketplaceModule.buildProjectionGroups().filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...marketplaceModule,
          eventSubscriptions: marketplaceModule.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
          eventReactions: [],
          buildProjectionGroups: () => groups,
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
  if (!result.acquired) throw new Error("incumbent could not acquire the marketplace collections pause lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='settlement' AND subscription_version=1`,
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the times. A pause carries the ids of
// its attempt, so those compare too; its one time of its own must be recent.
async function events(db: PgQueryable) {
  return (
    await db.query<{ event_id: string; stream_id: string; event_type: string; payload: string }>(
      `SELECT global_position,event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        (CASE WHEN event_id ~ '^mla_' THEN payload-'disabledAt' ELSE payload END)::text AS payload,metadata::text AS metadata,
        performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,occurred_at=recorded_at AS one_time,
        event_id !~ '^mla_' OR (payload->>'disabledAt' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND (payload->>'disabledAt')::timestamptz BETWEEN recorded_at-interval '1 minute' AND recorded_at) AS stamped,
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
  const dir = await mkdtemp(join(tmpdir(), "marketplace-collections-pause-runner-"));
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
        if (!(await done)) throw new Error("marketplace collections pause runner exited without receipt");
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
  "pauses a seller's listings for collections natively with the incumbent's attempts, appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing marketplace collections pause fixture");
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
        wakes.push({ ...rest, emitted: typeof emittedAt });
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

      const settlement = createPostgresEventStore({ pool: source });
      const targets = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_collections_pause_fixture",
          audit: { performedByUserId: "usr_seller", forAccountId: "acc_fixture" },
          ...extra,
        }) as EventStoreContext;
      const wallet = (id: string) => "settlement.wallet-acc_" + id;
      const seller = (id: string) => "marketplace.seller-listing-availability-acc_" + id;
      const appendFact = async (id: string, eventType: string, payload: JsonObject, extra?: object) => {
        await settlement.appendToStream({
          streamId: wallet(id),
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType, payload }],
        });
      };
      const opened = (id: string, data: Record<string, unknown> = {}, extra?: object) =>
        appendFact(
          id,
          eventTypes[0]!,
          {
            accountId: "acc_" + id,
            balanceAmount: "-125.00",
            negativeSince: "2026-11-01T00:00:00.000Z",
            thresholdAmount: "100.00",
            gracePeriodDays: 14,
            openedAt: "2026-12-01T10:00:00.000Z",
            ...data,
          } as JsonObject,
          extra,
        );
      // The same stored fact, id included, on a seller's stream of both targets.
      let seeds = 0;
      const stored = async (id: string, type: string, payload: JsonObject = {}) => {
        const eventId = `evt_seed_${++seeds}` as EventId;
        for (const store of targets)
          await store.appendToStream({
            streamId: seller(id),
            expectedVersion: "any",
            context: context(),
            events: [{ eventId, eventType: availability + type, payload: { accountId: "acc_" + id, ...payload } }],
          });
      };
      const travel = {
        reasonCategory: "travel",
        availableAgainOn: "2030-01-09",
        availableAgainAt: "2030-01-09T05:00:00.000Z",
        disabledAt: "2026-11-20T00:00:00.000Z",
        disabledBy: "seller",
      };
      const operations = { reasonCategory: "operations", availableAgainOn: null, disabledAt: travel.disabledAt };
      const resumed = (id: string) =>
        stored(id, "enabled", { enabledAt: "2026-12-05T00:00:00.000Z", enabledBy: "seller" });
      const ts = (db = inc, c = otherControl, owner = "marketplace-collections-pause-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "marketplace-collections-pause-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ stamped: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // The sellers whose listings were paused for collections, in order.
      const pauses = async () =>
        (await events(native))
          .filter((event) => event.event_id.startsWith("mla_"))
          .map((event) => event.stream_id.slice(seller("").length));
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
        // Open listings pause for operations, and so do listings paused for
        // another reason or until a date. The same pause stands, also one from
        // before planned returns, though a fact without the date it returns on
        // does not. The offers side, away windows and commitments change
        // nothing, the fact's trace is left behind and another type passes by.
        const trace = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
        await stored("b", "disabled", travel);
        await stored("c", "disabled", operations);
        await stored("d", "disabled", { reasonCategory: "operations", availableAgainAt: null });
        await stored("e", "offers-disabled", { ...operations, availableAgainAt: null, disabledBy: "seller" });
        await stored("e", "offers-enabled", { enabledAt: travel.disabledAt, enabledBy: "seller" });
        await stored("e", "away-window-scheduled", {
          startsAt: "2030-01-01T00:00:00.000Z",
          endsAt: null,
          reasonCategory: "travel",
          scheduledAt: travel.disabledAt,
          scope: "both",
        });
        await stored("e", "commitment-checked", { offerId: "off_1", listingId: "lst_1", checkedAt: travel.disabledAt });
        await stored("f", "disabled", { ...operations, availableAgainAt: null });
        await resumed("f");
        await stored("g", "away-window-cancelled", { cancelledAt: travel.disabledAt });
        await opened("a");
        await opened("a");
        await appendFact("a", "settlement.wallet.negative-balance-collections-closed", { accountId: "acc_a" });
        for (const id of ["b", "c", "d", "e", "f"]) await opened(id);
        await opened("g", {}, { trace });
        await opened("h:1.2,3=4|5%6-7");
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await pauses()).toEqual(["a", "b", "d", "e", "f", "g", "h:1.2,3=4|5%6-7"]);
        const [first] = (await events(native)).filter((event) => event.stream_id === seller("a"));
        expect(first).toMatchObject({
          event_type: availability + "disabled",
          tenant_id: "tnt_marketplace_system",
          performed_by_user_id: "usr_marketplace_system",
          for_account_id: "acc_a",
        });
        expect(first!.event_id).toMatch(/^mla_[0-9a-f]{64}:0$/u);
        expect(JSON.parse(first!.payload)).toEqual({
          accountId: "acc_a",
          reasonCategory: "operations",
          availableAgainOn: null,
          availableAgainAt: null,
          disabledBy: "seller",
          preserveOtherSide: true,
        });
        for (const event of await events(native)) expect(event).toMatchObject({ trace_id: null, span_id: null });
        // A projection's ledger records no output, whatever its handler appends.
        for (const row of await ledger(native)) expect(row.output_global_positions).toBeNull();
        console.info("a: each state the listings can be in, repeats and filters");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back. Each finds the pause the other made, and pauses again once the
        // seller resumed.
        await opened("i");
        note("b-placed", await probe());
        await opened("i");
        await opened("j");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-collections-pause-incumbent" });
        await opened("j");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-collections-pause-native" });
        await ts();
        await parity();
        await resumed("j");
        await opened("j");
        note("b-again", await probe());
        await ts();
        await parity();
        expect((await pauses()).slice(-3)).toEqual(["i", "j", "j"]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Marketplace as a wake context notifies as the incumbent does.
        await opened("k", {}, { trace });
        await opened("k");
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toMatchObject([
          {
            correlationId: (await events(native)).at(-1)!.event_id,
            emitted: "string",
            payload: { sourceContextName: "marketplace", eventTypes: [availability + "disabled"] },
          },
        ]);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every fact. A seller who resumed after
        // the fact that paused them stays open, for the stream holds that
        // attempt. A repeat that found them paused left no attempt behind, so
        // its replay pauses them again. The incumbent does the same.
        for (const id of ["a", "b"]) await resumed(id);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const earlier = await pauses();
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "marketplace-collections-pause-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await pauses()).toEqual([...earlier, "a"]);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: a replay honours recorded attempts");

        // An operator's rebuild replays even a current group.
        const kept = await events(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The seller acts between the command's load and its append. That page
        // rolls back and quarantines nothing, and the same pass applies the
        // fact again by itself over the moved stream.
        await stored("l", "away-window-cancelled", { cancelledAt: travel.disabledAt });
        await opened("l");
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_moved',$1,moved.current_version,'tnt_other','marketplace','marketplace.seller-listing-availability',$2,$3::jsonb,h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [seller("l"), availability + "disabled", JSON.stringify({ accountId: "acc_l", ...travel })],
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
            if (waited > 400) throw new Error("the native append never waited for the seller's stream");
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
        expect((await events(native)).slice(-2).map((event) => event.event_id.slice(0, 4))).toEqual(["evt_", "mla_"]);
        console.info("i: a stream that moved under the command is decided again");

        // The ledger write after the append fails: the pause, the head and the
        // checkpoint all roll back with it.
        await opened("m");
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

        // A payload that is no object stalls both groups before the fact until
        // the source is mended.
        await opened("n");
        const { rows: whole } = await source.query<{ payload: string }>(
          "SELECT payload::text AS payload FROM event_store_events WHERE stream_id=$1",
          [wallet("n")],
        );
        await source.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [wallet("n")]);
        note("s-data", await probe());
        let refused = "applied";
        await ts().catch(() => {
          refused = "stalled";
        });
        note("s-data-incumbent", refused);
        for (const db of [native, inc]) await reposition(db);
        await source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1", [
          wallet("n"),
          whole[0]!.payload,
        ]);
        note("s-mended", await probe());
        await ts();
        expect((await pauses()).slice(-2)).toEqual(["m", "n"]);
        await parity();
        console.info("s: a payload that is no object stalls");

        // The command's rejections, each on its own wallet: no account
        // (deferring a later fact), one the recovery contract refuses, a
        // number, a seller's stream with a fact the aggregate does not know and
        // one whose ignored fact holds a list, which the store refuses to read.
        // Seller o keeps moving.
        await stored("q4", "archived");
        await stored("q5", "commitment-checked");
        for (const db of [native, inc])
          await db.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [seller("q5")]);
        await opened("q1", { accountId: null });
        await opened("q1");
        await opened("q2", { accountId: "acc q2" });
        await opened("q3", { accountId: 3 });
        await opened("q4");
        await opened("q5");
        await opened("o");
        note("d", await probe());
        await ts();
        await parity();
        const blocked = async () =>
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              String(b.stream_id).slice(wallet("").length),
              b.deferred_event_count,
            ]),
          );
        note("d-blocked", await blocked());
        const retryIncumbent = async (id: string) =>
          String(
            (
              await leased(otherControl, "marketplace-collections-pause-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(wallet(id), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: wallet("q2") }));
        note("d-retry-incumbent", await retryIncumbent("q2"));
        note("d-retry-none", await probe({ retry: wallet("none_blocked") }));
        await parity();
        // The account is corrected: a retry pauses its listings and settles the
        // deferred fact, which finds them paused.
        await source.query(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{accountId}','\"acc_q1\"') WHERE stream_id=$1 AND stream_version=1",
          [wallet("q1")],
        );
        note("d-late", await probe({ retry: wallet("q1") }));
        note("d-late-incumbent", await retryIncumbent("q1"));
        await parity();
        expect((await pauses()).slice(-2)).toEqual(["o", "q1"]);
        console.info("d: the command's throws quarantine the same wallets; a retry pauses");

        // Recorded attempts that no longer read as this command's: for another
        // account, with another request, without a record and without the fact
        // that ends one. A replay quarantines each on both sides, and neither
        // completes a rebuild with blocked streams.
        for (const db of [native, inc]) {
          const change = (id: string, set: string) =>
            db.query(`UPDATE event_store_events SET ${set} WHERE stream_id=$1 AND event_id ~ '^mla_'`, [seller(id)]);
          await change("d", "for_account_id='acc_other'");
          await change("e", "metadata=jsonb_set(metadata,'{marketplaceAttempt,requestHash}','\"0\"')");
          await change("f", "metadata='{}'");
          await change("g", `event_type='${availability}offers-disabled'`);
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        }
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "marketplace-collections-pause-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        note("e-blocked", await blocked());
        console.info("e: conflicting attempts quarantine, and a replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 10 9",
        "b-placed=applied 11 1",
        "b-incumbent=2",
        "b-native=applied 14 1",
        "b-again=applied 15 1",
        "w=applied 17 2",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 17 0",
        "g-steps=reset,completed",
        "g-after=applied 17 0",
        "i-raced=applied 18 1",
        "i-again=applied 18 0",
        "j-refused=page refused",
        "j-again=applied 19 1",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-mended=applied 20 1",
        "d=applied 27 7",
        'd-blocked=[["q1",1],["q2",0],["q3",0],["q4",0],["q5",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late=resolved",
        "d-late-incumbent=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'marketplace.marketplace-settlement-negative-balance-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        'e-blocked=[["d",0],["e",0],["f",0],["g",0],["q1",1],["q2",0],["q3",0],["q4",0],["q5",0]]',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
