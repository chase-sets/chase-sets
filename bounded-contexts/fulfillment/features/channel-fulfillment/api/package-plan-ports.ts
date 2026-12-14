import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { PostagePolicy, ProductMeasureSnapshot } from "@chase-sets/product-measures";

export type ChannelPackagePlanPorts = Readonly<{
  postagePolicyResolver: () => Promise<PostagePolicy>;
  productMeasureResolver: (productIds: readonly string[]) => Promise<
    readonly Readonly<{
      product_id: string;
      measure_snapshot: ProductMeasureSnapshot | null;
    }>[]
  >;
  storageLocationShipFromResolver: (
    storageLocationId: string,
    sellerAccountId: string,
  ) => Promise<Readonly<{
    ship_from_address: AddressSnapshot;
    name: string;
    ship_from_code: string;
  }> | null>;
}>;
