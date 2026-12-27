import type { EventStoreContext } from "@chase-sets/event-core/storage";

/** A refund of the payment that the funding did not make, as the processor's last complete list showed it. */
export type WalletFundingForeignRefundItem = Readonly<{
  processorRefundReference: string;
  amount: string | null;
  currencyCode: string | null;
  status: string;
}>;

/** Who took a matter on, why and when. */
export type WalletFundingRefundAcknowledgement = Readonly<{ by: string; reason: string; at: string }>;

/**
 * One Wallet Funding Refund matter that waits for a person, as Payments reports it. `recorded` is a
 * report from the processor that contradicts what is on record; `waiting` is a refund that cannot
 * go on by itself. `attentionIndex` names a recorded matter for its acknowledgement. A refused
 * creation held beside other refunds of the payment carries those refunds and the live total.
 */
export type WalletFundingRefundAttentionItem = Readonly<{
  kind: "recorded" | "waiting";
  fundingId: string;
  accountId: string;
  refundId: string | null;
  reason: string;
  processorRefundReference: string | null;
  status: string | null;
  operationStatus: string | null;
  at: string | null;
  attentionIndex: number | null;
  acknowledgement: WalletFundingRefundAcknowledgement | null;
  foreignRefunds: readonly WalletFundingForeignRefundItem[] | null;
  liveRefundTotal: string | null;
}>;

export type WalletFundingRefundRecheck = Readonly<{
  fundingId: string;
  refundId: string;
  reason: string;
  /** The operator who asked. */
  by: string;
}>;

export type WalletFundingOutsideRefundSettlementRequest = Readonly<{
  fundingId: string;
  /** The refused refund the outside refunds keep on hold. */
  refundId: string;
  /** Every live refund of the payment that Payments did not make, by the processor's reference. */
  processorRefundReferences: readonly string[];
  /** Debit Wallet Adjustments since the funding that stand for something else. */
  unrelatedAdjustmentIds: readonly string[];
  reason: string;
  /** The operator who asked. */
  by: string;
}>;

export type WalletFundingOutsideRefundSettlementAnswer =
  | Readonly<{
      /** `settled-otherwise`: settled by another request, with other outside refunds than the ones named. */
      outcome: "settled" | "settled-otherwise";
      refund: Readonly<{
        refundId: string;
        status: string;
        outsideSettlement?: Readonly<{
          refunds: readonly Readonly<{ processorRefundReference: string; amount: string }>[];
          by: string;
          reason: string;
          requestedAt: string;
          settledAt: string | null;
        }> | null;
      }>;
    }>
  | Readonly<{
      outcome: "refused";
      reason: string;
      adjustments: readonly Readonly<{
        adjustmentId: string | null;
        ledgerEntryId: string;
        amount: string;
        postedAt: string;
      }>[];
    }>;

export type WalletFundingRefundAttentionAcknowledgement = Readonly<{
  fundingId: string;
  index: number;
  reason: string;
  /** The operator who acknowledges. */
  by: string;
}>;

/** Why Payments says a refund's recorded failure must not be returned to the balance now. */
export type WalletFundingRefundSettlementHold = "contradicted" | "unverified" | null;

/**
 * Settlement's operator view of Prepaid Balance also shows the Wallet Funding Refunds that wait for
 * a person in Payments, lets a reconciling operator have a held refused creation looked at again,
 * settle the outside refunds that hold it and acknowledge a recorded matter, and asks Payments
 * whether a failed refund may be returned to the balance. Payments owns all of it; the composition
 * root binds it here. Unbound, the view says so and a failed refund is not returned.
 */
export type WalletFundingRefundAttentionPort = Readonly<{
  listAttention: (params: Readonly<{ limit?: number; offset?: number; includeAcknowledged?: boolean }>) => Promise<
    Readonly<{
      total: number;
      recordedTotal: number;
      acknowledgedTotal: number;
      items: readonly WalletFundingRefundAttentionItem[];
    }>
  >;
  recheckRejectedRefund: (
    input: WalletFundingRefundRecheck,
    context: EventStoreContext,
  ) => Promise<
    Readonly<{
      refundId: string;
      status: string;
      exception?: string | null;
      processorRefundReference: string | null;
      otherRefunds?: Readonly<{
        foreignRefunds: readonly WalletFundingForeignRefundItem[];
        liveRefundTotal: string | null;
      }> | null;
      recheck?: WalletFundingRefundAcknowledgement | null;
    }>
  >;
  settleOutsideRefunds: (
    input: WalletFundingOutsideRefundSettlementRequest,
    context: EventStoreContext,
  ) => Promise<WalletFundingOutsideRefundSettlementAnswer>;
  acknowledgeAttention: (
    input: WalletFundingRefundAttentionAcknowledgement,
    context: EventStoreContext,
  ) => Promise<
    Readonly<{ fundingId: string; index: number; reason: string; acknowledgement: WalletFundingRefundAcknowledgement }>
  >;
  refundSettlementHold: (fundingId: string, refundId: string) => Promise<WalletFundingRefundSettlementHold>;
}>;

type MountedWalletFunding = Readonly<{
  listRefundAttention: WalletFundingRefundAttentionPort["listAttention"];
  recheckRejectedRefund: WalletFundingRefundAttentionPort["recheckRejectedRefund"];
  settleOutsideRefunds: WalletFundingRefundAttentionPort["settleOutsideRefunds"];
  acknowledgeRefundAttention: WalletFundingRefundAttentionPort["acknowledgeAttention"];
  refundSettlementHold: WalletFundingRefundAttentionPort["refundSettlementHold"];
}>;

const MOUNTED_MEMBERS = [
  "listRefundAttention",
  "recheckRejectedRefund",
  "settleOutsideRefunds",
  "acknowledgeRefundAttention",
  "refundSettlementHold",
] as const;

function mountedWalletFunding(services: unknown): MountedWalletFunding | undefined {
  if (!services || typeof services !== "object" || !("walletFunding" in services)) return undefined;
  const funding = services.walletFunding as Record<string, unknown> | null | undefined;
  return funding &&
    typeof funding === "object" &&
    MOUNTED_MEMBERS.every((member) => typeof funding[member] === "function")
    ? (funding as unknown as MountedWalletFunding)
    : undefined;
}

/** Binds the port to the Payments services mounted on this host, looked up at each call. */
export function createMountedWalletFundingRefundAttentionPort(
  resolveServices: () => unknown,
): WalletFundingRefundAttentionPort {
  const mounted = () => {
    const funding = mountedWalletFunding(resolveServices());
    if (!funding) throw new Error("Payments services are not composed on this host.");
    return funding;
  };
  return {
    listAttention: async (params) => mounted().listRefundAttention(params),
    recheckRejectedRefund: async (input, context) => mounted().recheckRejectedRefund(input, context),
    settleOutsideRefunds: async (input, context) => mounted().settleOutsideRefunds(input, context),
    acknowledgeAttention: async (input, context) => mounted().acknowledgeRefundAttention(input, context),
    refundSettlementHold: async (fundingId, refundId) => mounted().refundSettlementHold(fundingId, refundId),
  };
}
