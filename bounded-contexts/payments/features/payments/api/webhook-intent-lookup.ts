import type { EventStore } from "@chase-sets/event-core/event-store";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type {
  PaymentProcessorGateway,
  PaymentProcessorWebhookEvent,
  ProcessorWebhookEventKind,
} from "@chase-sets/payment-processing";
import { fundingIdForProcessorReference } from "../../wallet-funding/read-model/queries";
import { findPaymentIdByProcessorReference, listRecordedProviderEvents } from "../read-model/queries";
import { paymentAggregate } from "./creation-recovery";

/**
 * What the processor reports against its payment intent only. A payment made through a Checkout Session keeps the
 * session's reference, so the session has to say whether the intent is its own. The other intent events of such a
 * payment are left alone, because the session reports the payment's result itself.
 */
export const webhookKindsNamedByIntent: ReadonlySet<ProcessorWebhookEventKind> = new Set([
  "payment-refunded",
  "payment-disputed",
  "payment-early-fraud-warning",
  "payment-fraud-review-opened",
  "payment-fraud-review-closed",
]);

/** What the processor said about the intent a report names, read before anything is locked. */
export type NamedIntent = Readonly<{
  /** The payment or wallet funding the intent itself names. Null when it was not asked. */
  paymentId: string | null;
  /** The intent of the payment's Checkout Session. Null when it was not asked. */
  session: Readonly<{ reference: string; intentReference: string | null }> | null;
}>;

const notAsked: NamedIntent = { paymentId: null, session: null };

/**
 * Asks the processor for what the handling of a report needs, so that no lock and no database connection waits for
 * its answer. The handler reads the payment again under its lock and uses an answer only for what it was asked about.
 */
export async function lookUpNamedIntent(
  deps: Readonly<{ db: PgQueryable; eventStore: EventStore; processorGateway: PaymentProcessorGateway }>,
  event: PaymentProcessorWebhookEvent,
): Promise<NamedIntent> {
  const { db, processorGateway } = deps;
  const { processorPaymentReference: reference } = event;
  if (!webhookKindsNamedByIntent.has(event.kind) || event.processorPaymentKind !== "payment-intent") return notAsked;
  // A refund that did not go through is matched by its own id.
  if (event.kind === "payment-refunded" && event.processorStatus !== "succeeded") return notAsked;
  // A repeated report changes nothing, so it needs no answer either.
  if ((await listRecordedProviderEvents(db, [event.eventId])).has(event.eventId)) return notAsked;

  let paymentId: string | null = event.internalPaymentId ?? null;
  let named: string | null = null;
  if (!paymentId && !(await fundingIdForProcessorReference(db, reference))) {
    paymentId = await findPaymentIdByProcessorReference(db, event.processorName, reference);
    // A dispute does not carry our payment id and names an intent we may not have stored. The intent has the id.
    // A refund of ours always carries it.
    if (!paymentId && event.kind !== "payment-refunded") {
      const intent = await processorGateway.retrievePaymentResult(reference);
      if (intent?.processorPaymentReference === reference) named = intent.internalPaymentId ?? null;
      paymentId = named;
    }
  }
  if (!paymentId || paymentId.startsWith("wfp_")) return { paymentId: named, session: null };

  const { state } = await paymentAggregate(deps.eventStore).repository.load(`payments.payment-${paymentId}`);
  if (state.processorPaymentKind !== "checkout-session" || !state.processorPaymentReference) {
    return { paymentId: named, session: null };
  }
  const intentReference =
    (await processorGateway.retrieveCheckoutSessionPaymentIntentReference?.(state.processorPaymentReference)) ?? null;
  return { paymentId: named, session: { reference: state.processorPaymentReference, intentReference } };
}
