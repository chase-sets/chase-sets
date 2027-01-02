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
import {
  fixedEventIdentity,
  openRecordedIncumbent,
} from "@chase-sets/event-core-postgres/recorded-incumbent.test-support";
import { module as fulfillment } from "@chase-sets/fulfillment";
import { module as ordering } from "@chase-sets/ordering";
import { module as support } from "@chase-sets/platform-operations";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { JsonObject } from "@chase-sets/primitives/json";

const name = "dispute_report_runner_parity";
// Each group keeps its own copy of what Payments reports of a dispute.
const groups = {
  fulfillment: {
    context: "fulfillment",
    projection: "fulfillment-payment-dispute-source-projection",
    subscription: "fulfillment.payment-dispute-source-projection",
    table: "fulfillment_payment_dispute_holds",
  },
  ordering: {
    context: "ordering",
    projection: "ordering-order-payment-dispute-projection",
    subscription: "ordering.order-payment-dispute-projection",
    table: "ordering_order_payment_disputes",
  },
  support: {
    context: "platform-operations",
    projection: "support-payment-dispute-source-projection",
    subscription: "support.payment-dispute-source-projection",
    table: "support_payment_dispute_sources",
  },
} as const;
const modules = { fulfillment, ordering, support };
type Group = keyof typeof groups;
const all = ["fulfillment", "ordering", "support"] as const;
const keyOf = (g: Group) => groups[g].projection + ":payments:v1";
const leaseOf = (g: Group) => `projection-group:${groups[g].context}.${groups[g].projection}`;
const tables = all.map((g) => groups[g].table);
const roles = ["dispute_report_source_reader", "dispute_report_target_writer", "dispute_report_lease_writer"] as const;
const schemas = [
  "dispute_report_events",
  "dispute_report_native",
  "dispute_report_control",
  "dispute_report_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PAYMENT_DISPUTE_REPORT_RUNNER_URL,
    marker = process.env.PAYMENT_DISPUTE_REPORT_RUNNER_MARKER,
    binary = process.env.PAYMENT_DISPUTE_REPORT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENT_DISPUTE_REPORT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/dispute_report_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/dispute_report_runner_parity$/u.test(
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
    throw new Error("invalid dispute report runner fixture");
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
          [name, "dispute-report-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) for (const g of all) await target.query(composeModuleSchemaSql(modules[g]));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO dispute_report_source_reader",
  );
  // A pass upserts its table; replay-only recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${tables.join(",")} TO dispute_report_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO dispute_report_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO dispute_report_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO dispute_report_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO dispute_report_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds each subscription from its manifest; the runner reads its source from a separate
// schema here so the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, g: Group) {
  const { context: contextName, projection, subscription: subscriptionName } = groups[g];
  // Each context's services differ; a test of one projection needs only what is common to them.
  const module = modules[g] as unknown as typeof support;
  const services = module.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  } as never);
  const matches = module.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName,
    handlerKind: "projection",
    sourceContextName: "payments",
    subscriptionVersion: 1,
    eventTypes: ["payments.payment-disputed"],
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner(contextName, target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: keyOf(g), errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  // A context lists its groups or builds them from its services.
  const declared = (module.buildProjectionGroups?.(services) ?? module.projectionGroups ?? []).filter(
    (d) => d.projectionName === projection,
  );
  expect(declared).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName,
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...module,
          eventSubscriptions: module.eventSubscriptions?.filter((s) => s.projectionName === projection),
          projectionGroups: declared,
          buildProjectionGroups: undefined,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(
  control: PgQueryable,
  g: Group,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: leaseOf(g), ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the dispute report lease");
  return result.result;
}
async function token(db: PgQueryable, g: Group) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseOf(g)],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable, g: Group) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name=$3 AND subscription_version=$4`,
    [keyOf(g), groups[g].projection, "payments", 1],
  );
  return rows[0];
}
// Every column of every table the groups write, times as the server renders them.
// Where each checkpoint and its recovery marker stand.
async function checkpoints(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker FROM event_subscription_checkpoints c
        LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription' ORDER BY 1`,
  );
  return rows;
}
async function rows(db: PgQueryable) {
  const all: Record<string, unknown[]> = {};
  for (const table of tables)
    all[table] = (
      await db.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1`)
    ).rows.map((r) => r.row);
  return all;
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
async function quarantineDetail(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
      )
    ).rows,
  };
}

async function generation(db: PgQueryable, g: Group) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [groups[g].projection],
    )
  ).rows[0];
}

type ProbeInput = { group: Group; step?: "recover" | "rebuild"; retry?: string };
/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "dispute-report-runner-"));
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
        if (!(await done)) throw new Error("dispute report runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ group: "ordering" })).toBe("pass refused");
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
  "keeps Payments' reports of disputes natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing dispute report fixture");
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
        tenantId: "tnt_dispute_report_fixture",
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
      const AT = Date.parse("2026-12-01T00:00:00.000Z");
      const at = (hours: number) => new Date(AT + hours * 3_600_000).toISOString();
      /** One report of the dispute `id`, on the stream of its payment. */
      const disputed = (id: string, hours: number, message: string | null, more: JsonObject = {}) =>
        appendTo("payments.payment-pay_" + id, "payments.payment-disputed", {
          paymentId: "pay_" + id,
          orderIds: ["ord_" + id],
          amount: "12.50",
          providerDisputeId: "dp_" + id,
          disputeMessage: message,
          disputedAt: at(hours),
          ...more,
        });
      const pass = async (g: Group, db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, g, "dispute-report-incumbent", (ctx) =>
            incumbent(db, source, g).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (g: Group, label: string) => recorded.ran(`${label} ${g}`, () => pass(g, inc, otherControl));
      const rebuilt = (g: Group, db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, g, "dispute-report-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source, g).group, ctx);
        });
      for (const g of all) {
        await recorded.ran(`setup ${g}`, () => rebuilt(g, inc, otherControl));
        if (!recorded.alone) await rebuilt(g, native, control);
      }
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await checkpoints(native)).toEqual(await checkpoints(inc));
        for (const g of all) expect(await generation(native, g)).toEqual(await generation(inc, g));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      async function round(label: string, probe: (input: ProbeInput) => Promise<string>) {
        for (const g of all) {
          note(label + "-" + g, await probe({ group: g }));
          await ts(g, label);
        }
        await parity();
      }
      const recoverUntilSettled = async (g: Group, probe: (input: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ group: g, step: "recover" }));
        return steps.join(",");
      };
      const states = async () =>
        (
          await native.query<{ id: string; state: string }>(
            'SELECT provider_dispute_id AS id,state FROM fulfillment_payment_dispute_holds ORDER BY provider_dispute_id COLLATE "C"',
          )
        ).rows
          .map(({ id, state }) => id + " " + state)
          .join(", ");

      await withProbe(config, fixture.passwords, async (probe) => {
        if (recorded.alone) for (const g of all) expect(await recoverUntilSettled(g, probe)).toMatch(/completed$/u);
        note("empty", await probe({ group: "ordering" }));
        // A dispute of two orders, one listed twice, that is won; an inquiry that closes, one that becomes a dispute
        // and is lost, and one whose bank says so only by the lifecycle; and one without an id of its own.
        await disputed("won", 1, "needs_response", { orderIds: ["ord_a", "ord_b", "ord_a"] });
        await disputed("won", 30, "won", { orderIds: ["ord_a", "ord_b"], amount: "10.00" });
        await disputed("asked", 1, "warning_needs_response", { fundsWithdrawn: false });
        await disputed("closed", 1, "warning_needs_response");
        await disputed("closed", 5, "warning_closed");
        await disputed("lost", 1, "warning_under_review");
        await disputed("lost", 2, "needs_response");
        await disputed("lost", 50, "under_review", { disputeLifecycleState: "lost" });
        await disputed("unnamed", 3, null, { providerDisputeId: null });
        await disputed("nobody", 3, null, { orderIds: [] });
        await appendTo("payments.payment-pay_won", "payments.payment-captured", { paymentId: "pay_won" });
        await round("a", probe);
        note("a-states", await states());
        console.info("a: disputes, inquiries and how they ended");

        // Reports that come late change nothing but when the dispute began, and of two with the same time the outcome
        // counts, then the dispute before its inquiry.
        await disputed("won", 0, "needs_response", { orderIds: ["ord_a", "ord_b"], amount: "99.00" });
        await disputed("closed", 5, "warning_needs_response");
        await disputed("asked", 1, "needs_response");
        await disputed("asked", 1, "warning_needs_response");
        await disputed("tied", 1, "won");
        await disputed("tied", 1, "needs_response");
        await disputed("tied", 1, "lost");
        await disputed("again", 1, "needs_response");
        await disputed("again", 1, "under_review", { amount: "7.00" });
        await disputed("again", 9, "lost");
        await disputed("again", 12, "needs_response");
        await round("c", probe);
        note("c-states", await states());
        console.info("c: reports out of order and at the same time");

        for (const g of all) {
          // Hand the leased checkpoint to the incumbent on the native target and back.
          await disputed("handed_" + g, 1, "needs_response");
          const before = await token(control, g);
          // Without TypeScript nothing is handed to it.
          if (recorded.alone) await probe({ group: g });
          else {
            note("b-" + g + "-incumbent", String(await pass(g, native, control)));
            expect(await checkpoint(native, g)).toMatchObject({ owner: "dispute-report-incumbent" });
          }
          expect(BigInt((await token(control, g))!)).toBeGreaterThan(BigInt(before!));
          await disputed("handed_" + g, 2, "won");
          note("b-" + g, await probe({ group: g }));
          expect(await checkpoint(native, g)).toMatchObject({ owner: "dispute-report-native" });
        }
        await round("b-all", probe);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await rows(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        await round("r", probe);
        expect(await rows(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A lost recovery marker makes the native step replay over the kept rows and settle revision 1, as the
        // incumbent's own sync does on its target. An operator's rebuild replays a current group the same way.
        for (const g of all) {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keyOf(g)]);
          note("f-" + g, await recoverUntilSettled(g, probe));
          await recorded.ran(`f ${g}`, () =>
            leased(otherControl, g, "dispute-report-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(inc, source, g).group, ctx);
            }),
          );
          expect(await generation(native, g)).toEqual(await generation(inc, g));
          note("f-" + g + "-current", await probe({ group: g, step: "recover" }));
          note("g-" + g, await recoverUntilSettled(g, probe, await probe({ group: g, step: "rebuild" })));
          await recorded.ran(`g ${g}`, () => rebuilt(g, inc, otherControl));
        }
        await parity();
        console.info("f: a lost marker and an operator's rebuild replay over the kept rows");

        // PostgreSQL refuses a time it cannot read and a report without one: each quarantines its stream, whose later
        // report waits, while other disputes go on.
        await disputed("untimed", 1, "needs_response", { disputedAt: "not a time" });
        await disputed("untimed", 2, "won");
        await disputed("timeless", 1, "needs_response", { disputedAt: null });
        await disputed("after", 1, "needs_response");
        await round("d", probe);
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              b.projection_key,
              b.stream_id,
              b.deferred_event_count,
            ]),
          ),
        );
        for (const g of all) {
          note("d-retry-" + g, await probe({ group: g, retry: "payments.payment-pay_untimed" }));
          const retried = await recorded.ran(`d-retry ${g}`, () =>
            leased(otherControl, g, "dispute-report-incumbent", async (ctx) =>
              String(
                (await incumbent(inc, source, g).runner.retryBlockedStream("payments.payment-pay_untimed", ctx)).state,
              ),
            ),
          );
          note("d-retry-" + g + "-incumbent", retried);
        }
        note("d-retry-none", await probe({ group: "ordering", retry: "payments.payment-pay_won" }));
        await parity();
        console.info("d: refused reports quarantine the same streams; retries match");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each pass receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a-fulfillment=applied 11 10",
        "a-ordering=applied 11 10",
        "a-support=applied 11 10",
        "a-states=dp_asked inquiry, dp_closed won, dp_lost lost, dp_nobody open, dp_won won, pay_unnamed-dispute open",
        "c-fulfillment=applied 22 11",
        "c-ordering=applied 22 11",
        "c-support=applied 22 11",
        "c-states=dp_again open, dp_asked open, dp_closed won, dp_lost lost, dp_nobody open, dp_tied lost, dp_won won, pay_unnamed-dispute open",
        ...(recorded.alone ? [] : ["b-fulfillment-incumbent=1"]),
        "b-fulfillment=applied 24 1",
        ...(recorded.alone ? [] : ["b-ordering-incumbent=3"]),
        "b-ordering=applied 26 1",
        ...(recorded.alone ? [] : ["b-support-incumbent=5"]),
        "b-support=applied 28 1",
        "b-all-fulfillment=applied 28 4",
        "b-all-ordering=applied 28 2",
        "b-all-support=applied 28 0",
        "r-fulfillment=applied 28 27",
        "r-ordering=applied 28 27",
        "r-support=applied 28 27",
        "f-fulfillment=reset,completed",
        "f-fulfillment-current=current",
        "g-fulfillment=reset,completed",
        "f-ordering=reset,completed",
        "f-ordering-current=current",
        "g-ordering=reset,completed",
        "f-support=reset,completed",
        "f-support-current=current",
        "g-support=reset,completed",
        "d-fulfillment=applied 32 4",
        "d-ordering=applied 32 4",
        "d-support=applied 32 4",
        'd-blocked=[["fulfillment-payment-dispute-source-projection:payments:v1","payments.payment-pay_timeless",0],["fulfillment-payment-dispute-source-projection:payments:v1","payments.payment-pay_untimed",1],["ordering-order-payment-dispute-projection:payments:v1","payments.payment-pay_timeless",0],["ordering-order-payment-dispute-projection:payments:v1","payments.payment-pay_untimed",1],["support-payment-dispute-source-projection:payments:v1","payments.payment-pay_timeless",0],["support-payment-dispute-source-projection:payments:v1","payments.payment-pay_untimed",1]]',
        "d-retry-fulfillment=still blocked",
        "d-retry-fulfillment-incumbent=still-blocked",
        "d-retry-ordering=still blocked",
        "d-retry-ordering-incumbent=still-blocked",
        "d-retry-support=still blocked",
        "d-retry-support-incumbent=still-blocked",
        "d-retry-none=already resolved",
      ]);
      await recorded.finish(["payments.payment-disputed"]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
