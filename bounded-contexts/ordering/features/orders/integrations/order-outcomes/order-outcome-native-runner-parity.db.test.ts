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
import { module as orderingModule } from "../../../../index";

const name = "ordering_order_outcome_runner_parity";
type GroupName = "reservation" | "payment";
/** In the order each side runs them. */
const groupNames = ["reservation", "payment"] as const;
const reaction = (name: string, sourceContextName: string, eventTypes: string[]) => ({
  projectionName: "ordering-" + name,
  subscriptionName: "ordering." + name,
  sourceContextName,
  eventTypes,
  key: `ordering-${name}:${sourceContextName}:v1`,
  leaseName: "projection-group:ordering.ordering-" + name,
});
const reactions = {
  reservation: reaction("inventory-reservation-outcomes", "inventory", [
    "inventory.reservation.confirmed",
    "inventory.reservation.rejected",
    "inventory.reservation.released",
  ]),
  payment: reaction("payment-capture", "payments", [
    "payments.payment-created",
    "payments.payment-captured",
    "payments.payment-failed",
    "payments.payment-cancelled",
  ]),
};
const channel = "platform_event_store_commits";
const roles = [
  "ordering_order_outcome_source_reader",
  "ordering_order_outcome_target_writer",
  "ordering_order_outcome_lease_writer",
] as const;
const schemas = [
  "ordering_order_outcome_events",
  "ordering_order_outcome_native",
  "ordering_order_outcome_control",
  "ordering_order_outcome_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.ORDERING_ORDER_OUTCOME_RUNNER_URL,
    marker = process.env.ORDERING_ORDER_OUTCOME_RUNNER_MARKER,
    binary = process.env.ORDERING_ORDER_OUTCOME_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.ORDERING_ORDER_OUTCOME_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/ordering_order_outcome_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/ordering_order_outcome_runner_parity$/u.test(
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
    throw new Error("invalid ordering order outcome runner fixture");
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
          [name, "ordering-order-outcome-runner-parity:" + marker, roles, major],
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
  // Ordering's full schema, its event store among it: the commands read and
  // append to order streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(orderingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ordering_order_outcome_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO ordering_order_outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO ordering_order_outcome_target_writer;
        GRANT SELECT ON ordering_order_pages TO ordering_order_outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE ON ordering_payment_capture_inputs,ordering_payment_deadline_inputs TO ordering_order_outcome_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ordering_order_outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO ordering_order_outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO ordering_order_outcome_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO ordering_order_outcome_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ordering_order_outcome_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds both reactions from Ordering's manifest and its order command
// handler; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role. One schema serves both sources.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, name: GroupName) {
  const { projectionName, subscriptionName, sourceContextName, eventTypes, key } = reactions[name];
  const services = orderingModule.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  });
  const matches = orderingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName,
    handlerKind: "reaction",
    sourceContextName,
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("ordering", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
  const groups = orderingModule.buildProjectionGroups().filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "ordering",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...orderingModule,
          eventSubscriptions: [],
          eventReactions: orderingModule.eventReactions?.filter((r) => r.reactionName === projectionName),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", handlerKind: "reaction" });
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
    { leaseName: reactions[group].leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the ordering order outcome lease");
  return result.result;
}
async function token(db: PgQueryable, group: GroupName) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [reactions[group].leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable, group: GroupName) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name=$3 AND subscription_version=1`,
    [reactions[group].key, reactions[group].projectionName, reactions[group].sourceContextName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time.
async function events(db: PgQueryable) {
  return (
    await db.query<{
      global_position: string;
      stream_id: string;
      event_type: string;
      payload: string;
      trace_id: string | null;
    }>(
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
async function owned(db: PgQueryable) {
  return (
    await db.query(
      `SELECT 'capture' AS name,t::text AS row FROM ordering_payment_capture_inputs t
        UNION ALL SELECT 'deadline',t::text FROM ordering_payment_deadline_inputs t ORDER BY 1,2`,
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
  const { key } = reactions[group];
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
      [reactions[group].projectionName],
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
  const dir = await mkdtemp(join(tmpdir(), "ordering-order-outcome-runner-"));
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
        if (!(await done)) throw new Error("ordering order outcome runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ group: "reservation" })).toBe("pass refused");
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
  "records reservation and payment outcomes natively with the incumbent's rows, appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing ordering order outcome fixture");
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
      const orders = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_order_outcome_fixture",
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
      const reservation = (id: string) => "inventory.reservation-" + id;
      const told = (id: string, type: string, orderId: unknown, request: unknown, data: object = {}, extra?: object) =>
        append(
          reservation(id),
          "inventory.reservation." + type,
          {
            orderId,
            reservationRequestId: request,
            ...(type === "rejected" ? { reason: "none left" } : { holdId: "hld_" + String(request) }),
            ...(type === "released" ? { releasedAt: day(2) } : {}),
            ...data,
          },
          extra,
        );
      const payment = (id: string) => "payments.payment-pay_" + id;
      const paid = (id: string, type: string, orderIds: unknown, data: object = {}, extra?: object) =>
        append(
          payment(id),
          "payments.payment-" + type,
          {
            paymentId: "pay_" + id,
            orderIds,
            buyerAccountId: "acc_buyer",
            ...{
              created: { createdAt: day(3) },
              captured: {
                amount: "12.50",
                currencyCode: "USD",
                processorName: "stripe",
                processorPaymentReference: "ref_" + id,
                processorStatus: "succeeded",
                capturedAt: day(4),
              },
              failed: { failedAt: day(5), failureCode: "declined" },
              cancelled: { cancelledAt: day(6) },
            }[type],
            ...data,
          },
          extra,
        );
      const order = (id: string) => "ordering.order-" + id;
      // The same facts on an order's stream of both targets.
      const stored = async (id: string, facts: [string, object?][]) => {
        for (const store of orders)
          await store.appendToStream({
            streamId: order(id),
            expectedVersion: "any",
            context: context(),
            events: facts.map(([type, payload = {}]) => ({
              eventType: "ordering.order." + type,
              payload: payload as JsonObject,
            })),
          });
      };
      const placed = (id: string, facts: [string, object?][] = []) =>
        stored(id, [
          [
            "created",
            {
              orderId: id,
              buyerAccountId: "acc_buyer",
              sellerAccountId: "acc_seller",
              shippingDestinationSnapshot: { name: "A Buyer", email: " buyer@example.test " },
              reservationRequests: [
                { reservationRequestId: "r1", inventoryItemId: "itm_1", sellerAccountId: "acc_seller", quantity: 1 },
                { reservationRequestId: "r2", inventoryItemId: "itm_2", sellerAccountId: "acc_seller", quantity: 2 },
              ],
            },
          ],
          ...facts,
        ]);
      const held = (request: string): [string, object] => [
        "reservation-confirmed",
        { reservationRequestId: request, holdId: "hld_" + request },
      ];
      const pendingPayment: [string] = ["pending-payment-recorded"];
      // Ordering's own order page, the same on both targets.
      const page = async (id: string, status = "pending-payment", pendingAt: string | null = day(1)) => {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO ordering_order_pages (order_id,source_type,buyer_account_id,seller_account_id,shipping_option,item_subtotal_amount,shipping_base_amount,shipping_discount_amount,shipping_charge_amount,total_amount,marketplace_sales_fee_amount,seller_net_amount,terms_resolved_at,status,pending_payment_at)
              VALUES ($1,'cart','acc_buyer','acc_seller','standard',10,1,0,1,11,1,9,now(),$2,$3)`,
            [id, status, pendingAt],
          );
      };
      /** An order that awaits payment, with its page. */
      const awaiting = async (id: string) => {
        await placed(id, [held("r1"), held("r2"), pendingPayment]);
        await page(id);
      };
      // Each side runs the reservations and then the payments, so the events
      // both append to the one store take the same positions.
      const ts = async (db = inc, c = otherControl, owner = "ordering-order-outcome-incumbent") => {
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
          await leased(c, group, "ordering-order-outcome-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(db, source, group).group, ctx),
          );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        for (const group of groupNames) {
          expect(await quarantineDetail(native, group)).toEqual(await quarantineDetail(inc, group));
          expect((await checkpoint(native, group))?.pos).toEqual((await checkpoint(inc, group))?.pos);
        }
        expect(await owned(native)).toEqual(await owned(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      const payload = (event: { payload: string }) => JSON.parse(event.payload) as Record<string, unknown>;
      // What the target's events from a position on say: the order and what became of it.
      const outcomes = async (after: number) =>
        (await events(native))
          .slice(after)
          .map((event) => [event.stream_id, event.event_type].map((text) => text.split(/order[-.]/u)[1]).join(" "));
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
              groupNames.map((group) => reactions[group].key),
            ]);
        };
        const syncIncumbent = async () => {
          const seen: string[] = [];
          for (const group of groupNames) {
            let settled = "completed";
            await leased(otherControl, group, "ordering-order-outcome-incumbent", (ctx) =>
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
        // ord_a's two requests are confirmed, each told again; ord_b's first is
        // rejected twice; ord_c's is confirmed and released; ord_d was cancelled
        // while it held stock. A request an order does not have changes nothing
        // when it is rejected or released.
        for (const id of ["ord_a", "ord_b", "ord_c"]) await placed(id);
        await placed("ord_d", [held("r1"), ["cancelled", { cancelledAt: day(1), reason: "other" }]]);
        await told("a1", "confirmed", "ord_a", "r1");
        await told("a1", "confirmed", "ord_a", "r1");
        await told("a2", "confirmed", "ord_a", " r2 ", { holdId: "\thld_a2 " }, { tenantId: "tnt_other", trace });
        await told("a1", "confirmed", "ord_a", "r1");
        await told("b1", "confirmed", "ord_b", "r2");
        await told("b2", "rejected", "ord_b", "r1", { reason: " none left\n" });
        await told("b2", "rejected", "ord_b", "r1");
        await told("c1", "confirmed", "ord_c", "r1");
        await told("c1", "released", "ord_c", "r1", { releasedAt: " 2026-12-02T12:00:00+02:00 " });
        await told("c1", "released", "ord_c", "r1");
        await told("d1", "released", "ord_d", "r1");
        await told("d2", "confirmed", "ord_d", "r2", { holdId: null });
        await told("d2", "rejected", "ord_a", "r9", { reason: null });
        await told("d2", "released", "ord_a", "r9");
        await append(reservation("a1"), "inventory.reservation.requested", {});
        // ord_a's page is as PostgreSQL stores a time with microseconds. One
        // payment covers ord_p1 and ord_p2, and names one cancelled before it was
        // captured. pay_f fails for orders with no deadline yet, pay_n names
        // none, and pay_a is started, fails, is cancelled and captured at last.
        await page("ord_a", "pending-payment", "2026-12-02T10:00:00.123456Z");
        for (const id of ["ord_p1", "ord_p2"]) await awaiting(id);
        await placed("ord_x", [["cancelled", { cancelledAt: day(1), reason: "other" }]]);
        await page("ord_x", "cancelled");
        await page("ord_n", "pending-reservation", null);
        await paid("p", "created", ["ord_p1", "ord_p2", "ord_n", "ord_none"], {
          paymentMethodCategory: "bank-account",
        });
        await paid("c", "created", ["ord_x"], { paymentMethodCategory: "platform-credit" });
        await paid("p", "captured", ["ord_p1", "ord_x", "ord_p2"], { amount: 12.5 }, { tenantId: "tnt_other", trace });
        await paid("p", "captured", ["ord_p1", "ord_x", "ord_p2"], { processorStatus: "settled" });
        await paid("a", "created", ["ord_a"], { createdAt: "2026-12-03T10:00:00-05:00" });
        await paid("a", "failed", ["ord_a"], { failureCode: undefined });
        await paid("a", "cancelled", undefined);
        await paid("f", "failed", ["ord_f1", "ord_f2"], { failedAt: "2026-12-05T10:00:00.987654Z" });
        for (const type of ["created", "captured", "failed", "cancelled"]) await paid("n", type, undefined);
        await paid("n", "refunded", null);
        await paid("a", "captured", ["ord_a"], { capturedAt: ` ${day(4)} ` });
        await drainWakes();
        const placedAt = (await events(native)).length;
        note("a", await pass());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        note("a-incumbent", String(await ts()));
        await parity();
        expect(await outcomes(placedAt)).toEqual([
          "ord_a reservation-confirmed",
          "ord_a reservation-confirmed",
          "ord_a pending-payment-recorded",
          "ord_b reservation-confirmed",
          "ord_b reservation-rejected",
          "ord_b cancelled",
          "ord_c reservation-confirmed",
          "ord_c reservation-released",
          "ord_d reservation-released",
          "ord_p1 ready-for-fulfillment-recorded",
          "ord_p2 ready-for-fulfillment-recorded",
          "ord_a ready-for-fulfillment-recorded",
        ]);
        const decided = (await events(native)).slice(placedAt);
        const pendingAt = String(payload(decided[2]!).pendingPaymentAt);
        expect(payload(decided[2]!)).toEqual({
          orderId: "ord_a",
          pendingPaymentAt: pendingAt,
          paymentDeadlineAt: new Date(Date.parse(pendingAt) + 3_600_000).toISOString(),
          paymentDeadlinePolicy: "ordering-payment-deadline-card-v1",
        });
        expect(payload(decided[5]!)).toMatchObject({
          reason: "inventory-unavailable",
          buyerEmail: "buyer@example.test",
          statusBeforeCancellation: "pending-reservation",
          reservationRequests: [
            { reservationRequestId: "r1", status: "rejected", rejectionReason: "none left" },
            { reservationRequestId: "r2", status: "confirmed", holdId: "hld_r2" },
          ],
        });
        for (const event of [decided[1], decided[2], decided[9], decided[10]])
          expect(event).toMatchObject({ tenant_id: "tnt_other", trace_id: trace.traceId });
        const deadlines = await native.query(
          "SELECT order_id,payment_id,payment_method_category AS category,payment_deadline_policy AS policy,failure_code FROM ordering_payment_deadline_inputs ORDER BY order_id",
        );
        const policy = (name: string) => `ordering-payment-deadline-${name}-v1`;
        const deadline = (
          order_id: string,
          id: string,
          category: string | null,
          name: string,
          code: string | null,
        ) => ({
          order_id,
          payment_id: "pay_" + id,
          category,
          policy: policy(name),
          failure_code: code,
        });
        expect(deadlines.rows).toEqual([
          deadline("ord_a", "a", null, "terminal-failure-grace", "payment-cancelled"),
          deadline("ord_f1", "f", null, "terminal-failure-grace", "declined"),
          deadline("ord_f2", "f", null, "terminal-failure-grace", "declined"),
          deadline("ord_p1", "p", "bank-account", "bank-account", null),
          deadline("ord_p2", "p", "bank-account", "bank-account", null),
          deadline("ord_x", "c", "platform-credit", "started-payment", null),
        ]);
        note(
          "a-outputs",
          JSON.stringify(
            (await ledger(native)).map((row) => (row.output_global_positions as string[] | null)?.length ?? null),
          ),
        );
        console.info("a: each outcome once, for orders and their payments");

        // Hand the leased checkpoints to the incumbent on the native target and
        // back; each decides over the events the other left.
        await placed("ord_g");
        await awaiting("ord_h");
        await told("g1", "confirmed", "ord_g", "r1");
        await paid("h", "created", ["ord_h"]);
        const before = await Promise.all(groupNames.map((group) => token(control, group)));
        note("b-incumbent", String(await ts(native, control)));
        await ts();
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(before[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "ordering-order-outcome-incumbent" });
        }
        await told("g1", "confirmed", "ord_g", "r1");
        await told("g2", "confirmed", "ord_g", "r2");
        // A paid order whose confirmation is told again stays paid.
        await told("a2", "confirmed", "ord_a", "r2", { holdId: "hld_a2" });
        await paid("h", "captured", ["ord_h"]);
        await paid("g", "captured", ["ord_g"]);
        const handedBack = await Promise.all(groupNames.map((group) => token(control, group)));
        const left = (await events(native)).length;
        note("b-native", await pass());
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(handedBack[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "ordering-order-outcome-native" });
        }
        await ts();
        await parity();
        expect(await outcomes(left)).toEqual([
          "ord_g reservation-confirmed",
          "ord_g pending-payment-recorded",
          "ord_h ready-for-fulfillment-recorded",
          "ord_g ready-for-fulfillment-recorded",
        ]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Ordering as a wake context notifies as the incumbent
        // does: once for each append, so once for each order of a payment, even
        // one it names twice. A released request's confirmation is told again.
        // One card payment starts over two page times with microseconds: ten
        // minutes from its start is ord_u's own deadline and a millisecond after
        // ord_u1's. Another starts a minute after ord_u2's own deadline, and a
        // third after ord_u3's bank payment failed. ord_u4 began to wait almost
        // six days before its payment started, ord_u5 five days and ord_u6 more
        // than six. One that has no start names an order that awaits none, so
        // nothing reads it.
        await placed("ord_w", [held("r1")]);
        for (const id of ["ord_w1", "ord_w2"]) await awaiting(id);
        await page("ord_u", "pending-payment", "2026-12-02T10:00:00.123456Z");
        await page("ord_u1", "pending-payment", "2026-12-02T10:00:00.122999Z");
        for (const id of ["ord_u2", "ord_u3", "ord_u4", "ord_u6"]) await page(id);
        await page("ord_u5", "pending-payment", day(2));
        await paid("u", "created", ["ord_u", "ord_u1"], { createdAt: "2026-12-02T05:50:00.123-05:00" });
        await paid("u2", "created", ["ord_u2"], {
          paymentMethodCategory: "card",
          createdAt: "2026-12-01T11:01:00.000Z",
        });
        await paid("u3", "created", ["ord_u3"], { paymentMethodCategory: "bank-account", createdAt: day(1) });
        await paid("u3", "failed", ["ord_u3"], { failedAt: day(3) });
        await paid("u4", "created", ["ord_u3"], { paymentMethodCategory: "card", createdAt: day(4) });
        await paid("u5", "created", ["ord_none"], { createdAt: undefined });
        await paid("u6", "created", ["ord_u4", "ord_u5"], { createdAt: "2026-12-07T09:55:00.000Z" });
        await paid("u7", "created", ["ord_u6"], { paymentMethodCategory: "bank-account", createdAt: day(20) });
        await told("c1", "confirmed", "ord_c", "r1");
        await told("w1", "confirmed", "ord_w", "r2");
        await told("w1", "confirmed", "ord_w", "r2");
        await paid(
          "w",
          "captured",
          ["ord_w1", "ord_w2", "ord_w1"],
          {},
          { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } },
        );
        await drainWakes();
        note("w", await pass({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        const readied = {
          correlationId: "0af7651916cd43dd8448eb211c80319c",
          payload: { sourceContextName: "ordering", eventTypes: ["ordering.order.ready-for-fulfillment-recorded"] },
        };
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "event",
            emitted: "string",
            payload: {
              eventCount: 2,
              eventTypes: ["ordering.order.reservation-confirmed", "ordering.order.pending-payment-recorded"],
            },
          },
          readied,
          readied,
        ]);
        await parity();
        const { rows: started } = await native.query(
          `SELECT order_id AS id,payment_id AS payment,payment_method_category AS category,payment_deadline_policy AS policy,payment_deadline_at AS at,
            terminal_failure_at AS failed,failure_code AS code FROM ordering_payment_deadline_inputs WHERE order_id LIKE 'ord_u%' ORDER BY order_id`,
        );
        const start = (id: string, payment: string, category: string | null, name: string, at: string) => ({
          id,
          payment,
          category,
          policy: policy(name),
          at: new Date(at),
          failed: null,
          code: null,
        });
        expect(started).toEqual([
          start("ord_u", "pay_u", null, "card", "2026-12-02T11:00:00.123Z"),
          start("ord_u1", "pay_u", null, "started-payment", "2026-12-02T11:00:00.123Z"),
          start("ord_u2", "pay_u2", "card", "started-payment", "2026-12-01T11:11:00.000Z"),
          start("ord_u3", "pay_u4", "card", "started-payment", "2026-12-04T10:10:00.000Z"),
          start("ord_u4", "pay_u6", null, "started-payment", "2026-12-07T10:00:00.000Z"),
          start("ord_u5", "pay_u6", null, "started-payment", "2026-12-07T10:05:00.000Z"),
          start("ord_u6", "pay_u7", "bank-account", "started-payment", "2026-12-07T10:00:00.000Z"),
        ]);
        console.info("w: commit wakes");

        // Lost recovery markers replay every fact. The orders recorded each
        // outcome, so neither side appends anything again. The rows stay and are
        // written again: a deadline an operator's repair changed is back.
        await dropMarkers();
        const kept = { events: await events(native), rows: await owned(native) };
        for (const db of [native, inc]) {
          await db.query(
            "UPDATE ordering_payment_deadline_inputs SET payment_deadline_at=now() WHERE order_id='ord_p1'",
          );
          await db.query("DELETE FROM ordering_payment_capture_inputs WHERE payment_id='pay_p'");
        }
        note("f-steps", await recoverUntilSettled("recover"));
        note("f-incumbent", await syncIncumbent());
        await parity();
        expect(await events(native)).toEqual(kept.events);
        expect(await owned(native)).toEqual(kept.rows);
        note("f-generation", await generations());
        note("f-current", await pass({ step: "recover" }));
        note("f-after", await pass());
        console.info("f: a replay writes the rows again and appends nothing");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled("rebuild"));
        for (const group of groupNames)
          await leased(otherControl, group, "ordering-order-outcome-incumbent", (ctx) =>
            rebuildProjectionGroup(incumbent(inc, source, group).group, ctx),
          );
        await parity();
        expect(await events(native)).toEqual(kept.events);
        note("g-after", await pass());
        console.info("g: operator rebuild");

        // The second order's stream moves between its load and its append. The
        // page rolls back, the first order's append with it, and quarantines
        // nothing. The same pass reads the moved stream and appends to both.
        for (const id of ["ord_i1", "ord_i2"]) await awaiting(id);
        await paid("i", "captured", ["ord_i1", "ord_i2"]);
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','ordering','ordering.order','ordering.order.line-item-amounts-published','{}',h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [order("ord_i2")],
          );
        const rival = await native.connect();
        let raced: Promise<string>;
        try {
          await rival.query("BEGIN");
          await move(rival);
          raced = probe({ group: "payment" });
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
              [roles[1]],
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the order's stream");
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
        expect((await quarantineDetail(native, "payment")).poison).toEqual([]);
        note("i-again", await pass());
        // The rolled back attempt spent positions, so the incumbent starts past them.
        await move(inc);
        const first = (await events(native)).find(({ stream_id, event_type }) =>
          [order("ord_i1"), "ordering.order.ready-for-fulfillment-recorded"].every((text) =>
            [stream_id, event_type].includes(text),
          ),
        );
        await inc.query("SELECT setval('event_store_events_global_position_seq',$1::bigint-1)", [
          first!.global_position,
        ]);
        await ts();
        await parity();
        console.info("i: a stream that moved under one order's command is decided again for all");

        // The ledger write after the appends fails: the row, both orders' facts,
        // their heads and the checkpoint all roll back with it.
        for (const id of ["ord_j1", "ord_j2"]) await awaiting(id);
        await paid("j", "captured", ["ord_j1", "ord_j2"]);
        const unapplied = {
          events: await events(native),
          heads: await heads(native),
          rows: await owned(native),
          at: await checkpoint(native, "payment"),
        };
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe({ group: "payment" }));
        expect(await events(native)).toEqual(unapplied.events);
        expect(await heads(native)).toEqual(unapplied.heads);
        expect(await owned(native)).toEqual(unapplied.rows);
        expect((await checkpoint(native, "payment"))?.pos).toEqual(unapplied.at?.pos);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        // The refused appends spent positions, which the incumbent did not.
        await reposition(native);
        note("j-again", await pass());
        await ts();
        await parity();
        console.info("j: appends commit only with their ledger row");

        // A value this port does not evaluate stops the native groups and
        // quarantines nothing. Once the fact holds one it does, both go on.
        await placed("ord_t");
        const settled = await events(native);
        await told("t1", "confirmed", ["ord_t"], "r1");
        await paid("t2", "failed", ["ord_t"], { failedAt: "5 December 2026" });
        note("t-stalled", await pass());
        for (const group of groupNames) expect((await quarantineDetail(native, group)).poison).toEqual([]);
        expect(await events(native)).toEqual(settled);
        const correct = (streamId: string, data: object) =>
          source.query(
            "UPDATE event_store_events SET payload=payload||$2::jsonb WHERE stream_id=$1 AND stream_version=1",
            [streamId, JSON.stringify(data)],
          );
        await correct(reservation("t1"), { orderId: "ord_t" });
        await correct(payment("t2"), { failedAt: day(5) });
        note("t-corrected", await pass());
        await ts();
        await parity();
        // A fact that is no object stalls both sides.
        await paid("s1", "failed", ["ord_t"]);
        const rewrite = (data: unknown) =>
          source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1", [
            payment("s1"),
            JSON.stringify(data),
          ]);
        const { rows: whole } = await source.query<{ payload: unknown }>(
          "SELECT payload FROM event_store_events WHERE stream_id=$1",
          [payment("s1")],
        );
        await rewrite([]);
        note("s", await pass());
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
        console.info("t: an unread value stalls, and a list stalls both");

        // What the commands and tables refuse, each on its own stream: an order
        // nobody placed (deferring its second confirmation), a confirmation that
        // names another hold, a rejection of confirmed stock, a release of stock
        // never confirmed, a blank reason, a release that names another hold, a
        // confirmation of a request the order does not have, and an order with a
        // fact the aggregate does not know. For payments: a capture of one order that awaits payment
        // and one that does not, which takes back the first one's (deferring a
        // failure), one without an amount, one of an order nobody placed, a
        // failure at no time and a start at none. The k streams keep moving.
        await placed("ord_q", [held("r1")]);
        await placed("ord_q6", [["archived"]]);
        await placed("ord_k");
        for (const id of ["ord_late1", "ord_k2"]) await awaiting(id);
        await placed("ord_late2");
        await told("q1", "confirmed", "ord_late", "r1");
        await told("q1", "confirmed", "ord_late", "r2");
        await told("q2", "confirmed", "ord_q", "r1", { holdId: "hld_other" });
        await told("q3", "rejected", "ord_q", "r1");
        await told("q4", "released", "ord_q", "r2");
        await told("q5", "rejected", "ord_q", "r2", { reason: " " });
        await told("q6", "confirmed", "ord_q6", "r1");
        await told("q7", "released", "ord_q", "r1", { holdId: "hld_other" });
        await told("q8", "confirmed", "ord_q", "r9");
        await told("k1", "confirmed", "ord_k", "r1");
        await paid("p1", "captured", ["ord_late1", "ord_late2"]);
        await paid("p1", "failed", ["ord_late2"]);
        await paid("p2", "captured", ["ord_late1"], { amount: undefined });
        await paid("p3", "captured", ["ord_never"]);
        await paid("p4", "failed", ["ord_late1"], { failedAt: undefined });
        await paid("p5", "created", ["ord_late1"], { createdAt: undefined });
        await paid("k2", "captured", ["ord_k2"]);
        const thrown = (await events(native)).length;
        note("d", await pass());
        await ts();
        await parity();
        expect(await outcomes(thrown)).toEqual([
          "ord_k reservation-confirmed",
          "ord_k2 ready-for-fulfillment-recorded",
        ]);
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
              await leased(otherControl, group, "ordering-order-outcome-incumbent", (ctx) =>
                incumbent(inc, source, group).runner.retryBlockedStream(streamId, ctx),
              )
            ).state,
          );
        const retry = async (label: string, group: GroupName, streamId: string) => {
          note(label, await probe({ group, retry: streamId }));
          note(label + "-incumbent", await retryIncumbent(group, streamId));
          await parity();
        };
        await retry("d-retry-reservation", "reservation", reservation("q3"));
        await retry("d-retry-payment", "payment", payment("p2"));
        note("d-retry-none", await pass({ retry: payment("none_blocked") }));
        // The order is placed, or awaits payment: a retry decides the fact and
        // the one it had deferred.
        await placed("ord_late");
        await stored("ord_late2", [held("r1"), held("r2"), pendingPayment]);
        const late = (await events(native)).length;
        await retry("d-late-reservation", "reservation", reservation("q1"));
        await retry("d-late-payment", "payment", payment("p1"));
        expect(await outcomes(late)).toEqual([
          "ord_late reservation-confirmed",
          "ord_late reservation-confirmed",
          "ord_late pending-payment-recorded",
          "ord_late1 ready-for-fulfillment-recorded",
          "ord_late2 ready-for-fulfillment-recorded",
        ]);
        console.info("d: the refusals quarantine the same streams; a retry decides");

        // An order whose page does not say since when it awaits payment says so
        // itself: o1 and o7, already paid, have no page, and o2's is behind. o3's
        // page is read first, whatever its order says. o4 awaits none yet, and
        // o5's order has a fact the aggregate does not know.
        const since = (at: string): [string, object] => ["pending-payment-recorded", { pendingPaymentAt: at }];
        for (const id of ["ord_o1", "ord_o2", "ord_o3"]) await placed(id, [since(day(1))]);
        await page("ord_o2", "pending-reservation", null);
        await page("ord_o3", "pending-payment", day(2));
        await placed("ord_o4");
        await placed("ord_o5", [since(day(1)), ["archived"]]);
        await placed("ord_o7", [since(day(1)), ["ready-for-fulfillment-recorded", { readyForFulfillmentAt: day(2) }]]);
        await paid("o1", "created", ["ord_o1", "ord_o4", "ord_none", "ord_o3", "ord_o2", "ord_o1", "ord_o7"], {
          createdAt: day(1),
        });
        await paid("o5", "created", ["ord_o1", "ord_o5"], { createdAt: day(4) });
        note("o", await pass());
        await ts();
        await parity();
        const { rows: asked } = await native.query(
          `SELECT order_id AS id,payment_id AS payment,payment_deadline_policy AS policy,payment_deadline_at AS at
            FROM ordering_payment_deadline_inputs WHERE order_id LIKE 'ord_o%' ORDER BY order_id`,
        );
        const own = (id: string, at: string) => ({ id, payment: "pay_o1", policy: policy("card"), at: new Date(at) });
        expect(asked).toEqual([
          own("ord_o1", "2026-12-01T11:00:00.000Z"),
          own("ord_o2", "2026-12-01T11:00:00.000Z"),
          own("ord_o3", "2026-12-02T11:00:00.000Z"),
          own("ord_o7", "2026-12-01T11:00:00.000Z"),
        ]);
        expect((await quarantineDetail(native, "payment")).blocked.map((b) => b.stream_id)).toContain(payment("o5"));
        console.info("o: an order whose page is behind says itself since when it waits");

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
      // Each pass receipt is checkpoint and processed count, reservation then payment.
      expect(receipts).toEqual([
        "empty=applied 0 0; applied 0 0",
        "a=applied 29 14; applied 29 13",
        "a-incumbent=14,13",
        "a-outputs=[1,0,2,0,1,2,0,1,1,0,1,0,0,0,0,0,2,0,0,0,0,0,0,0,0,0,1]",
        "b-incumbent=1,1",
        "b-native=applied 36 3; applied 36 2",
        "w=applied 48 3; applied 48 9",
        "f-steps=reset,completed; reset,completed",
        "f-incumbent=completed; completed",
        'f-generation=[{"state":"active","rebuilding":false,"projection_revision":1},{"state":"active","rebuilding":false,"projection_revision":1}]',
        "f-current=current; current",
        "f-after=applied 48 0; applied 48 0",
        "g-steps=reset,completed; reset,completed",
        "g-after=applied 48 0; applied 48 0",
        "i-raced=applied 49 1",
        "i-again=applied 49 0; applied 49 0",
        "j-refused=page refused",
        "j-again=applied 50 0; applied 50 1",
        "t-stalled=page refused; page refused",
        "t-corrected=applied 52 1; applied 52 1",
        "s=applied 53 0; source refused",
        "s-incumbent=stalled",
        "s-mended=applied 53 0; applied 53 1",
        "d=applied 70 10; applied 70 7",
        'd-blocked-reservation=[["inventory.reservation-q1",1],["inventory.reservation-q2",0],["inventory.reservation-q3",0],["inventory.reservation-q4",0],["inventory.reservation-q5",0],["inventory.reservation-q6",0],["inventory.reservation-q7",0],["inventory.reservation-q8",0]]',
        'd-blocked-payment=[["payments.payment-pay_p1",1],["payments.payment-pay_p2",0],["payments.payment-pay_p3",0],["payments.payment-pay_p4",0],["payments.payment-pay_p5",0]]',
        "d-retry-reservation=still blocked",
        "d-retry-reservation-incumbent=still-blocked",
        "d-retry-payment=still blocked",
        "d-retry-payment-incumbent=still-blocked",
        "d-retry-none=already resolved; already resolved",
        "d-late-reservation=resolved",
        "d-late-reservation-incumbent=resolved",
        "d-late-payment=resolved",
        "d-late-payment-incumbent=resolved",
        "o=applied 72 0; applied 72 2",
        "e-steps=reset,recovery stalled; reset,recovery stalled",
        "e-incumbent=Projection group 'ordering.ordering-inventory-reservation-outcomes' cannot complete rebuild with blocked streams.; Projection group 'ordering.ordering-payment-capture' cannot complete rebuild with blocked streams.",
        'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
