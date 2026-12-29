import { createHash } from "node:crypto";
import type { ChannelFulfillmentRecordSnapshot } from "@chase-sets/event-core/public-event-payloads";
import type { QuoteUspsLabelRequest } from "@chase-sets/postage-labels";
import type { PostageOperationAuthority } from "../../shipments/read-model/postage-operation-authority";
import { maxPackageWeightOunces, packageState } from "./postage";
import type { CorrectedShipTo } from "./ship-to";

/**
 * A return label goes from an order's buyer back to the seller. It is its own kind of purchase on
 * the ledger: every read that ships an order, counts its labels or sends its tracking number to a
 * marketplace asks for `purchase-usps-label` and so never finds one.
 */
export const returnLabelKind = "purchase-return-label";

/** The one service a return label is bought with: always tracked, never a letter. */
export const returnLabelService = "GroundAdvantage";

/** The least a return parcel weighs, in ounces: the buyer packs it again, in packing not known here. */
const leastWeightOunces = 4;

/** What a confirmed return label is, as its purchase keeps it. It never holds the buyer's address. */
export type ReturnLabelIntent = Readonly<{
  recordId: string;
  externalOrderReference: string;
  serviceLevel: typeof returnLabelService;
  /** The price the seller confirmed: the most that is paid for it. */
  amountCents: number;
  currency: "USD";
  /** One hash of both addresses, the parcel and the service, as `shipmentInputs` gives it. */
  inputs: string;
  /** The seller's request that confirmed it: what it costs is recorded in its tenant, under its actor. */
  requestedBy: Readonly<{ tenantId: string; userId: string }>;
}>;

type SellerAddress = Readonly<{
  name: string;
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  phone?: string | null;
}>;

/**
 * The label that brings an order back: from the buyer's address the seller entered to where the
 * order shipped from. It is a tracked parcel of the order's own planned size and weight, no smaller
 * than USPS takes, with no insurance and no signature. Null when the order was not planned as one
 * package or is over USPS's weight limit.
 */
export function returnLabelRequest(
  record: Pick<ChannelFulfillmentRecordSnapshot, "channelFulfillmentRecordId" | "packagePlan">,
  from: CorrectedShipTo,
  to: SellerAddress,
): QuoteUspsLabelRequest | null {
  const { packages } = record.packagePlan;
  const pkg = packages[0];
  if (!pkg || packages.length !== 1 || pkg.weightOunces > maxPackageWeightOunces) return null;
  const address = (at: SellerAddress) => ({
    name: at.name,
    street1: at.line1,
    street2: at.line2 ?? null,
    city: at.city,
    state: at.state,
    postalCode: at.postalCode,
    country: at.country,
    phone: at.phone ?? null,
  });
  return {
    subjectKind: "channel-fulfillment-record",
    subjectId: record.channelFulfillmentRecordId,
    serviceLevel: returnLabelService,
    deliveryConfirmation: null,
    insuranceAmount: null,
    labelSize: "4x6",
    sender: address(from),
    recipient: address(to),
    package: {
      mailpieceClass: "parcel",
      lengthInches: Math.max(pkg.lengthInches, 6),
      widthInches: Math.max(pkg.widthInches, 4),
      heightInches: Math.max(pkg.heightInches, 0.75),
      weightOunces: Math.max(pkg.weightOunces, leastWeightOunces),
    },
  };
}

const digest = (...parts: readonly unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** The command key of one confirmation: sent again, it is the same purchase and never another. */
export function returnLabelKey(sellerAccountId: string, attempt: string) {
  return digest("channel-return-label/v1", sellerAccountId, attempt);
}

/** Names the return labels an order had when another was reviewed, by their purchases. */
export function returnLabelBasis(purchaseOperationIds: readonly string[]) {
  return digest("channel-return-label-basis/v1", [...purchaseOperationIds].sort());
}

/**
 * The target a return label's purchase holds: one per set of return labels the order already had.
 * Of all confirmations made while the order had the same ones, one buys and the rest are refused.
 */
export function returnLabelTarget(recordId: string, mode: string, basis: string) {
  return `return:${recordId}:${mode}:${basis}`;
}

/** One value for exactly what the seller reviewed: the order, both addresses, the parcel and the price. */
export function returnLabelDigest(
  reviewed: Readonly<{ recordId: string; inputs: string; amountCents: number; currency: string; basis: string }>,
) {
  const { recordId, inputs, amountCents, currency, basis } = reviewed;
  return digest("channel-return-label-review/v1", recordId, inputs, amountCents, currency, basis);
}

/**
 * How a return label stands. `buying`: a request is on it now. `checking`: one stopped before it was
 * known to be bought, charged or closed. `voiding`: the carrier has not answered. `refused`: the
 * carrier did not refund it, so it stays paid. `refunding` and `refunded`: it was given back.
 * `voided`: a test label was given up.
 */
export type ReturnLabelState =
  | "buying"
  | "checking"
  | "bought"
  | "voiding"
  | "refused"
  | "refunding"
  | "refunded"
  | "voided";

/** The state of a purchase that is not closed, and of the void its seller asked for, if any. */
export function returnLabelState(
  purchase: PostageOperationAuthority,
  asked: PostageOperationAuthority | undefined,
  now: Date,
): ReturnLabelState {
  if (purchase.status !== "effect-applied") {
    const claimed =
      purchase.claim_token &&
      purchase.claim_expires_at &&
      new Date(purchase.claim_expires_at).getTime() > now.getTime();
    return claimed && packageState(purchase, now).state === "buying" ? "buying" : "checking";
  }
  if (!asked) return "bought";
  if (asked.status === "reserved") return "voiding";
  if (purchase.provider_mode !== "production") return "voided";
  if (asked.status === "failed-safe") return "refused";
  return asked.status === "effect-applied" ? "refunded" : "refunding";
}

/** Whether a return label is given back for good, so its order can have another. */
export function returnLabelGone(state: ReturnLabelState) {
  return state === "refunding" || state === "refunded" || state === "voided";
}
