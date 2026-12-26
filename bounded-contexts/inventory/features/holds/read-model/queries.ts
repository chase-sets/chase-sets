import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type {
  InventoryHoldPurpose,
  InventoryHoldReleaseReason,
  InventoryHoldSourceRef,
} from "@chase-sets/event-core/public-event-payloads";

export type InventoryHoldRow = Readonly<{
  hold_id: string;
  account_id: string;
  item_id: string;
  quantity: number;
  reason: string;
  notes: string | null;
  purpose: InventoryHoldPurpose;
  source_ref: InventoryHoldSourceRef;
  expires_at: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  released_at: string | null;
  release_reason: InventoryHoldReleaseReason | null;
  consumed_at: string | null;
  expired_at: string | null;
  extension_count: number;
}>;

export async function getInventoryHold(db: PgQueryable, holdId: string, accountId: string) {
  const result = await db.query<InventoryHoldRow>(
    `SELECT
       hold_id,
       account_id,
       item_id,
       quantity,
       reason,
       notes,
       purpose,
       source_ref,
       expires_at,
       status,
       created_at,
       updated_at,
       released_at,
       release_reason,
       consumed_at,
       expired_at,
       extension_count
     FROM inventory_holds
     WHERE hold_id = $1
       AND account_id = $2`,
    [holdId, accountId],
  );

  return result.rows[0] ?? null;
}

export async function getInventoryCheckoutHold(db: PgQueryable, holdId: string, checkoutSessionId: string) {
  if (!checkoutSessionId.trim()) return null;
  const result = await db.query<InventoryHoldRow>(
    `SELECT
       hold_id,
       account_id,
       item_id,
       quantity,
       reason,
       notes,
       purpose,
       source_ref,
       expires_at,
       status,
       created_at,
       updated_at,
       released_at,
       release_reason,
       consumed_at,
       expired_at,
       extension_count
     FROM inventory_holds
     WHERE hold_id = $1
       AND purpose = 'checkout'
       AND source_ref->>'checkoutSessionId' = $2`,
    [holdId, checkoutSessionId],
  );
  return result.rows[0] ?? null;
}

export type DueInventoryCheckoutHold = Readonly<{ hold_id: string; expires_at: string }>;

/**
 * The checkout holds this read model lists as lapsed, longest lapsed first. It can be behind, so
 * check a hold's own stream before ending it. Served by `inventory_holds_checkout_expiry_idx`.
 * `after` is the last row of the page before.
 */
export async function listDueInventoryCheckoutHolds(
  db: PgQueryable,
  input: Readonly<{ now: string; limit: number; accountId: string | null; after?: DueInventoryCheckoutHold }>,
): Promise<readonly DueInventoryCheckoutHold[]> {
  const result = await db.query<DueInventoryCheckoutHold>(
    `SELECT hold_id, expires_at::text AS expires_at
     FROM inventory_holds
     WHERE status = 'active'
       AND purpose = 'checkout'
       AND expires_at <= $1
       AND ($3::text IS NULL OR account_id = $3)
       AND ($4::text IS NULL OR (expires_at, hold_id) > ($4::timestamptz, $5::text))
     ORDER BY inventory_holds.expires_at ASC, hold_id ASC
     LIMIT $2`,
    [input.now, input.limit, input.accountId, input.after?.expires_at ?? null, input.after?.hold_id ?? null],
  );
  return result.rows;
}
