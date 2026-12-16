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
import { module as discovery } from "../../../index";
import { fixtureCaPath } from "../../search/read-model/native-suggestion-probe.test-support";
import { discoveryProductAlertSchemaSql } from "./schema";

const name = "alert_runner_parity";
const identity = "discovery-product-alert-page-projection";
const key = identity + ":discovery:v1";
const leaseName = "projection-group:discovery." + identity;
const roles = ["alert_source_reader", "alert_target_writer", "alert_lease_writer"] as const;
const schemas = ["alert_events", "alert_native", "alert_control", "alert_incumbent", "incumbent_control"] as const;

// The incumbent's event store replaces a row-mapping error with this generic
// read failure and keeps no cause, so phase f changes only the payload.
function globalReadFailed(error: unknown): boolean {
  return error instanceof Error && error.message === "Failed to read global events from Postgres event store.";
}

function configuration() {
  const url = process.env.DISCOVERY_ALERT_RUNNER_URL,
    marker = process.env.DISCOVERY_ALERT_RUNNER_MARKER,
    binary = process.env.DISCOVERY_ALERT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_ALERT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url && /^postgresql:\/\/alert_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/alert_runner_parity$/u.test(url)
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
    throw new Error("invalid alert runner fixture");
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
          [name, "alert-runner-parity:" + marker, roles, major],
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
    await target.query(composeModuleSchemaSql({ schemaSql: discoveryProductAlertSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO alert_source_reader",
  );
  // The replay-only group never deletes a page row.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON discovery_product_alert_pages TO alert_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO alert_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO alert_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO alert_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds a context's own handler set into the local subscription
// below (createLocalProjectionSubscription); the runner reads its source from
// a separate schema here so the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(target), {});
  const sets = discovery.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  // The incumbent reads every stream of these types: no prefix filter.
  expect(set.streamPrefixes).toBeUndefined();
  expect(set).toMatchObject({
    eventTypes: [
      "discovery.product-alert.created",
      "discovery.product-alert.deleted",
      "discovery.product-alert.paused",
      "discovery.product-alert.resumed",
    ],
    errorPolicy: "strict-per-stream",
    batchSize: 100,
    checkpointBatchSize: 100,
    inlineApply: false,
  });
  const runner = createSubscriptionRunner("discovery", target, source, {
    subscriptionName: "discovery.product-alert-page-projection",
    handlerKind: "projection",
    sourceContextName: "discovery",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: set.streamPrefixes,
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({ checkpointKey: localProjectionCheckpointKey("discovery", identity) });
  expect(runner.checkpointKey).toBe(key);
  const groups = discovery.buildProjectionGroups(services).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "discovery",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...discovery, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the alert page lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='discovery' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Timestamps and amounts as the server renders them, options as stored jsonb text.
async function pages(db: PgQueryable) {
  return (
    await db.query(
      `SELECT alert_id,account_id,market_side,catalog_catalog_item_id,product_id,selected_options::text AS selected_options,
        product_summary,threshold_amount::text AS threshold_amount,threshold_currency_code,status,created_at::text AS created_at,
        updated_at::text AS updated_at FROM discovery_product_alert_pages ORDER BY alert_id`,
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "alert-runner-"));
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
        if (!(await done)) throw new Error("alert runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({})).toBe("pass refused");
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
  "replays stored product alert facts natively with the incumbent's pages, ledger, quarantine and recovery",
  async () => {
    if (!config) throw new Error("missing alert fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_alert_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function appendTo(streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const append = (alert: string, type: "created" | "paused" | "resumed" | "deleted", payload: JsonObject = {}) =>
        appendTo("discovery.product-alert-" + alert, "discovery.product-alert." + type, payload);
      const created = (alert: string, extra: JsonObject = {}): JsonObject => ({
        alertId: alert,
        accountId: "acc_" + alert,
        marketSide: "listing",
        catalogItemId: "cat_" + alert,
        productId: "prd_" + alert,
        selectedOptions: [{ dimension: "finish", value: "foil" }],
        productSummary: "Foil",
        thresholdAmount: "12.50",
        thresholdCurrencyCode: "USD",
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "alert-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "alert-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe({}));
        // Creates with the option shapes JSON.stringify sends (nested objects, a
        // large integer through a double, doubles a parser can misread, escapes),
        // absent optional fields, options that are not an array, an amount
        // PostgreSQL rounds, and a create on a stream outside the alert prefix
        // (the incumbent's create does not read the stream id).
        await append(
          "pa_full",
          "created",
          created("pa_full", {
            marketSide: "offer",
            selectedOptions: [
              { nested: { list: [1, "two", null, true] }, big: 12345678901234567890 },
              [0.9259338926496359, 0.30000000000000004, 5e-324],
              'q"\u00e9\n',
            ],
            thresholdAmount: "1234.505",
          }),
        );
        const bare = created("pa_bare", { selectedOptions: { not: "an array" } });
        delete bare.productSummary;
        delete bare.thresholdAmount;
        delete bare.thresholdCurrencyCode;
        await append("pa_bare", "created", bare);
        await append("pa_null", "created", created("pa_null", { productSummary: null, thresholdAmount: null }));
        await appendTo("discovery.elsewhere-x", "discovery.product-alert.created", created("pa_elsewhere"));
        // Transitions, a transition of a page never created, a re-create that
        // resets status, and a type neither side reads.
        await append("pa_full", "paused");
        await append("pa_bare", "paused");
        await append("pa_bare", "resumed");
        await append("pa_null", "deleted");
        await append("pa_ghost", "paused");
        await append("pa_null", "created", created("pa_null", { productSummary: "again" }));
        await append("pa_full", "renamed" as "created", {});
        note("a", await probe({}));
        await ts();
        await parity();
        console.info("pages", JSON.stringify(await pages(native)));
        console.info("a: creates, option and amount shapes, transitions, re-create, unread types");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await append("pa_full", "resumed");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "alert-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "alert-incumbent" });
        await append("pa_full", "paused");
        const handedBack = await token(control);
        note("b-native", await probe({}));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "alert-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker after rows were lost makes the native step
        // reset and replay the group over the kept rows, restoring them.
        const settled = await pages(native);
        await native.query("DELETE FROM discovery_product_alert_pages WHERE alert_id IN ('pa_full','pa_bare')");
        await native.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const steps: string[] = [];
        for (let i = 0; i < 8 && !["completed", "current", "recovery refused"].includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        note("c-steps", steps.join(","));
        expect(await pages(native)).toEqual(settled);
        note("c-current", await probe({ step: "recover" }));
        note("c-after", await probe({}));
        await parity();
        console.info("c: lost marker reset and replay restores deleted rows");

        // A numeric amount: the incumbent applies it (node-postgres sends the
        // number's text); the native runner stalls the group without writing,
        // then resumes after the incumbent applies it on handback.
        async function stallAndHandBack(label: string, write: () => Promise<number>) {
          const before = await ledger(native);
          const at = await write();
          note(label + "-native", await probe({}));
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, before.length)).toEqual(before);
          expect(stalled.slice(before.length)).toMatchObject([{ global_position: String(at), status: "transient" }]);
          expect((await quarantineDetail(native)).blocked).toEqual([]);
          note(label + "-incumbent", String((await ts(native, control, "alert-incumbent")).processed));
          note(label + "-resume", await probe({}));
          await ts();
          await parity();
        }
        await stallAndHandBack("d", () =>
          append("pa_number", "created", created("pa_number", { thresholdAmount: 7.25 })),
        );
        expect((await pages(native)).find((r) => r.alert_id === "pa_number")).toMatchObject({
          threshold_amount: "7.25",
        });
        console.info("d: a port-only refusal stalls the native group; the incumbent applies it on handback");

        // A stored non-object payload fails the incumbent's row mapping, so its
        // page read throws; the native read refuses the same page. Neither side
        // writes until the row is repaired.
        const bad = await append("pa_full", "resumed");
        await source.query("UPDATE event_store_events SET payload='[]'::jsonb WHERE global_position=$1", [bad]);
        const unread = { native: await ledger(native), inc: await ledger(inc) };
        note("f-native", await probe({}));
        note(
          "f-incumbent",
          await ts().then(
            (r) => "applied " + r.processed,
            (e: unknown) => (globalReadFailed(e) ? "global read failed" : "threw"),
          ),
        );
        expect({ native: await ledger(native), inc: await ledger(inc) }).toEqual(unread);
        await source.query("UPDATE event_store_events SET payload='{}'::jsonb WHERE global_position=$1", [bad]);
        note("f-repaired", await probe({}));
        await ts();
        await parity();
        console.info("f: a non-object payload stops both reads until repaired");

        // A transition on a stream outside the prefix (the incumbent's stream id
        // parse throws), a market side the CHECK rejects and an amount numeric
        // rejects quarantine their streams on both sides, while another moves on.
        await appendTo("discovery.alerts-x", "discovery.product-alert.paused", {});
        await append("pa_side", "created", created("pa_side", { marketSide: "auction" }));
        await append("pa_side", "paused");
        await append("pa_amount", "created", created("pa_amount", { thresholdAmount: "lots" }));
        await append("pa_bare", "deleted");
        note("e", await probe({}));
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        note("e-retry", await probe({ retry: "discovery.product-alert-pa_side" }));
        note("e-retry-none", await probe({ retry: "discovery.product-alert-none" }));
        note(
          "e-retry-incumbent",
          (
            await leased(otherControl, "alert-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream("discovery.product-alert-pa_side", ctx),
            )
          ).state,
        );
        await parity();
        console.info("e: rejections quarantine the same streams; retries match");
      });
      console.info("receipts", JSON.stringify(receipts), head);
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // Eleven facts; the unread type is skipped.
        "a=applied 11 10",
        "b-incumbent=1",
        "b-native=applied 13 1",
        "c-steps=reset,completed",
        "c-current=current",
        "c-after=applied 13 0",
        // A stalled fact fails the pass; nothing past it commits.
        "d-native=page refused",
        "d-incumbent=1",
        "d-resume=applied 14 0",
        "f-native=source refused",
        "f-incumbent=global read failed",
        "f-repaired=applied 15 1",
        "e=applied 20 5",
        'e-blocked=[["discovery.alerts-x",0],["discovery.product-alert-pa_amount",0],["discovery.product-alert-pa_side",1]]',
        "e-retry=still blocked",
        "e-retry-none=already resolved",
        "e-retry-incumbent=still-blocked",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
