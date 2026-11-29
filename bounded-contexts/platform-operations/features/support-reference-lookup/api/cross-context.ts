import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type {
  SupportReferenceLookupCrossContextPort,
  SupportReferenceLookupResult,
  SupportReferenceLookupSource,
} from "./contracts";
import { t } from "./localization/translator";

type Lookup<Result> = (db: PgQueryable, input: string) => Promise<Result | null>;
type IdentifiedLookups<Row> = Readonly<{ lookupByReference: Lookup<Row>; lookupById: Lookup<Row> }>;
type DisplayReferenceFields<Id extends string> = Readonly<Record<Id | "display_reference" | "status", string>>;
type CheckoutReferenceFields = Readonly<{
  type: "buy-checkout-session" | "sell-list-confirmation";
  supportReference: string;
  state: string;
}>;

type OwnerLookups = Readonly<{
  ordering: IdentifiedLookups<DisplayReferenceFields<"order_id">> & { db: PgQueryable | undefined };
  fulfillment: IdentifiedLookups<DisplayReferenceFields<"shipment_id">> & { db: PgQueryable | undefined };
  settlement: Readonly<{
    db: PgQueryable | undefined;
    payouts: IdentifiedLookups<DisplayReferenceFields<"payout_id">>;
    walletAdjustments: IdentifiedLookups<DisplayReferenceFields<"adjustment_id">>;
  }>;
  checkout: Readonly<{ db: PgQueryable | undefined; lookupByReference: Lookup<CheckoutReferenceFields> }>;
}>;

export function createSupportReferenceLookupCrossContext({
  ordering,
  fulfillment,
  settlement,
  checkout,
}: OwnerLookups): SupportReferenceLookupCrossContextPort | undefined {
  const sources: SupportReferenceLookupSource[] = [];

  const orderDb = ordering.db;
  if (orderDb) {
    sources.push({
      contextName: "ordering",
      lookupByReference: async (reference) =>
        adaptOrderingSupportLookup(await ordering.lookupByReference(orderDb, reference)),
      lookupById: async (id) => adaptOrderingSupportLookup(await ordering.lookupById(orderDb, id)),
    });
  }

  const shipmentDb = fulfillment.db;
  if (shipmentDb) {
    sources.push({
      contextName: "fulfillment",
      lookupByReference: async (reference) =>
        adaptFulfillmentSupportLookup(await fulfillment.lookupByReference(shipmentDb, reference)),
      lookupById: async (id) => adaptFulfillmentSupportLookup(await fulfillment.lookupById(shipmentDb, id)),
    });
  }

  const settlementDb = settlement.db;
  if (settlementDb) {
    sources.push({
      contextName: "settlement",
      lookupByReference: async (reference) => {
        const upperReference = reference.toUpperCase();
        return upperReference.startsWith("WAD-")
          ? adaptSettlementWalletAdjustmentSupportLookup(
              await settlement.walletAdjustments.lookupByReference(settlementDb, upperReference),
            )
          : adaptSettlementSupportLookup(await settlement.payouts.lookupByReference(settlementDb, reference));
      },
      lookupById: async (id) =>
        id.toLowerCase().startsWith("wad_")
          ? adaptSettlementWalletAdjustmentSupportLookup(
              await settlement.walletAdjustments.lookupById(settlementDb, id),
            )
          : adaptSettlementSupportLookup(await settlement.payouts.lookupById(settlementDb, id)),
    });
  }

  const checkoutDb = checkout.db;
  if (checkoutDb) {
    sources.push({
      contextName: "checkout",
      lookupByReference: async (reference) =>
        adaptCheckoutSupportLookup(await checkout.lookupByReference(checkoutDb, reference)),
    });
  }

  return sources.length > 0 ? { sources } : undefined;
}

function adaptOrderingSupportLookup(
  row: DisplayReferenceFields<"order_id"> | null,
): SupportReferenceLookupResult | null {
  if (!row) {
    return null;
  }

  return {
    contextName: "ordering",
    entityType: "order",
    displayReference: row.display_reference || null,
    status: row.status,
    summary: t("support.features.supportReferenceLookup.api.summary.order", {
      reference: row.display_reference || row.order_id,
    }),
    adminHref: null,
  };
}

function adaptFulfillmentSupportLookup(
  row: DisplayReferenceFields<"shipment_id"> | null,
): SupportReferenceLookupResult | null {
  if (!row) {
    return null;
  }

  return {
    contextName: "fulfillment",
    entityType: "shipment",
    displayReference: row.display_reference || null,
    status: row.status,
    summary: t("support.features.supportReferenceLookup.api.summary.shipment", {
      reference: row.display_reference || row.shipment_id,
    }),
    adminHref: null,
  };
}

function adaptSettlementSupportLookup(
  row: DisplayReferenceFields<"payout_id"> | null,
): SupportReferenceLookupResult | null {
  if (!row) {
    return null;
  }

  return {
    contextName: "settlement",
    entityType: "payout",
    displayReference: row.display_reference || null,
    status: row.status,
    summary: t("support.features.supportReferenceLookup.api.summary.payout", {
      reference: row.display_reference || row.payout_id,
    }),
    adminHref: null,
  };
}

function adaptSettlementWalletAdjustmentSupportLookup(
  row: DisplayReferenceFields<"adjustment_id"> | null,
): SupportReferenceLookupResult | null {
  if (!row) {
    return null;
  }

  return {
    contextName: "settlement",
    entityType: "wallet-adjustment",
    displayReference: row.display_reference || null,
    status: row.status,
    summary: t("support.features.supportReferenceLookup.api.summary.walletAdjustment", {
      reference: row.display_reference || row.adjustment_id,
    }),
    adminHref: null,
  };
}

function adaptCheckoutSupportLookup(result: CheckoutReferenceFields | null): SupportReferenceLookupResult | null {
  if (!result) {
    return null;
  }

  return {
    contextName: "checkout",
    entityType: result.type,
    displayReference: result.supportReference,
    status: result.state,
    summary:
      result.type === "buy-checkout-session"
        ? t("support.features.supportReferenceLookup.api.summary.checkoutSession", {
            reference: result.supportReference,
          })
        : t("support.features.supportReferenceLookup.api.summary.sellListConfirmation", {
            reference: result.supportReference,
          }),
    adminHref: null,
  };
}
