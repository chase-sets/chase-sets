import { createHash } from "node:crypto";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { ProviderWriteRefused, type EvidenceWindowProviderWrite } from "@chase-sets/evidence-window-provider-write";
import {
  PaymentCreateRejected,
  PaymentCreateUnqualifiedBadRequest,
  readPaymentCreateRejection,
} from "@chase-sets/platform-runtime/evidence-window-provider-write-executor";
import {
  DeferredPaymentNotSent,
  type CreatedProcessorPayment,
  type CreateProcessorPaymentInput,
  type PaymentCreationDispatch,
  type PaymentProcessorGateway,
  type ProcessorPaymentReconciliationResult,
} from "@chase-sets/payment-processing";
import { compareMoney, isCapturedInFull, isForAnotherAmount } from "../../../support/runtime-support/common";
import {
  decidePayment,
  evolvePayment,
  initialPaymentState,
  type PaymentCommand,
  type PaymentEvent,
  type PaymentState,
} from "../domain/domain";
import {
  blockPaymentCreationReplay,
  finishPaymentCreationRun,
  getRevokedAgentGrant,
  getSavedCheckoutInstrument,
  lockPaymentCreationClaim,
  markInlinePaymentDispatched,
  markPaymentCreationReservationInactive,
  recordPaymentProviderIdempotencyKey,
} from "../read-model/queries";
import type { BalanceCreditResolver } from "./balance-credit-resolver";
import { withPaymentLock, type PaymentTransaction, type PaymentTransactionRunner } from "./webhook-transaction";

const CREATE_REPLAY_MS = 900_000;
/** Room for a processor clock that differs from ours and for a last send at the end of the replay time. */
const CREATED_CLOCK_MARGIN_MS = 300_000;
/** The request that records a payment can send for 60 seconds and then waits 10 for its answer. */
const REQUEST_ON_ITS_WAY_MS = 75_000;
/** The processor's search can miss a payment for up to an hour while the processor has trouble. */
const SEARCH_BEHIND_MS = 2 * 60 * 60 * 1000;
const SAVE_PAYMENT_CONSENT_TEXT =
  "Save this payment method for future Chase Sets checkout and allow Chase Sets to use it for future purchases I approve.";

export { SAVE_PAYMENT_CONSENT_TEXT };

export function paymentAggregate(eventStore: EventStore) {
  return createAggregateCommandHandler({
    eventStore,
    codec: createPassthroughDomainEventCodec<PaymentEvent>(),
    initialState: () => initialPaymentState,
    evolve: evolvePayment,
    decide: decidePayment,
  });
}

const stream = (paymentId: string) => `payments.payment-${paymentId}`;

export function creationPaymentKind(branch: NonNullable<PaymentState["creation"]>["branch"]) {
  switch (branch) {
    case "balance":
      return "balance-credit";
    case "checkout-session":
      return "checkout-session";
    default:
      return "payment-intent";
  }
}

type CreationEvidence = CreatedProcessorPayment | ProcessorPaymentReconciliationResult;

function correlatedOutcome(state: PaymentState, evidence: CreationEvidence) {
  if (
    !state.creation ||
    evidence.processorName !== state.processorName ||
    evidence.processorPaymentKind !== creationPaymentKind(state.creation.branch) ||
    evidence.internalPaymentId !== state.paymentId ||
    !evidence.processorPaymentReference?.trim() ||
    (state.processorPaymentReference && evidence.processorPaymentReference !== state.processorPaymentReference)
  )
    return null;
  switch (evidence.outcome) {
    case "pending":
    case "authorized":
    case "captured":
      return evidence.outcome;
    case "failed":
    case "cancelled":
      // A Checkout Session can still be paid after one of its attempts was declined.
      return evidence.processorPaymentKind === "payment-intent" ? evidence.outcome : null;
    default:
      return null;
  }
}

/** An answer about other money than this payment asked for settles nothing, whether it says paid or cancelled. */
function isAboutOtherMoney(creation: NonNullable<PaymentState["creation"]>, evidence: CreationEvidence) {
  const asked = { amount: creation.processorAmount, currencyCode: creation.currencyCode };
  return evidence.outcome === "captured"
    ? !isCapturedInFull(evidence, asked)
    : evidence.outcome === "cancelled" && isForAnotherAmount(evidence, asked);
}

