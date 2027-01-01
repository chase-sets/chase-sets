import { randomUUID } from "node:crypto";
import { z } from "zod";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ProviderUsageSnapshot } from "../../source-observations/api/provider-adapters/provider-adapter";
import {
  evaluateScrydexBillingPeriod,
  scrydexBillingPeriodSchema,
  scrydexPeriodCap,
} from "../domain/scrydex-billing-period";
import {
  emptyScrydexUsageAuthority,
  foldScrydexUsage,
  scrydexUsageAuthoritySchema,
  scrydexUsageAuthorityView,
  scrydexUsageBalance,
  type ScrydexUsageAuthority,
} from "../domain/scrydex-usage-authority";
import {
  CountAcquisitionRefused,
  CountPeriodCapRefused,
  countAllocationEndSchemaVersion,
  countAllocationSchema,
  countAllocationSchemaVersion,
  countFingerprint,
  countPreparationViewSchemaVersion,
  countQueryKey,
  countQuerySchema,
  countQuoteDebitSchema,
  countQuoteDebitsMax,
  countSourceIsCurrent,
  countTimeIsCurrent,
  countQuoteSchema,
  projectCountSpend,
  countResultSchema,
  type CountAuthority,
  type CountPeriodGate,
  type CountPreparationView,
  type CountQuote,
  type CountQuoteDebit,
  type CountSpend,
  type CountTarget,
  type ScrydexCountEvidence,
  type ScrydexCountQuery,
} from "../domain/count-acquisition";

