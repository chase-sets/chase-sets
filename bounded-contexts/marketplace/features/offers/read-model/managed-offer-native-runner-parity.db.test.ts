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
import { module as marketplace } from "../../../index";

const name = "marketplace_managed_offer_runner_parity";
const identity = "marketplace-managed-offer-projection";
const key = identity + ":marketplace:v1";
const leaseName = "projection-group:marketplace." + identity;
const eventTypes = [
  "marketplace.offer.managed-evaluated",
  "marketplace.offer.work-claimed",
  "marketplace.offer.work-progressed",
  "marketplace.offer.work-requested",
];
const roles = ["managed_offer_source_reader", "managed_offer_target_writer", "managed_offer_lease_writer"] as const;
const schemas = [
  "managed_offer_events",
  "managed_offer_native",
  "managed_offer_control",
  "managed_offer_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_MANAGED_OFFER_RUNNER_URL,
    marker = process.env.MARKETPLACE_MANAGED_OFFER_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_MANAGED_OFFER_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_MANAGED_OFFER_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_managed_offer_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_managed_offer_runner_parity$/u.test(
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
    throw new Error("invalid marketplace managed offer runner fixture");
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
          [name, "marketplace-managed-offer-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplace));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO managed_offer_source_reader",
  );
  // A pass writes the work and audit pages; the reset truncates both and
  // clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON marketplace_managed_offer_work,marketplace_managed_offer_audit TO managed_offer_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO managed_offer_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO managed_offer_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO managed_offer_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO managed_offer_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Marketplace's own managed offer subscription from its handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplace.createServices(createProjectionAwarePool(target), {});
  const sets = marketplace.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("marketplace", target, source, {
    subscriptionName: "marketplace." + identity,
    handlerKind: "projection",
    sourceContextName: "marketplace",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["marketplace."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("marketplace", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = marketplace.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...marketplace, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 2 });
  return { runner, group: group! };
}
async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the managed offer lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='marketplace' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Every column as the server's JSON text, so numeric scale, jsonb rendering
// and timestamptz normalization are the stored ones.
async function pages(db: PgQueryable) {
  const tables = [
    ["marketplace_managed_offer_work", "work_id"],
    ["marketplace_managed_offer_audit", "offer_id"],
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
  const dir = await mkdtemp(join(tmpdir(), "managed-offer-runner-"));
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
        if (!(await done)) throw new Error("managed offer runner exited without receipt");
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
  "replays stored managed offer facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing managed offer fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_managed_offer_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const at = "2026-12-01T00:00:00.000Z";
      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00.000Z`;
      // Work and offers have their own streams, as the runtime names them.
      const stream = (id: string) => "marketplace.offer-" + (id.startsWith("work_") ? "work-" : "") + id;
      const work = (type: string, id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "marketplace.offer.work-" + type, {
          workId: id,
          catalogItemId: "cat_1",
          productId: "cat_1::d1:o1",
          afterOfferId: "",
          status: "pending",
          availableAt: at,
          kind: "recovery",
          ...data,
        } as JsonObject);
      const evaluated = (id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "marketplace.offer.managed-evaluated", {
          offerId: id,
          policyId: "pol_1",
          operationId: "op_" + id,
          status: "applied",
          reason: "reference",
          evidence: { target: { amount: "4.00", percent: 80 }, basis: null },
          ...data,
        } as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "managed-offer-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "managed-offer-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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
        // Requested, claimed and completed work keeps the product it was
        // requested for.
        await work("requested", "work_a");
        await work("claimed", "work_a", { status: "claimed", availableAt: day(2), catalogItemId: "cat_2", page: null });
        await work("progressed", "work_a", { status: "completed", availableAt: day(3), kind: "reaction" });
        // A missing or null kind is a reaction, an empty one is kept, and a
        // number or boolean binds through String.
        await work("requested", "work_b", { kind: undefined });
        await work("requested", "work_c", { kind: null, status: 7, productId: true });
        await work("requested", "work_d", { kind: "", availableAt: "2026-12-02T02:00:00+02:00" });
        // Evaluations with object, null, array and string evidence.
        await evaluated("ofr_a");
        await evaluated("ofr_a", {
          policyId: "pol_2",
          status: "held",
          reason: "reference-unavailable",
          evidence: null,
        });
        await evaluated("ofr_b", { evidence: [1.5, "two", { z: 1, a: null }] });
        await evaluated("ofr_c", { evidence: "text" });
        // The version guards: the same work and offer on another stream at a
        // lower version are passed over.
        await work("claimed", "work_a", { status: "claimed" }, stream("work_other"));
        await evaluated("ofr_a", {}, stream("ofr_other"));
        // A fact outside the prefix and another type are passed over.
        await work("requested", "work_z", {}, "marketplaces.offer-work-work_z");
        await appendTo(stream("ofr_b"), "marketplace.offer.submitted", { at } as JsonObject);
        note("a", await probe());
        await ts();
        await parity();
        expect(await page("work_a")).toMatchObject({
          catalog_item_id: "cat_1",
          status: "completed",
          kind: "reaction",
          last_stream_version: 3,
        });
        expect(await page("work_b")).toMatchObject({ kind: "reaction" });
        expect(await page("work_c")).toMatchObject({ kind: "reaction", status: "7", product_id: "true" });
        expect(await page("work_d")).toMatchObject({ kind: "" });
        // The incumbent's update leaves the policy the offer was first
        // evaluated under.
        expect(await page("ofr_a")).toMatchObject({
          policy_id: "pol_1",
          status: "held",
          evidence: null,
          last_stream_version: 2,
        });
        expect(await page("ofr_b")).toMatchObject({ evidence: [1.5, "two", { z: 1, a: null }] });
        expect(await page("ofr_c")).toMatchObject({ evidence: "text" });
        expect(await page("work_z")).toBeUndefined();
        console.info("a: both statements, kind and evidence binds, version guards and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await work("claimed", "work_b", { status: "claimed", availableAt: day(7) });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "managed-offer-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "managed-offer-incumbent" });
        await evaluated("ofr_b", { status: "held" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "managed-offer-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 2, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO marketplace_managed_offer_work (work_id,catalog_item_id,product_id,status,available_at,last_stream_version) VALUES ('stray','cat_1','cat_1','pending',now(),1)",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "managed-offer-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await page("stray")).toBeUndefined();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 2 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await pages(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pages(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE UNLOGGED TABLE managed_offer_dependent (id text REFERENCES marketplace_managed_offer_work (work_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await pages(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE managed_offer_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // Only PostgreSQL rejects these statements: a missing or null member
        // of either page, missing evidence, or a time that is not a timestamp.
        // Each quarantines its stream on both sides, and later facts on it are
        // deferred while another stream moves.
        await work("requested", "work_q1", { workId: undefined });
        await work("requested", "work_q2", { availableAt: undefined });
        await work("claimed", "work_q2", { status: "claimed" });
        await work("requested", "work_q3", { availableAt: "soon" });
        await work("requested", "work_q4", { status: null });
        await work("requested", "work_q5", { availableAt: 5 });
        await evaluated("ofr_q1", { evidence: undefined });
        await evaluated("ofr_q2", { policyId: null });
        await work("requested", "work_e");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("work_q4") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "managed-offer-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("work_q4"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // Binds this port does not build stall the native group without
        // writing: an array and an object where the incumbent binds text. The
        // incumbent applies each on handback.
        const stalls: [string, string, Record<string, unknown>][] = [
          ["c", "work_s1", { status: ["a", "b,c"] }],
          ["o", "work_s2", { productId: { code: "r" } }],
          ["r", "work_s3", { kind: ["recovery"] }],
        ];
        const stalledAt: Record<string, number> = {};
        for (const [label, id, data] of stalls) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const position = await work("requested", id, data);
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
          note(label + "-incumbent", String((await ts(native, control, "managed-offer-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await page("work_s1")).toMatchObject({ status: '{"a","b,c"}' });
        expect(await page("work_s2")).toMatchObject({ product_id: '{"code":"r"}' });
        expect(await page("work_s3")).toMatchObject({ kind: '{"recovery"}' });
        console.info("c, o, r: unported binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        // The native replay stops at the first unported fact, not at the
        // blocked streams: its ledger and checkpoint show where.
        const atC = (await ledger(native)).find((r) => Number(r.global_position) === stalledAt.c);
        note("e-native-c", atC ? String(atC.status) : "none");
        note("e-native-checkpoint", String(Number((await checkpoint(native))?.pos ?? Number.NaN) - stalledAt.c!));
        let incumbentRebuild = "completed";
        await leased(otherControl, "managed-offer-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify([await generation(native), await generation(inc)]));
        const unported = ["work_s1", "work_s2", "work_s3"];
        const without = (rows: string[]) => rows.filter((row) => !unported.some((id) => row.startsWith(id + " ")));
        expect(await pages(native)).toEqual(without(await pages(inc)));
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams and unported facts");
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
  "a=applied 14 12",
  "b-incumbent=1",
  "b-native=applied 16 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":2}',
  "f-current=current",
  "f-after=applied 16 0",
  "g-steps=reset,completed",
  "g-after=applied 16 0",
  "h-rebuild=recovery stalled",
  "d=applied 25 9",
  'd-blocked=[["marketplace.offer-ofr_q1",0],["marketplace.offer-ofr_q2",0],["marketplace.offer-work-work_q1",0],["marketplace.offer-work-work_q2",1],["marketplace.offer-work-work_q3",0],["marketplace.offer-work-work_q4",0],["marketplace.offer-work-work_q5",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 26 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 27 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 28 0",
  "e-steps=reset,recovery database error",
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'marketplace.marketplace-managed-offer-projection' cannot complete rebuild with blocked streams.",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":2},{"state":"rebuilding","rebuilding":true,"projection_revision":2}]',
];
