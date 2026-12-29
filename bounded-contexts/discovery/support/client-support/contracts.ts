export type DiscoveryProductAssetRole = "source" | "thumbnail" | "search-card" | "catalog-detail";

export interface DiscoveryPublicStandardTermsPreview {
  account_type: string;
  basis_amount: string;
  marketplace_sales_fee_unit_amount: string;
  seller_net_unit_amount: string;
  shipping_allowance_percentage_bps: number;
  source_kind: "public-standard-seller-terms";
  source_label: string;
  schedule_label: string;
  source_updated_at: string;
  resolved_at: string;
}

export interface DiscoveryProductAssetVariant {
  role: DiscoveryProductAssetRole;
  width: number;
  height: number;
  density: 1 | 2 | null;
  mediaType: "image/webp";
  storageKey: string;
  publicUrl: string;
  byteSize: number;
  generatedAt: string;
}

export interface DiscoveryProductAssetSet {
  kind: "product-image";
  sourceHash: string;
  source: DiscoveryProductAssetVariant;
  variants: DiscoveryProductAssetVariant[];
}

export type DiscoveryDisplayBadgeKind = "set-code" | "number" | "rarity" | "variant" | "language";

export interface DiscoveryDisplayBadge {
  kind: DiscoveryDisplayBadgeKind;
  label: string;
}

export interface DiscoverySearchItem {
  catalog_item_id: string;
  slug: string;
  language_code: string;
  title_i18n: unknown;
  title: string;
  subtitle_i18n: unknown;
  subtitle: string | null;
  display_badges: DiscoveryDisplayBadge[];
  /** The card's printing in its game's words, such as Foil; null for a sealed product or when Catalog has none. */
  card_variant: string | null;
  description_i18n: unknown;
  description: string;
  blueprint_id: string | null;
  blueprint_name: string | null;
  status: string;
  category_names: string[];
  category_slugs: string[];
  tags: string[];
  image_urls: string[];
  product_asset_sets: DiscoveryProductAssetSet[];
  image_fallback: DiscoveryImageFallback | null;
  market_summary: DiscoveryMarketSummary | null;
  updated_at: string;
}

export interface DiscoveryImageFallback {
  url: string;
  alt: string;
  usage: "permanent" | "loading-only";
  variants: Record<
    string,
    {
      oneX?: string;
      twoX?: string;
    }
  >;
}

export interface DiscoverySearchResponse {
  items: DiscoverySearchItem[];
  facets: DiscoveryFacetGroup[];
  category_counts: Array<{ slug: string; count: number }>;
  total: number | null;
  count: number;
  nextCursor: string | null;
  retrievalMode: "lexical" | "rescue" | "structured" | "corrected";
  lexicalCount: number | null;
  queryHash: string;
  resultSetKey: string;
  /**
   * Present only when the submitted cursor was rejected (unversioned, malformed, or from
   * another retrieval mode): this response is a fresh first page with full metadata, so
   * callers replace their pages and metadata instead of appending. Absent means paging.
   */
  cursorRestarted?: true;
  /**
   * Present only when Search Interpretation turned words into Filter State: these rows were
   * retrieved for `remainingQuery` under the explicit filters plus `applied`, which lists only
   * newly applied values (an explicit selection the words repeated is not listed). The rows
   * do not page (`nextCursor` is null); continue from the canonical query instead.
   */
  interpretation?: DiscoverySearchInterpretation;
}

/** HTTP-only explanation of a Search Interpretation; never Catalog truth. */
export type DiscoverySearchInterpretation = Readonly<{
  remainingQuery: string;
  applied: readonly DiscoverySearchInterpretationValue[];
}>;

export type DiscoverySearchInterpretationValue =
  | Readonly<{ param: `dimension.${string}`; optionId: string; label: string }>
  | Readonly<{ param: "language"; language: string; label: string }>;

export interface DiscoverySearchSuggestion {
  catalogItemId: string;
  title: string;
  subtitle: string | null;
  slug: string;
  category: string | null;
  /** The card's printing, as in a search result. */
  cardVariant: string | null;
}

