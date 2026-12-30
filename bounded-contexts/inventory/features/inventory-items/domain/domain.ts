import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import type {
  InventoryAdjustmentReason,
  InventoryAdjustmentSourceRef,
  InventoryProducerAdjustmentReason,
  AcquisitionOccurrence,
  InventoryChannelSaleSource,
  InventoryItemCreatedPayload,
  InventoryReceiptFact,
  InventoryItemOfflineSaleRecordedPayload,
  InventoryItemStockAuthorityClaimedPayload,
  InventoryOfflineSaleChannel,
} from "@chase-sets/event-core/public-event-payloads";
import { inventoryOfflineSaleChannels } from "@chase-sets/event-core/public-event-payloads";
import { moneyToCents, normalizeMoneyAmount } from "@chase-sets/primitives/money";
import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import type { AccountId, CatalogItemId, InventoryItemId } from "@chase-sets/primitives/typed-ids";
import type { JsonObject } from "@chase-sets/primitives/json";
import { acquisitionDateRefusal } from "./acquisition-date";
import { receiptFact, type ReceiptCost } from "./receipt-cost";
import type { InventorySelectedOptionEntry } from "../integrations/catalog/versioning";
import {
  assert,
  assertNever,
  ensureInteger,
  ensurePositiveInteger,
  ensureRecordableStock,
  ensureStockChangeReason,
  InsufficientStockError,
  normalizeLabel,
} from "../../../support/runtime-support/common";

export type InventoryItemState = Readonly<{
  id: InventoryItemId | null;
  accountId: AccountId | null;
  catalogItemId: CatalogItemId | null;
  productId: ProductKey | null;
  selectedOptions: readonly InventorySelectedOptionEntry[];
  gradedCard: GradedCardDetails | null;
  storageLocationId: string | null;
  totalQuantity: number;
  acquisitionCostAmount: string | null;
  acquisitionCostCurrencyCode: string | null;
}>;

export type GradedCardPopulation = Readonly<{
  populationAtGrade: number | null;
  populationHigher: number | null;
  source: string | null;
  asOf: string | null;
}>;

export type GradedCardDetails = Readonly<{
  gradingCompany: string;
  grade: string;
  certificationNumber: string | null;
  population: GradedCardPopulation | null;
  conditionDescriptors: string[];
}>;

export const initialInventoryItemState: InventoryItemState = {
  id: null,
  accountId: null,
  catalogItemId: null,
  productId: null,
  selectedOptions: [],
  gradedCard: null,
  storageLocationId: null,
  totalQuantity: 0,
  acquisitionCostAmount: null,
  acquisitionCostCurrencyCode: null,
};

export type CreateInventoryItemCommand = Readonly<{
  type: "CreateInventoryItem";
  itemId: InventoryItemId;
  accountId: AccountId;
  catalogItemId: CatalogItemId;
  productId: ProductKey;
  selectedOptions?: readonly InventorySelectedOptionEntry[];
  gradedCard?: GradedCardDetails | null;
  storageLocationId: string;
  totalQuantity: number;
  acquisitionCostAmount?: string | null;
  acquisitionCostCurrencyCode?: string | null;
  receiptCost?: ReceiptCost;
  acquisitionOccurrence: AcquisitionOccurrence;
  commandOccurredAt: string;
}>;

export type AdjustInventoryItemQuantityCommand = Readonly<{
  type: "AdjustInventoryItemQuantity";
  requestIdempotencyKey?: string;
  quantityDelta: number;
  heldQuantity: number;
  reason: string;
  reasonCode?: InventoryAdjustmentReason;
  note?: string | null;
  sourceRef?: InventoryAdjustmentSourceRef;
  acquisitionOccurrence?: AcquisitionOccurrence;
  receiptCost?: ReceiptCost;
  commandOccurredAt?: string;
}>;

