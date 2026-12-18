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
import { inventoryRecoveredItemSchemaSql } from "./schema";

const name = "recovered_item_runner_parity";
const identity = "inventory-recovered-item-projection";
const key = identity + ":inventory:v1";
const leaseName = "projection-group:inventory." + identity;
// The incumbent's handler order.
const handlerOrder = [
  "created",
  "identified",
  "inspection-completed",
  "authenticity-review-required",
  "authenticity-review-completed",
  "disposition-authority-recorded",
  "disposition-decided",
  "sellable",
  "transferred",
  "disposed",
  "value-reported",
  "source-corrected",
  "merged",
].map((suffix) => "inventory.recovered-item." + suffix + ".v1");
const roles = ["recovered_source_reader", "recovered_target_writer", "recovered_lease_writer"] as const;
const schemas = [
  "recovered_events",
  "recovered_native",
  "recovered_control",
  "recovered_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.INVENTORY_RECOVERED_ITEM_RUNNER_URL,
    marker = process.env.INVENTORY_RECOVERED_ITEM_RUNNER_MARKER,
    binary = process.env.INVENTORY_RECOVERED_ITEM_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_RECOVERED_ITEM_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/recovered_item_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/recovered_item_runner_parity$/u.test(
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
    throw new Error("invalid recovered item runner fixture");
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
          [name, "recovered-item-runner-parity:" + marker, roles, major],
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
    await target.query(composeModuleSchemaSql({ schemaSql: inventoryRecoveredItemSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO recovered_source_reader",
  );
  // A pass inserts and updates and the reset truncates; no row of the read model is deleted.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON inventory_recovered_items,inventory_recovered_item_audit,inventory_recovered_item_values TO recovered_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO recovered_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO recovered_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO recovered_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO recovered_lease_writer",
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
  expect(Object.keys(set.handlers)).toEqual(handlerOrder);
  // The worker's local subscription defaults the prefix to the context's own.
  expect([...(set.eventTypes ?? [])].sort()).toEqual([...handlerOrder].sort());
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
  if (!result.acquired) throw new Error("incumbent could not acquire the recovered item lease");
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
// Timestamps as the server renders them and jsonb as stored text.
async function items(db: PgQueryable) {
  return (
    await db.query(
      `SELECT recovered_item_id,return_shipment_id,remedy_id,custody_location_id,custody_identifier,
        evidence_references::text AS evidence_references,status,catalog_item_id,product_id,
        selected_options::text AS selected_options,condition_grade,authenticity_review_required,authenticity_outcome,
        disposition_authority::text AS disposition_authority,disposition,target_account_id,storage_location_id,
        sellable_at::text AS sellable_at,merged_into_recovered_item_id,received_at::text AS received_at,
        updated_at::text AS updated_at,last_stream_version FROM inventory_recovered_items ORDER BY recovered_item_id`,
    )
  ).rows;
}
async function audits(db: PgQueryable) {
  return (
    await db.query(
      `SELECT event_id,recovered_item_id,action,actor_user_id,evidence_references::text AS evidence_references,
        payload::text AS payload,occurred_at::text AS occurred_at,stream_version
        FROM inventory_recovered_item_audit ORDER BY event_id`,
    )
  ).rows;
}
async function values(db: PgQueryable) {
  return (
    await db.query(
      `SELECT recovery_id,recovered_item_id,remedy_id,recovery_type,gross_amount::text AS gross_amount,
        cost_amount::text AS cost_amount,currency_code,policy_version,evidence_references::text AS evidence_references,
        recorded_at::text AS recorded_at FROM inventory_recovered_item_values ORDER BY recovery_id`,
    )
  ).rows;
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
  const dir = await mkdtemp(join(tmpdir(), "recovered-item-runner-"));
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
        if (!(await done)) throw new Error("recovered item runner exited without receipt");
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
  "replays stored recovered item facts natively with the incumbent's rows, audit actors, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing recovered item fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const contextFor = (actor: string) =>
        ({
          tenantId: "tnt_recovered_fixture",
          audit: { performedByUserId: actor, forAccountId: "acc_fixture" },
        }) as EventStoreContext;
      let head = 0;
      async function appendTo(streamId: string, type: string, payload: JsonObject, actor = "usr_audit") {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: contextFor(actor),
          events: [{ eventType: type, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const type = (suffix: string) => "inventory.recovered-item." + suffix + ".v1";
      const stream = (id: string) => "inventory.recovered-item-" + id;
      const append = (id: string, suffix: string, payload: JsonObject = {}, actor?: string) =>
        appendTo(stream(id), type(suffix), payload, actor);
      const created = (id: string, extra: JsonObject = {}): JsonObject => ({
        recoveredItemId: id,
        returnShipmentId: "rsh_" + id,
        remedyId: "rem_" + id,
        custodyLocationId: "loc_1",
        custodyIdentifier: "bin-" + id,
        evidenceReferences: ["ev_" + id],
        observedItemReference: "itm_" + id,
        hasDiscrepancy: false,
        receivedAt: "2026-12-01T00:00:00.000Z",
        ...extra,
      });
      const value = (id: string, recovery: string, extra: JsonObject = {}): JsonObject => ({
        recoveryId: recovery,
        recoveredItemId: id,
        remedyId: "rem_" + id,
        recoveryType: "resale",
        grossAmount: "12.50",
        costAmount: "1.25",
        currencyCode: "USD",
        policyVersion: "v1",
        evidenceReferences: ["ev_value"],
        recordedAt: "2026-12-04T00:00:00.000Z",
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "recovered-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "recovered-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await items(native)).toEqual(await items(inc));
        expect(await audits(native)).toEqual(await audits(inc));
        expect(await values(native)).toEqual(await values(inc));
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
        // A full lifecycle under distinct actors: a truthy non-boolean
        // discrepancy, mixed evidence (the audit keeps only strings), a
        // timestamp with an offset and fraction, options and an authority
        // with the number shapes JSON.stringify sends after jsonb, a null
        // and numbers bound through String, a numeric amount, a correction
        // and a merge.
        await append(
          "ri_a",
          "created",
          created("ri_a", {
            evidenceReferences: ["ev_1", 2, null, { k: "v" }, "ev_2"],
            hasDiscrepancy: "yes",
            receivedAt: "2026-12-01T00:00:00.123456+05:30",
          }),
          "usr_receiver",
        );
        await append(
          "ri_a",
          "identified",
          {
            catalogItemId: "cat_1",
            productId: "prd_1",
            selectedOptions: [{ dimensionId: "d1", optionId: "o1" }, 1e21, 'q"\u00e9\n'],
          },
          "usr_identifier",
        );
        await append("ri_a", "inspection-completed", { conditionGrade: "near-mint" });
        await append("ri_a", "authenticity-review-required");
        await append("ri_a", "authenticity-review-completed", { outcome: "authentic" });
        await append("ri_a", "disposition-authority-recorded", {
          recordedBy: "usr_x",
          limits: { max: 0.30000000000000004, big: 12345678901234567890, nested: [true, null] },
        });
        await append("ri_a", "disposition-decided", {
          disposition: "restock",
          targetAccountId: null,
          storageLocationId: "loc_2",
        });
        await append("ri_a", "sellable", { recoveredItemId: "ri_a", occurredAt: "2026-12-03T00:00:00.654321+05:30" });
        await append("ri_a", "value-reported", value("ri_a", "rcv_a", { grossAmount: 12.5, costAmount: 0 }));
        await append("ri_a", "source-corrected", { correctedReturnShipmentId: "rsh_ri_a_fixed" });
        await append("ri_a", "merged", { canonicalRecoveredItemId: "ri_b" });
        // An unobserved item awaits identification; null evidence is stored as
        // jsonb null and audited as none.
        await append("ri_b", "created", created("ri_b", { observedItemReference: null, evidenceReferences: null }));
        await append("ri_b", "transferred", { recoveredItemId: "ri_b", occurredAt: "2026-12-05T00:00:00.000Z" });
        await append("ri_b", "disposed", { recoveredItemId: "ri_b", occurredAt: "2026-12-06 00:00:00" });
        // An absent observation is not null; a falsy number is no discrepancy.
        // The authority leaves an uninspected status alone, and numbers and a
        // boolean bind through String.
        const noObservation = created("ri_c", { hasDiscrepancy: 0 });
        delete noObservation.observedItemReference;
        await append("ri_c", "created", noObservation);
        await append("ri_c", "disposition-authority-recorded", { recordedBy: "usr_y" });
        await append("ri_c", "disposition-decided", {
          disposition: "dispose",
          targetAccountId: 7,
          storageLocationId: true,
        });
        // The same item re-created on another stream at a lower version is
        // kept out by the version guard, but still audited.
        await appendTo(stream("dup"), type("created"), created("ri_a", { remedyId: "rem_older" }));
        // The stream replace removes the first prefix only, and leaves a
        // stream without it alone.
        await appendTo(stream("inventory.recovered-item-ri_z"), type("inspection-completed"), { conditionGrade: "lp" });
        await appendTo("inventory.other-ri_q", type("inspection-completed"), { conditionGrade: "hp" });
        // The same type off the inventory. prefix, and an unsubscribed type on
        // a recovered item stream, are read by neither side.
        await appendTo("catalog.recovered-item-ri_x", type("created"), created("ri_x"));
        await append("ri_a", "archived");
        note("a", await probe());
        await ts();
        await parity();
        expect((await items(native)).find((r) => r.recovered_item_id === "ri_a")).toMatchObject({
          status: "merged",
          merged_into_recovered_item_id: "ri_b",
          return_shipment_id: "rsh_ri_a_fixed",
          remedy_id: "rem_ri_a",
          last_stream_version: "11",
        });
        const actors = (await audits(native)).map((r) => [r.action, r.actor_user_id]);
        expect(actors).toContainEqual([type("created"), "usr_receiver"]);
        expect(actors).toContainEqual([type("identified"), "usr_identifier"]);
        expect(actors).toContainEqual([type("merged"), "usr_audit"]);
        console.info("a: lifecycle, actors, status, number, timestamp, stream and version-guard shapes, the filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await append("ri_c", "inspection-completed", { conditionGrade: "played" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "recovered-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "recovered-incumbent" });
        await append("ri_c", "authenticity-review-required", {}, "usr_reviewer");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "recovered-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate all three
        // tables and replay to the incumbent's rows, then settle revision 1,
        // as the incumbent's own sync does on its target. A stray row in each
        // table on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(`INSERT INTO inventory_recovered_items (recovered_item_id,return_shipment_id,remedy_id,
            custody_location_id,custody_identifier,status,received_at,updated_at)
            VALUES ('ri_stray','rsh_stray','rem_stray','loc_stray','bin_stray','quarantined',now(),now())`);
          await db.query(`INSERT INTO inventory_recovered_item_audit (event_id,recovered_item_id,action,payload,occurred_at,stream_version)
            VALUES ('evt_stray','ri_stray','stray','{}',now(),1)`);
          await db.query(`INSERT INTO inventory_recovered_item_values (recovery_id,recovered_item_id,remedy_id,recovery_type,
            gross_amount,cost_amount,currency_code,policy_version,evidence_references,recorded_at)
            VALUES ('rcv_stray','ri_stray','rem_stray','stray',0,0,'USD','v0','[]',now())`);
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "recovered-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await items(native)).map((r) => r.recovered_item_id)).not.toContain("ri_stray");
        expect((await audits(native)).map((r) => r.event_id)).not.toContain("evt_stray");
        expect((await values(native)).map((r) => r.recovery_id)).not.toContain("rcv_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const rows = [await items(native), await audits(native), await values(native)];
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect([await items(native), await audits(native), await values(native)]).toEqual(rows);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched. An unlogged
        // table may reference a logged or an unlogged owned table.
        await native.query(
          "CREATE UNLOGGED TABLE recovered_dependent (item text REFERENCES inventory_recovered_items (recovered_item_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect([await items(native), await audits(native), await values(native)]).toEqual(rows);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE recovered_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // A duplicate return shipment, an invalid timestamp, options absent
        // (JSON.stringify(undefined) binds NULL into NOT NULL jsonb), a
        // negative amount and an absent custody identifier fail in PostgreSQL
        // on both sides and quarantine their streams, rolling back the audit
        // row and deferring a stream's later facts, while another stream keeps
        // moving.
        await append("ri_d", "created", created("ri_d", { returnShipmentId: "rsh_ri_b" }));
        await append("ri_d", "inspection-completed", { conditionGrade: "nm" });
        await append("ri_e", "created", created("ri_e", { receivedAt: "not a date" }));
        await append("ri_c", "identified", { catalogItemId: "cat_2", productId: "prd_2" });
        await append("ri_h", "value-reported", value("ri_h", "rcv_h", { grossAmount: "-1" }));
        const noCustody = created("ri_g");
        delete noCustody.custodyIdentifier;
        await append("ri_g", "created", noCustody);
        await append("ri_b", "inspection-completed", { conditionGrade: "still moving" });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("ri_e") }));
        note("d-retry-none", await probe({ retry: stream("ri_none") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "recovered-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(stream("ri_e"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // An array member and an object member bound directly: node-postgres
        // binds a PostgreSQL array literal and JSON text, which the incumbent
        // writes as text; the native runner stalls the group at the first
        // without writing, and the incumbent applies both on handback.
        {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await append("ri_b", "disposition-decided", {
            disposition: ["restock"],
            targetAccountId: "acc_1",
            storageLocationId: "loc_1",
          });
          await append("ri_b", "inspection-completed", { conditionGrade: { grade: "nm" } });
          note("c-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and writes no audit row.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(
            (await audits(native)).filter((r) => r.stream_version === "5" && r.recovered_item_id === "ri_b"),
          ).toEqual([]);
          note("c-incumbent", String((await ts(native, control, "recovered-incumbent")).processed));
          note("c-resume", await probe());
          await ts();
          await parity();
          expect((await items(native)).find((r) => r.recovered_item_id === "ri_b")).toMatchObject({
            disposition: '{"restock"}',
            condition_grade: '{"grade":"nm"}',
          });
        }
        console.info("c: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the array fact in the
        // history: both truncate and replay and complete no rebuild. The native
        // replay stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "recovered-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // Only ri_b's two stalled facts are missing natively.
        const notStalled = <T extends Record<string, unknown>>(rows: T[]) =>
          rows.filter((r) => r.recovered_item_id !== "ri_b");
        expect(notStalled(await items(native))).toEqual(notStalled(await items(inc)));
        const incAudit = await audits(inc);
        const nativeAudit = await audits(native);
        expect(nativeAudit).toEqual(
          incAudit.filter((r) => !(r.recovered_item_id === "ri_b" && ["5", "6"].includes(r.stream_version as string))),
        );
        expect(incAudit.length - nativeAudit.length).toBe(2);
        expect(await values(native)).toEqual(await values(inc));
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 22 20",
        "b-incumbent=1",
        "b-native=applied 24 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 24 0",
        "g-steps=reset,completed",
        "g-after=applied 24 0",
        "h-rebuild=recovery stalled",
        "d=applied 31 7",
        'd-blocked=[["inventory.recovered-item-ri_c",0],["inventory.recovered-item-ri_d",1],["inventory.recovered-item-ri_e",0],["inventory.recovered-item-ri_g",0],["inventory.recovered-item-ri_h",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        expect.stringMatching(/^d-retry-incumbent=\{.*"state":"still-blocked","inspectedEvents":1,"appliedEvents":0,/u),
        "c-native=page refused",
        "c-incumbent=2",
        "c-resume=applied 33 0",
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'inventory.inventory-recovered-item-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);
