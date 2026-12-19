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
// Ordering and Payments facts live in separate source schemas, each with its own reader.
const roles = [
  "affected_source_reader",
  "affected_target_writer",
  "affected_lease_writer",
  "affected_payments_reader",
] as const;
const schemas = [
  "affected_events",
  "affected_native",
  "affected_control",
  "affected_payments_events",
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
  const [source, native, control, paySource, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [source, paySource]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Payments positions start past any Ordering position, so each checkpoint names the source its member read.
  await paySource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql({ schemaSql: supportSourceProjectionSchemaSql }));
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO affected_source_reader",
  );
  await paySource.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO affected_payments_reader",
  );
  // The writer owns only the group's two tables and the subscription runtime.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${owned.join(",")} TO affected_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO affected_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO affected_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO affected_lease_writer",
  );
  return { source, paySource, native, control, inc, otherControl, passwords };
}

type Sources = { ordering: PgTransactionalPool; payments: PgTransactionalPool };
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const matches = platformOperations.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(["ordering", "payments"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("platform-operations", target, sources[s.sourceContextName as keyof Sources], s),
  );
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

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "affected-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control, payments] = roles.map((role, i) => {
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
        proc.stdin.end(
          JSON.stringify({ ordering: source, payments, target, control, marker: config.marker, ...input }),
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
      const { source, paySource, native, control, inc, otherControl } = fixture;
      const sources = { ordering: source, payments: paySource };
      const store = createPostgresEventStore({ pool: source });
      const payStore = createPostgresEventStore({ pool: paySource });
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
        const [fact] = await payStore.appendToStream({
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
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "affected-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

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
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "affected-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Lines before their payment (no currency), a payment for two orders
        // with a padded, mixed-case code, then a republish that prices lines,
        // drops one and rounds amounts to the column's scale.
        await publish(
          "ord_a",
          lines("ord_a", [
            ["l1", "12.5"],
            ["l2", "0.005"],
            ["l3", "100"],
          ]),
        );
        await publish("ord_b", lines("ord_b", [["l1", "7.25"]]));
        await pay("pay_1", { orderIds: ["ord_a", "ord_b", "ord_none"], currencyCode: " \uFEFFUsD\t" });
        await publish(
          "ord_a",
          lines("ord_a", [
            ["l1", "13.999"],
            ["l3", "100.10"],
          ]),
        );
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
        // Each source has a new fact, so the incumbent claims both checkpoints.
        await publish("ord_d", lines("ord_d", [["l1", "2"]]));
        await pay("pay_2", { orderIds: ["ord_b"], currencyCode: "EUR" });
        note("b-incumbent", String((await ts(native, control, "affected-incumbent")).processed));
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["affected-incumbent", "affected-incumbent"]);
        await publish(
          "ord_b",
          lines("ord_b", [
            ["l1", "8"],
            ["l2", "1"],
          ]),
        );
        await pay("pay_3", { orderIds: ["ord_a"], currencyCode: "gbp" });
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["affected-native", "affected-native"]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay both subscriptions to the incumbent's rows,
        // then settle revision 1, as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker resets and replays the whole group to the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it, as
        // the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "affected-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays both subscriptions");

        // Numbers bind as their JavaScript text and reach rows; a non-string
        // currency throws and poisons only that Payments stream.
        await publish("ord_n", {
          orderId: "ord_n",
          lineItems: [
            { lineId: 1, amount: 2.5 },
            { lineId: "l2", amount: 3 },
          ],
        });
        await pay("pay_5", { orderIds: ["ord_a"], currencyCode: 840 });
        await pay("pay_6", { orderIds: ["ord_n"], currencyCode: "CAD" });
        note("c", await probe());
        await ts();
        await parity();
        expect((await rows(native)).lines.filter((l) => l.order_id === "ord_n")).toEqual([
          { order_id: "ord_n", line_id: "1", amount: "2.50", currency_code: "cad" },
          { order_id: "ord_n", line_id: "l2", amount: "3.00", currency_code: "cad" },
        ]);
        expect((await quarantine(native)).blocked.map((b) => [b.projection_key, b.stream_id])).toEqual([
          [keys[1], "payments.payment-pay_5"],
        ]);
        // An operator's retry of the poisoned Payments stream on each side
        // re-applies the same fact, which still fails; retry counts match. A
        // stream with nothing blocked, and a checkpoint outside the group, too.
        note("c-retry", await probe({ retry: "payments.payment-pay_5", checkpoint: keys[1] }));
        note("c-retry-none", await probe({ retry: "ordering.order-ord_a", checkpoint: keys[0] }));
        note("c-retry-foreign", await probe({ retry: "payments.payment-pay_5", checkpoint: "other:payments:v1" }));
        note(
          "c-retry-incumbent",
          (
            await leased(otherControl, "affected-incumbent", (ctx) =>
              incumbent(inc, sources)
                .subscriptionRunners.find((r) => r.checkpointKey === keys[1])!
                .retryBlockedStream("payments.payment-pay_5", ctx),
            )
          ).state,
        );
        await parity();
        console.info("c: numbers bind as text and a non-string currency poisons Payments; retries match");

        // Order ids stored as a string stall Payments after Ordering committed
        // its page; the lease is released and the incumbent applies the fact.
        const before = await checkpoints(native);
        await publish("ord_s", lines("ord_s", [["l1", "1"]]));
        await pay("pay_7", { orderIds: "ab", currencyCode: "usd" });
        note("d-stall", await probe());
        const stalled = await checkpoints(native);
        expect(Number(stalled[0]!.pos)).toBeGreaterThan(Number(before[0]!.pos));
        expect(stalled[1]!.pos).toEqual(before[1]!.pos);
        note("d-incumbent", String((await ts(native, control, "affected-incumbent")).processed));
        await ts();
        await parity();
        console.info("d: a later member's stall keeps the earlier member's page and hands back");

        // A later holder's fencing token on the Payments checkpoint, on both
        // targets: each side's Payments member is refused its checkpoint save
        // and keeps the later holder's row, as the incumbent's stale-token
        // check does, while Ordering advances under the group lease. Rows and
        // the ledger written before the refused save match on both sides.
        const holder = async (db: PgQueryable) =>
          (
            await db.query<{ owner: string | null; token: string | null }>(
              `SELECT lease_owner_id AS owner, lease_fencing_token::text AS token FROM event_subscription_checkpoints
                WHERE checkpoint_key=$1`,
              [keys[1]],
            )
          ).rows[0]!;
        const take = (db: PgQueryable, owner: string | null, token: string | null) =>
          db.query(
            `UPDATE event_subscription_checkpoints SET lease_owner_id=$2, lease_fencing_token=$3::bigint
              WHERE checkpoint_key=$1`,
            [keys[1], owner, token],
          );
        const held = { native: await holder(native), inc: await holder(inc) };
        const before2 = await checkpoints(native);
        for (const db of [native, inc]) await take(db, "later-holder", "9000000000000");
        await publish("ord_f", lines("ord_f", [["l1", "4"]]));
        await pay("pay_8", { orderIds: ["ord_f"], currencyCode: "usd" });
        note("d2-fenced", await probe());
        await expect(ts()).rejects.toThrow(/rejected stale lease fencing token/u);
        const after2 = await checkpoints(native);
        expect(Number(after2[0]!.pos)).toBeGreaterThan(Number(before2[0]!.pos));
        expect(after2[1]).toEqual({ ...before2[1], owner: "later-holder" });
        await parity();
        for (const [db, h] of [
          [native, held.native],
          [inc, held.inc],
        ] as const)
          await take(db, h.owner, h.token);
        note("d2-resume", await probe());
        await ts();
        await parity();
        console.info(
          "d2: a later holder's checkpoint token refuses only that member's checkpoint, as the incumbent does",
        );

        // Refused and overflowing amounts and missing line items quarantine their Ordering
        // streams on both; the blocked order stops the later Payments order.
        await publish("ord_bad", lines("ord_bad", [["l1", "not a number"]]));
        await publish("ord_o", { orderId: "ord_o", lineItems: [{ lineId: "l1", amount: 1e21 }] });
        await publish("ord_x", { orderId: "ord_x" });
        await pay("pay_4", { orderIds: ["ord_bad"], currencyCode: "usd" });
        note("e", await probe());
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.projection_key, b.stream_id])),
        );
        console.info("e: refused amounts quarantine on both and halt the later order");

        // A lost marker with blocked streams: both reset and replay, and
        // neither completes the rebuild. The native replay stops at the stored
        // string order ids the incumbent applied on handback; the incumbent
        // refuses to settle with blocked streams.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Ordering then Payments;
      // Payments positions start at 1001, so each checkpoint shows the source its member read.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0",
        "a=applied 4:4:0 1001:1:0",
        "b-incumbent=2",
        "b-native=applied 6:1:0 1003:1:0",
        "f-steps=reset,completed 6:6:0 1003:3:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 6:0:0 1003:0:0",
        "g-steps=reset,completed 6:6:0 1003:3:0",
        "g-after=applied 6:0:0 1003:0:0",
        "c=applied 7:1:0 1005:2:1",
        "c-retry=still blocked",
        "c-retry-none=already resolved",
        "c-retry-foreign=retry refused",
        "c-retry-incumbent=still-blocked",
        // Payments' refused page rolls back only its own member; Ordering's page stands.
        "d-stall=page refused",
        "d-incumbent=1",
        // A later holder's token refuses the Payments checkpoint save; Ordering's page stands.
        "d2-fenced=page refused",
        "d2-resume=applied 9:0:0 1007:1:1",
        // The blocked Ordering orders stop Payments before it reads pay_4.
        "e=applied 12:3:3",
        'e-blocked=[["support-affected-line-amount-projection:ordering:v1","ordering.order-ord_bad"],' +
          '["support-affected-line-amount-projection:ordering:v1","ordering.order-ord_o"],' +
          '["support-affected-line-amount-projection:ordering:v1","ordering.order-ord_x"],' +
          '["support-affected-line-amount-projection:payments:v1","payments.payment-pay_5"]]',
        // The native replay stops at the string order ids; the incumbent at its blocked streams.
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'platform-operations.support-affected-line-amount-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
