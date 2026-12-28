import { createId } from "@chase-sets/primitives/typed-ids";
import { createHash } from "node:crypto";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { EventStreamInvalidHistoryError } from "@chase-sets/event-core/complete-stream";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, CatalogItemId, InventoryItemId } from "@chase-sets/primitives/typed-ids";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type {
  AcquisitionOccurrence,
  InventoryAdjustmentReason,
  InventoryAdjustmentSourceRef,
} from "@chase-sets/event-core/public-event-payloads";
import type { InventoryCatalogItemServices } from "../integrations/catalog/runtime";
import {
  createInventoryProductDescriptor,
  parseSelectedOptionsInput,
  type InventorySelectedOptionEntry,
} from "../integrations/catalog/versioning";
import {
  classifyInventoryGradedSelection,
  type InventoryGradedClassification,
} from "../integrations/catalog/graded-selection";
import type { InventoryRuntimeDeps } from "../../../support/runtime-support";
import {
  assert,
  InventoryDomainError,
  normalizeOptionalText,
  StockHistoryUnreadableError,
} from "../../../support/runtime-support/common";
import { parseReceiptCost, type ReceiptCost, type ReceiptEntry } from "../domain/receipt-cost";
import { correctReceiptCost, readReceiptHistory } from "./receipt-history";
import {
  claimInventoryAdjustmentIdempotency,
  completeInventoryAdjustmentIdempotency,
  inventoryAdjustmentCommandFingerprint,
  normalizeInventoryAdjustmentNote,
  normalizeInventoryIdempotencyKey,
  recoverInventoryAdjustmentIdempotency,
  releaseInventoryAdjustmentIdempotency,
} from "../../../support/runtime-support/inventory-adjustment-idempotency";
import {
  loadAuthoritativeInventoryStockSnapshot,
  type InventoryItemRepository,
} from "../../../support/runtime-support/stock-snapshot";
import { getStorageLocation } from "../../storage-locations/read-model/queries";
import type { StorageLocationServices } from "../../storage-locations/api/runtime";
import { withInventoryMutationChildAttempt } from "../../../support/runtime-support/mutation-attempt";
import {
  decideInventoryItem,
  evolveInventoryItem,
  initialInventoryItemState,
  type GradedCardDetails,
  type InventoryItemCommand,
  type InventoryItemEvent,
  type InventoryItemState,
} from "../domain/domain";
import { buildInventoryItemProjectionHandlers } from "../read-model/projection";
import { buildInventoryItemLedgerProjectionHandlers } from "../read-model/ledger-projection";
import {
  getInventoryItem,
  getInventoryItemForListingStock,
  hasSlabInStock,
  listInventoryItems,
} from "../read-model/queries";
import type { InventoryEnsuredListingStock } from "./contracts";
import { createStockIntakeServices, type StockIntakeServices } from "./stock-intake";

const LISTING_STOCK_LOCATION_NAME = "Listing stock";
const LISTING_STOCK_LOCATION_DESCRIPTION = "Auto-managed stock backing standard marketplace listings.";

/**
 * A Graded item's card comes from its selected Grading Company and Grade; the caller adds only the
 * certification number. Omitting that member marks a client that predates derivation, so it is refused
 * rather than stored without the certification number it may have collected.
 */
function createItemGradedCard(
  graded: InventoryGradedClassification,
  certificationNumber: string | null | undefined,
): GradedCardDetails | null {
  const certification = normalizeOptionalText(certificationNumber);
  if (graded.kind === "raw") {
    if (certification) {
      throw new InventoryDomainError("Graded card details are only allowed for graded inventory items.");
    }
    return null;
  }

  if (graded.kind === "unsupported" || certificationNumber === undefined) {
    throw new InventoryDomainError("Graded inventory items require graded card details.");
  }

  if (!graded.gradingCompany || !graded.grade) {
    throw new InventoryDomainError("Choose a grading company and grade before creating a Graded inventory item.");
  }

  return {
    gradingCompany: graded.gradingCompany,
    grade: graded.grade,
    certificationNumber: certification,
    population: null,
    conditionDescriptors: [],
  };
}

