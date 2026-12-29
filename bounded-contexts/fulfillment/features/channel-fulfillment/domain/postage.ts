import { createHash } from "node:crypto";
import type {
  ChannelFulfillmentRecordSnapshot,
  ChannelOrderFulfillmentAcceptedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { PostageAddress, PostagePackage, QuoteUspsLabelRequest } from "@chase-sets/postage-labels";
import type { PackagePlanPackage } from "@chase-sets/product-measures";
import type { PostageOperationAuthority } from "../../shipments/read-model/postage-operation-authority";
import type { ChannelShippingPreferences } from "./shipping-preferences";

/** The USPS service a package's committed plan asks for, by the provider's service name. */
export const channelPostageServices = ["First", "GroundAdvantage", "Priority"] as const;
export type ChannelPostageService = (typeof channelPostageServices)[number];

export function postageService(pkg: PackagePlanPackage): ChannelPostageService {
  switch (pkg.serviceLevel) {
    case "letter":
      return "First";
    case "standard-parcel":
      return "GroundAdvantage";
    case "expedited-parcel":
    case "priority-parcel":
      return "Priority";
  }
}

function address(
  snapshot: Readonly<{
    name: string;
    line1: string;
    line2?: string | null;
    city: string;
    state: string;
    postalCode: string;
    country: string;
    phone?: string | null;
  }>,
): PostageAddress {
  return {
    name: snapshot.name,
    street1: snapshot.line1,
    street2: snapshot.line2 ?? null,
    city: snapshot.city,
    state: snapshot.state,
    postalCode: snapshot.postalCode,
    country: snapshot.country,
    phone: snapshot.phone ?? null,
  };
}

/** A TCGplayer order ships untracked only below this verified product value, in US cents. */
const letterValueLimitCents = 5000;

/**
 * The order's product value in whole US cents, or null when it cannot be verified: another or no
 * currency, or an amount that is not a plain decimal of at most two places. No rate is guessed.
 */
export function verifiedUsdCents(record: Pick<ChannelFulfillmentRecordSnapshot, "productAmount" | "currencyCode">) {
  if (record.currencyCode !== "USD" || typeof record.productAmount !== "string") return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(record.productAmount);
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

export type ChannelLabelPlan = Readonly<{
  service: ChannelPostageService;
  mailpiece: "letter" | "parcel";
  request: QuoteUspsLabelRequest;
  /** Codes for why the package is not a letter, and what it requires. */
  parcelReasons: readonly string[];
  signature: boolean;
}>;

/**
 * The one label a record's committed plan calls for, or why it cannot be bought here. A package
 * ships from exactly one location, keeps the plan's signature and insurance requirements, and is
 * never bought as a letter when the plan says parcel. An untracked letter also needs a verified
 * product value strictly below USD 50.00; anything else ships tracked.
 *
 * Some orders can only get their label from the channel. A channel that keeps the buyer's address
 * must have been asked for it first.
 */
export function channelLabelPlan(
  record: ChannelFulfillmentRecordSnapshot,
): ChannelLabelPlan | Readonly<{ excluded: "package" | "ship-from" | "insurance" | "address" | "channel-label" }> {
  if (record.label === "channel") return { excluded: "channel-label" };
  const plan = record.packagePlan;
  const pkg = plan.packages[0];
  if (record.exceptions.length || plan.packageCount !== 1 || plan.packages.length !== 1 || !pkg)
    return { excluded: "package" };
  const locations = new Set(record.lines.map((line) => line.storageLocationId));
  const origins = record.origins.filter((origin) => locations.has(origin.storageLocationId));
  const from = origins[0]?.shipFrom;
  if (
    !from ||
    origins.length !== locations.size ||
    origins.some((origin) => !origin.shipFrom || JSON.stringify(origin.shipFrom) !== JSON.stringify(from))
  )
    return { excluded: "ship-from" };
  const policy = plan.postagePolicySnapshot;
  if (policy?.insuranceRequired && !policy.insuredValueAmount) return { excluded: "insurance" };
  if (!record.shipTo) return { excluded: "address" };
  const value = verifiedUsdCents(record);
  const valueReason =
    value === null ? "value-unverified" : value >= letterValueLimitCents ? "declared-value-requires-parcel" : null;
  const letter = pkg.mailpieceClass === "letter" && !policy?.parcelRequired && !valueReason;
  const labelPackage: PostagePackage = letter
    ? {
        mailpieceClass: "letter",
        lengthInches: 9.5,
        widthInches: 4.125,
        heightInches: 0.25,
        weightOunces: pkg.weightOunces,
      }
    : {
        mailpieceClass: "parcel",
        lengthInches: pkg.lengthInches,
        widthInches: pkg.widthInches,
        heightInches: pkg.heightInches,
        weightOunces: pkg.weightOunces,
      };
  const service = letter ? "First" : pkg.mailpieceClass === "letter" ? "GroundAdvantage" : postageService(pkg);
  const signature = policy?.signatureRequired ?? false;
  return {
    service,
    mailpiece: letter ? "letter" : "parcel",
    parcelReasons: letter
      ? []
      : record.label === "tracked"
        ? ["channel-requires-tracking"]
        : [...new Set([...(policy?.parcelReasons ?? []), ...(valueReason ? [valueReason] : [])])],
    signature,
    request: {
      subjectKind: "channel-fulfillment-record",
      subjectId: record.channelFulfillmentRecordId,
      serviceLevel: service,
      deliveryConfirmation: signature ? "signature" : null,
      insuranceAmount: policy?.insuranceRequired ? policy.insuredValueAmount : null,
      labelSize: letter ? "7x3" : "4x6",
      sender: address(from),
      recipient: address(record.shipTo),
      package: labelPackage,
    },
  };
}

/**
 * A label plan for a box more of an order. Nobody has said which cards are in that box, so its
 * label buys no insurance: the order's whole value would otherwise be insured, and paid for, once
 * with every box.
 */
export function withoutInsurance(plan: ChannelLabelPlan): ChannelLabelPlan {
  return plan.request.insuranceAmount ? { ...plan, request: { ...plan.request, insuranceAmount: null } } : plan;
}

/** The most a package may weigh, in ounces: USPS's 70 pound limit. */
export const maxPackageWeightOunces = 1120;

/**
 * A package's weight as the seller's scale read it, in ounces to the tenth, or null when it is not
 * a weight a package can have: nothing, zero, over 70 pounds, or finer than a tenth of an ounce.
 */
export function weighedOunces(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > maxPackageWeightOunces) return null;
  const tenths = Math.round(value * 10);
  return Math.abs(tenths - value * 10) < 1e-6 ? tenths / 10 : null;
}

/**
 * The label for a package that weighs what the seller's scale read. Only the weight changes, except
 * that a letter weighed over `letterOunces`, the letter limit, ships as a tracked parcel. A weight
 * never makes a parcel a letter, and never drops a signature or insurance requirement.
 */
export function weighedPlan(plan: ChannelLabelPlan, ounces: number, letterOunces: number): ChannelLabelPlan {
  const pkg = plan.request.package;
  if (plan.mailpiece === "letter" && ounces > letterOunces)
    return {
      ...plan,
      service: "GroundAdvantage",
      mailpiece: "parcel",
      parcelReasons: ["weighed-over-letter-limit"],
      request: {
        ...plan.request,
        serviceLevel: "GroundAdvantage",
        labelSize: "4x6",
        package: {
          mailpieceClass: "parcel",
          lengthInches: Math.max(pkg.lengthInches, 6),
          widthInches: Math.max(pkg.widthInches, 4),
          heightInches: Math.max(pkg.heightInches, 0.75),
          weightOunces: ounces,
        },
      },
    };
  return { ...plan, request: { ...plan.request, package: { ...pkg, weightOunces: ounces } } };
}

/** The same package sent with another service that takes its kind of mailpiece. */
export function withService(plan: ChannelLabelPlan, service: ChannelPostageService): ChannelLabelPlan {
  return { ...plan, service, request: { ...plan.request, serviceLevel: service } };
}

/** The plan with the seller's own service for expedited parcels. Priority orders always ship Priority. */
export function preferredService(
  plan: ChannelLabelPlan,
  shippingOption: ChannelFulfillmentRecordSnapshot["shippingOption"],
  preferences: ChannelShippingPreferences | undefined,
): ChannelLabelPlan {
  return preferences && shippingOption === "expedited" && plan.mailpiece === "parcel"
    ? withService(plan, preferences.expeditedService)
    : plan;
}

/** The parcel reason a seller sets themselves. Every other one is a carrier or value rule. */
export const letterCardsReason = "too-many-units-for-letter";

/**
 * The services a seller can choose for one package, planned as `plan` and weighing `ounces` when
 * they weighed it. An order whose buyer paid for priority keeps its service. A letter is offered
 * only when nothing but the seller's own card limit rules it out: `letterOunces` is the weight limit.
 */
export function serviceChoices(
  plan: ChannelLabelPlan,
  shippingOption: ChannelFulfillmentRecordSnapshot["shippingOption"],
  letterOunces: number,
  ounces?: number,
): readonly ChannelPostageService[] {
  if (shippingOption === "priority") return [plan.service];
  const letter =
    !plan.signature &&
    !plan.request.insuranceAmount &&
    (ounces ?? 0) <= letterOunces &&
    (plan.mailpiece === "letter" ||
      (plan.parcelReasons.length > 0 && plan.parcelReasons.every((reason) => reason === letterCardsReason)));
  return letter ? channelPostageServices : ["GroundAdvantage", "Priority"];
}

/** Ship-to as a label prints it: case, spacing and Unicode form never make two addresses differ. */
export function normalized(value: string | null | undefined) {
  return (value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ").toUpperCase();
}

/** One value for where an order ships, the same for every spelling a label prints the same way. */
export function addressKey({ shipTo: to }: Pick<ChannelFulfillmentRecordSnapshot, "shipTo">) {
  return JSON.stringify(
    to && [to.name, to.line1, to.line2, to.city, to.state, to.postalCode, to.country].map(normalized),
  );
}

/**
 * Orders with the same key may share one package: one seller's channel orders on the same
 * connection, in the same tenant, with the same shipping choice, shipping from the same address to
 * the identical recipient and address, suite or unit included. Nothing else ever combines.
 */
export function combineKey(
  entry: Readonly<{ record: ChannelFulfillmentRecordSnapshot; tenantId: string }>,
  plan: ChannelLabelPlan,
) {
  const { record } = entry;
  return JSON.stringify([
    entry.tenantId,
    record.sellerAccountId,
    record.connectionId,
    record.providerKey,
    record.shippingOption,
    addressKey(record),
    plan.request.sender,
  ]);
}

/**
 * One order holding every line of the orders it combines, named by the first, to plan their shared
 * package the way each order's own package was planned. Null unless every order's value is verified
 * in US dollars: a package's letter, signature and insurance rules follow its total value, which is
 * never guessed.
 */
export function combinedOrder(
  records: readonly ChannelFulfillmentRecordSnapshot[],
): ChannelOrderFulfillmentAcceptedPayload | null {
  const lead = records[0];
  if (!lead || records.length < 2) return null;
  let cents = 0;
  for (const record of records) {
    const value = verifiedUsdCents(record);
    if (value === null) return null;
    cents += value;
  }
  if (!Number.isSafeInteger(cents)) return null;
  return {
    accountId: lead.sellerAccountId,
    connectionId: lead.connectionId,
    providerKey: lead.providerKey,
    externalOrderReference: lead.externalOrderReference,
    status: lead.status,
    orderedAt: lead.orderedAt,
    acceptedAt: lead.acceptedAt,
    shippingOption: lead.shippingOption,
    shipTo: lead.shipTo,
    ...(lead.label ? { label: lead.label } : {}),
    lines: records.flatMap((record) => record.lines),
    productAmount: `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`,
    shippingAmount: lead.shippingAmount,
    currencyCode: "USD",
  };
}

/**
 * One hash of everything a package's label is bought with: from and to addresses, the parcel,
 * the service and its options. The batch keeps this hash, never the addresses themselves, so a
 * purchase can prove it still buys exactly what the seller reviewed.
 */
export function shipmentInputs(request: QuoteUspsLabelRequest) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        request.sender,
        request.recipient,
        request.package,
        request.serviceLevel,
        request.deliveryConfirmation ?? null,
        request.insuranceAmount ?? null,
        request.labelSize ?? null,
      ]),
    )
    .digest("hex");
}

