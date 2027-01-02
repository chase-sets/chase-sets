import { createHash } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import {
  inventoryDraftListingMessageSchema,
  inventoryItemIdForDraftRow,
  listingIdForInventoryDraftRow,
} from "@chase-sets/inventory-draft-listing";
import type { AccountId, InventoryItemId } from "@chase-sets/primitives/typed-ids";
import { assert, InventoryDomainError } from "../../../support/runtime-support/common";
import { enqueueInventoryDraftListingMessage } from "../../import-batches/api/draft-listing-delivery";
import { getStorageLocation } from "../../storage-locations/read-model/queries";
import { classifyInventoryGradedSelection, inventoryGradedSelections } from "../integrations/catalog/graded-selection";
import type { InventoryCatalogItemServices } from "../integrations/catalog/runtime";
import {
  createInventoryProductDescriptor,
  getApplicableOptions,
  parseSelectedOptionsInput,
  selectionEntriesToRecord,
  type InventoryProductSchema,
  type InventorySelectedOptionEntry,
} from "../integrations/catalog/versioning";
import { findCertifiedSlabs, namesOneCard, type CertifiedSlab } from "../read-model/certified-slabs";
import { applyItemEvents, CertificateInUseError } from "./certificate-claim";
import type { InventoryItemServices } from "./runtime";

/** One graded card a seller already sells somewhere else, and what they confirmed about it. */
export type ListedSlab = Readonly<{
  accountId: AccountId;
  /** Names the listing it was read from, so the same listing always comes to the same item. */
  source: string;
  catalogItemId: string;
  selectedOptions: readonly InventorySelectedOptionEntry[];
  certificationNumber: string;
  storageLocationId: string;
  priceUsd: string;
  /** When the seller confirmed it. An item made since then is this confirmation's own. */
  confirmedAt: Date;
}>;

/**
 * Why nothing was added: the certificate is on another item in stock, the storage location or card can't take it, or
 * the card has no product for this grading company and grade yet.
 */
export type ListedSlabRefusal = "certificate" | "location" | "card" | "grade";
export type ListedSlabResult =
  | Readonly<{ outcome: "added"; itemId: string; listingId: string }>
  | Readonly<{ outcome: "refused"; reason: ListedSlabRefusal }>
  /** The listing became this item before, and none is in stock now. Nothing was added to it. */
  | Readonly<{ outcome: "refused"; reason: "sold-out"; itemId: string }>;

export type ListedSlabServices = Readonly<{
  /** Which of these certification numbers the account has on an item in stock. */
  readKnownSlabs: (
    params: Readonly<{ accountId: string; certificationNumbers: readonly string[] }>,
  ) => Promise<readonly CertifiedSlab[]>;
  /** The item that `addListedSlab` makes of this source, whether or not it did yet. */
  listedSlabItemId: (slab: Readonly<{ accountId: string; source: string }>) => string;
  /**
   * Adds one item and asks Marketplace for its draft listing, together or not at all. Marketplace makes the draft
   * later and can refuse it. A repeat answers with the same item.
   */
  addListedSlab: (slab: ListedSlab, context: EventStoreContext) => Promise<ListedSlabResult>;
}>;

/** The same source of the same account always comes to the same item. */
function listedSlabIds({ accountId, source }: Readonly<{ accountId: string; source: string }>) {
  const id = createHash("sha256")
    .update(JSON.stringify([accountId, source]))
    .digest("hex")
    .slice(0, 32);
  const rowId = `imr_slab_${id}`;
  // Named after its row, so Marketplace knows the item's certificate is this draft's own.
  return { id, rowId, itemId: inventoryItemIdForDraftRow(rowId) as InventoryItemId };
}

/** Whether the card can be graded, but its choices leave out this grading company, or this grade beside it. */
function gradeIsNotOffered(
  schema: InventoryProductSchema | null,
  selection: readonly InventorySelectedOptionEntry[],
): boolean {
  const chosen = selectionEntriesToRecord(selection);
  const isGraded = inventoryGradedSelections(schema).some((form) => chosen[form.dimensionId] === form.optionId);
  const choices = ["Grading Company", "Grade"].map((name) =>
    schema?.dimensions.find((dimension) => dimension.dimensionName === name && chosen[dimension.dimensionId]),
  );
  return (
    isGraded &&
    choices.every((dimension) => dimension !== undefined) &&
    choices.some(
      (dimension) =>
        !getApplicableOptions(dimension!, chosen).some(({ optionId }) => optionId === chosen[dimension!.dimensionId]),
    )
  );
}

