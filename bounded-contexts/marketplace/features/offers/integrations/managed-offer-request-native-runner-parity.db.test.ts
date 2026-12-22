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
import { module as marketplaceModule } from "../../../index";

const name = "marketplace_managed_offer_request_runner_parity";
const projectionName = "marketplace-managed-offer-reaction";
const key = projectionName + ":pricing:v1";
const leaseName = "projection-group:marketplace." + projectionName;
const eventTypes = ["pricing.market-price.estimated"];
const channel = "platform_event_store_commits";
const roles = [
  "marketplace_managed_offer_request_source_reader",
  "marketplace_managed_offer_request_target_writer",
  "marketplace_managed_offer_request_lease_writer",
] as const;
const schemas = [
  "marketplace_managed_offer_request_events",
  "marketplace_managed_offer_request_native",
  "marketplace_managed_offer_request_control",
  "marketplace_managed_offer_request_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_MANAGED_OFFER_REQUEST_RUNNER_URL,
    marker = process.env.MARKETPLACE_MANAGED_OFFER_REQUEST_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_MANAGED_OFFER_REQUEST_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_MANAGED_OFFER_REQUEST_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_managed_offer_request_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_managed_offer_request_runner_parity$/u.test(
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
    throw new Error("invalid managed offer request runner fixture");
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
          [name, "marketplace-managed-offer-request-runner-parity:" + marker, roles, major],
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
  // Marketplace's full schema, its event store among it: the reaction starts
  // its work streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplaceModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO marketplace_managed_offer_request_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO marketplace_managed_offer_request_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO marketplace_managed_offer_request_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO marketplace_managed_offer_request_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO marketplace_managed_offer_request_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO marketplace_managed_offer_request_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO marketplace_managed_offer_request_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO marketplace_managed_offer_request_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the reaction from Marketplace's manifest and its services; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const matches = marketplaceModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "marketplace.managed-offer-reaction",
    handlerKind: "reaction",
    sourceContextName: "pricing",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("marketplace", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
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
          eventSubscriptions: [],
          eventReactions: marketplaceModule.eventReactions?.filter((r) => r.reactionName === projectionName),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the managed offer request lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='pricing' AND subscription_version=1`,
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids, which are the appender's own
// and must have the store's shape. A time is masked where it is the appender's:
// one time for the event and one its work is available from, just before now.
async function events(db: PgQueryable) {
  return (
    await db.query<{
      global_position: string;
      stream_id: string;
      stream_version: string;
      event_type: string;
      tenant_id: string;
      payload: string;
      available: string | null;
      recorded: string;
      trace_id: string | null;
    }>(
      `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,(payload-'availableAt')::text AS payload,
        CASE WHEN payload->>'availableAt' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' AND (payload->>'availableAt')::timestamptz BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute'
          THEN 'now' ELSE payload->>'availableAt' END AS available,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        CASE WHEN recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' THEN 'now' ELSE recorded_at::text END AS recorded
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
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status FROM event_subscription_applications ORDER BY global_position",
    )
  ).rows;
}
// The positions each applied fact recorded for what it appended.
async function outputs(db: PgQueryable) {
  return (
    await db.query<{ output_global_positions: string[] | null }>(
      "SELECT output_global_positions FROM event_subscription_applications WHERE status='applied' ORDER BY global_position",
    )
  ).rows.map((row) => row.output_global_positions);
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
  const dir = await mkdtemp(join(tmpdir(), "marketplace-managed-offer-request-runner-"));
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
        if (!(await done)) throw new Error("managed offer request runner exited without receipt");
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
  "requests managed offer work natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing managed offer request fixture");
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

      const pricing = createPostgresEventStore({ pool: source });
      const targets = [native, inc].map((pool) => ({ pool, store: createPostgresEventStore({ pool }) }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_managed_offer_fixture",
          audit: { performedByUserId: "usr_pricing", forAccountId: "acc_pricing" },
          ...extra,
        }) as EventStoreContext;
      const price = (n: number | string) => "pricing.market-price-" + n;
      const product = (n: number | string) => ({ catalogItemId: "cat_" + n, productId: "cat_" + n + "::finish:foil" });
      // One estimate on a stream of its own, and the id it was stored under.
      const estimated = async (
        n: number | string,
        data: object = {},
        extra?: object,
        type = "market-price.estimated",
      ) => {
        const [event] = await pricing.appendToStream({
          streamId: price(n),
          expectedVersion: "any",
          context: context(extra),
          events: [
            {
              eventType: "pricing." + type,
              payload: { ...product(n), amount: "12.50", ...data } as unknown as JsonObject,
            },
          ],
        });
        return event!.eventId;
      };
      /** The work an estimate asks for, named as `enqueue` names it. */
      const work = (n: number | string, eventId: string) =>
        "marketplace.offer-work-" +
        createHash("sha256")
          .update(JSON.stringify([product(n), eventId]))
          .digest("hex");
      // Events the scheduled runner left on a work stream, the same on both
      // targets and recorded before anything the reaction appends.
      const stored = async (streamId: string, types: string[]) => {
        for (const { pool, store } of targets) {
          const appended = await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context: context(),
            events: types.map((type) => ({ eventType: "marketplace.offer." + type, payload: { status: "completed" } })),
          });
          await pool.query(
            "UPDATE event_store_events SET recorded_at='2026-12-01T00:00:00Z',occurred_at='2026-12-01T00:00:00Z' WHERE event_id=ANY($1::text[])",
            [appended.map(({ eventId }) => eventId)],
          );
          await pool.query("UPDATE event_store_streams SET updated_at='2026-12-01T00:00:00Z' WHERE stream_id=$1", [
            streamId,
          ]);
        }
      };
      const ts = (db = inc, c = otherControl, owner = "marketplace-managed-offer-request-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "marketplace-managed-offer-request-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      // The target's events by their place in the store. An append that rolls
      // back leaves a gap in the positions, and the two sides roll back at
      // different steps.
      const placed = async (db: PgQueryable) =>
        (await events(db)).map((event, place) => ({ ...event, global_position: place }));
      async function parity() {
        const appended = await placed(native);
        expect(appended).toEqual(await placed(inc));
        // The incumbent appends to its store directly, so its ledger says each
        // estimate appended nothing. The native ledger holds the position.
        expect((await outputs(inc)).flat()).toEqual([]);
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect((await checkpoint(native))?.pos).toEqual((await checkpoint(inc))?.pos);
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // The work requested so far, in order.
      const requested = async () =>
        (await events(native)).filter((event) => event.recorded === "now").map((event) => event.stream_id);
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
        // A Product's estimate and its next one, a traced one, another
        // tenant's, text that JSON escapes, empty ids and another type.
        const first = await estimated(1);
        const second = await estimated(1, { amount: "13.00" });
        const traced = await estimated(
          2,
          {},
          {
            trace: {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              parentSpanId: "b7ad6b7169203331",
              traceState: "vendor=1",
            },
          },
        );
        const other = await estimated(3, {}, { tenantId: "tnt_other_fixture" });
        const quoted = 'caf\u00e9 "\\\n\u2028\u007f \ud83d\ude00';
        const escaped = await estimated(quoted);
        await estimated("empty", { catalogItemId: "", productId: "" });
        await estimated(4, {}, undefined, "market-price.withdrawn");
        // Work the scheduled runner has finished, and a stream row a guard left
        // with no event on it.
        const finished = await estimated(5);
        await stored(work(5, finished), ["work-requested", "work-claimed", "work-progressed"]);
        const guarded = await estimated(6);
        for (const { pool } of targets)
          await pool.query(
            "INSERT INTO event_store_streams (stream_id,current_version,updated_at) VALUES ($1,0,now())",
            [work(6, guarded)],
          );
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        const empty = (await requested())[5]!;
        expect(await requested()).toEqual([
          work(1, first),
          work(1, second),
          work(2, traced),
          work(3, other),
          work(quoted, escaped),
          empty,
          work(6, guarded),
        ]);
        const made = (await events(native)).filter((event) => event.recorded === "now");
        for (const event of made)
          expect(event).toMatchObject({
            event_type: "marketplace.offer.work-requested",
            stream_version: "1",
            available: "now",
            metadata: "{}",
            performed_by_user_id: "usr_pricing",
            for_account_id: "acc_pricing",
            // The incumbent leaves the estimate's trace behind.
            trace_id: null,
            span_id: null,
            parent_span_id: null,
            trace_state: null,
          });
        expect(made.map((event) => event.tenant_id)).toEqual(
          made.map((_, n) => (n === 3 ? "tnt_other_fixture" : "tnt_managed_offer_fixture")),
        );
        expect(JSON.parse(made[0]!.payload)).toEqual({
          ...product(1),
          kind: "reaction",
          workId: work(1, first).slice("marketplace.offer-work-".length),
          afterOfferId: "",
          status: "pending",
        });
        const recorded = await outputs(native);
        note("a-outputs", JSON.stringify(recorded.map((positions) => positions?.length)));
        expect(recorded.flat()).toEqual(made.map((event) => event.global_position));
        console.info("a: requests, repeats, stored shapes and filters");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back.
        const byIncumbent = await estimated(7);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-managed-offer-request-incumbent" });
        await ts();
        const byNative = await estimated(8);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-managed-offer-request-native" });
        await ts();
        await parity();
        expect((await requested()).slice(-2)).toEqual([work(7, byIncumbent), work(8, byNative)]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Marketplace as a wake context notifies as the incumbent
        // does. A traced estimate's request is correlated by its own event.
        await estimated(9);
        await estimated(10, {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        const known = await estimated(11);
        await stored(work(11, known), ["work-requested"]);
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toHaveLength(2);
        for (const wake of nativeWakes)
          expect(wake).toMatchObject({
            correlationId: "event",
            emitted: "string",
            payload: { sourceContextName: "marketplace", eventTypes: ["marketplace.offer.work-requested"] },
          });
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every estimate. Each names work that
        // was requested before, some of it further on, so neither side appends.
        await stored(work(1, first), ["work-claimed", "work-progressed"]);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled(probe));
        const syncIncumbent = async () => {
          let settled = "completed";
          await leased(otherControl, "marketplace-managed-offer-request-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, source).group, ctx),
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          return settled;
        };
        note("f-incumbent", await syncIncumbent());
        await parity();
        expect(await events(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay requests nothing again");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // A payload that is no object stops both groups and quarantines
        // nothing. Once it is corrected both go on.
        const correct = (n: number, expression: string) =>
          source.query(`UPDATE event_store_events SET payload=${expression} WHERE stream_id=$1 AND stream_version=1`, [
            price(n),
          ]);
        await estimated(12);
        await correct(12, "'[]'::jsonb");
        note("t-list", await probe());
        await expect(ts()).rejects.toThrow();
        for (const db of [native, inc]) expect((await quarantineDetail(db)).poison).toEqual([]);
        await correct(12, `'${JSON.stringify(product(12))}'::jsonb`);
        note("t-list-corrected", await probe());
        await ts();
        await parity();
        console.info("t: a payload that is no object stalls without a quarantine");

        // An estimate without an exact Product, each on its own stream: no
        // Product (deferring a later estimate), a null one and a number for the
        // Catalog Item. 16 keeps moving.
        await estimated(13, { productId: undefined });
        const deferred = await estimated(13);
        await estimated(14, { productId: null });
        await estimated(15, { catalogItemId: 4 });
        const moving = await estimated(16);
        note("d", await probe());
        await ts();
        await parity();
        expect((await requested()).at(-1)).toBe(work(16, moving));
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              Number((b.stream_id as string).slice(price("").length)),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (n: number) =>
          String(
            (
              await leased(otherControl, "marketplace-managed-offer-request-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(price(n), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: price(14) }));
        note("d-retry-incumbent", await retryIncumbent(14));
        note("d-retry-none", await probe({ retry: price("none_blocked") }));
        await parity();
        // The estimate is corrected: a retry requests its work, and the work of
        // the estimate it had deferred.
        const unblocked = (await requested()).length;
        for (const n of [13, 15]) {
          await correct(n, `payload||'${JSON.stringify(product(n))}'`);
          note("d-late-" + n, await probe({ retry: price(n) }));
          note("d-late-incumbent-" + n, await retryIncumbent(n));
        }
        await parity();
        expect(await requested()).toHaveLength(unblocked + 3);
        expect((await requested())[unblocked + 1]).toBe(work(13, deferred));
        console.info("d: the throws quarantine the same streams; a retry requests");

        // A lost recovery marker with a blocked stream: both replay and
        // complete no rebuild.
        const appended = await events(native);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await syncIncumbent());
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await events(native)).toEqual(appended);
        await parity();
        console.info("e: replay with a blocked stream settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 9 8",
        "a-outputs=[1,1,1,1,1,1,0,1]",
        "b-incumbent=1",
        "b-native=applied 11 1",
        "w=applied 14 3",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 14 0",
        "g-steps=reset,completed",
        "g-after=applied 14 0",
        "t-list=source refused",
        "t-list-corrected=applied 15 1",
        "d=applied 20 5",
        "d-blocked=[[13,1],[14,0],[15,0]]",
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late-13=resolved",
        "d-late-incumbent-13=resolved",
        "d-late-15=resolved",
        "d-late-incumbent-15=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'marketplace.marketplace-managed-offer-reaction' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
