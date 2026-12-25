import type { EventStoreContext } from "@chase-sets/event-core/storage";

/**
 * One Wallet Funding Refund matter that waits for a person, as Payments reports it. `recorded` is a
 * report from the processor that contradicts what is on record; `waiting` is a refund that cannot
 * go on by itself.
 */
export type WalletFundingRefundAttentionItem = Readonly<{
  kind: "recorded" | "waiting";
  fundingId: string;
  accountId: string;
  refundId: string | null;
  reason: string;
  processorRefundReference: string | null;
  status: string | null;
  at: string | null;
}>;

export type WalletFundingRefundRecheck = Readonly<{
  fundingId: string;
  refundId: string;
  reason: string;
  acknowledgedRefundReferences: readonly string[];
}>;

/**
 * Settlement's operator view of Prepaid Balance also shows the Wallet Funding Refunds that wait for
 * a person in Payments, and lets a reconciling operator have a held refused creation looked at
 * again. Payments owns both; the composition root binds them here. Unbound, the view says so.
 */
export type WalletFundingRefundAttentionPort = Readonly<{
  listAttention: (
    params: Readonly<{ limit?: number; offset?: number }>,
  ) => Promise<Readonly<{ total: number; recordedTotal: number; items: readonly WalletFundingRefundAttentionItem[] }>>;
  recheckRejectedRefund: (
    input: WalletFundingRefundRecheck,
    context: EventStoreContext,
  ) => Promise<
    Readonly<{ refundId: string; status: string; exception?: string | null; processorRefundReference: string | null }>
  >;
}>;

type MountedWalletFunding = Readonly<{
  listRefundAttention: WalletFundingRefundAttentionPort["listAttention"];
  recheckRejectedRefund: WalletFundingRefundAttentionPort["recheckRejectedRefund"];
}>;

function mountedWalletFunding(services: unknown): MountedWalletFunding | undefined {
  if (!services || typeof services !== "object" || !("walletFunding" in services)) return undefined;
  const funding = services.walletFunding;
  return funding &&
    typeof funding === "object" &&
    "listRefundAttention" in funding &&
    typeof funding.listRefundAttention === "function" &&
    "recheckRejectedRefund" in funding &&
    typeof funding.recheckRejectedRefund === "function"
    ? (funding as MountedWalletFunding)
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
  };
}
