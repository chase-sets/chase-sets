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
import { reviewOpportunityFactType } from "@chase-sets/event-core/review-opportunity-facts";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as orderingModule } from "../../../../index";

const name = "ordering_review_opportunity_runner_parity";
const projection = "ordering-order-review-opportunity-projection";
// The group's members in manifest order.
const keys = [
  projection + ":ordering:v2",
  projection + ":fulfillment:v2",
  projection + ":platform-operations:v2",
  projection + ":marketplace:v2",
] as const;
const leaseName = "projection-group:ordering." + projection;
// Ordering, Fulfillment, Platform Operations and Marketplace facts live in separate source schemas, each with its own reader.
const roles = [
  "review_opp_ordering_reader",
  "review_opp_target_writer",
  "review_opp_lease_writer",
  "review_opp_fulfillment_reader",
  "review_opp_support_reader",
  "review_opp_marketplace_reader",
] as const;
const schemas = [
  "review_opp_ordering_events",
  "review_opp_native",
  "review_opp_control",
  "review_opp_fulfillment_events",
  "review_opp_support_events",
  "review_opp_marketplace_events",
  "review_opp_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");
// The tables the handler writes. The group also owns the eligibility pages,
// which it never touches, and its replay-only reset truncates nothing.
const written = [
  "ordering_order_review_shipment_sources",
  "ordering_order_review_support_request_sources",
  "ordering_order_review_pages",
  "ordering_order_review_opportunity_pages",
  "ordering_order_review_opportunity_sources",
] as const;

function configuration() {
  const url = process.env.ORDERING_REVIEW_OPPORTUNITY_RUNNER_URL,
    marker = process.env.ORDERING_REVIEW_OPPORTUNITY_RUNNER_MARKER,
    binary = process.env.ORDERING_REVIEW_OPPORTUNITY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.ORDERING_REVIEW_OPPORTUNITY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/ordering_review_opportunity_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/ordering_review_opportunity_runner_parity$/u.test(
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
    throw new Error("invalid review opportunity runner fixture");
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
          [name, "ordering-review-opportunity-runner-parity:" + marker, roles, major],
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
  const [orderSource, native, control, shipSource, supportSource, marketSource, inc, otherControl] = schemas.map(
    (schema) => schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [orderSource, shipSource, supportSource, marketSource])
    await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Fulfillment positions start at 1001, Platform Operations at 2001 and
  // Marketplace at 3001, so each checkpoint names the source its member read.
  await shipSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  await supportSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 2001");
  await marketSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 3001");
  // Ordering's full schema: the group's six tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(orderingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [events, reader] of [
    [orderSource, "review_opp_ordering_reader"],
    [shipSource, "review_opp_fulfillment_reader"],
    [supportSource, "review_opp_support_reader"],
    [marketSource, "review_opp_marketplace_reader"],
  ] as const)
    await events.query("GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO " + reader);
  // The writer owns only the tables the handler writes and the subscription runtime.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${written.join(",")} TO review_opp_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO review_opp_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO review_opp_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO review_opp_lease_writer",
  );
  return { orderSource, shipSource, supportSource, marketSource, native, control, inc, otherControl, passwords };
}

