import type { ChannelOrderAttentionReason } from "../../connection-attention/domain/order-contribution";
import type { TcgplayerOrderCheckReason } from "./contracts";

/** Why the seller should look at an order, without the storage words behind it. */
export function orderCheckReason(
  reason: ChannelOrderAttentionReason,
  lines: readonly Readonly<{ detail: string | null }>[],
): TcgplayerOrderCheckReason {
  switch (reason) {
    case "tcgplayer-order-unmapped":
    case "channel-order-unmapped":
      return lines.length > 0 && lines.every(({ detail }) => detail?.startsWith("storage-location-"))
        ? "location"
        : "unmapped";
    case "tcgplayer-order-identity-ambiguous":
      return "unidentified";
    case "tcgplayer-order-cancelled":
      return "cancelled";
    case "tcgplayer-order-in-snapshot-interval":
      return "in-check";
    case "tcgplayer-order-card-unclear":
      return "which-card";
    case "backdated-sale":
      return "late";
    case "channel-order-sale-absent":
      return "sale-absent";
    default:
      return "refused";
  }
}

/**
 * What a seller's answers mean for the order's later interpretation. `answered`: issues that never
 * open again. `leave`: the seller settled the stock of the lines without a recorded sale, so none of
 * them records one. `record`: a sale made while stock was being read is not in the count.
 */
export type SellerOrderAnswer = Readonly<{
  answered: ReadonlySet<ChannelOrderAttentionReason>;
  leave: boolean;
  record: boolean;
}>;
export function sellerOrderAnswer(
  answers: readonly Readonly<{ reason: ChannelOrderAttentionReason; answer: "handled" | "record" }>[],
): SellerOrderAnswer {
  return {
    answered: new Set(answers.map(({ reason }) => reason)),
    // A late or cancelled sale is one that was recorded: nothing of it was left to the seller.
    leave: answers.some(
      ({ reason, answer }) =>
        answer === "handled" && reason !== "backdated-sale" && reason !== "tcgplayer-order-cancelled",
    ),
    record: answers.some(({ answer }) => answer === "record"),
  };
}
