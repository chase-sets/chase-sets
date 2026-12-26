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

const name = "marketplace_payment_instrument_runner_parity";
const publishedType = "payments.checkout-affordances-published";
const mirroredType = "marketplace.buyer-payment-instrument.mirrored";
const lifecycle = "marketplace.offer-payment-authorization.";
const groups = {
  mirror: {
    projection: "marketplace.buyer-payment-instrument-projection",
    source: "payments",
    kind: "projection",
    batch: 100,
    eventTypes: [publishedType],
  },
  check: {
    projection: "marketplace.offer-payment-authorization-reconcile",
    source: "marketplace",
    kind: "reaction",
    batch: 1,
    eventTypes: [mirroredType, lifecycle + "authorized", lifecycle + "resumed"],
  },
} as const;
type Group = keyof typeof groups;
/** The mirror first: the check reads what it appends. */
const groupNames = ["mirror", "check"] as const;
const key = (group: Group) => `${groups[group].projection}:${groups[group].source}:v1`;
const keys = groupNames.map(key);
const leaseName = (group: Group) => "projection-group:marketplace." + groups[group].projection;
const channel = "platform_event_store_commits";
const roles = [
  "payment_instrument_payments_reader",
  "payment_instrument_marketplace_reader",
  "payment_instrument_target_writer",
  "payment_instrument_lease_writer",
] as const;
const schemas = [
  "payment_instrument_payments_events",
  "payment_instrument_native",
  "payment_instrument_control",
  "payment_instrument_incumbent",
  "incumbent_control",
] as const;
/** The schema each role reads or writes: the check reads the store it writes to. */
const reaches = [schemas[0], schemas[1], schemas[1], schemas[2]] as const;

function configuration() {
  const url = process.env.MARKETPLACE_PAYMENT_INSTRUMENT_RUNNER_URL,
    marker = process.env.MARKETPLACE_PAYMENT_INSTRUMENT_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_PAYMENT_INSTRUMENT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_PAYMENT_INSTRUMENT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_payment_instrument_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_payment_instrument_runner_parity$/u.test(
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
    throw new Error("invalid marketplace payment instrument runner fixture");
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
          [name, "marketplace-payment-instrument-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${reaches[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${reaches[i]} TO ${role}`);
    }
  });
  const [payments, native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  await payments.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Marketplace's full schema, its event store among it: both groups append there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplaceModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [store, reader] of [
    [payments, roles[0]],
    [native, roles[1]],
  ] as const)
    await store.query(`GRANT SELECT ON event_store_events,event_store_events_global_position_seq TO ${reader}`);
  // The mirror upserts a buyer's publication and replaces their payment methods,
  // which the check reads. Both insert events and move stream heads, and change
  // no stored event. A reset clears a subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON marketplace_buyer_payment_instrument_snapshots TO payment_instrument_target_writer;
        GRANT SELECT,INSERT,DELETE ON marketplace_buyer_payment_instruments TO payment_instrument_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO payment_instrument_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO payment_instrument_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO payment_instrument_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO payment_instrument_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO payment_instrument_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO payment_instrument_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO payment_instrument_lease_writer",
  );
  return { payments, native, control, inc, otherControl, passwords };
}

// The worker builds both groups from Marketplace's manifest and its own
// authorization services.
function incumbent(of: Group, target: PgTransactionalPool, payments: PgTransactionalPool) {
  const { projection, source, kind, batch, eventTypes } = groups[of];
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const matches = marketplaceModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: projection,
    handlerKind: kind,
    sourceContextName: source,
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const from = source === "payments" ? payments : target;
  const runner = createSubscriptionRunner("marketplace", target, from, subscription);
  expect(runner).toMatchObject({
    checkpointKey: key(of),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: batch,
  });
  const declared = marketplaceModule.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(declared).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...marketplaceModule,
          eventSubscriptions: marketplaceModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          eventReactions: marketplaceModule.eventReactions?.filter((r) => r.reactionName === projection),
          buildProjectionGroups: () => declared,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  expect(group!.handlerKind === "reaction").toBe(kind === "reaction");
  return { runner, group: group! };
}

async function leased<T>(
  group: Group,
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: leaseName(group), ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire a payment instrument lease");
  return result.result;
}
const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const token = async (db: PgQueryable, group: Group) =>
  BigInt(
    String(
      (
        await all(db, "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1", [
          leaseName(group),
        ])
      )[0]?.fencing_token,
    ),
  );
const checkpoints = (db: PgQueryable) =>
  all(
    db,
    `SELECT c.checkpoint_key,c.projection_name,c.source_context_name,c.subscription_version,c.last_global_position AS pos,
        r.last_global_position AS marker,c.lease_owner_id AS owner
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        ORDER BY c.checkpoint_key`,
  );
