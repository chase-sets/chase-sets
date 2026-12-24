import { createHash } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId, InventoryItemId } from "@chase-sets/primitives/typed-ids";
import { assert, InventoryDomainError } from "../../../support/runtime-support/common";
import { getStorageLocation } from "../../storage-locations/read-model/queries";
import { classifyInventoryGradedSelection, inventoryGradedSelections } from "../integrations/catalog/graded-selection";
import {
  createInventoryProductDescriptor,
  getOptionLabel,
  getOrderedDimensions,
  isDimensionActive,
  parseSelectedOptionsInput,
  type InventoryProductSchema,
  type InventorySelectedOptionEntry,
} from "../integrations/catalog/versioning";
import { findStockItemsByProduct, readIntakeCatalogItems, sumStockByProduct } from "../read-model/stock-intake-queries";
import { parseReceiptCost, type ReceiptCost } from "../domain/receipt-cost";
import type { InventoryItemServices } from "./runtime";

/** The most cards one request may read or count in. */
export const MAX_STOCK_INTAKE_LINES = 100;
/** The most copies one line may add, so a slipped key cannot record a million cards. */
export const MAX_STOCK_INTAKE_QUANTITY = 10_000;

/** One way a card can be counted in: an ungraded card's condition, or the only way there is. */
export type StockIntakeChoice = Readonly<{
  /** The option the seller chooses between, such as a condition; null when there is nothing to choose. */
  code: string | null;
  label: string | null;
  selectedOptions: readonly InventorySelectedOptionEntry[];
  /** Copies the account holds of exactly this, at every storage location. */
  onHand: number;
}>;

export type StockIntakeCard = Readonly<{
  catalogItemId: string;
  /** Empty when the card needs more than one choice, which the one-item form asks for. */
  choices: readonly StockIntakeChoice[];
}>;

export type StockIntakeLine = Readonly<{
  catalogItemId: string;
  selectedOptions: readonly InventorySelectedOptionEntry[];
  quantity: number;
}>;

export type StockIntakeRequest = Readonly<{
  accountId: AccountId;
  storageLocationId: string;
  lines: readonly StockIntakeLine[];
  /** What each copy cost, recorded on every receipt; both or neither. */
  acquisitionCostAmount?: string | null;
  acquisitionCostCurrencyCode?: string | null;
}>;

export type StockIntakeResult = Readonly<{
  storageLocationId: string;
  quantityAdded: number;
  lines: readonly Readonly<{ catalogItemId: string; itemId: string; quantity: number; created: boolean }>[];
}>;

export type StockIntakeServices = Readonly<{
  readIntakeCards: (accountId: string, catalogItemIds: readonly string[]) => Promise<readonly StockIntakeCard[]>;
  intakeStock: (params: StockIntakeRequest, context: EventStoreContext) => Promise<StockIntakeResult>;
}>;

/** One line cannot be counted in, so nothing in the request was. */
export class StockIntakeLineError extends InventoryDomainError {
  public constructor(
    readonly lineIndex: number,
    readonly catalogItemId: string,
    message: string,
  ) {
    super(message);
  }
}

type IntakeOption = Readonly<{ optionId: string; code?: string; label?: string }>;
type IntakeSelection = Readonly<{
  option: IntakeOption | null;
  selectedOptions: readonly InventorySelectedOptionEntry[];
}>;

/**
 * Every ungraded way to count a card in, when choosing one option is enough. A dimension with one option
 * chooses itself. A second open choice, or an optional one, returns nothing rather than a guess.
 */
export function stockIntakeSelections(schema: InventoryProductSchema | null): readonly IntakeSelection[] {
  if (!schema || schema.dimensions.length === 0) return [{ option: null, selectedOptions: [] }];
  const graded = inventoryGradedSelections(schema);
  const dimensions = getOrderedDimensions(schema);

  const choose = (
    index: number,
    chosen: Readonly<Record<string, string>>,
    varied: IntakeOption | null,
  ): readonly IntakeSelection[] | null => {
    const dimension = dimensions[index];
    if (!dimension) {
      const selectedOptions = dimensions.flatMap(({ dimensionId }) =>
        chosen[dimensionId] === undefined ? [] : [{ dimensionId, optionId: chosen[dimensionId] }],
      );
      return [{ option: varied, selectedOptions }];
    }
    if (!isDimensionActive(dimension, chosen)) return choose(index + 1, chosen, varied);
    const options = dimension.allowedOptions.filter(
      ({ optionId }) =>
        !graded.some((pair) => pair.dimensionId === dimension.dimensionId && pair.optionId === optionId),
    );
    const open = options.length > 1;
    if (options.length === 0 || !dimension.required || (open && varied)) return null;
    const found: IntakeSelection[] = [];
    for (const option of options) {
      const rest = choose(index + 1, { ...chosen, [dimension.dimensionId]: option.optionId }, open ? option : varied);
      if (!rest) return null;
      found.push(...rest);
    }
    return found;
  };

  return choose(0, {}, null) ?? [];
}

/** The same card at the same location is always the same item, even before the read model has it. */
function stockIntakeItemId(accountId: string, productId: string, storageLocationId: string): InventoryItemId {
  const hash = createHash("sha256")
    .update(JSON.stringify([accountId, productId, storageLocationId]))
    .digest("hex");
  return `inv_intake_${hash.slice(0, 24)}` as InventoryItemId;
}

