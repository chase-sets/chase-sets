import type { EventStoreContext } from "@chase-sets/event-core/storage";

export type PayoutReviewHoldCrossContextPort = Readonly<{
  placeRiskAlertHold: (
    input: { accountId: string; reason: string; sourceReference: string; actorPermissions: readonly string[] },
    context: EventStoreContext,
  ) => Promise<
    | Readonly<{ outcome: "placed" | "noop"; version: number }>
    /** The operator belongs to the account, or Identity cannot say. No hold was placed. */
    | Readonly<{ outcome: "refused"; reason: "own-account" | "accounts-unread" }>
  >;
}>;
