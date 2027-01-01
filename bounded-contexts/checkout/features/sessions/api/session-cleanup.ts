import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, OrderId } from "@chase-sets/primitives/typed-ids";
import type { CheckoutCartServices } from "../../cart/api/runtime";
import type { CheckoutCartLineCommandInput } from "../../command-attempts/api/cart-attempt";
import { computeCheckoutCommandAttemptRequestHash } from "../../command-attempts/api/contracts";
import { checkoutOrderCartCleanupAttemptId } from "../../command-attempts/api/attempt-history";
import { CheckoutDomainError, type CartLineId } from "../../../support/runtime-support/common";
import {
  orderedCartCopies,
  retainedOrderCartCleanup,
  type CheckoutSessionCommand,
  type CheckoutSessionEvent,
  type CheckoutSessionState,
  type OrderCartCleanupPlan,
} from "../domain/domain";
import type { CheckoutSessionMutationResult, CheckoutSessionServices } from "./runtime";
import { commitMetadataFromStoredEvents } from "./session-entry";
import {
  assertBuyerDeliveryAddressServiceable,
  assertCheckoutHandoffNotExpired,
  assertCurrentCartReadinessForUncommittedSession,
  assertOrderableSessionFulfillmentAssigned,
  assertSessionNotCancelled,
} from "./session-read";

/** Safe at HTTP/UCP boundaries: never retain a key-bearing lower-layer cause. */
export class OrderCartCleanupError extends CheckoutDomainError {
  constructor(readonly commitMetadata: Omit<CheckoutSessionMutationResult, "sessionId" | "session"> = {}) {
    super("Cart cleanup could not finish. Retry checkout.");
  }
}

type CleanupRepository = Readonly<{ load: (streamId: string) => Promise<{ state: CheckoutSessionState }> }>;

export type CheckoutSessionCleanupDeps = Readonly<{
  eventStore: EventStore;
  cart: CheckoutCartServices;
  repository: CleanupRepository;
  loadSessionStateForBuyer: (sessionId: string, accountId: AccountId) => Promise<CheckoutSessionState>;
  applySessionCommandForBuyer: (
    params: Readonly<{ sessionId: string; accountId: AccountId; command: CheckoutSessionCommand }>,
    context: EventStoreContext,
  ) => Promise<CheckoutSessionMutationResult>;
  stateToCheckoutSessionRow: (state: CheckoutSessionState) => CheckoutSessionMutationResult["session"];
}>;

export async function readCleanupCommitMetadata(
  eventStore: EventStore,
  sessionId: string,
  state: CheckoutSessionState,
) {
  const events = await readCompleteStream(eventStore, { streamId: `checkout.session-${sessionId}` });
  const metadata = commitMetadataFromStoredEvents(events);
  return { ...metadata, commitPositions: [...metadata.commitPositions, ...state.orderWriteCommitPositions] };
}

