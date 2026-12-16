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
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as platformOperations } from "../../../../index";
import { supportSourceProjectionSchemaSql } from "./source-schema";

const name = "affected_runner_parity";
const projection = "support-affected-line-amount-projection";
const keys = [projection + ":ordering:v1", projection + ":payments:v1"] as const;
const leaseName = "projection-group:platform-operations." + projection;
const roles = ["affected_source_reader", "affected_target_writer", "affected_lease_writer"] as const;
const schemas = [
  "affected_events",
  "affected_native",
  "affected_control",
  "affected_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");
const owned = ["support_order_affected_line_amounts", "support_order_payment_currencies"] as const;

function configuration() {
  const url = process.env.SUPPORT_AFFECTED_RUNNER_URL,
    marker = process.env.SUPPORT_AFFECTED_RUNNER_MARKER,
    binary = process.env.SUPPORT_AFFECTED_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SUPPORT_AFFECTED_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/affected_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/affected_runner_parity$/u.test(url)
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
    throw new Error("invalid affected line amount runner fixture");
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
          [name, "affected-runner-parity:" + marker, roles, major],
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
    await target.query(composeModuleSchemaSql({ schemaSql: supportSourceProjectionSchemaSql }));
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO affected_source_reader",
  );
  // The writer owns only the group's two tables and the subscription runtime.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${owned.join(",")} TO affected_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO affected_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO affected_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO affected_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const matches = platformOperations.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(["ordering", "payments"]);
  const runners = matches.map((s) => createSubscriptionRunner("platform-operations", target, source, s));
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "platform-operations",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...platformOperations,
          eventSubscriptions: platformOperations.eventSubscriptions?.filter((s) => s.projectionName === projection),
          projectionGroups: platformOperations.projectionGroups?.filter((g) => g.projectionName === projection),
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the affected line amount lease");
  return result.result;
}
async function checkpoints(db: PgQueryable) {
  return (
    await db.query(
      `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
      [projection],
    )
  ).rows;
}
// updated_at is each transaction's now(); every other column is compared.
async function rows(db: PgQueryable) {
  return {
    lines: (
      await db.query(
        "SELECT order_id,line_id,amount::text AS amount,currency_code FROM support_order_affected_line_amounts ORDER BY order_id,line_id",
      )
    ).rows,
    currencies: (
      await db.query("SELECT order_id,currency_code FROM support_order_payment_currencies ORDER BY order_id")
    ).rows,
  };
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design.
async function quarantine(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
      )
    ).rows,
  };
}

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: () => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "affected-runner-"));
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
      const probe = async () => {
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
        proc.stdin.end(
          JSON.stringify({ ordering: source, payments: source, target, control, marker: config.marker }),
        );
        if (!(await done)) throw new Error("affected line amount runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 64) throw new Error("invalid runner receipt");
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
  "replays both stored subscriptions of the affected line amount group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing affected line amount fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_affected_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function publish(order: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId: "ordering.order-" + order,
          expectedVersion: "any",
          context,
          events: [{ eventType: "ordering.order.line-item-amounts-published", payload }],
        });
        return Number(fact!.globalPosition);
      }
      async function pay(payment: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId: "payments.payment-" + payment,
          expectedVersion: "any",
          context,
          events: [{ eventType: "payments.payment-created", payload }],
        });
        return Number(fact!.globalPosition);
      }
      const lines = (order: string, items: [string, string][]) => ({
        orderId: order,
        lineItems: items.map(([lineId, amount]) => ({ lineId, amount })),
      });
      const ts = (db = inc, c = otherControl, owner = "affected-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, source)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "affected-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Lines before their payment (no currency), a payment for two orders
        // with a padded, mixed-case code, then a republish that prices lines,
        // drops one and rounds amounts to the column's scale.
        await publish("ord_a", lines("ord_a", [["l1", "12.5"], ["l2", "0.005"], ["l3", "100"]]));
        await publish("ord_b", lines("ord_b", [["l1", "7.25"]]));
        await pay("pay_1", { orderIds: ["ord_a", "ord_b", "ord_none"], currencyCode: " \uFEFFUsD\t" });
        await publish("ord_a", lines("ord_a", [["l1", "13.999"], ["l3", "100.10"]]));
        await publish("ord_c", lines("ord_c", []));
        note("a", await probe());
        await ts();
        await parity();
        expect((await rows(native)).lines).toEqual([
          { order_id: "ord_a", line_id: "l1", amount: "14.00", currency_code: "usd" },
          { order_id: "ord_a", line_id: "l3", amount: "100.10", currency_code: "usd" },
          { order_id: "ord_b", line_id: "l1", amount: "7.25", currency_code: "usd" },
        ]);
        console.info("a: both subscriptions in order, pricing, removal and rounding");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await pay("pay_2", { orderIds: ["ord_b"], currencyCode: "EUR" });
        note("b-incumbent", String((await ts(native, control, "affected-incumbent")).processed));
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["affected-incumbent", "affected-incumbent"]);
        await publish("ord_b", lines("ord_b", [["l1", "8"], ["l2", "1"]]));
        await pay("pay_3", { orderIds: ["ord_a"], currencyCode: "gbp" });
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["affected-native", "affected-native"]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // An amount PostgreSQL refuses quarantines the Ordering stream on both;
        // that order's blocked stream stops the later Payments order in the same pass.
        await publish("ord_bad", lines("ord_bad", [["l1", "not a number"]]));
        await pay("pay_4", { orderIds: ["ord_bad"], currencyCode: "usd" });
        note("c", await probe());
        await ts();
        await parity();
        note(
          "c-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.projection_key, b.stream_id])),
        );
        console.info("c: a refused amount quarantines on both and halts the later order");

        // Payload shapes the incumbent reads loosely: missing line items and a
        // non-string currency throw (poison); numbers bind as their JavaScript text.
        await publish("ord_x", { orderId: "ord_x" });
        await pay("pay_5", { orderIds: ["ord_a"], currencyCode: 840 });
        await publish("ord_n", { orderId: "ord_n", lineItems: [{ lineId: 1, amount: 2.5 }, { lineId: "l2", amount: 1e21 }] });
        note("d", await probe());
        await ts();
        await parity();
        console.info("d: loosely typed payloads poison or bind as the incumbent's do");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Ordering then Payments.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0",
        "a=applied 5:4:0 5:1:0",
        "b-incumbent=1",
        "b-native=applied 8:1:0 8:1:0",
        // The blocked Ordering order stops Payments before it reads pay_4.
        "c=applied 10:1:1",
        'c-blocked=[["support-affected-line-amount-projection:ordering:v1","ordering.order-ord_bad"]]',
        "d=applied 13:2:3",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
