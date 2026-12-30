import {
  createProjectionDependencyWaitError,
  runInProjectionDbContext,
  withProjectionTransaction,
} from "@chase-sets/bounded-context-runtime";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { PaymentsDomainError } from "../../../support/runtime-support/common";

/** What a decision waits for when that is the outcome of a dispute, and not a read model that is behind. */
export const REFUND_EFFECT_AWAITS_DISPUTE = "dispute-outcome";
type RefundEffectAwaits = typeof REFUND_EFFECT_AWAITS_DISPUTE;

/**
 * A refund effect decision that cannot be made yet, because a read model it decides from has not
 * applied what is already recorded, or because its payment's dispute is not decided. The message
 * names what is missing.
 */
export class RefundEffectSourceWait extends Error {
  override readonly name = "RefundEffectSourceWait";
  public constructor(
    message: string,
    options?: ErrorOptions,
    public readonly awaits?: RefundEffectAwaits,
  ) {
    super(message, options);
  }
}

/** The event a refund effect decides on, as it is delivered and as it is kept while it waits. */
export type RefundEffectDecisionEvent = Readonly<{
  id: unknown;
  type: string;
  data: unknown;
  tenantId: EventStoreContext["tenantId"];
  audit: EventStoreContext["audit"];
  trace?: EventStoreContext["trace"];
  timing?: Readonly<{ occurredAt?: string; recordedAt?: string }>;
}>;

/** An event kept on a refund effect until its decision can be made. */
export type WaitingRefundEffectEvent = Readonly<{
  id: string;
  type: string;
  data: unknown;
  tenantId: string;
  audit: unknown;
  trace: unknown;
  occurredAt: string | null;
  recordedAt: string | null;
  /** Why the decision was still waiting the last time it was tried. */
  reason: string;
  /** When it first waited. */
  since: string;
  /** Set while the first decision waits for a dispute's outcome, which is not a fault to look into. */
  awaits?: RefundEffectAwaits | undefined;
}>;

const effectTables = {
  cancellation: {
    table: "payments_order_cancellation_refund_effects",
    key: "order_id",
    lock: "payments:order-refund-effect:",
  },
  support: {
    table: "payments_support_refund_effects",
    key: "support_request_id",
    lock: "payments:support-refund-effect:",
  },
} as const;

export type RefundEffectKind = keyof typeof effectTables;

/** The status of an effect that exists only to keep the events waiting on it. A decision replaces it. */
export const REFUND_EFFECT_AWAITING_SOURCE = "awaiting-source";

/**
 * The effect an event decides on. A support effect that has no row yet needs its order and
 * resolution to keep a waiting event; only the event that creates the effect carries them.
 */
export type RefundEffectWaitTarget =
  | Readonly<{ kind: "cancellation"; key: string }>
  | Readonly<{
      kind: "support";
      key: string;
      placeholder: Readonly<{ refundEffectId: string; orderId: string; resolutionType: string }> | null;
    }>;

/** How one refund effect projection decides an event for one of its effects, on delivery and when it is taken up later. */
export type RefundEffectDecider = Readonly<{
  kind: RefundEffectKind;
  /** Lives as long as the process does. When its deliveries last waited in vain is remembered against it. */
  owner: object;
  decide: (key: string, event: RefundEffectDecisionEvent) => Promise<void>;
  /**
   * How long a delivery waits before each further try of a decision whose read model is behind.
   * Defaults to a few short waits that together stay well inside one projection transaction.
   */
  retryDelaysMs?: readonly number[];
}>;

const QUEUED_BEHIND = "An earlier event of this refund is still waiting, and events are decided in order.";
const DECISION_SAVEPOINT = "refund_effect_decision";
const DELIVERY_RETRY_DELAYS_MS: readonly number[] = [100, 200, 400, 800];
/** After a delivery has waited in vain, how long the deliveries that follow keep a waiting event at once. */
const DELIVERY_RETRY_REST_MS = 15_000;