/** One value for the sender a package's label was bought with, as its slip prints it: no phone. */
export function senderKey(
  recordId: string,
  sender: Readonly<{
    name: string;
    line1: string;
    line2?: string | null;
    city: string;
    state: string;
    postalCode: string;
    country: string;
  }>,
) {
  const { name, line1, line2, city, state, postalCode, country } = sender;
  return createHash("sha256")
    .update(JSON.stringify([recordId, name, line1, line2 || null, city, state, postalCode, country]))
    .digest("hex");
}

export type FrozenPackage = Readonly<{
  recordId: string;
  version: number;
  service: ChannelPostageService;
  amountCents: number;
  currency: string;
  /** Every order the package holds, the first being `recordId`, at the version reviewed. */
  orders?: readonly Readonly<{ recordId: string; version: number }>[];
  /** The reviewed shipment inputs, as `shipmentInputs` gives them. */
  inputs?: string;
}>;

/**
 * One value for exactly what the seller reviewed: which orders, at which version, which orders
 * share a package, what each package's label is bought with, for how much, and which packages, in
 * order, the funding covers. Older callers that name no covered packages digest as before. A
 * seller's own shipping preferences are part of it, so changing them asks for a new review, and so
 * is the intent of another label. Each is added only when present, so earlier confirmations match.
 */