export type RecordOfflineSaleCommand = Readonly<{
  type: "RecordOfflineSale";
  requestIdempotencyKey?: string;
  quantity: number;
  heldQuantity: number;
  salePriceAmount?: string | null;
  channel: InventoryOfflineSaleChannel;
  note?: string | null;
  recordedAt: string;
}>;

export type RecordExternalChannelSaleAdjustmentCommand = Readonly<{
  type: "RecordExternalChannelSaleAdjustment";
  quantity: number;
  heldQuantity: number;
  channelSale?: InventoryChannelSaleSource;
}>;

export type ClaimInventoryStockAuthorityCommand = Readonly<{
  type: "ClaimInventoryStockAuthority";
  authorityRef: string;
  operation: "hold-placement" | "stock-reduction";
  quantity: number;
}>;

export type InventoryItemCommand =
  | CreateInventoryItemCommand
  | AdjustInventoryItemQuantityCommand
  | RecordOfflineSaleCommand
  | RecordExternalChannelSaleAdjustmentCommand
  | ClaimInventoryStockAuthorityCommand;

export type InventoryItemCreatedEvent = DomainEvent<
  "inventory.item.created",
  InventoryItemCreatedPayload &
    Readonly<{
      itemId: InventoryItemId;
      accountId: AccountId;
      catalogItemId: CatalogItemId;
      productId: ProductKey;
      selectedOptions: InventorySelectedOptionEntry[];
      gradedCard: GradedCardDetails | null;
      storageLocationId: string;
      csatOutcomeFact?: JsonObject;
    }>
>;

export type InventoryItemAdjustedEvent = DomainEvent<
  "inventory.item.adjusted",
  Readonly<{
    itemId: InventoryItemId;
    quantityDelta: number;
    reason: string;
    reasonCode?: InventoryAdjustmentReason | InventoryProducerAdjustmentReason;
    note?: string | null;
    sourceRef?: InventoryAdjustmentSourceRef;
    acquisitionOccurrence?: AcquisitionOccurrence;
    receipt?: InventoryReceiptFact;
    csatOutcomeFact?: JsonObject;
    requestIdempotencyKey?: string;
  }>
>;

export type InventoryItemStockAuthorityClaimedEvent = DomainEvent<
  "inventory.item.stock-authority-claimed",
  InventoryItemStockAuthorityClaimedPayload
>;

export type InventoryItemOfflineSaleRecordedEvent = DomainEvent<
  "inventory.item.offline-sale-recorded",
  InventoryItemOfflineSaleRecordedPayload
>;

export type InventoryItemEvent =
  | InventoryItemCreatedEvent
  | InventoryItemAdjustedEvent
  | InventoryItemOfflineSaleRecordedEvent
  | InventoryItemStockAuthorityClaimedEvent;