const waitedInVainAt = new WeakMap<object, number>();

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Lets one decision at a time be made for an effect, until the transaction ends. */
export async function decideRefundEffectInTurn(db: PgQueryable, kind: RefundEffectKind, key: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${effectTables[kind].lock}${key}`]);
}

/** What kind of error it was, without its message, which can hold data of the refund. */
function failureKind(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const code =
    "code" in error && typeof error.code === "string" && /^[0-9A-Z_]{1,40}$/.test(error.code) ? error.code : null;
  return code ? `${error.name} ${code}` : error.name;
}

async function readWaitingEvents(
  db: PgQueryable,
  target: Readonly<{ kind: RefundEffectKind; key: string }>,
): Promise<Readonly<{ exists: boolean; waiting: readonly WaitingRefundEffectEvent[] }>> {
  const { table, key } = effectTables[target.kind];
  const result = await db.query<{ waiting_events: unknown }>(
    `SELECT waiting_events
     FROM ${table}
     WHERE ${key} = $1`,
    [target.key],
  );
  const row = result.rows[0];
  const waiting = row?.waiting_events;
  return {
    exists: row !== undefined,
    waiting: Array.isArray(waiting) ? (waiting as WaitingRefundEffectEvent[]) : [],
  };
}

/**
 * Keeps the events still waiting on an effect, in the order they are decided. An effect with no row
 * gets one that only holds them. With nothing left waiting, a row that only held them is removed.
 */
async function storeWaitingEvents(
  db: PgQueryable,
  target: RefundEffectWaitTarget,
  exists: boolean,
  waiting: readonly WaitingRefundEffectEvent[],
): Promise<void> {
  const { table, key } = effectTables[target.kind];
  if (waiting.length === 0) {
    await db.query(
      `UPDATE ${table}
       SET waiting_events = NULL
       WHERE ${key} = $1
         AND waiting_events IS NOT NULL`,
      [target.key],
    );
    await db.query(
      `DELETE FROM ${table}
       WHERE ${key} = $1
         AND status = '${REFUND_EFFECT_AWAITING_SOURCE}'
         AND waiting_events IS NULL`,
      [target.key],
    );
    return;
  }
  const events = JSON.stringify(waiting);
  const reason = waiting[0]!.reason;
  const now = new Date().toISOString();
  if (exists) {
    await db.query(
      `UPDATE ${table}
       SET waiting_events = $2::jsonb,
           failure_message = CASE WHEN status = '${REFUND_EFFECT_AWAITING_SOURCE}' THEN $3 ELSE failure_message END,
           updated_at = $4
       WHERE ${key} = $1`,
      [target.key, events, reason, now],
    );
    return;
  }
  if (target.kind === "cancellation") {
    await db.query(
      `INSERT INTO payments_order_cancellation_refund_effects (
         order_id, payment_id, refund_id, requested_amount, status, failure_message, waiting_events, created_at, updated_at
       ) VALUES ($1, NULL, NULL, NULL, '${REFUND_EFFECT_AWAITING_SOURCE}', $3, $2::jsonb, $4, $4)
       ON CONFLICT (order_id) DO UPDATE
       SET waiting_events = EXCLUDED.waiting_events,
           updated_at = EXCLUDED.updated_at`,
      [target.key, events, reason, now],
    );
    return;
  }
  if (!target.placeholder) {
    throw new Error("A support refund effect that is not recorded yet cannot keep this event waiting.");
  }
  await db.query(
    `INSERT INTO payments_support_refund_effects (
       support_request_id, refund_effect_id, order_id, payment_id, resolution_type, requested_amount, status,
       failure_message, waiting_events, created_at, updated_at
     ) VALUES ($1, $5, $6, NULL, $7, NULL, '${REFUND_EFFECT_AWAITING_SOURCE}', $3, $2::jsonb, $4, $4)
     ON CONFLICT (support_request_id) DO UPDATE
     SET waiting_events = EXCLUDED.waiting_events,
         updated_at = EXCLUDED.updated_at`,
    [
      target.key,
      events,
      reason,
      now,
      target.placeholder.refundEffectId,
      target.placeholder.orderId,
      target.placeholder.resolutionType,
    ],
  );
}

type DecisionWait = Readonly<{ reason: string; cause: unknown; awaits?: RefundEffectAwaits | undefined }>;

function waitingEventOf(
  event: RefundEffectDecisionEvent,
  { reason, awaits }: Pick<DecisionWait, "reason" | "awaits">,
): WaitingRefundEffectEvent {
  return {
    id: String(event.id),
    type: event.type,
    data: event.data,
    tenantId: event.tenantId,
    audit: event.audit,
    trace: event.trace ?? null,
    occurredAt: event.timing?.occurredAt ?? null,
    recordedAt: event.timing?.recordedAt ?? null,
    reason,
    since: new Date().toISOString(),
    awaits,
  };
}

function eventOfWaiting(entry: WaitingRefundEffectEvent): RefundEffectDecisionEvent {
  return {
    id: entry.id,
    type: entry.type,
    data: entry.data,
    tenantId: entry.tenantId as EventStoreContext["tenantId"],
    audit: entry.audit as EventStoreContext["audit"],
    trace: (entry.trace ?? undefined) as EventStoreContext["trace"],
    timing: {
      ...(entry.occurredAt ? { occurredAt: entry.occurredAt } : {}),
      ...(entry.recordedAt ? { recordedAt: entry.recordedAt } : {}),
    },
  };
}

/**
 * Makes one decision so that it either completes or leaves nothing behind. Returns null when it was
 * made, and why not when it has to wait. A decision taken from the waiting events also waits when
 * the refund cannot be reserved as things stand, so the events behind it are kept and an operator
 * is shown the reason; on delivery that refusal still fails the event.
 */
async function attemptDecision(
  db: PgQueryable,
  decide: () => Promise<void>,
  options: Readonly<{ keepRefusedWaiting: boolean }>,
): Promise<DecisionWait | null> {
  await db.query(`SAVEPOINT ${DECISION_SAVEPOINT}`);
  try {
    await decide();
  } catch (error) {
    await db.query(`ROLLBACK TO SAVEPOINT ${DECISION_SAVEPOINT}`);
    await db.query(`RELEASE SAVEPOINT ${DECISION_SAVEPOINT}`);
    if (error instanceof RefundEffectSourceWait) {
      return { reason: error.message, cause: error.cause, awaits: error.awaits };
    }
    if (options.keepRefusedWaiting && error instanceof PaymentsDomainError) {
      return { reason: `The refund could not be reserved: ${error.message}`, cause: error };
    }
    throw error;
  }
  await db.query(`RELEASE SAVEPOINT ${DECISION_SAVEPOINT}`);
  return null;
}

/** Decides the waiting events of an effect in order, and keeps the first that still waits with those behind it. */
async function decideWaitingEvents(
  db: PgQueryable,
  decider: RefundEffectDecider,
  target: RefundEffectWaitTarget,
  queue: readonly WaitingRefundEffectEvent[],
): Promise<void> {
  let remaining: readonly WaitingRefundEffectEvent[] = [];
  for (const [index, entry] of queue.entries()) {
    const waits = await attemptDecision(db, () => decider.decide(target.key, eventOfWaiting(entry)), {
      keepRefusedWaiting: true,
    });
    if (waits !== null) {
      remaining = [{ ...entry, reason: waits.reason, awaits: waits.awaits }, ...queue.slice(index + 1)];
      break;
    }
  }
  await storeWaitingEvents(db, target, true, remaining);
}

/**
 * Decides a delivered event for one refund effect, without letting a read model that is behind hold
 * the events of other refunds.
 *
 * A decision that has to wait is tried a few more times a moment apart, which is enough for a read
 * model that is only a moment behind. When it still waits, the event is kept on the effect and
 * null is returned, so the delivery ends normally and the events after it go through; the
 * payments.refund-decisions job decides it once the read model has caught up, and Payment
 * reconciliation lists it for an operator while it has not. A decision that waits for a dispute's
 * outcome is kept at once and is not listed, because a bank can take months to decide. After one delivery has waited in vain,
 * those that follow shortly keep their event at once, so a read model that stays behind holds each
 * of them for no longer than it held the first.
 * While an effect has events waiting, later events of the same effect are kept behind them and
 * decided in the same order.
 *
 * Only an effect that has no row and cannot be given one asks for its event again: the request is
 * returned for the handler to throw once it has gone through the event's other effects.
 */
export async function deliverRefundEffectEvent(
  db: PgQueryable,
  decider: RefundEffectDecider,
  target: RefundEffectWaitTarget,
  event: RefundEffectDecisionEvent,
): Promise<Error | null> {
  await decideRefundEffectInTurn(db, target.kind, target.key);
  const effect = await readWaitingEvents(db, target);
  const eventId = String(event.id);
  if (effect.waiting.length > 0) {
    const queue = effect.waiting.some((entry) => entry.id === eventId)
      ? effect.waiting
      : [...effect.waiting, waitingEventOf(event, { reason: QUEUED_BEHIND })];
    await decideWaitingEvents(db, decider, target, queue);
    return null;
  }
  const attempt = () => attemptDecision(db, () => decider.decide(target.key, event), { keepRefusedWaiting: false });
  let waits = await attempt();
  if (waits === null) return null;
  // An effect with no row can keep an event only when the event says what the row would hold.
  const canKeep = effect.exists || target.kind === "cancellation" || target.placeholder !== null;
  if (!canKeep) {
    const askAgain = createProjectionDependencyWaitError(waits.reason, eventId);
    if (waits.cause !== undefined) askAgain.cause = waits.cause;
    return askAgain;
  }
  const waitedInVain = waitedInVainAt.get(decider.owner);
  const isBehind = waits.awaits === undefined;
  if (isBehind && (waitedInVain === undefined || Date.now() - waitedInVain >= DELIVERY_RETRY_REST_MS)) {
    // Each try reads what has been committed since the one before it.
    for (const delayMs of decider.retryDelaysMs ?? DELIVERY_RETRY_DELAYS_MS) {
      await pause(delayMs);
      waits = await attempt();
      if (waits === null) return null;
    }
    waitedInVainAt.set(decider.owner, Date.now());
  }
  await storeWaitingEvents(db, target, effect.exists, [waitingEventOf(event, waits)]);
  return null;
}

/**
 * Decides the events waiting on refund effects whose read models may have caught up since. Each
 * effect is decided in a transaction of its own, the way a delivery decides it, so one that still
 * waits or fails does not stop the others. An effect another worker is deciding is left to it.
 * Those tried and still waiting move to the back, and so do those that failed, so every waiting effect
 * gets its turn. Returns how many effects were looked at.
 */
export async function takeUpWaitingRefundEffects(
  pool: PgTransactionalPool,
  deciders: readonly RefundEffectDecider[],
  options: Readonly<{ limit?: number }> = {},
): Promise<number> {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  let checked = 0;
  for (const decider of deciders) {
    const { table, key, lock } = effectTables[decider.kind];
    const waiting = await pool.query<{ key: string }>(
      `SELECT ${key} AS key
       FROM ${table}
       WHERE waiting_events IS NOT NULL
       ORDER BY updated_at ASC, ${key} ASC
       LIMIT $1`,
      [limit],
    );
    checked += waiting.rows.length;
    for (const row of waiting.rows) {
      const target: RefundEffectWaitTarget =
        decider.kind === "cancellation"
          ? { kind: "cancellation", key: row.key }
          : { kind: "support", key: row.key, placeholder: null };
      try {
        await withProjectionTransaction(pool, undefined, (client) =>
          runInProjectionDbContext(client, async () => {
            const turn = await client.query<{ taken: boolean }>(
              "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS taken",
              [`${lock}${row.key}`],
            );
            if (turn.rows[0]?.taken !== true) return;
            const effect = await readWaitingEvents(client, target);
            if (effect.waiting.length > 0) await decideWaitingEvents(client, decider, target, effect.waiting);
          }),
        );
      } catch (error) {
        // The effect keeps its waiting events. It says that deciding it failed, for the list an
        // operator sees. When not even that can be recorded, it is only tried again.
        await pool
          .query(
            `UPDATE ${table}
             SET waiting_events = jsonb_set(waiting_events #- '{0,awaits}', '{0,reason}', to_jsonb($2::text)),
                 updated_at = $3
             WHERE ${key} = $1
               AND waiting_events IS NOT NULL`,
            [
              row.key,
              `Deciding the refund failed unexpectedly (${failureKind(error)}). It is tried again on every run.`,
              new Date().toISOString(),
            ],
          )
          .catch(() => undefined);
      }
    }
  }
  return checked;
}

/** One refund effect whose decision has waited longer than a read model normally takes, as a reconciliation pass reports it. */
export type WaitingRefundEffectAttention = Readonly<{
  order_id: string | null;
  payment_id: string | null;
  reason: string;
}>;

/**
 * Refund effects that have waited longer than `olderThanMs` for anything but a dispute's outcome,
 * longest first, with why each still waits. The list is capped; `unlisted` says how many more are waiting when it was cut short.
 */
export async function listOverdueWaitingRefundEffects(
  db: PgQueryable,
  options: Readonly<{ olderThanMs?: number; limit?: number }> = {},
): Promise<
  Readonly<{ listed: readonly WaitingRefundEffectAttention[]; unlisted: WaitingRefundEffectAttention | null }>
> {
  const olderThanMs = options.olderThanMs ?? 10 * 60 * 1000;
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const before = new Date(Date.now() - olderThanMs).toISOString();
  const listed: WaitingRefundEffectAttention[] = [];
  let more = 0;
  for (const { table } of Object.values(effectTables)) {
    const result = await db.query<{
      order_id: string;
      payment_id: string | null;
      reason: string | null;
      since: string | null;
      total: number | string;
    }>(
      `SELECT order_id,
              payment_id,
              waiting_events->0->>'reason' AS reason,
              waiting_events->0->>'since' AS since,
              count(*) OVER () AS total
       FROM ${table}
       WHERE waiting_events IS NOT NULL
         AND waiting_events->0->>'awaits' IS DISTINCT FROM '${REFUND_EFFECT_AWAITS_DISPUTE}'
         AND waiting_events->0->>'since' <= $1
       ORDER BY waiting_events->0->>'since' ASC, order_id ASC
       LIMIT $2`,
      [before, limit],
    );
    more += Number(result.rows[0]?.total ?? 0) - result.rows.length;
    for (const row of result.rows) {
      listed.push({
        order_id: row.order_id,
        payment_id: row.payment_id,
        reason: `The refund decision for order ${row.order_id} has been waiting since ${row.since ?? "an unknown time"}: ${row.reason ?? "no reason was recorded."}`,
      });
    }
  }
  return {
    listed,
    unlisted:
      more > 0
        ? {
            order_id: null,
            payment_id: null,
            reason: `${more} more refund ${more === 1 ? "decision is" : "decisions are"} waiting on a read model and ${more === 1 ? "is" : "are"} not listed here.`,
          }
        : null,
  };
}