export function postageDigest(
  packages: readonly FrozenPackage[],
  funding: string,
  covered?: readonly string[],
  preferences?: ChannelShippingPreferences,
  another?: AnotherLabelIntent,
) {
  const sorted = [...packages].sort((a, b) => (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0));
  return createHash("sha256")
    .update(
      JSON.stringify([
        funding,
        sorted.map((p) => [
          p.recordId,
          p.version,
          p.service,
          p.amountCents,
          p.currency,
          (p.orders ?? []).map((order) => [order.recordId, order.version]),
          p.inputs ?? null,
        ]),
        ...(covered ? [covered] : []),
        ...(preferences
          ? [
              {
                maxLetterCards: preferences.maxLetterCards,
                envelopeWeightOunces: preferences.envelopeWeightOunces,
                parcelPackingWeightOunces: preferences.parcelPackingWeightOunces,
                expeditedService: preferences.expeditedService,
              },
            ]
          : []),
        // Another label is its own intent: why it is bought and which labels the order had then.
        ...(another ? [{ another: [another.reason, another.basis, another.replaces ?? null] }] : []),
      ]),
    )
    .digest("hex");
}

export function postageBatchId(sellerAccountId: string, attempt: string) {
  return "cpb_" + createHash("sha256").update(`channel-postage-batch/v1\n${sellerAccountId}\n${attempt}`).digest("hex");
}

