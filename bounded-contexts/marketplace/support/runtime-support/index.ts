import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import type { ObjectStorage } from "@chase-sets/object-storage";
import type { CommercialTermsResolver } from "../../api";
import type { ListingEvidencePolicyEvaluator } from "../../features/listings/api/evidence-requirement-resolver";
import type { ListingPhotoImageWork } from "../../features/listings/api/listing-photo-line";
import type { MarketplaceGradedCardDetails } from "../../features/listings/domain/domain";
import type { ListingPhotoDelivery } from "../../features/listings/domain/listing-photo-urls";
import type { ManagedOfferPricing } from "../../features/offers/api/managed-authority";
import type { MarketplaceOfferLifecycleAdmission } from "../../features/offers/api/lifecycle-admission";
import type { OfferOrderAdmissionCapability } from "../../features/offers/domain/order-admission";
import type { ListingTargetAuthority } from "../../features/listings/api/target-contracts";

export type ListingPhotoStorage = Readonly<{
  publicDelivery?: ListingPhotoDelivery;
  getObject: ObjectStorage["getObject"];
  putObject(
    input: Readonly<{
      key: string;
      body: Uint8Array;
      contentType: string;
      cacheControl?: string;
    }>,
  ): Promise<Readonly<{ key: string; publicUrl: string }>>;
  /** Removes the files of an upload that failed part way; optional so non-storage wiring still constructs. */
  deleteObjects?: (keys: readonly string[]) => Promise<void>;
}>;

/**
 * Inventory's answer for one item its account owns: what its own history records. A Listing created from an
 * Inventory snapshot writes these facts into the account's supply row, so the quantity comes with the version of the
 * item's stream it was read at.
 */
export type InventoryItemGradedCardAuthority = Readonly<{
  resolve(input: Readonly<{ accountId: string; inventoryItemId: string }>): Promise<Readonly<{
    gradedCard: MarketplaceGradedCardDetails | null;
    selectedOptions: readonly { dimensionId: string; optionId: string }[];
    catalogItemId: string;
    productId: string;
    storageLocationId: string;
    totalQuantity: number;
    acquisitionCostAmount: string | null;
    acquisitionCostCurrencyCode: string | null;
    streamVersion: number;
  }> | null>;
}>;

/**
 * Inventory's answer for what an item its account owns records now: the item facts a Listing created from an
 * Inventory snapshot must match, and the location it writes into the account's supply rows.
 */
export type InventoryCurrentItemAuthority = Readonly<{
  resolve(
    input: Readonly<{ accountId: string; inventoryItemId: string }>,
    context: EventStoreContext,
  ): Promise<Readonly<{
    catalogItemId: string;
    productId: string;
    storageLocation: Readonly<{
      storageLocationId: string;
      name: string;
      shipFromCode: string;
      shipFromAddress: AddressSnapshot;
      status: "active" | "retired";
    }>;
    totalQuantity: number;
    availableQuantity: number;
    acquisitionCostAmount: string | null;
    acquisitionCostCurrencyCode: string | null;
  }> | null>;
}>;

/**
 * Channels' answer for an item that was added from a seller's listing elsewhere. It may not go on sale here while that
 * listing can still sell it, or sold it, without a sale being counted here.
 */
export type OutsideListingAuthority = Readonly<{
  mayGoOnSale(input: Readonly<{ accountId: string; inventoryItemId: string }>): Promise<boolean>;
}>;

export type MarketplaceRuntimeDeps = Readonly<{
  listingTargetAuthority?: ListingTargetAuthority;
  /** Absent keeps Listing creation from an Inventory snapshot closed. */
  inventoryItemGradedCardAuthority?: InventoryItemGradedCardAuthority;
  /** Absent keeps Listing creation from an Inventory snapshot through `POST /listings` closed. */
  inventoryCurrentItemAuthority?: InventoryCurrentItemAuthority;
  /** Absent where Channels is not mounted: nothing was added from a listing elsewhere. */
  outsideListingAuthority?: OutsideListingAuthority;
  eventStore: EventStore;
  checkpointStore: ProjectionCheckpointStore;
  db: PgQueryable;
  commercialTermsResolver: CommercialTermsResolver;
  listingPhotoStorage?: ListingPhotoStorage;
  /** Absent, Marketplace still works on one photo at a time, but shares no limit with other contexts. */
  listingPhotoImageWork?: ListingPhotoImageWork;
  /** The marketplace-owned platform-policy runtime; absent falls back to compiled policy defaults. */
  policies?: Pick<PolicyRuntime, "resolvePolicy">;
  listingEvidencePolicyEvaluator?: ListingEvidencePolicyEvaluator;
  managedOfferPricing?: ManagedOfferPricing;
  /** Absent keeps Pause, Resume and Withdraw closed. */
  offerLifecycleAdmission?: MarketplaceOfferLifecycleAdmission;
  /** Absent refuses every acceptance, like `not-mounted`. Only the API host binds it: the worker accepts no Offers. */
  offerOrderAdmission?: OfferOrderAdmissionCapability;
}>;