export function createListedSlabServices(
  deps: Readonly<{
    db: PgQueryable;
    catalogItems: Pick<InventoryCatalogItemServices, "getCatalogItem">;
    items: Pick<InventoryItemServices, "createItem" | "commandHandler">;
    /** Every event of the item, none when there is no such item. */
    readItem: (itemId: string) => Promise<readonly StoredEvent[]>;
    transaction: <T>(context: EventStoreContext, work: () => Promise<T>) => Promise<T>;
  }>,
): ListedSlabServices {
  const refused = (reason: ListedSlabRefusal): ListedSlabResult => ({ outcome: "refused", reason });

  /** The exact product and slab these options make of the card, or why the card can't be one. */
  async function identify(slab: ListedSlab) {
    const card = await deps.catalogItems.getCatalogItem(slab.catalogItemId);
    if (card?.status !== "active") return "card";
    const selection = parseSelectedOptionsInput(slab.selectedOptions);
    try {
      const product = createInventoryProductDescriptor({
        catalogItemId: slab.catalogItemId,
        productSchema: card.product_schema,
        selection,
      });
      const graded = classifyInventoryGradedSelection(card.product_schema, product.selection);
      return graded.kind === "graded" && graded.gradingCompany && graded.grade
        ? { ...product, gradingCompany: graded.gradingCompany }
        : "card";
    } catch (error) {
      if (error instanceof InventoryDomainError)
        return gradeIsNotOffered(card.product_schema, selection) ? "grade" : "card";
      throw error;
    }
  }

  async function add(slab: ListedSlab, context: EventStoreContext): Promise<ListedSlabResult> {
    const { accountId, certificationNumber } = slab;
    // One slab of the account at a time, so the same listing asked for twice at once is one item. The check below
    // reads inventory_items, which can lag; storing the item refuses a certificate another item took moments ago.
    await deps.db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`listed-slabs:${accountId}`]);
    const { id, rowId, itemId } = listedSlabIds(slab);
    const added = { outcome: "added", itemId, listingId: listingIdForInventoryDraftRow(rowId) } as const;
    const [created, ...changes] = await deps.readItem(itemId);
    if (created) {
      // This confirmation may have added the card and lost its answer, and the card may have sold since. That still is
      // an added card. An item from before the confirmation is not, however it ran out.
      const own = Date.parse(created.recordedAt) >= slab.confirmedAt.getTime();
      return own || applyItemEvents([created, ...changes]).totalQuantity > 0
        ? added
        : { outcome: "refused", reason: "sold-out", itemId };
    }

    const location = await getStorageLocation(deps.db, slab.storageLocationId, accountId);
    if (!location || location.is_archived) return refused("location");
    const card = await identify(slab);
    if (typeof card === "string") return refused(card);
    const known = await findCertifiedSlabs(deps.db, { accountId, certificationNumbers: [certificationNumber] });
    if (known.some(({ gradingCompany }) => gradingCompany.toUpperCase() === card.gradingCompany.toUpperCase()))
      return refused("certificate");

    const message = inventoryDraftListingMessageSchema.safeParse({
      schemaVersion: "inventory-draft-listing/v1",
      messageId: rowId,
      authority: { tenantId: context.tenantId, accountId, performedByUserId: context.audit.performedByUserId },
      snapshot: {
        importBatchId: `imb_slab_${id}`,
        importRowId: rowId,
        committedAt: new Date().toISOString(),
        inventoryItemId: itemId,
        catalogItemId: slab.catalogItemId,
        productId: card.productId,
        selectedOptions: [...card.selection],
        storageLocationId: slab.storageLocationId,
        storageLocationName: location.name,
        shipFromCode: location.ship_from_code,
        shipFromAddress: JSON.parse(JSON.stringify(location.ship_from_address ?? null)),
        totalQuantity: 1,
        acquisitionCostAmount: null,
        priceAmount: slab.priceUsd,
        priceCurrencyCode: "USD",
        quantityCap: 1,
      },
    });
    if (!message.success) {
      // A location without a full address can't send anything, so a listing from there would be refused later.
      if (message.error.issues.some(({ path }) => /^(?:shipFrom|storageLocation)/u.test(String(path[1]))))
        return refused("location");
      throw message.error;
    }
    await deps.items.createItem(
      {
        accountId,
        itemIdOverride: itemId,
        catalogItemId: slab.catalogItemId,
        selectedOptions: card.selection,
        certificationNumber,
        storageLocationId: slab.storageLocationId,
        totalQuantity: 1,
      },
      context,
    );
    await enqueueInventoryDraftListingMessage(deps.db, message.data);
    return added;
  }

  return {
    readKnownSlabs: (params) => findCertifiedSlabs(deps.db, params),
    listedSlabItemId: (slab) => listedSlabIds(slab).itemId,
    addListedSlab: async (slab, context) => {
      assert(context.audit.forAccountId === slab.accountId, "Inventory mutation is not authorized.");
      assert(namesOneCard(slab.certificationNumber), "A certification number is required.");
      try {
        return await deps.transaction(context, () => add(slab, context));
      } catch (error) {
        if (error instanceof CertificateInUseError) return refused("certificate");
        throw error;
      }
    },
  };
}