type Sources = {
  ordering: PgTransactionalPool;
  fulfillment: PgTransactionalPool;
  "platform-operations": PgTransactionalPool;
  marketplace: PgTransactionalPool;
};
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = orderingModule.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  });
  const matches = orderingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual([
    "fulfillment",
    "marketplace",
    "ordering",
    "platform-operations",
  ]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("ordering", target, sources[s.sourceContextName as keyof Sources], s),
  );
  const groups = orderingModule.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "ordering",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...orderingModule,
          eventSubscriptions: orderingModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 2 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the review opportunity lease");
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
// Every column of every table the handler writes, times as the server renders them.
async function rows(db: PgQueryable) {
  const read = async (sql: string) => (await db.query(sql)).rows;
  return {
    shipments: await read(
      `SELECT shipment_id,order_id,status,created_at::text AS created_at,updated_at::text AS updated_at,
        delivered_at::text AS delivered_at FROM ordering_order_review_shipment_sources ORDER BY shipment_id`,
    ),
    support: await read(
      `SELECT support_request_id,order_id,status,resolution_type,flow_type,opened_at::text AS opened_at,
        updated_at::text AS updated_at,cancelled_at::text AS cancelled_at,resolved_at::text AS resolved_at
        FROM ordering_order_review_support_request_sources ORDER BY support_request_id`,
    ),
    eligibility: await read("SELECT count(*)::int AS n FROM ordering_order_review_eligibility_pages"),
    reviews: await read(
      `SELECT review_id,order_id,author_account_id,subject_account_id,author_role,status,submitted_at::text AS submitted_at,
        updated_at::text AS updated_at,withdrawn_at::text AS withdrawn_at FROM ordering_order_review_pages ORDER BY review_id`,
    ),
    opportunities: await read(
      "SELECT order_id,generation::text AS generation,source_position::text AS source_position,fact,valid FROM ordering_order_review_opportunity_pages ORDER BY order_id",
    ),
    sources: await read(
      "SELECT order_id,source_context_name,source_position::text AS source_position FROM ordering_order_review_opportunity_sources ORDER BY order_id,source_context_name",
    ),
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
  const dir = await mkdtemp(join(tmpdir(), "review-opportunity-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [ordering, target, control, fulfillment, support, marketplace] = roles.map((role, i) => {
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
          JSON.stringify({
            ordering,
            fulfillment,
            support,
            marketplace,
            target,
            control,
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("review opportunity runner exited without receipt");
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

// Identical on PostgreSQL 18 and 16.
const RECEIPTS: string[] = [
  "empty=applied 0:0:0 0:0:0 0:0:0 0:0:0",
  "a=applied 4:4:0 1006:6:0 2005:5:0 3020:20:0",
  "b-incumbent=4",
  "b-native=applied 6:1:0 1008:1:0 2007:1:0 3022:1:0",
  // A lost marker resets and replays all four members in one step and settles,
  // as the incumbent's sync does; an operator rebuild does the same.
  "f-steps=reset,completed 6:6:0 1008:8:0 2007:7:0 3022:22:0",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":2}',
  "f-current=current",
  "f-after=applied 6:0:0 1008:0:0 2007:0:0 3022:0:0",
  "g-steps=reset,completed 6:6:0 1008:8:0 2007:7:0 3022:22:0",
  "g-after=applied 6:0:0 1008:0:0 2007:0:0 3022:0:0",
  // The Marketplace member refuses its page on the object author.
  "d-stall=page refused",
  "d-incumbent=1",
  "d-resume=applied 7:0:0 1009:0:0 2008:0:0 3024:1:0",
  "c-marketplace=applied 7:0:0 1009:0:0 2008:0:0 3028:4:3",
  // Fulfillment's blocked streams halt Platform Operations and Marketplace.
  "c-fulfillment=applied 8:1:0 1012:3:2",
  'c-blocked=[["fulfillment.shipment-s1",1],["fulfillment.shipment-s12",0],["marketplace.review-opportunity-ord_none",0],["marketplace.review-r10",1],["marketplace.review-r13",0]]',
  // Retrying a blocked stream on each member re-applies its fact, which still fails.
  "e-retry=still blocked",
  "e-retry=still blocked",
  "e-retry-none=already resolved",
  "e-retry-foreign=retry refused",
  "e-retry-incumbent=still-blocked",
  "e-retry-incumbent=still-blocked",
  // The native replay stops at the object author the incumbent applied on
  // handback; the incumbent at its blocked streams.
  "h-steps=reset,recovery database error",
  "h-incumbent=Projection group 'ordering.ordering-order-review-opportunity-projection' cannot complete rebuild with blocked streams.",
];

const config = configuration();
it.skipIf(!config)(
  "replays all four stored subscriptions of the review opportunity group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing review opportunity fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { orderSource, shipSource, supportSource, marketSource, native, control, inc, otherControl } = fixture;
      const sources = {
        ordering: orderSource,
        fulfillment: shipSource,
        "platform-operations": supportSource,
        marketplace: marketSource,
      };
      const stores = {
        ordering: createPostgresEventStore({ pool: orderSource }),
        fulfillment: createPostgresEventStore({ pool: shipSource }),
        support: createPostgresEventStore({ pool: supportSource }),
        marketplace: createPostgresEventStore({ pool: marketSource }),
      };
      const context = {
        tenantId: "tnt_review_opportunity_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function append(store: keyof typeof stores, streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await stores[store].appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
      const order = (id: string, kind: "created" | "cancelled", payload: JsonObject = { orderId: id }) =>
        append("ordering", "ordering.order-" + id, "ordering.order." + kind, payload);
      const ship = (stream: string, kind: "created" | "delivered", payload: JsonObject) =>
        append("fulfillment", "fulfillment.shipment-" + stream, "fulfillment.shipment." + kind, payload);
      const support = (request: string, kind: string, payload: JsonObject) =>
        append("support", "support.support-request-" + request, "support.support-request." + kind, payload);
      const review = (stream: string, eventType: string, payload: JsonObject) =>
        append("marketplace", "marketplace.review-" + stream, eventType, payload);
      const submitted = (stream: string, reviewId: string, orderId: string, hour: number, payload: JsonObject = {}) =>
        review(stream, "marketplace.review.submitted", {
          reviewId,
          orderId,
          authorAccountId: "acc_buyer",
          subjectAccountId: "acc_seller",
          authorRole: "buyer",
          submittedAt: at(hour),
          ...payload,
        });
      const opportunity = (stream: string, payload: JsonObject) =>
        append("marketplace", "marketplace.review-opportunity-" + stream, reviewOpportunityFactType, payload);
      const slot = (role: string, payload: JsonObject = {}): JsonObject => ({
        authorRole: role,
        eligibleAt: at(1),
        effectiveDeadlineAt: "2027-01-30T00:00:00.000Z",
        submissionState: "allowed",
        held: false,
        activeReviewId: null,
        activeReviewRevealedAt: null,
        ...payload,
      });
      // A canonical review opportunity fact: exactly its ten fields.
      const fact = (orderId: string, generation: string, payload: JsonObject = {}): JsonObject => ({
        factSchemaVersion: 1,
        orderId,
        buyerAccountId: "acc_buyer",
        sellerAccountId: "acc_seller",
        generation,
        sourceGeneration: "1",
        provenance: { ordering: "1", fulfillment: "1001", support: "2001", marketplace: "3001" },
        generatedAt: at(2),
        buyerToSeller: slot("buyer"),
        sellerToBuyer: null,
        ...payload,
      });
      const ts = (db = inc, c = otherControl, owner = "review-opportunity-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "review-opportunity-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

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
        await leased(otherControl, "review-opportunity-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      const owners = async () => (await checkpoints(native)).map((c) => c.owner);
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Orders name themselves; an empty or non-string order names none.
        await order("ord_1", "created");
        await order("ord_2", "cancelled");
        await order("ord_x", "created", { orderId: "" });
        await order("ord_y", "created", { orderId: 7 });
        // A shipment records its order, delivery reads it back, an unknown
        // delivery names no order and a numeric id binds as its text.
        await ship("s1", "created", { shipmentId: "shp_1", orderId: "ord_1", createdAt: at(1) });
        await ship("s2", "created", { shipmentId: "shp_2", orderId: "ord_2", createdAt: "2026-12-01T01:00:00+02:00" });
        await ship("s1", "delivered", { shipmentId: "shp_1", deliveredAt: at(5) });
        await ship("s9", "delivered", { shipmentId: "shp_9", deliveredAt: at(5) });
        // The delivery's returned order replaces the fact's own, even with none.
        await ship("s8", "delivered", { shipmentId: "shp_8", orderId: "ord_4", deliveredAt: at(5) });
        await ship("s3", "created", { shipmentId: 3, orderId: "ord_3", createdAt: at(2) });
        // A request with its order is recorded; later ones look it up. An
        // unknown request, a non-string request id and an empty order too.
        await support("sup_1", "opened", { supportRequestId: "sup_1", orderId: "ord_1" });
        await support("sup_1", "resolved", { supportRequestId: "sup_1" });
        await support("sup_9", "cancelled", { supportRequestId: "sup_9" });
        await support("sup_2", "remedy-authorized.v1", { supportRequestId: 2, orderId: "ord_2" });
        await support("sup_3", "opened", { supportRequestId: "sup_3", orderId: "" });
        // A review is recorded once, later facts look its order up and a
        // withdrawal updates it; an unknown review names no order.
        await submitted("r1", "rev_1", "ord_1", 6);
        await submitted("r1", "rev_1", "ord_9", 7);
        await review("r1", "marketplace.review.updated", { reviewId: "rev_1" });
        await review("r1", "marketplace.review.revealed", { reviewId: "rev_1", orderId: "ord_1" });
        await review("r2", "marketplace.review-hold.placed", { orderId: "ord_4" });
        await review("r3", "marketplace.review-scoring.disposition-projected.v1", { reviewId: "rev_9" });
        // A numeric order is stored as its text and read back by the same fact.
        await review("r4", "marketplace.review.submitted", {
          reviewId: "rev_4",
          orderId: 44,
          authorAccountId: "acc_buyer",
          subjectAccountId: "acc_seller",
          authorRole: "buyer",
          submittedAt: at(6),
        });
        await review("r1", "marketplace.review.withdrawn", { reviewId: "rev_1", withdrawnAt: at(8) });
        // Valid facts advance a page only by generation; an invalid one
        // clears it at its own generation, or zero.
        await opportunity("ord_1", fact("ord_1", "1"));
        await opportunity("ord_1", fact("ord_1", "3"));
        await opportunity("ord_1", fact("ord_1", "2"));
        await opportunity("ord_2", { orderId: "ord_2", generation: "5" });
        await opportunity("ord_2", fact("ord_2", "4"));
        await opportunity("ord_c", fact("ord_c", "2"));
        await opportunity("ord_c", { ...fact("ord_c", "1"), sellerAccountId: "" });
        await opportunity("ord_5", { ...fact("ord_5", "2"), generation: 2 });
        await opportunity("ord_6", fact("ord_6", "1", { generatedAt: "2026-12-01T00:00:00.1234567Z" }));
        await opportunity(
          "ord_7",
          fact("ord_7", "1", {
            buyerToSeller: slot("buyer", { activeReviewId: "rev_7", activeReviewRevealedAt: at(3) }),
          }),
        );
        await opportunity(
          "ord_8",
          fact("ord_8", "1", { sellerToBuyer: slot("seller", { activeReviewRevealedAt: at(3) }) }),
        );
        await opportunity("ord_long", fact("o".repeat(257), "1", { orderId: "o".repeat(257) }));
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(a.shipments.find((s) => s.shipment_id === "shp_1")).toMatchObject({ status: "delivered" });
        expect(a.reviews).toMatchObject([
          { review_id: "rev_1", order_id: "ord_1", status: "withdrawn" },
          { review_id: "rev_4", order_id: "44", status: "active" },
        ]);
        expect(a.sources.filter((s) => s.order_id === "ord_4").map((s) => s.source_context_name)).toEqual([
          "marketplace",
        ]);
        expect(a.sources.some((s) => s.order_id === "44")).toBe(true);
        expect(
          Object.fromEntries(a.opportunities.map((o) => [String(o.order_id).slice(0, 8), [o.generation, o.valid]])),
        ).toMatchObject({
          ord_1: ["3", true],
          ord_2: ["5", false],
          ord_5: ["0", false],
          ord_c: ["2", false],
          ord_6: ["1", false],
          ord_7: ["1", true],
          ord_8: ["1", false],
          oooooooo: ["1", false],
        });
        console.info("a: orders, shipments, requests, reviews and opportunity facts across the four members");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await order("ord_10", "created");
        await ship("s10", "created", { shipmentId: "shp_10", orderId: "ord_10", createdAt: at(9) });
        await support("sup_10", "opened", { supportRequestId: "sup_10", orderId: "ord_10" });
        await submitted("r10", "rev_10", "ord_10", 9);
        note("b-incumbent", String((await ts(native, control, "review-opportunity-incumbent")).processed));
        expect(await owners()).toEqual(Array(4).fill("review-opportunity-incumbent"));
        await ts();
        await order("ord_10", "cancelled");
        await ship("s10", "delivered", { shipmentId: "shp_10", deliveredAt: at(10) });
        await support("sup_10", "resolved", { supportRequestId: "sup_10" });
        await opportunity("ord_10", fact("ord_10", "1"));
        note("b-native", await probe());
        expect(await owners()).toEqual(Array(4).fill("review-opportunity-native"));
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay all four subscriptions to the incumbent's
        // rows, then settle revision 2, as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[2]]);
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
        await leased(otherControl, "review-opportunity-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays all four subscriptions");

        // An account bound as an object stalls the last member after the
        // other three committed their pages; the incumbent applies it.
        const before = await checkpoints(native);
        await order("ord_11", "created");
        await ship("s11", "created", { shipmentId: "shp_11", orderId: "ord_11", createdAt: at(11) });
        await support("sup_11", "opened", { supportRequestId: "sup_11", orderId: "ord_11" });
        await submitted("r11", "rev_11", "ord_11", 11, { authorAccountId: { id: "acc_buyer" } });
        note("d-stall", await probe());
        const stalled = await checkpoints(native);
        // Checkpoints sort fulfillment, marketplace, ordering, platform-operations.
        for (const i of [0, 2, 3]) expect(Number(stalled[i]!.pos)).toBeGreaterThan(Number(before[i]!.pos));
        expect(stalled[1]!.pos).toEqual(before[1]!.pos);
        note("d-incumbent", String((await ts(native, control, "review-opportunity-incumbent")).processed));
        await submitted("r12", "rev_12", "ord_11", 12, { authorAccountId: "acc_other" });
        note("d-resume", await probe());
        await ts();
        await parity();
        console.info("d: the last member's stall keeps the earlier members' pages and hands back");

        // Throws and PostgreSQL's rejections quarantine the same streams on
        // both, deferring a later fact on a quarantined stream. A member with
        // blocked streams halts the later members, so each source's refusals
        // follow the later members': Marketplace first.
        await opportunity("ord_none", { generation: "1" });
        await submitted("r13", "rev_13", "ord_13", 13, { submittedAt: "not a time" });
        await review("r10", "marketplace.review.withdrawn", { reviewId: "rev_10", withdrawnAt: "not a time" });
        await review("r10", "marketplace.review.updated", { reviewId: "rev_10" });
        note("c-marketplace", await probe());
        await ts();
        await parity();
        await ship("s12", "created", { shipmentId: "shp_12", createdAt: at(12) });
        await ship("s1", "delivered", { shipmentId: "shp_1", deliveredAt: "not a time" });
        await ship("s1", "delivered", { shipmentId: "shp_1", deliveredAt: at(13) });
        await order("ord_14", "created");
        note("c-fulfillment", await probe());
        await ts();
        await parity();
        note(
          "c-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        console.info("c: throws and PostgreSQL's rejections quarantine the same streams and halt later members");

        // An operator's retry of a blocked stream of each member re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["fulfillment.shipment-s1", keys[1]],
          ["marketplace.review-r10", keys[3]],
        ] as const;
        for (const [stream, key] of blocked) note("e-retry", await probe({ retry: stream, checkpoint: key }));
        note("e-retry-none", await probe({ retry: "ordering.order-ord_1", checkpoint: keys[0] }));
        note("e-retry-foreign", await probe({ retry: "fulfillment.shipment-s1", checkpoint: "other:fulfillment:v2" }));
        for (const [stream, key] of blocked)
          note(
            "e-retry-incumbent",
            (
              await leased(otherControl, "review-opportunity-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("e: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, and
        // neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 2 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Ordering,
      // Fulfillment, Platform Operations then Marketplace.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
