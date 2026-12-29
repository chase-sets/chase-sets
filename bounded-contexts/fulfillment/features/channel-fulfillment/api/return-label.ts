import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  PostageLiveModeError,
  type BoughtPostageLabel,
  type PostageLabelProvider,
  type QuoteUspsLabelRequest,
} from "@chase-sets/postage-labels";
import {
  channelLabelVoidDigest,
  type ChannelLabelVoidRequest,
  type ClaimedPostageOperation,
  type PostageOperationAuthority,
} from "../../shipments/read-model/postage-operation-authority";
import { shipmentInputs, type NotBoughtReason } from "../domain/postage";
import {
  returnLabelBasis,
  returnLabelDigest,
  returnLabelGone,
  returnLabelKey,
  returnLabelKind,
  returnLabelRequest,
  returnLabelService,
  returnLabelState,
  returnLabelTarget,
  type ReturnLabelIntent,
  type ReturnLabelState,
} from "../domain/return-label";
import type { CorrectedShipTo } from "../domain/ship-to";
import type {
  findShippedChannelOrders,
  listReturnLabelPurchases,
  listUnfinishedReturnLabelPurchases,
  startReturnLabelVoid,
} from "../read-model/return-labels";
import type { ChannelRecordEntry } from "../read-model/pick-orders";
import type { PickAccess } from "../read-model/pick-queue";
import { t } from "../ui/localization/translator";
import type { ChannelPackagePlanPorts } from "./package-plan-ports";
import type { PostageOperations } from "./postage";
import type { ChannelLabelFunding, DocumentAddress, LabelFundingHold } from "./postage-contract";
import type {
  ChannelReturnLabels,
  ReturnLabel,
  ReturnLabelBlock,
  ReturnLabelReview,
  ShippedChannelOrder,
} from "./return-label-contract";

/** The ledger's reads and the one write that are about return labels only. */
export type ReturnLabelOperations = Readonly<{
  list: (input: Parameters<typeof listReturnLabelPurchases>[1]) => ReturnType<typeof listReturnLabelPurchases>;
  unfinished: (
    input: Parameters<typeof listUnfinishedReturnLabelPurchases>[1],
  ) => ReturnType<typeof listUnfinishedReturnLabelPurchases>;
  startVoid: (input: Parameters<typeof startReturnLabelVoid>[1]) => ReturnType<typeof startReturnLabelVoid>;
  shipped: (input: Parameters<typeof findShippedChannelOrders>[1]) => ReturnType<typeof findShippedChannelOrders>;
}>;

type Payer = Readonly<{ accountId: string; context: EventStoreContext }>;
type ReturnAccess = PickAccess;

/**
 * A purchase as the steps every channel label shares take it. A return label is one parcel for one
 * order, so it is given to them as a package that holds that order alone.
 */
export type ReturnLabelPackage = Readonly<{
  recordId: string;
  externalOrderReference: string;
  tenantId: string;
  version: number;
  mailpiece: "parcel";
  service: typeof returnLabelService;
  amountCents: number;
  currency: string;
  parcelReasons: readonly string[];
  signature: false;
  orders: readonly Readonly<{ recordId: string; externalOrderReference: string; version: number }>[];
}>;

