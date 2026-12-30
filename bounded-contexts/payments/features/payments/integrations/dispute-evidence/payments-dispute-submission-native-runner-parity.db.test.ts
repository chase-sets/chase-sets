import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  bootstrapContextDatabase,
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
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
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
import { createStripePaymentProcessorGateway } from "@chase-sets/stripe-payments";
import { module as payments } from "../../../../index";

const name = "payments_dispute_submission_runner_parity";
const projection = "payments-dispute-evidence-submission";
const key = projection + ":payments:v1";
const leaseName = "projection-group:payments." + projection;
const eventTypes = ["payments.payment-disputed"];
const stripeKey = "sk_test_dispute_submission_fixture";
const at = "2026-10-04T12:00:00.000Z";
const roles = [
  "payments_dispute_submission_source_reader",
  "payments_dispute_submission_target_writer",
  "payments_dispute_submission_lease_writer",
] as const;
const schemas = [
  "payments_dispute_submission_native",
  "payments_dispute_submission_control",
  "payments_dispute_submission_incumbent",
  "incumbent_control",
] as const;
/** The schema of each role. The group reads the event store it appends to. */
const homes = [schemas[0], schemas[0], schemas[1]];
/** Who the disputes were recorded for, which what is recorded of them keeps. */
const context = {
  tenantId: "tnt_dispute_fixture",
  audit: { performedByUserId: "usr_dispute", forAccountId: "acc_buyer" },
  trace: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" },
} as unknown as EventStoreContext;

function configuration() {
  const url = process.env.PAYMENTS_DISPUTE_SUBMISSION_RUNNER_URL,
    marker = process.env.PAYMENTS_DISPUTE_SUBMISSION_RUNNER_MARKER,
    binary = process.env.PAYMENTS_DISPUTE_SUBMISSION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENTS_DISPUTE_SUBMISSION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_dispute_submission_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_dispute_submission_runner_parity$/u.test(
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
    throw new Error("invalid payments dispute submission runner fixture");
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
          [name, "payments-dispute-submission-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${homes[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${homes[i]} TO ${role}`);
    }
  });
  const [native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const target of [native, inc]) await bootstrapContextDatabase(payments, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  const [reader, writer, lease] = roles;
  await native.query(`GRANT SELECT ON event_store_events,event_store_events_global_position_seq TO ${reader};
        GRANT SELECT,INSERT ON event_store_events TO ${writer};
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO ${writer};
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ${writer};
        GRANT SELECT ON payments_order_inputs,payments_fulfillment_dispute_evidence_sources TO ${writer};
        GRANT SELECT,INSERT,UPDATE ON payments_provider_operations,payments_provider_idempotency_keys TO ${writer};
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO ${writer};
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO ${writer};
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO ${writer}`);
  await control.query(
    `GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${lease}`,
  );
  return { native, control, inc, otherControl, passwords };
}

/** What the stand-in answers to one request, or nothing at all. */
type Reply = Readonly<{ status?: number; body?: unknown }> | "hangs up";