/** The processor's answer to this payment's own request: it made the payment and the card was declined. */
function declinedCreation(
  creation: NonNullable<PaymentState["creation"]>,
  { rejection, message }: PaymentCreateRejected,
): ProcessorPaymentReconciliationResult {
  return {
    processorName: creation.processorName,
    processorPaymentKind: "payment-intent",
    processorPaymentReference: rejection.paymentIntentId,
    processorStatus: rejection.paymentIntentStatus,
    outcome: "failed",
    occurredAt: new Date().toISOString(),
    internalPaymentId: creation.paymentId,
    failureCode: rejection.code,
    failureMessage: message,
  };
}

/** The one correlation rule for a create response, read, replay, or signed webhook. */
export async function attachPaymentCreation(
  { db, eventStore }: PaymentTransaction,
  state: PaymentState,
  evidence: CreationEvidence,
  attachedAt: string,
  context: EventStoreContext,
): Promise<PaymentState | null> {
  const creation = state.creation;
  const outcome = correlatedOutcome(state, evidence);
  if (!creation || state.status !== "provider-pending" || !outcome) return null;

  const { commandHandler, repository } = paymentAggregate(eventStore);
  await commandHandler({
    streamId: stream(creation.paymentId),
    command: {
      type: "AttachPaymentProviderSession",
      processorPaymentKind: evidence.processorPaymentKind,
      processorPaymentReference: evidence.processorPaymentReference,
      processorClientSecret: "processorClientSecret" in evidence ? evidence.processorClientSecret : null,
      processorRedirectUrl: evidence.processorRedirectUrl ?? null,
      processorStatus: evidence.processorStatus,
      attachedAt,
      outcome,
      failureCode: ("failureCode" in evidence && evidence.failureCode) || null,
      failureMessage: ("failureMessage" in evidence && evidence.failureMessage) || null,
    },
    context,
  });
  if (outcome === "failed" || outcome === "cancelled")
    await markPaymentCreationReservationInactive(db, {
      paymentId: creation.paymentId,
      status: outcome === "failed" ? "failed" : "released",
      updatedAt: attachedAt,
    });
  await recordPaymentProviderIdempotencyKey(db, {
    operationKey: creation.operationKey,
    providerName: evidence.processorName,
    operationKind: creation.branch === "balance" ? "balance-credit-capture" : "payment-session-create",
    accountId: creation.buyerAccountId,
    providerObjectReference: evidence.processorPaymentReference,
    idempotencyKey: creation.wireKey,
    createdAt: creation.createdAt,
  });
  return (await repository.load(stream(creation.paymentId))).state;
}

export function creationReturnUrl(origin: string | null, target: "account" | "guest", paymentId: string) {
  return origin
    ? `${origin}/${target === "guest" ? "checkout" : "account"}/payments/${encodeURIComponent(paymentId)}`
    : null;
}

export function paymentCreationInput(creation: NonNullable<PaymentState["creation"]>): CreateProcessorPaymentInput {
  const recipe = creation.recipe;
  if (!recipe) throw new ProviderWriteRefused("unsafe-material");
  return {
    paymentId: creation.paymentId,
    buyerAccountId: creation.buyerAccountId,
    orderIds: creation.orderIds,
    amount: creation.processorAmount,
    currencyCode: creation.currencyCode,
    paymentMethodCategory: creation.paymentMethodCategory === "bank-account" ? "bank-account" : "card",
    description: paymentCreationDescription(creation.orderIds),
    returnUrl: creationReturnUrl(recipe.publicOrigin, recipe.returnTarget, creation.paymentId),
    idempotencyKey: creation.idempotencyKey,
    evidenceWindow: creation.window,
    providerCustomerReference: recipe.providerCustomerReference,
    clientRiskContext: { ipCollected: recipe.ipCollected, userAgentCollected: recipe.userAgentCollected },
    cardAuthentication: creation.threeDSecureRequest
      ? { requestThreeDSecure: creation.threeDSecureRequest, reasonCodes: creation.threeDSecureReasonCodes }
      : null,
    marketplaceRiskMetadata: Object.fromEntries(
      Object.entries(recipe.marketplaceRiskMetadata).sort(([left], [right]) => left.localeCompare(right)),
    ),
    savedCheckoutInstrument: recipe.savedInstrument
      ? {
          instrumentId: recipe.savedInstrument.instrumentId,
          providerReference: recipe.savedInstrument.providerReference,
          providerCustomerReference: recipe.savedInstrument.providerCustomerReference,
          confirmationExperience: recipe.savedInstrument.confirmationExperience,
          ...(recipe.savedInstrument.paymentMethodCategory
            ? { paymentMethodCategory: recipe.savedInstrument.paymentMethodCategory }
            : {}),
        }
      : null,
    savePaymentMethod:
      recipe.saveConsentId && recipe.providerCustomerReference
        ? {
            providerCustomerReference: recipe.providerCustomerReference,
            consentId: recipe.saveConsentId,
            consentText: SAVE_PAYMENT_CONSENT_TEXT,
          }
        : null,
  };
}