export const decideInventoryItem: AggregateDecider<InventoryItemState, InventoryItemCommand, InventoryItemEvent> = (
  state,
  command,
) => {
  switch (command.type) {
    case "CreateInventoryItem":
      assert(state.id === null, "Inventory item has already been created.");
      ensurePositiveInteger(command.totalQuantity, "Inventory items require a positive total quantity.");
      ensureRecordableStock(command.totalQuantity);
      const createAcquisitionOccurrence = normalizeAcquisitionOccurrence(
        command.acquisitionOccurrence,
        command.commandOccurredAt,
      );
      const acquisitionCost = normalizeAcquisitionCost(
        command.acquisitionCostAmount,
        command.acquisitionCostCurrencyCode,
      );
      const createReceipt = receiptFact(
        command.totalQuantity,
        command.receiptCost ??
          (acquisitionCost.amount !== null && acquisitionCost.currencyCode !== null
            ? { kind: "actual", unitAmount: acquisitionCost.amount, currencyCode: acquisitionCost.currencyCode }
            : undefined),
      );
      // The dearest copies come first in a receipt that is not negative.
      assert(
        acquisitionCost.amount === null ||
          (createReceipt.currencyCode === acquisitionCost.currencyCode &&
            createReceipt.allocation[0]?.unitCents === String(moneyToCents(acquisitionCost.amount))),
        "An item's cost beside a receipt cost must be what its dearest copy cost.",
      );
      return [
        {
          type: "inventory.item.created",
          data: {
            itemId: command.itemId,
            accountId: command.accountId,
            catalogItemId: normalizeLabel(command.catalogItemId) as CatalogItemId,
            productId: command.productId,
            selectedOptions: (command.selectedOptions ?? []).map((entry) => ({
              dimensionId: normalizeLabel(entry.dimensionId),
              optionId: normalizeLabel(entry.optionId),
            })),
            gradedCard: normalizeGradedCardDetails(command.gradedCard ?? null),
            storageLocationId: normalizeLabel(command.storageLocationId),
            totalQuantity: command.totalQuantity,
            acquisitionCostAmount: acquisitionCost.amount,
            acquisitionCostCurrencyCode: acquisitionCost.currencyCode,
            acquisitionOccurrence: createAcquisitionOccurrence,
            receipt: createReceipt,
          },
        },
      ];
    case "AdjustInventoryItemQuantity":
      requireCreatedInventoryItem(state);
      ensureInteger(command.quantityDelta, "Inventory adjustments must use a whole-number quantity delta.");
      ensureInteger(command.heldQuantity, "Inventory adjustments require a whole-number held quantity.");
      assert(command.heldQuantity >= 0, "Inventory held quantity cannot be negative.");
      assert(command.quantityDelta !== 0, "Quantity adjustments must change inventory.");
      assert(command.quantityDelta > 0 || command.receiptCost === undefined, "Only receipts can carry a cost.");
      assert(
        command.reasonCode !== "sold-external-channel",
        "External channel sale adjustments require the Inventory-owned external sale command.",
      );
      if (state.totalQuantity + command.quantityDelta < 0) {
        throw new InsufficientStockError(
          "Inventory quantity cannot fall below zero.",
          "below-zero",
          command.heldQuantity,
        );
      }
      if (state.totalQuantity + command.quantityDelta < command.heldQuantity) {
        throw new InsufficientStockError(
          `${command.heldQuantity} units are committed to open orders.`,
          "held",
          command.heldQuantity,
        );
      }
      // An item already above the limit can still be brought down.
      if (command.quantityDelta > 0) ensureRecordableStock(state.totalQuantity + command.quantityDelta);
      const adjustmentAcquisitionOccurrence =
        command.quantityDelta > 0
          ? normalizeAcquisitionOccurrence(command.acquisitionOccurrence, command.commandOccurredAt)
          : undefined;
      assert(
        command.quantityDelta > 0 || command.acquisitionOccurrence === undefined,
        "Stock reductions cannot claim an acquisition occurrence.",
      );
      return [
        {
          type: "inventory.item.adjusted",
          data: {
            itemId: state.id!,
            quantityDelta: command.quantityDelta,
            reason: ensureStockChangeReason(command.reason, command),
            ...(command.reasonCode !== undefined ? { reasonCode: command.reasonCode } : {}),
            ...(command.note !== undefined ? { note: normalizeOptionalText(command.note) } : {}),
            sourceRef: command.sourceRef ?? null,
            ...(adjustmentAcquisitionOccurrence ? { acquisitionOccurrence: adjustmentAcquisitionOccurrence } : {}),
            ...(command.quantityDelta > 0 ? { receipt: receiptFact(command.quantityDelta, command.receiptCost) } : {}),
            ...(command.requestIdempotencyKey !== undefined
              ? { requestIdempotencyKey: command.requestIdempotencyKey }
              : {}),
          },
        },
      ];
    case "RecordExternalChannelSaleAdjustment":
      requireCreatedInventoryItem(state);
      ensurePositiveInteger(command.quantity, "External channel sales require a positive applied quantity.");
      ensureInteger(command.heldQuantity, "External channel sales require a whole-number held quantity.");
      assert(command.heldQuantity >= 0, "Inventory held quantity cannot be negative.");
      assert(state.totalQuantity - command.quantity >= 0, "Inventory quantity cannot fall below zero.");
      assert(
        state.totalQuantity - command.quantity >= command.heldQuantity,
        `${command.heldQuantity} units are committed to open orders.`,
      );
      return [
        {
          type: "inventory.item.adjusted",
          data: {
            itemId: state.id!,
            quantityDelta: -command.quantity,
            reason: "External channel sale",
            reasonCode: "sold-external-channel",
            sourceRef: null,
            ...(command.channelSale ? { channelSale: command.channelSale } : {}),
          },
        },
      ];
    case "RecordOfflineSale": {
      requireCreatedInventoryItem(state);
      ensurePositiveInteger(command.quantity, "Offline sales require a positive whole-number quantity.");
      ensureInteger(command.heldQuantity, "Offline sales require a whole-number held quantity.");
      assert(command.heldQuantity >= 0, "Inventory held quantity cannot be negative.");
      assert(state.totalQuantity - command.quantity >= 0, "Inventory quantity cannot fall below zero.");
      assert(
        state.totalQuantity - command.quantity >= command.heldQuantity,
        `${command.heldQuantity} units are committed to open orders.`,
      );
      assert(inventoryOfflineSaleChannels.includes(command.channel), "Offline sales require a supported channel.");
      const salePriceAmount =
        command.salePriceAmount === undefined || command.salePriceAmount === null
          ? null
          : normalizeMoneyAmount(command.salePriceAmount);
      const recordedAt = new Date(command.recordedAt);
      assert(!Number.isNaN(recordedAt.getTime()), "Offline sales require a valid server-recorded time.");

      return [
        {
          type: "inventory.item.adjusted",
          data: {
            itemId: state.id!,
            quantityDelta: -command.quantity,
            reason: "Offline sale",
            reasonCode: "sold-offline",
            ...(command.note !== undefined ? { note: normalizeOptionalText(command.note) } : {}),
            sourceRef: null,
            ...(command.requestIdempotencyKey !== undefined
              ? { requestIdempotencyKey: command.requestIdempotencyKey }
              : {}),
          },
        },
        {
          type: "inventory.item.offline-sale-recorded",
          data: {
            itemId: state.id!,
            quantity: command.quantity,
            salePriceAmount,
            channel: command.channel,
            storageLocationId: state.storageLocationId!,
            acquisitionCostAmount: state.acquisitionCostAmount,
            recordedAt: recordedAt.toISOString(),
          },
        },
      ];
    }
    case "ClaimInventoryStockAuthority":
      requireCreatedInventoryItem(state);
      ensurePositiveInteger(command.quantity, "Inventory stock authority requires a positive quantity.");
      return [
        {
          type: "inventory.item.stock-authority-claimed",
          data: {
            itemId: state.id!,
            authorityRef: normalizeLabel(command.authorityRef),
            operation: command.operation,
            quantity: command.quantity,
          },
        },
      ];
    default:
      return assertNever(command);
  }
};

