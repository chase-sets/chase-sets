import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PaymentProcessorGateway, PaymentProcessorWebhookEvent } from "@chase-sets/payment-processing";
import { createId } from "@chase-sets/primitives/typed-ids";
import {
  hasReconciliationRunSince,
  listProviderEventsLeftOut,
  listRecordedProviderEvents,
  recordPaymentReconciliationRun,
} from "../read-model/queries";
import {
  paymentWebhookErrorFromUnknown,
  paymentWebhookFailureCause,
  PaymentWebhookTargetUnknown,
} from "./webhook-errors";
import type { PaymentWebhookResult } from "./webhook-transaction";

const RUN_KIND = "processor-dispute-reports";
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
/**
 * The processor keeps its reports for 30 days and sends one that was not delivered again for three. This is about when
 * a dispute was reported, not when the payment was made: a buyer can dispute a payment for 120 days, and in some cases
 * for longer, and the report is new whenever that happens.
 */
const LOOK_BACK_MS = 30 * 24 * HOUR_MS;
/** A report this new is most likely still on its way. */
const DELIVERY_MS = 15 * MINUTE_MS;
/** A payment of ours is on record long before this. A report that still names none is not about one. */
const UNKNOWN_PAYMENT_MS = 24 * HOUR_MS;
/** Each report handled can take a few requests to the processor. */
const REPORTS_PER_LOOKUP = 20;

export type MissedDisputeReports = Readonly<{
  /** False when the processor was not asked, because it was within the last hour. */
  asked: boolean;
  /** How many reports the webhook had not recorded. */
  missed: number;
  recorded: readonly string[];
  /** Reports that name no payment of ours yet. They are looked at again for a day. */
  waiting: readonly string[];
  attention: readonly Readonly<{ provider_event_id: string | null; reason: string }>[];
}>;

/**
 * Records the disputes whose report never arrived. The processor lists its own reports for all payments at once, so
 * this asks once an hour however many payments there are. A report goes the way the webhook goes, under its own event
 * id: whichever of the two comes second changes nothing.
 */
export async function recordMissedDisputeReports(
  deps: Readonly<{
    db: PgQueryable;
    processorGateway: PaymentProcessorGateway;
    processReport: (report: PaymentProcessorWebhookEvent, context: EventStoreContext) => Promise<PaymentWebhookResult>;
  }>,
  context: EventStoreContext,
  now = new Date(),
): Promise<MissedDisputeReports> {
  const { db, processorGateway } = deps;
  const attention: { provider_event_id: string | null; reason: string }[] = [];
  const recorded: string[] = [];
  const waiting: string[] = [];
  const leftOut: string[] = [];
  if (
    !processorGateway.listDisputeReports ||
    (await hasReconciliationRunSince(db, RUN_KIND, new Date(now.getTime() - HOUR_MS)))
  ) {
    return { asked: false, missed: 0, recorded, waiting, attention };
  }

  const listed = await processorGateway
    .listDisputeReports({
      from: new Date(now.getTime() - LOOK_BACK_MS),
      until: new Date(now.getTime() - DELIVERY_MS),
    })
    .catch(() => null);
  // Without an answer the next pass asks again instead of an hour later.
  if (!listed) {
    return {
      asked: true,
      missed: 0,
      recorded,
      waiting,
      attention: [{ provider_event_id: null, reason: "dispute-reports-not-listed" }],
    };
  }
  if (!listed.complete) attention.push({ provider_event_id: null, reason: "dispute-report-list-incomplete" });

  const known = await listRecordedProviderEvents(
    db,
    listed.reports.map((report) => report.eventId),
  );
  const done = await listProviderEventsLeftOut(db, RUN_KIND, new Date(now.getTime() - LOOK_BACK_MS));
  const missed = listed.reports.filter(({ eventId }) => !known.has(eventId) && !done.has(eventId));
  for (const report of reportsForThisLookup(missed, now)) {
    try {
      const result = await deps.processReport(report, context);
      if (!result.ignored) recorded.push(report.eventId);
      // The webhook's own record of it keeps this one out of the next lookup.
      else if (result.failure_class !== "inbox-conflict")
        attention.push({ provider_event_id: report.eventId, reason: "dispute-of-another-payment" });
    } catch (error) {
      // One report that cannot be recorded keeps none of the others back.
      const failure = paymentWebhookErrorFromUnknown(error);
      if (failure.causeError instanceof PaymentWebhookTargetUnknown) {
        if (now.getTime() - Date.parse(report.occurredAt) < UNKNOWN_PAYMENT_MS) {
          waiting.push(report.eventId);
        } else {
          leftOut.push(report.eventId);
          attention.push({ provider_event_id: report.eventId, reason: "dispute-of-no-payment" });
        }
        continue;
      }
      const cause = paymentWebhookFailureCause(failure) ?? "unknown";
      attention.push({ provider_event_id: report.eventId, reason: `dispute-report-not-recorded:${cause}` });
    }
  }

  await recordPaymentReconciliationRun(db, {
    reconciliationRunId: createId("rec"),
    kind: RUN_KIND,
    checked: missed.length,
    attention: attention.length,
    status: attention.length > 0 ? "attention-required" : "completed",
    summary: { recorded, waiting, left_out: leftOut, attention },
    startedAt: now.toISOString(),
    completedAt: now.toISOString(),
  });
  return { asked: true, missed: missed.length, recorded, waiting, attention };
}

/**
 * At most as many reports as one lookup handles, oldest first. When more wait, each hour starts further on, so the ones
 * that keep failing do not use up every lookup.
 */
function reportsForThisLookup(missed: readonly PaymentProcessorWebhookEvent[], now: Date) {
  if (missed.length <= REPORTS_PER_LOOKUP) return missed;
  const start = (Math.floor(now.getTime() / HOUR_MS) * REPORTS_PER_LOOKUP) % missed.length;
  const wrapped = Math.max(0, start + REPORTS_PER_LOOKUP - missed.length);
  return [...missed.slice(0, wrapped), ...missed.slice(start, start + REPORTS_PER_LOOKUP)];
}
