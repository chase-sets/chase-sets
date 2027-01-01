import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { waitlistEmailPolicy } from "../domain/email-policy";

/** The error a delivery keeps that was queued when its address stopped these emails. */
export const WAITLIST_EMAILS_STOPPED_LAST_ERROR = "not sent: the address stopped waitlist emails";

/** What every commercial waitlist email carries, or why none may go to this address. */
export type WaitlistMail =
  | Readonly<{ linkKey: string; postalAddress: string }>
  | Readonly<{ withheld: "no-postal-address" | "stopped" }>;

/**
 * Reads what a commercial email to a normalized address needs, and gives the address its link key the first
 * time. The upsert locks the address's row until the caller's transaction ends, so an address that stops these
 * emails meanwhile waits for it and then finds what it queued.
 */
export async function readWaitlistMail(db: PgQueryable, email: string): Promise<WaitlistMail> {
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
    return { withheld: "no-postal-address" };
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
  return row.stopped ? { withheld: "stopped" } : { linkKey: row.link_key, postalAddress };
}

/** The address an unsubscribe link belongs to, with what is stored of its choice and the version that said so. */
export async function findWaitlistEmailChoice(
  db: PgQueryable,
  linkKey: string,
): Promise<Readonly<{ email: string; stopped: boolean; version: number }> | null> {
  const found = await db.query<{ email: string; stopped: boolean; version: string | number }>(
    `SELECT email, stopped_at IS NOT NULL AS stopped, choice_version AS version
           FROM public_presence_waitlist_email_choices WHERE link_key = $1`,
    [linkKey],
  );
  const row = found.rows[0];
  return row ? { email: row.email, stopped: row.stopped, version: Number(row.version) } : null;
}

/**
 * Stores what version `version` of the address's choice says, unless a later one is stored, and then ends every
 * waiting delivery with this link if the address has stopped. The two statements commit apart on purpose: the
 * second sees all that was queued before the first. A delivery being sent can no longer be taken back, but it
 * is not tried again.
 */
export async function storeWaitlistEmailChoice(
  db: PgQueryable,
  choice: Readonly<{ linkKey: string; unsubscribeLink: string; wanted: boolean; version: number; at: string }>,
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
           SET status = 'failed', claim_owner_id = NULL, claimed_until = NULL, last_error = $3, updated_at = $4::timestamptz
           FROM public_presence_waitlist_email_choices AS choice
           WHERE choice.link_key = $1 AND choice.stopped_at IS NOT NULL
             AND outbox.status IN ('pending', 'sending')
             AND outbox.channel_json::jsonb #>> '{templateData,unsubscribeLink}' = $2`,
    [choice.linkKey, choice.unsubscribeLink, WAITLIST_EMAILS_STOPPED_LAST_ERROR, choice.at],
  );
}
