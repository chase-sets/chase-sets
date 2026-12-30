import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PostageProviderWebhookEvent } from "@chase-sets/postage-labels";

/**
 * Minutes after a carrier event arrived at which it is tried again: twelve times in about two and a half days.
 * The first tries cover a label that is still being attached or a page that is being rebuilt.
 */
export const carrierEventRetryMinutes = [5, 15, 35, 75, 155, 315, 675, 1035, 1395, 2115, 2835, 3555] as const;

/** A worker that was down for a while still catches up, but nothing older than twice the schedule is applied by itself. */
const oldestTriedMinutes = 2 * Math.max(...carrierEventRetryMinutes);

export type CarrierEventRetryProblem = Readonly<{
  providerEventId: string;
  eventKind: string;
  problem: "no-subject-found" | "failed";
  lastTry: boolean;
  detail?: string;
}>;

export type CarrierEventRetryResult = Readonly<{
  checked: number;
  settled: number;
  waiting: number;
  givenUp: number;
  failed: number;
  problems: readonly CarrierEventRetryProblem[];
}>;

/** The event as the provider's adapter read it. Its payload has a column of its own. */
export function storedCarrierEvent(event: PostageProviderWebhookEvent): string {
  const { payload: _payload, ...stored } = event;
  return JSON.stringify(stored);
}

type DueCarrierEvent = Readonly<{
  provider_event_id: string;
  event_kind: string;
  payload_hash: string;
  tries: number;
  event_json: Omit<PostageProviderWebhookEvent, "payload">;
  payload_json: PostageProviderWebhookEvent["payload"];
}>;

/**
 * The claim that every try takes counts them, so a second worker or a redelivery cannot add one. A `reserved` event is
 * one whose request stopped halfway. Events stored before `event_json` existed are left as they are.
 */
async function listDueCarrierEvents(db: PgQueryable, now: Date, limit: number): Promise<readonly DueCarrierEvent[]> {
  const oldest = new Date(now.getTime() - oldestTriedMinutes * 60_000);
  const result = await db.query<DueCarrierEvent>(
    `SELECT provider_event_id, event_kind, payload_hash, GREATEST(claim_generation, 1) AS tries, event_json, payload_json
     FROM fulfillment_postage_provider_events
     WHERE received_at > $4::timestamptz
       AND handoff_state IN ('reserved', 'unmatched')
       AND event_kind IN ('tracking-status', 'refund-status')
       AND event_json IS NOT NULL
       AND payload_hash IS NOT NULL
       AND (claim_token IS NULL OR claim_expires_at <= $1::timestamptz)
       AND received_at + ($2::integer[])[GREATEST(claim_generation, 1)] * interval '1 minute' <= $1::timestamptz
     ORDER BY occurred_at ASC, provider_event_id ASC
     LIMIT $3`,
    [now.toISOString(), [...carrierEventRetryMinutes], limit, oldest.toISOString()],
  );
  return result.rows;
}

export async function retryUnmatchedCarrierEvents(
  db: PgQueryable,
  settle: (
    event: PostageProviderWebhookEvent,
    payloadHash: string,
  ) => Promise<Readonly<{ status: string; processingResult?: string }>>,
  params: Readonly<{ now?: Date; limit?: number }> = {},
): Promise<CarrierEventRetryResult> {
  const due = await listDueCarrierEvents(db, params.now ?? new Date(), Math.max(1, Math.min(params.limit ?? 100, 500)));
  const problems: CarrierEventRetryProblem[] = [];
  let settled = 0;
  let waiting = 0;
  let givenUp = 0;
  let failed = 0;
  for (const row of due) {
    const lastTry = row.tries >= carrierEventRetryMinutes.length;
    const named = { providerEventId: row.provider_event_id, eventKind: row.event_kind, lastTry };
    try {
      const result = await settle({ ...row.event_json, payload: row.payload_json }, row.payload_hash);
      if (result.status === "duplicate") waiting += 1;
      else if (result.processingResult !== "unmatched") settled += 1;
      else if (lastTry) {
        givenUp += 1;
        problems.push({ ...named, problem: "no-subject-found" });
      } else waiting += 1;
    } catch (error) {
      // It stays as it was for its next try. The events after it must not wait for it.
      failed += 1;
      problems.push({ ...named, problem: "failed", detail: error instanceof Error ? error.name : "Error" });
    }
  }
  return { checked: due.length, settled, waiting, givenUp, failed, problems };
}
