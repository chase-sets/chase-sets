import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  createSubscriptionRunner,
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
import type { EventId } from "@chase-sets/primitives/typed-ids";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as platformOperations } from "../../../index";
import type { SupportRequestDeadlineSweepResult } from "../api/runtime";
import {
  decideSupportRequest,
  evolveSupportRequest,
  initialSupportRequestState,
  type SupportRequestCommand,
  type SupportRequestState,
} from "../domain/domain";
import { supportFlowCatalog } from "../domain/flow-catalog";
import { normalizeRemedyAuthorization } from "../domain/remedy";
import { orderRefundSourceCheckpointKeys } from "./order-refund";

const name = "support_request_deadline_sweep_runner_parity";
const job = "platform-operations.support-request-deadline-sweep";
const projection = "support-request-projection";
const channel = "platform_event_store_commits";
const intervalMs = 300_000;
const roles = ["support_deadlines_target_writer", "support_deadlines_lease_writer"] as const;
const schemas = [
  "support_deadlines_native",
  "support_deadlines_control",
  "support_deadlines_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SUPPORT_REQUEST_DEADLINE_SWEEP_RUNNER_URL,
    marker = process.env.SUPPORT_REQUEST_DEADLINE_SWEEP_RUNNER_MARKER,
    binary = process.env.SUPPORT_REQUEST_DEADLINE_SWEEP_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SUPPORT_REQUEST_DEADLINE_SWEEP_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/support_request_deadline_sweep_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/support_request_deadline_sweep_runner_parity$/u.test(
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
    throw new Error("invalid support request deadline sweep runner fixture");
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
          [name, "support-request-deadline-sweep-runner-parity:" + marker, roles, major],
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
  const [native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Platform Operations' whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(platformOperations, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The sweep reads the projected pages, return labels and order amounts with the state of the group
  // that writes those, and what a payment dispute holds: the disputes, their orders and shipments. It
  // appends to the cases' streams and writes no projected row.
  await native.query(`GRANT SELECT ON support_request_pages,support_return_label_sources,support_order_refund_sources,
          support_order_refund_payments,support_payment_dispute_sources,support_order_sources,support_shipment_sources,
          event_projection_group_generations,event_subscription_checkpoints,
          event_projection_recovery_markers,event_projection_blocked_streams,event_subscription_applications
          TO support_deadlines_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO support_deadlines_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO support_deadlines_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO support_deadlines_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON support_sweep_positions TO support_deadlines_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO support_deadlines_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO support_deadlines_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The worker's own scheduled runner of the job, over this target and control plane, which tells what it did. */
function incumbent(
  target: PgTransactionalPool,
  control: PgTransactionalPool,
  told: (result: SupportRequestDeadlineSweepResult) => void,
) {
  const log = (_: string, fields?: Readonly<Record<string, unknown>>) =>
    told(fields?.result as SupportRequestDeadlineSweepResult);
  const runners = platformOperations.workerJobFactories.createPlatformOperationsSupportRequestDeadlineSweepRunners({
    services: { "platform-operations": platformOperations.createServices(createProjectionAwarePool(target), {}) },
    config: { supportRequestDeadlineSweepIntervalMs: intervalMs },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: log, warn: log, error: () => {} },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

/** The worker's projection of the pages the sweep reads, from the target's own events. */
function pages(target: PgTransactionalPool) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const [set] = platformOperations.projectionHandlerSets!(services).filter((s) => s.projectionName === projection);
  if (!set) throw new Error("the support request projection is not registered");
  return createSubscriptionRunner("platform-operations", target, target, {
    subscriptionName: "platform-operations." + projection,
    handlerKind: "projection",
    sourceContextName: "platform-operations",
    projectionName: projection,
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
}

async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// A return's window of 120 hours starts at the delivery, or at the pass's own
// time when that is known too late.
const lateSql =
  "COALESCE((payload->>'returnRefundReleaseDueAt')::timestamptz-interval '120 hours'<>(payload->>'deliveredAt')::timestamptz,false)";
const stampSql = `COALESCE(payload->>'escalatedAt',payload->>'remindedAt',payload->>'closedAt',payload->>'releasedAt',payload#>>'{resolution,resolvedAt}',
  CASE WHEN ${lateSql} THEN to_char(((payload->>'returnRefundReleaseDueAt')::timestamptz-interval '120 hours') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END)`;
// Every column of the target's events but their ids and times. The sweep stamps
// what it appends with its own time, which must be recent.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        (CASE WHEN performed_by_user_id<>'usr_identity_system' THEN payload
          ELSE payload-'escalatedAt'-'remindedAt'-'closedAt'-'releasedAt'-'autoCloseDueAt'
          -CASE WHEN ${lateSql} THEN 'returnRefundReleaseDueAt' ELSE '' END#-'{resolution,resolvedAt}' END)::text AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_(seed_\\d+|moved_\\d+|[0-9A-HJKMNP-TV-Z]{26})$' AS minted,occurred_at=recorded_at AS one_time,
        performed_by_user_id<>'usr_identity_system' OR (event_type='support.support-request.return-delivered' AND stamp IS NULL) OR (stamp ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND stamp::timestamptz BETWEEN recorded_at-interval '1 minute' AND recorded_at
          AND COALESCE((payload->>'autoCloseDueAt')::timestamptz=stamp::timestamptz+interval '168 hours',true)) AS stamped,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events
        CROSS JOIN LATERAL (SELECT ${stampSql} AS stamp) own
        ORDER BY global_position`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// The row count of every table: a sweep that wrote anywhere else would show.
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
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

/** Where each list goes on. */
const places = (db: PgQueryable) =>
  all(db, "SELECT sweep_name,after_at::text AS after_at,after_id FROM support_sweep_positions ORDER BY 1");

type Facts = Record<string, unknown>;
type ProbeInput = { interval?: number; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "support-request-deadline-sweep-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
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
          if (result.length > 1024) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, interval: intervalMs, ...input }));
        if (!(await done)) throw new Error("support request deadline sweep runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 1000) throw new Error("invalid runner receipt");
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
  "resolves, reminds, escalates, closes, starts return windows and releases support requests natively with the incumbent's due rows, appended events, stream heads, refusals, failures, wakes and handback",
  async () => {
    if (!config) throw new Error("missing support request deadline sweep fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: unknown[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        wakes.push({ ...rest, emitted: typeof emittedAt });
      });
      await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return wakes.splice(0);
      };

      const targets = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = {
        tenantId: "tnt_support_deadlines_fixture",
        audit: { performedByUserId: "usr_party", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const stream = (id: string) => "support.support-request-sup_" + id;
      // The same stored fact, id included, on a stream of both targets.
      let seeds = 0;
      const stored = async (id: string, eventType: string, payload: object) => {
        const eventId = `evt_seed_${++seeds}` as EventId;
        for (const store of targets)
          await store.appendToStream({
            streamId: stream(id),
            expectedVersion: "any",
            context,
            events: [{ eventId, eventType, payload: { supportRequestId: "sup_" + id, ...payload } as JsonObject }],
          });
      };
      const fact = (name: string) => "support.support-request." + name;
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      const started = Date.now();
      const ago = (hours: number) => new Date(started - hours * 3_600_000).toISOString();

      // A case the domain decides: each command's events, stored as it emits them.
      const cases = new Map<string, SupportRequestState>();
      const act = async (id: string, command: Facts, changes: Facts = {}) => {
        const state = cases.get(id) ?? initialSupportRequestState;
        const decided = decideSupportRequest(state, command as unknown as SupportRequestCommand);
        expect(decided.length, String(command.type)).toBeGreaterThan(0);
        const kept = decided.map((event, i) => (i === 0 ? { ...event, data: { ...event.data, ...changes } } : event));
        for (const event of kept) await stored(id, event.type, event.data);
        cases.set(id, (kept as typeof decided).reduce(evolveSupportRequest, state));
      };
      type Case = {
        flow?: string;
        /** Hours since the case was opened. */
        opened?: number;
        status?: string;
        /** Hours from then to each deadline. */
        seller?: number | null;
        review?: number | null;
        total?: string;
        lines?: false;
        satisfied?: true;
        /** What Ordering said of the order; by default an older one, whose events lack the amounts. */
        order?: "unread" | Partial<Order>;
      };
      type Order = { lines: string[]; items: string; tax: string | null; taxable: string; total: string };
      const ordered = (id: string, given: Partial<Order> | null) => {
        const { lines, items, tax, taxable, total } = {
          lines: ["line_1", "line_2"],
          items: "15.15",
          tax: "1.21",
          taxable: "18.15",
          total: "19.36",
          ...given,
        };
        return onBoth(
          `INSERT INTO support_order_refund_sources
            (order_id,line_ids,item_subtotal_amount,sales_tax_amount,taxable_amount,total_amount)
            VALUES ($1,$2::jsonb,$3,$4,$5,$6)`,
          [
            "ord_" + id,
            ...(given ? [JSON.stringify(lines), items, tax, taxable, total] : ["[]", null, null, null, null]),
          ],
        );
      };
      /** A payment for the case's order: what was paid for it, when, and what went back since. */
      const payment = (id: string, amount: string, captured: number | null, refunded: string | null = null, n = 1) =>
        onBoth(
          `INSERT INTO support_order_refund_payments (payment_id,order_id,paid_amount,captured_at,refunded_amount)
            VALUES ($1,$2,$3,$4::timestamptz,$5)`,
          [`pay_${id}_${n}`, "ord_" + id, amount, captured === null ? null : ago(captured), refunded],
        );
      const open = async (id: string, given: Case = {}) => {
        const { flow = "product-damaged", opened = 100, status = "waiting-on-seller", total = "25.00" } = given;
        const definition = supportFlowCatalog.find((entry) => entry.flowType === flow)!;
        const at = ago(opened);
        const due = (hours: number | null) => (hours === null ? null : ago(opened - hours));
        const command = {
          type: "OpenSupportRequest",
          supportRequestId: "sup_" + id,
          orderId: "ord_" + id,
          orderTotalAmount: total,
          buyerAccountId: "acc_b",
          sellerAccountId: "acc_s",
          flowType: flow,
          openedByAccountId: "acc_party",
          openedByRole: definition.openedBy[0],
          openedAt: at,
          ...(given.lines === false
            ? {}
            : {
                affectedLineItems: [
                  { lineId: "line_1", amount: "10.10", currencyCode: "usd" },
                  { lineId: "line_2", amount: "5.05", currencyCode: "usd" },
                ],
              }),
        };
        // Cases without a deadline of their own come due in the order they were opened.
        await act(id, command, {
          status,
          sellerResponseDueAt: due(given.seller === undefined ? 48 + seeds / 3600 : given.seller),
          supportReviewDueAt: due(given.review ?? null),
          ...(given.satisfied ? { checklist: definition.checklist.map((item) => ({ ...item, satisfiedAt: at })) } : {}),
        });
        if (given.order !== "unread") await ordered(id, given.order ?? null);
      };
      const resolve = (id: string, hours: number, resolutionType = "partial-refund") =>
        act(id, {
          type: "ResolveSupportRequest",
          resolutionType,
          refundAmount: "6.00",
          summary: "Support found for the buyer.",
          responsibility: "undetermined",
          evidenceBasis: { type: "insufficient-evidence", reference: "review-1" },
          responsibilityReasonCode: "product-not-as-described.conflicting-evidence",
          resolvedByAccountId: "acc_op",
          resolvedByRole: "support",
          resolvedAt: ago(hours),
        });
      const decided = async (id: string, hours: number, resolutionType?: string) => {
        await open(id, { flow: "product-not-as-described", opened: hours + 10 });
        await resolve(id, hours, resolutionType);
      };

      // A remedy's terms, with or without the platform's coverage.
      const terms = (id: string, covered = true) =>
        normalizeRemedyAuthorization(
          ("sup_" + id) as never,
          {
            type: "AuthorizeSupportRemedy",
            remedyId: "rmd_1",
            coverageId: covered ? "cov_1" : null,
            remedy: { kind: "partial-refund", amount: "6.00", currencyCode: "usd" },
            allocation: {
              sellerFundedAmount: covered ? "0.00" : "6.00",
              platformFundedAmount: covered ? "6.00" : "0.00",
              currencyCode: "usd",
              fundingKind: covered ? "platform-funded" : "seller-funded",
            },
            returnDirective: "no-return",
            refundTrigger: "immediate",
            policyVersion: "coverage-2026-07",
            reasonCode: "goodwill",
            idempotencyKey: "authorize-1",
            authorizedAt: ago(170),
          } as never,
        );
      // A proposal waits for its coverage, or for an approval where it has none to wait for.
      const propose = (id: string, covered = true) =>
        act(id, {
          type: "ProposeSupportRemedy",
          terms: terms(id, covered),
          proposedByAccountId: "acc_op",
          permissionUsed: "support.remedies.propose",
          rationale: "Support found for the buyer.",
          evidenceReferences: ["review-1"],
          reservationExpiresAt: null,
          requiredApprovalCount: 1,
          requiresElevatedApproval: false,
          returnOverrideUsed: false,
          returnExceptionReasonCode: null,
        });
      const approve = (id: string) =>
        stored(id, fact("remedy-approved"), {
          remedyId: "rmd_1",
          approval: {
            approvedByAccountId: "acc_op_2",
            permissionUsed: "support.remedies.approve",
            reasonCode: "goodwill",
            rationale: "Agreed.",
            evidenceReferences: ["review-1"],
            idempotencyKey: "approve-1",
            approvedAt: ago(1),
          },
        });
      const cover = (id: string, outcome: "satisfied" | "failed-terminal") =>
        stored(id, fact("remedy-effect-recorded"), {
          remedyId: "rmd_1",
          coverageId: "cov_1",
          fact: {
            effect: "coverage-reservation",
            outcome,
            sourceFactType: "settlement.coverage",
            sourceFactId: "cov_1:" + outcome,
            idempotencyKey: "cov_1:" + outcome,
            occurredAt: ago(1),
            reasonCode: "coverage-answer",
            refundId: null,
            amount: null,
            currencyCode: null,
            allocation: null,
          },
        });
      const correct = (id: string) =>
        act(id, {
          type: "RequestSupportRemedyCorrection",
          requestedByAccountId: "acc_op",
          permissionUsed: "support.remedies.propose",
          reasonCode: "wrong-amount",
          rationale: "The amount is wrong.",
          evidenceReferences: ["review-2"],
          idempotencyKey: "correct-1",
          requestedAt: ago(1),
        });

      // The worker's projection fills the pages of both targets.
      const project = async () => {
        for (const [db, c] of [
          [native, control],
          [inc, otherControl],
        ] as const) {
          const runner = pages(db);
          for (;;) {
            const pass = await leased(
              c,
              "projection-group:platform-operations." + projection,
              "support-deadlines-pages",
              (run) => runner.runOnce(run),
            );
            if (pass.processed === 0) break;
          }
        }
      };
      const gone = () => onBoth("DELETE FROM support_request_pages");
      /** What the incumbent's last pass told of itself. */
      let swept: SupportRequestDeadlineSweepResult | undefined;
      const ts = async (db = inc, c = otherControl) => {
        swept = undefined;
        const runner = incumbent(db, c, (result) => (swept = result));
        try {
          return `processed ${(await leased(c, "job:" + job, "support-deadlines-incumbent", () => runner.runOnce({} as never))).processed}`;
        } catch {
          return "failed";
        }
      };
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended)
          expect(event).toMatchObject({ minted: true, one_time: true, stamped: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await places(native)).toEqual(await places(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // What the sweep appended since the last look.
      let seen = 0;
      const news = async () => {
        const rows = await events(native);
        const fresh = rows.slice(seen).filter((event) => event.performed_by_user_id === "usr_identity_system");
        seen = rows.length;
        if (fresh.length > 20) return fresh.length + " events";
        return fresh
          .map((event) => {
            const data = JSON.parse(String(event.payload)) as Record<string, string> & {
              resolution?: Record<string, string>;
              deadlineOutcome?: Record<string, string>;
            };
            const kind = String(event.event_type).slice(fact("").length);
            const detail = data.resolution
              ? [data.resolution.resolutionType, data.resolution.refundAmount]
              : data.reason
                ? [
                    data.reason.includes("could not")
                      ? "unsafe"
                      : data.reason.includes("requires")
                        ? "person"
                        : "overdue",
                  ]
                : data.deadlineOutcome
                  ? [data.deadlineOutcome.resolutionType ?? "support"]
                  : kind === "return-delivered"
                    ? [data.returnRefundReleaseDueAt ? "in time" : "late"]
                    : [];
            return [String(data.supportRequestId).slice(4), kind, ...detail].join(" ");
          })
          .join("; ");
      };
      // The group that reads the orders' amounts has caught up.
      const refundSource = "support-order-refund-source-projection";
      await onBoth(
        `INSERT INTO event_projection_group_generations (target_context_name,projection_name,state,updated_at)
          VALUES ('platform-operations',$1,'active',now())`,
        [refundSource],
      );
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, async (probe) => {
        // The native sweep and the incumbent's over the same facts.
        const both = async (tag: string) => {
          const [before] = await all(
            native,
            "SELECT COALESCE(max(global_position),0)::text AS at FROM event_store_events",
          );
          const receipt = await probe();
          // One pass gives everything it appends the same time.
          const stamps = await all(
            native,
            `SELECT DISTINCT ${stampSql} AS stamp FROM event_store_events WHERE global_position>$1::text::bigint AND ${stampSql} IS NOT NULL`,
            [before?.at],
          );
          expect(stamps.length).toBeLessThanOrEqual(1);
          note(tag, [receipt, await ts(), await news()].join(" | "));
          // Both looked at the same cases and met an error in the same ones.
          const [, listed] = /^ran (\d+) /u.exec(receipt) ?? [];
          expect(swept?.examined, tag).toBe(listed === undefined ? undefined : Number(listed));
          expect(swept?.failedSupportRequestIds ?? [], tag).toEqual(
            Array.from(receipt.matchAll(/ (sup_\w+):/gu), ([, id]) => id),
          );
          await parity();
        };
        const again = async (tag: string) => {
          await comeDue();
          await both(tag);
        };

        // One worker runs the sweep at a time, at most once in its interval.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        await both("a-first");
        await both("a-again");
        note("a-shorter", await probe({ interval: 1 }));
        await parity();
        console.info("a: schedule");

        // A silent seller of every flow, each with a window of its own.
        for (const [i, { flowType }] of supportFlowCatalog.entries())
          await open("b_" + flowType, { flow: flowType, seller: 24 + i });
        await project();
        await again("b-silent");
        // Its pages are stale now, and nothing is decided twice.
        await again("b-stale");
        await project();
        await again("b-projected");
        await gone();
        console.info("b: silent sellers");

        // What a refund may be, and what a return needs before it.
        await open("c_no_lines", { lines: false });
        await open("c_satisfied", { flow: "return-request", satisfied: true });
        await open("c_high_value", { flow: "return-request", satisfied: true, total: "250.00" });
        await open("c_below", { flow: "return-request", satisfied: true, total: "249.99", lines: false });
        await project();
        await again("c-amounts");
        await gone();
        // An amount no rule reads holds up no other case, nor does a flow the page
        // alone names. A pass in which every case fails is not recorded as completed.
        await open("c_first");
        await open("c_unreadable", { lines: false });
        await stored("c_unreadable", fact("affected-line-items-recorded"), {
          affectedLineItems: [{ lineId: "line_1", amount: "ten", currencyCode: "usd" }],
        });
        await open("c_last");
        await project();
        await again("c-refused");
        await gone();
        await open("c_flow");
        await project();
        await onBoth("UPDATE support_request_pages SET flow_type='other'");
        await again("c-unknown-flow");
        await onBoth("UPDATE support_request_pages SET flow_type=' product-damaged '");
        await again("c-mended");
        await gone();
        console.info("c: refunds and failures");

        // Halfway to the seller's deadline, and in the last quarter of support's.
        await open("d_half", { opened: 30, seller: 48 });
        await open("d_half_support", { flow: "missing-products", opened: 25, seller: 48 });
        await open("d_early", { opened: 10, seller: 48 });
        const review = { flow: "authenticity-concern", status: "ready-for-support", seller: null, review: 24 };
        await open("d_review", { ...review, opened: 20 });
        await open("d_review_early", { ...review, opened: 10 });
        await project();
        await again("d-reminded");
        await again("d-stale");
        await project();
        await again("d-projected");
        await gone();
        console.info("d: reminders");

        // Neither the seller's silence nor support's queue: overdue all the same.
        await open("e_buyer", { status: "waiting-on-buyer", opened: 53, seller: 48 });
        await open("e_open", { status: "open", opened: 34, seller: null, review: 24 });
        await open("e_future", { status: "waiting-on-buyer", opened: 1, seller: 48, review: 24 });
        await project();
        await again("e-overdue");
        await gone();
        console.info("e: overdue");

        // A decision closes after a week, unless its remedy is still at work.
        await decided("f_closes", 200);
        await decided("f_waits", 160);
        await decided("f_remedy_open", 190);
        await decided("f_remedy_done", 180);
        await project();
        for (const id of ["f_remedy_open", "f_remedy_done"]) await stored(id, fact("remedy-authorized.v1"), terms(id));
        await stored("f_remedy_done", fact("remedy-completed.v1"), {
          remedyId: "rmd_1",
          completedAt: ago(169),
          refundId: "rfd_1",
        });
        await again("f-closed");
        await project();
        await again("f-projected");
        await gone();
        console.info("f: closing");

        // A return's refund is released once its inspection window has passed.
        const delivered = async (id: string, resolved: number, hours: number) => {
          await decided(id, resolved, "return-for-refund");
          await act(id, {
            type: "RecordReturnDelivery",
            deliveredAt: ago(hours),
            recordedByAccountId: "acc_s",
            recordedByRole: "seller",
          });
        };
        await delivered("g_releases", 156, 144);
        await delivered("g_closes_too", 240, 143);
        await delivered("g_disputed", 156, 142);
        await delivered("g_waits", 156, 96);
        await delivered("g_declined", 156, 141);
        await delivered("g_part", 156, 140);
        await project();
        // Support decided two of them after their page was read.
        for (const [id, outcome, refundAmount] of [
          ["g_declined", "none", null],
          ["g_part", "part", "4.00"],
        ] as const)
          await stored(id, fact("return-decided"), {
            orderId: "ord_" + id,
            outcome,
            refundAmount,
            reason: "Seen on the pictures",
            decidedAt: ago(1),
            decidedByAccountId: "acc_op",
          });
        await act("g_disputed", {
          type: "DisputeReturnCondition",
          disputedAt: ago(1),
          reason: "Not the item that was sent.",
          disputedByAccountId: "acc_s",
        });
        await again("g-released");
        await project();
        await again("g-projected");
        await gone();
        console.info("g: return refunds");

        // Cases that moved on after their page was read.
        const answered = (status: string) => ({ status, response: { submittedAt: ago(1) }, offer: null });
        const escalated = {
          escalatedAt: ago(2),
          reason: "Asked for support.",
          escalatedByAccountId: "acc_b",
          escalatedByRole: "buyer",
        };
        for (const id of ["h_answered", "h_with_support", "h_back", "h_cancelled", "h_renamed"]) await open(id);
        await project();
        await stored("h_answered", fact("response-recorded"), answered("waiting-on-buyer"));
        await stored("h_with_support", fact("escalated"), escalated);
        await stored("h_back", fact("escalated"), escalated);
        await stored("h_back", fact("response-recorded"), answered("waiting-on-seller"));
        await stored("h_cancelled", fact("cancelled"), { cancelledAt: ago(1), reason: "Found it." });
        await stored("h_renamed", fact("renamed"), {});
        await again("h-moved");
        await gone();
        console.info("h: cases that moved on");

        // A list serves a hundred cases, and the next pass the rest.
        for (let i = 1; i <= 101; i++)
          await open("i_" + String(i).padStart(3, "0"), { status: "waiting-on-buyer", lines: false });
        await project();
        await again("i-hundred");
        await project();
        await again("i-rest");
        await gone();
        console.info("i: a full list");

        // The case moves between a sweep's read and its append. The next pass serves it.
        await open("j");
        await project();
        const raced = async (db: PgTransactionalPool, move: string, sweep: () => Promise<string>) => {
          const held = await db.connect();
          try {
            await held.query("BEGIN");
            await held.query(
              `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
                INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
                SELECT $4,$1,moved.current_version,'tnt_other','support','support.support-request',$2,$3::jsonb,h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
              [stream("j"), fact("response-recorded"), JSON.stringify(answered("waiting-on-seller")), "evt_" + move],
            );
            const pass = sweep();
            for (let waited = 0; ; waited++) {
              const { rows } = await pools.admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
              );
              if (rows.length > 0) break;
              if (waited > 400) throw new Error("the append never waited for the stream");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await held.query("COMMIT");
            return await pass;
          } catch (error) {
            await held.query("ROLLBACK");
            throw error;
          } finally {
            held.release();
          }
        };
        await comeDue();
        const lost = await raced(native, "moved_1", () => probe());
        const incumbentLost = await raced(inc, "moved_1", () => ts());
        note("j-raced", [lost, incumbentLost, await news()].join(" | "));
        await again("j-again");
        await gone();
        console.info("j: a case that moved meanwhile");

        // The page group moves a page while an earlier list is served, so its case
        // is not on its own list any more.
        await open("m_silent");
        await open("m_overdue", { status: "waiting-on-buyer" });
        await decided("m_close", 200);
        await project();
        await onBoth(`CREATE FUNCTION move_pages() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
          BEGIN
            UPDATE support_request_pages SET status='waiting-on-seller' WHERE support_request_id='sup_m_overdue';
            UPDATE support_request_pages SET closure_eligible=false, remedy='{}' WHERE support_request_id='sup_m_close';
            RETURN NULL;
          END $$;
          CREATE TRIGGER move_pages AFTER INSERT ON event_store_events
            FOR EACH ROW WHEN (NEW.stream_id='${stream("m_silent")}') EXECUTE FUNCTION move_pages()`);
        await again("m-left");
        await onBoth("DROP TRIGGER move_pages ON event_store_events; DROP FUNCTION move_pages()");
        await gone();
        console.info("m: a case that left its list meanwhile");

        // A return starts its window once the carrier has delivered it.
        const labelled = (id: string, at: string, status = "delivered") =>
          onBoth(
            `INSERT INTO support_return_label_sources (support_request_id,return_shipment_id,status,label_status,cost_payer,
              ship_by_deadline_at,return_by_deadline_at,updated_at)
              VALUES ($1,'rsh_' || $1,$2,'ready','seller',$3::timestamptz,$3::timestamptz,$3::timestamptz)`,
            ["sup_" + id, status, at],
          );
        // PostgreSQL keeps a time to the microsecond, which the worker cuts off.
        const micros = (hours: number) => ago(hours).replace("Z", "987Z");
        const returning = async (id: string, hours: number) => {
          await decided(id, 100, "return-for-refund");
          await labelled(id, micros(hours));
        };
        await returning("n_in_time", 10);
        await returning("n_day", 23.9);
        await returning("n_late", 24.1);
        await returning("n_closed", 9);
        await act("n_closed", { type: "CloseSupportRequest", closedAt: ago(20) });
        await returning("n_future", -1);
        await decided("n_kept", 100);
        await labelled("n_kept", ago(8));
        await decided("n_shipped", 100, "return-for-refund");
        await labelled("n_shipped", ago(8), "in-transit");
        await labelled("n_unknown", ago(8));
        await project();
        await again("n-delivered");
        await again("n-stale");
        await project();
        await again("n-projected");
        await gone();

        // Its refund goes with a remedy, or with one support is still deciding on.
        const proposed: Record<string, (id: string) => Promise<void>> = {
          reserving: (id) => propose(id),
          reserved: async (id) => {
            await propose(id);
            await cover(id, "satisfied");
          },
          approving: (id) => propose(id, false),
          approved: async (id) => {
            await propose(id, false);
            await approve(id);
          },
          authorized: async (id) => {
            await propose(id, false);
            await approve(id);
            await stored(id, fact("remedy-authorized.v1"), terms(id, false));
          },
          rejected: async (id) => {
            await propose(id);
            await cover(id, "failed-terminal");
          },
          corrected: async (id) => {
            await propose(id, false);
            await correct(id);
          },
          // An answer stored before the proposal counts once, by its key.
          foretold: async (id) => {
            await cover(id, "failed-terminal");
            await propose(id);
            await cover(id, "failed-terminal");
          },
        };
        const each = async (tag: string, seen: boolean, start: (id: string) => Promise<void>) => {
          const ids = Object.keys(proposed).map((state) => `${tag}_${state}`);
          for (const id of ids) await start(id);
          if (!seen) await project();
          for (const [i, move] of Object.values(proposed).entries()) await move(ids[i]!);
          if (seen) await project();
        };
        let hours = 20;
        await each("p", true, (id) => returning(id, hours--));
        await again("p-listed");
        await gone();
        // Proposed after the page was read: one refusal does not hold up the next.
        hours = 20;
        await each("q", false, (id) => returning(id, hours--));
        await again("q-decided");
        await gone();
        // The same while the window runs.
        hours = 140;
        await each("r", true, (id) => delivered(id, 150, hours--));
        await again("r-listed");
        await gone();
        hours = 140;
        await each("s", false, (id) => delivered(id, 150, hours--));
        await again("s-decided");
        await gone();
        console.info("n to s: returns the carrier delivered");

        // A refund is what the buyer paid for the order, or its items and their tax, up to what is left.
        await open("t_whole", { order: {} });
        await payment("t_whole", "20.11", 99);
        await open("t_arrived_never", { flow: "product-not-received", lines: false, order: {} });
        await payment("t_arrived_never", "20.11", 99);
        // One of an order's three lines is not in the case, and its payment was not captured.
        await open("t_part", {
          order: {
            lines: ["line_1", "line_2", "line_3"],
            items: "30.00",
            tax: "2.40",
            taxable: "33.00",
            total: "35.40",
          },
        });
        await payment("t_part", "99.00", null);
        await open("t_return", { flow: "return-request", satisfied: true, order: {} });
        await payment("t_return", "20.11", 99);
        await open("t_return_no_lines", { flow: "return-request", satisfied: true, lines: false, order: {} });
        await open("t_left", { order: {} });
        await payment("t_left", "20.11", 99, "15.00");
        await open("t_paid_again", { order: {} });
        await payment("t_paid_again", "30.00", 99);
        await payment("t_paid_again", "20.11", 98, "1.00", 2);
        await open("t_nothing_left", { order: {} });
        await payment("t_nothing_left", "20.11", 99, "20.11");
        await open("t_untaxed", { order: { tax: null } });
        await open("t_no_line_ids", { order: { lines: [] } });
        await open("t_worthless", { lines: false, total: "0.00" });
        await project();
        await again("t-refunds");
        await again("t-stale");
        await gone();
        console.info("t: what a full refund comes to");

        // A case waits while its order's amounts are not known, and holds up no other.
        await open("u_unread", { order: "unread" });
        await open("u_order_stopped", { order: {} });
        await open("u_payment_stopped", { order: {} });
        await payment("u_payment_stopped", "20.11", 99);
        await open("u_replaced", { flow: "wrong-product-received", order: "unread" });
        await open("u_known", { order: {} });
        await project();
        const stop = (key: number, id: string, state: string) =>
          onBoth(
            `INSERT INTO event_projection_blocked_streams (projection_key,stream_id,first_blocked_global_position,
              first_blocked_stream_version,last_seen_global_position,state,updated_at) VALUES ($1,$2,1,1,1,$3,now())`,
            [orderRefundSourceCheckpointKeys[key], id, state],
          );
        await stop(0, "ordering.order-ord_u_order_stopped", "blocked");
        await stop(1, "payments.payment-pay_u_payment_stopped_1", "retrying");
        // Another order's, and one that was resolved, hold up nothing.
        await stop(0, "ordering.order-ord_other", "blocked");
        await stop(0, "ordering.order-ord_u_known", "resolved");
        await again("u-waiting");
        await project();
        await ordered("u_unread", {});
        await onBoth("UPDATE event_projection_blocked_streams SET state='resolved'");
        // None is known while the group is rebuilding, and after a crash emptied its rows.
        await onBoth(
          "UPDATE event_projection_group_generations SET state='rebuilding',rebuilding_generation=2 WHERE projection_name=$1",
          [refundSource],
        );
        await again("u-rebuilding");
        await onBoth(
          "UPDATE event_projection_group_generations SET state='active',active_generation=2,rebuilding_generation=NULL WHERE projection_name=$1",
          [refundSource],
        );
        // A crash before the first checkpoint takes the marker and leaves the applied events.
        await onBoth(
          `INSERT INTO event_subscription_applications (projection_key,event_id,stream_id,stream_version,global_position,
            event_type,status,started_at,updated_at)
            VALUES ($1,'evt_refund_applied','payments.payment-pay_other',1,7,'payments.payment-created','applied',now(),now())`,
          [orderRefundSourceCheckpointKeys[1]],
        );
        await again("u-crashed-early");
        await onBoth(
          `INSERT INTO event_subscription_checkpoints (checkpoint_key,projection_name,source_context_name,subscription_version,
            last_global_position,updated_at) VALUES ($1,$2,'payments',1,0,now())`,
          [orderRefundSourceCheckpointKeys[1], refundSource],
        );
        await again("u-crashed-at-zero");
        await onBoth("UPDATE event_subscription_checkpoints SET last_global_position=7 WHERE checkpoint_key=$1", [
          orderRefundSourceCheckpointKeys[1],
        ]);
        await again("u-crashed");
        await onBoth(
          `INSERT INTO event_projection_recovery_markers (projection_kind,projection_key,last_global_position,updated_at)
            VALUES ('subscription',$1,7,now())`,
          [orderRefundSourceCheckpointKeys[1]],
        );
        await again("u-known");
        await gone();
        console.info("t and u: refunds of what was paid");

        // Cases that are due and cannot move: pages without a stream, copied from one that has one. The first is
        // due `head` hours before it, and the last two at its own microsecond.
        const stick = (id: string, head: number) =>
          onBoth(
            `INSERT INTO support_request_pages SELECT (jsonb_populate_record(page,jsonb_build_object(
                'support_request_id',page.support_request_id || '_' || lpad(n::text,3,'0'),'display_reference','',
                'seller_response_due_at',page.seller_response_due_at-CASE WHEN n<99 THEN $2*interval '1 hour'+n*interval '1 microsecond' ELSE interval '0' END))).*
              FROM support_request_pages page, generate_series(1,100) n WHERE page.support_request_id=$1`,
            ["sup_" + id, head],
          );
        const stuck = {
          v_silent: {},
          v_reminded: { opened: 30, seller: 48 },
          v_overdue: { status: "waiting-on-buyer", opened: 53, seller: 48 },
        } as const;
        for (const [id, given] of Object.entries(stuck)) {
          await open(id, given);
          await open(id + "_a", given);
          await open(id + "_z", given);
        }
        await project();
        const due = (id: string, micros: number) =>
          onBoth(
            "UPDATE support_request_pages SET seller_response_due_at=$2::timestamptz+$3*interval '1 microsecond' WHERE support_request_id=$1",
            ["sup_" + id, ago(id.startsWith("v_reminded") ? -18 : 5), micros],
          );
        for (const id of Object.keys(stuck)) {
          await due(id, 456);
          await stick(id, 2);
          // Of the page's end the next one has the same time, and another is a microsecond later.
          await due(id + "_z", 456);
          await due(id + "_a", 457);
          await onBoth("DELETE FROM support_request_pages WHERE support_request_id=$1", ["sup_" + id]);
        }
        await again("v-stuck");
        note("v-places", (await places(native)).map((place) => `${place.sweep_name} ${place.after_id}`).join("; "));
        await again("v-behind");
        await again("v-front");
        // Nothing is behind the last place now, so the pass begins at the front.
        await onBoth("DELETE FROM support_request_pages WHERE support_request_id !~ '_\\d{3}$'");
        await again("v-front-again");
        await gone();
        await again("v-none");
        note("v-no-places", String((await places(native)).length));
        // A reminder whose time has not come takes no place of one whose time has.
        await open("w_early", { opened: 10, seller: 48 });
        await open("w_half", { opened: 60, seller: 100 });
        await project();
        await stick("w_early", 1);
        await again("w-reminders");
        await gone();
        // A case whose events cannot be read holds up no other.
        for (const id of ["x_gap", "x_moves"]) {
          await open(id);
          await stored(id, fact("response-recorded"), answered("waiting-on-seller"));
          await stored(id, fact("response-recorded"), answered("waiting-on-seller"));
        }
        await project();
        await onBoth("DELETE FROM event_store_events WHERE stream_id=$1 AND stream_version=2", [stream("x_gap")]);
        await again("x-unreadable");
        await onBoth("DELETE FROM support_request_pages WHERE support_request_id='sup_x_moves'");
        await again("x-all-unreadable");
        await gone();
        console.info("v to x: longer lists than a pass");

        // While a payment dispute holds an unshipped order, the seller's time to answer that its parcel
        // never arrived stands still. The hold ends when the dispute is won, the order is cancelled or
        // the parcel leaves; the time that was left then goes on. Each case is due 52 hours ago by its page.
        const disputed = (id: string, state: string, from: number | null, until: number | null, n = 1) =>
          onBoth(
            `INSERT INTO support_payment_dispute_sources (order_id,provider_dispute_id,state,disputed_at,reported_at,ended_at)
              VALUES ($1,$2,$3,$4::timestamptz,now(),$5::timestamptz)`,
            ["ord_" + id, `dp_${id}_${n}`, state, from === null ? null : ago(from), until === null ? null : ago(until)],
          );
        const notArrived = { flow: "product-not-received" } as const;
        for (const [id, state, from, until] of [
          ["y_open", "open", 90, null],
          ["y_lost", "lost", 90, 60],
          ["y_won", "won", 90, 60],
          ["y_reminded", "won", 90, 30],
          ["y_early", "won", 95, 10],
          // Before the case was opened, no time of it had passed.
          ["y_before", "won", 120, 60],
          ["y_inquiry", "inquiry", null, null],
          ["y_two", "won", 90, 50],
          ["y_shipped", "open", 90, null],
          ["y_cancelled", "lost", 90, 88],
        ] as const) {
          await open(id, notArrived);
          await disputed(id, state, from, until);
        }
        // Two disputes at once stop the clock once.
        await disputed("y_two", "won", 88, 52, 2);
        await onBoth(
          `INSERT INTO support_shipment_sources (shipment_id,order_id,buyer_account_id,seller_account_id,status,created_at,updated_at,dispatched_at)
            VALUES ('shp_y','ord_y_shipped','acc_b','acc_s','dispatched',$1::timestamptz,$1::timestamptz,$1::timestamptz)`,
          [ago(80)],
        );
        await onBoth(
          `INSERT INTO support_order_sources (order_id,buyer_account_id,seller_account_id,status,created_at,updated_at,cancelled_at)
            VALUES ('ord_y_cancelled','acc_b','acc_s','cancelled',$1::timestamptz,$1::timestamptz,$1::timestamptz)`,
          [ago(85)],
        );
        // Another kind of case goes on.
        await open("y_damaged");
        await disputed("y_damaged", "open", 90, null);
        for (const id of ["y_buyer", "y_buyer_won"]) await open(id, { ...notArrived, status: "waiting-on-buyer" });
        await disputed("y_buyer", "open", 90, null);
        await disputed("y_buyer_won", "won", 90, 60);
        await project();
        await again("y-held");
        await project();
        await again("y-still-held");
        await onBoth(
          "UPDATE support_payment_dispute_sources SET state='won',ended_at=$1::timestamptz WHERE order_id='ord_y_open'",
          [ago(45)],
        );
        await again("y-released");
        await gone();
        console.info("y: orders a payment dispute holds");

        // A host given Platform Operations as a wake context notifies as the
        // incumbent does.
        await open("k");
        await project();
        await comeDue();
        await drainWakes();
        note("k-woke", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        // Each names its own database's position.
        const positioned = async (db: PgQueryable, heard: unknown[]) => {
          const [event] = await all(
            db,
            "SELECT global_position::text AS n FROM event_store_events WHERE stream_id=$1 AND performed_by_user_id='usr_identity_system'",
            [stream("k")],
          );
          return heard.map((wake) => {
            const { payload, ...rest } = wake as { payload: Record<string, unknown> };
            const { firstGlobalPosition, lastGlobalPosition, ...named } = payload;
            expect([firstGlobalPosition, lastGlobalPosition]).toEqual([event?.n, event?.n]);
            return { ...rest, payload: named, correlationId: "own" };
          });
        };
        expect(await positioned(native, nativeWakes)).toEqual(await positioned(inc, await drainWakes()));
        expect(nativeWakes).toHaveLength(1);
        await news();
        await parity();
        await gone();
        console.info("k: commit wakes");

        // Both workers know the job during a handover, and one runs each interval.
        await open("l");
        await project();
        await comeDue();
        note("l-native", await probe());
        note("l-incumbent-waits", await ts(native, control));
        await comeDue();
        // Its rows are stale now, and it appends nothing for them.
        note("l-incumbent", await ts(native, control));
        note("l-native-waits", await probe());
        for (let pass = 0; pass < 2; pass++) {
          await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
          await ts();
        }
        note("l-news", await news());
        await parity();
        console.info("l: handover and handback");
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native sweep read as due, was done with and changed, and the cases that failed; what the incumbent counted; what the native one appended.
const RECEIPTS = [
  "a-contended=contended",
  "a-first=ran 0 0 0 | processed 0 | ",
  "a-again=not due | processed 0 | ",
  "a-shorter=not due",
  "b-silent=ran 12 12 12 | processed 12 | b_product-not-received resolved full-refund 15.15; b_product-not-as-described resolved return-for-refund 15.15; b_product-damaged resolved return-for-refund 15.15; b_wrong-product-received resolved replacement ; b_missing-products escalated person; b_authenticity-concern escalated person; b_return-request escalated unsafe; b_buyer-cancel-request resolved cancel-order ; b_seller-cannot-fulfill escalated person; b_refund-status escalated person; b_shipping-label-or-tracking escalated person; b_payment-problem escalated person",
  "b-stale=ran 12 12 0 | processed 0 | ",
  "b-projected=ran 0 0 0 | processed 0 | ",
  "c-amounts=ran 4 4 4 | processed 4 | c_no_lines resolved return-for-refund 25.00; c_satisfied resolved return-for-refund 15.15; c_high_value escalated unsafe; c_below resolved return-for-refund 249.99",
  "c-refused=ran 3 2 2 sup_c_unreadable:case-unreadable | processed 2 | c_first resolved return-for-refund 15.15; c_last resolved return-for-refund 15.15",
  "c-unknown-flow=ran 1 0 0 sup_c_flow:case-unreadable | failed | ",
  "c-mended=ran 1 1 1 | processed 1 | c_flow resolved return-for-refund 15.15",
  "d-reminded=ran 3 3 3 | processed 3 | d_half response-reminder-emitted return-for-refund; d_half_support response-reminder-emitted support; d_review review-reminder-emitted",
  "d-stale=ran 3 3 0 | processed 0 | ",
  "d-projected=ran 0 0 0 | processed 0 | ",
  "e-overdue=ran 2 2 2 | processed 2 | e_open escalated overdue; e_buyer escalated overdue",
  "f-closed=ran 3 3 2 | processed 2 | f_closes closed; f_remedy_done closed",
  "f-projected=ran 0 0 0 | processed 0 | ",
  "g-released=ran 6 6 3 | processed 3 | g_closes_too closed; g_releases return-refund-released; g_closes_too return-refund-released",
  "g-projected=ran 0 0 0 | processed 0 | ",
  "h-moved=ran 5 5 2 | processed 2 | h_answered resolved return-for-refund 15.15; h_back escalated unsafe",
  "i-hundred=ran 100 100 100 | processed 100 | 100 events",
  "i-rest=ran 1 1 1 | processed 1 | i_101 escalated overdue",
  "j-raced=ran 1 0 0 | processed 0 | ",
  "j-again=ran 1 1 1 | processed 1 | j resolved return-for-refund 15.15",
  "m-left=ran 1 1 1 | processed 1 | m_silent resolved return-for-refund 15.15",
  "n-delivered=ran 4 4 4 | processed 4 | n_late return-delivered late; n_day return-delivered in time; n_in_time return-delivered in time; n_closed return-delivered in time",
  "n-stale=ran 4 4 0 | processed 0 | ",
  "n-projected=ran 0 0 0 | processed 0 | ",
  "p-listed=ran 3 3 2 | processed 2 | p_rejected return-delivered in time; p_corrected return-delivered in time",
  "q-decided=ran 8 8 2 | processed 2 | q_rejected return-delivered in time; q_corrected return-delivered in time",
  "r-listed=ran 3 3 2 | processed 2 | r_rejected return-refund-released; r_corrected return-refund-released",
  "s-decided=ran 8 8 2 | processed 2 | s_rejected return-refund-released; s_corrected return-refund-released",
  "t-refunds=ran 11 11 11 | processed 11 | t_whole resolved return-for-refund 20.11; t_arrived_never resolved full-refund 20.11; t_part resolved return-for-refund 16.25; t_return resolved return-for-refund 16.16; t_return_no_lines resolved return-for-refund 16.16; t_left resolved return-for-refund 5.11; t_paid_again resolved return-for-refund 19.11; t_nothing_left escalated unsafe; t_untaxed resolved return-for-refund 15.15; t_no_line_ids resolved return-for-refund 15.15; t_worthless escalated unsafe",
  "t-stale=ran 11 11 0 | processed 0 | ",
  "u-waiting=ran 5 5 2 | processed 2 | u_replaced resolved replacement ; u_known resolved return-for-refund 19.36",
  "u-rebuilding=ran 3 3 0 | processed 0 | ",
  "u-crashed-early=ran 3 3 0 | processed 0 | ",
  "u-crashed-at-zero=ran 3 3 0 | processed 0 | ",
  "u-crashed=ran 3 3 0 | processed 0 | ",
  "u-known=ran 3 3 3 | processed 3 | u_unread resolved return-for-refund 19.36; u_order_stopped resolved return-for-refund 19.36; u_payment_stopped resolved return-for-refund 20.11",
  "v-stuck=ran 300 300 0 | processed 0 | ",
  "v-places=overdue-escalation sup_v_overdue_100; response-reminder sup_v_reminded_100; seller-silence sup_v_silent_100",
  "v-behind=ran 6 6 6 | processed 6 | v_silent_z resolved return-for-refund 15.15; v_silent_a resolved return-for-refund 15.15; v_reminded_z response-reminder-emitted return-for-refund; v_reminded_a response-reminder-emitted return-for-refund; v_overdue_z escalated overdue; v_overdue_a escalated overdue",
  "v-front=ran 300 300 0 | processed 0 | ",
  "v-front-again=ran 300 300 0 | processed 0 | ",
  "v-none=ran 0 0 0 | processed 0 | ",
  "v-no-places=0",
  "w-reminders=ran 1 1 1 | processed 1 | w_half response-reminder-emitted return-for-refund",
  "x-unreadable=ran 2 1 1 sup_x_gap:case-unreadable | processed 1 | x_moves resolved return-for-refund 15.15",
  "x-all-unreadable=ran 1 0 0 sup_x_gap:case-unreadable | failed | ",
  "y-held=ran 9 9 9 | processed 9 | y_won resolved full-refund 15.15; y_before resolved full-refund 15.15; y_inquiry resolved full-refund 15.15; y_two resolved full-refund 15.15; y_shipped resolved full-refund 15.15; y_cancelled resolved full-refund 15.15; y_damaged resolved return-for-refund 15.15; y_reminded response-reminder-emitted full-refund; y_buyer_won escalated overdue",
  "y-still-held=ran 0 0 0 | processed 0 | ",
  "y-released=ran 1 1 1 | processed 1 | y_open resolved full-refund 15.15",
  "k-woke=ran 1 1 1",
  "l-native=ran 1 1 1",
  "l-incumbent-waits=processed 0",
  "l-incumbent=processed 0",
  "l-native-waits=not due",
  "l-news=l resolved return-for-refund 15.15",
];
