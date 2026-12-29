/** The shipped Listing carrier every browser, MCP, Discovery, Checkout and Pricing command sends. */
export interface MarketplaceListingAttemptInput {
  idempotencyKey: string;
  requestHash?: string;
}

export interface MarketplaceCreateListingInput extends MarketplaceListingAttemptInput {
  inventoryItemId: string;
  priceAmount: string;
  priceCurrencyCode: string;
  /** Null offers everything in stock, including stock added later. */
  quantityCap: number | null;
  purchaseLimits?: Readonly<{
    maxUnitsPerOrder?: number | null;
    maxUnitsPerDay?: number | null;
    maxUnitsPerCustomerAccount?: number | null;
  }> | null;
  inventorySnapshot?: unknown;
  listingIdOverride?: string;
}
