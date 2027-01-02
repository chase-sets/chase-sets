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
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as payments } from "../../../../index";
import { paymentsOrderInputSchemaSql } from "./order-input-schema";

const name = "payments_order_input_runner_parity";
const projection = "payments-order-input-projection";
const key = projection + ":ordering:v3";
const leaseName = "projection-group:payments." + projection;
// The manifest subscription's order.
const eventTypes = [
  "ordering.order.created",
  "ordering.order.pending-payment-recorded",
  "ordering.order.cancelled",
  "ordering.order.ready-for-fulfillment-recorded",
];
const roles = [
  "payments_order_input_source_reader",
  "payments_order_input_target_writer",
  "payments_order_input_lease_writer",
] as const;
const schemas = [
  "payments_order_input_events",
  "payments_order_input_native",
  "payments_order_input_control",
  "payments_order_input_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PAYMENTS_ORDER_INPUT_RUNNER_URL,
    marker = process.env.PAYMENTS_ORDER_INPUT_RUNNER_MARKER,
    binary = process.env.PAYMENTS_ORDER_INPUT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENTS_ORDER_INPUT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_order_input_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_order_input_runner_parity$/u.test(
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
    throw new Error("invalid payments order input runner fixture");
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
          [name, "payments-order-input-runner-parity:" + marker, roles, major],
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
    await target.query(composeModuleSchemaSql({ schemaSql: paymentsOrderInputSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO payments_order_input_source_reader",
  );
  // A pass inserts and updates order inputs; replay-only
  // recovery truncates nothing. The reset clears the subscription's ledger,
  // checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON payments_order_inputs TO payments_order_input_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO payments_order_input_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO payments_order_input_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO payments_order_input_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO payments_order_input_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Payments' order input subscription from its manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = payments.createServices(createProjectionAwarePool(target), {});
  const matches = payments.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "payments.order-input-projection",
    handlerKind: "projection",
    sourceContextName: "ordering",
    subscriptionVersion: 3,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("payments", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (payments.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "payments",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...payments,
          eventSubscriptions: payments.eventSubscriptions?.filter((s) => s.projectionName === projection),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the payments order input lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='ordering' AND subscription_version=3`,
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
// Every column as the server renders it. Every time comes from the fact, so
// the rows compare whole.
async function rows(db: PgQueryable) {
  return (
    await db.query<{ r: string }>("SELECT row_to_json(t)::text AS r FROM payments_order_inputs t ORDER BY order_id")
  ).rows.map((row) => JSON.parse(row.r) as Record<string, unknown>);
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
  const dir = await mkdtemp(join(tmpdir(), "payments-order-input-runner-"));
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
        if (!(await done)) throw new Error("payments order input runner exited without receipt");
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
  "replays stored Ordering facts into Payments' order inputs natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing payments order input fixture");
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
        tenantId: "tnt_payments_order_input_fixture",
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
      const stream = (id: string) => "ordering.order-" + id;
      const terms = (data: Record<string, unknown> = {}) => ({
        marketplaceSalesFeeAmount: "1.10",
        sellerNetAmount: "9.90",
        termsScheduleId: "sch_1",
        termsAgreementId: null,
        termsResolvedAt: "2026-11-01T00:00:00.000Z",
        ...data,
      });
      const created = (id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "ordering.order.created", {
          orderId: id,
          sourceType: "cart",
          sourceReferenceId: "crt_" + id,
          buyerAccountId: "buy_1",
          sellerAccountId: "sel_1",
          totalAmount: "12.34",
          commercialTermsSnapshot: terms(),
          ...data,
        } as JsonObject);
      const pending = (id: string, at: string) =>
        appendTo(stream(id), "ordering.order.pending-payment-recorded", {
          orderId: id,
          pendingPaymentAt: at,
          paymentDeadlineAt: "2026-12-09T00:00:00.000Z",
          paymentDeadlinePolicy: "standard",
        });
      const cancelled = (id: string, at: string) =>
        appendTo(stream(id), "ordering.order.cancelled", { orderId: id, cancelledAt: at, reason: "fixture" });
      const ready = (id: string, at: string) =>
        appendTo(stream(id), "ordering.order.ready-for-fulfillment-recorded", {
          orderId: id,
          readyForFulfillmentAt: at,
        });
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "payments-order-input-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "payments-order-input-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "payments-order-input-incumbent", async (ctx) => {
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
        // ord_a carries every optional member: a destination with a trimmed
        // email and a blank second line, evidence and plain lines, fee lines,
        // protection from the order before the snapshot, a seller payout
        // amount to normalize and a total PostgreSQL rounds. It records
        // pending payment and readiness, then is re-created, which resets
        // them. ord_b is bare, with number amounts and the order's shipping
        // allowance summed into the payout. ord_c records pending payment
        // before it exists (touching nothing), is created with a primitive
        // destination, skipped lines and falsy members, then cancelled at an
        // offset time. ord_e is created on a stream outside ordering.order-.
        // Another Ordering type passes by.
        await created("ord_a", {
          totalAmount: "10.005",
          salesTaxAmount: "0.80",
          shippingAllowanceAmount: "4.00",
          shippingOverageAmount: "1.25",
          protectionAmount: "2.00",
          authenticityPlanSnapshot: { feeAmount: "3.50" },
          shippingDestinationSnapshot: {
            name: "Ada",
            line1: "1 Main",
            line2: "",
            city: "Austin",
            state: "TX",
            postalCode: "78701",
            country: "US",
            email: " Ada@Example.com ",
            phone: "x",
          },
          lines: [
            { lineId: "l1", itemTitle: "Card", listingEvidenceSnapshot: { photos: [1.5, "p"] }, quantity: 2 },
            { lineId: "l2", itemTitle: "Plain" },
            { lineId: "l3", itemTitle: null, listingEvidenceSnapshot: "slab" },
          ],
          commercialTermsSnapshot: terms({
            marketplaceSalesFeeLines: [{ lineId: "l1", bps: 1000 }],
            sellerItemNetAmount: "8.90",
            sellerShippingPayoutAmount: "3.00",
            protectionAmount: "9.99",
            protectionAllowanceAmount: "0.50",
            sellerPayoutAmount: " 012.9 ",
            shippingAllowancePercentageBps: 750,
            termsAgreementId: "agr_1",
          }),
        });
        await pending("ord_a", "2026-12-02T09:00:00.000Z");
        await ready("ord_a", "2026-12-02T10:00:00.000Z");
        await created("ord_b", {
          totalAmount: 5,
          shippingAllowanceAmount: "2.5",
          commercialTermsSnapshot: terms({ marketplaceSalesFeeAmount: 1.1, sellerNetAmount: "9.9" }),
        });
        await pending("ord_c", "2026-12-02T11:00:00.000Z");
        await created("ord_c", {
          sourceType: null,
          salesTaxAmount: null,
          authenticityPlanSnapshot: "basic",
          shippingDestinationSnapshot: "a@b.co",
          lines: ["x", 3, [1], { listingEvidenceSnapshot: 0 }, { lineId: 7, listingEvidenceSnapshot: [] }],
          commercialTermsSnapshot: terms({
            marketplaceSalesFeeLines: "none",
            shippingAllowancePercentageBps: 0,
            sellerShippingPayoutAmount: "0",
          }),
        });
        await cancelled("ord_c", "2026-12-03T09:30:00+02:00");
        await created("ord_a");
        await appendTo(stream("ord_a"), "ordering.order.reservation-confirmed", { orderId: "ord_a" });
        await created("ord_e", {}, "other.order-ord_e");
        note("a", await probe());
        await ts("a");
        await parity();
        const a = await rows(native);
        expect(
          a.map((r) => [
            r.order_id,
            r.status,
            r.total_amount,
            r.buyer_email,
            r.seller_payout_amount,
            r.shipping_allowance_percentage_bps,
          ]),
        ).toEqual([
          ["ord_a", "pending-reservation", 12.34, null, 9.9, 500],
          ["ord_b", "pending-reservation", 5, null, 12.4, 500],
          ["ord_c", "cancelled", 12.34, null, 9.9, 0],
          ["ord_e", "pending-reservation", 12.34, null, 9.9, 500],
        ]);
        expect([
          a[2]!.shipping_destination_snapshot,
          a[2]!.listing_evidence_snapshots,
          a[2]!.marketplace_sales_fee_lines,
        ]).toEqual([{}, [{ lineId: 7, listingEvidenceSnapshot: [] }], "none"]);
        console.info("a: upserts, re-creation, statuses, an early update, defaults, a foreign stream and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await ready("ord_e", "2026-12-04T00:00:00Z");
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "payments-order-input-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        // ord_a's full creation again, now on the native side.
        await created("ord_a", {
          totalAmount: "10.005",
          shippingDestinationSnapshot: { name: null, line2: "Apt 2", email: " ", city: 0 },
          lines: [{ lineId: "l1", itemTitle: "Card", listingEvidenceSnapshot: { photos: [1.5, "p"] } }],
          commercialTermsSnapshot: terms({ sellerPayoutAmount: " 012.9 ", shippingAllowancePercentageBps: 750 }),
        });
        await pending("ord_a", "2026-12-05T00:00:00Z");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "payments-order-input-native" });
        await ts("b");
        await parity();
        const b = (await rows(native))[0]!;
        expect([b.status, b.total_amount, b.seller_payout_amount, b.shipping_destination_snapshot]).toEqual([
          "pending-payment",
          10.01,
          12.9,
          { name: null, line2: "Apt 2", city: 0, email: " " },
        ]);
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
        // incumbent's own sync does on its target.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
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

        // The handler's throws and PostgreSQL's rejections, each on its own
        // stream: text lines (deferring a later valid creation), an email
        // that is not a string, a missing buyer, a total that is not a number,
        // a total numeric(12,2) cannot hold, a null commercial terms snapshot,
        // a seller payout amount with three places, a null line after an
        // evidence line and a basis-point value that is not an integer. Each
        // quarantines its stream while ord_a keeps moving.
        await created("q1", { lines: "ab" });
        await created("q1");
        await created("q2", { shippingDestinationSnapshot: { email: 5 } });
        await created("q3", { buyerAccountId: null });
        await created("q4", { totalAmount: "abc" });
        await created("q5", { totalAmount: 1e21 });
        await created("q6", { commercialTermsSnapshot: null });
        await created("q7", { commercialTermsSnapshot: terms({ sellerPayoutAmount: "1.001" }) });
        await created("q8", { lines: [{ listingEvidenceSnapshot: 1 }, null] });
        await created("q9", { commercialTermsSnapshot: terms({ shippingAllowancePercentageBps: 7.5 }) });
        await ready("ord_a", "2026-12-06T00:00:00Z");
        note("d", await probe());
        await ts("d");
        await parity();
        expect((await rows(native)).map((r) => r.order_id)).toEqual(["ord_a", "ord_b", "ord_c", "ord_e"]);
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
            leased(otherControl, "payments-order-input-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(stream("q2"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: the handler's throws and PostgreSQL's rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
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
        "a=applied 10 9",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 13 2",
        "r=applied 13 12",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 13 0",
        "g-steps=reset,completed",
        "g-after=applied 13 0",
        // Four rejections, five throws, the creation q1 defers and ord_a's readiness.
        "d=applied 24 11",
        'd-blocked=[["ordering.order-q1",1],["ordering.order-q2",0],["ordering.order-q3",0],["ordering.order-q4",0],["ordering.order-q5",0],["ordering.order-q6",0],["ordering.order-q7",0],["ordering.order-q8",0],["ordering.order-q9",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'payments.payments-order-input-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