export const evolveInventoryItem: AggregateEvolver<InventoryItemState, InventoryItemEvent> = (state, event) => {
  switch (event.type) {
    case "inventory.item.created":
      return {
        id: event.data.itemId,
        accountId: event.data.accountId,
        catalogItemId: event.data.catalogItemId,
        productId: event.data.productId,
        selectedOptions: event.data.selectedOptions,
        gradedCard: event.data.gradedCard,
        storageLocationId: event.data.storageLocationId,
        totalQuantity: event.data.totalQuantity,
        acquisitionCostAmount: event.data.acquisitionCostAmount,
        acquisitionCostCurrencyCode: event.data.acquisitionCostCurrencyCode ?? null,
      };
    case "inventory.item.adjusted":
      return {
        ...state,
        totalQuantity: state.totalQuantity + event.data.quantityDelta,
      };
    case "inventory.item.offline-sale-recorded":
      return state;
    case "inventory.item.stock-authority-claimed":
      return state;
    default:
      return assertNever(event);
  }
};

function requireCreatedInventoryItem(state: InventoryItemState) {
  assert(state.id !== null, "Inventory item must be created first.");
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : null;
}

function normalizeAcquisitionCost(
  amount: string | null | undefined,
  currencyCode: string | null | undefined,
): Readonly<{ amount: string | null; currencyCode: string | null }> {
  const hasAmount = amount !== null && amount !== undefined;
  const hasCurrency = currencyCode !== null && currencyCode !== undefined;
  assert(hasAmount === hasCurrency, "Acquisition cost amount and currency must be supplied together.");
  if (!hasAmount || !hasCurrency) return { amount: null, currencyCode: null };
  assert(/^[A-Z]{3}$/.test(currencyCode), "Acquisition cost currency must be an uppercase three-letter code.");
  return {
    amount: normalizeMoneyAmount(amount),
    currencyCode,
  };
}