/** Stands in for Stripe on this machine: it keeps what it was asked and answers from its script. */
async function startStripe() {
  const asked: string[] = [];
  const headers = new Set<string>();
  let script: Readonly<Record<string, readonly Reply[]>> = {};
  let left = new Map<string, Reply[]>();
  const rewind = () => {
    left = new Map(Object.entries(script).map(([dispute, replies]) => [dispute, [...replies]]));
  };
  const server = createServer((request, response) => {
    void (async () => {
      let body = "";
      for await (const chunk of request.setEncoding("utf8")) body += String(chunk);
      const { authorization, "content-type": type, "stripe-version": version } = request.headers;
      headers.add([authorization, type, version].join(" "));
      asked.push([request.method, request.url, request.headers["idempotency-key"] ?? "-", body].join(" "));
      const dispute = request.url?.replace("/v1/disputes/", "") ?? "";
      const reply = left.get(dispute)?.shift() ?? { body: { id: dispute, status: "under_review" } };
      if (reply === "hangs up") return response.destroy();
      response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      response.end(JSON.stringify(reply.body ?? {}));
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Replies by dispute, each list in the order they are asked for. Any other one takes its evidence. */
    says: (next: typeof script) => {
      script = next;
      rewind();
    },
    /** What was asked since the last look. The script starts over. */
    asked: () => {
      rewind();
      return asked.splice(0);
    },
    headers,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
const refused = (status: number, more: object = {}): Reply => ({
  status,
  body: { error: { type: "invalid_request_error", message: "2 Market St", ...more } },
});
const dispute = (of: string, status: string, submitted: number): Reply => ({
  body: { id: "dp_" + of, status, evidence_details: { submission_count: submitted } },
});

// The worker builds the reaction from Payments' manifest and its services.
function incumbent(target: PgTransactionalPool, apiBaseUrl: string) {
  const processorGateway = createStripePaymentProcessorGateway({
    secretKey: stripeKey,
    publishableKey: "pk_test_dispute_submission_fixture",
    webhookSecret: "whsec_dispute_submission_fixture",
    apiBaseUrl,
  });
  const services = payments.createServices(createProjectionAwarePool(target), { processorGateway });
  const matches = payments.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "payments.dispute-evidence-submission",
    handlerKind: "reaction",
    sourceContextName: "payments",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("payments", target, target, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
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
          eventSubscriptions: [],
          eventReactions: payments.eventReactions?.filter((r) => r.reactionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", handlerKind: "reaction" });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the payments dispute submission lease");
  return result.result;
}
async function token(db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return r.rows[0]?.fencing_token;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
/** A row without what each side makes for itself: a time of just now becomes "now". */
const plain = (row: unknown) =>
  JSON.parse(
    JSON.stringify(row).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)/gu, (time) =>
      Math.abs(Date.parse(time) - Date.now()) < 600_000 ? (time.endsWith("Z") ? "now in a fact" : "now") : time,
    ),
  ) as Record<string, unknown>;
// An attempt that rolls back leaves a gap in the positions, and the two sides roll back at different steps. So an
// event is known by its place in its stream, and the events by their order.
const EVENTS = `SELECT stream_id||'@'||stream_version AS place,tenant_id,stream_context_name,stream_category,event_type,
    payload,metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
    event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time FROM event_store_events ORDER BY global_position`;
const PLACE = (position: string) =>
  `(SELECT stream_id||'@'||stream_version FROM event_store_events WHERE event_store_events.global_position=${position})`;
const LEDGER = `SELECT projection_key,stream_id,stream_version,event_type,status,
    (SELECT array_agg(${PLACE("own")} ORDER BY own) FROM unnest(output_global_positions) AS own) AS outputs,
    ${PLACE("event_subscription_applications.global_position")} AS place FROM event_subscription_applications ORDER BY global_position`;
async function kept(db: PgQueryable) {
  const rows = async (sql: string, values: readonly unknown[] = []) => (await all(db, sql, values)).map(plain);
  return {
    events: await rows(EVENTS),
    heads: await rows("SELECT stream_id,current_version FROM event_store_streams ORDER BY 1"),
    operations: await rows("SELECT to_jsonb(o) AS row FROM payments_provider_operations o ORDER BY operation_key"),
    keys: await rows("SELECT to_jsonb(k) AS row FROM payments_provider_idempotency_keys k ORDER BY operation_key"),
    ledger: await rows(LEDGER),
    checkpoint: await rows(
      `SELECT ${PLACE("last_global_position")} AS place FROM event_subscription_checkpoints WHERE checkpoint_key=$1`,
      [key],
    ),
    // Only error_message differs by design: the native runner records a fixed rejection.
    blocked: await rows(
      `SELECT stream_id,${PLACE("first_blocked_global_position")} AS first,${PLACE("last_seen_global_position")} AS last,
        deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id`,
      [key],
    ),
    poison: await rows(
      `SELECT projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,
        stream_id,stream_version,event_type,failure_kind,state,retry_count FROM event_projection_poison_events
        WHERE projection_key=$1 ORDER BY global_position`,
      [key],
    ),
    generation: await rows(
      `SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g
        LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1`,
      [projection],
    ),
  };
}
/** The row count of every table: a write anywhere else would show. */
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  base: string,
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "payments-dispute-submission-runner-"));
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
        const endpoints = { source, target, control, marker: config.marker, base, key: stripeKey };
        proc.stdin.end(JSON.stringify({ ...endpoints, ...input }));
        if (!(await done)) throw new Error("payments dispute submission runner exited without receipt");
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
  "sends dispute evidence natively with the incumbent's requests, rows, events, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing payments dispute submission fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const stripe = await startStripe();
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl } = fixture;
      const sides = [native, inc];
      const everywhere = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of sides) await db.query(sql, values);
      };
      const stream = (of: string) => "payments.payment-pay_" + of;
      const append = async (of: string, events: readonly Readonly<{ eventType: string; payload: object }>[]) => {
        for (const pool of sides)
          await createPostgresEventStore({ pool }).appendToStream({
            streamId: stream(of),
            expectedVersion: "any",
            context,
            events: events.map(({ eventType, payload }) => ({ eventType, payload: payload as JsonObject })),
          });
      };
      const disputed = (of: string, more: object = {}) => ({
        eventType: "payments.payment-disputed",
        payload: {
          paymentId: "pay_" + of,
          orderIds: ["ord_" + of],
          buyerAccountId: "acc_buyer",
          amount: "42.00",
          currencyCode: "usd",
          processorName: "stripe",
          processorPaymentReference: "pi_" + of,
          providerEventId: "evt_" + of,
          providerDisputeId: "dp_" + of,
          providerChargeReference: "ch_" + of,
          processorStatus: "needs_response",
          disputeStatus: "charge.dispute.created",
          disputeMessage: "needs_response",
          disputeLifecycleState: "created",
          disputeReason: "product_not_received",
          disputeEvidenceDueAt: "2026-10-18T00:00:00.000Z",
          sellerPayouts: [{ orderId: "ord_" + of, sellerAccountId: "acc_seller", sellerPayoutAmount: "41.00" }],
          disputedAt: at,
          ...more,
        },
      });
      const paid = (of: string, orderIds = ["ord_" + of]) => [
        {
          eventType: "payments.payment-created",
          payload: {
            paymentId: "pay_" + of,
            buyerAccountId: "acc_buyer",
            orderIds,
            orderRefundCaps: orderIds.map((orderId) => ({ orderId, amount: "42.00" })),
            amount: "42.00",
            balanceCreditAmount: "0.00",
            processorAmount: "42.00",
            marketplaceSalesFeeAmount: "0.00",
            marketplaceCheckoutFeeAmount: "0.00",
            sellerNetAmount: "42.00",
            sellerPayoutAmount: "42.00",
            sellerPayouts: [],
            currencyCode: "usd",
            processorName: "stripe",
            processorPaymentKind: "payment-intent",
            processorPaymentReference: "pi_" + of,
            processorClientSecret: null,
            processorStatus: "succeeded",
            sourceContext: null,
            sourceReferenceId: null,
            createdAt: at,
          },
        },
        {
          eventType: "payments.payment-captured",
          payload: {
            paymentId: "pay_" + of,
            orderIds,
            marketplaceCheckoutFeeAmount: "0.00",
            orderRefundCaps: orderIds.map((orderId) => ({ orderId, amount: "42.00" })),
            processorStatus: "succeeded",
            capturedAt: at,
          },
        },
      ];
      const ordered = (order: string, email: string | null, buyer = "acc_buyer") =>
        everywhere(
          `INSERT INTO payments_order_inputs (order_id,buyer_account_id,buyer_email,total_amount,marketplace_sales_fee_amount,
             marketplace_checkout_fee_amount,seller_net_amount,terms_resolved_at,status,created_at,updated_at)
           VALUES ($1,$2,$3,42,0,0,42,$4,'ready-for-fulfillment',$4,$4)`,
          [order, buyer, email, at],
        );
      type Shipped = Partial<
        Record<"carrier" | "tracking" | "label" | "dispatched" | "delivered", string | null> & {
          address: object | null;
          lines: unknown;
        }
      >;
      const shipped = (order: string, more: Shipped = {}, id = "shp_" + order) => {
        const own = { carrier: "USPS", tracking: "9400" + order, label: at, address: null, lines: [], ...more };
        return everywhere(
          `INSERT INTO payments_fulfillment_dispute_evidence_sources (shipment_id,order_id,buyer_account_id,seller_account_id,
             status,carrier_name,tracking_identifier,shipping_destination_snapshot,lines,label_attached_at,dispatched_at,
             delivered_at,updated_at)
           VALUES ($1,$2,'acc_buyer','acc_seller','label-attached',$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            id,
            order,
            own.carrier,
            own.tracking,
            own.address && JSON.stringify(own.address),
            JSON.stringify(own.lines),
            own.label,
            own.dispatched ?? null,
            own.delivered ?? null,
            at,
          ],
        );
      };
      /** A payment for one order, sent with tracking, and its dispute. */
      const contested = async (of: string, more: object = {}) => {
        await shipped("ord_" + of);
        await append(of, [...paid(of), disputed(of, more)]);
      };

      const owner = "payments-dispute-submission-incumbent";
      const ts = async (db = inc, c = otherControl) => {
        try {
          const pass = await leased(c, owner, (ctx) =>
            incumbent(db, stripe.base).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          );
          return String(pass.processed);
        } catch (error) {
          return error instanceof Error ? error.name : "failed";
        }
      };
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "payments-dispute-submission-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, stripe.base).group, ctx),
        );
      const parity = async () => {
        const [own, theirs] = [await kept(native), await kept(inc)];
        expect(own).toEqual(theirs);
        for (const event of own.events) expect(event).toMatchObject({ minted: true, one_time: true });
        expect(await counts(native)).toEqual(await counts(inc));
        return own;
      };
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        for (let i = 0; i < 20 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const syncIncumbent = () =>
        leased(otherControl, owner, (ctx) => syncProjectionGroup(incumbent(inc, stripe.base).group, ctx)).then(
          () => "completed",
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
      await withProbe(config, fixture.passwords, stripe.base, async (probe) => {
        /** Both sides' pass, and what Stripe was asked, which is the same. */
        const both = async (label: string) => {
          stripe.asked();
          note(label, await probe());
          const own = stripe.asked();
          note(label + "-incumbent", await ts());
          expect(own).toEqual(stripe.asked());
          return own;
        };
        /** The payments that are held now. */
        const held = ({ blocked }: Awaited<ReturnType<typeof kept>>) =>
          blocked
            .filter((row) => row.state !== "resolved")
            .map((row) => String(row.stream_id).slice(stream("").length))
            .join(" ");
        const recorded = async (of: string) =>
          (
            await all(
              native,
              "SELECT event_type,payload FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version",
              [stream(of)],
            )
          )
            .filter((event) => String(event.event_type).startsWith("payments.payment-dispute-evidence-"))
            .map((event) => event.payload as Record<string, unknown>);

        note("empty", await probe());
        note("empty-incumbent", await ts());
        // full: two orders, one of them in two parcels, with every text evidence has. none: a parcel without
        // tracking. over: a dispute that is over. plain: what is optional is absent.
        const address = {
          name: "Ada Buyer",
          company: " ",
          line1: "1 Elm & Oak",
          line2: null,
          city: "Chicago",
          state: "IL",
          postalCode: "60601",
          country: "US",
          email: "snapshot@example.test",
          verification: {
            status: "unverified",
            source: "easypost:test",
            checkedAt: at,
            buyerDecision: "kept-original",
          },
        };
        await ordered("ord_full", " ");
        await ordered("ord_other", " ada@example.test ");
        await ordered("ord_plain", "else@example.test", "acc_else");
        await shipped("ord_full", {
          address,
          lines: [
            { itemTitle: " Caf\u00e9 card ", itemSubtitle: "Near Mint", productSummary: "", quantity: 2 },
            { itemTitle: "Sleeves", quantity: 1 },
          ],
          dispatched: "2026-10-02T18:00:00.123Z",
          delivered: "2026-10-03T15:00:00Z",
        });
        await shipped("ord_other", { carrier: "UPS", tracking: "1Z", lines: [{ itemTitle: "Sleeves" }] });
        await shipped("ord_full", { carrier: null, tracking: " ", delivered: "2026-10-05T00:00:00Z" }, "shp_untracked");
        await append("full", [
          ...paid("full", ["ord_full", "ord_other"]),
          disputed("full", { orderIds: ["ord_full", "ord_other"] }),
        ]);
        await shipped("ord_none", { tracking: null, delivered: "2026-10-03T15:00:00Z" });
        await append("none", [...paid("none"), disputed("none")]);
        await append("over", [...paid("over"), disputed("over", { disputeLifecycleState: "closed" })]);
        await shipped("ord_plain");
        await append("plain", [
          ...paid("plain"),
          disputed("plain", {
            providerChargeReference: null,
            disputeReason: null,
            disputeEvidenceDueAt: null,
            sellerPayouts: [],
          }),
        ]);
        const asked = await both("a");
        expect(asked.map((wire) => wire.split(" ").slice(0, 3).join(" "))).toEqual([
          "POST /v1/disputes/dp_full payments:dispute:dp_full:evidence",
          "POST /v1/disputes/dp_plain payments:dispute:dp_plain:evidence",
        ]);
        const said = new URLSearchParams(asked[0]!.split(" ").slice(3).join(" "));
        expect(Object.fromEntries(said)).toMatchObject({
          "evidence[customer_email_address]": "ada@example.test",
          "evidence[product_description]": "2 x Caf\u00e9 card - Near Mint\nSleeves",
          "evidence[shipping_address]": "Ada Buyer\n1 Elm & Oak\nChicago, IL 60601\nUS",
          "evidence[shipping_carrier]": "UPS, USPS",
          "evidence[shipping_tracking_number]": "1Z, 9400ord_full",
          "evidence[shipping_date]": "2026-10-02",
          "metadata[provider_charge_reference]": "ch_full",
          submit: "true",
        });
        expect(new URLSearchParams(asked[1]).has("evidence[customer_email_address]")).toBe(false);
        const a = await parity();
        expect(a.operations.map(({ row }) => (row as Record<string, unknown>).status)).toEqual([
          "succeeded",
          "succeeded",
        ]);
        expect(await recorded("full")).toMatchObject([
          { processorStatus: "under_review", evidenceSummary: { hasDeliveryProof: true } },
        ]);
        expect(await recorded("none")).toMatchObject([
          { reason: "tracking-unavailable", evidenceSummary: { trackingNumbers: [], hasDeliveryProof: false } },
        ]);
        expect(await recorded("over")).toEqual([]);
        console.info("a: evidence, none without tracking and nothing for a dispute that is over");

        // A later report of the same dispute sends nothing again. none has tracking by now, and another
        // dispute of full is its own.
        await everywhere(
          "UPDATE payments_fulfillment_dispute_evidence_sources SET tracking_identifier='T1' WHERE order_id='ord_none'",
        );
        const again = { disputeLifecycleState: "updated", providerEventId: "evt_again" };
        await append("full", [disputed("full", again), disputed("full", { providerDisputeId: "dp_second" })]);
        await append("none", [disputed("none", again), disputed("none", { ...again, providerEventId: "evt_third" })]);
        expect((await both("r")).map((wire) => wire.split(" ")[1])).toEqual([
          "/v1/disputes/dp_second",
          "/v1/disputes/dp_none",
        ]);
        await parity();
        expect(await recorded("none")).toHaveLength(2);
        console.info("r: later reports of a dispute");

        // Answers that hide what became of the evidence: Stripe is asked. hidden has some, ended has none and is
        // over, and empty is still open, so its answer stands. gone is no dispute at all, and unnamed is
        // answered without a name.
        for (const of of ["hidden", "ended", "open", "gone", "unnamed", "fine"]) await contested(of);
        stripe.says({
          dp_hidden: [refused(500), dispute("hidden", "under_review", 1)],
          dp_ended: [refused(400, { code: "dispute_closed" }), dispute("ended", "lost", 0)],
          dp_open: [refused(400), dispute("open", "needs_response", 0)],
          dp_gone: [refused(404)],
          dp_unnamed: [{ body: { status: "under_review" } }],
        });
        expect(await both("d")).toHaveLength(9);
        const d = await parity();
        note("d-blocked", held(d));
        const operation = (of: string, rows: typeof d) =>
          rows.operations
            .map(({ row }) => row as Record<string, unknown>)
            .find((row) => row.payment_id === "pay_" + of);
        expect(operation("hidden", d)).toMatchObject({ status: "succeeded" });
        expect(operation("ended", d)).toMatchObject({
          status: "failed",
          error_message: "The dispute closed (lost) before the processor had any evidence.",
        });
        for (const of of ["open", "gone", "unnamed"]) expect(operation(of, d)).toBeUndefined();
        for (const of of ["ended", "open", "gone", "unnamed"]) expect(await recorded(of)).toEqual([]);
        console.info("d: answers that hide what became of it, and those that stand");

        // An operator's retry: gone is still refused, and then its evidence is taken. ended is reported again
        // and reopened.
        const retry = async (label: string, of: string) => {
          stripe.asked();
          note(label, await probe({ retry: stream(of) }));
          const own = stripe.asked();
          const retried = await leased(otherControl, owner, (ctx) =>
            incumbent(inc, stripe.base).runner.retryBlockedStream(stream(of), ctx),
          );
          note(label + "-incumbent", String(retried.state));
          expect(own).toEqual(stripe.asked());
          await parity();
        };
        await retry("d-retry", "gone");
        stripe.says({});
        await retry("d-retried", "gone");
        note("d-retry-none", await probe({ retry: stream("fine") }));
        await append("ended", [disputed("ended", again)]);
        await both("d-reopened");
        expect(operation("ended", await parity())).toMatchObject({ status: "succeeded", error_message: null });
        console.info("d: retries, and a dispute that reopened");

        // The first answer is lost, and the shipment changed before the second attempt: Stripe refuses the key for
        // other evidence and says that it has some.
        await contested("twice");
        stripe.says({ dp_twice: ["hangs up"] });
        const [first] = await both("t-twice");
        await everywhere(
          "UPDATE payments_fulfillment_dispute_evidence_sources SET tracking_identifier='T2' WHERE order_id='ord_twice'",
        );
        stripe.says({ dp_twice: [refused(400), dispute("twice", "under_review", 1)] });
        const [second, look] = await both("t-changed");
        expect(second!.split(" ").slice(0, 3)).toEqual(first!.split(" ").slice(0, 3));
        expect(second).not.toBe(first);
        expect(look).toBe("GET /v1/disputes/dp_twice - ");
        await parity();
        expect(await recorded("twice")).toMatchObject([{ processorStatus: "under_review" }]);

        // While Stripe may still answer, the event is asked for again and leaves nothing behind.
        await contested("late");
        await contested("after");
        for (const [label, reply] of [
          ["busy", refused(429)],
          ["used", refused(409)],
          ["down", refused(503)],
          ["lost", "hangs up"],
          ["unread", refused(500)],
        ] as const) {
          // The dispute itself cannot be asked for either.
          stripe.says({ dp_late: label === "unread" ? [reply, refused(503)] : [reply] });
          expect(await both("t-" + label)).toHaveLength(label === "unread" ? 2 : 1);
          const t = await parity();
          expect(operation("late", t)).toBeUndefined();
          expect(t.poison.some((row) => row.stream_id === stream("late"))).toBe(false);
        }
        // An hour after it was recorded it holds only its own payment.
        await everywhere(
          "UPDATE event_store_events SET recorded_at=now()-interval '61 minutes',occurred_at=now()-interval '61 minutes' WHERE stream_id=$1",
          [stream("late")],
        );
        stripe.says({ dp_late: ["hangs up"] });
        expect(await both("t-hour")).toHaveLength(2);
        const blocked = (await kept(native)).blocked.map((row) => row.stream_id);
        expect(blocked).toEqual((await kept(inc)).blocked.map((row) => row.stream_id));
        expect(blocked).toContain(stream("late"));
        await everywhere("UPDATE event_store_events SET recorded_at=$2,occurred_at=$2 WHERE stream_id=$1", [
          stream("late"),
          at,
        ]);
        stripe.says({});
        for (const of of ["late", "open", "unnamed"]) await retry("t-retried-" + of, of);
        console.info("t: what is asked for again, and for how long");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await contested("b1");
        const before = await token(control);
        stripe.asked();
        note("b-incumbent", await ts(native, control));
        const handed = stripe.asked();
        await ts();
        expect(handed).toHaveLength(1);
        expect(handed).toEqual(stripe.asked());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await contested("b2");
        const handedBack = await token(control);
        await both("b-native");
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker replays every dispute, and an operator's rebuild does too. The replay sends what
        // had no tracking before and has it now. Nothing else is sent or recorded again.
        await shipped("ord_since", { tracking: null });
        await append("since", [...paid("since"), disputed("since")]);
        expect(await both("f-none")).toEqual([]);
        await everywhere(
          "UPDATE payments_fulfillment_dispute_evidence_sources SET tracking_identifier='T3' WHERE order_id='ord_since'",
        );
        const lose = "DELETE FROM event_projection_recovery_markers WHERE projection_key=$1";
        await everywhere(lose, [key]);
        const eventsBefore = (await kept(native)).events;
        note("f-steps", await recoverUntilSettled(probe));
        const replayed = stripe.asked();
        note("f-incumbent", await syncIncumbent());
        expect(replayed).toEqual(stripe.asked());
        expect(replayed.map((wire) => wire.split(" ")[1])).toEqual(["/v1/disputes/dp_since"]);
        // Each side reads past the event it just recorded in a pass of its own.
        expect(await both("f-after")).toEqual([]);
        const settledRows = await parity();
        expect(settledRows.events.slice(0, -1)).toEqual(eventsBefore);
        expect(await recorded("since")).toMatchObject([
          { reason: "tracking-unavailable" },
          { processorStatus: "under_review" },
        ]);
        note("f-current", await probe({ step: "recover" }));
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note("g-after", await probe());
        expect(stripe.asked()).toEqual([]);
        await leased(otherControl, owner, (ctx) => rebuildProjectionGroup(incumbent(inc, stripe.base).group, ctx));
        await parity();
        const { events, operations, keys } = await kept(native);
        expect({ events, operations, keys }).toEqual({
          events: settledRows.events,
          operations: settledRows.operations,
          keys: settledRows.keys,
        });
        expect(stripe.asked()).toEqual([]);
        console.info("f, g: a replay sends what has tracking since, and a rebuild asks Stripe nothing");

        // Facts the incumbent throws on, each on its own stream: an address that is no text, an order id that
        // is blank, and no seller payouts. Then a payload that is no object stops both groups.
        await shipped("ord_shape", { address: { ...address, name: 5 } });
        await append("shape", [...paid("shape"), disputed("shape")]);
        await append("blank", [...paid("blank"), disputed("blank", { orderIds: [" "] })]);
        await contested("exposure", { sellerPayouts: null });
        expect(await both("p")).toEqual([]);
        note("p-blocked", held(await parity()));
        // A payment that was never created: the incumbent sends its evidence before it finds out, and this port
        // finds out first. Both hold the payment and keep nothing.
        await shipped("ord_never");
        await append("never", [disputed("never")]);
        note("n", await probe());
        expect(stripe.asked()).toEqual([]);
        note("n-incumbent", await ts());
        expect(stripe.asked()).toHaveLength(1);
        note("n-blocked", held(await parity()));
        await everywhere(lose, [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await syncIncumbent());
        await parity();
        console.info("p, e: throws quarantine the same streams, which a replay stops at");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(stripe.headers.size).toBe(1);
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "empty-incumbent=0",
        "a=applied 12 4",
        "a-incumbent=4",
        "r=applied 19 4",
        "r-incumbent=4",
        "d=applied 39 6",
        "d-incumbent=6",
        "d-blocked=gone open unnamed",
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retried=resolved",
        "d-retried-incumbent=resolved",
        "d-retry-none=already resolved",
        "d-reopened=applied 43 1",
        "d-reopened-incumbent=1",
        "t-twice=page refused",
        "t-twice-incumbent=Error",
        "t-changed=applied 47 1",
        "t-changed-incumbent=1",
        "t-busy=page refused",
        "t-busy-incumbent=Error",
        "t-used=page refused",
        "t-used-incumbent=Error",
        "t-down=page refused",
        "t-down-incumbent=Error",
        "t-lost=page refused",
        "t-lost-incumbent=Error",
        "t-unread=page refused",
        "t-unread-incumbent=Error",
        "t-hour=applied 54 2",
        "t-hour-incumbent=2",
        "t-retried-late=resolved",
        "t-retried-late-incumbent=resolved",
        "t-retried-open=resolved",
        "t-retried-open-incumbent=resolved",
        "t-retried-unnamed=resolved",
        "t-retried-unnamed-incumbent=resolved",
        "b-incumbent=1",
        "b-native=applied 65 1",
        "b-native-incumbent=1",
        "f-none=applied 69 1",
        "f-none-incumbent=1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        "f-after=applied 71 0",
        "f-after-incumbent=0",
        "f-current=current",
        "g-steps=reset,completed",
        "g-after=applied 71 0",
        "p=applied 80 3",
        "p-incumbent=3",
        "p-blocked=blank exposure shape",
        "n=applied 81 1",
        "n-incumbent=1",
        "n-blocked=blank exposure never shape",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'payments.payments-dispute-evidence-submission' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await stripe.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
