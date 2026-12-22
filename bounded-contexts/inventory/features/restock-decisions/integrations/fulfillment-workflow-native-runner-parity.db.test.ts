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
import { module as inventoryModule } from "../../../index";
import { restockDecisionId } from "../api/runtime";

const name = "inventory_fulfillment_workflow_runner_parity";
type GroupName = "restock" | "intake";
/** In the order each side runs them. */
const groupNames = ["restock", "intake"] as const;
const projection = (name: string, resetStrategy: string, eventTypes: string[]) => ({
  projectionName: "inventory-" + name,
  subscriptionName: "inventory." + name,
  sourceContextName: "fulfillment",
  resetStrategy,
  eventTypes,
  key: `inventory-${name}:fulfillment:v1`,
  leaseName: "projection-group:inventory.inventory-" + name,
});
const projections = {
  restock: projection("fulfillment-restock-workflow", "truncate-owned-tables", [
    "fulfillment.shipment.created",
    "fulfillment.shipment.returned",
  ]),
  intake: projection("fulfillment-recovered-item-workflow", "replay-only", [
    "fulfillment.return-shipment.facility-intake-completed.v1",
  ]),
};
const channel = "platform_event_store_commits";
const roles = [
  "inventory_fulfillment_workflow_source_reader",
  "inventory_fulfillment_workflow_target_writer",
  "inventory_fulfillment_workflow_lease_writer",
] as const;
const schemas = [
  "inventory_fulfillment_workflow_events",
  "inventory_fulfillment_workflow_native",
  "inventory_fulfillment_workflow_control",
  "inventory_fulfillment_workflow_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.INVENTORY_FULFILLMENT_WORKFLOW_RUNNER_URL,
    marker = process.env.INVENTORY_FULFILLMENT_WORKFLOW_RUNNER_MARKER,
    binary = process.env.INVENTORY_FULFILLMENT_WORKFLOW_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_FULFILLMENT_WORKFLOW_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/inventory_fulfillment_workflow_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/inventory_fulfillment_workflow_runner_parity$/u.test(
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
    throw new Error("invalid inventory fulfillment workflow runner fixture");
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
          [name, "inventory-fulfillment-workflow-runner-parity:" + marker, roles, major],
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
  // Inventory's full schema, its event store among it: the commands read and
  // append to its decision and item streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(inventoryModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO inventory_fulfillment_workflow_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO inventory_fulfillment_workflow_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO inventory_fulfillment_workflow_target_writer;
        GRANT SELECT ON inventory_reservation_pages TO inventory_fulfillment_workflow_target_writer;
        GRANT SELECT,INSERT,UPDATE,TRUNCATE ON inventory_fulfillment_shipment_sources TO inventory_fulfillment_workflow_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO inventory_fulfillment_workflow_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO inventory_fulfillment_workflow_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO inventory_fulfillment_workflow_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO inventory_fulfillment_workflow_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO inventory_fulfillment_workflow_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds both projections from Inventory's manifest and services; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, name: GroupName) {
  const { projectionName, subscriptionName, sourceContextName, resetStrategy, eventTypes, key } = projections[name];
  const services = inventoryModule.createServices(createProjectionAwarePool(target), {});
  const matches = inventoryModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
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
  const runner = createSubscriptionRunner("inventory", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = inventoryModule.buildProjectionGroups().filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "inventory",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...inventoryModule,
          eventSubscriptions: inventoryModule.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
          eventReactions: [],
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy });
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
  if (!result.acquired) throw new Error("incumbent could not acquire the inventory fulfillment workflow lease");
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
async function shipmentSources(db: PgQueryable) {
  return (await db.query("SELECT t::text AS row FROM inventory_fulfillment_shipment_sources t ORDER BY shipment_id"))
    .rows;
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
  const dir = await mkdtemp(join(tmpdir(), "inventory-fulfillment-workflow-runner-"));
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
        if (!(await done)) throw new Error("inventory fulfillment workflow runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ group: "restock" })).toBe("pass refused");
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
  "opens restock decisions and recovered items natively with the incumbent's rows, appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing inventory fulfillment workflow fixture");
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
      const inventories = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_fulfillment_workflow_fixture",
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
      const shipment = (id: string) => "fulfillment.shipment-shp_" + id;
      const created = (id: string, orderId: unknown, data: object = {}, extra?: object) =>
        append(
          shipment(id),
          "fulfillment.shipment.created",
          {
            shipmentId: "shp_" + id,
            orderId,
            buyerAccountId: "acc_buyer",
            sellerAccountId: "acc_seller",
            createdAt: day(1),
            ...data,
          },
          extra,
        );
      const returned = (id: string, data: object = {}, extra?: object) =>
        append(
          shipment(id),
          "fulfillment.shipment.returned",
          { shipmentId: "shp_" + id, reason: "refused", returnedAt: day(2), ...data },
          extra,
        );
      const parcel = (id: string) => "fulfillment.return-shipment-rsh_" + id;
      const taken = (id: string, intake: object = {}, data: object = {}, extra?: object) =>
        append(
          parcel(id),
          projections.intake.eventTypes[0]!,
          {
            returnShipmentId: "rsh_" + id,
            remedyId: "rmd_" + id,
            supportRequestId: "sup_" + id,
            intake: {
              facilityId: "fac_1",
              stationId: "st_1",
              custodyIdentifier: "CUST-" + id,
              receivedAt: day(3),
              disposition: "completed",
              evidence: [{ attachmentId: "att_" + id }],
              discrepancies: [{ type: "expected", observedItemReference: null }],
              ...intake,
            },
            metadata: { policyVersion: "returns-1" },
            ...data,
          },
          extra,
        );
      // Inventory's reservation projection keeps these, the same on both targets.
      const reserved = async (
        id: string,
        orderId: string,
        itemId: string,
        quantity = 1,
        status = "confirmed",
        seller = "acc_seller",
      ) => {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO inventory_reservation_pages (reservation_request_id,order_id,seller_account_id,inventory_item_id,quantity,status,updated_at)
              VALUES ($1,$2,$3,$4,$5,$6,now())`,
            ["rsv_" + id, orderId, seller, itemId, quantity, status],
          );
      };
      // The same stored fact on an Inventory stream of both targets.
      const stored = async (streamId: string, eventType: string, payload: object) => {
        for (const store of inventories)
          await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context: context(),
            events: [{ eventType, payload: payload as JsonObject }],
          });
      };
      const decision = (orderId: string, itemId: string) => restockDecisionId({ orderId, itemId });
      const recoveredItem = (id: string) =>
        "rcv_" +
        createHash("sha256")
          .update("rsh_" + id)
          .digest("hex")
          .slice(0, 24);
      // Each side runs the returns and then the intakes, so the events
      // both append to the one store take the same positions.
      const ts = async (db = inc, c = otherControl, owner = "inventory-fulfillment-workflow-incumbent") => {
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
          await leased(c, group, "inventory-fulfillment-workflow-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(db, source, group).group, ctx),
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
        expect(await shipmentSources(native)).toEqual(await shipmentSources(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      const payload = (event: { payload: string }) => JSON.parse(event.payload) as Record<string, unknown>;
      // What the target's events from a position on say: the item and quantity a
      // decision is about, or the return shipment an item came from.
      const outcomes = async (after = 0) =>
        (await events(native)).slice(after).map((event) => {
          const data = payload(event);
          return data.itemId ? `${String(data.itemId)} ${String(data.quantity)}` : data.returnShipmentId;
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
            await leased(otherControl, group, "inventory-fulfillment-workflow-incumbent", (ctx) =>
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
        // A return opens one decision for each confirmed reservation of its
        // order and seller. Two reservations of an item share a decision, and a
        // return told again, or of an order that holds nothing, opens none.
        await reserved("a1", "ord_a", "itm_1", 2);
        await reserved("a2", "ord_a", "itm_2");
        await reserved("a3", "ord_a", "itm_3", 1, "released");
        await reserved("a4", "ord_a", "itm_4", 1, "confirmed", "acc_other");
        await reserved("a5", "ord_a", "itm_1", 2);
        await created("a", "ord_a");
        await returned(
          "a",
          { reason: " buyer refused\n", returnedAt: " 2026-12-02T12:00:00+02:00 " },
          { tenantId: "tnt_other", trace },
        );
        await created("a", "ord_a", { buyerAccountId: "acc_buyer_2", createdAt: "2026-12-04T10:00:00+02:00" });
        await returned("a", { reason: null });
        await created("empty", "ord_empty");
        await returned("empty", { reason: 5, returnedAt: null });
        await append(shipment("a"), "fulfillment.shipment.packed", {});
        // A package taken in becomes one item, told of once or twice.
        await taken(
          "i1",
          {
            facilityId: " fac_1",
            custodyIdentifier: " CUST-1 ",
            receivedAt: " 2026-12-03T12:00:00+02:00 ",
            disposition: "quarantine",
            evidence: [
              { attachmentId: " att_2" },
              { attachmentId: "" },
              { attachmentId: "att_1" },
              { attachmentId: "att_2" },
            ],
            discrepancies: [
              { type: "expected", observedItemReference: "" },
              { type: "damaged", observedItemReference: " line_1 " },
              { type: "extra", observedItemReference: "line_2" },
            ],
          },
          {},
          { trace },
        );
        await taken("i1", { evidence: [] });
        await taken("i2", { disposition: undefined });
        await append(parcel("i1"), "fulfillment.return-shipment.delivered.v1", {});
        await drainWakes();
        note("a", await pass());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        note("a-incumbent", String(await ts()));
        await parity();
        expect(await outcomes()).toEqual(["itm_1 2", "itm_2 1", "rsh_i1", "rsh_i2"]);
        const [first, , item, plain] = await events(native);
        expect(first).toMatchObject({
          stream_id: "inventory.restock-decision-" + decision("ord_a", "itm_1"),
          tenant_id: "tnt_other",
          performed_by_user_id: "usr_operator",
          for_account_id: "acc_operator",
          trace_id: trace.traceId,
          parent_span_id: trace.parentSpanId,
        });
        expect(payload(first!)).toEqual({
          decisionId: decision("ord_a", "itm_1"),
          accountId: "acc_seller",
          orderId: "ord_a",
          itemId: "itm_1",
          quantity: 2,
          source: "shipment-returned",
          sourceRef: { orderId: "ord_a", reservationRequestId: "rsv_a1" },
          shipmentId: "shp_a",
          returnReason: "buyer refused",
          pendingAt: "2026-12-02T12:00:00+02:00",
        });
        expect(item).toMatchObject({ stream_id: "inventory.recovered-item-" + recoveredItem("i1") });
        expect(payload(item!)).toEqual({
          recoveredItemId: recoveredItem("i1"),
          returnShipmentId: "rsh_i1",
          remedyId: "rmd_i1",
          custodyLocationId: "fac_1:st_1",
          custodyIdentifier: "CUST-1",
          evidenceReferences: ["att_2", "att_1"],
          intakeDisposition: "quarantine",
          hasDiscrepancy: true,
          observedItemReference: "line_1",
          policyVersion: "returns-1",
          receivedAt: "2026-12-03T12:00:00+02:00",
        });
        expect(payload(plain!)).toMatchObject({ hasDiscrepancy: false, observedItemReference: null });
        expect(payload(plain!)).not.toHaveProperty("intakeDisposition");
        console.info("a: decisions opened and items created once");

        // Hand the leased checkpoints to the incumbent on the native target and
        // back; each decides over the events the other left.
        await reserved("b1", "ord_b", "itm_b1");
        await created("b", "ord_b");
        await returned("b");
        await taken("b1");
        const before = await Promise.all(groupNames.map((group) => token(control, group)));
        note("b-incumbent", String(await ts(native, control)));
        await ts();
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(before[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "inventory-fulfillment-workflow-incumbent" });
        }
        await reserved("b2", "ord_b", "itm_b2", 3);
        await returned("b");
        await taken("b1");
        await taken("b2");
        const handedBack = await Promise.all(groupNames.map((group) => token(control, group)));
        const left = (await events(native)).length;
        note("b-native", await pass());
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(handedBack[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "inventory-fulfillment-workflow-native" });
        }
        await ts();
        await parity();
        expect(await outcomes(left)).toEqual(["itm_b2 3", "rsh_b2"]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Inventory as a wake context notifies as the incumbent does.
        await reserved("w1", "ord_w", "itm_w1");
        await created("w", "ord_w");
        await returned("w", {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await returned("w");
        await taken("w1");
        await drainWakes();
        note("w", await pass({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "0af7651916cd43dd8448eb211c80319c",
            payload: { sourceContextName: "inventory", eventTypes: ["inventory.restock-decision.pending"] },
          },
          {
            correlationId: "event",
            emitted: "string",
            payload: { eventTypes: ["inventory.recovered-item.created.v1"] },
          },
        ]);
        await parity();
        console.info("w: commit wakes");

        // Lost recovery markers replay every fact into an emptied shipment table.
        // What was opened stays and is not opened again. A return is decided over
        // the reservations there are by then, so one confirmed since opens a
        // decision, on both sides, and one released since changes nothing.
        await dropMarkers();
        await reserved("f1", "ord_empty", "itm_f1");
        for (const db of [native, inc]) {
          await db.query(
            "UPDATE inventory_reservation_pages SET status='released' WHERE reservation_request_id='rsv_a2'",
          );
          await db.query(
            "INSERT INTO inventory_fulfillment_shipment_sources VALUES ('shp_gone','ord_a','a','b',now(),now())",
          );
          await db.query(
            "UPDATE inventory_reservation_pages SET order_id='ord_f' WHERE reservation_request_id='rsv_f1'",
          );
        }
        await created("f", "ord_f");
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled("recover"));
        note("f-incumbent", await syncIncumbent());
        await parity();
        expect(await events(native)).toEqual(kept);
        expect(await shipmentSources(native)).toHaveLength(5);
        note("f-generation", await generations());
        note("f-current", await pass({ step: "recover" }));
        await returned("f");
        note("f-after", await pass());
        await ts();
        await reserved("g1", "ord_f", "itm_g1");
        console.info("f: a replay empties the shipments and opens nothing twice");

        // An operator's rebuild replays even a current group.
        const replayed = (await events(native)).length;
        note("g-steps", await recoverUntilSettled("rebuild"));
        for (const group of groupNames)
          await leased(otherControl, group, "inventory-fulfillment-workflow-incumbent", (ctx) =>
            rebuildProjectionGroup(incumbent(inc, source, group).group, ctx),
          );
        await parity();
        expect(await outcomes(replayed)).toEqual(["itm_g1 1"]);
        note("g-after", await pass());
        console.info("g: operator rebuild");

        // The order workflow opens the same decision between the command's load
        // and its append. The page rolls back and quarantines nothing, and the
        // same pass reads the moved stream, which holds the same stock.
        await reserved("i1", "ord_i", "itm_i1");
        await created("i", "ord_i");
        await returned("i");
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (INSERT INTO event_store_streams (stream_id,current_version,updated_at) VALUES ($1,1,'2026-12-05T00:00:00Z') RETURNING current_version,updated_at)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,current_version,'tnt_other','inventory','inventory.restock-decision','inventory.restock-decision.pending',$2::jsonb,now(),now(),'usr_other','acc_other' FROM moved`,
            [
              "inventory.restock-decision-" + decision("ord_i", "itm_i1"),
              JSON.stringify({ accountId: "acc_seller", orderId: "ord_i", itemId: "itm_i1", quantity: 1 }),
            ],
          );
        const rival = await native.connect();
        let raced: Promise<string>;
        try {
          await rival.query("BEGIN");
          await move(rival);
          raced = probe({ group: "restock" });
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
              [roles[1]],
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the decision's stream");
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
        expect((await quarantineDetail(native, "restock")).poison).toEqual([]);
        note("i-again", await pass());
        await move(inc);
        await ts();
        await parity();
        expect((await outcomes()).slice(-1)).toEqual(["itm_i1 1"]);
        console.info("i: a cancellation and a return open one decision");

        // The ledger write after the append fails: the fact, the head and the
        // checkpoint all roll back with it.
        await reserved("j1", "ord_j", "itm_j1");
        await created("j", "ord_j");
        await returned("j");
        const unapplied = {
          events: await events(native),
          heads: await heads(native),
          sources: await shipmentSources(native),
          at: await checkpoint(native, "restock"),
        };
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW WHEN (NEW.event_type='fulfillment.shipment.returned') EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe({ group: "restock" }));
        expect(await events(native)).toEqual(unapplied.events);
        expect(await heads(native)).toEqual(unapplied.heads);
        expect(await shipmentSources(native)).toEqual(unapplied.sources);
        expect((await checkpoint(native, "restock"))?.pos).toEqual(unapplied.at?.pos);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        // The refused append spent a position, which the incumbent did not.
        await reposition(native);
        note("j-again", await pass());
        await ts();
        await parity();
        console.info("j: an append commits only with its ledger row");

        // An id this port does not turn into text stops the native groups and
        // quarantines nothing. Once the fact holds text, both go on.
        const settled = await events(native);
        await created("t1", 5);
        await taken("t2", { stationId: 5 });
        note("t-stalled", await pass());
        for (const group of groupNames) expect((await quarantineDetail(native, group)).poison).toEqual([]);
        expect(await events(native)).toEqual(settled);
        const correct = (streamId: string, data: object) =>
          source.query(
            "UPDATE event_store_events SET payload=payload||$2::jsonb WHERE stream_id=$1 AND stream_version=1",
            [streamId, JSON.stringify(data)],
          );
        const corrected = async (id: string, intake: object) => {
          const { rows } = await source.query<{ intake: object }>(
            "SELECT payload->'intake' AS intake FROM event_store_events WHERE stream_id=$1 AND stream_version=1",
            [parcel(id)],
          );
          await correct(parcel(id), { intake: { ...rows[0]!.intake, ...intake } });
        };
        await correct(shipment("t1"), { orderId: "ord_t1" });
        await corrected("t2", { stationId: "st_5" });
        note("t-corrected", await pass());
        await ts();
        await parity();
        // A fact that is no object stalls both sides.
        await created("s1", "ord_s1");
        const rewrite = (data: unknown) =>
          source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1", [
            shipment("s1"),
            JSON.stringify(data),
          ]);
        const { rows: whole } = await source.query<{ payload: unknown }>(
          "SELECT payload FROM event_store_events WHERE stream_id=$1",
          [shipment("s1")],
        );
        await rewrite([]);
        note("s", await probe({ group: "restock" }));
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
        console.info("t: an unread id stalls, and a list stalls both");

        // What the handlers and commands throw, each on its own stream: a return
        // of a shipment nobody saw created (deferring its creation), one whose
        // second reservation differs from the decision its item has, which takes
        // back the first one's, a shipment without a seller or with no time, and
        // a reason that is not text. For intakes: no evidence (deferring a later
        // one), no time, no metadata, and one whose item was given another source.
        // The k streams keep moving.
        await returned("q1", { shipmentId: "shp_q1" });
        await created("q1", "ord_q1");
        await reserved("q1", "ord_q1", "itm_q1");
        await stored(
          "inventory.restock-decision-" + decision("ord_q2", "itm_q2b"),
          "inventory.restock-decision.pending",
          {
            accountId: "acc_seller",
            orderId: "ord_q2",
            itemId: "itm_q2b",
            quantity: 1,
          },
        );
        await reserved("q2a", "ord_q2", "itm_q2a");
        await reserved("q2b", "ord_q2", "itm_q2b", 5);
        await created("q2", "ord_q2");
        await returned("q2");
        await created("q3", "ord_q3", { sellerAccountId: undefined });
        await created("q4", "ord_q4", { createdAt: "soon" });
        await reserved("q5", "ord_q5", "itm_q5");
        await created("q5", "ord_q5");
        await returned("q5", { reason: 5 });
        await reserved("k1", "ord_k1", "itm_k1");
        await created("k1", "ord_k1");
        await returned("k1");
        await stored(
          "inventory.recovered-item-" + recoveredItem("i2"),
          "inventory.recovered-item.source-corrected.v1",
          {
            previousReturnShipmentId: "rsh_i2",
            correctedReturnShipmentId: "rsh_other",
            evidenceReferences: ["photo"],
          },
        );
        await taken("p1", { evidence: [] });
        await taken("p1", { custodyIdentifier: "CUST-later" });
        await taken("p2", { receivedAt: " " });
        await taken("p3", {}, { metadata: null });
        await taken("i2");
        await taken("k2", { receivedAt: "3 December 2026" });
        const thrown = (await events(native)).length;
        note("d", await pass());
        await ts();
        await parity();
        expect(await outcomes(thrown)).toEqual(["itm_k1 1", "rsh_k2"]);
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
              await leased(otherControl, group, "inventory-fulfillment-workflow-incumbent", (ctx) =>
                incumbent(inc, source, group).runner.retryBlockedStream(streamId, ctx),
              )
            ).state,
          );
        const retry = async (label: string, group: GroupName, streamId: string) => {
          note(label, await probe({ group, retry: streamId }));
          note(label + "-incumbent", await retryIncumbent(group, streamId));
          await parity();
        };
        await retry("d-retry-restock", "restock", shipment("q3"));
        await retry("d-retry-intake", "intake", parcel("p2"));
        note("d-retry-none", await pass({ retry: shipment("none_blocked") }));
        // The shipment is known, the stock agrees or the evidence is there: a
        // retry decides it and the fact it had deferred.
        const late = (await events(native)).length;
        for (const db of [native, inc]) {
          await db.query(
            "INSERT INTO inventory_fulfillment_shipment_sources VALUES ('shp_q1','ord_q1','acc_buyer','acc_seller',$1,$1)",
            [day(1)],
          );
          await db.query("UPDATE inventory_reservation_pages SET quantity=1 WHERE reservation_request_id='rsv_q2b'");
        }
        await retry("d-late-unseen", "restock", shipment("q1"));
        await retry("d-late-restock", "restock", shipment("q2"));
        await corrected("p1", { evidence: [{ attachmentId: "att_p1" }] });
        await retry("d-late-intake", "intake", parcel("p1"));
        expect(await outcomes(late)).toEqual(["itm_q1 1", "itm_q2a 1", "rsh_p1"]);
        console.info("d: the throws quarantine the same streams; a retry decides");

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
      // Each pass receipt is checkpoint and processed count, restock then intake.
      expect(receipts).toEqual([
        "empty=applied 0 0; applied 0 0",
        "a=applied 11 6; applied 11 3",
        "a-incumbent=6,3",
        "b-incumbent=2,1",
        "b-native=applied 17 1; applied 17 2",
        "w=applied 21 3; applied 21 1",
        "f-steps=reset,completed; reset,completed",
        "f-incumbent=completed; completed",
        'f-generation=[{"state":"active","rebuilding":false,"projection_revision":1},{"state":"active","rebuilding":false,"projection_revision":1}]',
        "f-current=current; current",
        "f-after=applied 23 1; applied 23 0",
        "g-steps=reset,completed; reset,completed",
        "g-after=applied 23 0; applied 23 0",
        "i-raced=applied 25 2",
        "i-again=applied 25 0; applied 25 0",
        "j-refused=page refused",
        "j-again=applied 27 2; applied 27 0",
        "t-stalled=page refused; page refused",
        "t-corrected=applied 29 1; applied 29 1",
        "s=source refused",
        "s-incumbent=stalled",
        "s-mended=applied 30 1; applied 30 0",
        "d=applied 46 10; applied 46 6",
        'd-blocked-restock=[["fulfillment.shipment-shp_q1",1],["fulfillment.shipment-shp_q2",0],["fulfillment.shipment-shp_q3",0],["fulfillment.shipment-shp_q4",0],["fulfillment.shipment-shp_q5",0]]',
        'd-blocked-intake=[["fulfillment.return-shipment-rsh_i2",0],["fulfillment.return-shipment-rsh_p1",1],["fulfillment.return-shipment-rsh_p2",0],["fulfillment.return-shipment-rsh_p3",0]]',
        "d-retry-restock=still blocked",
        "d-retry-restock-incumbent=still-blocked",
        "d-retry-intake=still blocked",
        "d-retry-intake-incumbent=still-blocked",
        "d-retry-none=already resolved; already resolved",
        "d-late-unseen=resolved",
        "d-late-unseen-incumbent=resolved",
        "d-late-restock=resolved",
        "d-late-restock-incumbent=resolved",
        "d-late-intake=resolved",
        "d-late-intake-incumbent=resolved",
        "e-steps=reset,recovery stalled; reset,recovery stalled",
        "e-incumbent=Projection group 'inventory.inventory-fulfillment-restock-workflow' cannot complete rebuild with blocked streams.; Projection group 'inventory.inventory-fulfillment-recovered-item-workflow' cannot complete rebuild with blocked streams.",
        'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