export function createStockIntakeServices(
  deps: Readonly<{
    db: PgQueryable;
    createItem: InventoryItemServices["createItem"];
    adjustItem: InventoryItemServices["adjustItem"];
    itemExists: (itemId: string) => Promise<boolean>;
  }>,
): StockIntakeServices {
  return {
    readIntakeCards: async (accountId, catalogItemIds) => {
      const ids = [...new Set(catalogItemIds)];
      assert(ids.length <= MAX_STOCK_INTAKE_LINES, `Ask for at most ${MAX_STOCK_INTAKE_LINES} cards at a time.`);
      if (ids.length === 0) return [];
      const items = await readIntakeCatalogItems(deps.db, ids);
      const cards = ids.flatMap((catalogItemId) => {
        const item = items.get(catalogItemId);
        if (item?.status !== "active") return [];
        const choices = stockIntakeSelections(item.product_schema).map(({ option, selectedOptions }) => {
          const product = createInventoryProductDescriptor({
            catalogItemId,
            productSchema: item.product_schema,
            selection: selectedOptions,
          });
          return {
            productId: product.productId,
            code: option?.code ?? null,
            label: option ? getOptionLabel(option) : null,
            selectedOptions: product.selection,
          };
        });
        return [{ catalogItemId, choices }];
      });
      const stock = await sumStockByProduct(
        deps.db,
        accountId,
        cards.flatMap(({ choices }) => choices.map(({ productId }) => productId)),
      );
      return cards.map(({ catalogItemId, choices }) => ({
        catalogItemId,
        choices: choices.map(({ productId, ...choice }) => ({ ...choice, onHand: stock.get(productId) ?? 0 })),
      }));
    },
    intakeStock: async (params, context) => {
      const { accountId, storageLocationId, lines } = params;
      const costAmount = params.acquisitionCostAmount ?? null;
      const costCurrencyCode = params.acquisitionCostCurrencyCode ?? null;
      assert(lines.length > 0, "Count in at least one card.");
      assert(lines.length <= MAX_STOCK_INTAKE_LINES, `Count in at most ${MAX_STOCK_INTAKE_LINES} cards at a time.`);
      assert(
        (costAmount === null) === (costCurrencyCode === null),
        "Acquisition cost amount and currency must be supplied together.",
      );
      // Checked on its own, so a bad cost is not blamed on the first card.
      const receiptCost: ReceiptCost | undefined =
        costAmount !== null && costCurrencyCode !== null
          ? parseReceiptCost({ kind: "actual", unitAmount: costAmount, currencyCode: costCurrencyCode })
          : undefined;
      const location = await getStorageLocation(deps.db, storageLocationId, accountId);
      assert(location, "Storage location not found.");
      assert(!location.is_archived, "Archived storage locations cannot receive new inventory items.");

      // Every line is checked before the first one is written.
      const items = await readIntakeCatalogItems(
        deps.db,
        lines.map((line) => line.catalogItemId),
      );
      const checked = lines.map((line, index) => {
        try {
          const item = items.get(line.catalogItemId);
          assert(item, "Catalog item not found.");
          assert(item.status === "active", "Inventory items may only reference active catalog items.");
          assert(
            Number.isInteger(line.quantity) && line.quantity > 0 && line.quantity <= MAX_STOCK_INTAKE_QUANTITY,
            `Count between 1 and ${MAX_STOCK_INTAKE_QUANTITY} copies.`,
          );
          const product = createInventoryProductDescriptor({
            catalogItemId: line.catalogItemId,
            productSchema: item.product_schema,
            selection: parseSelectedOptionsInput(line.selectedOptions),
          });
          assert(
            classifyInventoryGradedSelection(item.product_schema, product.selection).kind === "raw",
            "Add a graded card on its own, so its certification number is kept.",
          );
          return { ...line, ...product };
        } catch (error) {
          throw lineError(error, index, line.catalogItemId);
        }
      });

      const existing = await findStockItemsByProduct(
        deps.db,
        accountId,
        storageLocationId,
        checked.map((line) => line.productId),
      );
      const added: StockIntakeResult["lines"][number][] = [];
      for (const [index, line] of checked.entries()) {
        const itemId = existing.get(line.productId) ?? stockIntakeItemId(accountId, line.productId, storageLocationId);
        const held = existing.has(line.productId) || (await deps.itemExists(itemId));
        try {
          if (held) {
            await deps.adjustItem(
              {
                accountId,
                itemId,
                quantityDelta: line.quantity,
                reason: "Counted in",
                reasonCode: "intake",
                ...(receiptCost ? { receiptCost } : {}),
              },
              context,
            );
          } else {
            await deps.createItem(
              {
                accountId,
                itemIdOverride: itemId as InventoryItemId,
                catalogItemId: line.catalogItemId,
                selectedOptions: line.selection,
                storageLocationId,
                totalQuantity: line.quantity,
                acquisitionCostAmount: costAmount,
                acquisitionCostCurrencyCode: costCurrencyCode,
              },
              context,
            );
          }
        } catch (error) {
          throw lineError(error, index, line.catalogItemId);
        }
        existing.set(line.productId, itemId);
        added.push({ catalogItemId: line.catalogItemId, itemId, quantity: line.quantity, created: !held });
      }

      return {
        storageLocationId,
        quantityAdded: added.reduce((total, line) => total + line.quantity, 0),
        lines: added,
      };
    },
  };
}

/** A refusal names its line; anything else (a lost connection, a concurrent change) stays what it is. */
function lineError(error: unknown, index: number, catalogItemId: string): unknown {
  return error instanceof InventoryDomainError ? new StockIntakeLineError(index, catalogItemId, error.message) : error;
}