// Scrydex account usage may lag live spend by 20-30 minutes per provider policy.
const SCRYDEX_USAGE_LAG_MS = 30 * 60 * 1000;
// A quote expires 15 minutes after it is made and admission follows the quote, so no
// allocation recorded earlier can still be active; expiry decides activity, and this
// scan bound doubles that lifetime as a margin for replica clock skew.
const ALLOCATION_WINDOW_MS = 2 * 900_000;
type Allocation = Readonly<{
  executionId: string;
  quoteId: string;
  plannedCredits: number;
  converted: number;
  admittedAt: string;
  expiresAt: string;
  endedAt: string | null;
}>;
const debitPayloadSchema = z.object({ query: countQuerySchema, credits: z.literal(1) }).strict();
const usageSchema = z
  .object({
    remainingCredits: z.number().int().min(0).max(2147483647).nullable(),
    totalCredits: z.number().int().min(0).max(2147483647).nullable(),
    // Reported consumption; rows retained before it was recorded omit it.
    usedCredits: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    observedAt: z.iso.datetime({ offset: true }).nullable(),
    attemptState: z.enum(["checked", "unavailable", "not-configured"]),
    billingPeriod: scrydexBillingPeriodSchema.nullable().optional(),
    // When the read was sent; rows retained before it was recorded fall back to recording time.
    attemptedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
type Row = { event_id: string; payload: unknown; recorded_at: Date | string };
/** The usage the billing-period gate evaluates; it validates every field itself. */
type PeriodLedgerSnapshot = {
  allowance: number | null;
  balance: number | null | undefined;
  observedAt: string | null;
  period: Readonly<{ startsAt: string; endsAt: string; overageCreditsConsumed: number }> | null | undefined;
};
export type CountStore = ReturnType<typeof createCountStore>;
export function countAccountSlot(environment: string, revision: string): string {
  return countFingerprint({ provider: "scrydex", environment, revision });
}
export async function lockCountHeadroom(db: PgQueryable, slot: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`catalog-count:${slot}`]);
}
export function createCountStore(db: PgTransactionalPool, slot: string, now = () => new Date().toISOString()) {
  async function append(
    kind: string,
    payload: unknown,
    extra: {
      quoteId?: string;
      query?: ScrydexCountQuery;
      debitId?: string;
      scopeRecordId?: string;
      kind?: string;
    } = {},
    target: PgQueryable = db,
  ) {
    const id = randomUUID();
    await target.query(
      `INSERT INTO catalog_scope_sync_count_history (event_id, account_slot, event_kind, quote_id, query_key, debit_id, scope_record_id, count_kind, payload, recorded_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::timestamptz)`,
      [
        id,
        slot,
        kind,
        extra.quoteId ?? null,
        extra.query ? countQueryKey(extra.query) : null,
        extra.debitId ?? null,
        extra.scopeRecordId ?? null,
        extra.kind ?? null,
        JSON.stringify(payload),
        now(),
      ],
    );
    return id;
  }
  async function latest(query: ScrydexCountQuery, target: PgQueryable = db) {
    const rows = await target.query<Row & { result: unknown }>(
      `SELECT d.event_id, d.payload, d.recorded_at, r.payload AS result
      FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result'
      WHERE d.account_slot=$1 AND d.query_key=$2 AND d.event_kind='debit' ORDER BY d.position DESC LIMIT 1`,
      [slot, countQueryKey(query)],
    );
    return rows.rows[0] ?? null;
  }
  async function read(query: ScrydexCountQuery, target: PgQueryable = db) {
    const row = await latest(query, target);
    const parsed = countResultSchema.safeParse(row?.result);
    return parsed.success &&
      parsed.data.outcome === "complete" &&
      countSourceIsCurrent(parsed.data.evidence, query, now()) &&
      parsed.data.evidence.sourceId === row?.event_id
      ? parsed.data.evidence
      : null;
  }
  async function blocked(query: ScrydexCountQuery, target: PgQueryable = db) {
    const row = await latest(query, target);
    if (!row) return false;
    const result = countResultSchema.safeParse(row.result);
    if (!result.success || result.data.outcome === "uncertain") return true;
    return Date.parse(now()) - new Date(row.recorded_at).getTime() <= 900_000;
  }
  /** Whole-quote allocations recorded for one quote, or within the active window; null when any row is invalid. */
  async function allocations(
    target: PgQueryable,
    scope: { quoteId: string } | { since: string },
  ): Promise<Allocation[] | null> {
    const rows = await target.query<{
      event_id: string;
      quote_id: string | null;
      payload: unknown;
      recorded_at: Date | string;
      converted: string;
      ended_at: Date | string | null;
    }>(
      `SELECT a.event_id,a.quote_id,a.payload,a.recorded_at,
      (SELECT count(*) FROM catalog_scope_sync_count_history d
        WHERE d.account_slot=a.account_slot AND d.quote_id=a.quote_id AND d.event_kind='debit')::text AS converted,
      (SELECT min(e.recorded_at) FROM catalog_scope_sync_count_history e
        WHERE e.account_slot=a.account_slot AND e.quote_id=a.quote_id AND e.event_kind='allocation-ended') AS ended_at
      FROM catalog_scope_sync_count_history a
      WHERE a.account_slot=$1 AND a.event_kind='allocated'
        AND ($2::text IS NULL OR a.quote_id=$2) AND ($3::timestamptz IS NULL OR a.recorded_at >= $3::timestamptz)
      ORDER BY a.position`,
      [slot, "quoteId" in scope ? scope.quoteId : null, "since" in scope ? scope.since : null],
    );
    const parsed: Allocation[] = [];
    for (const row of rows.rows) {
      const payload = countAllocationSchema.safeParse(row.payload);
      const converted = Number(row.converted);
      if (!payload.success || !row.quote_id || !Number.isSafeInteger(converted)) return null;
      parsed.push({
        executionId: row.event_id,
        quoteId: row.quote_id,
        plannedCredits: payload.data.plannedCredits,
        converted,
        admittedAt: new Date(row.recorded_at).toISOString(),
        expiresAt: payload.data.expiresAt,
        endedAt: row.ended_at === null ? null : new Date(row.ended_at).toISOString(),
      });
    }
    // One execution per quote: a second allocation is never written, so reading one is corruption.
    return "quoteId" in scope && parsed.length > 1 ? null : parsed;
  }
  const allocationActive = (allocation: Allocation, at: string) =>
    allocation.endedAt === null && Date.parse(allocation.expiresAt) >= Date.parse(at);
  /** Folds the usage history rows after `position` into `held`, in history order. */
  async function foldUsageAfter(target: PgQueryable, held: ScrydexUsageAuthority, position: string) {
    // Ordered by the bigint column, not a text alias, so 1000 folds after 999.
    const rows = await target.query<Row & { history_position: string }>(
      `SELECT h.position::text AS history_position,h.event_id,h.payload,h.recorded_at
      FROM catalog_scope_sync_count_history h
      WHERE h.account_slot=$1 AND h.event_kind='usage' AND h.position > $2::bigint ORDER BY h.position`,
      [slot, position],
    );
    return rows.rows.reduce(
      ({ authority }, row) => {
        const usage = usageSchema.safeParse(row.payload);
        // A row retained without its attempt time is dated when it was recorded.
        const attemptedAt = (usage.success && usage.data.attemptedAt) || new Date(row.recorded_at).toISOString();
        return {
          authority: foldScrydexUsage(
            authority,
            usage.success
              ? usage.data
              : { attemptState: "unavailable", remainingCredits: null, totalCredits: null, observedAt: null },
            attemptedAt,
          ),
          foldedThrough: row.history_position,
        };
      },
      { authority: held, foldedThrough: position },
    );
  }
  /**
   * The retained usage authority caught up with any history it has not folded yet;
   * null when none was retained or it is unreadable, which closes authority.
   */
  async function usageAuthority(target: PgQueryable): Promise<ScrydexUsageAuthority | null> {
    const rows = await target.query<{ payload: unknown; folded_through: string }>(
      "SELECT payload,folded_through::text AS folded_through FROM catalog_scope_sync_count_usage_authority WHERE account_slot=$1",
      [slot],
    );
    const parsed = scrydexUsageAuthoritySchema.safeParse(rows.rows[0]?.payload);
    if (!parsed.success) return null;
    return (await foldUsageAfter(target, parsed.data, rows.rows[0]!.folded_through)).authority;
  }
  /** Counts, the whole limits of batches and open quote allocations that a usage read of `since` may not show yet. */
  async function commitments(target: PgQueryable, since: string | null, at: string): Promise<number | null> {
    const totals = await target.query<{ debits: string; reserved: string }>(
      `SELECT
      (SELECT count(*) FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND event_kind='debit'
        AND recorded_at > $2::timestamptz)::text AS debits,
      COALESCE((SELECT sum(GREATEST(0,(budget->'creditedProviderRequestLimits'->>'scrydex')::bigint))
        FROM catalog_scope_sync_batches WHERE status IN ('queued','running')
        OR updated_at > $2::timestamptz),0)::text AS reserved`,
      [slot, since],
    );
    const debits = Number(totals.rows[0]?.debits),
      reserved = Number(totals.rows[0]?.reserved);
    // Converted credits are already debits, so only the unconverted remainder of an allocation is held.
    const held = await allocations(target, {
      since: new Date(Date.parse(at) - ALLOCATION_WINDOW_MS).toISOString(),
    });
    const allocated = held?.reduce(
      (sum, allocation) =>
        sum + (allocationActive(allocation, at) ? Math.max(0, allocation.plannedCredits - allocation.converted) : 0),
      0,
    );
    return Number.isSafeInteger(debits) && Number.isSafeInteger(reserved) && allocated !== undefined
      ? debits + reserved + allocated
      : null;
  }
  async function ledger(target: PgQueryable = db) {
    const usage = await usageAuthority(target);
    const view = scrydexUsageAuthorityView(usage);
    const at = now();
    const checkedAt = usage?.checkedAt ?? null;
    const unreflectedSince = checkedAt ? new Date(Date.parse(checkedAt) - SCRYDEX_USAGE_LAG_MS).toISOString() : null;
    const committed = await commitments(target, unreflectedSince, at);
    const fresh =
      checkedAt !== null &&
      countTimeIsCurrent(
        { observedAt: checkedAt, expiresAt: new Date(Date.parse(checkedAt) + 900_000).toISOString() },
        at,
      );
    const balance = view.balance;
    const valid = fresh && view.open && balance !== null && committed !== null;
    return {
      at,
      fingerprint: view.fingerprint,
      observedAt: checkedAt,
      usage,
      open: view.open,
      balance,
      unreflectedCredits: valid ? committed : null,
      // Unclamped: a negative value means retained commitments already exceed the usage snapshot.
      net: valid ? balance - committed : null,
    };
  }
  /** Retained usage less unreflected debits, batch reservations and unconverted quote allocations. */
  async function authority(target: PgQueryable = db): Promise<CountAuthority> {
    const current = await ledger(target);
    const headroom = current.net === null ? null : Math.max(0, current.net);
    return { fingerprint: current.fingerprint, headroom, allowed: headroom !== null };
  }
  // Count captures are no longer made. The billing period in which one ran still counts what it sent. When their table
  // goes, `uncertain` stays: it is about ordinary requests.
  /** Usage reads that captures sent since, and earlier requests of the period whose outcome is not known. */
  async function capturedCredits(
    target: PgQueryable,
    runId: string,
    since: string | null,
    periodStart: string | null,
  ): Promise<number | null> {
    const usage = await target.query<{ credits: string; uncertain: string }>(
      `SELECT count(*)::text AS credits,
      (SELECT count(*) FROM catalog_scope_sync_count_history d
        WHERE d.account_slot=$3 AND d.event_kind='debit' AND d.recorded_at <= $2::timestamptz
        AND d.recorded_at >= $4::timestamptz
        AND NOT EXISTS (SELECT 1 FROM catalog_scope_sync_count_history r
          WHERE r.debit_id=d.event_id AND r.event_kind='result' AND r.payload->>'outcome'='complete'))::text AS uncertain
      FROM
      (SELECT DISTINCT ON (run_id) run_id,payload FROM catalog_scope_sync_count_capture_history ORDER BY run_id,position DESC) r,
      LATERAL jsonb_array_elements(r.payload->'sends') s
      WHERE r.run_id<>$1 AND s->>'category'='usage'
      AND ((s->>'debitedAt')::timestamptz > $2::timestamptz
        OR (s->>'status' IS NULL AND (s->>'debitedAt')::timestamptz >= $4::timestamptz))`,
      [runId, since, slot, periodStart],
    );
    const usageCredits = Number(usage.rows[0]?.credits);
    const uncertainCredits = Number(usage.rows[0]?.uncertain);
    return Number.isSafeInteger(usageCredits) && Number.isSafeInteger(uncertainCredits)
      ? usageCredits + uncertainCredits
      : null;
  }
  /** The retained usage snapshot and every durable commitment it may not yet reflect, read through `target`. */
  async function periodLedger(runId: string, target: PgQueryable = db) {
    const current = await ledger(target);
    const since = current.observedAt
      ? new Date(Date.parse(current.observedAt) - SCRYDEX_USAGE_LAG_MS).toISOString()
      : null;
    const captured = await capturedCredits(target, runId, since, current.usage?.period?.startsAt ?? null);
    const snapshot: PeriodLedgerSnapshot = {
      // The conservative aggregate: the period gate's consumption (allowance less
      // balance) is never below the highest consumption retained for the period.
      allowance: current.open ? current.usage!.allowance : null,
      balance: current.balance,
      observedAt: current.observedAt,
      period: current.usage?.period ? { ...current.usage.period, overageCreditsConsumed: current.usage.overage } : null,
    };
    return {
      snapshot,
      durableCredits:
        current.unreflectedCredits !== null && captured !== null ? current.unreflectedCredits + captured : null,
    };
  }
  /**
   * What the period's limit leaves for imports, from the last complete usage read, however old it is, and what was
   * committed since; null when that is not known. The whole limit of each batch counts as committed. It holds no single
   * import: the caller counts those that had not ended by `since`. Negative when more is committed than allowed.
   */
  async function importCredits(target: PgQueryable): Promise<Readonly<{ left: number; since: string }> | null> {
    const usage = await usageAuthority(target);
    if (!usage?.period || !usage.checkedAt || usage.allowance === null) return null;
    const balance = scrydexUsageBalance(usage);
    if (balance === null) return null;
    const at = now();
    const resetsAt = usage.resetsAt ?? usage.period.endsAt;
    // After the period the account starts anew, whether that was read yet or not.
    const isOver = Date.parse(resetsAt) <= Date.parse(at);
    if (!isOver && usage.overage > 0) return null;
    const used = isOver ? 0 : usage.allowance - balance;
    // A request shows in the provider's usage a while after it was sent.
    const since = new Date(Date.parse(isOver ? resetsAt : usage.checkedAt) - SCRYDEX_USAGE_LAG_MS).toISOString();
    const committed = await commitments(target, since, at);
    const captured = await capturedCredits(target, "", since, isOver ? resetsAt : usage.period.startsAt);
    if (committed === null || captured === null) return null;
    return { left: Math.min(usage.allowance, scrydexPeriodCap) - used - committed - captured, since };
  }
  /**
   * The billing-period cap for one send plan, evaluated with the
   * landed gate inside the caller's headroom-locked transaction: U is every
   * durable commitment the retained snapshot may not reflect plus the reserve.
   */
  async function periodAdmission(target: PgQueryable, gate: CountPeriodGate, plannedCredits: number) {
    const current = await periodLedger(gate.runId, target);
    const decision = evaluateScrydexBillingPeriod({
      snapshot: current.snapshot,
      reserve: gate.reserve,
      durableCredits: current.durableCredits,
      plannedCredits,
      runId: gate.runId,
      now: now(),
    });
    gate.decided(decision);
    if (!decision.admitted) throw new CountPeriodCapRefused(decision);
  }
  async function saveQuote(quote: CountQuote, owner: string) {
    await append("quoted", { quote, owner }, { quoteId: quote.quoteId });
  }
  async function loadQuote(quoteId: string, owner: string, target: PgQueryable = db): Promise<CountQuote> {
    const rows = await target.query<Row>(
      `SELECT event_id,payload,recorded_at FROM catalog_scope_sync_count_history
      WHERE account_slot=$1 AND quote_id=$2 AND event_kind='quoted' LIMIT 1`,
      [slot, quoteId],
    );
    const parsed = z
      .object({ quote: countQuoteSchema, owner: z.string().min(1) })
      .strict()
      .safeParse(rows.rows[0]?.payload);
    if (!parsed.success || parsed.data.owner !== owner) throw new CountAcquisitionRefused();
    const { fingerprint, ...value } = parsed.data.quote;
    if (countFingerprint(value) !== fingerprint || value.quoteId !== quoteId) throw new CountAcquisitionRefused();
    return parsed.data.quote;
  }
  async function retainedQuote(quote: CountQuote): Promise<CountQuote> {
    const rows = await db.query<{ query_key: string; debit_id: string; payload: unknown }>(
      "SELECT query_key,debit_id,payload FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND quote_id=$2 AND event_kind='result'",
      [slot, quote.quoteId],
    );
    const targets = await Promise.all(
      quote.targets.map(async (target) => {
        const row = rows.rows.find((row) => row.query_key === countQueryKey(target.query));
        const parsed = countResultSchema.safeParse(row?.payload);
        const source = await read(target.query);
        return source
          ? { ...target, source }
          : parsed.success &&
              parsed.data.outcome === "complete" &&
              parsed.data.evidence.sourceId === row?.debit_id &&
              countQueryKey(parsed.data.evidence.query) === countQueryKey(target.query)
            ? { ...target, source: parsed.data.evidence }
            : target;
      }),
    );
    return {
      ...quote,
      targets,
      state: await quoteState({ ...quote, targets }),
    };
  }
  async function approve(pool: PgTransactionalPool, quoteId: string, fingerprint: string, owner: string) {
    return withPgTransaction(pool, async (tx) => {
      await lockCountHeadroom(tx, slot);
      const quote = await loadQuote(quoteId, owner, tx);
      if (quote.fingerprint !== fingerprint || Date.parse(quote.expiresAt) < Date.parse(now()))
        throw new CountAcquisitionRefused();
      const approved = await tx.query(
        "SELECT event_id FROM catalog_scope_sync_count_history WHERE quote_id=$1 AND event_kind='approved' LIMIT 1",
        [quoteId],
      );
      if (!approved.rows.length) await append("approved", { fingerprint, owner }, { quoteId }, tx);
      return quote;
    });
  }
  /**
   * Whole-quote admission: under the account-slot headroom lock, the owned,
   * unexpired, never-executed quote's whole P must first be admitted by the
   * billing-period cap when gated, then still be covered in full by current net
   * headroom; its P is then held as one allocation whose event id is the single
   * execution identity, so its claims convert it without being re-gated. No
   * debit or send happens here.
   */
  async function admit(
    pool: PgTransactionalPool,
    quote: CountQuote,
    owner: string,
    expectedAuthority: CountAuthority,
    period: CountPeriodGate | null = null,
  ): Promise<string> {
    return withPgTransaction(pool, async (tx) => {
      await lockCountHeadroom(tx, slot);
      const persisted = await loadQuote(quote.quoteId, owner, tx);
      const executed = await tx.query<{ events: string }>(
        `SELECT count(*)::text AS events FROM catalog_scope_sync_count_history
        WHERE account_slot=$1 AND quote_id=$2 AND event_kind IN ('approved','debit','allocated')`,
        [slot, quote.quoteId],
      );
      const current = await ledger(tx);
      if (
        persisted.fingerprint !== quote.fingerprint ||
        Date.parse(persisted.expiresAt) < Date.parse(current.at) ||
        persisted.plannedCredits < 1 ||
        persisted.cap < persisted.plannedCredits ||
        Number(executed.rows[0]?.events) !== 0
      )
        throw new CountAcquisitionRefused();
      // Missing, stale or changed usage is the period gate's to name before the headroom refusal.
      if (period) await periodAdmission(tx, period, persisted.plannedCredits);
      if (
        !expectedAuthority.allowed ||
        !persisted.authority.allowed ||
        current.net === null ||
        current.fingerprint !== persisted.authority.fingerprint ||
        current.fingerprint !== expectedAuthority.fingerprint ||
        current.net < persisted.plannedCredits
      )
        throw new CountAcquisitionRefused();
      return append(
        "allocated",
        {
          schemaVersion: countAllocationSchemaVersion,
          admission: "whole-quote",
          plannedCredits: persisted.plannedCredits,
          quoteFingerprint: persisted.fingerprint,
          authorityFingerprint: persisted.authority.fingerprint,
          expiresAt: persisted.expiresAt,
        },
        { quoteId: quote.quoteId },
        tx,
      );
    });
  }
  /**
   * The zero-send up-front period check of an ordinary acquisition: everything
   * the quote may still debit (its cap less debits already recorded) must fit
   * the billing-period cap before the first claim. Each claim is gated again.
   */
  async function admitPeriod(pool: PgTransactionalPool, quote: CountQuote, owner: string, period: CountPeriodGate) {
    await withPgTransaction(pool, async (tx) => {
      await lockCountHeadroom(tx, slot);
      const persisted = await loadQuote(quote.quoteId, owner, tx);
      const recorded = await tx.query<{ recorded: string }>(
        `SELECT count(*)::text AS recorded FROM catalog_scope_sync_count_history
        WHERE account_slot=$1 AND quote_id=$2 AND event_kind='debit'`,
        [slot, quote.quoteId],
      );
      const debits = Number(recorded.rows[0]?.recorded);
      if (persisted.fingerprint !== quote.fingerprint || !Number.isSafeInteger(debits))
        throw new CountAcquisitionRefused();
      await periodAdmission(tx, period, Math.max(0, persisted.cap - debits));
    });
  }
  /** Terminal close: fences every later claim of the execution, which releases only unconverted capacity. */
  async function end(
    pool: PgTransactionalPool,
    quoteId: string,
    executionId: string,
    owner: string,
    state: "complete" | "failed" | "uncertain",
  ) {
    await withPgTransaction(pool, async (tx) => {
      await lockCountHeadroom(tx, slot);
      await loadQuote(quoteId, owner, tx);
      const [allocation] = (await allocations(tx, { quoteId })) ?? [];
      if (allocation?.executionId !== executionId) throw new CountAcquisitionRefused();
      if (allocation.endedAt === null)
        await append(
          "allocation-ended",
          { schemaVersion: countAllocationEndSchemaVersion, executionId, state },
          { quoteId },
          tx,
        );
    });
  }
  /** A batch reservation may not take capacity an active allocation still holds unconverted. */
  async function allocationConflict(target: PgQueryable): Promise<boolean> {
    const at = now();
    const held = await allocations(target, { since: new Date(Date.parse(at) - ALLOCATION_WINDOW_MS).toISOString() });
    return (
      !held ||
      held.some((allocation) => allocationActive(allocation, at) && allocation.converted < allocation.plannedCredits)
    );
  }
  async function claim(
    pool: PgTransactionalPool,
    quote: CountQuote,
    item: CountTarget,
    owner: string,
    expectedAuthority: CountAuthority,
    executionId?: string,
    period: CountPeriodGate | null = null,
  ): Promise<string | null> {
    return withPgTransaction(pool, async (tx) => {
      await lockCountHeadroom(tx, slot);
      const persisted = await loadQuote(quote.quoteId, owner, tx);
      // Fence first: an admitted quote is claimable only by its live execution, and
      // only while the allocation is neither ended nor expired; dropping the
      // admission mode never reaches its capacity.
      const held = await allocations(tx, { quoteId: quote.quoteId });
      const allocation = held?.[0] ?? null;
      if (
        !held ||
        (executionId
          ? allocation?.executionId !== executionId || !allocationActive(allocation, now())
          : allocation !== null)
      )
        throw new CountAcquisitionRefused();
      const approval = await tx.query(
        "SELECT event_id FROM catalog_scope_sync_count_history WHERE quote_id=$1 AND event_kind='approved' AND payload->>'fingerprint'=$2 LIMIT 1",
        [quote.quoteId, quote.fingerprint],
      );
      if (
        !approval.rows.length ||
        persisted.fingerprint !== quote.fingerprint ||
        !persisted.targets.some(
          (entry) =>
            entry.scopeRecordId === item.scopeRecordId && countQueryKey(entry.query) === countQueryKey(item.query),
        ) ||
        Date.parse(quote.expiresAt) < Date.parse(now())
      )
        throw new CountAcquisitionRefused();
      if (await read(item.query, tx)) return null;
      if (await blocked(item.query, tx)) throw new CountAcquisitionRefused();
      const current = await ledger(tx);
      const spent = await tx.query<{ aggregate: string; per_set: string; per_kind: string }>(
        `SELECT count(*)::text AS aggregate,
        count(*) FILTER (WHERE scope_record_id=$2)::text AS per_set,
        count(*) FILTER (WHERE scope_record_id=$2 AND count_kind=$3)::text AS per_kind
        FROM catalog_scope_sync_count_history WHERE quote_id=$1 AND event_kind='debit'`,
        [quote.quoteId, item.scopeRecordId, item.query.kind],
      );
      const used = spent.rows[0];
      if (
        current.net === null ||
        current.fingerprint !== expectedAuthority.fingerprint ||
        current.fingerprint !== quote.authority.fingerprint ||
        // An ordinary claim needs a free credit beyond every outstanding allocation. A
        // whole-quote claim converts one of its own credits, which leaves net
        // unchanged, so it needs only that commitments stay covered.
        (allocation ? Number(used?.aggregate) >= allocation.plannedCredits || current.net < 0 : current.net < 1) ||
        !used ||
        Number(used.aggregate) >= quote.cap ||
        Number(used.per_set) >= 2 ||
        Number(used.per_kind) >= 1
      )
        throw new CountAcquisitionRefused();
      // An admitted whole-quote claim converts capacity its admission already gated.
      if (period && !executionId) await periodAdmission(tx, period, 1);
      return append(
        "debit",
        { query: item.query, credits: 1 },
        { quoteId: quote.quoteId, query: item.query, scopeRecordId: item.scopeRecordId, kind: item.query.kind },
        tx,
      );
    });
  }
  async function result(
    debitId: string,
    quoteId: string,
    query: ScrydexCountQuery,
    outcome: "complete" | "failed" | "uncertain",
    evidence: ScrydexCountEvidence | null,
  ) {
    if (outcome === "complete" && (!countSourceIsCurrent(evidence, query, now()) || evidence.sourceId !== debitId))
      throw new CountAcquisitionRefused();
    const debit = await db.query(
      "SELECT event_id FROM catalog_scope_sync_count_history WHERE event_id=$1 AND account_slot=$2 AND quote_id=$3 AND query_key=$4 AND event_kind='debit'",
      [debitId, slot, quoteId, countQueryKey(query)],
    );
    if (!debit.rows.length) throw new CountAcquisitionRefused();
    await append("result", { outcome, evidence }, { debitId, quoteId, query });
  }
  async function quoteState(quote: CountQuote): Promise<CountQuote["state"]> {
    const rows = await db.query<{ debits: string; approvals: string; outcomes: unknown }>(
      `SELECT
      (SELECT count(*) FROM catalog_scope_sync_count_history WHERE quote_id=$1 AND event_kind='debit')::text AS debits,
      (SELECT count(*) FROM catalog_scope_sync_count_history WHERE quote_id=$1 AND event_kind='approved')::text AS approvals,
      (SELECT jsonb_agg(r.payload->>'outcome') FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result' WHERE d.quote_id=$1 AND d.event_kind='debit') AS outcomes`,
      [quote.quoteId],
    );
    const row = rows.rows[0];
    const outcomes = Array.isArray(row?.outcomes) ? row.outcomes : [];
    if (outcomes.some((outcome) => outcome === null || outcome === "uncertain")) return "uncertain";
    if (outcomes.includes("failed")) return "failed";
    if (quote.targets.every((target) => target.source) && (Number(row?.approvals) || quote.plannedCredits === 0))
      return "complete";
    return Number(row?.approvals) ? "failed" : "quoted";
  }
  /**
   * Every debit the quote owns on this account slot, joined to its retained result,
   * independent of current sources and of the capped spend history. Overflow or any
   * unreadable row makes the projection unknown; the readable rows are kept.
   */
  async function quoteDebits(quoteId: string): Promise<CountPreparationView["debits"]> {
    const rows = await db.query<{
      event_id: string;
      scope_record_id: string | null;
      count_kind: string | null;
      query_key: string | null;
      payload: unknown;
      recorded_at: Date | string;
      result: unknown;
    }>(
      `SELECT d.event_id,d.scope_record_id,d.count_kind,d.query_key,d.payload,d.recorded_at,r.payload AS result
      FROM catalog_scope_sync_count_history d
      LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result' AND r.account_slot=d.account_slot
      WHERE d.account_slot=$1 AND d.quote_id=$2 AND d.event_kind='debit' ORDER BY d.position LIMIT $3`,
      [slot, quoteId, countQuoteDebitsMax + 1],
    );
    const readAt = now();
    let reason: "overflow" | "invalid-row" | null = rows.rows.length > countQuoteDebitsMax ? "overflow" : null;
    const projected: CountQuoteDebit[] = [];
    for (const row of rows.rows.slice(0, countQuoteDebitsMax)) {
      const debit = debitPayloadSchema.safeParse(row.payload);
      const result = row.result === null ? null : countResultSchema.safeParse(row.result);
      const evidence = result?.success && result.data.outcome === "complete" ? result.data.evidence : null;
      const candidate = countQuoteDebitSchema.safeParse({
        quoteId,
        scopeRecordId: row.scope_record_id,
        kind: row.count_kind,
        queryFingerprint: row.query_key,
        debitId: row.event_id,
        credits: 1,
        debitedAt: new Date(row.recorded_at).toISOString(),
        outcome: result === null ? "acquiring" : result.success ? result.data.outcome : null,
        observedAt: evidence?.observedAt ?? null,
        expiresAt: evidence?.expiresAt ?? null,
      });
      if (
        !candidate.success ||
        !debit.success ||
        countQueryKey(debit.data.query) !== row.query_key ||
        debit.data.query.kind !== row.count_kind ||
        (evidence && evidence.sourceId !== row.event_id)
      ) {
        reason ??= "invalid-row";
        continue;
      }
      projected.push(candidate.data);
    }
    return {
      status: reason ? "unknown" : "complete",
      reason,
      readAt,
      fingerprint: reason ? null : countFingerprint(projected),
      rows: projected,
    };
  }
  /** The opt-in preparation read: unchanged retained quote plus current authority, admission and quote debits. */
  async function preparationView(quote: CountQuote): Promise<CountPreparationView> {
    const retained = await retainedQuote(quote);
    const current = await ledger();
    const held = await allocations(db, { quoteId: quote.quoteId });
    const allocation = held?.[0] ?? null;
    const debits = await quoteDebits(quote.quoteId);
    return {
      schemaVersion: countPreparationViewSchemaVersion,
      quote: retained,
      currentAuthority: {
        readAt: current.at,
        usageFingerprint: current.fingerprint,
        usageObservedAt: current.observedAt,
        state: current.net === null ? "unknown" : "allowed",
        headroom: current.net === null ? null : Math.max(0, current.net),
      },
      // An unreadable allocation is reported as held, never as absent.
      admission: !held
        ? { state: "active", plannedCredits: null, admittedAt: null, endedAt: null }
        : {
            state: !allocation
              ? "none"
              : allocation.endedAt
                ? "ended"
                : allocationActive(allocation, current.at)
                  ? "active"
                  : "expired",
            plannedCredits: allocation?.plannedCredits ?? null,
            admittedAt: allocation?.admittedAt ?? null,
            endedAt: allocation?.endedAt ?? null,
          },
      debits,
    };
  }
  async function history(limit = 50, before?: string): Promise<readonly CountSpend[]> {
    const rows = await db.query<
      Row & {
        quote_id: string;
        count_kind: "cards" | "sealed";
        result: { outcome?: CountSpend["outcome"]; evidence?: ScrydexCountEvidence } | null;
      }
    >(
      `SELECT d.event_id,d.quote_id,d.count_kind,d.payload,d.recorded_at,r.payload AS result
      FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result'
      WHERE d.account_slot=$1 AND d.event_kind='debit' AND ($2::timestamptz IS NULL OR d.recorded_at < $2::timestamptz)
      ORDER BY d.position DESC LIMIT $3`,
      [slot, before ?? null, Math.min(100, Math.max(1, limit))],
    );
    return projectCountSpend(
      rows.rows.map((row) => ({
        debitId: row.event_id,
        quoteId: row.quote_id,
        kind: row.count_kind,
        credits: 1,
        outcome: row.result?.outcome ?? "uncertain",
        debitedAt: new Date(row.recorded_at).toISOString(),
        observedAt: row.result?.evidence?.observedAt ?? null,
        expiresAt: row.result?.evidence?.expiresAt ?? null,
      })),
      now(),
    );
  }
  return {
    slot,
    periodLedger: (runId: string) => periodLedger(runId),
    importCredits,
    read,
    blocked,
    authority,
    saveQuote,
    loadQuote,
    admit,
    admitPeriod,
    approve,
    claim,
    result,
    end,
    allocationConflict,
    history,
    quoteState,
    retainedQuote,
    preparationView,
    retainUsage: async (snapshot: ProviderUsageSnapshot) => {
      const parsed = usageSchema.safeParse({
        remainingCredits: snapshot.remainingCredits,
        totalCredits: snapshot.totalCredits,
        usedCredits: snapshot.usedCredits ?? null,
        observedAt: snapshot.observedAt,
        attemptState: snapshot.attemptState,
        billingPeriod: snapshot.billingPeriod ?? null,
      });
      const payload = {
        ...(parsed.success
          ? parsed.data
          : { remainingCredits: null, totalCredits: null, observedAt: null, attemptState: "unavailable" as const }),
        attemptedAt:
          snapshot.attemptedAt && z.iso.datetime({ offset: true }).safeParse(snapshot.attemptedAt).success
            ? snapshot.attemptedAt
            : now(),
      };
      // The adapter retains each provider read once, so every row is kept: a repeated
      // failure is a new failure with its own attempt time.
      await withPgTransaction(db, async (tx) => {
        await lockCountHeadroom(tx, slot);
        await append("usage", payload, {}, tx);
        const stored = await tx.query<{ payload: unknown; folded_through: string }>(
          "SELECT payload,folded_through::text AS folded_through FROM catalog_scope_sync_count_usage_authority WHERE account_slot=$1",
          [slot],
        );
        // An unreadable or missing summary is rebuilt from the whole history.
        const held = scrydexUsageAuthoritySchema.safeParse(stored.rows[0]?.payload);
        const next = held.success
          ? await foldUsageAfter(tx, held.data, stored.rows[0]!.folded_through)
          : await foldUsageAfter(tx, emptyScrydexUsageAuthority, "0");
        await tx.query(
          `INSERT INTO catalog_scope_sync_count_usage_authority (account_slot,payload,folded_through,updated_at)
          VALUES ($1,$2::jsonb,$3::bigint,$4::timestamptz)
          ON CONFLICT (account_slot) DO UPDATE SET payload=EXCLUDED.payload,folded_through=EXCLUDED.folded_through,
            updated_at=EXCLUDED.updated_at`,
          [slot, JSON.stringify(next.authority), next.foldedThrough, now()],
        );
      });
    },
  };
}