export interface DiscoverySearchSuggestionResponse {
  items: DiscoverySearchSuggestion[];
  count: number;
}

export interface DiscoverySimilarItem {
  catalog_item_id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  /** The card's printing, as in a search result. */
  card_variant: string | null;
  image_urls: string[];
  product_asset_sets: DiscoveryProductAssetSet[];
  image_fallback: DiscoveryImageFallback | null;
}

export interface DiscoverySimilarItemsResponse {
  items: DiscoverySimilarItem[];
  count: number;
  mode: "semantic" | "category" | "none";
}

export interface DiscoveryFacetValue {
  id: string;
  label: string;
  count: number;
  selected: boolean;
}

export interface DiscoveryFacetGroup {
  id: string;
  kind: "field" | "reference" | "dimension";
  label: string;
  values: DiscoveryFacetValue[];
}

export interface ProductApplicabilityClause {
  dimensionId: string;
  optionIds: string[];
}

export interface ProductDimension {
  dimensionId: string;
  dimensionName: string;
  valueKind: "unordered" | "ordered" | "numeric";
  required: boolean;
  appliesWhen: ProductApplicabilityClause[];
  allowedOptions: Array<{
    optionId: string;
    code: string;
    label_i18n?: unknown;
    label: string;
    displayOrder: number;
    numericValue: number | null;
    /** Present only on an option that depends on other dimensions' options. */
    appliesWhen?: ProductApplicabilityClause[];
  }>;
}

export interface ProductSchema {
  canonicalDimensionOrder: Array<{ dimensionId: string; dimensionName: string }>;
  dimensions: ProductDimension[];
}

export interface FieldValue {
  fieldId: string;
  fieldName: string;
  value: unknown;
  reference?: DiscoveryReferenceRecordRef | null;
}

export interface DiscoveryReferenceRecordRef {
  referenceId: string;
  typeKey: string;
  key: string;
  name: string;
  attributes: unknown;
  relationships: Array<{
    relationshipType: string;
    referenceId: string;
    reference?: DiscoveryReferenceRecordRef;
  }>;
  status: string;
}

export interface CategoryRef {
  categoryId: string;
  slug: string;
  name: string;
}

export interface DiscoveryProductContentSelectedOption {
  dimensionId: string;
  optionId: string;
}

export interface DiscoveryProductContentItemRef {
  catalog_item_id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  status: string;
  image_urls: string[];
  product_asset_sets: DiscoveryProductAssetSet[];
  image_fallback: DiscoveryImageFallback | null;
}

export interface DiscoveryProductContentLine {
  line_id: string;
  container_catalog_item_id: string;
  container_selected_options: DiscoveryProductContentSelectedOption[] | null;
  container_product_id: string | null;
  container_item: DiscoveryProductContentItemRef | null;
  contained_catalog_item_id: string | null;
  contained_selected_options: DiscoveryProductContentSelectedOption[] | null;
  contained_product_id: string | null;
  contained_item: DiscoveryProductContentItemRef | null;
  quantity: number | null;
  content_type_id: string;
  content_type_label: string;
  inclusion_policy_id: string | null;
  inclusion_policy_label: string | null;
  resolution_status: "resolved" | "unresolved";
  target_lifecycle_status: string | null;
  updated_at: string;
}

export interface DiscoveryItemDetail {
  catalog_item_id: string;
  slug: string;
  language_code: string;
  title_i18n: unknown;
  title: string;
  subtitle_i18n: unknown;
  subtitle: string | null;
  display_badges: DiscoveryDisplayBadge[];
  description_i18n: unknown;
  description: string;
  blueprint_id: string | null;
  blueprint: { blueprintId: string; name: string } | null;
  status: string;
  field_values: FieldValue[];
  categories: CategoryRef[];
  tags: string[];
  image_urls: string[];
  product_asset_sets: DiscoveryProductAssetSet[];
  image_fallback: DiscoveryImageFallback | null;
  product_schema: ProductSchema | null;
  market_summary: DiscoveryMarketSummary | null;
  market_listings: DiscoveryMarketListing[];
  offer_demand_matches: DiscoveryOffer[];
  market_products?: {
    product_id: string;
    lowest_listing_id: string | null;
    best_offer_id: string | null;
  }[];
  market_product_listings?: DiscoveryMarketListing[];
  contents: DiscoveryProductContentLine[];
  included_in: DiscoveryProductContentLine[];
  updated_at: string;
}