/**
 * Listing stock's graded card names the selected Grading Company and Grade, with or without a supplied
 * card. A supplied card adds evidence about the item (certification number, population, condition
 * descriptors), so one that names another company or grade is refused rather than stored.
 */
function createListingStockGradedCard(
  graded: InventoryGradedClassification,
  supplied: GradedCardDetails | null | undefined,
): GradedCardDetails | null {
  const selected = createItemGradedCard(graded, null);
  if (!selected || !supplied) {
    return selected;
  }

  if (supplied.gradingCompany.trim() !== selected.gradingCompany || supplied.grade.trim() !== selected.grade) {
    throw new InventoryDomainError("Graded card details must name the selected grading company and grade.");
  }

  return { ...supplied, gradingCompany: selected.gradingCompany, grade: selected.grade };
}

function createListingStockInventoryItemId(
  input: Readonly<{
    accountId: string;
    catalogItemId: string;
    productId: string;
    selectedOptions: readonly InventorySelectedOptionEntry[];
    gradedCard: GradedCardDetails | null;
    storageLocationId: string;
  }>,
) {
  const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 24);

  return `inv_listing_stock_${hash}` as InventoryItemId;
}

export type InventoryItemServices = Readonly<{
  /** What each card can be counted in as, and counting many cards into one storage location at once. */
  readIntakeCards: StockIntakeServices["readIntakeCards"];
  previewIntakeCost: StockIntakeServices["previewIntakeCost"];
  intakeStock: StockIntakeServices["intakeStock"];
  commandHandler: CommandHandler<InventoryItemCommand, InventoryItemState, InventoryItemEvent>;
  createItem: (
    params: Readonly<{
      accountId: AccountId;
      catalogItemId: string;
      selectedOptions: readonly InventorySelectedOptionEntry[];
      /** Required on a Graded product (null when unknown); the card itself is derived from the selected options. */
      certificationNumber?: string | null;
      storageLocationId: string;
      totalQuantity: number;
      acquisitionCostAmount?: string | null;
      acquisitionCostCurrencyCode?: string | null;
      receiptCost?: ReceiptCost;
      acquisitionOccurrence?: AcquisitionOccurrence;
      itemIdOverride?: InventoryItemId;
    }>,
    context: EventStoreContext,
  ) => Promise<{ itemId: InventoryItemId; version: number }>;
  adjustItem: (
    params: Readonly<{
      accountId: string;
      itemId: string;
      quantityDelta: number;
      reason: string;
      reasonCode?: InventoryAdjustmentReason;
      note?: string | null;
      idempotencyKey?: string | null;
      sourceRef?: InventoryAdjustmentSourceRef;
      acquisitionOccurrence?: AcquisitionOccurrence;
      receiptCost?: ReceiptCost;
      correctsEntryId?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ itemId: string; version: number; receiptEntryId?: string }>;
  listItems: (params: Parameters<typeof listInventoryItems>[1]) => ReturnType<typeof listInventoryItems>;
  /** One item's total from its own events, for a caller that can't wait for the stock list to show it. */
  readCurrentTotal: (params: Readonly<{ accountId: AccountId; itemId: string }>) => Promise<number>;
  getItem: (
    itemId: string,
    accountId: string,
  ) => Promise<
    (NonNullable<Awaited<ReturnType<typeof getInventoryItem>>> & { receiptHistory?: readonly ReceiptEntry[] }) | null
  >;
  ensureListingStock: (
    params: Readonly<{
      accountId: AccountId;
      catalogItemId: string;
      selectedOptions: readonly InventorySelectedOptionEntry[];
      gradedCard?: GradedCardDetails | null;
      quantity: number;
      shipFromCode?: string | null;
      shipFromAddress?: AddressSnapshot | null;
    }>,
    context: EventStoreContext,
  ) => Promise<InventoryEnsuredListingStock>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createInventoryItemRuntime(
  deps: InventoryRuntimeDeps,
  catalogItems: InventoryCatalogItemServices,
  storageLocations: StorageLocationServices,
): InventoryItemServices {
  const child: NonNullable<InventoryRuntimeDeps["mutationChild"]> =
    deps.mutationChild ?? (async (_name, _family, _target, _params, context, work) => work(context));
  const codec = createPassthroughDomainEventCodec<InventoryItemEvent>();
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec,
    initialState: () => initialInventoryItemState,
    evolve: evolveInventoryItem,
    decide: decideInventoryItem,
  });

  async function findDefaultListingStockLocation(accountId: string) {
    const locations = await storageLocations.listStorageLocations({
      accountId,
      includeArchived: false,
    });

    return locations.find((location) => location.name === LISTING_STOCK_LOCATION_NAME) ?? null;
  }

  async function upsertStorageLocationReadModel(
    params: Readonly<{
      storageLocationId: string;
      accountId: string;
      shipFromCode: string;
      shipFromAddress: AddressSnapshot;
    }>,
  ) {
    await deps.db.query(
      `INSERT INTO inventory_storage_locations (
         storage_location_id,
         account_id,
         name,
         description,
         ship_from_code,
         ship_from_address,
         is_archived,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, false, now())
       ON CONFLICT (storage_location_id) DO UPDATE SET
         account_id = EXCLUDED.account_id,
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         ship_from_code = EXCLUDED.ship_from_code,
         ship_from_address = EXCLUDED.ship_from_address,
         is_archived = false,
         updated_at = EXCLUDED.updated_at`,
      [
        params.storageLocationId,
        params.accountId,
        LISTING_STOCK_LOCATION_NAME,
        LISTING_STOCK_LOCATION_DESCRIPTION,
        params.shipFromCode,
        JSON.stringify(params.shipFromAddress),
      ],
    );
  }

  const items: Omit<InventoryItemServices, keyof StockIntakeServices> = {
    commandHandler,
    createItem: async (params, context) => {
      const commandOccurredAt = new Date().toISOString();
      const location = await getStorageLocation(deps.db, params.storageLocationId, params.accountId);

      if (!location) {
        throw new InventoryDomainError("Storage location not found.");
      }

      if (location.is_archived) {
        throw new InventoryDomainError("Archived storage locations cannot receive new inventory items.");
      }

      const catalogItem = await catalogItems.getCatalogItem(params.catalogItemId);
      if (!catalogItem) {
        throw new InventoryDomainError("Catalog item not found.");
      }

      if (catalogItem.status !== "active") {
        throw new InventoryDomainError("Inventory items may only reference active catalog items.");
      }

      const catalogVersion = createInventoryProductDescriptor({
        catalogItemId: params.catalogItemId,
        productSchema: catalogItem.product_schema,
        selection: parseSelectedOptionsInput(params.selectedOptions),
      });
      const gradedCard = createItemGradedCard(
        classifyInventoryGradedSelection(catalogItem.product_schema, catalogVersion.selection),
        params.certificationNumber,
      );

      const itemId = params.itemIdOverride ?? (createId("inv") as InventoryItemId);
      const streamId = `inventory.item-${itemId}`;
      const existing = await repository.load(streamId);
      if (existing.state.id !== null) {
        return {
          itemId,
          version: existing.version,
        };
      }
      if (
        gradedCard?.certificationNumber &&
        (await hasSlabInStock(deps.db, {
          accountId: params.accountId,
          gradingCompany: gradedCard.gradingCompany,
          certificationNumber: gradedCard.certificationNumber,
        }))
      ) {
        throw new InventoryDomainError(
          `${gradedCard.gradingCompany} certification number ${gradedCard.certificationNumber} is already in your inventory.`,
        );
      }

      const result = await commandHandler({
        streamId,
        command: {
          type: "CreateInventoryItem",
          itemId,
          accountId: params.accountId,
          catalogItemId: params.catalogItemId as CatalogItemId,
          productId: catalogVersion.productId,
          selectedOptions: catalogVersion.selection,
          gradedCard,
          storageLocationId: params.storageLocationId,
          totalQuantity: params.totalQuantity,
          acquisitionCostAmount: params.acquisitionCostAmount ?? null,
          acquisitionCostCurrencyCode: params.acquisitionCostCurrencyCode ?? null,
          receiptCost: params.receiptCost,
          acquisitionOccurrence: params.acquisitionOccurrence ?? { kind: "unknown" },
          commandOccurredAt,
        },
        context,
      });

      return {
        itemId,
        version: result.version,
      };
    },
    adjustItem: async (params, context) => {
      if (params.correctsEntryId !== undefined) {
        assert(
          params.quantityDelta === 0 &&
            params.reasonCode === "correction" &&
            params.receiptCost &&
            !params.idempotencyKey &&
            !params.acquisitionOccurrence &&
            params.reason.trim(),
          "A receipt correction requires a cost, a reason and no quantity change.",
        );
        return correctReceiptCost(
          deps.eventStore,
          {
            ...params,
            correctsEntryId: params.correctsEntryId,
            receiptCost: params.receiptCost,
          },
          context,
        );
      }
      assert(params.quantityDelta > 0 || params.receiptCost === undefined, "Only receipts can carry a cost.");
      const receiptCost = params.receiptCost === undefined ? undefined : parseReceiptCost(params.receiptCost);
      const commandOccurredAt = new Date().toISOString();
      const acquisitionOccurrence =
        params.quantityDelta > 0 ? (params.acquisitionOccurrence ?? { kind: "unknown" as const }) : undefined;
      const idempotencyKey = normalizeInventoryIdempotencyKey(params.idempotencyKey);
      const claimGeneration = createId("iaj");
      const normalizedNote = params.note === undefined ? undefined : normalizeInventoryAdjustmentNote(params.note);
      const commandFingerprint = inventoryAdjustmentCommandFingerprint({
        accountId: params.accountId,
        itemId: params.itemId,
        quantityDelta: params.quantityDelta,
        reason: params.reason,
        reasonCode: params.reasonCode,
        note: normalizedNote,
        sourceRef: params.sourceRef ?? null,
        acquisitionOccurrence,
        receiptCost,
      });
      if (idempotencyKey) {
        const existing = await claimInventoryAdjustmentIdempotency(deps.db, {
          idempotencyKey,
          accountId: params.accountId,
          itemId: params.itemId,
          commandFingerprint,
          claimGeneration,
        });
        if (existing) {
          if (existing.command_fingerprint !== commandFingerprint) {
            throw new InventoryDomainError("Inventory adjustment idempotency key was reused for different input.");
          }
          if (existing.status === "completed" && existing.result_item_id && existing.result_version !== null) {
            return {
              itemId: existing.result_item_id,
              version: Number(existing.result_version),
            };
          }
          const recovered = await recoverInventoryAdjustmentIdempotency(deps, {
            existing,
            idempotencyKey,
            commandFingerprint,
            accountId: params.accountId,
            itemId: params.itemId,
            quantityDelta: params.quantityDelta,
            reason: params.reason,
            reasonCode: params.reasonCode,
            note: normalizedNote,
            sourceRef: params.sourceRef ?? null,
            acquisitionOccurrence,
          });
          if (recovered) {
            return recovered;
          }
          throw new InventoryDomainError("Inventory adjustment idempotency key is already being processed.");
        }
      }

      let resultVersion: number;
      try {
        if (params.quantityDelta < 0) {
          resultVersion = await appendAuthoritativeNegativeAdjustment({
            deps,
            repository,
            codec,
            params,
            context,
            ...(idempotencyKey !== null ? { requestIdempotencyKey: idempotencyKey } : {}),
          });
        } else {
          const stock = await loadAuthoritativeInventoryStockSnapshot({
            db: deps.db,
            eventStore: deps.eventStore,
            itemRepository: repository,
            itemId: params.itemId,
            accountId: params.accountId as AccountId,
            context,
            itemAggregate: await loadItemStock(repository, params.itemId),
          });
          const result = await commandHandler({
            streamId: `inventory.item-${params.itemId}`,
            command: {
              type: "AdjustInventoryItemQuantity",
              ...(idempotencyKey !== null ? { requestIdempotencyKey: idempotencyKey } : {}),
              quantityDelta: params.quantityDelta,
              heldQuantity: stock.heldQuantity,
              reason: params.reason,
              ...(params.reasonCode !== undefined ? { reasonCode: params.reasonCode } : {}),
              ...(normalizedNote !== undefined ? { note: normalizedNote } : {}),
              sourceRef: params.sourceRef ?? null,
              receiptCost,
              ...(params.quantityDelta > 0 ? { acquisitionOccurrence, commandOccurredAt } : {}),
            },
            context,
          });
          resultVersion = result.version;
        }
      } catch (error) {
        if (idempotencyKey) {
          await releaseInventoryAdjustmentIdempotency(deps.db, {
            idempotencyKey,
            commandFingerprint,
            claimGeneration,
          });
        }
        throw error;
      }

      if (idempotencyKey) {
        const completed = await completeInventoryAdjustmentIdempotency(deps.db, {
          idempotencyKey,
          commandFingerprint,
          claimGeneration,
          resultItemId: params.itemId,
          resultVersion,
          resultCollision: null,
        });
        if (!completed) {
          throw new InventoryDomainError("Inventory adjustment idempotency claim was replaced before completion.");
        }
      }

      return {
        itemId: params.itemId,
        version: resultVersion,
      };
    },
    listItems: (params) => listInventoryItems(deps.db, params),
    readCurrentTotal: async ({ accountId, itemId }) => {
      const { state } = await loadItemStock(repository, itemId);
      if (state.id !== itemId || state.accountId !== accountId) throw new StockHistoryUnreadableError();
      return state.totalQuantity;
    },
    getItem: async (itemId, accountId) => {
      const item = await getInventoryItem(deps.db, itemId, accountId);
      if (!item) return null;
      const history = await readReceiptHistory(deps.eventStore, itemId, accountId);
      return { ...item, receiptHistory: history.entries };
    },
    ensureListingStock: async (params, context) => {
      if (!Number.isInteger(params.quantity) || params.quantity <= 0) {
        throw new InventoryDomainError("Listing stock quantity must be a positive whole number.");
      }

      const catalogItem = await catalogItems.getCatalogItem(params.catalogItemId);
      if (!catalogItem) {
        throw new InventoryDomainError("Catalog item not found.");
      }

      if (catalogItem.status !== "active") {
        throw new InventoryDomainError("Listing stock may only reference active catalog items.");
      }

      const catalogVersion = createInventoryProductDescriptor({
        catalogItemId: params.catalogItemId,
        productSchema: catalogItem.product_schema,
        selection: parseSelectedOptionsInput(params.selectedOptions),
      });
      const graded = classifyInventoryGradedSelection(catalogItem.product_schema, catalogVersion.selection);

      if (graded.kind === "raw" && params.gradedCard) {
        throw new InventoryDomainError("Graded card details are only allowed for graded listing stock.");
      }

      // The selection already names the grading company and grade; the certificate is optional, as for an item.
      const gradedCard = createListingStockGradedCard(graded, params.gradedCard);

      let location = await findDefaultListingStockLocation(params.accountId);
      let createdStorageLocation = false;

      if (!location) {
        if (!params.shipFromAddress) {
          throw new InventoryDomainError("Ship-from address is required before creating listing stock.");
        }

        const created = await storageLocations.createStorageLocation(
          {
            accountId: params.accountId,
            name: LISTING_STOCK_LOCATION_NAME,
            description: LISTING_STOCK_LOCATION_DESCRIPTION,
            shipFromCode: params.shipFromCode?.trim() || "LISTING-STOCK",
            shipFromAddress: params.shipFromAddress,
          },
          deps.mutationChild ? withInventoryMutationChildAttempt(context, "listing-location") : context,
        );
        createdStorageLocation = true;
        await upsertStorageLocationReadModel({
          storageLocationId: created.storageLocationId,
          accountId: params.accountId,
          shipFromCode: params.shipFromCode?.trim() || "LISTING-STOCK",
          shipFromAddress: params.shipFromAddress,
        });
        location = await getStorageLocation(deps.db, created.storageLocationId, params.accountId);
      }

      if (!location) {
        throw new InventoryDomainError("Listing stock location could not be loaded.");
      }

      const existingItem = await getInventoryItemForListingStock(deps.db, {
        itemId: createListingStockInventoryItemId({
          accountId: params.accountId,
          catalogItemId: params.catalogItemId,
          productId: catalogVersion.productId,
          selectedOptions: catalogVersion.selection,
          gradedCard,
          storageLocationId: location.storage_location_id,
        }),
        accountId: params.accountId,
        catalogItemId: params.catalogItemId,
        productId: catalogVersion.productId,
        selectedOptions: catalogVersion.selection,
        gradedCard,
        storageLocationId: location.storage_location_id,
      });

      let inventoryItemId = existingItem?.item_id ?? null;
      let createdInventoryItem = false;
      let adjustedQuantityBy = 0;
      let totalQuantity = existingItem?.total_quantity ?? 0;
      let availableQuantity = existingItem?.available_quantity ?? 0;
      const aggregate = existingItem ? await repository.load(`inventory.item-${existingItem.item_id}`) : null;
      if (existingItem && aggregate) {
        const stock = await loadAuthoritativeInventoryStockSnapshot({
          db: deps.db,
          eventStore: deps.eventStore,
          itemRepository: repository,
          itemId: existingItem.item_id,
          accountId: params.accountId,
          context,
          itemAggregate: aggregate,
        });
        totalQuantity = stock.totalQuantity;
        availableQuantity = stock.availableQuantity;
      }

      if (!inventoryItemId) {
        const itemId = createListingStockInventoryItemId({
          accountId: params.accountId,
          catalogItemId: params.catalogItemId,
          productId: catalogVersion.productId,
          selectedOptions: catalogVersion.selection,
          gradedCard,
          storageLocationId: location.storage_location_id,
        });
        await child(
          "listing-item",
          "item-create",
          itemId,
          {
            accountId: params.accountId,
            itemIdOverride: itemId,
            catalogItemId: params.catalogItemId,
            selectedOptions: catalogVersion.selection,
            gradedCard,
            storageLocationId: location.storage_location_id,
            totalQuantity: params.quantity,
          },
          context,
          async (childContext) => {
            const result = await commandHandler({
              streamId: `inventory.item-${itemId}`,
              command: {
                type: "CreateInventoryItem",
                itemId,
                accountId: params.accountId,
                catalogItemId: params.catalogItemId as CatalogItemId,
                productId: catalogVersion.productId,
                selectedOptions: catalogVersion.selection,
                gradedCard,
                storageLocationId: location.storage_location_id,
                totalQuantity: params.quantity,
                acquisitionCostAmount: null,
                acquisitionCostCurrencyCode: null,
                acquisitionOccurrence: { kind: "unknown" },
                commandOccurredAt: new Date().toISOString(),
              },
              context: childContext,
            });
            return { itemId, version: result.version };
          },
        );
        inventoryItemId = itemId;
        createdInventoryItem = true;
        totalQuantity = params.quantity;
        availableQuantity = params.quantity;
      } else if (aggregate && availableQuantity < params.quantity) {
        adjustedQuantityBy = params.quantity - availableQuantity;
        await child(
          "listing-adjustment",
          "item-adjust",
          inventoryItemId,
          {
            accountId: params.accountId,
            itemId: inventoryItemId,
            quantityDelta: adjustedQuantityBy,
            reason: "Automatic listing stock",
            reasonCode: "intake",
            acquisitionOccurrence: { kind: "unknown" },
          },
          context,
          async (childContext) => {
            const result = await commandHandler({
              streamId: `inventory.item-${inventoryItemId}`,
              expectedVersion: aggregate.version,
              command: {
                type: "AdjustInventoryItemQuantity",
                quantityDelta: adjustedQuantityBy,
                heldQuantity: totalQuantity - availableQuantity,
                reason: "Automatic listing stock",
                reasonCode: "intake",
                acquisitionOccurrence: { kind: "unknown" },
                commandOccurredAt: new Date().toISOString(),
              },
              context: childContext,
            });
            return { itemId: inventoryItemId, version: result.version };
          },
        );
        totalQuantity += adjustedQuantityBy;
        availableQuantity += adjustedQuantityBy;
      }

      if (!inventoryItemId) {
        throw new InventoryDomainError("Listing stock item could not be created.");
      }

      return {
        inventoryItemId,
        storageLocationId: location.storage_location_id,
        createdStorageLocation,
        createdInventoryItem,
        adjustedQuantityBy,
        snapshot: {
          inventoryItemId,
          catalogItemId: params.catalogItemId,
          productId: catalogVersion.productId,
          selectedOptions: catalogVersion.selection,
          gradedCard,
          storageLocationId: location.storage_location_id,
          storageLocationName: location.name,
          shipFromCode: location.ship_from_code,
          shipFromAddress: location.ship_from_address,
          totalQuantity,
          availableQuantity,
          acquisitionCostAmount: null,
          acquisitionCostCurrencyCode: null,
        },
      };
    },
    projectors: [
      createProjectionHandlerSet({
        projectionName: "inventory-item-ledger-projection",
        handlers: buildInventoryItemLedgerProjectionHandlers(deps.db),
      }),
      createProjectionHandlerSet({
        projectionName: "inventory-item-projection",
        handlers: buildInventoryItemProjectionHandlers(deps.db),
      }),
    ],
  };
  return {
    ...items,
    ...createStockIntakeServices({
      db: deps.db,
      createItem: items.createItem,
      adjustItem: items.adjustItem,
      itemExists: async (itemId) => (await repository.load(`inventory.item-${itemId}`)).state.id !== null,
      readStockMarketPrices: deps.readStockMarketPrices,
    }),
  };
}

