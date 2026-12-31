import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  decideSupportHoldOperatorRelease,
  evolveSupportHoldOperatorRelease,
  initialSupportHoldOperatorReleaseState,
  normalizeSupportHoldReleaseReason,
  operatorReleaseRefusal,
  supportHoldOperatorReleaseStreamId,
  type ReleaseSupportHoldCommand,
  type SupportHoldOperatorReleaseEvent,
  type SupportHoldOperatorReleaseState,
} from "../domain/support-hold-operator-release";
import { getSupportHold, listAccountSupportHolds, type SettlementSupportHoldRow } from "../read-model/support-holds";
import { readOperatorAccounts, type OperatorAccountsPort } from "./operator-accounts";

const MAX_COMMIT_ATTEMPTS = 4;

export type AccountSupportHold = SettlementSupportHoldRow & Readonly<{ releasable: boolean }>;

export type ReleaseSupportHoldInput = Readonly<{
  accountId: string;
  supportRequestId: string;
  holdVersion: number;
  reason: string;
}>;

export type ReleaseSupportHoldResult =
  | Readonly<{ outcome: "released" | "already-released"; support_request_id: string; hold_version: number }>
  | Readonly<{
      outcome: "refused";
      reason: "not-found" | "own-sale" | "accounts-unread" | "stale" | "not-held" | "in-progress";
    }>;

function standing(hold: SettlementSupportHoldRow) {
  return { flowType: hold.flow_type, status: hold.status, active: hold.active };
}

function isConcurrencyConflict(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "concurrency_conflict");
}

/** An operator's view of what holds an account's sales, and the audited release of one hold. */
export function createSupportHoldOperatorReleaseRuntime(
  deps: Readonly<{ eventStore: EventStore; db: PgQueryable; operatorAccounts?: OperatorAccountsPort }>,
) {
  const { commandHandler } = createAggregateCommandHandler<
    SupportHoldOperatorReleaseState,
    ReleaseSupportHoldCommand,
    SupportHoldOperatorReleaseEvent
  >({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<SupportHoldOperatorReleaseEvent>(),
    initialState: () => initialSupportHoldOperatorReleaseState,
    evolve: evolveSupportHoldOperatorRelease,
    decide: decideSupportHoldOperatorRelease,
  });

  return {
    /** What holds the account's sales now, longest first, and which of it an operator may end. */
    async list(accountId: string): Promise<Readonly<{ items: readonly AccountSupportHold[]; total: number }>> {
      const { items, total } = await listAccountSupportHolds(deps.db, accountId);
      return { total, items: items.map((hold) => ({ ...hold, releasable: !operatorReleaseRefusal(standing(hold)) })) };
    },

    /**
     * Ends one hold as the operator saw it. It moves no money: the sale still waits for its other
     * holds, its delivery and its clearance window. A hold that changed since is refused, and a
     * change Settlement has not read yet holds the sale again once it has.
     */
    async release(input: ReleaseSupportHoldInput, context: EventStoreContext): Promise<ReleaseSupportHoldResult> {
      const reason = normalizeSupportHoldReleaseReason(input.reason);
      const hold = await getSupportHold(deps.db, input.supportRequestId);
      if (!hold || hold.seller_account_id !== input.accountId) return { outcome: "refused", reason: "not-found" };
      const parties = [hold.seller_account_id, hold.buyer_account_id];
      const { performedByUserId, forAccountId } = context.audit;
      if (parties.includes(forAccountId)) return { outcome: "refused", reason: "own-sale" };
      const operatorAccounts = await readOperatorAccounts(deps.operatorAccounts, performedByUserId, forAccountId);
      if (!operatorAccounts) return { outcome: "refused", reason: "accounts-unread" };
      if (operatorAccounts.some((account) => parties.includes(account)))
        return { outcome: "refused", reason: "own-sale" };
      if (hold.hold_version !== input.holdVersion) return { outcome: "refused", reason: "stale" };
      const refusal = operatorReleaseRefusal(standing(hold));
      if (refusal) return { outcome: "refused", reason: refusal };
      if (hold.released_automatically) return { outcome: "refused", reason: "not-held" };

      for (let attempt = 1; ; attempt += 1) {
        try {
          const { newEvents } = await commandHandler({
            streamId: supportHoldOperatorReleaseStreamId(hold.support_request_id),
            command: {
              type: "ReleaseSupportHold",
              supportRequestId: hold.support_request_id,
              holdVersion: hold.hold_version,
              orderId: hold.order_id,
              sellerAccountId: hold.seller_account_id,
              flowType: hold.flow_type,
              holdStatus: hold.status,
              reason,
              releasedAt: new Date().toISOString(),
            },
            context,
          });
          return {
            outcome: newEvents.length > 0 ? "released" : "already-released",
            support_request_id: hold.support_request_id,
            hold_version: hold.hold_version,
          };
        } catch (error) {
          if (!isConcurrencyConflict(error) || attempt === MAX_COMMIT_ATTEMPTS) throw error;
        }
      }
    },
  };
}

export type SupportHoldOperatorReleaseServices = ReturnType<typeof createSupportHoldOperatorReleaseRuntime>;