export interface DiscoveryMarketSummary {
  lowest_price_amount: string | null;
  lowest_price_currency_code?: string | null;
  active_listing_count: number;
  total_visible_quantity: number;
}

export interface DiscoveryGradedCardDetails {
  gradingCompany: string;
  grade: string;
  certificationNumber: string | null;
  population: {
    populationAtGrade: number | null;
    populationHigher: number | null;
    source: string | null;
    asOf: string | null;
  } | null;
  conditionDescriptors: string[];
  registryVerification?: {
    state: "verified" | "mismatch" | "unavailable";
    provider: string;
    verifiedAt: string | null;
    lookupUrl: string | null;
  } | null;
}

export interface DiscoveryMarketListing {
  listing_id: string;
  listing_slug: string;
  product_slug: string;
  account_id: string;
  catalog_catalog_item_id: string;
  catalog_item_slug?: string | null;
  product_id: string;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  graded_card?: DiscoveryGradedCardDetails | null;
  ship_from_code: string | null;
  price_amount: string;
  price_currency_code: string | null;
  listing_stream_version: number;
  shipping_allowance_percentage_bps: number;
  max_units_per_order?: number | null;
  max_units_per_day?: number | null;
  max_units_per_customer_account?: number | null;
  status: string;
  seller_slug?: string | null;
  seller_listing_availability_status?: "available" | "unavailable";
  seller_listing_availability_reason_category?: string | null;
  seller_listing_available_again_on?: string | null;
  /** Authoritative resume instant (m127); null for indefinite away. */
  seller_available_again_at?: string | null;
  /** At-capacity buyer signal (m127); listing stays visible but unbuyable. */
  seller_at_capacity?: boolean;
  seller_display_name: string | null;
  seller_average_rating?: string | null;
  seller_review_count?: number;
  /** Account badges mirror (m87 badge facts, m108 reputation) -- e.g. "trusted-seller". */
  seller_badges?: readonly string[];
  google_shopping_structured_data_payload?: DiscoveryGoogleShoppingStructuredDataPayload | null;
  visible_quantity: number;
  created_at: string;
  updated_at: string;
}

export interface DiscoveryGoogleShoppingStructuredDataPayload {
  offerId: string;
  title: string;
  description: string;
  link: string;
  imageLink: string;
  priceAmount: string;
  currencyCode: string;
  availability: "in stock" | "out of stock";
  condition: string;
  brand?: string;
  gtin?: string;
  mpn?: string;
  productType?: string;
}

export interface DiscoveryPublicListing extends DiscoveryMarketListing {
  seller_slug: string | null;
  seller_display_name: string | null;
  seller_average_rating?: string | null;
  seller_review_count?: number;
  seller_founder_number?: number | null;
  /** The card's printing, as on a search item. Only the listing and account reads carry it. */
  card_variant?: string | null;
}

// Role-split reputation (m108): as-seller counters reflect reviews authored
// by buyers about this account, as-buyer counters reflect reviews authored by
// sellers -- never blend the two directions.
export interface DiscoveryPublicAccount {
  account_id: string;
  account_slug: string;
  account_display_name: string | null;
  status: string;
  created_at: string | null;
  /** Account badges mirror (m87 badge facts, m108 reputation) -- e.g. "trusted-seller". */
  badges: readonly string[];
  founder_number?: number | null;
  average_rating_as_seller: string | null;
  review_count_as_seller: number;
  rating_count_as_seller: number;
  rating_1_count_as_seller: number;
  rating_2_count_as_seller: number;
  rating_3_count_as_seller: number;
  rating_4_count_as_seller: number;
  rating_5_count_as_seller: number;
  average_rating_as_buyer: string | null;
  review_count_as_buyer: number;
  rating_count_as_buyer: number;
  rating_1_count_as_buyer: number;
  rating_2_count_as_buyer: number;
  rating_3_count_as_buyer: number;
  rating_4_count_as_buyer: number;
  rating_5_count_as_buyer: number;
  /** Null when only a bounded count was asked for and the account has more than the bound. */
  active_listing_count: number | null;
  updated_at: string;
  reviews: { items: DiscoveryPublicAccountReview[]; total: number };
  /** One page of the account's visible Listings. */
  listings: DiscoveryPublicListing[];
  /** `listingsAfter` for the next page of Listings; null on the last one. */
  next_listing_cursor: string | null;
}