export const paymentCreationDescription = (orderIds: readonly string[]) =>
  orderIds.length === 1 ? `Chase Sets order ${orderIds[0]}` : `Chase Sets checkout for ${orderIds.length} orders`;

// The Stripe port pins the exact wire envelope. The local synthetic gateway has no wire.
export const syntheticCreationDigest = (input: CreateProcessorPaymentInput) =>
  createHash("sha256").update(JSON.stringify(input), "utf8").digest("hex");

type CreationWork = Readonly<{ paymentId: string; operationKey: string; ownerId: string; request: boolean }>;

export function createPaymentCreationRecovery(
  deps: Readonly<{
    runPaymentTransaction: PaymentTransactionRunner;
    processorGateway: PaymentProcessorGateway;
    evidenceWindowProviderWrite?: EvidenceWindowProviderWrite;
    balanceCreditResolver?: BalanceCreditResolver;
  }>,
) {
  function withClaim<T>(
    work: CreationWork,
    run: (
      tx: PaymentTransaction,
      state: PaymentState,
      claim: NonNullable<Awaited<ReturnType<typeof lockPaymentCreationClaim>>>,
    ) => Promise<T>,
  ) {
    return withPaymentLock(deps.runPaymentTransaction, work.paymentId, async (tx) => {
      const claim = await lockPaymentCreationClaim(tx.db, work.operationKey, work.ownerId);
      if (!claim) return null;
      const { state } = await paymentAggregate(tx.eventStore).repository.load(stream(work.paymentId));
      const creation = state.creation;
      if (
        !creation ||
        creation.paymentId !== work.paymentId ||
        claim.payment_id !== work.paymentId ||
        creation.operationKey !== work.operationKey ||
        creation.wireKey !== claim.idempotency_key ||
        creation.processorName !== claim.provider_name ||
        claim.operation_kind !== (creation.branch === "balance" ? "balance-credit-capture" : "payment-session-create")
      )
        return null;
      return run(tx, state, claim);
    });
  }

  function dispatch(work: CreationWork): PaymentCreationDispatch["claim"] {
    return async (wireKey, digest) => {
      const deadline = await withClaim(work, async ({ db }, state, claim) => {
        const creation = state.creation!;
        const { branch, recipe } = creation;
        if (
          state.status !== "provider-pending" ||
          claim.creation_replay_blocked_at ||
          branch === "balance" ||
          (!work.request && (branch === "buyer-inline" || branch === "agentic")) ||
          (branch === "buyer-inline" &&
            (claim.inline_dispatched_at ||
              creation.window ||
              creation.sourceContext !== "checkout" ||
              !creation.sourceReferenceId)) ||
          wireKey !== creation.wireKey ||
          digest !== creation.providerRequestDigest
        )
          return null;
        if (recipe?.savedInstrument) {
          const pinned = recipe.savedInstrument;
          const instrument = await getSavedCheckoutInstrument(db, {
            accountId: creation.buyerAccountId,
            instrumentId: pinned.instrumentId,
          });
          if (
            !instrument ||
            instrument.removed_at ||
            instrument.readiness !== "ready" ||
            (instrument.consent_id ?? null) !== pinned.consentId ||
            (instrument.agent_grant_id ?? null) !== pinned.agentGrantId ||
            (pinned.agentGrantId &&
              (await getRevokedAgentGrant(db, {
                accountId: creation.buyerAccountId,
                agentGrantId: pinned.agentGrantId,
              })))
          )
            return null;
        }
        const expires = Math.min(
          new Date(claim.claim_expires_at).getTime(),
          Date.parse(creation.providerRequestedAt) + CREATE_REPLAY_MS,
          creation.window ? Date.parse(creation.window.expiresAt) : Infinity,
          creation.journalDeadline ? Date.parse(creation.journalDeadline) : Infinity,
        );
        if (!(Date.now() < expires)) return null;
        if (branch === "buyer-inline" && !(await markInlinePaymentDispatched(db, work.operationKey))) return null;
        return expires;
      });
      if (deadline === null) throw new ProviderWriteRefused("write-unresolved");
      return deadline;
    };
  }

  async function settleWallet(work: CreationWork, context: EventStoreContext) {
    return withClaim(work, async ({ db }, state) => {
      if (state.status === "provider-pending") return { resolved: false, failures: 0 };
      const creation = state.creation!;
      const hold = { paymentId: creation.paymentId, buyerAccountId: creation.buyerAccountId };
      const rejected = state.failureCode === "payment_creation_rejected" && !state.providerAttachedAt;
      let acknowledged = compareMoney(state.balanceCreditAmount, "0.00") === 0;
      if (!acknowledged) {
        try {
          const wallet = deps.balanceCreditResolver;
          if (rejected && wallet?.releaseSpendHold) {
            await wallet.releaseSpendHold({ ...hold, reason: "payment-failed" }, context);
            acknowledged = true;
          } else if (state.capturedAt) {
            acknowledged = (await wallet?.hasCapturedSpendHold?.(hold)) === true;
          } else if (state.status === "pending-confirmation" && wallet?.setSpendHoldExpiry) {
            await wallet.setSpendHoldExpiry(hold, context);
            acknowledged = true;
          } else if (state.providerAttachedAt && (state.status === "failed" || state.status === "cancelled")) {
            // Paying again cancels a failed payment. Its credit still came back because the payment
            // failed, so ask for that release even though the payment is now cancelled.
            acknowledged =
              (await wallet?.hasReleasedSpendHold?.(hold, state.failedAt ? "payment-failed" : "payment-cancelled")) ===
              true;
          }
        } catch {
          // Keep work selectable until Settlement acknowledges the effect.
        }
      }
      const failures = await finishPaymentCreationRun(
        db,
        work.operationKey,
        acknowledged ? (rejected ? "failed" : "succeeded") : "retry",
        state.processorPaymentReference,
      );
      return { resolved: acknowledged, failures };
    });
  }

  /**
   * `local-preflight`: nothing was sent. A new card is sent only after its claim is marked dispatched, under this same
   * lock and by the owner of the claim. An unmarked claim held here was therefore never sent, and rejecting the Payment
   * keeps a late request from marking it.
   *
   * `invalid-request`: the provider refused the request as invalid without making a payment, and no other send made one.
   * A new card is sent only once. While the request that recorded the Payment still holds its claim, its send is the only
   * one too. After that the scheduled check can send again, so it looks for a payment before it uses this proof.
   */
  async function reject(
    work: CreationWork,
    proof: "provider-rejection" | "local-preflight" | "invalid-request",
    context: EventStoreContext,
    providerReference?: string,
  ) {
    return withClaim(work, async ({ db, eventStore }, state, claim) => {
      if (state.status !== "provider-pending") return false;
      const { branch } = state.creation!;
      const refusable =
        branch === "buyer-inline"
          ? claim.inline_dispatched_at !== null
          : branch === "saved" || (branch === "checkout-session" && work.request);
      if (
        proof === "local-preflight"
          ? branch !== "buyer-inline" || claim.inline_dispatched_at !== null
          : proof === "invalid-request"
            ? !refusable || state.processorPaymentReference
            : (branch !== "saved" && branch !== "checkout-session") ||
              (state.processorPaymentReference && state.processorPaymentReference !== providerReference)
      )
        return false;
      const rejectedAt = new Date().toISOString();
      await paymentAggregate(eventStore).commandHandler({
        streamId: stream(work.paymentId),
        command: {
          type: "RejectPaymentProviderCreation",
          proof: proof === "local-preflight" ? proof : "provider-rejection",
          rejectedAt,
          processorPaymentReference: providerReference ?? null,
        },
        context,
      });
      await markPaymentCreationReservationInactive(db, {
        paymentId: work.paymentId,
        status: "failed",
        updatedAt: rejectedAt,
      });
      return true;
    });
  }

  async function attach(work: CreationWork, evidence: CreationEvidence, context: EventStoreContext) {
    return withClaim(work, (tx, state, claim) => {
      if (work.request && state.creation?.branch === "buyer-inline" && !claim.inline_dispatched_at)
        return Promise.resolve(null);
      if (state.status !== "provider-pending")
        return Promise.resolve(state.providerAttachedAt && correlatedOutcome(state, evidence) ? state : null);
      if (!state.creation || isAboutOtherMoney(state.creation, evidence)) return Promise.resolve(null);
      return attachPaymentCreation(tx, state, evidence, new Date().toISOString(), context);
    });
  }

  function blockReplay(creation: NonNullable<PaymentState["creation"]>) {
    // A late reply can remove replay authority for this exact attempt, never grant it or release funds.
    return withPaymentLock(deps.runPaymentTransaction, creation.paymentId, ({ db }) =>
      blockPaymentCreationReplay(db, creation),
    );
  }

  function localCapture(state: NonNullable<PaymentState["creation"]>): CreatedProcessorPayment {
    return {
      processorName: state.processorName,
      processorPaymentKind: "balance-credit",
      processorPaymentReference: `balance-credit:${state.paymentId}`,
      processorClientSecret: null,
      processorRedirectUrl: null,
      processorStatus: "balance-credit-captured",
      outcome: "captured",
      internalPaymentId: state.paymentId,
      amount: state.processorAmount,
      currencyCode: state.currencyCode,
    };
  }

  async function sendReplay(creation: NonNullable<PaymentState["creation"]>, claim: PaymentCreationDispatch["claim"]) {
    const input = paymentCreationInput(creation);
    if (!deps.processorGateway.pinPaymentCreation) {
      if (creation.window) throw new ProviderWriteRefused("window-ineligible");
      const expires = await claim(creation.wireKey, syntheticCreationDigest(input));
      if (!(Date.now() < expires)) throw new ProviderWriteRefused("replay-expired");
      return deps.processorGateway.createPaymentSession(input);
    }
    return deps.processorGateway.createPaymentSession({
      ...input,
      creationDispatch: {
        claim,
        pin: {
          wireKey: creation.wireKey,
          digest: creation.providerRequestDigest!,
          journalDeadline: creation.journalDeadline,
        },
      },
    });
  }

  async function runRequest(
    work: CreationWork,
    creation: NonNullable<PaymentState["creation"]>,
    send: ((dispatch: PaymentCreationDispatch) => Promise<CreatedProcessorPayment>) | null,
    context: EventStoreContext,
  ): Promise<{ kind: "attached"; state: PaymentState } | { kind: "rejected" | "unknown" }> {
    let result: CreationEvidence;
    try {
      result =
        creation.branch === "balance"
          ? localCapture(creation)
          : send
            ? await send({ claim: dispatch(work) })
            : await sendReplay(creation, dispatch(work));
    } catch (error) {
      if (error instanceof PaymentCreateUnqualifiedBadRequest) await blockReplay(creation);
      const rejected =
        error instanceof PaymentCreateRejected
          ? await reject(work, "provider-rejection", context, error.rejection.paymentIntentId)
          : error instanceof PaymentCreateUnqualifiedBadRequest && error.requestInvalid
            ? await reject(work, "invalid-request", context)
            : (creation.branch === "buyer-inline" || error instanceof DeferredPaymentNotSent) &&
              (await reject(work, "local-preflight", context));
      if (rejected) {
        await settleWallet(work, context);
        return { kind: "rejected" };
      }
      if (!(error instanceof PaymentCreateRejected)) return { kind: "unknown" };
      result = declinedCreation(creation, error);
    }
    const state = await attach(work, result, context);
    if (!state) return { kind: "unknown" };
    await settleWallet(work, context);
    return { kind: "attached", state };
  }

  async function findCreated(state: PaymentState, creation: NonNullable<PaymentState["creation"]>) {
    const gateway = deps.processorGateway;
    if (state.processorPaymentReference) return gateway.retrievePaymentResult(state.processorPaymentReference);
    if (creationPaymentKind(creation.branch) === "payment-intent")
      return gateway.retrievePaymentResultByPaymentId?.(creation.paymentId);
    const requestedAt = Date.parse(creation.providerRequestedAt);
    if (Date.now() < requestedAt + CREATE_REPLAY_MS) return null;
    const reference = await gateway.findCheckoutSessionReferenceByPaymentId?.(creation.paymentId, {
      from: new Date(requestedAt - CREATED_CLOCK_MARGIN_MS),
      until: new Date(requestedAt + CREATE_REPLAY_MS + CREATED_CLOCK_MARGIN_MS),
    });
    const found = reference ? await gateway.retrievePaymentResult(reference) : null;
    // A session that has ended is attached as waiting. The payment check that follows records how it ended.
    return found && (found.outcome === "cancelled" || found.outcome === "failed")
      ? { ...found, outcome: "pending" as const }
      : found;
  }

  async function reconcile(work: CreationWork, context: EventStoreContext) {
    const loaded = await withClaim(work, async (_tx, state, claim) => ({ state, claim }));
    if (!loaded) return null;
    const { state, claim } = loaded;
    const creation = state.creation;
    if (!creation) return null;
    if (state.status !== "provider-pending") return settleWallet(work, context);
    if (creation.branch === "balance") {
      await attach(work, localCapture(creation), context);
      return settleWallet(work, context);
    }
    if (creation.branch === "buyer-inline" && (await reject(work, "local-preflight", context)))
      return settleWallet(work, context);
    let evidence: CreationEvidence | null = null;
    // Nothing is sent after a refusal blocked it. Long after that, the processor's search alone is proof.
    const blockedAt = claim.creation_replay_blocked_at;
    let refused = blockedAt !== null && Date.now() >= new Date(blockedAt).getTime() + SEARCH_BEHIND_MS;
    try {
      const journal = deps.evidenceWindowProviderWrite;
      const rejection =
        creation.window && journal && (creation.branch === "saved" || creation.branch === "checkout-session")
          ? await readPaymentCreateRejection(journal, creation.wireKey)
          : null;
      if (rejection && (await reject(work, "provider-rejection", context, rejection.paymentIntentId)))
        return settleWallet(work, context);
      if (
        (creation.branch === "saved" || creation.branch === "checkout-session") &&
        !claim.creation_replay_blocked_at &&
        Date.now() < Date.parse(creation.providerRequestedAt) + CREATE_REPLAY_MS &&
        (!creation.journalDeadline || Date.now() < Date.parse(creation.journalDeadline)) &&
        (!creation.window || Date.now() < Date.parse(creation.window.expiresAt))
      )
        evidence = await sendReplay(creation, dispatch(work));
    } catch (error) {
      if (error instanceof PaymentCreateUnqualifiedBadRequest) {
        await blockReplay(creation);
        // The provider repeats the first answer to a key, so it made no payment for an earlier send that reached it.
        refused =
          error.requestInvalid && Date.now() >= Date.parse(creation.providerRequestedAt) + REQUEST_ON_ITS_WAY_MS;
      }
      if (
        error instanceof PaymentCreateRejected &&
        (await reject(work, "provider-rejection", context, error.rejection.paymentIntentId))
      ) {
        return settleWallet(work, context);
      }
    }
    if (evidence && (await attach(work, evidence, context))) return settleWallet(work, context);
    try {
      const found = await findCreated(state, creation);
      if (found && !(found.outcome === "captured" && found.returnedMoney) && (await attach(work, found, context)))
        return settleWallet(work, context);
      // Null only when the processor holds none. A lookup of sessions also says null when it is not sure.
      if (found === null && refused && creation.branch === "saved" && (await reject(work, "invalid-request", context)))
        return settleWallet(work, context);
    } catch {
      // A read failure or miss proves nothing about the original create.
    }
    return withClaim(work, async ({ db }, latest) => ({
      resolved: false,
      failures:
        latest.status === "provider-pending"
          ? await finishPaymentCreationRun(db, work.operationKey, "retry", latest.processorPaymentReference)
          : 0,
    }));
  }

  return { runRequest, reconcile };
}
