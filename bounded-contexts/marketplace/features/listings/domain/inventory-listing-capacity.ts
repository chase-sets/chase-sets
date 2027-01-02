import { isListingOffered } from "./domain";
import { MarketplaceListingDomainError } from "./listing-error";
import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core/domain";

export type InventoryListingCapacityState = Readonly<{
  inventoryItemId: string | null;
  listingIds: readonly string[];
}>;

export const initialInventoryListingCapacityState: InventoryListingCapacityState = {
  inventoryItemId: null,
  listingIds: [],
};

export type RegisterInventoryListingsCommand = Readonly<{
  type: "RegisterInventoryListings";
  inventoryItemId: string;
  listingIds: readonly string[];
}>;

export type CommitInventoryListingCapacityCommand = Readonly<{
  type: "CommitInventoryListingCapacity";
  inventoryItemId: string;
  listingId: string;
  quantityCap: number;
}>;

export type InventoryListingCapacityCommand = RegisterInventoryListingsCommand | CommitInventoryListingCapacityCommand;

export type InventoryListingsRegisteredEvent = DomainEvent<
  "marketplace.inventory-listings.registered",
  Readonly<{ inventoryItemId: string; listingIds: string[] }>
>;

export type InventoryListingCapacityCommittedEvent = DomainEvent<
  "marketplace.inventory-listing-capacity.committed",
  Readonly<{ inventoryItemId: string; listingId: string; quantityCap: number }>
>;

export type InventoryListingCapacityEvent = InventoryListingsRegisteredEvent | InventoryListingCapacityCommittedEvent;

function normalizeInventoryItemId(value: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new MarketplaceListingDomainError("command-rejected", "Inventory item id is required for listing capacity.");
  }
  return normalized;
}

function normalizeListingIds(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
}

function assertInventoryItem(state: InventoryListingCapacityState, inventoryItemId: string): void {
  if (state.inventoryItemId !== null && state.inventoryItemId !== inventoryItemId) {
    throw new MarketplaceListingDomainError(
      "command-rejected",
      "Inventory listing capacity cannot span inventory items.",
    );
  }
}

export const decideInventoryListingCapacity: AggregateDecider<
  InventoryListingCapacityState,
  InventoryListingCapacityCommand,
  InventoryListingCapacityEvent
> = (state, command) => {
  const inventoryItemId = normalizeInventoryItemId(command.inventoryItemId);
  assertInventoryItem(state, inventoryItemId);

  switch (command.type) {
    case "RegisterInventoryListings": {
      const known = new Set(state.listingIds);
      const additions = normalizeListingIds(command.listingIds).filter((listingId) => !known.has(listingId));
      return additions.length === 0
        ? []
        : [{ type: "marketplace.inventory-listings.registered", data: { inventoryItemId, listingIds: additions } }];
    }
    case "CommitInventoryListingCapacity": {
      if (!Number.isInteger(command.quantityCap) || command.quantityCap <= 0) {
        throw new MarketplaceListingDomainError(
          "command-rejected",
          "Listing quantity cap must be a positive whole number.",
        );
      }
      const listingId = command.listingId.trim();
      if (!listingId) {
        throw new MarketplaceListingDomainError("command-rejected", "Listing id is required for inventory capacity.");
      }
      return [
        {
          type: "marketplace.inventory-listing-capacity.committed",
          data: { inventoryItemId, listingId, quantityCap: command.quantityCap },
        },
      ];
    }
  }
};

export const evolveInventoryListingCapacity: AggregateEvolver<
  InventoryListingCapacityState,
  InventoryListingCapacityEvent
> = (state, event) => ({
  inventoryItemId: event.data.inventoryItemId,
  listingIds: [
    ...new Set([
      ...state.listingIds,
      ...(event.type === "marketplace.inventory-listings.registered" ? event.data.listingIds : [event.data.listingId]),
    ]),
  ].sort(),
});

export function inventoryListingCapacityStreamId(inventoryItemId: string): string {
  return `marketplace.inventory-listing-capacity-${inventoryItemId.trim()}`;
}

type ListedQuantity = Readonly<{ status: string; pauseReason?: string | null; quantityCap: number }>;

/** A Listing that waits for photos offers its units too, on its seller's channels. */
const offeredQuantityCaps = (listings: readonly ListedQuantity[]) =>
  listings.filter(isListingOffered).map((listing) => listing.quantityCap);

/**
 * Whether an item's offered Listings can all stay on sale. Every cap is in stock, or one Listing is on sale and
 * some stock is left: a Listing sells the lower of its cap and that stock, so a partly sold one sells the rest.
 */
export function activeListingsFit(listings: readonly ListedQuantity[], sellableQuantity: number): boolean {
  const caps = offeredQuantityCaps(listings);
  return caps.reduce((total, cap) => total + cap, 0) <= sellableQuantity || (caps.length === 1 && sellableQuantity > 0);
}

/** What an item's offered Listings leave unoffered. Below zero when they already offer more than is left. */
export function unofferedQuantity(activeListings: readonly ListedQuantity[], sellableQuantity: number): number {
  return offeredQuantityCaps(activeListings).reduce((left, cap) => left - cap, sellableQuantity);
}

/** `offersMore` is a command that puts units on sale for the first time, and those must all be in stock. */
export function assertActiveListingCapacity(
  listings: readonly ListedQuantity[],
  sellableQuantity: number,
  offersMore: boolean,
): void {
  const fits = offersMore
    ? offeredQuantityCaps(listings).reduce((total, cap) => total + cap, 0) <= sellableQuantity
    : activeListingsFit(listings, sellableQuantity);
  if (!fits) {
    throw new MarketplaceListingDomainError(
      "quantity-exceeds-stock",
      "Active listing quantity caps cannot exceed current sellable inventory.",
    );
  }
}
