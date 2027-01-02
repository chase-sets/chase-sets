import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  bootstrapContextDatabase,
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
import { module as channelsModule } from "../../../index";

const name = "channel_tracking_writeback_runner_parity";
const projection = "channel-tracking-writeback";
const key = projection + ":fulfillment:v1";
const leaseName = "projection-group:channels." + projection;
// The manifest subscription's order.
const dispatched = "fulfillment.channel-package.dispatched";
const retryQueued = "fulfillment.channel-package.write-back-retry-queued";
const eventTypes = [dispatched, retryQueued];
const roles = [
  "channel_tracking_writeback_source_reader",
  "channel_tracking_writeback_target_writer",
  "channel_tracking_writeback_lease_writer",
] as const;
const schemas = [
  "channel_tracking_writeback_events",
  "channel_tracking_writeback_native",
  "channel_tracking_writeback_control",
  "channel_tracking_writeback_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CHANNEL_TRACKING_WRITEBACK_RUNNER_URL,
    marker = process.env.CHANNEL_TRACKING_WRITEBACK_RUNNER_MARKER,
    binary = process.env.CHANNEL_TRACKING_WRITEBACK_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNEL_TRACKING_WRITEBACK_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channel_tracking_writeback_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channel_tracking_writeback_runner_parity$/u.test(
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
    throw new Error("invalid channel tracking write-back runner fixture");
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
          [name, "channel-tracking-writeback-runner-parity:" + marker, roles, major],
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
  // Channels' whole deployed schema: a migration creates the eBay shipments.
  for (const target of [native, inc]) await bootstrapContextDatabase(channelsModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO channel_tracking_writeback_source_reader",
  );
  // A pass inserts work and reads the seller's message; replay-only recovery truncates nothing. The
  // reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON channel_tracking_writeback_operations,channels_ebay_shipments TO channel_tracking_writeback_target_writer;
        GRANT SELECT ON channels_connection_shipped_message_settings TO channel_tracking_writeback_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO channel_tracking_writeback_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO channel_tracking_writeback_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO channel_tracking_writeback_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO channel_tracking_writeback_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Channels' tracking write-back subscription from its manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  // Construction only stores the sale recorder; this projection never calls it.
  const services = channelsModule.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: (() => {
      throw new Error("unused sale recorder");
    }) as never,
  });
  const matches = channelsModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "channels.channel-tracking-writeback",
    handlerKind: "projection",
    sourceContextName: "fulfillment",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("channels", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (channelsModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "channels",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...channelsModule,
          eventSubscriptions: channelsModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the channel tracking write-back lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='fulfillment' AND subscription_version=1`,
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
// Every column but the two eBay clocks, which default to the insert's own now().
async function rows(db: PgQueryable) {
  return {
    writeBacks: (await db.query("SELECT * FROM channel_tracking_writeback_operations ORDER BY operation_id")).rows,
    shipments: (
      await db.query(
        `SELECT operation_id,tenant_id,account_id,connection_id,package_id,record_id,order_id,label_reference,attempt_key,carrier,
           tracking_number,lines,shipped_at,failures,due_at IS NOT NULL AS due FROM channels_ebay_shipments ORDER BY operation_id`,
      )
    ).rows,
  };
}
// What each order's channel is told, by the try that tells it.
async function told(db: PgQueryable) {
  return {
    writeBacks: (
      await db.query<{ told: string }>(
        `SELECT concat_ws('|',payload->>'attemptKey',payload->>'kind',connection_id,status,coalesce(payload->>'shippedMessage','no message')) AS told
         FROM channel_tracking_writeback_operations ORDER BY payload->>'attemptKey',operation_id`,
      )
    ).rows.map((row) => row.told),
    shipments: (
      await db.query<{ told: string }>(
        `SELECT concat_ws('|',attempt_key,carrier,lines::text,to_char(shipped_at AT TIME ZONE 'UTC','MM-DD'),failures) AS told
         FROM channels_ebay_shipments ORDER BY attempt_key`,
      )
    ).rows.map((row) => row.told),
  };
}
// What a letter's payload says beside its message: version and link.
async function letters(db: PgQueryable) {
  return (
    await db.query<{ letter: string }>(
      `SELECT concat_ws('|',payload->>'attemptKey',payload->>'version',coalesce(payload->>'publicUrl','no link')) AS letter
       FROM channel_tracking_writeback_operations WHERE operation_kind='tcgplayer-ship-without-tracking' ORDER BY payload->>'attemptKey'`,
    )
  ).rows.map((row) => row.letter);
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
  const dir = await mkdtemp(join(tmpdir(), "channel-tracking-writeback-runner-"));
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
        if (!(await done)) throw new Error("channel tracking write-back runner exited without receipt");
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
  "queues each dispatched order's channel natively with the incumbent's rows, messages, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing channel tracking write-back fixture");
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
        tenantId: "tnt_channel_tracking_writeback_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: Record<string, unknown>) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (id: string) => "fulfillment.channel-package-" + id;
      const page = "https://track.easypost.com/abc";
      // Only TCGplayer's own orders name a try alone; the rest say what differs.
      const order = (attemptKey: string, data: Record<string, unknown> = {}) => ({
        recordId: "rec_" + attemptKey,
        externalOrderReference: "ORD-" + attemptKey,
        connectionId: "con_1",
        providerKey: "tcgplayer",
        kind: "tracking",
        attemptKey,
        state: "pending",
        lines: [],
        ...data,
      });
      const letter = (attemptKey: string, data: Record<string, unknown> = {}) =>
        order(attemptKey, { kind: "shipped-no-tracking", ...data });
      const ebayLine = (orderId: string, item: string, packedQuantity: unknown) => ({
        lineId: JSON.stringify(["ebay-order-line/v1", orderId, item]),
        packedQuantity,
      });
      const ebay = (attemptKey: string, data: Record<string, unknown> = {}) =>
        order(attemptKey, {
          providerKey: "ebay",
          connectionId: "con_e",
          externalOrderReference: "12-" + attemptKey,
          lines: [ebayLine("12-" + attemptKey, "77", 2)],
          ...data,
        });
      const box = (id: string) => ({
        packageId: id,
        sellerAccountId: "acc_1",
        occurredAt: "2026-12-01T10:00:00.000Z",
        labelReference: "lbl_" + id,
        trackingIdentifier: "9400 " + id,
        publicTrackingUrl: page,
        carrierName: "USPS",
      });
      const ship = (id: string, members: unknown, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, dispatched, { ...box(id), providerMode: "production", members, ...data });
      const retry = (id: string, data: Record<string, unknown>) =>
        appendTo(stream(id), retryQueued, { ...box(id), occurredAt: "2026-12-05T10:00:00.000Z", ...data });
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "channel-tracking-writeback-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const both = async (sql: string, values: unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "channel-tracking-writeback-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "channel-tracking-writeback-incumbent", async (ctx) => {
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
        for (const [connection, enabled, template] of [
          ["con_own", true, " Sent: {trackingLink} \u00e9 "],
          ["con_off", false, "Sent: {trackingLink}"],
          ["con_bad", true, "No link"],
        ] as const)
          await both(
            "INSERT INTO channels_connection_shipped_message_settings (connection_id,enabled,template,updated_at,last_stream_version) VALUES ($1,$2,$3,'2026-11-01T00:00:00Z',1)",
            [connection, enabled, template],
          );
        // One package for every channel and message rule.
        await ship("p1", [
          order("a1"),
          letter("a2"),
          order("a3", { connectionId: "con_own" }),
          order("a4", { connectionId: "con_off" }),
          order("a5", { connectionId: "con_bad" }),
          // The same buyer's order again: the first already carries the message.
          order("a6", { externalOrderReference: "ORD-a1" }),
          ebay("e1", {
            lines: [ebayLine("12-e1", "77", 2), ebayLine("12-e1", "78", 1), { lineId: "x", packedQuantity: 0 }],
          }),
          ebay("e2", { lines: [ebayLine("12-e2", "77", 1), ebayLine("12-other", "78", 1)] }),
          order("n1", { state: "not-sent" }),
          order("n2", { connectionId: undefined }),
          order("n3", { providerKey: "shopify" }),
          ebay("n4", { kind: "shipped-no-tracking" }),
        ]);
        // No page, no message; a page whose `$$` JavaScript rewrites sends none.
        await ship("p2", [order("b1")], { publicTrackingUrl: undefined, carrierName: "FedEx" });
        await ship("p3", [order("b2")], { publicTrackingUrl: page + "?a=$$" });
        await ship("p4", [order("b3")], { publicTrackingUrl: page + "?a=$1" }, "fulfillment.other-p4");
        // A test label, another carrier and no tracking number tell no one but the letter's.
        await ship("p5", [order("n5")], { providerMode: "test" });
        await ship("p6", [order("n6"), ebay("n7"), letter("b4")], {
          carrierName: "DHL",
        });
        await ship("p7", [order("n8")], { trackingIdentifier: null });
        // Letters follow the same message rules: the seller's own words, none, a
        // broken template, one message for two letters or a parcel and a letter
        // of one order, and none without a page.
        await ship("p10", [
          letter("l1", { connectionId: "con_own" }),
          letter("l2", { connectionId: "con_off" }),
          letter("l3", { connectionId: "con_bad" }),
          letter("l4"),
          letter("l5", { externalOrderReference: "ORD-l4" }),
          order("t1"),
          letter("l6", { externalOrderReference: "ORD-t1" }),
        ]);
        await ship("p11", [letter("l7")], { publicTrackingUrl: null });
        await ship("p12", [letter("l8")], { publicTrackingUrl: undefined });
        await appendTo(stream("p1"), "fulfillment.channel-package.created", { packageId: "p1" });
        note("a", await probe());
        await ts("a");
        await parity();
        expect(await told(native)).toEqual({
          writeBacks: [
            "a1|tracking-writeback|con_1|pending|Your order has shipped. Track it here: " + page,
            "a2|ship-without-tracking|con_1|pending|Your order has shipped. Track it here: " + page,
            "a3|tracking-writeback|con_own|pending| Sent: " + page + " \u00e9 ",
            "a4|tracking-writeback|con_off|pending|no message",
            "a5|tracking-writeback|con_bad|pending|no message",
            "a6|tracking-writeback|con_1|pending|no message",
            "b1|tracking-writeback|con_1|pending|no message",
            "b2|tracking-writeback|con_1|pending|no message",
            "b3|tracking-writeback|con_1|pending|Your order has shipped. Track it here: " + page + "?a=$1",
            "b4|ship-without-tracking|con_1|pending|Your order has shipped. Track it here: " + page,
            "l1|ship-without-tracking|con_own|pending| Sent: " + page + " \u00e9 ",
            "l2|ship-without-tracking|con_off|pending|no message",
            "l3|ship-without-tracking|con_bad|pending|no message",
            "l4|ship-without-tracking|con_1|pending|Your order has shipped. Track it here: " + page,
            "l5|ship-without-tracking|con_1|pending|no message",
            "l6|ship-without-tracking|con_1|pending|no message",
            "l7|ship-without-tracking|con_1|pending|no message",
            "l8|ship-without-tracking|con_1|pending|no message",
            "t1|tracking-writeback|con_1|pending|Your order has shipped. Track it here: " + page,
          ],
          shipments: [
            'e1|USPS|[{"quantity": 2, "lineItemId": "77"}, {"quantity": 1, "lineItemId": "78"}]|12-01|0',
            "e2|USPS|[]|12-01|0",
          ],
        });
        // Every letter keeps its link, whether or not it carries a message.
        expect(await letters(native)).toEqual([
          ...["a2", "b4", "l1", "l2", "l3", "l4", "l5", "l6"].map((attempt) => attempt + "|2|" + page),
          "l7|2|no link",
          "l8|2|no link",
        ]);
        console.info("a: each channel, message rule, unnamed line, passed-by order and the type filter");

        // Retries. TCGplayer refused a1 and the letter l1, so their messages may
        // go again; a3 was taken and nobody knows about the letter l4, so theirs
        // may not. eBay's keeps the lines and the day of the first try. A
        // repeated try adds nothing.
        await both(
          `UPDATE channel_tracking_writeback_operations SET status='failed',terminal_at='2026-12-02T00:00:00Z',outcome='{"kind":"rejected","reason":"provider-rejected"}' WHERE payload->>'attemptKey' IN ('a1','l1')`,
        );
        await both(
          `UPDATE channel_tracking_writeback_operations SET status='failed',terminal_at='2026-12-02T00:00:00Z',outcome='{"kind":"outcome-unknown"}' WHERE payload->>'attemptKey'='l4'`,
        );
        await both(
          `UPDATE channel_tracking_writeback_operations SET status='succeeded',terminal_at='2026-12-02T00:00:00Z',outcome='{"kind":"applied","message":"sent"}' WHERE payload->>'attemptKey'='a3'`,
        );
        await both("UPDATE channels_ebay_shipments SET due_at=NULL,failures=2 WHERE attempt_key='e1'");
        await retry("p1", order("r1", { externalOrderReference: "ORD-a1" }));
        await retry("p1", order("r3", { externalOrderReference: "ORD-a3", connectionId: "con_own" }));
        await retry("p1", ebay("r4", { recordId: "rec_e1", externalOrderReference: "12-e1" }));
        await retry("p1", order("a1"));
        await retry("p1", letter("r5", { providerKey: "ebay" }));
        await retry("p10", letter("r6", { externalOrderReference: "ORD-l1", connectionId: "con_own" }));
        await retry("p10", letter("r7", { externalOrderReference: "ORD-l4" }));
        await retry("p1", order("n9", { providerKey: "shopify" }));
        note("r", await probe());
        await ts("r");
        await parity();
        const retried = await told(native);
        expect(retried.writeBacks.filter((line) => /^(?:a1|a3|r)/u.test(line))).toEqual([
          "a1|tracking-writeback|con_1|failed|Your order has shipped. Track it here: " + page,
          "a3|tracking-writeback|con_own|succeeded| Sent: " + page + " \u00e9 ",
          "r1|tracking-writeback|con_1|pending|Your order has shipped. Track it here: " + page,
          "r3|tracking-writeback|con_own|pending|no message",
          "r5|ship-without-tracking|con_1|pending|Your order has shipped. Track it here: " + page,
          "r6|ship-without-tracking|con_own|pending| Sent: " + page + " \u00e9 ",
          "r7|ship-without-tracking|con_1|pending|no message",
        ]);
        expect((await letters(native)).filter((line) => line.startsWith("r"))).toEqual(
          ["r5", "r6", "r7"].map((attempt) => attempt + "|2|" + page),
        );
        expect(retried.shipments).toEqual([
          'e1|USPS|[{"quantity": 2, "lineItemId": "77"}, {"quantity": 1, "lineItemId": "78"}]|12-01|2',
          "e2|USPS|[]|12-01|0",
          'r4|USPS|[{"quantity": 2, "lineItemId": "77"}, {"quantity": 1, "lineItemId": "78"}]|12-01|0',
        ]);
        console.info("r: retries, one message per order, the first try's lines and day, and a repeated try");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await ship("p8", [order("c1"), ebay("c2")]);
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "channel-tracking-writeback-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await ship("p9", [order("c3"), ebay("c4")]);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "channel-tracking-writeback-native" });
        await ts("b");
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await rows(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        note("again", await probe());
        await ts("again");
        await parity();
        expect(await rows(native)).toEqual(delivered);
        console.info("again: facts delivered again are not applied again");

        // A member JavaScript would coerce stalls the native group with nothing
        // written; the incumbent reads the text as a number.
        const stalled = await ship("s1", [ebay("s1", { lines: [ebayLine("12-s1", "77", "2")] })]);
        const unmoved = [await rows(native), (await checkpoint(native)) as unknown];
        note("s", await probe());
        expect([await rows(native), await checkpoint(native)]).toEqual(unmoved);
        await source.query("DELETE FROM event_store_events WHERE global_position=$1", [stalled]);
        note("s-after", await probe());
        console.info("s: a coerced member stalls without a write");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. It puts back a missing row
        // and leaves each claim and outcome alone, and a letter queued as
        // version 1, before letters had a link and a message.
        const old = await native.query<{ operation_id: string; payload: Record<string, unknown> }>(
          "SELECT operation_id,payload FROM channel_tracking_writeback_operations WHERE payload->>'attemptKey'='l7'",
        );
        const { publicUrl: _, ...first } = { ...old.rows[0]!.payload, version: 1 } as Record<string, unknown>;
        const digest = createHash("sha256")
          .update(JSON.stringify(first, Object.keys(first).sort()))
          .digest("hex");
        await both(
          "UPDATE channel_tracking_writeback_operations SET payload=$2,payload_digest=$3 WHERE operation_id=$1",
          [old.rows[0]!.operation_id, JSON.stringify(first), digest],
        );
        expect(await letters(native)).toContain("l7|1|no link");
        const whole = await rows(native);
        await both("DELETE FROM channels_ebay_shipments WHERE attempt_key='c2'");
        await both("DELETE FROM channel_tracking_writeback_operations WHERE payload->>'attemptKey'='c3'");
        await both("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await rows(native)).toEqual(whole);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(whole);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // What quarantines, each on its own stream while d1 keeps moving: an
        // order without its try (after one that would be told, and deferring a
        // later package), another site's page on a parcel and on a letter, no orders, a packed null, and
        // an eBay order the table refuses for its missing record.
        await ship("q1", [order("q0"), order("q1", { attemptKey: undefined })]);
        await ship("q1", [order("q1")]);
        await ship("q2", [order("q2")], { publicTrackingUrl: "https://example.com/abc" });
        await ship("q3", null);
        await ship("q4", [ebay("q4", { lines: [null] })]);
        await ship("q5", [ebay("q5", { recordId: undefined })]);
        await ship("q6", [letter("q6")], { publicTrackingUrl: "https://example.com/abc" });
        await ship("d1", [order("d1")]);
        note("d", await probe());
        await ts("d");
        await parity();
        expect((await told(native)).writeBacks.filter((line) => /^[dq]/u.test(line))).toHaveLength(1);
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "channel-tracking-writeback-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(stream("q2"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: what the handler or the table refuses quarantines the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        await both("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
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
        // The type filter passes over one fact.
        "a=applied 11 10",
        "r=applied 19 8",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 21 1",
        "again=applied 21 20",
        "s=page refused",
        // The stalled fact is gone, so the checkpoint is the last position read.
        "s-after=applied 22 0",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 22 0",
        "g-steps=reset,completed",
        "g-after=applied 22 0",
        // Six refusals, the package q1 defers and d1.
        "d=applied 30 8",
        'd-blocked=[["fulfillment.channel-package-q1",1],["fulfillment.channel-package-q2",0],["fulfillment.channel-package-q3",0],["fulfillment.channel-package-q4",0],["fulfillment.channel-package-q5",0],["fulfillment.channel-package-q6",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'channels.channel-tracking-writeback' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