/** Marketplace's copy of the payment methods Payments published. */
const copies = async (db: PgQueryable) => ({
  publications: await all(
    db,
    "SELECT account_id,published_at::text AS published_at,last_stream_version FROM marketplace_buyer_payment_instrument_snapshots ORDER BY account_id",
  ),
  methods: await all(
    db,
    "SELECT account_id,instrument_id,category,readiness,checkout_eligible,display_label,removed_at::text AS removed_at FROM marketplace_buyer_payment_instruments ORDER BY account_id,instrument_id",
  ),
});
type StoredEvent = Record<string, unknown> & { stream_id: string; event_type: string; payload: string };
// Every column of the target's events in the order of their positions. An id is
// the appender's own unless the fixture gave it, and must have the store's shape.
const events = async (db: PgQueryable) =>
  (await all(
    db,
    `SELECT global_position,CASE WHEN event_id ~ '^evt_seed_' THEN event_id END AS seeded,stream_id,stream_version,tenant_id,
        stream_context_name,stream_category,event_type,payload::text AS payload,metadata::text AS metadata,
        performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_(seed_[0-9]+|[0-9A-HJKMNP-TV-Z]{26})$' AS named,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
  )) as StoredEvent[];
// A rolled back append spends positions. The next one then follows the last event.
const reposition = (db: PgQueryable) =>
  db.query(
    "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
  );
// The row count of every table: a handler that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
// An event of the target's own store has its appender's id, unless the fixture gave it.
const known = "CASE WHEN source_context_name='payments' OR event_id ~ '^evt_seed_' THEN event_id END AS event_id";
const ledger = (db: PgQueryable) =>
  all(
    db,
    `SELECT a.projection_key,CASE WHEN a.projection_key=$1 OR a.event_id ~ '^evt_seed_' THEN a.event_id END AS event_id,
        a.stream_id,a.stream_version,a.global_position,a.event_type,a.status,a.output_global_positions
        FROM event_subscription_applications a ORDER BY a.projection_key,a.global_position`,
    [key("mirror")],
  );
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent the message of its error.
const quarantine = async (db: PgQueryable) => ({
  blocked: await all(
    db,
    "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
  ),
  poison: await all(
    db,
    `SELECT projection_key,${known},projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position`,
  ),
});
const generations = (db: PgQueryable) =>
  all(
    db,
    "SELECT g.projection_name,g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) ORDER BY g.projection_name",
  );

/** `second` is another worker's pass. */
type ProbeInput = { group: Group; step?: "recover" | "rebuild"; retry?: string; wakes?: true; second?: true };
/** `killed` ends the process where it stands. */
type Probe = (input: ProbeInput, killed?: AbortSignal) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "marketplace-payment-instrument-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [payments, marketplace, target, control] = roles.map((role, i) => {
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
      const probe: Probe = async (input, killed) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
          killSignal: "SIGKILL",
          ...(killed ? { signal: killed } : {}),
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
        proc.stdin.end(JSON.stringify({ payments, marketplace, target, control, marker: config.marker, ...input }));
        if (!(await done)) {
          if (killed?.aborted) return "killed";
          throw new Error("marketplace payment instrument runner exited without receipt");
        }
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      for (const group of groupNames) expect(await probe({ group })).toBe("pass refused");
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
  "mirrors buyers' payment methods and ends the authorizations that lost theirs natively with the incumbent's rows, appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing marketplace payment instrument fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { payments, native, control, inc, otherControl, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );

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

      const publications = createPostgresEventStore({ pool: payments });
      const stores = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (user: string, forAccountId: string, extra: object = {}) =>
        ({
          tenantId: "tnt_payment_instrument_fixture",
          audit: { performedByUserId: user, forAccountId },
          ...extra,
        }) as EventStoreContext;
      const trace = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
      const at = "2026-12-01T10:00:00.000Z";
      const acc = (buyer: string) => "acc_" + buyer;
      const affordances = (buyer: string) => "payments.checkout-affordances-" + acc(buyer);
      const copied = (buyer: string) => "marketplace.buyer-payment-instrument-mirror-" + acc(buyer);
      const stream = (buyer: string) => "marketplace.offer-payment-authorization-" + acc(buyer);

      // A payment method and a publication as Payments writes them.
      const method = (instrumentId: string, data: object = {}) => ({
        instrumentId,
        paymentMethodCategory: "card",
        instrumentRiskClusterKey: null,
        displayLabel: "Visa ending 4242",
        confirmationExperience: "off-session-token",
        readiness: "ready",
        checkoutEligible: true,
        isDefault: false,
        removedAt: null,
        createdAt: at,
        updatedAt: at,
        ...data,
      });
      const bankMethod = method("pmi_bank", {
        paymentMethodCategory: "bank-account",
        instrumentRiskClusterKey: "risk_1",
        displayLabel: "Checking ending 6789",
        isDefault: true,
      });
      const usable = [method("pmi_card"), bankMethod];
      const published = async (
        buyer: string,
        savedCheckoutInstruments: unknown,
        data: object = {},
        { extra = {}, streamId = affordances(buyer), eventType = publishedType } = {},
      ) => {
        const payload = { accountId: acc(buyer), savedCheckoutInstruments, publishedAt: at, ...data } as JsonObject;
        await publications.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context("usr_payments", "acc_platform", extra),
          events: [{ eventType, payload }],
        });
      };

      // An authorization's facts as the runtime records them.
      const consentVersion = "offer-automatic-charge-v1";
      const hash = "0123456789abcdef".repeat(4);
      const card = { useBalance: false, instrumentId: "pmi_card", category: "card" };
      const bank = { useBalance: true, instrumentId: "pmi_bank", category: "bank-account" };
      const balance = { useBalance: true, instrumentId: null, category: null };
      const operation = (id: string) => ({ operation: { id, requestHash: hash } });
      const record = (buyer: string, snapshot: Record<string, unknown> = {}) => ({
        buyerAccountId: acc(buyer),
        snapshot: {
          state: "active",
          generation: 1,
          source: card,
          consentVersion,
          latestHeldOrderId: null,
          ...snapshot,
        },
      });
      let seeds = 0;
      const fact = (type: string, payload: object) => ({
        eventId: `evt_seed_${++seeds}` as EventId,
        eventType: type,
        payload: payload as JsonObject,
      });
      const version = async (buyer: string) =>
        Number(
          (await all(native, "SELECT current_version FROM event_store_streams WHERE stream_id=$1", [stream(buyer)]))[0]
            ?.current_version ?? 0,
        );
      const standing = (buyer: string, state: string, streamVersion: number, available = state === "active") =>
        fact(lifecycle + "changed", { buyerAccountId: acc(buyer), state, available, streamVersion });
      /** A change of a buyer's authorization and the standing fact that follows it. */
      const change = async (
        buyer: string,
        type: string,
        snapshot: Record<string, unknown> = {},
        extra: object = {},
      ) => {
        const payload = { ...record(buyer, snapshot), ...extra };
        return [
          fact(lifecycle + type, payload),
          standing(buyer, String(payload.snapshot.state), (await version(buyer)) + 2),
        ];
      };
      const appended = (buyer: string, facts: ReturnType<typeof fact>[], account = acc(buyer)) => ({
        streamId: stream(buyer),
        expectedVersion: "any" as const,
        context: context("usr_buyer", account),
        events: facts,
      });
      // The same stored facts, ids included, on a buyer's stream of both targets.
      const stored = async (...args: Parameters<typeof appended>) => {
        for (const store of stores) await store.appendToStream(appended(...args));
      };
      const changed = async (...args: Parameters<typeof change>) => stored(args[0], await change(...args));

      const ts = (group: Group, db = inc, c = otherControl) =>
        leased(group, c, "payment-instrument-incumbent", (ctx) =>
          incumbent(group, db, payments).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        for (const group of groupNames)
          await leased(group, c, "payment-instrument-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(group, db, payments).group, ctx),
          );
      async function parity() {
        expect(await copies(native)).toEqual(await copies(inc));
        const made = await events(native);
        expect(made).toEqual(await events(inc));
        for (const event of made) expect(event).toMatchObject({ named: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        const reached = async (db: PgQueryable) => (await checkpoints(db)).map(({ owner: _, ...row }) => row);
        expect(await reached(native)).toEqual(await reached(inc));
      }
      /** The buyers a type of fact was appended for by the groups, in order. */
      const buyers = async (type: string, prefix: string) =>
        (await events(native))
          .filter((event) => event.event_type === type && event.seeded === null)
          .map((event) => event.stream_id.slice(prefix.length));
      const mirrored = () => buyers(mirroredType, copied(""));
      const ended = () => buyers(lifecycle + "payment-method-unavailable", stream(""));
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];

      await withProbe(config, passwords, async (probe) => {
        const both = async (tag: string) => {
          for (const group of groupNames) {
            note(`${tag}-${group}`, await probe({ group }));
            await ts(group);
          }
          await parity();
        };
        // Recovery steps until one settles or refuses, starting after `first`.
        const recoverUntilSettled = async (group: Group, first?: string) => {
          const steps = first ? [first] : [];
          for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
            steps.push(await probe({ group, step: "recover" }));
          return steps.join(",");
        };
        const incumbentSync = (group: Group) =>
          leased(group, otherControl, "payment-instrument-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(group, inc, payments).group, ctx),
          ).then(
            () => "completed",
            (error: unknown) => (error instanceof Error ? error.message : "rejected"),
          );
        const lost = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=ANY($1::text[])", [
              keys,
            ]);
        };

        await both("empty");

        // Each publication replaces the buyer's payment methods and is recorded.
        // One that is older than the copy, from another stream, is neither. A
        // loose value is stored as PostgreSQL reads its text, an empty text holds
        // no methods, the fact's trace is left behind and another type passes by.
        await published("a", [
          ...usable,
          method("pmi_credit", {
            paymentMethodCategory: "platform-credit",
            readiness: "removed",
            checkoutEligible: false,
            removedAt: "2026-12-01T09:00:00.123Z",
          }),
        ]);
        await published("b", []);
        await published("a", [method("pmi_card", { readiness: "setup-required", displayLabel: "" })]);
        await published("a", [method("pmi_old")], {}, { streamId: affordances("a") + "-earlier" });
        await published("c", usable, { publishedAt: "2026-12-01T05:00:00-05:00" }, { extra: { trace } });
        await published("d:1.2,3=4|5%6-7", usable);
        await published("e", [
          method("pmi_loose", { displayLabel: 1e21, checkoutEligible: "yes", readiness: true, removedAt: "infinity" }),
        ]);
        await published("f", "");
        await published("a", [], {}, { eventType: "payments.wallet-funding-failed" });
        await drainWakes();
        for (const group of groupNames) note(`a-${group}`, await probe({ group }));
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        for (const group of groupNames) await ts(group);
        await parity();
        expect(await mirrored()).toEqual(["a", "b", "a", "c", "d:1.2,3=4|5%6-7", "e", "f"]);
        expect((await events(native)).find((event) => event.stream_id === copied("c"))).toMatchObject({
          tenant_id: "tnt_payment_instrument_fixture",
          performed_by_user_id: "usr_payments",
          for_account_id: "acc_c",
          payload: '{"buyerAccountId": "acc_c"}',
          trace_id: null,
          span_id: null,
        });
        const methodsOf = async (...of: string[]) =>
          (await copies(native)).methods.filter((row) => of.map(acc).includes(String(row.account_id)));
        const first = { account_id: "acc_a", instrument_id: "pmi_card", category: "card", checkout_eligible: true };
        expect(await methodsOf("a", "e", "f")).toEqual([
          { ...first, readiness: "setup-required", display_label: "", removed_at: null },
          {
            ...first,
            account_id: "acc_e",
            instrument_id: "pmi_loose",
            readiness: "true",
            display_label: "1e+21",
            removed_at: "infinity",
          },
        ]);
        // A projection's ledger records no output, whatever its handler appends.
        for (const entry of await ledger(native))
          if (entry.projection_key === key("mirror")) expect(entry.output_global_positions).toBeNull();
        console.info("a: each publication replaces and records a buyer's copy");

        // Buyers who authorized the card, and what is published of it next. An
        // authorization ends when its method is gone, is of another category, is
        // not ready or eligible, or was removed. A held one and one that charges
        // the balance alone have no method to lose.
        const fates = {
          kept: usable,
          later: [method("pmi_card", { removedAt: "2999-01-01T00:00:00.000Z" })],
          held: [],
          balance: [],
          removed: [bankMethod],
          category: [method("pmi_card", { paymentMethodCategory: "bank-account" })],
          credit: [method("pmi_card", { paymentMethodCategory: "platform-credit" })],
          unready: [method("pmi_card", { readiness: "setup-required" })],
          ineligible: [method("pmi_card", { checkoutEligible: false })],
          past: [method("pmi_card", { removedAt: "2026-12-01T09:00:00.000Z" })],
          infinite: [method("pmi_card", { removedAt: "infinity" })],
          never: [method("pmi_card", { removedAt: "-infinity" })],
        };
        for (const buyer of Object.keys(fates)) await published(buyer, usable);
        const none = { state: "none", generation: 0, source: null, consentVersion: null };
        const preview = { previewId: hash, source: card, consentVersion, authorityVersion: 3 };
        await stored("kept", [
          fact(lifecycle + "previewed", { ...record("kept", none), ...operation("op_1"), preview }),
        ]);
        for (const buyer of Object.keys(fates))
          await changed(buyer, "authorized", buyer === "balance" ? { source: balance } : {}, operation("op_2"));
        await changed("held", "held", { state: "held", latestHeldOrderId: "ord_1" });
        await changed("unpublished", "authorized");
        await both("c-authorized");
        expect(await ended()).toEqual(["unpublished"]);
        for (const [buyer, methods] of Object.entries(fates)) await published(buyer, methods);
        await both("c-published");
        expect((await ended()).slice(1)).toEqual(Object.keys(fates).slice(4));
        const unavailable = "payment-method-unavailable";
        expect(
          (await events(native))
            .filter((event) => event.stream_id === stream("removed"))
            .slice(-2)
            .map((event) => [event.event_type, Number(event.stream_version), JSON.parse(event.payload)]),
        ).toEqual([
          [lifecycle + unavailable, 3, record("removed", { state: unavailable })],
          [
            lifecycle + "changed",
            4,
            { buyerAccountId: "acc_removed", state: unavailable, available: false, streamVersion: 4 },
          ],
        ]);
        // A reaction's ledger records what it appended.
        expect(
          (await ledger(native)).filter((entry) => (entry.output_global_positions as string[] | null)?.length),
        ).toHaveLength(9);
        // A buyer resumes with a method that works, or with one that still does not.
        await changed("removed", "resumed", { generation: 2, source: bank }, operation("op_3"));
        await changed("category", "resumed", { generation: 2 }, operation("op_3"));
        await both("c-resumed");
        expect((await ended()).slice(9)).toEqual(["category"]);
        console.info("c: which payment methods still serve an authorization");

        // Hand the leased checkpoints to the incumbent on the native target and back.
        const owners = async () => (await checkpoints(native)).map(({ owner }) => owner);
        await published("handed", usable);
        await changed("handed", "authorized");
        for (const group of groupNames) {
          const before = await token(control, group);
          note(`b-${group}-incumbent`, String((await ts(group, native, control)).processed));
          await ts(group);
          expect(await token(control, group)).toBeGreaterThan(before);
        }
        await parity();
        expect(await owners()).toEqual(["payment-instrument-incumbent", "payment-instrument-incumbent"]);
        await published("handed", []);
        const handedBack = await token(control, "mirror");
        await both("b");
        expect(await token(control, "mirror")).toBeGreaterThan(handedBack);
        expect(await owners()).toEqual([
          "marketplace-payment-instrument-native",
          "marketplace-payment-instrument-native",
        ]);
        expect((await ended()).at(-1)).toBe("handed");
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Marketplace as a wake context notifies as the incumbent
        // does: of the copy the check waits for, and of the authorization's end.
        await published("woken", usable);
        await changed("woken", "authorized");
        await both("w-usable");
        await published("woken", [], {}, { extra: { trace } });
        for (const group of groupNames) {
          const types = group === "mirror" ? [mirroredType] : [lifecycle + unavailable, lifecycle + "changed"];
          // An id is its appender's own: each side's wake names its first event.
          const named = async (db: PgQueryable) => {
            const [made] = await all(
              db,
              "SELECT event_id FROM event_store_events WHERE event_type=$1 ORDER BY global_position DESC LIMIT 1",
              [types[0]],
            );
            return JSON.parse(
              JSON.stringify(await drainWakes()).replaceAll(String(made!.event_id), "evt_first"),
            ) as unknown;
          };
          await drainWakes();
          note(`w-${group}`, await probe({ group, wakes: true }));
          const nativeWakes = await named(native);
          await ts(group);
          expect(nativeWakes).toEqual(await named(inc));
          expect(nativeWakes).toMatchObject([
            {
              correlationId: "evt_first",
              emitted: "string",
              payload: { sourceContextName: "marketplace", eventTypes: types },
            },
          ]);
        }
        await parity();
        console.info("w: commit wakes");

        // Another worker's lease keeps a pass away, and of two workers at once one applies.
        await published("pair", usable);
        await changed("pair", "authorized");
        await published("pair", []);
        for (const group of groupNames) {
          await leased(group, control, "payment-instrument-other", async () => {
            note(`x-${group}`, await probe({ group }));
          });
          const pair = await Promise.all([probe({ group }), probe({ group, second: true })]);
          expect(pair.filter((receipt) => /^applied \d+ [1-9]\d*$/u.test(receipt))).toHaveLength(1);
          expect(pair.filter((receipt) => /^contended$|^applied \d+ 0$/u.test(receipt))).toHaveLength(1);
          await ts(group);
        }
        await parity();
        expect((await ended()).at(-1)).toBe("pair");
        console.info("x: one worker at a time");

        // A lost recovery marker replays every fact, and an operator's rebuild
        // does so for a current group. Each buyer's copy and authorization are
        // up to date already, so a replay writes and appends nothing.
        const settled = { copies: await copies(native), events: await events(native) };
        await lost();
        for (const group of groupNames) {
          note(`f-${group}-steps`, await recoverUntilSettled(group));
          note(`f-${group}-incumbent`, await incumbentSync(group));
        }
        await parity();
        expect(await generations(native)).toEqual(await generations(inc));
        note("f-generations", JSON.stringify((await generations(native)).map((g) => [g.state, g.projection_revision])));
        for (const group of groupNames) {
          note(`f-${group}-current`, await probe({ group, step: "recover" }));
          note(`g-${group}-steps`, await recoverUntilSettled(group, await probe({ group, step: "rebuild" })));
          note(`g-${group}-after`, await probe({ group }));
        }
        expect({ copies: await copies(native), events: await events(native) }).toEqual(settled);
        console.info("f, g: a replay and an operator's rebuild append nothing");

        const until = async (what: string, reached: () => Promise<boolean>) => {
          for (let waited = 0; !(await reached()); waited++) {
            if (waited > 1500) throw new Error(what);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        const sessions = (state: string) =>
          all(pools.admin, `SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND ${state}`, [roles[2]]);
        const waits = (what: string) =>
          until(`the native ${what} never waited`, async () => (await sessions("wait_event_type='Lock'")).length > 0);
        /** Runs `work` on an open transaction of the native target, which ends with it. */
        const holding = async (work: (held: Awaited<ReturnType<PgTransactionalPool["connect"]>>) => Promise<void>) => {
          const held = await native.connect();
          try {
            await held.query("BEGIN");
            await work(held);
          } finally {
            await held.query("ROLLBACK");
            held.release();
          }
        };
        const unapplied = async () => ({
          copies: await copies(native),
          events: await events(native),
          heads: await heads(native),
          reached: (await checkpoints(native)).map(({ owner: _, ...row }) => row),
        });

        // A mirror pass that dies once it has replaced a buyer's copy, before it
        // could record that, leaves the copy it found. The next one waits until
        // the lease of the dead pass runs out, then applies the publication once.
        await published("a", usable);
        const before = await unapplied();
        await holding(async (held) => {
          await held.query("SELECT FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", [copied("a")]);
          const killed = new AbortController();
          const pass = probe({ group: "mirror" }, killed.signal);
          await waits("mirror");
          killed.abort();
          note("k-killed", await pass);
        });
        await until("the killed pass kept its session", async () => (await sessions("true")).length === 0);
        expect(await unapplied()).toEqual(before);
        note("k-leased", await probe({ group: "mirror", second: true }));
        await control.query(
          "UPDATE platform_control_leases SET expires_at=now()-interval '1 second' WHERE lease_name=$1",
          [leaseName("mirror")],
        );
        await both("k");
        expect((await methodsOf("a")).map((row) => row.instrument_id)).toEqual(["pmi_bank", "pmi_card"]);
        console.info("k: a pass that dies leaves nothing behind");

        // The buyer revokes between the check's read of the authorization, after
        // which it looks for the payment method, and its append. That page rolls
        // back and quarantines nothing, and the same pass reads the stream again
        // and leaves the revoked authorization alone.
        await published("raced", usable);
        await changed("raced", "authorized");
        await both("i-usable");
        await published("raced", []);
        note("i-mirror", await probe({ group: "mirror" }));
        await ts("mirror");
        const revocation = appended("raced", await change("raced", "revoked", { state: "revoked" }));
        let raced = "";
        await holding(async (held) => {
          await held.query("LOCK TABLE marketplace_buyer_payment_instruments IN ACCESS EXCLUSIVE MODE");
          const pass = probe({ group: "check" });
          await waits("check");
          await stores[0]!.appendToStream(revocation);
          await held.query("COMMIT");
          raced = await pass;
        });
        note("i-raced", raced);
        note("i-again", await probe({ group: "check" }));
        await stores[1]!.appendToStream(revocation);
        await ts("check");
        await parity();
        expect(await ended()).not.toContain("raced");
        expect((await quarantine(native)).poison).toEqual([]);
        console.info("i: an authorization that moved under the check is read again");

        // The ledger write after the append fails: the copy, the appended events,
        // the head and the checkpoint all roll back with it.
        await published("ledger", usable);
        await changed("ledger", "authorized");
        await both("j-usable");
        await published("ledger", []);
        for (const group of groupNames) {
          const kept = await unapplied();
          await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
            $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
            CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
          note(`j-${group}-refused`, await probe({ group }));
          expect(await unapplied()).toEqual(kept);
          await native.query(
            "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
          );
          // The refused append spent positions, which the incumbent did not.
          await reposition(native);
          note(`j-${group}`, await probe({ group }));
          await ts(group);
        }
        await parity();
        expect((await mirrored()).at(-1)).toBe("ledger");
        expect((await ended()).at(-1)).toBe("ledger");
        console.info("j: an append commits only with its ledger row");

        // A payload that is no object stalls either group before the fact until
        // its source is mended.
        await published("stalled", usable);
        for (const group of groupNames) {
          const spoiled = group === "mirror" ? affordances("stalled") : copied("stalled");
          const each = async (payload: string) => {
            for (const db of group === "mirror" ? [payments] : [native, inc])
              await db.query(`UPDATE event_store_events SET payload=${payload} WHERE stream_id=$1`, [spoiled]);
          };
          await each("to_jsonb(payload::text)");
          note(`s-${group}`, await probe({ group }));
          note(
            `s-${group}-incumbent`,
            await ts(group).then(
              () => "applied",
              () => "stalled",
            ),
          );
          await each("(payload#>>'{}')::jsonb");
          note(`s-${group}-mended`, await probe({ group }));
          await ts(group);
        }
        await parity();
        // A value the mirror does not bind stops it, and quarantines nothing.
        await published("structured", [method("pmi_card", { displayLabel: { text: "Visa" } })]);
        note("s-structured", await probe({ group: "mirror" }));
        expect((await quarantine(native)).poison).toEqual([]);
        await payments.query(
          `UPDATE event_store_events SET payload=jsonb_set(payload,'{savedCheckoutInstruments,0,displayLabel}','"Visa"') WHERE stream_id=$1`,
          [affordances("structured")],
        );
        await both("s-corrected");
        expect((await mirrored()).slice(-2)).toEqual(["stalled", "structured"]);
        console.info("s: what stalls a group without a quarantine");

        const blocked = async (group: Group, prefix: string) =>
          (await quarantine(native)).blocked
            .filter((entry) => entry.projection_key === key(group) && entry.state === "blocked")
            .filter((entry) => String(entry.stream_id).startsWith(prefix))
            .map((entry) => [String(entry.stream_id).slice(prefix.length), entry.deferred_event_count]);
        const retried = async (tag: string, group: Group, streamId: string) => {
          note(tag, await probe({ group, retry: streamId }));
          const { state } = await leased(group, otherControl, "payment-instrument-incumbent", (ctx) =>
            incumbent(group, inc, payments).runner.retryBlockedStream(streamId, ctx),
          );
          note(tag + "-incumbent", String(state));
        };

        // The mirror's rejections, each on its own stream: no account (deferring a
        // later publication), a text that is no time, no list, a list with a null,
        // a method published twice, one without a label, an empty account and an
        // account that is no text. Buyer q9's publication still applies.
        await published("q1", usable, { accountId: null });
        await published("q1", [bankMethod]);
        await published("q2", [], { publishedAt: "soon" });
        await published("q3", null);
        await published("q4", [method("pmi_card"), null]);
        await published("q5", [method("pmi_card"), method("pmi_card")]);
        await published("q6", [method("pmi_card", { displayLabel: null })]);
        await published("q7", usable, { accountId: "" });
        await published("q8", usable, { accountId: 8 });
        await published("q9", usable);
        await both("d");
        expect((await mirrored()).at(-1)).toBe("q9");
        note("d-blocked", JSON.stringify(await blocked("mirror", affordances(""))));
        await retried("d-retry", "mirror", affordances("q2"));
        await retried("d-retry-none", "mirror", affordances("q9"));
        // The account is corrected: a retry applies the publication and the one it deferred.
        await payments.query(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{accountId}','\"acc_q1\"') WHERE stream_id=$1 AND stream_version=1",
          [affordances("q1")],
        );
        await retried("d-retry-corrected", "mirror", affordances("q1"));
        await parity();
        expect((await mirrored()).slice(-2)).toEqual(["q1", "q1"]);
        expect((await methodsOf("q1")).map((row) => row.instrument_id)).toEqual(["pmi_bank"]);
        await both("d-after");
        console.info("d: the mirror's rejections quarantine the same streams; a retry applies what waited");

        // Authorization histories the check does not trust: a change without its
        // standing fact, one recorded for another account, a type and a member it
        // does not know, a gap, an operation recorded twice and a standing fact
        // that says otherwise. Each quarantines the stream of the fact it was read
        // for. So does a recorded copy that names no buyer.
        const distrusted = ["r1", "r2", "r3", "r4", "r5", "r6", "r7"];
        await stored("r1", [fact(lifecycle + "authorized", record("r1"))]);
        await stored("r2", await change("r2", "authorized"), "acc_other");
        await stored("r3", [...(await change("r3", "authorized")), fact(lifecycle + "archived", record("r3"))]);
        await changed("r4", "authorized", {}, { note: "unknown" });
        await changed("r5", "authorized");
        for (const db of [native, inc])
          await db.query("UPDATE event_store_events SET stream_version=3 WHERE stream_id=$1 AND stream_version=2", [
            stream("r5"),
          ]);
        await changed("r6", "authorized", {}, operation("op_1"));
        await changed("r6", "revoked", { state: "revoked" }, operation("op_1"));
        await stored("r7", [fact(lifecycle + "authorized", record("r7")), standing("r7", "active", 2, false)]);
        const nameless = { ...appended("r8", [fact(mirroredType, {})]), streamId: copied("r8") };
        for (const store of stores) await store.appendToStream(nameless);
        for (const buyer of distrusted) await published(buyer, []);
        await both("e");
        expect(await blocked("check", stream(""))).toEqual(distrusted.map((buyer) => [buyer, 0]));
        expect(await blocked("check", copied(""))).toEqual([...distrusted, "r8"].map((buyer) => [buyer, 0]));
        await retried("e-retry", "check", stream("r1"));
        // The standing fact arrives: a retry ends the authorization, whose method is gone.
        await stored("r1", [standing("r1", "active", 2)]);
        await retried("e-retry-late", "check", stream("r1"));
        await retried("e-retry-copy", "check", copied("r1"));
        await parity();
        expect((await ended()).at(-1)).toBe("r1");
        console.info("e: a history the check does not trust quarantines; a retry ends the authorization");

        // A lost recovery marker with blocked streams.
        await lost();
        for (const group of groupNames) {
          note(`h-${group}-steps`, await recoverUntilSettled(group));
          note(`h-${group}-incumbent`, await incumbentSync(group));
        }
        expect(await generations(native)).toEqual(await generations(inc));
        note("h-generations", JSON.stringify((await generations(native)).map((g) => [g.state, g.rebuilding])));
        await parity();
        console.info("h: a replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty-mirror=applied 0 0",
        "empty-check=applied 0 0",
        "a-mirror=applied 9 8",
        "a-check=applied 7 7",
        "c-authorized-mirror=applied 21 12",
        "c-authorized-check=applied 48 25",
        "c-published-mirror=applied 33 12",
        "c-published-check=applied 62 12",
        "c-resumed-mirror=applied 33 0",
        "c-resumed-check=applied 82 2",
        "b-mirror-incumbent=1",
        "b-check-incumbent=2",
        "b-mirror=applied 35 1",
        "b-check=applied 88 1",
        "w-usable-mirror=applied 36 1",
        "w-usable-check=applied 93 2",
        "w-mirror=applied 37 1",
        "w-check=applied 94 1",
        "x-mirror=contended",
        "x-check=contended",
        "f-mirror-steps=reset,completed",
        "f-mirror-incumbent=completed",
        "f-check-steps=reset,completed",
        "f-check-incumbent=completed",
        'f-generations=[["active",1],["active",1]]',
        "f-mirror-current=current",
        "g-mirror-steps=reset,completed",
        "g-mirror-after=applied 39 0",
        "f-check-current=current",
        "g-check-steps=reset,completed",
        "g-check-after=applied 102 0",
        "k-killed=killed",
        "k-leased=contended",
        "k-mirror=applied 40 1",
        "k-check=applied 103 1",
        "i-usable-mirror=applied 41 1",
        "i-usable-check=applied 106 2",
        "i-mirror=applied 42 1",
        "i-raced=applied 107 1",
        "i-again=applied 109 0",
        "j-usable-mirror=applied 43 1",
        "j-usable-check=applied 112 2",
        "j-mirror-refused=page refused",
        "j-mirror=applied 44 1",
        "j-check-refused=page refused",
        "j-check=applied 113 1",
        "s-mirror=source refused",
        "s-mirror-incumbent=stalled",
        "s-mirror-mended=applied 45 1",
        "s-check=source refused",
        "s-check-incumbent=stalled",
        "s-check-mended=applied 116 1",
        "s-structured=page refused",
        "s-corrected-mirror=applied 46 1",
        "s-corrected-check=applied 117 1",
        "d-mirror=applied 56 10",
        "d-check=applied 118 1",
        'd-blocked=[["q1",1],["q2",0],["q3",0],["q4",0],["q5",0],["q6",0],["q7",0],["q8",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-retry-none-incumbent=already-resolved",
        "d-retry-corrected=resolved",
        "d-retry-corrected-incumbent=resolved",
        "d-after-mirror=applied 56 0",
        "d-after-check=applied 120 2",
        "e-mirror=applied 63 7",
        "e-check=applied 144 15",
        "e-retry=still blocked",
        "e-retry-incumbent=still-blocked",
        "e-retry-late=resolved",
        "e-retry-late-incumbent=resolved",
        "e-retry-copy=resolved",
        "e-retry-copy-incumbent=resolved",
        "h-mirror-steps=reset,recovery stalled",
        "h-mirror-incumbent=Projection group 'marketplace.marketplace.buyer-payment-instrument-projection' cannot complete rebuild with blocked streams.",
        "h-check-steps=reset,recovery stalled",
        "h-check-incumbent=Projection group 'marketplace.marketplace.offer-payment-authorization-reconcile' cannot complete rebuild with blocked streams.",
        'h-generations=[["rebuilding",true],["rebuilding",true]]',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
