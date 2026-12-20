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
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { module as pricingModule } from "../../../../index";

const name = "pricing_shipping_evidence_runner_parity";
const projection = "pricing-shipping-evidence-projection";
const keys = [projection + ":ordering:v1", projection + ":payments:v1", projection + ":fulfillment:v1"] as const;
const leaseName = "projection-group:pricing." + projection;
// Each source's facts live in their own schema, read by their own role.
const roles = [
  "shipping_ordering_reader",
  "shipping_target_writer",
  "shipping_lease_writer",
  "shipping_payments_reader",
  "shipping_fulfillment_reader",
] as const;
const schemas = [
  "shipping_ordering_events",
  "shipping_native",
  "shipping_control",
  "shipping_payments_events",
  "shipping_fulfillment_events",
  "shipping_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.PRICING_SHIPPING_EVIDENCE_RUNNER_URL,
    marker = process.env.PRICING_SHIPPING_EVIDENCE_RUNNER_MARKER,
    binary = process.env.PRICING_SHIPPING_EVIDENCE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_SHIPPING_EVIDENCE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_shipping_evidence_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_shipping_evidence_runner_parity$/u.test(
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
    throw new Error("invalid shipping evidence runner fixture");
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
          [name, "pricing-shipping-evidence-runner-parity:" + marker, roles, major],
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
  const [ordering, native, control, payments, fulfillment, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [ordering, payments, fulfillment]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Positions do not overlap, so each checkpoint names the source its member read.
  await payments.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  await fulfillment.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 2001");
  // Pricing's full schema: the evidence table is among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(pricingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [events, role] of [
    [ordering, "shipping_ordering_reader"],
    [payments, "shipping_payments_reader"],
    [fulfillment, "shipping_fulfillment_reader"],
  ] as const)
    await events.query(`GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${role}`);
  // The writer only inserts into the group's table; replay-only recovery truncates nothing.
  await native.query(`GRANT SELECT,INSERT ON pricing_shipping_evidence TO shipping_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO shipping_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO shipping_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO shipping_lease_writer",
  );
  return { ordering, payments, fulfillment, native, control, inc, otherControl, passwords };
}

type Sources = { ordering: PgTransactionalPool; payments: PgTransactionalPool; fulfillment: PgTransactionalPool };
// The worker builds the three subscriptions from Pricing's manifest; each reads its source from its own schema here so
// the native side can hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
  const matches = pricingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(["ordering", "payments", "fulfillment"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("pricing", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const groups = (pricingModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "pricing",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...pricingModule,
          eventSubscriptions: pricingModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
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
  if (!result.acquired) throw new Error("incumbent could not acquire the shipping evidence lease");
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
// Every column: the fact as jsonb renders it, the time as the server renders it.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT subject_id,event_id,fact::text AS fact,recorded_at::text AS recorded_at
        FROM pricing_shipping_evidence ORDER BY subject_id,event_id`,
    )
  ).rows;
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
  const dir = await mkdtemp(join(tmpdir(), "shipping-evidence-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [ordering, target, control, payments, fulfillment] = roles.map((role, i) => {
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
          JSON.stringify({ ordering, payments, fulfillment, target, control, marker: config.marker, ...input }),
        );
        if (!(await done)) throw new Error("shipping evidence runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 96) throw new Error("invalid runner receipt");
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
  "replays all three stored subscriptions of the shipping evidence group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing shipping evidence fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl } = fixture;
      const sources = { ordering: fixture.ordering, payments: fixture.payments, fulfillment: fixture.fulfillment };
      const stores = {
        ordering: createPostgresEventStore({ pool: fixture.ordering }),
        payments: createPostgresEventStore({ pool: fixture.payments }),
        fulfillment: createPostgresEventStore({ pool: fixture.fulfillment }),
      };
      const context = {
        tenantId: "tnt_shipping_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function append(source: keyof typeof stores, streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await stores[source].appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const order = (kind: "created" | "cancelled", id: string, payload: JsonObject) =>
        append("ordering", "ordering.order-" + id, "ordering.order." + kind, payload);
      const payment = (kind: "captured" | "refunded" | "disputed", id: string, payload: JsonObject) =>
        append("payments", "payments.payment-" + id, "payments.payment-" + kind, payload);
      const shipment = (kind: string, id: string, payload: JsonObject) =>
        append("fulfillment", "fulfillment.shipment-" + id, "fulfillment.shipment." + kind, payload);
      const label = (id: string, payload: JsonObject) =>
        shipment("label-attached", id, {
          shipmentId: id,
          postageProviderLabelId: " lbl_" + id + "\n",
          postageProviderMode: "production",
          postageAmountCents: 612,
          postageCurrency: "usd",
          ...payload,
        });
      const ts = (db = inc, c = otherControl, owner = "shipping-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "shipping-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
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
        await leased(otherControl, "shipping-incumbent", (ctx) =>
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

        // Orders with padded and unreadable money, a falsy seller and no
        // lines; a capture over repeated, unpaid and doubly paid orders and a
        // non-Stripe capture; refunds and disputes with a repeated and a
        // number order; shipments with one package, several and an odd plan;
        // package counts, a cancellation, labels in production and test mode
        // with odd amounts, a void and settled and pending label refunds.
        await order("created", "ord_1", {
          orderId: "ord_1",
          sellerAccountId: "acc_1",
          itemSubtotalAmount: " 12.30 ",
          shippingChargeAmount: "4.5",
          lines: [{ lineId: "l1" }, { lineId: "l2" }],
        });
        await order("created", "ord_2", {
          orderId: "ord_2",
          sellerAccountId: "acc_2",
          itemSubtotalAmount: "1e3",
          lines: [{}],
        });
        await order("created", "ord_3", { orderId: "ord_3", sellerAccountId: "", lines: [{}] });
        await order("created", "ord_4", { orderId: "ord_4", sellerAccountId: "acc_4", lines: [] });
        await order("cancelled", "ord_2", { orderId: "ord_2" });
        await payment("captured", "pay_1", {
          orderIds: ["ord_1", "ord_2", "ord_1", "ord_3", "ord_9"],
          processorName: "stripe",
          currencyCode: "usd",
          sellerPayouts: [
            { orderId: "ord_1", sellerAccountId: "acc_1", sellerShippingPayoutAmount: "3.99" },
            { orderId: "ord_2", sellerAccountId: "acc_2" },
            { orderId: "ord_3" },
            { orderId: "ord_3" },
            "ord_9",
          ],
        });
        await payment("captured", "pay_2", {
          orderIds: ["ord_4"],
          processorName: "paypal",
          currencyCode: "usd",
          sellerPayouts: [{ orderId: "ord_4", sellerAccountId: "acc_4" }],
        });
        await payment("refunded", "pay_1", { orderIds: ["ord_1", "ord_1", 7] });
        await payment("disputed", "pay_3", { orderIds: ["ord_4"] });
        await shipment("created", "shp_1", {
          orderId: "ord_1",
          sellerAccountId: "acc_1",
          shipmentId: "shp_1",
          shippingPlanSnapshot: { packageCount: 1, packages: [{ packageId: "pkg_1" }] },
          lines: [{ orderLineId: "l1", quantity: 2 }, { orderLineId: "l2" }, 4],
        });
        await shipment("created", "shp_2", {
          orderId: "ord_4",
          sellerAccountId: "acc_4",
          shipmentId: "shp_2",
          shippingPlanSnapshot: { packageCount: 2, packages: [{ packageId: "a" }, { packageId: "b" }] },
          lines: [],
        });
        await shipment("created", "shp_3", {
          orderId: "ord_4",
          shipmentId: "shp_3",
          shippingPlanSnapshot: { packageCount: 1, packages: [{}] },
          lines: [[]],
        });
        await shipment("package-prepared", "shp_1", { shipmentId: "shp_1", packageCount: 1 });
        await shipment("cancelled", "shp_2", { shipmentId: "shp_2" });
        await label("shp_1", {});
        await label("shp_3", { postageProviderMode: "test" });
        await label("shp_4", { postageAmountCents: { amount: 6.12, scale: [2] }, postageCurrency: "eur" });
        await label("shp_5", { postageProviderLabelId: "  " });
        await shipment("label-voided", "shp_1", { shipmentId: "shp_1" });
        await shipment("label-refund-status-recorded", "shp_1", {
          shipmentId: "shp_1",
          postageProviderLabelId: "lbl_shp_1",
          refundStatus: "refunded",
        });
        await shipment("label-refund-status-recorded", "shp_4", {
          shipmentId: "shp_4",
          postageProviderLabelId: "lbl_shp_4",
          refundStatus: "rejected",
        });
        await shipment("label-refund-status-recorded", "shp_5", {
          shipmentId: "shp_5",
          postageProviderLabelId: "lbl_shp_5",
          refundStatus: "submitted",
        });
        // Untyped shapes read as JavaScript reads them: a numeric seller, a
        // string's length and code points, mixed capture ids, array and object
        // subjects bound by node-postgres, and package members by index.
        await order("created", "ord_20", { orderId: ["ord_20", null, 'q"\\'], sellerAccountId: 7, lines: "ab" });
        await payment("refunded", "pay_20", { orderIds: "ab" });
        await payment("captured", "pay_21", {
          orderIds: [2, 2.0, "2"],
          processorName: "stripe",
          currencyCode: "usd",
          sellerPayouts: [
            { orderId: 2, sellerAccountId: "acc_n" },
            { orderId: "2", sellerAccountId: "acc_s" },
          ],
        });
        await shipment("created", "shp_20", {
          orderId: { b: 1, "10": 2 },
          shipmentId: "shp_20",
          shippingPlanSnapshot: { packageCount: 1, packages: "p" },
          lines: [],
        });
        await shipment("created", "shp_21", {
          orderId: "ord_21",
          shipmentId: "shp_21",
          shippingPlanSnapshot: { packageCount: 1, packages: { length: 1, "0": { packageId: "pkg_o" } } },
          lines: [],
        });
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(a).toHaveLength(27);
        const facts = a.map((r) => JSON.parse(r.fact as string) as { kind: string });
        expect(facts.filter((f) => f.kind === "payout")).toEqual([
          { kind: "payout", seller: "acc_n", currency: "USD", shipping: -1 },
          { kind: "payout", seller: "acc_1", currency: "USD", shipping: 399 },
          { kind: "payout", seller: "acc_2", currency: "USD", shipping: -1 },
        ]);
        console.info("a: every fact kind across the three members");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await order("created", "ord_5", { orderId: "ord_5", sellerAccountId: "acc_5", lines: [{}] });
        await payment("disputed", "pay_4", { orderIds: ["ord_5"] });
        await shipment("cancelled", "shp_6", { shipmentId: "shp_6" });
        note("b-incumbent", String((await ts(native, control, "shipping-incumbent")).processed));
        // The incumbent target takes the same batch, so both apply the sources' facts in the same interleaving.
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "shipping-incumbent",
          "shipping-incumbent",
          "shipping-incumbent",
        ]);
        await order("cancelled", "ord_5", { orderId: "ord_5" });
        await payment("disputed", "pay_5", { orderIds: ["ord_5"] });
        await shipment("package-prepared", "shp_6", { shipmentId: "shp_6", packageCount: 3 });
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "shipping-native",
          "shipping-native",
          "shipping-native",
        ]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay all three subscriptions to the incumbent's
        // rows, then settle revision 1, as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[2]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker resets and replays the whole group to the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it, as the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "shipping-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays all three subscriptions");

        // Fulfillment, the last member: PostgreSQL's rejection of a null
        // subject and the incumbent's throws (a numeric label, a shipment
        // without lines) quarantine their streams on both; a later fact on a
        // quarantined stream is deferred and valid ones apply.
        await order("cancelled", "ord_6", { orderId: "ord_6" });
        await payment("disputed", "pay_6", { orderIds: ["ord_6"] });
        await shipment("cancelled", "shp_7", {});
        await label("shp_8", { postageProviderLabelId: 7 });
        await shipment("created", "shp_9", { orderId: "ord_6", shipmentId: "shp_9" });
        await shipment("cancelled", "shp_9", { shipmentId: "shp_9" });
        await shipment("cancelled", "shp_10", { shipmentId: "shp_10" });
        note("c", await probe());
        await ts();
        await parity();
        console.info("c: Fulfillment's rejection and throws quarantine the same streams");

        // A capture's currency outside ASCII stalls Payments after Ordering
        // committed its page; the lease is released and the incumbent applies
        // it on handback.
        const before = await checkpoints(native);
        await order("cancelled", "ord_10", { orderId: "ord_10" });
        await payment("captured", "pay_10", {
          orderIds: ["ord_10"],
          processorName: "stripe",
          currencyCode: "\uFB00",
          sellerPayouts: [{ orderId: "ord_10", sellerAccountId: "acc_10" }],
        });
        await shipment("cancelled", "shp_11", { shipmentId: "shp_11" });
        note("d-stall", await probe());
        const stalled = await checkpoints(native);
        const position = (c: typeof before, key: string) => Number(c.find((r) => r.checkpoint_key === key)!.pos);
        expect(position(stalled, keys[0])).toBeGreaterThan(position(before, keys[0]));
        expect(position(stalled, keys[1])).toEqual(position(before, keys[1]));
        expect(position(stalled, keys[2])).toEqual(position(before, keys[2]));
        note("d-incumbent", String((await ts(native, control, "shipping-incumbent")).processed));
        await shipment("cancelled", "shp_12", { shipmentId: "shp_12" });
        note("d-resume", await probe());
        await ts();
        await parity();
        console.info("d: a later member's stall keeps the earlier member's page and hands back");

        // Payments: a null subject after an earlier write of the same refund
        // rolls the fact back, and a currency that is not text throws; the
        // blocked Payments streams halt Fulfillment on both.
        await order("cancelled", "ord_8", { orderId: "ord_8" });
        await payment("refunded", "pay_7", { orderIds: ["ord_8", null] });
        await payment("captured", "pay_8", {
          orderIds: ["ord_8"],
          processorName: "stripe",
          currencyCode: 840,
          sellerPayouts: [{ orderId: "ord_8" }],
        });
        await payment("disputed", "pay_9", { orderIds: ["ord_8"] });
        await shipment("cancelled", "shp_13", { shipmentId: "shp_13" });
        note("e", await probe());
        await ts();
        await parity();
        console.info("e: Payments' rejection and throw quarantine the same streams and halt Fulfillment");

        // Ordering: a missing order id and unreadable money; the blocked
        // Ordering streams halt both later members on both.
        await order("cancelled", "ord_11", {});
        await order("created", "ord_12", {
          orderId: "ord_12",
          sellerAccountId: "acc_12",
          itemSubtotalAmount: 12,
          lines: [{}],
        });
        await order("cancelled", "ord_12", { orderId: "ord_12" });
        await payment("disputed", "pay_11", { orderIds: ["ord_12"] });
        note("e2", await probe());
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        console.info("e2: Ordering's rejection and throw halt both later members");
        // An operator's retry of a blocked stream of each member re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["ordering.order-ord_11", keys[0]],
          ["payments.payment-pay_7", keys[1]],
          ["fulfillment.shipment-shp_8", keys[2]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: "payments.payment-pay_1", checkpoint: keys[1] }));
        note("r-retry-foreign", await probe({ retry: "payments.payment-pay_7", checkpoint: "other:payments:v1" }));
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "shipping-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, and neither completes the rebuild.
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
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// Each member's receipt is checkpoint:processed:blocked, Ordering, Payments then Fulfillment; their positions start at
// 1, 1001 and 2001, so each checkpoint shows the source its member read.
const RECEIPTS = [
  "empty=applied 0:0:0 0:0:0 0:0:0",
  "a=applied 6:6:0 1006:6:0 2015:15:0",
  "b-incumbent=3",
  "b-native=applied 8:1:0 1008:1:0 2017:1:0",
  // A lost marker resets and replays all three members in one step and settles, as the incumbent's sync does; an
  // operator rebuild does the same.
  "f-steps=reset,completed 8:8:0 1008:8:0 2017:17:0",
  "f-incumbent=completed",
  "f-current=current",
  "f-after=applied 8:0:0 1008:0:0 2017:0:0",
  "g-steps=reset,completed 8:8:0 1008:8:0 2017:17:0",
  "g-after=applied 8:0:0 1008:0:0 2017:0:0",
  // The null subject and two throws block three Fulfillment streams and defer shp_9's cancellation.
  "c=applied 9:1:0 1009:1:0 2022:5:3",
  // Payments' refused page rolls back only its own member; Ordering's page stands.
  "d-stall=page refused",
  "d-incumbent=2",
  "d-resume=applied 10:0:0 1010:0:0 2024:1:3",
  // Blocked Payments streams stop the group before Fulfillment reads shp_13; blocked Ordering streams before both.
  "e=applied 11:1:0 1013:3:2",
  "e2=applied 14:3:2",
  'e-blocked=[["fulfillment.shipment-shp_7",0],["fulfillment.shipment-shp_8",0],["fulfillment.shipment-shp_9",1],' +
    '["ordering.order-ord_11",0],["ordering.order-ord_12",1],["payments.payment-pay_7",0],["payments.payment-pay_8",0]]',
  // Retrying a blocked stream on each member re-applies its fact, which still fails.
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry-none=already resolved",
  "r-retry-foreign=retry refused",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  // The native replay stops at the unported capture the incumbent applied on handback; the incumbent at its blocked
  // streams.
  "h-steps=reset,recovery database error",
  "h-incumbent=Projection group 'pricing.pricing-shipping-evidence-projection' cannot complete rebuild with blocked streams.",
];
