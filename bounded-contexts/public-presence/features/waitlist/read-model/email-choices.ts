import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { waitlistEmailPolicy } from "../domain/email-policy";

/** The error a delivery keeps that was queued when its address stopped these emails. */
export const WAITLIST_EMAILS_STOPPED_LAST_ERROR = "not sent: the address stopped waitlist emails";

export type WaitlistMailWithheldReason = "no-postal-address" | "stopped" | "no-signup";

/** What every commercial waitlist email carries, or why none may go to this address. */
export type WaitlistMail =
  | Readonly<{ linkKey: string; postalAddress: string }>
  | Readonly<{ withheld: WaitlistMailWithheldReason; before: boolean }>;

/** Records for good that the email of a fact is never sent. The first reason stays. */
export async function withholdWaitlistMail(
  db: PgQueryable,
  sourceEventId: string,
  reason: WaitlistMailWithheldReason,
): Promise<void> {
  await db.query(
    `INSERT INTO public_presence_waitlist_email_withheld (source_event_id, reason, withheld_at)
           VALUES ($1, $2, now())
           ON CONFLICT (source_event_id) DO NOTHING`,
    [sourceEventId, reason],
  );
}

/**
 * Reads what a commercial email to a normalized address about one fact needs, and gives the address its link key
 * the first time. A fact whose email is withheld stays withheld, whatever changes before a replay. The upsert
 * locks the address's row until the caller's transaction ends, so an address that stops these emails meanwhile
 * waits for it and then finds what it queued.
 */
export async function readWaitlistMail(
  db: PgQueryable,
  { email, sourceEventId }: Readonly<{ email: string; sourceEventId: string }>,
): Promise<WaitlistMail> {
  const before = await db.query<{ reason: WaitlistMailWithheldReason }>(
    `SELECT reason FROM public_presence_waitlist_email_withheld WHERE source_event_id = $1`,
    [sourceEventId],
  );
  if (before.rows[0]) {
    return { withheld: before.rows[0].reason, before: true };
  }
  const withhold = async (reason: WaitlistMailWithheldReason) => {
    await withholdWaitlistMail(db, sourceEventId, reason);
    return { withheld: reason, before: false } as const;
  };
  const policy = await db.query<{ postal_address: string | null }>(
    `SELECT NULLIF(btrim(regexp_replace(value->>'postalAddress', '[[:space:]]+', ' ', 'g')), '') AS postal_address
           FROM platform_policy_documents
           WHERE policy_key = $1 AND status = 'active' AND effective_from <= now()
             AND (effective_until IS NULL OR now() < effective_until)
           ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1`,
    [waitlistEmailPolicy.policyKey],
  );
  const postalAddress = policy.rows[0]?.postal_address;
  if (!postalAddress) {
    return withhold("no-postal-address");
  }
  const choice = await db.query<{ link_key: string; stopped: boolean }>(
    `INSERT INTO public_presence_waitlist_email_choices (email, link_key, created_at)
           VALUES ($1, replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), now())
           ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
           RETURNING link_key, stopped_at IS NOT NULL AS stopped`,
    [email],
  );
  const row = choice.rows[0];
  if (!row) {
    throw new Error("A waitlist address has no link key.");
  }
  return row.stopped ? withhold("stopped") : { linkKey: row.link_key, postalAddress };
}

/** What a claimed commercial email may do now, or null when its claim is no longer the one that asks. */
export type WaitlistSend = Readonly<{
  /** False for a link no address has, so nobody could stop the email by it. */
  known: boolean;
  stopped: boolean;
  postalAddress: string | null;
  /** When the claim runs out, or the policy with the address if that is sooner. An answer that arrives later no longer counts. */
  validUntil: Date;
}>;

/**
 * The last read before a commercial email goes to its provider: whether the claim still holds, what the address
 * its link belongs to chose, and our postal address as it is now. It is one statement, so the three are true at
 * the same time. It goes by the database's clock as it runs: a time taken before, or the start of its transaction,
 * would hide a claim or a policy that ended while it waited.
 */
