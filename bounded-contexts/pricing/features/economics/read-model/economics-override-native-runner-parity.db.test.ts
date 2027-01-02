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
import {
  fixedEventIdentity,
  openRecordedIncumbent,
} from "@chase-sets/event-core-postgres/recorded-incumbent.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { module as pricingModule } from "../../../index";

const name = "economics_override_runner_parity";
const identity = "pricing-economics-overrides-projection";
const key = identity + ":pricing:v1";
const leaseName = "projection-group:pricing." + identity;
const eventTypes = ["pricing.economics-fact-override-cleared", "pricing.economics-fact-override-set"];
const roles = [
  "economics_override_source_reader",
  "economics_override_target_writer",
  "economics_override_lease_writer",
] as const;
const schemas = [
  "economics_override_events",
  "economics_override_native",
  "economics_override_control",
  "economics_override_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PRICING_ECONOMICS_OVERRIDE_RUNNER_URL,
    marker = process.env.PRICING_ECONOMICS_OVERRIDE_RUNNER_MARKER,
    binary = process.env.PRICING_ECONOMICS_OVERRIDE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_ECONOMICS_OVERRIDE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/economics_override_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/economics_override_runner_parity$/u.test(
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
    throw new Error("invalid economics override runner fixture");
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
          [name, "economics-override-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(pricingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO economics_override_source_reader",
  );
  // A pass upserts overrides; replay-only recovery truncates nothing.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON pricing_economics_overrides TO economics_override_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO economics_override_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO economics_override_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO economics_override_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO economics_override_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Pricing's own economics override subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
  const sets = pricingModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("pricing", target, source, {
    subscriptionName: "pricing." + identity,
    handlerKind: "projection",
    sourceContextName: "pricing",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["pricing."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("pricing", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Pricing declares its groups in context.json rather than building them.
  expect("buildProjectionGroups" in pricingModule).toBe(false);
  const groups = (pricingModule.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "pricing",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...pricingModule, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the economics override lease");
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
    [key, identity],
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
// Every column, timestamps and the value as the server renders them.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT account_id,scope_key,currency_code,fact_name,override_state,override_value::text AS override_value,
        set_at::text AS set_at,cleared_at::text AS cleared_at,last_stream_version,last_source_event_id,
        last_source_event_recorded_at::text AS last_source_event_recorded_at
        FROM pricing_economics_overrides ORDER BY account_id,scope_key,currency_code,fact_name`,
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
  const dir = await mkdtemp(join(tmpdir(), "economics-override-runner-"));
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
        if (!(await done)) throw new Error("economics override runner exited without receipt");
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
  "replays stored economics override facts natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing economics override fixture");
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
        tenantId: "tnt_economics_override_fixture",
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
      const stream = (label: string) => "pricing.economics-overrides-" + label;
      const usd = { accountId: "acc_a", scopeKey: "native-marketplace", currency: "usd" };
      const eur = { scopeKey: "channel-connection:conn_1", currency: "eur" };
      const fact = (
        label: string,
        set: boolean,
        factName: string,
        value: unknown,
        occurredAt: unknown,
        over: Record<string, unknown> = {},
        streamId = stream(label),
      ) =>
        appendTo(streamId, set ? "pricing.economics-fact-override-set" : "pricing.economics-fact-override-cleared", {
          ...usd,
          factName,
          value,
          occurredAt,
          ...over,
        } as JsonObject);
      // A quarantine case on its own account, so no stream watermark hides it.
      const q = (
        label: string,
        set: boolean,
        factName: string,
        value: unknown,
        occurredAt: unknown,
        over: Record<string, unknown> = {},
      ) => fact(label, set, factName, value, occurredAt, { accountId: "acc_" + label, ...over });
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "economics-override-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "economics-override-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "economics-override-incumbent", async (ctx) => {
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
        // One account's native-marketplace stream sets bps, money and a null
        // cap, clears the first fact, then sets a signed discount and a small
        // hurdle, at offsets and fractions. Another scope and currency has its
        // own stream. A third stream for the first key at version 1 is skipped
        // by the stream watermark. Another account sets an edge bps at 24:00.
        // A fact outside the prefix and another type pass by.
        await fact("s1", true, "platformFeeRelativeBps", 250, "2026-12-01T10:00:00Z");
        await fact(
          "s1",
          true,
          "platformFeeFixedPerUnitAmount",
          { amount: "0.30", currency: "usd" },
          "2026-12-01T10:01:00.123+02:00",
        );
        await fact("s1", true, "platformFeeCapPerUnitAmount", null, "2026-12-01T10:02:00Z");
        await fact("s1", false, "platformFeeRelativeBps", null, "2026-12-01T10:03:00.5-05:30");
        await fact(
          "s1",
          true,
          "costBasisDiscountPerUnitAmount",
          { amount: "-1.25", currency: "usd" },
          "2026-12-01T10:04:00Z",
        );
        await fact("s1", true, "dailyReturnHurdle", 1e-7, "2026-12-01T10:05:00Z");
        await fact("s2", true, "turnaroundDays", 2.5, "2026-12-01T11:00:00Z", eur);
        await fact(
          "s2",
          true,
          "sellerHandlingFixedPerUnitAmount",
          { amount: "0.00", currency: "eur" },
          "2026-12-01T11:01:00Z",
          eur,
        );
        await fact("s3", true, "sellerHandlingRelativeBps", 100, "2026-12-01T12:00:00Z");
        await fact("s4", true, "shippingAllowanceBps", 10000, "2026-12-01T24:00:00Z", { accountId: "acc_b" });
        await fact("z", true, "turnaroundDays", 1, "2026-12-01T12:00:00Z", {}, "pricings.economics-overrides-z");
        await appendTo(stream("s1"), "pricing.economics-fact-override-viewed", { ...usd });
        note("a", await probe());
        await ts("a");
        await parity();
        expect(
          (await rows(native)).map((r) => [
            r.account_id,
            r.scope_key,
            r.fact_name,
            r.override_state,
            r.override_value,
            r.set_at !== null,
            r.cleared_at !== null,
            r.last_stream_version,
          ]),
        ).toEqual([
          [
            "acc_a",
            "channel-connection:conn_1",
            "sellerHandlingFixedPerUnitAmount",
            "active",
            '{"amount": "0.00", "currency": "eur"}',
            true,
            false,
            2,
          ],
          ["acc_a", "channel-connection:conn_1", "turnaroundDays", "active", "2.5", true, false, 1],
          [
            "acc_a",
            "native-marketplace",
            "costBasisDiscountPerUnitAmount",
            "active",
            '{"amount": "-1.25", "currency": "usd"}',
            true,
            false,
            5,
          ],
          ["acc_a", "native-marketplace", "dailyReturnHurdle", "active", "0.0000001", true, false, 6],
          ["acc_a", "native-marketplace", "platformFeeCapPerUnitAmount", "active", "null", true, false, 3],
          [
            "acc_a",
            "native-marketplace",
            "platformFeeFixedPerUnitAmount",
            "active",
            '{"amount": "0.30", "currency": "usd"}',
            true,
            false,
            2,
          ],
          ["acc_a", "native-marketplace", "platformFeeRelativeBps", "cleared", null, false, true, 4],
          ["acc_b", "native-marketplace", "shippingAllowanceBps", "active", "10000", true, false, 1],
        ]);
        console.info("a: set, clear, the stream watermark, money, null and edge values, and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await fact("s2", true, "costBasisCoverageBps", 5000, "2026-12-01T13:00:00Z", eur);
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "economics-override-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await fact("s2", false, "turnaroundDays", null, "2026-12-01T14:00:00Z", eur);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "economics-override-native" });
        await ts("b");
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await rows(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        note("r", await probe());
        await ts("r");
        await parity();
        expect(await rows(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. A stray row on each side
        // survives, and the version guards keep every replayed row as it was.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            `INSERT INTO pricing_economics_overrides (account_id,scope_key,currency_code,fact_name,override_state,override_value,set_at,last_stream_version,last_source_event_id,last_source_event_recorded_at)
              VALUES ('acc_stray','native-marketplace','usd','turnaroundDays','active','1','2026-12-01T00:00:00Z',1,'evt_stray','2026-12-01T00:00:00Z')`,
          );
        }
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await rows(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The handler's throws, each on its own account: an untrimmed account
        // (whose stream defers a later valid fact), an empty and an untrimmed
        // connection scope, an upper-case currency, an unknown fact, a clear
        // with a value, an extra and a missing member, a time without an
        // offset, bps out of range, a non-canonical amount, another currency's
        // money and negative days. PostgreSQL rejects 31 February, which V8's
        // parse accepts. Each quarantines its stream while acc_a keeps moving.
        await q("q1", true, "turnaroundDays", 1, "2026-12-02T10:00:00Z", { accountId: " acc_q1" });
        await q("q1", true, "turnaroundDays", 2, "2026-12-02T10:01:00Z");
        await q("q2", true, "turnaroundDays", 1, "2026-12-02T10:00:00Z", { scopeKey: "channel-connection:" });
        await q("q3", true, "turnaroundDays", 1, "2026-12-02T10:00:00Z", { scopeKey: "channel-connection: conn_1" });
        await q("q4", true, "turnaroundDays", 1, "2026-12-02T10:00:00Z", { currency: "USD" });
        await q("q5", true, "listingFeeBps", 1, "2026-12-02T10:00:00Z");
        await q("q6", false, "turnaroundDays", 5, "2026-12-02T10:00:00Z");
        await q("q7", true, "turnaroundDays", 1, "2026-12-02T10:00:00Z", { note: "extra" });
        await appendTo(stream("q8"), "pricing.economics-fact-override-set", {
          ...usd,
          accountId: "acc_q8",
          factName: "turnaroundDays",
          occurredAt: "2026-12-02T10:00:00Z",
        });
        await q("q9", true, "turnaroundDays", 1, "2026-12-02T10:00:00");
        await q("q10", true, "platformFeeRelativeBps", 10001, "2026-12-02T10:00:00Z");
        await q(
          "q11",
          true,
          "platformFeeFixedPerUnitAmount",
          { amount: "1.5", currency: "usd" },
          "2026-12-02T10:00:00Z",
        );
        await q(
          "q12",
          true,
          "platformFeeFixedPerUnitAmount",
          { amount: "1.50", currency: "eur" },
          "2026-12-02T10:00:00Z",
        );
        await q("q13", true, "turnaroundDays", -1, "2026-12-02T10:00:00Z");
        await q("q14", true, "turnaroundDays", 1, "2026-02-31T10:00:00Z");
        await fact("s1", true, "platformFeeRelativeBps", 300, "2026-12-02T11:00:00Z");
        note("d", await probe());
        await ts("d");
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q14") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "economics-override-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(stream("q14"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: the handler's throws and a PostgreSQL rejection quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The prefix and type filters pass over two facts.
        "a=applied 12 10",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 14 1",
        "r=applied 14 12",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 14 0",
        "g-steps=reset,completed",
        "g-after=applied 14 0",
        // Fifteen throws and rejections, and the valid fact on acc_a.
        "d=applied 30 16",
        'd-blocked=[["pricing.economics-overrides-q1",1],["pricing.economics-overrides-q10",0],["pricing.economics-overrides-q11",0],["pricing.economics-overrides-q12",0],["pricing.economics-overrides-q13",0],["pricing.economics-overrides-q14",0],["pricing.economics-overrides-q2",0],["pricing.economics-overrides-q3",0],["pricing.economics-overrides-q4",0],["pricing.economics-overrides-q5",0],["pricing.economics-overrides-q6",0],["pricing.economics-overrides-q7",0],["pricing.economics-overrides-q8",0],["pricing.economics-overrides-q9",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'pricing.pricing-economics-overrides-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