type Deps = Readonly<{
  operations: PostageOperations;
  returns: ReturnLabelOperations;
  funding: ChannelLabelFunding;
  provider?: PostageLabelProvider;
  now: () => Date;
  /** These records, the seller's own and in the caller's scope, shipped or not. */
  entries: (access: PickAccess, recordIds: readonly string[]) => Promise<readonly ChannelRecordEntry[]>;
  /** Whether the order has a bought label of the provider's mode to ship with. */
  labeled: (sellerAccountId: string, recordId: string) => Promise<boolean>;
  /** Reads a stock location's address as it is now. */
  shipFrom: () => ChannelPackagePlanPorts["storageLocationShipFromResolver"] | undefined;
  /** How old a confirmation may be before its purchase no longer starts. */
  startWithinMs: number;
  /** What every channel label purchase does the same way, however it was confirmed. */
  shared: Readonly<{
    hold: (payer: Payer, operationId: string, pkg: ReturnLabelPackage) => LabelFundingHold;
    finishBought: (operation: PostageOperationAuthority, pkg: ReturnLabelPackage, payer: Payer) => Promise<unknown>;
    recordBought: (
      claim: ClaimedPostageOperation,
      from: "invoking" | "ambiguous",
      label: BoughtPostageLabel,
      pkg: ReturnLabelPackage,
      payer: Payer,
    ) => Promise<unknown>;
    closeUnbought: (
      claim: ClaimedPostageOperation,
      pkg: ReturnLabelPackage,
      payer: Payer,
      closedReason: string,
      from?: "reserved" | "invoking" | "ambiguous",
    ) => Promise<boolean>;
    /** The label found on a purchase's one shipment, settled as a seller's check settles it. */
    settleFound: (
      claim: ClaimedPostageOperation,
      providerShipmentId: string,
      pkg: ReturnLabelPackage,
      payer: Payer,
    ) => Promise<boolean>;
    settleVoid: (operation: PostageOperationAuthority) => Promise<unknown>;
    refunds: (operation: PostageOperationAuthority) => boolean;
    refusedBeforeBuying: (error: unknown) => NotBoughtReason | null;
    labelOf: (providerShipmentId: string, label: BoughtPostageLabel) => BoughtPostageLabel;
    printed: (address: CorrectedShipTo | Parameters<typeof returnLabelRequest>[2]) => DocumentAddress;
    complete: (address: Omit<DocumentAddress, "line2"> | null | undefined) => boolean;
    words: (record: ChannelRecordEntry["record"]) => Record<string, string>;
  }>;
}>;

const key = (name: string) => `fulfillment.features.channelFulfillment.returnLabel.${name}`;

const blockText: Record<ReturnLabelBlock, readonly [string, string]> = {
  "not-shipped": [key("notShipped"), key("notShippedAction")],
  package: [key("package"), key("packageAction")],
  "ship-from": [key("shipFrom"), key("shipFromAction")],
  exists: [key("exists"), key("existsAction")],
  busy: [key("busy"), key("busyAction")],
  voiding: [key("voiding"), key("voidingAction")],
};

const noteText: Partial<Record<ReturnLabelState, string>> = {
  buying: key("noteBuying"),
  checking: key("noteChecking"),
  voiding: key("noteVoiding"),
  refused: key("noteRefused"),
  refunding: key("noteRefunding"),
  refunded: key("noteRefunded"),
  voided: key("noteVoided"),
};

/** Why a confirmed return label was not bought. Any other reason is a purchase that did not happen. */
const notBoughtText: Readonly<Record<string, readonly [string, string]>> = {
  "rate-changed": [key("rateChanged"), key("reviewAgain")],
  "funding-insufficient": [key("fundingInsufficient"), key("addFunds")],
  "funding-unavailable": [key("fundingFailed"), key("tryAgain")],
  "service-unavailable": [key("serviceUnavailable"), key("checkAddress")],
  "active-target-conflict": [key("conflict"), key("conflictAction")],
  "test-only": [key("testOnly"), key("testOnlyAction")],
  "review-expired": [key("expired"), key("reviewAgain")],
};

/** A return label purchase as the shared steps take it, from what its confirmation kept. */
export function returnLabelPackage(operation: PostageOperationAuthority): ReturnLabelPackage {
  const intent = operation.request_json as ReturnLabelIntent;
  const { recordId, externalOrderReference } = intent;
  return {
    recordId,
    externalOrderReference,
    tenantId: operation.tenant_id,
    version: 0,
    mailpiece: "parcel",
    service: returnLabelService,
    amountCents: intent.amountCents,
    currency: intent.currency,
    parcelReasons: [],
    signature: false,
    orders: [{ recordId, externalOrderReference, version: 0 }],
  };
}

/** Who a return label's cost is recorded under: the seller's request that confirmed it. */
export function returnLabelPayer(operation: PostageOperationAuthority): Payer {
  const { requestedBy } = operation.request_json as ReturnLabelIntent;
  return {
    accountId: operation.seller_account_id,
    context: {
      tenantId: requestedBy.tenantId,
      audit: { performedByUserId: requestedBy.userId, forAccountId: operation.seller_account_id },
    } as EventStoreContext,
  };
}