function normalizeAcquisitionOccurrence(
  occurrence: AcquisitionOccurrence | undefined,
  commandOccurredAt: string | undefined,
): AcquisitionOccurrence {
  assert(occurrence !== undefined, "Positive inventory quantities require an explicit acquisition occurrence.");
  const commandAt = parseOccurrenceInstant(commandOccurredAt, "Inventory command occurrence");
  const keys = Object.keys(occurrence).sort();
  if (occurrence.kind === "unknown") {
    assert(keys.length === 1 && keys[0] === "kind", "Unknown acquisition occurrence must contain only kind.");
    return { kind: "unknown" };
  }
  assert(occurrence.kind === "occurred", "Acquisition occurrence kind is not supported.");
  assert(
    keys.join("\u0000") === ["kind", "occurredAt", "source"].join("\u0000"),
    "Occurred acquisition occurrence must contain exactly kind, occurredAt, and source.",
  );
  assert(
    occurrence.source === "seller-supplied" || occurrence.source === "import-supplied",
    "Acquisition occurrence source is not supported.",
  );
  const occurredAt = parseOccurrenceInstant(occurrence.occurredAt, "Acquisition occurrence");
  const refusal = acquisitionDateRefusal(occurredAt, commandAt);
  assert(refusal === null, refusal ?? "");
  return { kind: "occurred", occurredAt, source: occurrence.source };
}

function parseOccurrenceInstant(value: unknown, name: string): string {
  assert(
    typeof value === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
      Number.isFinite(Date.parse(value)),
    `${name} must be a timezone-bearing RFC3339 instant.`,
  );
  return value;
}

export function normalizeGradedCardDetails(details: GradedCardDetails | null): GradedCardDetails | null {
  if (!details) {
    return null;
  }

  const gradingCompany = normalizeLabel(details.gradingCompany);
  const grade = normalizeLabel(details.grade);
  assert(gradingCompany.length > 0, "Graded cards require a grading company.");
  assert(grade.length > 0, "Graded cards require a grade.");

  const population = details.population
    ? {
        populationAtGrade: details.population.populationAtGrade,
        populationHigher: details.population.populationHigher,
        source: normalizeOptionalText(details.population.source),
        asOf: normalizeOptionalText(details.population.asOf),
      }
    : null;

  if (population) {
    for (const value of [population.populationAtGrade, population.populationHigher]) {
      assert(
        value === null || (Number.isInteger(value) && value >= 0),
        "Population metadata must use whole numbers greater than or equal to zero.",
      );
    }
  }

  return {
    gradingCompany,
    grade,
    certificationNumber: normalizeOptionalText(details.certificationNumber),
    population,
    conditionDescriptors: [
      ...new Set(
        details.conditionDescriptors
          .map((descriptor) => descriptor.trim())
          .filter((descriptor) => descriptor.length > 0),
      ),
    ],
  };
}