export function createCheckoutSessionCleanupService(
  deps: CheckoutSessionCleanupDeps,
): Pick<CheckoutSessionServices, "resumeOrderCartCleanup" | "recordOrdersCreated"> {
  function assertCleanupContext(accountId: AccountId, context: EventStoreContext) {
    if (!context?.tenantId || !context.audit?.performedByUserId || context.audit.forAccountId !== accountId)
      throw new CheckoutDomainError("Checkout buyer context is required.");
  }
  async function cleanupCommitMetadata(sessionId: string, state: CheckoutSessionState) {
    return readCleanupCommitMetadata(deps.eventStore, sessionId, state);
  }
  async function applyOrderCartCleanupAttempt(
    sessionId: string,
    plan: OrderCartCleanupPlan,
    target: CartLineId,
    quantity: number,
    context: EventStoreContext,
  ) {
    const ownerKey = plan.buyerAccountId;
    const commands: CheckoutCartLineCommandInput[] = [
      { type: "remove", lineId: target, quantity, sourceOwnerKeys: plan.sourceOwnerKeys },
    ];
    const requestHash = await computeCheckoutCommandAttemptRequestHash({ commands });
    const attempt = (retry: number) =>
      deps.cart.executeCartAttempt(
        {
          ownerKey,
          attemptId: checkoutOrderCartCleanupAttemptId(sessionId, ownerKey, target, retry),
          kind: "cart.session-cleanup",
          target,
          requestHash,
          commands,
        },
        context,
      );
    // An attempt that lost to other cart changes is recorded as such for good and changed no cart. Each later pass goes
    // on to the next id, so the copies still leave the cart once.
    let retry = 0;
    let outcome = await attempt(retry);
    while (outcome.replayed && outcome.result.ownerStatus === "failed-safe") outcome = await attempt(++retry);
    const { result } = outcome;
    const line = result.ownerStatus === "committed" ? result.vector![0] : undefined;
    if (!line || line.outcome !== "succeeded")
      throw new CheckoutDomainError(line?.message ?? "Order cart cleanup could not be confirmed.");
  }
  const resumeOrderCartCleanup: CheckoutSessionServices["resumeOrderCartCleanup"] = async (params, context) => {
    assertCleanupContext(params.accountId, context);
    let metadata: OrderCartCleanupError["commitMetadata"] = {};
    try {
      const state = await deps.loadSessionStateForBuyer(params.sessionId, params.accountId);
      const cleanup = retainedOrderCartCleanup(state);
      metadata = await cleanupCommitMetadata(params.sessionId, state);
      if (!cleanup || cleanup.status === "complete")
        return { sessionId: params.sessionId, session: deps.stateToCheckoutSessionRow(state), ...metadata };
      // Each line leaves the Account's cart, every cart that Account has claimed and the retained anonymous source in one
      // append. A source claimed by some other Account refuses, and the refusal propagates instead of counting as clean.
      for (const { lineId, quantity } of orderedCartCopies(state, cleanup.plan)) {
        await applyOrderCartCleanupAttempt(params.sessionId, cleanup.plan, lineId as CartLineId, quantity, context);
      }
      const completed = await deps.applySessionCommandForBuyer(
        { ...params, command: { type: "CompleteOrderCartCleanup", completedAt: new Date().toISOString() } },
        context,
      );
      const current = await deps.loadSessionStateForBuyer(params.sessionId, params.accountId);
      return { ...completed, ...(await cleanupCommitMetadata(params.sessionId, current)) };
    } catch {
      // Completion may have committed before its acknowledgement was lost.
      try {
        const current = await deps.loadSessionStateForBuyer(params.sessionId, params.accountId);
        metadata = await cleanupCommitMetadata(params.sessionId, current);
      } catch {
        /* Preserve the last known committed metadata while the store remains unavailable. */
      }
      throw new OrderCartCleanupError(metadata);
    }
  };
  const recordOrdersCreated: CheckoutSessionServices["recordOrdersCreated"] = async (params, context) => {
    assertCleanupContext(params.accountId, context);
    const state = await deps.loadSessionStateForBuyer(params.sessionId, params.accountId);
    if (state.orderIds.length > 0) return resumeOrderCartCleanup(params, context);
    assertSessionNotCancelled(state);
    assertCheckoutHandoffNotExpired(state);
    await assertCurrentCartReadinessForUncommittedSession(state, params.accountId, deps.cart);
    assertOrderableSessionFulfillmentAssigned(state);
    assertBuyerDeliveryAddressServiceable(state.shippingAddress);
    try {
      await deps.applySessionCommandForBuyer(
        {
          ...params,
          command: {
            type: "RecordOrdersCreated",
            orderIds: params.orderIds as OrderId[],
            orderedLines: params.orderedLines,
            orderWriteCommitPositions: params.orderWriteCommitPositions,
            orderHash: params.orderHash,
            fulfillmentPreviewRevision: params.fulfillmentPreviewRevision,
            acknowledgedMaterialChanges: params.acknowledgedMaterialChanges,
            recordedAt: new Date().toISOString(),
          },
        },
        context,
      );
    } catch {
      // An append can commit and lose its acknowledgement. Recover only actual stored metadata.
      let metadata: OrderCartCleanupError["commitMetadata"] = {};
      try {
        const current = await deps.loadSessionStateForBuyer(params.sessionId, params.accountId);
        metadata = await readCleanupCommitMetadata(deps.eventStore, params.sessionId, current);
      } catch {
        /* Retry reloads durable intent when the store is unavailable. */
      }
      throw new OrderCartCleanupError(metadata);
    }
    return resumeOrderCartCleanup(params, context);
  };
  return { resumeOrderCartCleanup, recordOrdersCreated };
}
