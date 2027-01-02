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
import { module as inventory } from "../../../index";
import { inventoryTurnaroundSchemaSql } from "./schema";

const name = "turnaround_runner_parity";
const identity = "inventory-turnaround-projection";
const key = identity + ":inventory:v1";
const leaseName = "projection-group:inventory." + identity;
const eventTypes = [
  "inventory.external-channel-sale.recorded",
  "inventory.item.adjusted",
  "inventory.item.created",
  "inventory.receipt.cost-corrected",
];
const roles = ["turnaround_source_reader", "turnaround_target_writer", "turnaround_lease_writer"] as const;
const schemas = [
  "turnaround_events",
  "turnaround_native",
  "turnaround_control",
  "turnaround_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.INVENTORY_TURNAROUND_RUNNER_URL,
    marker = process.env.INVENTORY_TURNAROUND_RUNNER_MARKER,
    binary = process.env.INVENTORY_TURNAROUND_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_TURNAROUND_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/turnaround_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/turnaround_runner_parity$/u.test(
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
    throw new Error("invalid turnaround runner fixture");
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
          [name, "turnaround-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc])
    await target.query(composeModuleSchemaSql({ schemaSql: inventoryTurnaroundSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO turnaround_source_reader",
  );
  // A pass only inserts (ON CONFLICT DO NOTHING) and the reset truncates; no row
  // of the read model is updated or deleted. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,TRUNCATE ON inventory_turnaround_items,inventory_turnaround_sales,inventory_turnaround_receipt_entries TO turnaround_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO turnaround_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO turnaround_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO turnaround_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO turnaround_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Inventory's own handler set into a local subscription; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = inventory.createServices(createProjectionAwarePool(target), {});
  const sets = inventory.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("inventory", target, source, {
    subscriptionName: "inventory." + identity,
    handlerKind: "projection",
    sourceContextName: "inventory",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["inventory."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("inventory", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = inventory.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "inventory",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...inventory, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the turnaround lease");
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
    [key, identity],
  );
  return rows[0];
}
// All three tables, amounts and timestamps as the server renders them.
async function rows(db: PgQueryable) {
  return {
    items: (await db.query("SELECT item_id,account_id FROM inventory_turnaround_items ORDER BY item_id")).rows,
    sales: (
      await db.query(
        `SELECT event_id,account_id,item_id,currency_code,gross_cents::text AS gross_cents,applied_quantity,refused_quantity,
          fee_cents::text AS fee_cents,sold_at::text AS sold_at,recorded_at::text AS recorded_at
          FROM inventory_turnaround_sales ORDER BY event_id`,
      )
    ).rows,
    receipts: (
      await db.query(
        `SELECT entry_id,receipt_id,corrects_entry_id,item_id,quantity,cost_status,currency_code,total_cents::text AS total_cents,
          occurred_at::text AS occurred_at,occurrence_source,recorded_at::text AS recorded_at
          FROM inventory_turnaround_receipt_entries ORDER BY entry_id`,
      )
    ).rows,
  };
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
  const dir = await mkdtemp(join(tmpdir(), "turnaround-runner-"));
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
        if (!(await done)) throw new Error("turnaround runner exited without receipt");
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
  "replays stored turnaround facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing turnaround fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_turnaround_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const stream = (id: string) => "inventory.item-" + id;
      const omit = (payload: JsonObject, names: readonly string[]) =>
        Object.fromEntries(Object.entries(payload).filter(([k]) => !names.includes(k))) as JsonObject;
      const receipt = (extra: JsonObject = {}): JsonObject => ({
        quantity: 2,
        status: "actual",
        currencyCode: "USD",
        totalCents: "500",
        ...extra,
      });
      const created = (id: string, extra: JsonObject = {}, on = stream(id)) =>
        appendTo(on, "inventory.item.created", { itemId: id, accountId: "acc_seller", ...extra });
      const adjusted = (id: string, extra: JsonObject = {}) =>
        appendTo(stream(id), "inventory.item.adjusted", { itemId: id, ...extra });
      const corrected = (id: string, extra: JsonObject = {}, without: readonly string[] = []) =>
        appendTo(
          stream(id),
          "inventory.receipt.cost-corrected",
          omit(
            {
              itemId: id,
              receiptId: "rcp_" + id,
              correctsEntryId: "rcp_" + id,
              reason: "typo",
              receipt: receipt({ totalCents: "450" }),
              ...extra,
            },
            without,
          ),
        );
      const sold = (id: string, extra: JsonObject = {}, without: readonly string[] = []) =>
        appendTo(
          stream(id),
          "inventory.external-channel-sale.recorded",
          omit(
            {
              accountId: "acc_seller",
              inventoryItemId: id,
              currencyCode: "USD",
              unitPriceAmount: "2.50",
              channelFeeAmount: "0.3",
              soldAt: "2026-11-29T00:00:00.000Z",
              result: { appliedQuantity: 3, refusedQuantity: 1 },
              ...extra,
            },
            without,
          ),
        );
      const ts = (db = inc, c = otherControl, owner = "turnaround-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "turnaround-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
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

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A creation with a numeric account, a receipt and an offset
        // acquisition time; a creation without a receipt; one with a zero
        // receipt and an occurrence that is not "occurred"; an adjustment
        // whose receipt has a null currency and a numeric total; adjustments
        // without a positive receipt (absent, null and false quantities); a
        // cost correction; a sale; a sale without amounts whose string applied
        // quantity is never given to BigInt; a sale whose gross exceeds 2^53;
        // and a re-creation the item insert leaves alone.
        await created("itm_a", {
          accountId: 42,
          receipt: receipt(),
          acquisitionOccurrence: {
            kind: "occurred",
            occurredAt: "2026-11-01T00:00:00.123456+05:30",
            source: "seller-supplied",
          },
        });
        await created("itm_b");
        await created("itm_c", { receipt: receipt({ quantity: 0 }), acquisitionOccurrence: { kind: "recorded" } });
        await adjusted("itm_a", {
          receipt: receipt({ quantity: 1, status: "estimated", currencyCode: null, totalCents: 1.5e3 }),
          acquisitionOccurrence: { kind: "occurred", occurredAt: "2026-11-02T00:00:00Z", source: "import-supplied" },
        });
        await adjusted("itm_b");
        await adjusted("itm_b", { receipt: receipt({ quantity: null }) });
        await adjusted("itm_b", { receipt: receipt({ quantity: false }) });
        await corrected("itm_a");
        await sold("itm_a");
        await sold("itm_b", { result: { appliedQuantity: "2", refusedQuantity: 0 } }, [
          "unitPriceAmount",
          "channelFeeAmount",
          "currencyCode",
          "soldAt",
        ]);
        await sold("itm_big", {
          unitPriceAmount: " 9999999999.99\n",
          result: { appliedQuantity: 2147483647, refusedQuantity: 0 },
        });
        await created("itm_a", {
          accountId: "acc_other",
          receipt: receipt({ quantity: 1, status: "unknown", totalCents: null }),
        });
        // A card whose details were corrected is a new item with the receipt
        // of the one it was before, which counts once. Where it does not name
        // the entry it goes on from, neither side looks at the receipt, so a
        // null one stops nothing. Where it does, its entry has that receipt
        // and no time of its own.
        await created("itm_a2", { correctedFromItemId: "itm_a", receipt: receipt() });
        await created("itm_b2", { correctedFromItemId: null, receipt: null });
        const occurred = { kind: "occurred", occurredAt: "2026-11-03T00:00:00Z", source: "seller-supplied" };
        const goesOn = { correctedFromItemId: "itm_a", correctedFromReceipt: { receiptId: "rcp_a", entryId: "ent_a" } };
        await created("itm_a3", { ...goesOn, receipt: receipt({ quantity: 1 }), acquisitionOccurrence: occurred });
        await created("itm_a4", { ...goesOn, receipt: receipt({ quantity: 0 }), acquisitionOccurrence: occurred });
        // The same type off the inventory. prefix, and another type on an
        // item stream, are read by neither side.
        await created("itm_x", {}, "catalog.item-itm_x");
        await appendTo(stream("itm_a"), "inventory.item.archived", { itemId: "itm_a" });
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(a.items).toContainEqual({ item_id: "itm_a", account_id: "42" });
        expect(a.items.map((r) => r.item_id)).not.toContain("itm_x");
        expect(a.sales.find((r) => r.item_id === "itm_a")).toMatchObject({ gross_cents: "750", fee_cents: "30" });
        expect(a.sales.find((r) => r.item_id === "itm_big")).toMatchObject({
          gross_cents: (999999999999n * 2147483647n).toString(),
        });
        expect(a.sales.find((r) => r.item_id === "itm_b")).toMatchObject({ gross_cents: null, applied_quantity: 2 });
        expect(a.receipts.filter((r) => r.item_id === "itm_a").map((r) => r.occurrence_source)).toEqual(
          expect.arrayContaining(["seller-supplied", "import-supplied", null]),
        );
        expect(a.receipts.some((r) => r.item_id === "itm_b" || r.item_id === "itm_c")).toBe(false);
        expect(a.items.map((r) => r.item_id)).toEqual(expect.arrayContaining(["itm_a2", "itm_b2"]));
        expect(a.receipts.some((r) => ["itm_a2", "itm_b2", "itm_a4"].includes(String(r.item_id)))).toBe(false);
        expect(a.receipts.filter((r) => r.item_id === "itm_a3")).toMatchObject([
          { receipt_id: "rcp_a", corrects_entry_id: "ent_a", quantity: 1, occurred_at: null, occurrence_source: null },
        ]);
        console.info("a: items, receipts, corrections, sales, exact gross, prefix and type filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await sold("itm_c");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "turnaround-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "turnaround-incumbent" });
        await adjusted("itm_c", { receipt: receipt({ quantity: 3 }) });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "turnaround-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. Stray rows on each side show the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query("INSERT INTO inventory_turnaround_items VALUES ('itm_stray','acc_stray')");
          await db.query(
            "INSERT INTO inventory_turnaround_sales VALUES ('evt_stray','acc_stray','itm_stray',NULL,NULL,1,0,NULL,NULL,now())",
          );
          await db.query(
            "INSERT INTO inventory_turnaround_receipt_entries VALUES ('evt_stray','evt_stray',NULL,'itm_stray',1,'unknown',NULL,NULL,NULL,NULL,now())",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "turnaround-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        const f = await rows(native);
        expect(f.items.map((r) => r.item_id)).not.toContain("itm_stray");
        expect(f.sales.map((r) => r.event_id)).not.toContain("evt_stray");
        expect(f.receipts.map((r) => r.entry_id)).not.toContain("evt_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const rebuilt = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(rebuilt);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE turnaround_dependent (sale text REFERENCES inventory_turnaround_sales (event_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(rebuilt);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE turnaround_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // Facts the incumbent's handler throws on (an amount moneyToCents
        // refuses, a missing sale result, a fractional applied quantity given
        // to BigInt, a correction without a receipt, a null receipt, a null
        // receipt to go on from) and facts
        // PostgreSQL refuses on both sides (a boolean quantity, a lowercase
        // currency, an applied quantity beyond integer range) quarantine their
        // streams, deferring a stream's later facts, while another stream
        // keeps moving.
        await sold("itm_d", { unitPriceAmount: "2.555" });
        await sold("itm_d");
        await sold("itm_e", {}, ["result"]);
        await sold("itm_f", { result: { appliedQuantity: 1.5, refusedQuantity: 0 } });
        await corrected("itm_g", {}, ["receipt"]);
        await created("itm_h", { receipt: null });
        await adjusted("itm_i", { receipt: receipt({ quantity: true }) });
        await sold("itm_j", { currencyCode: "usd" });
        await sold("itm_k", { unitPriceAmount: "1", result: { appliedQuantity: 3000000000, refusedQuantity: 0 } });
        // An item bind the port does not build, then a null receipt: the
        // incumbent writes the item, throws on the receipt and rolls back.
        await created("itm_l", { itemId: ["itm_1"], receipt: null });
        await created("itm_m", { correctedFromItemId: "itm_a", correctedFromReceipt: null, receipt: receipt() });
        await sold("itm_ok");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("itm_e") }));
        note("d-retry-none", await probe({ retry: stream("itm_none_blocked") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "turnaround-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(stream("itm_e"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: handler throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An array member (a PostgreSQL array literal) and an object member
        // (its JSON.stringify text) bound directly, a string applied quantity
        // given to BigInt and a string receipt quantity compared with 0: the
        // incumbent writes each; the native runner stalls the group without
        // writing, and the incumbent applies each on handback.
        type Rows = Awaited<ReturnType<typeof rows>>;
        for (const [label, write, check] of [
          [
            "c",
            () => created("itm_c2", { itemId: ["itm_1"] }),
            (r: Rows) => r.items.find((i) => i.item_id === '{"itm_1"}')?.account_id,
          ],
          [
            "o",
            () => sold("itm_o", { accountId: { id: "x" } }),
            (r: Rows) => r.sales.find((s) => s.item_id === "itm_o")?.account_id,
          ],
          [
            "q",
            () => sold("itm_q", { unitPriceAmount: "1.00", result: { appliedQuantity: "3", refusedQuantity: 0 } }),
            (r: Rows) => r.sales.find((s) => s.item_id === "itm_q")?.gross_cents,
          ],
          [
            "r",
            () => adjusted("itm_r", { receipt: receipt({ quantity: "2" }) }),
            (r: Rows) => r.receipts.find((e) => e.item_id === "itm_r")?.quantity,
          ],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const before = await rows(native);
          const at = await write();
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and writes nothing.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await rows(native)).toEqual(before);
          note(label + "-incumbent", String((await ts(native, control, "turnaround-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          note(label + "-stored", String(check(await rows(native))));
        }
        console.info("c, o, q, r: binds and coercions the port does not build stall it; the incumbent applies them");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild. The
        // native replay stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "turnaround-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        const incumbentRows = await rows(inc);
        expect(await rows(native)).toEqual({
          items: incumbentRows.items.filter((r) => r.item_id !== '{"itm_1"}'),
          sales: incumbentRows.sales.filter((r) => !["itm_o", "itm_q"].includes(String(r.item_id))),
          receipts: incumbentRows.receipts.filter((r) => r.item_id !== "itm_r"),
        });
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The off-prefix creation and the unsubscribed type are the facts neither side reads.
        "a=applied 18 16",
        "b-incumbent=1",
        "b-native=applied 20 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 20 0",
        "g-steps=reset,completed",
        "g-after=applied 20 0",
        "h-rebuild=recovery stalled",
        "d=applied 32 12",
        'd-blocked=[["inventory.item-itm_d",1],["inventory.item-itm_e",0],["inventory.item-itm_f",0],["inventory.item-itm_g",0],["inventory.item-itm_h",0],["inventory.item-itm_i",0],["inventory.item-itm_j",0],["inventory.item-itm_k",0],["inventory.item-itm_l",0],["inventory.item-itm_m",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        expect.stringMatching(/^d-retry-incumbent=\{.*"state":"still-blocked","inspectedEvents":1,"appliedEvents":0,/u),
        // A stalled fact fails the pass; nothing past it commits.
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 33 0",
        "c-stored=acc_seller",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 34 0",
        'o-stored={"id":"x"}',
        "q-native=page refused",
        "q-incumbent=1",
        "q-resume=applied 35 0",
        "q-stored=300",
        "r-native=page refused",
        "r-incumbent=1",
        "r-resume=applied 36 0",
        "r-stored=2",
        // The native replay stalls at the stored array fact (a refused page).
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'inventory.inventory-turnaround-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);