/**
 * Return labels for sales-channel orders: from the buyer back to where the order shipped from, paid
 * from the seller's wallet. The seller reviews one price for one order and confirms it. A
 * confirmation sent again is the same purchase, and of several made at once one buys. The purchase
 * is never a package of the order, so it is never packed, marked shipped or sent to a marketplace.
 *
 * The buyer's address is the one the seller enters. A marketplace gives a buyer's address only while
 * the order waits to ship, so by now none can be read. It goes to the postage provider with the
 * review and the purchase, and is not stored here: the purchase keeps only a hash of it.
 */
export function createReturnLabels(deps: Deps) {
  const { operations, returns, funding, now, shared } = deps;
  const mode = () => deps.provider?.providerMode ?? "test";

  async function read(access: ReturnAccess, recordId: string) {
    const [entry] = await deps.entries(access, [recordId]);
    if (!entry) return null;
    const purchases = await returns.list({
      tenantId: entry.tenantId,
      sellerAccountId: access.accountId,
      recordId,
      providerMode: mode(),
    });
    const bought = purchases.filter((purchase) => purchase.status === "effect-applied");
    const voids = new Map(
      (bought.length
        ? await operations.byDigests({
            tenantId: entry.tenantId,
            sellerAccountId: access.accountId,
            keyDigests: bought.map((purchase) => channelLabelVoidDigest(purchase.operation_id)),
          })
        : []
      ).map((operation) => [operation.key_digest, operation]),
    );
    const at = now();
    const labels = purchases.map((purchase) => {
      const asked = voids.get(channelLabelVoidDigest(purchase.operation_id));
      return { purchase, asked, state: returnLabelState(purchase, asked, at) };
    });
    // Where it goes back to: every line of the order shipped from there, at its address now.
    const locate = deps.shipFrom();
    const locations = [...new Set(entry.record.lines.map((line) => line.storageLocationId))];
    const addresses = await Promise.all(
      locations.map(async (id) =>
        locate
          ? ((await locate(id, access.accountId))?.ship_from_address ?? null)
          : (entry.record.origins.find((origin) => origin.storageLocationId === id)?.shipFrom ?? null),
      ),
    );
    const first = addresses[0];
    const to =
      first && shared.complete(first) && addresses.every((each) => JSON.stringify(each) === JSON.stringify(first))
        ? first
        : null;
    // In test mode an order never ships, so its test label is enough to try a return with.
    const left = entry.dispatched === true || (mode() === "test" && (await deps.labeled(access.accountId, recordId)));
    const states = labels.map((label) => label.state);
    const planned = entry.record.packagePlan.packages;
    const block: ReturnLabelBlock | null = !left
      ? "not-shipped"
      : states.some((state) => state === "buying" || state === "checking")
        ? "busy"
        : states.includes("voiding")
          ? "voiding"
          : states.some((state) => !returnLabelGone(state))
            ? "exists"
            : planned.length !== 1
              ? "package"
              : to
                ? null
                : "ship-from";
    return { entry, labels, to, block, basis: returnLabelBasis(purchases.map((purchase) => purchase.operation_id)) };
  }
  type Order = NonNullable<Awaited<ReturnType<typeof read>>>;

  const said = (record: ChannelRecordEntry["record"], [reason, nextAction]: readonly [string, string]) => ({
    reason: t(reason, shared.words(record)),
    nextAction: t(nextAction, shared.words(record)),
  });

  function view({ entry, labels, to, block }: Order, closed?: PostageOperationAuthority | null): ChannelReturnLabels {
    const { record } = entry;
    return {
      recordId: record.channelFulfillmentRecordId,
      externalOrderReference: record.externalOrderReference,
      providerKey: record.providerKey,
      labels: labels.map(({ purchase, state }): ReturnLabel => {
        const intent = purchase.request_json as ReturnLabelIntent;
        const label =
          purchase.status === "effect-applied" ? (purchase.provider_result_json as BoughtPostageLabel | null) : null;
        const note = noteText[state];
        const usable = state === "bought" || state === "refused";
        return {
          id: purchase.operation_id,
          state,
          amountCents: label?.postageAmountCents ?? intent.amountCents,
          currency: intent.currency,
          confirmedAt: new Date(purchase.created_at).toISOString(),
          ...(label?.trackingIdentifier ? { trackingNumber: label.trackingIdentifier } : {}),
          ...(label?.labelDocumentUrl && usable ? { labelUrl: label.labelDocumentUrl } : {}),
          ...(purchase.provider_mode === "production" ? {} : { testLabel: true as const }),
          ...(state === "checking" ? { canCheck: true as const } : {}),
          ...((state === "bought" || state === "voiding") && shared.refunds(purchase)
            ? { canVoid: true as const }
            : {}),
          ...(note ? { note: t(note) } : {}),
        };
      }),
      to: to && shared.printed(to),
      canReview: !block,
      ...(block ? { blocked: { code: block, ...said(record, blockText[block]) } } : {}),
      ...(closed?.status === "failed-safe" || (closed?.status === "reserved" && closed.closed_reason)
        ? {
            notBought: said(
              record,
              notBoughtText[closed.closed_reason ?? ""] ?? [key("notPurchased"), key("reviewAgain")],
            ),
          }
        : {}),
    };
  }

  /** The order as it stands now, and what came of one purchase of it. */
  async function shown(access: ReturnAccess, recordId: string, keyDigest?: string) {
    const order = await read(access, recordId);
    if (!order) return { error: "selection_unavailable" } as const;
    const [purchase] = keyDigest
      ? await operations.byDigests({
          tenantId: order.entry.tenantId,
          sellerAccountId: access.accountId,
          keyDigests: [keyDigest],
        })
      : [];
    return view(order, purchase);
  }

  /** Buys a confirmed return label on the one shipment its purchase makes, or continues that. */
  async function purchase(operation: PostageOperationAuthority, request: QuoteUspsLabelRequest, payer: Payer) {
    const provider = deps.provider;
    if (operation.status !== "reserved" || !provider?.createUspsShipment || !provider.buyUspsShipment) return;
    const claim = await operations.claimReserved(operation);
    // Another request has it, or it moved on.
    if (!claim) return;
    const pkg = returnLabelPackage(claim);
    const close = (closedReason: string) => shared.closeUnbought(claim, pkg, payer, closedReason);
    if (claim.closed_reason) return close(claim.closed_reason);
    if (now().getTime() - new Date(claim.created_at).getTime() > deps.startWithinMs) return close("review-expired");
    const funds = shared.hold(payer, claim.operation_id, pkg);
    const funded = await funding.reserve(funds).catch(() => "unavailable" as const);
    if (funded !== "held") return close(funded === "insufficient" ? "funding-insufficient" : "funding-unavailable");
    // The wallet may have answered after this claim lapsed. A purchase closed meanwhile gave back a
    // hold that was not there yet, so this one is given back here.
    if (!(await operations.transition({ claim, from: "reserved", to: "reserved" }))) {
      const [after] = await operations.byDigests({
        tenantId: claim.tenant_id,
        sellerAccountId: payer.accountId,
        keyDigests: [claim.key_digest],
      });
      if (after?.closed_reason && (after.status === "reserved" || after.status === "failed-safe"))
        await funding.release(funds).catch(() => {});
      return;
    }
    let shipmentId = claim.provider_shipment_id;
    if (!shipmentId) {
      // Creating a shipment buys nothing, so a failure here is a purchase that did not happen.
      const created = await provider
        .createUspsShipment({ ...request, idempotencyKey: claim.provider_idempotency_key! })
        .catch((error: unknown) => shared.refusedBeforeBuying(error) ?? "provider-not-purchased");
      if (typeof created === "string") return close(created);
      // Recorded before anything is bought: every later request buys this same shipment, which the
      // provider sells once, and never makes another.
      shipmentId = created.providerShipmentId;
      if (!(await operations.transition({ claim, from: "reserved", to: "reserved", providerShipmentId: shipmentId })))
        return;
    }
    if (!(await operations.transition({ claim, from: "reserved", to: "invoking", providerInvoked: true }))) return;
    let label: BoughtPostageLabel;
    try {
      label = await sell(provider, shipmentId, pkg);
    } catch (error) {
      const refused = shared.refusedBeforeBuying(error);
      if (refused) {
        // The claim may have lapsed while the provider answered. The refusal still closes it then,
        // unless another request has claimed it since.
        await operations.expireInvoking(claim.operation_id, claim.tenant_id);
        const lapsed = await operations.claimAmbiguous(claim);
        await shared.closeUnbought(lapsed ?? claim, pkg, payer, refused, lapsed ? "ambiguous" : "invoking");
        return;
      }
      // It may have been bought, or may still be: the hold and the purchase stay until it is checked.
      const unknown = await operations.transition({
        claim,
        from: "invoking",
        to: "ambiguous",
        providerInvoked: true,
        closedReason: "invocation-outcome-unknown",
      });
      if (unknown) await operations.release(claim);
      return;
    }
    await shared.recordBought(claim, "invoking", label, pkg, payer);
  }

  async function sell(provider: PostageLabelProvider, providerShipmentId: string, pkg: ReturnLabelPackage) {
    return shared.labelOf(
      providerShipmentId,
      await provider.buyUspsShipment!({
        providerShipmentId,
        serviceLevel: pkg.service,
        insuranceAmount: null,
        maxPostage: { amountCents: pkg.amountCents, currency: pkg.currency },
      }),
    );
  }

  return {
    /** An order's return labels, and whether another can be reviewed. */
    read: (access: ReturnAccess, recordId: string) => shown(access, recordId),

    /** The seller's shipped orders with this number, so a return can be started from it alone. */
    async find(access: ReturnAccess, externalOrderReference: string): Promise<readonly ShippedChannelOrder[]> {
      const ids = await returns.shipped({ sellerAccountId: access.accountId, externalOrderReference });
      const found = new Map(
        (ids.length ? await deps.entries(access, ids) : []).map(({ record }) => [
          record.channelFulfillmentRecordId,
          record,
        ]),
      );
      return ids.flatMap((id) => {
        const record = found.get(id);
        return record
          ? [{ recordId: id, externalOrderReference: record.externalOrderReference, providerKey: record.providerKey }]
          : [];
      });
    },

    /** Prices one return label from the address the seller entered. It buys and stores nothing. */
    async review(
      access: ReturnAccess,
      input: Readonly<{ recordId: string; from: CorrectedShipTo }>,
    ): Promise<
      | ReturnLabelReview
      | Readonly<{ error: "selection_unavailable" | "rates_unavailable" }>
      | Readonly<{ error: "return_blocked"; returns: ChannelReturnLabels }>
    > {
      const order = await read(access, input.recordId);
      if (!order) return { error: "selection_unavailable" };
      const { entry, to, block, basis } = order;
      const request = to && returnLabelRequest(entry.record, input.from, to);
      if (block || !to || !request) {
        const why = block ?? (to ? "package" : "ship-from");
        return { error: "return_blocked", returns: view({ ...order, block: why }) };
      }
      const provider = deps.provider;
      if (!provider?.quoteUspsLabel || !provider.createUspsShipment || !provider.buyUspsShipment)
        return { error: "rates_unavailable" };
      const [quote, source] = await Promise.all([
        provider
          .quoteUspsLabel(request)
          .catch((error: unknown) => (error instanceof PostageLiveModeError ? error : null)),
        funding.source(access.accountId),
      ]);
      const live = quote instanceof PostageLiveModeError;
      const rate = live ? null : quote;
      const priced =
        rate?.postageCurrency === "USD" &&
        Number.isSafeInteger(rate.postageAmountCents) &&
        rate.postageAmountCents >= 0;
      if (!priced && !live) return { error: "rates_unavailable" };
      const amountCents = priced ? rate.postageAmountCents : 0;
      const { record } = entry;
      const short = source.kind === "wallet" && source.availableCents < amountCents;
      const blocker = live
        ? ({ code: "test-only", ...said(record, notBoughtText["test-only"]!) } as const)
        : source.kind === "unavailable"
          ? ({ code: "funding-unavailable", ...said(record, [key("fundingOff"), key("fundingOffAction")]) } as const)
          : short
            ? ({ code: "funding-insufficient", ...said(record, [key("fundingShort"), key("addFunds")]) } as const)
            : undefined;
      return {
        recordId: input.recordId,
        externalOrderReference: record.externalOrderReference,
        providerKey: record.providerKey,
        digest: returnLabelDigest({
          recordId: input.recordId,
          inputs: shipmentInputs(request),
          amountCents,
          currency: "USD",
          basis,
        }),
        from: shared.printed(input.from),
        to: shared.printed(to),
        service: returnLabelService,
        weightOunces: request.package.weightOunces,
        amountCents,
        currency: "USD",
        funding:
          source.kind === "wallet"
            ? {
                kind: "wallet",
                availableCents: source.availableCents,
                balanceAfterCents: source.availableCents - amountCents,
                ...(short ? { shortfallCents: amountCents - source.availableCents } : {}),
              }
            : { kind: source.kind },
        canBuy: !blocker,
        ...(blocker ? { blocker } : {}),
        notes: ["notePays", "noteTracking", "noteSend", "noteInsurance"].map((name) =>
          t(key(name), shared.words(record)),
        ),
      };
    },

    /**
     * Buys one reviewed return label. `attempt` names the confirmation: sent again, it continues or
     * answers with the same purchase, whatever became of it, and never makes another. A
     * confirmation of anything but what was reviewed buys nothing.
     */
    async buy(
      access: ReturnAccess,
      context: EventStoreContext,
      input: Readonly<{
        recordId: string;
        attempt: string;
        digest: string;
        amountCents: number;
        from: CorrectedShipTo;
      }>,
    ): Promise<
      | ChannelReturnLabels
      | Readonly<{ error: "selection_unavailable" | "rates_unavailable" | "cannot_buy" }>
      | Readonly<{ error: "return_blocked"; returns: ChannelReturnLabels }>
    > {
      const { recordId, attempt, amountCents } = input;
      const order = await read(access, recordId);
      if (!order) return { error: "selection_unavailable" };
      const { entry, to, block, basis } = order;
      const payer: Payer = { accountId: access.accountId, context };
      const request = to && returnLabelRequest(entry.record, input.from, to);
      const inputs = request && shipmentInputs(request);
      const keyDigest = returnLabelKey(access.accountId, attempt);
      const ledger = { tenantId: entry.tenantId, sellerAccountId: access.accountId };
      const [existing] = await operations.byDigests({ ...ledger, keyDigests: [keyDigest] });
      if (existing) {
        const intent = existing.request_json as ReturnLabelIntent;
        if (existing.operation_kind !== returnLabelKind || existing.subject_id !== recordId)
          return { error: "selection_unavailable" };
        if (existing.status === "provider-succeeded")
          await shared.finishBought(existing, returnLabelPackage(existing), payer);
        else if (request && intent.inputs === inputs && intent.amountCents === amountCents)
          await purchase(existing, request, payer);
        return shown(access, recordId, keyDigest);
      }
      if (block) return { error: "return_blocked", returns: view(order) };
      const reviewed = inputs && returnLabelDigest({ recordId, inputs, amountCents, currency: "USD", basis });
      if (!request || !inputs || reviewed !== input.digest) return { error: "cannot_buy" };
      const provider = deps.provider;
      if (!provider?.createUspsShipment || !provider.buyUspsShipment) return { error: "rates_unavailable" };
      const intent: ReturnLabelIntent = {
        recordId,
        externalOrderReference: entry.record.externalOrderReference,
        serviceLevel: returnLabelService,
        amountCents,
        currency: "USD",
        inputs,
        requestedBy: { tenantId: context.tenantId, userId: context.audit.performedByUserId },
      };
      const reservation = await operations.reserve({
        ...ledger,
        subjectKind: "channel-fulfillment-record",
        subjectId: recordId,
        keyDigest,
        requestHash: input.digest,
        targetKey: returnLabelTarget(recordId, provider.providerMode, basis),
        operationKind: returnLabelKind,
        providerName: provider.providerName,
        providerMode: provider.providerMode,
        request: intent,
        now: now().toISOString(),
      });
      // Another confirmation of this order holds the target: nothing is bought from this one.
      if (!reservation.targetConflict) await purchase(reservation.operation, request, payer);
      return shown(access, recordId, keyDigest);
    },

    /**
     * Finds out how a purchase that stopped part-way ended, and finishes it. A bought label is
     * charged once. One that never started, or began to close, is closed. One of unknown outcome is
     * looked for on its one shipment, and only when there is none is that same shipment bought again,
     * which the provider never does twice.
     */
    async check(access: ReturnAccess, recordId: string, id: string) {
      const order = await read(access, recordId);
      const found = order?.labels.find((label) => label.purchase.operation_id === id);
      if (!order || !found) return { error: "selection_unavailable" } as const;
      let operation = found.purchase;
      if (found.state !== "checking") return view(order);
      const pkg = returnLabelPackage(operation);
      const payer = returnLabelPayer(operation);
      if (operation.status === "invoking")
        operation = (await operations.expireInvoking(operation.operation_id, operation.tenant_id)) ?? operation;
      if (operation.status === "provider-succeeded") await shared.finishBought(operation, pkg, payer);
      else if (operation.status === "reserved") {
        const claim = await operations.claimReserved(operation);
        if (claim) await shared.closeUnbought(claim, pkg, payer, claim.closed_reason ?? "seller-dropped");
      } else if (operation.status === "ambiguous") {
        const provider = deps.provider;
        const shipmentId = operation.provider_shipment_id;
        const claim =
          shipmentId && provider?.retrieveUspsShipment && provider.buyUspsShipment
            ? await operations.claimAmbiguous(operation)
            : null;
        if (claim) {
          const again = async () => {
            if (await shared.settleFound(claim, shipmentId!, pkg, payer)) return true;
            // Its money must still be held. A hold that ended is placed again if the wallet covers it.
            if ((await funding.reserve(shared.hold(payer, claim.operation_id, pkg))) !== "held") return false;
            const label = await sell(provider!, shipmentId!, pkg);
            await shared.recordBought(claim, "ambiguous", label, pkg, payer);
            return true;
          };
          // Still unknown: the next check can try again straight away.
          if (!(await again().catch(() => false))) await operations.release(claim);
        }
      }
      return shown(access, recordId, operation.key_digest);
    },

    /**
     * Gives a return label back to the carrier. Its postage returns to the wallet once the carrier
     * refunds it. Asking again continues the same void: a label has one.
     */
    async void(access: ReturnAccess, context: EventStoreContext, recordId: string, id: string) {
      const order = await read(access, recordId);
      const found = order?.labels.find((label) => label.purchase.operation_id === id);
      if (!order || !found) return { error: "selection_unavailable" } as const;
      const { purchase: bought, state } = found;
      if ((state !== "bought" && state !== "voiding") || !bought.provider_shipment_id || !shared.refunds(bought))
        return { error: "not_voidable" } as const;
      const request: ChannelLabelVoidRequest = {
        // It belongs to no batch. Whatever follows voids needs a name here that no batch has.
        batch: `return:${bought.operation_id}`,
        purchaseOperationId: bought.operation_id,
        providerShipmentId: bought.provider_shipment_id,
        recordIds: [recordId],
        orderReferences: [order.entry.record.externalOrderReference],
        requestedBy: { tenantId: context.tenantId, userId: context.audit.performedByUserId },
      };
      const operation = await returns.startVoid({ tenantId: bought.tenant_id, request, now: now().toISOString() });
      if (!operation) return { error: "not_voidable" } as const;
      // The request is recorded: without an answer now, the page says so and the worker asks again.
      await shared.settleVoid(operation).catch(() => {});
      return shown(access, recordId);
    },
  };
}