export interface DiscoveryPublicAccountReview {
  review_id: string;
  author_account_id: string;
  author_display_name: string | null;
  author_role: string;
  rating: number;
  feedback: string | null;
  submitted_at: string | null;
  updated_at: string;
  // Subject reply mirror (m108): a single threaded response.
  reply_feedback: string | null;
  reply_status: string | null;
  reply_submitted_at: string | null;
  scoring_disposition?: "included" | "context-only" | null;
  disposition_reason_code?: string | null;
  resolution_context?: "seller" | "buyer" | "carrier" | "platform" | "shared" | "undetermined" | null;
  remedy_kind?: "refund" | "replacement" | "return" | "cancellation" | null;
}

export interface DiscoverySitemapUrl {
  path: string;
  updated_at: string;
}

/**
 * Sitemap coverage is paginated per entity kind so no crawlable URL is silently
 * dropped once a kind grows past a single sitemap page.
 */
export type DiscoverySitemapEntityKind = "items" | "categories" | "sellers" | "listings" | "sets";

export type DiscoverySitemapEntityCounts = Readonly<Record<DiscoverySitemapEntityKind, number>>;

export interface DiscoveryAccountOfferMatch {
  offer_id: string;
  buyer_account_id: string;
  buyer_display_name: string | null;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  price_amount: string;
  price_currency_code: string;
  offer_stream_version: number;
  listing_price_amount: string;
  listing_price_currency_code: string;
  listing_stream_version: number;
  quantity_requested: number;
  status: string;
  accepted_seller_account_id: string | null;
  accepted_at: string | null;
  buyer_slug?: string | null;
  buyer_average_rating?: string | null;
  buyer_review_count?: number;
  seller_available_quantity: number;
  can_fulfill: boolean;
  in_sell_list: boolean;
  created_at: string;
  updated_at: string;
}

export interface DiscoveryOffer {
  offer_id: string;
  buyer_account_id: string;
  buyer_display_name: string | null;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  price_amount: string;
  price_currency_code: string | null;
  offer_stream_version: number;
  quantity_requested: number;
  status: string;
  accepted_seller_account_id: string | null;
  accepted_at: string | null;
  buyer_slug?: string | null;
  buyer_average_rating?: string | null;
  buyer_review_count?: number;
  public_standard_terms_preview?: DiscoveryPublicStandardTermsPreview | null;
  created_at: string;
  updated_at: string;
}

export interface DiscoverySellerInventoryItem {
  item_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  storage_location_name: string;
  ship_from_code: string;
  available_quantity: number;
}

export interface DiscoveryListingTermsPreview {
  marketplace_sales_fee_unit_amount: string;
  seller_net_unit_amount: string;
  shipping_allowance_percentage_bps: number;
  source_label: string;
  schedule_label: string;
  source_updated_at: string;
  resolved_at: string;
}

export interface DiscoveryAccountOfferMatchWithTerms extends DiscoveryAccountOfferMatch {
  acceptance_terms: DiscoveryListingTermsPreview | null;
}

export interface DiscoveryItemDetailSellerOverlay {
  accountOfferMatches: DiscoveryAccountOfferMatchWithTerms[];
  sellerInventoryItems: DiscoverySellerInventoryItem[];
  hasListingStockLocation: boolean;
  selectedSellerListing: DiscoveryMarketListing | null;
}
