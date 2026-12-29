import type { PostagePolicy, ProductPhysicalFlag, ShippingOption } from "@chase-sets/product-measures";

export type PostagePolicyPreviewRequest = Readonly<{
  policy: Partial<PostagePolicy>;
  shippingOption: ShippingOption;
  itemSubtotalAmount: string;
  quantity: number;
  unitLengthInches: number;
  unitWidthInches: number;
  unitHeightInches: number;
  unitWeightOunces: number;
  physicalFlags: readonly ProductPhysicalFlag[];
}>;