/**
 * The label target one package's purchase holds. Test labels hold their own target, so a test
 * label never blocks or stands in for a real one.
 */
export function purchaseTarget(recordId: string, mode: string) {
  return mode === "production" ? `purchase:${recordId}:initial` : `purchase:${recordId}:test`;
}

/** Why a seller buys another label for an order that has one: in place of it, or for a box more. */
export type AnotherLabelReason = "replacement" | "second-box";
export const anotherLabelReasons = ["replacement", "second-box"] as const satisfies readonly AnotherLabelReason[];

/**
 * A seller's confirmed intent to buy another label: why, and which labels the order had when they
 * reviewed it (`basis`). A replacement names the one label it replaces.
 */
export type AnotherLabelIntent = Readonly<{ reason: AnotherLabelReason; basis: string; replaces?: string }>;

/**
 * Why another label may be asked for on a channel's order. An eBay order is not offered a second
 * box: what eBay is sent for a shipped order names every line of it, and eBay keeps the latest
 * tracking number it is sent for a line, so a second box's number would take the place of the
 * first box's there. With replacements only, exactly one label of an eBay order can ever be marked
 * shipped, so exactly one number is ever sent.
 */
export function anotherReasonsFor(providerKey: string): readonly AnotherLabelReason[] {
  return providerKey === "ebay" ? ["replacement"] : anotherLabelReasons;
}

/** Names the labels an order has, by their purchases, as one value. */
export function standingLabelsBasis(purchaseOperationIds: readonly string[]) {
  return createHash("sha256")
    .update(`channel-postage-standing/v1\n${[...purchaseOperationIds].sort().join("\n")}`)
    .digest("hex");
}

