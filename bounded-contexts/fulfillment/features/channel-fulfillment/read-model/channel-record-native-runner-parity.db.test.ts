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
  localProjectionCheckpointKey,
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

const name = "fulfillment_channel_record_runner_parity";
const identity = "fulfillment-channel-record-projection";
const key = identity + ":fulfillment:v1";
const leaseName = "projection-group:fulfillment." + identity;
const eventTypes = [
  "fulfillment.channel-fulfillment-record.created",
  "fulfillment.channel-fulfillment-record.quarantined",
  "fulfillment.channel-package.dispatched",
  "fulfillment.channel-package.packed",
  "fulfillment.channel-package.write-back-recorded",
  "fulfillment.channel-package.write-back-retry-queued",
];
const roles = ["channel_record_source_reader", "channel_record_target_writer", "channel_record_lease_writer"] as const;
const schemas = [
  "channel_record_events",
  "channel_record_native",
  "channel_record_control",
  "channel_record_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.FULFILLMENT_CHANNEL_RECORD_RUNNER_URL,
    marker = process.env.FULFILLMENT_CHANNEL_RECORD_RUNNER_MARKER,
    binary = process.env.FULFILLMENT_CHANNEL_RECORD_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.FULFILLMENT_CHANNEL_RECORD_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/fulfillment_channel_record_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/fulfillment_channel_record_runner_parity$/u.test(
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
    throw new Error("invalid fulfillment channel record runner fixture");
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
          [name, "fulfillment-channel-record-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(fulfillment));
    // Bootstrap adds the pick summary through a migration; its backfill has
    // nothing to fill here.
    await target.query(
      "ALTER TABLE fulfillment_channel_fulfillment_record_tenant_resolutions ADD COLUMN IF NOT EXISTS pick_summary jsonb",
    );
    // The pick summary reads the record's own facts, which Fulfillment stores
    // beside these pages. Both targets see the one source history.
    await target.query("ALTER TABLE event_store_events RENAME TO event_store_events_unused");
    await target.query("CREATE VIEW event_store_events AS SELECT * FROM channel_record_events.event_store_events");
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO channel_record_source_reader",
  );
  // A pass writes both tables and reads the stored facts; the replay-only reset
  // clears the subscription's ledger, checkpoint and marker and no rows.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON fulfillment_channel_fulfillment_record_tenant_resolutions,fulfillment_channel_package_pages TO channel_record_target_writer;
        GRANT SELECT ON event_store_events TO channel_record_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO channel_record_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO channel_record_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO channel_record_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO channel_record_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Fulfillment's own channel record subscription from its handler
// set; the runner reads its source from a separate schema here so the native side
// can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = fulfillment.createServices(createProjectionAwarePool(target), {});
  const sets = fulfillment.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("fulfillment", target, source, {
    subscriptionName: "fulfillment." + identity,
    handlerKind: "projection",
    sourceContextName: "fulfillment",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["fulfillment."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("fulfillment", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = (fulfillment.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "fulfillment",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...fulfillment, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the channel record lease");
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
    [key, identity],
  );
  return rows[0];
}
// Every column as the server's JSON text, so numeric scale, jsonb rendering
// and timestamptz normalization are the stored ones.
async function pages(db: PgQueryable) {
  const tables = [
    ["fulfillment_channel_fulfillment_record_tenant_resolutions", "channel_fulfillment_record_id"],
    ["fulfillment_channel_package_pages", "package_id"],
  ] as const;
  const rows: string[] = [];
  for (const [table, id] of tables)
    rows.push(
      ...(
        await db.query(`SELECT p.${id} || ' ' || to_jsonb(p)::text AS page FROM ${table} p ORDER BY p.${id}`)
      ).rows.map((row) => String(row.page)),
    );
  return rows;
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
      [identity],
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
  const dir = await mkdtemp(join(tmpdir(), "channel-record-runner-"));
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
        if (!(await done)) throw new Error("channel record runner exited without receipt");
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
  "replays stored channel record and package facts natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing channel record fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      type AppendOptions = { tenant?: string };
      const contextFor = ({ tenant = "tnt_channel_record_fixture" }: AppendOptions) =>
        ({
          tenantId: tenant,
          audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
        }) as EventStoreContext;
      const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
      async function appendTo(
        streamId: string,
        type: string,
        payload: Record<string, unknown>,
        options: AppendOptions = {},
      ) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: contextFor(options),
          events: [{ eventType: type, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const at = "2026-12-01T00:00:00.000Z";
      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00.000Z`;
      const recordStream = (id: string) => "fulfillment.channel-fulfillment-record-" + id;
      const packageStream = (id: string) => "fulfillment.channel-package-" + id;
      // A record as its created fact stores it, address and buyer facts included.
      const record = (id: string, data: Record<string, unknown> = {}) => ({
        channelFulfillmentRecordId: id,
        sellerAccountId: "acc_fixture",
        createdAt: at,
        status: "active",
        providerKey: "tcgplayer",
        connectionId: "conn_1",
        externalOrderReference: "order-" + id,
        orderedAt: "2026-11-30T00:00:00.000Z",
        shipTo: { name: "Example Buyer" },
        exceptions: [],
        packagePlan: { packageCount: 1, packages: [{ packageId: "pkg_" + id }] },
        lines: [
          {
            saleKey: "sale_1",
            inventoryItemId: "inv_1",
            storageLocationId: null,
            catalogItemId: "cat_1",
            productId: "cat_1::d1:o1",
            quantity: 2,
            title: "not projected",
          },
          { saleKey: "sale_2", quantity: 1 },
        ],
        ...data,
      });
      const created = (id: string, data: Record<string, unknown> = {}, options: AppendOptions = {}) =>
        appendTo(recordStream(id), "fulfillment.channel-fulfillment-record.created", record(id, data), options);
      const quarantined = (id: string, data: Record<string, unknown> = {}) =>
        appendTo(recordStream(id), "fulfillment.channel-fulfillment-record.quarantined", {
          channelFulfillmentRecordId: id,
          quarantinedAt: day(2),
          ...data,
        });
      // A snapshot too large for one fact: its header names the parts beside it.
      const createdInParts = async (id: string, bytes: Buffer, digest = sha256(bytes)) => {
        const middle = Math.floor(bytes.length / 2);
        const facts = await store.appendToStream({
          streamId: recordStream(id),
          expectedVersion: "any",
          context: contextFor({}),
          events: [
            {
              eventType: "fulfillment.channel-fulfillment-record.created",
              payload: {
                channelFulfillmentRecordId: id,
                sellerAccountId: "acc_fixture",
                createdAt: at,
                partCount: 2,
                snapshotSha256: digest,
              },
            },
            ...[bytes.subarray(0, middle), bytes.subarray(middle)].map((part) => ({
              eventType: "fulfillment.channel-fulfillment-record.snapshot-part",
              payload: { bytes: part.toString("base64") },
            })),
          ],
        });
        return Number(facts[0]!.globalPosition);
      };
      const line = (id: string, packedQuantity: unknown = 1) => ({ lineId: id, quantity: 1, packedQuantity });
      const packed = (id: string, version: unknown, data: Record<string, unknown> = {}, streamId = packageStream(id)) =>
        appendTo(streamId, "fulfillment.channel-package.packed", {
          packageId: id,
          batchId: "batch_1",
          purchaseRecordId: "cfr_a",
          sellerAccountId: "acc_fixture",
          packageVersion: version,
          mode: "all",
          members: [
            { recordId: "cfr_a", externalOrderReference: "order-a", lines: [line("line_1"), line("line_2", 0.5)] },
            { recordId: "cfr_b", externalOrderReference: "order-b", lines: [line("line_3")] },
          ],
          occurredAt: at,
          ...data,
        });
      const dispatched = (id: string, version: number, data: Record<string, unknown> = {}) =>
        appendTo(packageStream(id), "fulfillment.channel-package.dispatched", {
          packageId: id,
          batchId: "batch_1",
          labelReference: "lbl_1",
          trackingIdentifier: "9400",
          packageVersion: version,
          members: [
            { recordId: "cfr_a", kind: "tracking", attemptKey: "try_1:a", state: "pending" },
            { recordId: "cfr_b", kind: "tracking", attemptKey: "try_1:b", state: "not-sent", reason: "no-carrier" },
          ],
          occurredAt: day(3),
          ...data,
        });
      const recorded = (id: string, version: number, data: Record<string, unknown> = {}) =>
        appendTo(packageStream(id), "fulfillment.channel-package.write-back-recorded", {
          packageId: id,
          recordId: "cfr_a",
          labelReference: "lbl_1",
          attemptKey: "try_1:a",
          state: "rejected",
          packageVersion: version,
          occurredAt: day(4),
          ...data,
        });
      const retryQueued = (id: string, version: number) =>
        appendTo(packageStream(id), "fulfillment.channel-package.write-back-retry-queued", {
          packageId: id,
          recordId: "cfr_a",
          labelReference: "lbl_1",
          attemptKey: "try_2:a",
          kind: "tracking",
          packageVersion: version,
          occurredAt: day(5),
        });
      const ts = (db = inc, c = otherControl, owner = "channel-record-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "channel-record-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await pages(native)).toEqual(await pages(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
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
      const page = async (id: string) => {
        const row = (await pages(native)).find((p) => p.startsWith(id + " "));
        return row === undefined ? undefined : (JSON.parse(row.slice(id.length + 1)) as Record<string, unknown>);
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A whole snapshot, one in two parts, and one whose parts do not match
        // their digest.
        await created("cfr_a");
        await createdInParts("cfr_b", Buffer.from(JSON.stringify(record("cfr_b", { note: "Pok\u00e9mon \u6d77" }))));
        await createdInParts("cfr_c", Buffer.from(JSON.stringify(record("cfr_c"))), "0".repeat(64));
        // A seller the fact was not stored for, and a record that is not
        // active, keep their authority without a pick summary.
        await created("cfr_d", { sellerAccountId: "acc_other" });
        await created("cfr_e", { status: "cancelled" });
        // A plan of two packages, or one with exceptions, names no package.
        await created("cfr_f", {
          packagePlan: { packageCount: 2, packages: [{ packageId: "p1" }, { packageId: "p2" }] },
        });
        await created("cfr_g", { exceptions: [{ code: "address" }] });
        // Quarantined after and before its creation, and twice.
        await created("cfr_h");
        await quarantined("cfr_h");
        await quarantined("cfr_i");
        await created("cfr_i");
        await quarantined("cfr_i", { quarantinedAt: day(3) });
        // The same record under another tenant quarantines the first.
        await created("cfr_j");
        await created("cfr_j", { createdAt: day(4) }, { tenant: "tnt_other" });
        // The same record again keeps its summary and moves its time.
        await created("cfr_k");
        await created("cfr_k", { createdAt: day(5), providerKey: "ebay" });
        // A package through its lines, its dispatch and its write-backs.
        await packed("pkg_a", 1, { mode: "lines" });
        await packed("pkg_a", 2, { occurredAt: day(2) });
        await dispatched("pkg_a", 3, { publicTrackingUrl: "https://track.example/9400" });
        await recorded("pkg_a", 4, { reason: "refused", operationId: "op_1" });
        await retryQueued("pkg_a", 5);
        await recorded("pkg_a", 6, { attemptKey: "try_2:a", state: "applied", occurredAt: day(6) });
        // The version guards: a repeated pack, a dispatch past the next
        // version and one for an unknown package are passed over.
        await packed("pkg_b", 2, { mode: "lines", members: [] });
        await packed("pkg_b", 2);
        await dispatched("pkg_b", 5);
        await dispatched("pkg_none", 2);
        // A fact outside the prefix and another type are passed over.
        await packed("pkg_z", 1, {}, "fulfillments.channel-package-pkg_z");
        await appendTo(recordStream("cfr_a"), "fulfillment.channel-fulfillment-record.label-attached", { at });
        note("a", await probe());
        await ts();
        await parity();
        for (const id of ["cfr_a", "cfr_b"]) {
          expect(await page(id)).toMatchObject({
            tenant_id: "tnt_channel_record_fixture",
            seller_account_id: "acc_fixture",
            status: "resolved",
            reason_code: "authoritative-history",
          });
          const summary = (await page(id))!.pick_summary as Record<string, unknown>;
          expect(summary).toMatchObject({
            recordId: id,
            packageId: "pkg_" + id,
            externalOrderReference: "order-" + id,
          });
          expect(summary.lines).toEqual([
            {
              saleKey: "sale_1",
              inventoryItemId: "inv_1",
              storageLocationId: null,
              catalogItemId: "cat_1",
              productId: "cat_1::d1:o1",
              quantity: 2,
            },
            expect.objectContaining({ saleKey: "sale_2", inventoryItemId: null, quantity: 1 }),
          ]);
          expect(JSON.stringify(summary)).not.toContain("Example Buyer");
        }
        for (const id of ["cfr_c", "cfr_d", "cfr_e"])
          expect(await page(id)).toMatchObject({ status: "resolved", pick_summary: null });
        for (const id of ["cfr_f", "cfr_g"])
          expect((await page(id))!.pick_summary).toMatchObject({ recordId: id, packageId: null });
        for (const id of ["cfr_h", "cfr_i", "cfr_j"])
          expect(await page(id)).toMatchObject({ status: "quarantined", reason_code: "projection-identity-mismatch" });
        expect(await page("cfr_i")).toMatchObject({ tenant_id: null, pick_summary: null });
        expect((await page("cfr_k"))!.pick_summary).toMatchObject({ providerKey: "tcgplayer" });
        expect(await page("pkg_a")).toMatchObject({
          tenant_id: "tnt_channel_record_fixture",
          package_version: 6,
          packing: "packed",
          label_reference: "lbl_1",
          tracking_identifier: "9400",
          public_tracking_url: "https://track.example/9400",
          members: [
            {
              recordId: "cfr_a",
              packedQuantityByLine: { line_1: 1, line_2: 0.5 },
              writeBacks: [
                { attemptKey: "try_1:a", state: "rejected", reason: "refused", operationId: "op_1", at: day(4) },
                { attemptKey: "try_2:a", state: "applied", at: day(6) },
              ],
            },
            { recordId: "cfr_b", writeBacks: [{ attemptKey: "try_1:b", state: "not-sent", reason: "no-carrier" }] },
          ],
        });
        expect(await page("pkg_b")).toMatchObject({ package_version: 2, packing: "packing", members: [] });
        for (const id of ["pkg_none", "pkg_z"]) expect(await page(id)).toBeUndefined();
        console.info("a: record authority, pick summaries, package lifecycle, version guards and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await dispatched("pkg_b", 3);
        await created("cfr_l");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "channel-record-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "channel-record-incumbent" });
        await quarantined("cfr_l");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "channel-record-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows and settle revision 1, as the incumbent's own sync does on its
        // target. A stray row on each side shows that nothing is truncated, and
        // the replay writes the summary a failed repair left open.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO fulfillment_channel_package_pages (package_id,batch_id,purchase_record_id,tenant_id,seller_account_id,package_version,packing,updated_at) VALUES ('stray','b','p','t','a',1,'packing','2026-12-01T00:00:00Z')",
          );
          await db.query(
            `UPDATE fulfillment_channel_fulfillment_record_tenant_resolutions SET pick_summary='{"repairFailedAt":"2026-12-02"}' WHERE channel_fulfillment_record_id='cfr_a'`,
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "channel-record-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await page("stray")).toMatchObject({ batch_id: "b" });
        expect((await page("cfr_a"))!.pick_summary).toMatchObject({ recordId: "cfr_a" });
        expect(await page("pkg_a")).toMatchObject({ package_version: 6 });
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: a replay over kept rows settles revision 1 with the incumbent's rows");

        // An operator's rebuild replays even a current group over its rows.
        const kept = await pages(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pages(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL rejects a missing id or member, a time or version that is
        // not one, and a snapshot whose bytes match but are not JSON. The
        // incumbent's own handler throws where a packed member has no lines.
        // Each quarantines its stream on both sides, and later facts on it are
        // deferred while another stream moves.
        await created("cfr_q1", { channelFulfillmentRecordId: undefined });
        await created("cfr_q2", { createdAt: "soon" });
        await quarantined("cfr_q2");
        await quarantined("cfr_q3", { quarantinedAt: null });
        await createdInParts("cfr_q4", Buffer.from("not a snapshot"));
        await created("cfr_q5", { packagePlan: { packageCount: 1, packages: {} } });
        await packed("pkg_q1", "one");
        await packed("pkg_q2", 1.5);
        await packed("pkg_q3", 1, { batchId: undefined });
        await packed("pkg_q4", 1, { members: undefined });
        await packed("pkg_q5", 1, { members: [{ recordId: "cfr_a" }] });
        await packed("pkg_q6", 1, { members: [{ recordId: "cfr_a", lines: [null] }] });
        await packed("pkg_q7", 1);
        await dispatched("pkg_q7", 2, { members: "none" });
        await recorded("pkg_q7", 3);
        await packed("pkg_c", 1);
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        for (const [label, id] of [
          ["d-retry", "pkg_q1"],
          ["d-retry-throw", "pkg_q4"],
        ] as const) {
          note(label, await probe({ retry: packageStream(id) }));
          const retried = await leased(otherControl, "channel-record-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(packageStream(id), ctx),
          );
          note(label + "-incumbent", String(retried.state));
        }
        note("d-retry-none", await probe({ retry: packageStream("none_blocked") }));
        await parity();
        console.info("d: PostgreSQL rejections and handler throws quarantine the same streams; retries match");

        // Binds this port does not build stall the native group without
        // writing: an array and an object where the incumbent binds text, and
        // an array naming a packed line. The incumbent applies each on handback.
        const stalls: [string, string, () => Promise<number>][] = [
          ["c", "cfr_s1", () => created("cfr_s1", { sellerAccountId: ["acc", "b,c"] })],
          ["o", "pkg_s2", () => packed("pkg_s2", 1, { batchId: { code: "r" } })],
          [
            "r",
            "pkg_s3",
            () =>
              packed("pkg_s3", 1, { members: [{ recordId: "cfr_a", lines: [{ ...line("x"), lineId: ["x", 1] }] }] }),
          ],
        ];
        const stalledAt: Record<string, number> = {};
        for (const [label, id, append] of stalls) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const position = await append();
          stalledAt[label] = position;
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(position - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(position), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the page unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await page(id)).toBeUndefined();
          note(label + "-incumbent", String((await ts(native, control, "channel-record-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await page("cfr_s1")).toMatchObject({ seller_account_id: '{"acc","b,c"}', pick_summary: null });
        expect(await page("pkg_s2")).toMatchObject({ batch_id: '{"code":"r"}' });
        expect(await page("pkg_s3")).toMatchObject({ members: [{ packedQuantityByLine: { "x,1": 1 } }] });
        console.info("c, o, r: unported binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild. Nothing is
        // truncated, so the rows the incumbent wrote stay on both sides.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const held = await pages(native);
        note("e-steps", await recoverUntilSettled(probe));
        // The native replay stops at the first unported fact, not at the
        // blocked streams: its ledger and checkpoint show where.
        const atC = (await ledger(native)).find((r) => Number(r.global_position) === stalledAt.c);
        note("e-native-c", atC ? String(atC.status) : "none");
        note("e-native-checkpoint", String(Number((await checkpoint(native))?.pos ?? Number.NaN) - stalledAt.c!));
        let incumbentRebuild = "completed";
        await leased(otherControl, "channel-record-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify([await generation(native), await generation(inc)]));
        expect(await pages(native)).toEqual(held);
        expect(await pages(inc)).toEqual(held);
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: replay with blocked streams and unported facts");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  "a=applied 32 26",
  "b-incumbent=2",
  "b-native=applied 35 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 35 0",
  "g-steps=reset,completed",
  "g-after=applied 35 0",
  "d=applied 53 16",
  'd-blocked=[["fulfillment.channel-fulfillment-record-cfr_q1",0],["fulfillment.channel-fulfillment-record-cfr_q2",1],["fulfillment.channel-fulfillment-record-cfr_q3",0],["fulfillment.channel-fulfillment-record-cfr_q4",0],["fulfillment.channel-fulfillment-record-cfr_q5",0],["fulfillment.channel-package-pkg_q1",0],["fulfillment.channel-package-pkg_q2",0],["fulfillment.channel-package-pkg_q3",0],["fulfillment.channel-package-pkg_q4",0],["fulfillment.channel-package-pkg_q5",0],["fulfillment.channel-package-pkg_q6",0],["fulfillment.channel-package-pkg_q7",1]]',
  "d-retry=still blocked",
  "d-retry-incumbent=still-blocked",
  "d-retry-throw=still blocked",
  "d-retry-throw-incumbent=still-blocked",
  "d-retry-none=already resolved",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 54 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 55 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 56 0",
  "e-steps=reset,recovery database error",
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'fulfillment.fulfillment-channel-record-projection' cannot complete rebuild with blocked streams.",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
];