export async function readWaitlistSend(
  db: PgQueryable,
  claim: Readonly<{ deliveryId: string; claimOwnerId: string; attemptCount: number }>,
): Promise<WaitlistSend | null> {
  const found = await db.query<{
    known: boolean;
    stopped: boolean;
    valid_until: Date | string;
    postal_address: string | null;
  }>(
    `SELECT choice.link_key IS NOT NULL AS known, choice.stopped_at IS NOT NULL AS stopped,
             LEAST(outbox.claimed_until, policy.effective_until) AS valid_until, policy.postal_address
           FROM notification_outbox AS outbox
           LEFT JOIN LATERAL
             (SELECT effective_until, NULLIF(btrim(regexp_replace(value->>'postalAddress', '[[:space:]]+', ' ', 'g')), '') AS postal_address
                FROM platform_policy_documents
                WHERE policy_key = $4 AND status = 'active' AND effective_from <= clock_timestamp()
                  AND (effective_until IS NULL OR clock_timestamp() < effective_until)
                ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1) AS policy ON true
           LEFT JOIN public_presence_waitlist_email_choices AS choice
             ON choice.link_key = substring(outbox.channel_json::jsonb #>> '{templateData,unsubscribeLink}' FROM '[?]key=([0-9a-f]{64})$')
           WHERE outbox.delivery_id = $1 AND outbox.claim_owner_id = $2 AND outbox.attempt_count = $3
             AND outbox.status = 'sending' AND outbox.claimed_until > clock_timestamp()`,
    [claim.deliveryId, claim.claimOwnerId, claim.attemptCount, waitlistEmailPolicy.policyKey],
  );
  const row = found.rows[0];
  return row
    ? {
        known: row.known,
        stopped: row.stopped,
        postalAddress: row.postal_address,
        validUntil: new Date(row.valid_until),
      }
    : null;
}

/**
 * The address an unsubscribe link belongs to, with what is stored of its choice and the version that said so. Its
 * row stays locked until the transaction ends, so choices of one address take turns, and take turns with what is
 * being queued for it.
 */
export async function lockWaitlistEmailChoice(
  db: PgQueryable,
  linkKey: string,
): Promise<Readonly<{ email: string; stopped: boolean; version: number }> | null> {
  const found = await db.query<{ email: string; stopped: boolean; version: string | number }>(
    `SELECT email, stopped_at IS NOT NULL AS stopped, choice_version AS version
           FROM public_presence_waitlist_email_choices WHERE link_key = $1 FOR UPDATE`,
    [linkKey],
  );
  const row = found.rows[0];
  return row ? { email: row.email, stopped: row.stopped, version: Number(row.version) } : null;
}

/**
 * Stores what version `version` of the address's choice says, and then ends every waiting delivery with this
 * link, at whatever origin, if the address has stopped. It runs in the transaction that locked the row, so the
 * second statement sees all that was queued before. A delivery being sent can no longer be taken back, but it is
 * not tried again.
 */
export async function storeWaitlistEmailChoice(
  db: PgQueryable,
  choice: Readonly<{ linkKey: string; wanted: boolean; version: number; at: string }>,
): Promise<void> {
  await db.query(
    `UPDATE public_presence_waitlist_email_choices
           SET stopped_at = CASE WHEN $2::boolean THEN NULL ELSE COALESCE(stopped_at, $3::timestamptz) END,
               choice_version = $4::bigint
           WHERE link_key = $1 AND choice_version <= $4::bigint`,
    [choice.linkKey, choice.wanted, choice.at, choice.version],
  );
  await db.query(
    `UPDATE notification_outbox AS outbox
           SET status = 'failed', claim_owner_id = NULL, claimed_until = NULL, last_error = $2, updated_at = $3::timestamptz
           FROM public_presence_waitlist_email_choices AS choice
           WHERE choice.link_key = $1 AND choice.stopped_at IS NOT NULL
             AND outbox.status IN ('pending', 'sending')
             AND outbox.channel_json::jsonb #>> '{templateData,unsubscribeLink}' LIKE '%?key=' || choice.link_key`,
    [choice.linkKey, WAITLIST_EMAILS_STOPPED_LAST_ERROR, choice.at],
  );
}