/** The item as its own events say it is. Events that can't be read are told apart from a read that failed. */
async function loadItemStock(repository: InventoryItemRepository, itemId: string) {
  try {
    return await repository.load(`inventory.item-${itemId}`);
  } catch (error) {
    const unreadable = error instanceof EventStreamInvalidHistoryError || error instanceof InventoryDomainError;
    throw unreadable ? new StockHistoryUnreadableError() : error;
  }
}

async function appendAuthoritativeNegativeAdjustment(
  input: Readonly<{
    deps: InventoryRuntimeDeps;
    repository: InventoryItemRepository;
    codec: ReturnType<typeof createPassthroughDomainEventCodec<InventoryItemEvent>>;
    params: Readonly<{
      accountId: string;
      itemId: string;
      quantityDelta: number;
      reason: string;
      reasonCode?: InventoryAdjustmentReason;
      note?: string | null;
      sourceRef?: InventoryAdjustmentSourceRef;
    }>;
    context: EventStoreContext;
    requestIdempotencyKey?: string;
  }>,
): Promise<number> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const aggregate = await loadItemStock(input.repository, input.params.itemId);
    const stock = await loadAuthoritativeInventoryStockSnapshot({
      db: input.deps.db,
      eventStore: input.deps.eventStore,
      itemRepository: input.repository,
      itemId: input.params.itemId,
      accountId: input.params.accountId as AccountId,
      context: input.context,
      itemAggregate: aggregate,
    });
    const events = decideInventoryItem(aggregate.state, {
      type: "AdjustInventoryItemQuantity",
      ...(input.requestIdempotencyKey !== undefined ? { requestIdempotencyKey: input.requestIdempotencyKey } : {}),
      quantityDelta: input.params.quantityDelta,
      heldQuantity: stock.heldQuantity,
      reason: input.params.reason,
      ...(input.params.reasonCode !== undefined ? { reasonCode: input.params.reasonCode } : {}),
      ...(input.params.note !== undefined ? { note: normalizeInventoryAdjustmentNote(input.params.note) } : {}),
      sourceRef: input.params.sourceRef ?? null,
    });

    try {
      const storedEvents = await input.deps.eventStore.appendToStream({
        streamId: `inventory.item-${input.params.itemId}`,
        expectedVersion: aggregate.version,
        events: events.map((event) => input.codec.encode(event)),
        context: input.context,
      });
      recordCommittedEvents(storedEvents);
      return storedEvents.at(-1)?.streamVersion ?? aggregate.version;
    } catch (error) {
      if (attempt < 3 && isConcurrencyConflict(error)) {
        continue;
      }
      throw error;
    }
  }

  throw new InventoryDomainError("Inventory stock changed while applying the adjustment.");
}

function isConcurrencyConflict(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict";
}