/**
 * The label target another label's purchase holds: one per set of labels the order already has.
 * Two intents made while the order has the same labels hold the same target, so only one of them
 * buys. Once that label is bought the order's labels are no longer the same, and the next intent
 * holds another target.
 */
export function anotherPurchaseTarget(recordId: string, mode: string, basis: string) {
  return `${purchaseTarget(recordId, mode)}:another:${basis}`;
}

/** Whether a purchase's target is one of an order's label targets in this mode: its first label's or another's. */
export function holdsLabelTarget(targetKey: string, recordId: string, mode: string) {
  const first = purchaseTarget(recordId, mode);
  return targetKey === first || targetKey.startsWith(`${first}:another:`);
}

/**
 * The package another label ships as. An order's first label ships as the package named by the
 * order; each further label is a package of its own, so marking one shipped says nothing of the other.
 */
export function anotherPackageId(batch: string, recordId: string) {
  return "cfp_" + packageKeyDigest(batch, recordId);
}

/** The command key of one package's purchase within one confirmed batch. */
export function packageKeyDigest(batch: string, recordId: string) {
  return createHash("sha256").update(`channel-postage-package/v1\n${batch}\n${recordId}`).digest("hex");
}

export type PackageState = "waiting" | "buying" | "bought" | "checking" | "not-bought";
export type NotBoughtReason =
  | "rate-changed"
  | "funding-insufficient"
  | "funding-unavailable"
  | "service-unavailable"
  | "elsewhere"
  | "not-purchased"
  | "unavailable"
  | "changed"
  | "test-only"
  | "uninsured"
  | "voided"
  | "expired"
  | "dropped";

/**
 * How voiding a bought label stands. While it is `asking` the label is neither used nor given up,
 * and after `refused` it still ships, or the seller gives it up without a refund. In every other state
 * the label is gone: `refunding` waits for the carrier's decision, `refunded` and `not-refunded` are
 * that decision, and a `test` label cost nothing.
 */
export type LabelVoid = "asking" | "refused" | "refunding" | "refunded" | "not-refunded" | "test";

export function labelVoid(purchase: PostageOperationAuthority, operation: PostageOperationAuthority): LabelVoid {
  if (purchase.status === "effect-applied") return operation.status === "failed-safe" ? "refused" : "asking";
  if (operation.provider_mode !== "production") return "test";
  if (operation.status === "failed-safe") return "not-refunded";
  return operation.status === "effect-applied" ? "refunded" : "refunding";
}

/** What a seller can rely on for one package, read from its purchase's durable state. */
export function packageState(
  operation: PostageOperationAuthority | undefined,
  now = new Date(),
): Readonly<{ state: PackageState; reason?: NotBoughtReason }> {
  if (!operation) return { state: "waiting" };
  switch (operation.status) {
    case "effect-applied":
      return { state: "bought" };
    case "reserved":
    case "provider-succeeded":
      return { state: "buying" };
    case "invoking":
      return operation.claim_expires_at && new Date(operation.claim_expires_at).getTime() > now.getTime()
        ? { state: "buying" }
        : { state: "checking" };
    case "ambiguous":
      return { state: "checking" };
    case "failed-safe": {
      const reasons: Record<string, NotBoughtReason> = {
        "rate-changed": "rate-changed",
        "funding-insufficient": "funding-insufficient",
        "funding-unavailable": "funding-unavailable",
        "service-unavailable": "service-unavailable",
        "active-target-conflict": "elsewhere",
        "provider-not-purchased": "not-purchased",
        "order-unavailable": "unavailable",
        "order-changed": "changed",
        "test-only": "test-only",
        "label-voided": "voided",
        // Another label whose purchase never started: its review got too old, or the seller dropped it.
        "review-expired": "expired",
        "seller-dropped": "dropped",
        // The carrier took the label back before it was charged: there is no label, and none was paid for.
        "label-refunded-at-provider": "not-purchased",
        // The label came without the insurance asked for: it was given back, and none was paid for.
        "label-uninsured": "uninsured",
      };
      return { state: "not-bought", reason: reasons[operation.closed_reason ?? ""] ?? "not-purchased" };
    }
  }
}
