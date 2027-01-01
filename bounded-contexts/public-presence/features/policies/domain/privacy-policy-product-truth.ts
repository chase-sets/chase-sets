import type { PublicPolicyArtifact } from "./policy-artifact";
import { policyPlainText } from "./policy-markup";

/**
 * The explicit classification registry that sits between the code-shape
 * product-truth inventory and the Privacy Policy candidate.
 *
 * Every derived source fact carries exactly one stable binding tuple:
 *
 *   factId -> { noticeBoundary, factFamily } -> exact evidence refs
 *          -> source-entailed factual summary -> consuming Privacy section ids
 *
 * The classification is a closed pair, and every default arm is failure:
 * missing, orphan, duplicate, multiply classified, unresolved, stale,
 * unknown-family, and unknown-boundary bindings are all violations. An
 * operator-only fact stays counsel-visible in the review manifest and is
 * proved OUTSIDE the consumer disclosure boundary rather than omitted.
 *
 * This module is pure data plus pure evaluation. It imports no Node built-in,
 * so the Privacy artifact — and therefore the /privacy route bundle — can
 * consume it. Derivation itself lives in
 * ../integrations/privacy-product-truth-inventory.mjs and runs only in tests
 * and the policy compiler.
 */

export const privacyNoticeBoundaries = ["consumer-notice", "operator-only"] as const;
export type PrivacyNoticeBoundary = (typeof privacyNoticeBoundaries)[number];

export const privacyFactFamilies = [
  "first-party-cookie",
  "web-storage",
  "provider-injected-client-storage",
  "cache-storage",
  "social-provider-profile",
  // Seller data Chase Sets reads from a marketplace account the seller connects.
  "connected-seller-account",
] as const;
export type PrivacyFactFamily = (typeof privacyFactFamilies)[number];

export type PrivacyProductTruthClassification = Readonly<{
  noticeBoundary: PrivacyNoticeBoundary;
  factFamily: PrivacyFactFamily;
}>;

/**
 * Which Privacy section consumes a fact, and which derived tokens that
 * section's operative copy must actually disclose. Every required token must
 * itself be entailed by the derived inventory fact, so a disclosure
 * requirement can never be a hand-invented claim.
 */
export type PrivacyProductTruthDisclosure = Readonly<{
  sectionId: string;
  requiredTokens: readonly string[];
  /**
   * The section's own plain words for a token it does not print, such as "Your cart" for a cookie's name. The phrase
   * must appear in the section exactly; the token must still be entailed by the evidence.
   */
  wording?: Readonly<Record<string, string>>;
}>;

/**
 * A consumer fact the published text leaves out. It is not a pass: the section's review manifest must ask the question
 * that starts with `openQuestion`, and the entry must go once the text discloses the fact.
 */
export type PrivacyProductTruthGap = Readonly<{
  sectionId: string;
  openQuestion: string;
  /** Words that would disclose the fact, so an entry that is out of date fails. */
  disclosedBy: readonly string[];
}>;

export type PrivacyProductTruthBinding = Readonly<{
  factId: string;
  classification: PrivacyProductTruthClassification;
  inventorySubject: string;
  evidenceRefs: readonly string[];
  factualSummary: string;
  disclosures: readonly PrivacyProductTruthDisclosure[];
  gaps?: readonly PrivacyProductTruthGap[];
}>;

export type PrivacyExternalClientPackageClassification = Readonly<{
  /**
   * `client-script-loader` means the package's job is to fetch and execute a
   * provider-controlled script in the visitor's browser, so the surfaces that
   * call it are provider-injected client-storage surfaces. `bundled-library`
   * means the package's code ships inside the Chase Sets bundle (or runs only
   * on the server) and injects no external script.
   */
  kind: "client-script-loader" | "bundled-library";
  reason: string;
  /** Absolute external origins the loader is permitted to fetch from, matched
   *  against committed CSP `script-src`/`frame-src` policy. */
  scriptOrigins?: readonly string[];
}>;

/**
 * Every non-workspace package imported by a consumer-route-reachable
 * production module must be classified here. A dependency added upstream
 * cannot default to handled: an unclassified package makes the inventory
 * indeterminate, which fails the binding integrity evaluation.
 */
export const privacyExternalClientPackageClassifications: Readonly<
  Record<string, PrivacyExternalClientPackageClassification>
> = {
  "@stripe/stripe-js": {
    kind: "client-script-loader",
    reason: "Stripe.js loader: fetches and executes Stripe's own browser script on the calling surface.",
    scriptOrigins: ["https://js.stripe.com"],
  },
  "@stripe/connect-js": {
    kind: "client-script-loader",
    reason:
      "Stripe Connect.js loader: fetches and executes Stripe's own embedded-component browser scripts on the calling surface.",
    scriptOrigins: ["https://connect-js.stripe.com", "https://js.stripe.com"],
  },
  "@aws-sdk/client-s3": {
    kind: "bundled-library",
    reason: "Server-side object-storage client; never reaches the browser.",
  },
  "@base-ui/react": {
    kind: "bundled-library",
    reason: "Headless React primitives bundled into the app; loads no external script.",
  },
  "@opentelemetry/api": { kind: "bundled-library", reason: "Server-side telemetry API; never reaches the browser." },
  "@opentelemetry/auto-instrumentations-node": {
    kind: "bundled-library",
    reason: "Node-only auto-instrumentation; never reaches the browser.",
  },
  "@opentelemetry/exporter-metrics-otlp-http": {
    kind: "bundled-library",
    reason: "Server-side OTLP metrics exporter; never reaches the browser.",
  },
  "@opentelemetry/exporter-trace-otlp-http": {
    kind: "bundled-library",
    reason: "Server-side OTLP trace exporter; never reaches the browser.",
  },
  "@opentelemetry/resources": {
    kind: "bundled-library",
    reason: "Server-side telemetry resource helper; never reaches the browser.",
  },
  "@opentelemetry/sdk-metrics": {
    kind: "bundled-library",
    reason: "Server-side telemetry SDK; never reaches the browser.",
  },
  "@opentelemetry/sdk-node": { kind: "bundled-library", reason: "Node-only telemetry SDK; never reaches the browser." },
  hono: { kind: "bundled-library", reason: "Server-side HTTP router; never reaches the browser." },
  "lucide-react": {
    kind: "bundled-library",
    reason: "Icon components bundled into the app; loads no external script.",
  },
  motion: { kind: "bundled-library", reason: "Animation library bundled into the app; loads no external script." },
  pg: { kind: "bundled-library", reason: "Server-side PostgreSQL driver; never reaches the browser." },
  react: { kind: "bundled-library", reason: "UI runtime bundled into the app; loads no external script." },
  "react-router": {
    kind: "bundled-library",
    reason: "Routing runtime bundled into the app; loads no external script.",
  },
  sharp: { kind: "bundled-library", reason: "Server-side image processing; never reaches the browser." },
  ulid: { kind: "bundled-library", reason: "Identifier helper bundled into the app; loads no external script." },
  zod: { kind: "bundled-library", reason: "Schema validation bundled into the app; loads no external script." },
};

const cookiesSection = "cookies-and-analytics";
const sourcesSection = "data-categories-and-sources";
const connectedSection = "connected-marketplaces";
const recipientsSection = "recipients-and-disclosures";

const stripePages = "Pages for payments and payout setup load scripts from Stripe";
const ebayDetailsKept = "We keep listing, order, item, price and fee details";

function cookieBinding(
  factId: string,
  subject: string,
  evidenceRefs: readonly string[],
  factualSummary: string,
  wording: string,
): PrivacyProductTruthBinding {
  return {
    factId,
    classification: { noticeBoundary: "consumer-notice", factFamily: "first-party-cookie" },
    inventorySubject: subject,
    evidenceRefs,
    factualSummary,
    disclosures: [{ sectionId: cookiesSection, requiredTokens: [subject], wording: { [subject]: wording } }],
  };
}

/**
 * Consumer facts the Corten marketplace now serves. The code-shape inventory
 * reads Git-tracked TypeScript reachable from a TypeScript route, and
 * marketplace-web's routes are metadata only, so it no longer derives these.
 * This list is their whole authority, keyed by fact id: a binding listed here
 * must cite exactly these refs, and each ref's cited lines must still carry its
 * token, so a ref to a file that no longer carries the behaviour fails. Every
 * required disclosure token must also appear in the cited lines (route
 * parameters compare by position: `:paymentId` and `{id}` are the same), so a
 * disclosure requirement still cannot assert what the source does not say.
 * If the inventory derives one of these facts again, the binding must move
 * back to derived evidence.
 */
// The compiler resolves the unique token in the named file. Include adjacent
// lines only when the evidence spans more than the token's own line.
export type PrivacyPilotEvidence = Readonly<{ ref: string; token: string; before?: number; after?: number }>;

export type PrivacyPilotEvidencedFact = Readonly<{
  factId: string;
  reason: string;
  followUp?: string;
  evidence: readonly PrivacyPilotEvidence[];
}>;

const pilotMarketplace = "deployables/corten-pilot/marketplace/src";
// Channels' eBay seller connection is not a browser surface, so no inventory
// family derives it; its reads are evidenced here the same way.
const ebayConnection = "bounded-contexts/channels/features/ebay-connection";
const ebayOrders = "bounded-contexts/channels/features/ebay-orders";
const tcgplayerOrders = "bounded-contexts/channels/features/tcgplayer-orders";
const fulfillmentObservations = "bounded-contexts/channels/features/order-fulfillment-observations";
const connectorFeed = "bounded-contexts/channels/features/connector-feed";
const accountClosure = "bounded-contexts/channels/features/account-closure";
const channelFulfillment = "bounded-contexts/fulfillment/features/channel-fulfillment";
const pilotAdmin = "deployables/corten-pilot/admin/src";
const channelAddressUse: PrivacyPilotEvidence = {
  ref: `${channelFulfillment}/api/postage.ts#address-use`,
  token: "async function addressed(",
  before: 23,
  after: 125,
};
// The TypeScript inventory still derives Identity's writer. The Rust writers for
// the same subject supplement those mandatory refs; they do not replace them.
export const colorModeWriters: readonly PrivacyPilotEvidence[] = [
  {
    ref: `deployables/corten-pilot/platform/src/session.rs#mode-cookie`,
    token: 'const COLOR_MODE_COOKIE: &str = "chase_sets_color_mode"',
  },
  {
    ref: `deployables/corten-pilot/platform/src/session.rs#mode-writer`,
    token: "cookie::SetCookie::new(COLOR_MODE_COOKIE, self.as_str())",
  },
  {
    ref: `deployables/corten-pilot/platform/src/ui/appearance.rs#account-mode`,
    token: "response.with_cookie(current.color_mode.preference_cookie(proto))",
  },
  {
    ref: `deployables/corten-pilot/public/src/home.rs#guest-mode`,
    token: "response.with_cookie(mode.preference_cookie(config.proto()))",
  },
];
const stripeLoaderUrl: PrivacyPilotEvidence = {
  ref: `${pilotMarketplace}/views/stripe.js#stripe-loader`,
  token: "https://js.stripe.com/endive/stripe.js",
};
const stripeCspOrigin: PrivacyPilotEvidence = {
  ref: `${pilotMarketplace}/app.rs#stripe-csp`,
  token: 'STRIPE_JS: &str = "https://js.stripe.com"',
};
const connectLoaderUrl: PrivacyPilotEvidence = {
  ref: `${pilotMarketplace}/views/stripe.js#connect-loader`,
  token: "https://connect-js.stripe.com/v1.0/connect.js",
};
const connectScriptAdded: PrivacyPilotEvidence = {
  ref: `${pilotMarketplace}/views/connect_surface.js#connect-script`,
  token: "script.src = connectScriptUrl()",
};
const connectCspOrigin: PrivacyPilotEvidence = {
  ref: `${pilotMarketplace}/app.rs#connect-csp`,
  token: 'CONNECT_JS: &str = "https://connect-js.stripe.com"',
};
const payoutSetupRoute: PrivacyPilotEvidence = {
  ref: `${pilotMarketplace}/app.rs#payout-route`,
  token: '"/account/desk/settings"',
};
const payoutSetupArea: PrivacyPilotEvidence = {
  ref: `${pilotMarketplace}/app.rs#payout-policy`,
  before: 2,
  token: "stripe_connect(p)",
};

export const privacyPilotEvidencedFacts: readonly PrivacyPilotEvidencedFact[] = [
  {
    factId: "provider-loader-stripe-js-confirmation-card",
    reason: "The Corten marketplace's payment step loads Stripe.js on the account and guest payment pages.",
    evidence: [
      { ref: `${pilotMarketplace}/views/payment_entry.js#stripe-load`, token: "await loadStripe()" },
      stripeLoaderUrl,
      { ref: `${pilotMarketplace}/app.rs#payment-route`, token: '"/account/payments/{id}"' },
      { ref: `${pilotMarketplace}/app.rs#guest-payment-route`, token: '"/checkout/payments/{id}"' },
      { ref: `${pilotMarketplace}/app.rs#payment-policy`, token: "views::PAYMENT).policy(stripe)" },
      { ref: `${pilotMarketplace}/app.rs#guest-payment-policy`, token: "views::GUEST_PAYMENT).policy(stripe)" },
      stripeCspOrigin,
    ],
  },
  {
    factId: "provider-loader-stripe-js-setup-card",
    reason: "The Corten marketplace's Add payment method step loads Stripe.js on the saved payment methods page.",
    evidence: [
      { ref: `${pilotMarketplace}/views/payment_setup.js#stripe-load`, token: "await loadStripe()" },
      stripeLoaderUrl,
      { ref: `${pilotMarketplace}/app.rs#payment-methods-route`, token: '"/account/payment-methods"' },
      { ref: `${pilotMarketplace}/app.rs#payment-methods-policy`, token: "views::PAYMENT_METHODS).policy(stripe)" },
      stripeCspOrigin,
    ],
  },
  {
    factId: "provider-loader-stripe-js-deferred-payment",
    reason: "The Corten marketplace's checkout page loads Stripe.js to confirm a new card on Pay now.",
    evidence: [
      { ref: `${pilotMarketplace}/views/checkout_page.js#stripe-load`, token: "await loadStripe()" },
      stripeLoaderUrl,
      { ref: `${pilotMarketplace}/app.rs#buy-route`, token: '"/checkout/buy/session/{id}"' },
      { ref: `${pilotMarketplace}/app.rs#checkout-policy`, token: "views::CHECKOUT).policy(stripe)" },
      stripeCspOrigin,
    ],
  },
  {
    factId: "provider-loader-connect-js-payout-setup-page",
    reason: "The Corten marketplace's payout setup page mounts Stripe's Connect onboarding component.",
    evidence: [
      { ref: `${pilotMarketplace}/views/connect_surface.js#onboarding`, token: 'return "account-onboarding"' },
      connectScriptAdded,
      connectLoaderUrl,
      payoutSetupRoute,
      payoutSetupArea,
      connectCspOrigin,
    ],
  },
  {
    factId: "provider-loader-connect-js-notification-banner",
    reason: "The Corten marketplace's payout setup page mounts Stripe's Connect notification banner.",
    evidence: [
      {
        ref: `${pilotMarketplace}/views/connect_surface.js#notification-banner`,
        token: 'return "notification-banner"',
      },
      connectScriptAdded,
      connectLoaderUrl,
      payoutSetupRoute,
      payoutSetupArea,
      connectCspOrigin,
    ],
  },
  {
    factId: "cache-storage-marketplace-pwa",
    reason: "The Corten marketplace registers Corten's service worker, which leaves the private paths to the network.",
    followUp: "https://github.com/chase-sets/chase-sets/issues/12095",
    evidence: [
      { ref: `${pilotMarketplace}/app.rs#worker-route`, token: "/service-worker.js" },
      { ref: `${pilotMarketplace}/app.rs#network-only`, token: "const NETWORK_ONLY", after: 11 },
      { ref: `${pilotMarketplace}/app.rs#pwa`, token: "fn pwa() -> corten::pwa::Pwa" },
      { ref: `${pilotMarketplace}/app.rs#register-pwa`, token: ".pwa(pwa())" },
    ],
  },
  {
    factId: "cache-storage-admin-pwa",
    reason:
      "The Corten admin registers Corten's service worker, which leaves sign-in, the API and health to the network.",
    evidence: [
      { ref: `${pilotAdmin}/site.rs#network-only`, token: "const NETWORK_ONLY", after: 9 },
      { ref: `${pilotAdmin}/site.rs#pwa`, token: "pub fn pwa() -> corten::pwa::Pwa" },
      { ref: `${pilotAdmin}/app.rs#register-pwa`, token: ".pwa(crate::site::pwa())" },
    ],
  },
  {
    factId: "web-storage-recent-searches",
    reason: "The Corten marketplace's header search keeps the visitor's recent search terms in localStorage.",
    evidence: [
      {
        ref: `${pilotMarketplace}/views/header_search.js#recent-key`,
        token: 'const RECENT = "chase-sets:marketplace:recent-searches";',
      },
      {
        ref: `${pilotMarketplace}/views/header_search.js#recent-write`,
        token: "localStorage.setItem(RECENT, JSON.stringify(recent))",
      },
    ],
  },
  {
    factId: "web-storage-shipment-recovery",
    reason:
      "The Corten marketplace's packing form remembers a shipment change's attempt in sessionStorage before it is sent.",
    evidence: [
      {
        ref: `${pilotMarketplace}/views/packing.js#shipment-key`,
        token: "`shipment-mutation/v1:${encodeURIComponent(account)}:${encodeURIComponent(shipment)}`",
      },
      { ref: `${pilotMarketplace}/views/packing.js#shipment-record`, token: "const record = {", after: 6 },
      {
        ref: `${pilotMarketplace}/views/packing.js#shipment-write`,
        token: "window.sessionStorage.setItem(key(account, shipment), JSON.stringify(record))",
      },
    ],
  },
  {
    factId: "web-storage-registration-method",
    reason:
      "The Corten marketplace's sign-up page keeps the sign-up method a link chose in sessionStorage until the page it opens reads it.",
    evidence: [
      {
        ref: `${pilotMarketplace}/views/register_analytics.js#chosen-key`,
        token: 'const CHOSEN = "chase-sets:registration-chosen";',
      },
      {
        ref: `${pilotMarketplace}/views/register_analytics.js#chosen-write`,
        token: "sessionStorage.setItem(CHOSEN, method)",
      },
      {
        ref: `${pilotMarketplace}/views/register_analytics.js#chosen-read`,
        token: "sessionStorage.removeItem(CHOSEN)",
      },
    ],
  },
  {
    factId: "cookie-corten-notice",
    reason:
      "Corten carries a saved change's confirmation to the next page in a one-minute cookie when the app redirects with a notice.",
    evidence: [
      {
        ref: "deployables/corten-pilot/platform/src/ui/appearance.rs#notice-cookie",
        token: "one-minute __Host-corten-notice",
        after: 2,
      },
    ],
  },
  {
    factId: "web-storage-corten-notice",
    reason: "When the page a notice lands on has to reload, Corten's script keeps the notice in sessionStorage.",
    evidence: [
      {
        ref: "deployables/corten-pilot/platform/src/ui/appearance.rs#notice-storage",
        token: "in sessionStorage as corten-notice",
        after: 1,
      },
    ],
  },
  {
    factId: "ebay-listing-census",
    reason:
      "With the listing scope a seller grants, Channels reads every active eBay listing on the connected account, including ones made outside Chase Sets, keeps a hash of each custom label rather than the label, stores the check's results and records each check's call reservation.",
    evidence: [
      {
        ref: `${ebayConnection}/domain/oauth.ts#listing-scope`,
        token: '...(publication ? ["sell.inventory", "sell.listing.read", "sell.fulfillment"] : []),',
      },
      {
        ref: `${ebayConnection}/api/legacy-discovery.ts#listing-search`,
        token: "ebayHosts(environment).listings + listingSearchPath;",
      },
      { ref: `${ebayConnection}/api/legacy-discovery.ts#listing-fields`, token: "const listingFields = `", after: 22 },
      { ref: `${ebayConnection}/api/legacy-discovery.ts#sku-hash`, token: "variation: sku && hash(sku)," },
      { ref: `${ebayConnection}/domain/listing-matches.ts#census-row`, token: "title: listing.title,", after: 8 },
      {
        ref: `${ebayConnection}/read-model/listing-census-budget.ts#reservations`,
        token: "CREATE TABLE IF NOT EXISTS channels_ebay_listing_census_reservations (",
        after: 4,
      },
      {
        ref: `${ebayConnection}/read-model/binding.ts#closed-account-checks`,
        token: "export async function forgetEbaySeller(",
        before: 1,
        after: 1,
      },
    ],
  },
  {
    factId: "ebay-location-creation",
    reason:
      "When a seller asks for a new eBay location during setup, Channels sends eBay the storage location's name, postal code and country, and nothing else about it.",
    evidence: [
      {
        ref: `${ebayConnection}/api/setup-location.ts#location-body`,
        token: "const body = JSON.stringify({",
        after: 5,
      },
      {
        ref: `${ebayConnection}/api/setup-location.ts#location-address`,
        token: "/sell/inventory/v1/location/${key}`;",
      },
    ],
  },
  {
    factId: "ebay-order-lines",
    reason:
      "With the order scope a seller grants, Channels reads the connected account's eBay orders, takes only the order line facts its parser returns, and stores a line only when it sold a listing the seller manages in Chase Sets.",
    evidence: [
      {
        ref: `${ebayConnection}/domain/oauth.ts#order-scope`,
        token: '...(publication ? ["sell.inventory", "sell.listing.read", "sell.fulfillment"] : []),',
      },
      { ref: `${ebayOrders}/api/provider.ts#order-read`, token: "/sell/fulfillment/v1/order`);", after: 5 },
      { ref: `${ebayOrders}/domain/orders.ts#order-line`, token: "export type EbayOrderLine = Readonly<{", after: 12 },
      {
        ref: `${ebayOrders}/domain/orders.ts#order-sku-hash`,
        token: 'createHash("sha256").update(line.sku).digest("hex")',
      },
      {
        ref: `${ebayOrders}/domain/totals.ts#order-totals`,
        token: "export type EbayOrderTotals = Readonly<{",
        after: 9,
      },
      {
        ref: `${ebayOrders}/read-model/store.ts#managed-lines`,
        token: "observed.filter((line) => managed.has(line.listingId))",
      },
      {
        ref: `${ebayOrders}/read-model/schema.ts#order-lines`,
        token: "CREATE TABLE IF NOT EXISTS channels_ebay_order_lines (",
        after: 6,
      },
      {
        ref: `${ebayOrders}/read-model/schema.ts#order-retention`,
        token: 'name: "settled-ebay-order-lines",',
        after: 7,
      },
    ],
  },
  {
    factId: "ebay-order-shipped",
    reason:
      "When a seller marks a package holding an eBay order shipped, Channels sends eBay the carrier, tracking number, ship time and the order's line items, and nothing else about the package.",
    evidence: [
      {
        ref: `${ebayOrders}/domain/shipped.ts#shipment-body`,
        token: "export const ebayShipmentBody = (",
        after: 5,
      },
      {
        ref: `${ebayOrders}/api/provider.ts#shipment-address`,
        token: "/shipping_fulfillment`,",
      },
      {
        ref: `${ebayOrders}/read-model/schema.ts#shipments`,
        token: "CREATE TABLE IF NOT EXISTS channels_ebay_shipments (",
        after: 5,
      },
    ],
  },
  {
    factId: "ebay-order-shipping",
    reason:
      "Channels hands an eBay order that is ready to ship to Fulfillment without an address. Fulfillment asks eBay, through Channels, for the name and delivery address each time a label or slip needs them, holds them for that request only, and keeps a hash of the reviewed shipment.",
    evidence: [
      {
        ref: `${ebayOrders}/read-model/shipping.ts#no-address`,
        token: "shipTo: null,",
        before: 1,
      },
      {
        ref: `${ebayOrders}/domain/shipping.ts#delivery-address`,
        token: "export const parseEbayShipTo = (value: unknown) =>",
        before: 1,
        after: 21,
      },
      { ref: `${ebayOrders}/api/runtime.ts#address-read`, token: "async shippingAddresses(", before: 4, after: 27 },
      channelAddressUse,
      {
        ref: `${channelFulfillment}/domain/postage.ts#shipment-hash`,
        token: "export function shipmentInputs(request: QuoteUspsLabelRequest) {",
        before: 5,
        after: 14,
      },
    ],
  },
  {
    factId: "tcgplayer-order-shipping",
    reason:
      "The seller's browser extension reads TCGplayer orders without buyer details, and adds the name and delivery address of an order ready to ship only while its sale is recorded here. Channels keeps them with that read for 90 days, puts them in no event, and gives Fulfillment the latest one while the order waits to ship. A seller's correction of that address is kept in Fulfillment beside it, in no event, and deleted 90 days after the latest read of the address it stands beside arrived or once the seller's account is closed; the label and slip use it while the marketplace still gives the address it corrects. For a return label of an eBay or TCGplayer order the seller enters the buyer's name and address; Fulfillment passes them to the postage provider and keeps a hash of the reviewed shipment.",
    evidence: [
      {
        ref: `${tcgplayerOrders}/domain/history.ts#order-facts`,
        token: "export type HistoricalOrder = Readonly<{",
        after: 9,
      },
      {
        ref: `${tcgplayerOrders}/domain/history.ts#delivery-address`,
        token: "export function orderShipping(detail: unknown)",
        before: 1,
        after: 25,
      },
      {
        ref: "bounded-contexts/channels/features/connector-client/domain/history-read.ts#address-sent",
        token: "The address leaves the browser only for an order the server hands to packing.",
        after: 1,
      },
      {
        ref: `${tcgplayerOrders}/read-model/history.ts#address-asked`,
        token: "const asksShipping =",
        before: 1,
        after: 1,
      },
      {
        ref: `${fulfillmentObservations}/api/runtime.ts#no-address`,
        token: "an event would keep it for good.",
        after: 1,
      },
      {
        ref: `${connectorFeed}/domain/retention.ts#address-retention`,
        token: '"order-observation": 90 * DAY_SECONDS,',
      },
      {
        ref: `${connectorFeed}/domain/retention.ts#address-retention-kind`,
        token: '"channel-order-fulfillment-observation/v1", retentionClass: "order-observation"',
      },
      {
        ref: `${fulfillmentObservations}/read-model/ship-to.ts#address-read`,
        token: "export async function readKeptShipTo(",
        before: 5,
        after: 35,
      },
      {
        ref: `${accountClosure}/api/tcgplayer.ts#closed-account-data`,
        token: "const deleted: readonly (readonly [table: string, scope: Scope])[] = [",
        before: 5,
        after: 28,
      },
      channelAddressUse,
      {
        ref: `${channelFulfillment}/read-model/ship-to-corrections.ts#correction-kept`,
        token: "const correctionTableSql = `CREATE TABLE IF NOT EXISTS fulfillment_channel_ship_to_corrections (",
        before: 11,
        after: 11,
      },
      {
        ref: `${channelFulfillment}/read-model/ship-to-corrections.ts#correction-expiry`,
        token: "export const shipToCorrectionExpirySql =",
        before: 5,
        after: 4,
      },
      {
        ref: `${channelFulfillment}/domain/return-label.ts#entered-address`,
        token: "export type ReturnLabelIntent = Readonly<{",
        before: 1,
        after: 12,
      },
    ],
  },
  {
    factId: "cookie-corten-zone",
    reason: "The Corten marketplace asks Corten for the visitor's time zone, which Corten's script keeps in a cookie.",
    evidence: [
      { ref: `${pilotMarketplace}/app.rs#client-zone`, token: "time zone in the corten-zone cookie", after: 1 },
    ],
  },
];

function pilotEvidenceRefs(factId: string): readonly string[] {
  const fact = privacyPilotEvidencedFacts.find((entry) => entry.factId === factId);
  if (fact === undefined) throw new Error(`no pilot-evidenced fact '${factId}'`);
  return [...new Set(fact.evidence.map((entry) => entry.ref))].sort();
}

const authHttp = "bounded-contexts/auth/support/auth-support/http.ts";
const authCookieNames = "bounded-contexts/auth/support/request-support/cookies.ts";
const authContract = "contracts/auth-context/index.ts";
const checkoutCookies = "bounded-contexts/checkout/support/request-support/guest-checkout.ts";
const savedListCookie = "bounded-contexts/collections/features/saved-lists/api/anonymous-cookie.ts";
const productAlertCookie = "bounded-contexts/discovery/support/request-support/anonymous-product-alert.ts";
const listingDraftCookies = "bounded-contexts/marketplace/support/request-support/anonymous-listing-draft.ts";
const colorModeCookie = "bounded-contexts/identity/features/preferences/api/color-mode-cookie.ts";
const reviewDraft = "bounded-contexts/marketplace/features/reviews/ui/review-submission-page.tsx";
const inventoryRecovery = "bounded-contexts/inventory/support/request-support/mutation-recovery.ts";
const workbenchSelection =
  "bounded-contexts/catalog/features/source-observations/ui/primary-workbench-selection-store.ts";
const socialProviders = "bounded-contexts/auth/support/social-login-support/providers.ts";
const platformApi = "deployables/platform-api/src/main.ts";

/**
 * Where to find the code behind each fact the inventory derives. The inventory
 * stays the authority: evaluation resolves every ref to its current lines and
 * requires exactly the lines the inventory derived. Naming the code instead of
 * its line numbers keeps the published fingerprint unchanged when unrelated
 * lines move, while an edit to the cited lines still changes it.
 */
export const privacyDerivedEvidence: readonly Readonly<{
  factId: string;
  evidence: readonly PrivacyPilotEvidence[];
}>[] = [
  {
    factId: "cookie-session",
    evidence: [
      {
        ref: `${authHttp}#session-set`,
        token: "appendCookie(headers, AUTH_SESSION_COOKIE_NAME, sessionToken, {",
        after: 3,
      },
      { ref: `${authHttp}#session-clear`, token: 'appendCookie(headers, AUTH_SESSION_COOKIE_NAME, "", {', after: 3 },
      { ref: `${authCookieNames}#session-name`, token: 'AUTH_SESSION_COOKIE_NAME = "chase_sets_session"' },
      { ref: `${authContract}#session-name`, token: 'AUTH_SESSION_COOKIE_NAME = "chase_sets_session"' },
    ],
  },
  {
    factId: "cookie-account-selection",
    evidence: [
      {
        ref: `${authHttp}#account-selection-set`,
        token: "appendCookie(headers, AUTH_ACCOUNT_SELECTION_COOKIE_NAME, selectionToken, {",
        after: 3,
      },
      {
        ref: `${authHttp}#account-selection-clear`,
        token: 'appendCookie(headers, AUTH_ACCOUNT_SELECTION_COOKIE_NAME, "", {',
        after: 3,
      },
      {
        ref: `${authCookieNames}#account-selection-name`,
        token: 'AUTH_ACCOUNT_SELECTION_COOKIE_NAME = "chase_sets_account_selection"',
      },
    ],
  },
  {
    factId: "cookie-registration-consent",
    evidence: [
      {
        ref: `${authHttp}#registration-consent-clear`,
        token: 'appendCookie(headers, AUTH_REGISTRATION_CONSENT_COOKIE_NAME, "", {',
        after: 3,
      },
      {
        ref: `${authCookieNames}#registration-consent-name`,
        token: 'AUTH_REGISTRATION_CONSENT_COOKIE_NAME = "chase_sets_registration_consent"',
      },
    ],
  },
  {
    factId: "cookie-guest-checkout",
    evidence: [
      {
        ref: `${authHttp}#guest-checkout-clear`,
        token: 'appendCookie(headers, AUTH_GUEST_CHECKOUT_COOKIE_NAME, "", {',
        after: 3,
      },
      {
        ref: `${checkoutCookies}#guest-checkout-set`,
        token: "serializeCookie(AUTH_GUEST_CHECKOUT_COOKIE_NAME, guestToken, {",
        before: 2,
        after: 1,
      },
      {
        ref: `${authContract}#guest-checkout-name`,
        token: 'AUTH_GUEST_CHECKOUT_COOKIE_NAME = "chase_sets_guest_checkout"',
      },
    ],
  },
  {
    factId: "cookie-anonymous-cart",
    evidence: [
      {
        ref: `${checkoutCookies}#cart-name`,
        token: 'CHECKOUT_ANONYMOUS_CART_COOKIE_NAME = "chase_sets_anonymous_cart"',
      },
      {
        ref: `${checkoutCookies}#cart-set`,
        token: "serializeCookie(CHECKOUT_ANONYMOUS_CART_COOKIE_NAME, anonymousCartId, {",
        before: 2,
        after: 4,
      },
      { ref: `${checkoutCookies}#cart-clear`, token: 'serializeCookie(CHECKOUT_ANONYMOUS_CART_COOKIE_NAME, "", {' },
    ],
  },
  {
    factId: "cookie-anonymous-sell-list",
    evidence: [
      {
        ref: `${authContract}#sell-list-name`,
        token: 'CHECKOUT_ANONYMOUS_SELL_LIST_COOKIE_NAME = "chase_sets_anonymous_sell_list"',
      },
      {
        ref: `${checkoutCookies}#sell-list-set`,
        token: "serializeCookie(CHECKOUT_ANONYMOUS_SELL_LIST_COOKIE_NAME, anonymousSellListId, {",
        before: 2,
        after: 4,
      },
      {
        ref: `${checkoutCookies}#sell-list-clear`,
        token: 'serializeCookie(CHECKOUT_ANONYMOUS_SELL_LIST_COOKIE_NAME, "", {',
        before: 2,
        after: 1,
      },
    ],
  },
  {
    factId: "cookie-anonymous-saved-lists",
    evidence: [
      {
        ref: `${savedListCookie}#cookie-set`,
        token: "`${COLLECTIONS_ANONYMOUS_SAVED_LIST_COOKIE_NAME}=",
        before: 2,
        after: 1,
      },
      {
        ref: `${savedListCookie}#cookie-name`,
        token: 'COLLECTIONS_ANONYMOUS_SAVED_LIST_COOKIE_NAME = "chase_sets_anonymous_saved_lists"',
      },
    ],
  },
  {
    factId: "cookie-anonymous-product-alerts",
    evidence: [
      {
        ref: `${productAlertCookie}#cookie-set`,
        token: "serializeCookie(DISCOVERY_ANONYMOUS_PRODUCT_ALERT_COOKIE_NAME, anonymousOwnerId, {",
        before: 2,
        after: 4,
      },
      {
        ref: `${productAlertCookie}#cookie-name`,
        token: 'DISCOVERY_ANONYMOUS_PRODUCT_ALERT_COOKIE_NAME = "chase_sets_anonymous_product_alerts"',
      },
    ],
  },
  {
    factId: "cookie-anonymous-listing-drafts",
    evidence: [
      {
        ref: `${listingDraftCookies}#draft-name`,
        token: 'MARKETPLACE_ANONYMOUS_LISTING_DRAFT_COOKIE_NAME = "chase_sets_anonymous_listing_drafts"',
      },
      {
        ref: `${listingDraftCookies}#draft-set`,
        token: "serializeCookie(MARKETPLACE_ANONYMOUS_LISTING_DRAFT_COOKIE_NAME, anonymousOwnerId, {",
        before: 2,
        after: 4,
      },
    ],
  },
  {
    factId: "cookie-anonymous-reports",
    evidence: [
      {
        ref: `${listingDraftCookies}#report-name`,
        token: 'MARKETPLACE_ANONYMOUS_REPORT_COOKIE_NAME = "chase_sets_anonymous_reports"',
      },
      {
        ref: `${listingDraftCookies}#report-set`,
        token: "serializeCookie(MARKETPLACE_ANONYMOUS_REPORT_COOKIE_NAME, anonymousReportId, {",
        before: 2,
        after: 4,
      },
    ],
  },
  {
    factId: "cookie-color-mode",
    evidence: [
      {
        ref: `${colorModeCookie}#cookie-name`,
        token: 'USER_PREFERENCES_COLOR_MODE_COOKIE_NAME = "chase_sets_color_mode"',
      },
      {
        ref: `${colorModeCookie}#cookie-set`,
        token: 'headers.append("Set-Cookie", serializeUserPreferencesColorModeCookie(',
      },
    ],
  },
  {
    factId: "web-storage-review-draft",
    evidence: [
      { ref: `${reviewDraft}#draft-read`, token: "window.sessionStorage.getItem(draftStorageKey(" },
      { ref: `${reviewDraft}#draft-remove`, token: "window.sessionStorage.removeItem(draftStorageKey(" },
      { ref: `${reviewDraft}#draft-write`, token: "window.sessionStorage.setItem(", after: 3 },
    ],
  },
  {
    factId: "web-storage-inventory-recovery",
    evidence: [
      { ref: `${inventoryRecovery}#record-write`, token: "persistence.setItem(key(authority, family)" },
      { ref: `${inventoryRecovery}#record-remove`, token: "persistence.removeItem(key(authority, family))" },
      { ref: `${inventoryRecovery}#record-read`, token: "persistence.getItem(key(authority, family))" },
    ],
  },
  {
    factId: "web-storage-operator-primary-workbench-selection",
    evidence: [
      { ref: `${workbenchSelection}#selection-read`, token: "storage.getItem(storageKeyFor(scopeKey))" },
      { ref: `${workbenchSelection}#selection-remove`, token: "storage.removeItem(storageKeyFor(scopeKey))" },
      { ref: `${workbenchSelection}#selection-write`, token: "storage.setItem(storageKeyFor(scopeKey)" },
    ],
  },
  {
    factId: "social-provider-google",
    evidence: [
      {
        ref: `${socialProviders}#google-profile`,
        token: 'providerSubject: requireText(profile.sub, "subject")',
        before: 2,
        after: 7,
      },
      { ref: `${platformApi}#google-provider`, token: "createGoogleSocialLoginProvider({", after: 3 },
    ],
  },
  {
    factId: "social-provider-facebook",
    evidence: [
      {
        ref: `${socialProviders}#facebook-profile`,
        token: 'providerSubject: requireText(profile.id, "subject")',
        before: 2,
        after: 6,
      },
      { ref: `${platformApi}#facebook-provider`, token: "createFacebookSocialLoginProvider({", after: 3 },
    ],
  },
];

function derivedEvidenceRefs(factId: string): readonly string[] {
  const fact = privacyDerivedEvidence.find((entry) => entry.factId === factId);
  if (fact === undefined) throw new Error(`no derived evidence for fact '${factId}'`);
  return fact.evidence.map((entry) => entry.ref);
}

/**
 * The complete binding set: the facts the current-source inventory derives,
 * plus the pilot-evidenced facts above.
 * Evidence refs must resolve to the exact code-shape-derived ranges the
 * collector resolved; an adjacent-but-resolving range is a stale-evidence
 * violation, not a near miss.
 */
export const privacyProductTruthBindings: readonly PrivacyProductTruthBinding[] = [
  cookieBinding(
    "cookie-session",
    "chase_sets_session",
    derivedEvidenceRefs("cookie-session"),
    "Auth sets and clears a first-party cookie named chase_sets_session that carries the signed-in session token, with its Max-Age derived from the server-issued expiry. Two tracked constants declare the same shipped name.",
    "Your session",
  ),
  cookieBinding(
    "cookie-account-selection",
    "chase_sets_account_selection",
    derivedEvidenceRefs("cookie-account-selection"),
    "Auth sets and clears a first-party cookie named chase_sets_account_selection that carries the selected-account token.",
    "the account you are using",
  ),
  {
    ...cookieBinding(
      "cookie-registration-consent",
      "chase_sets_registration_consent",
      derivedEvidenceRefs("cookie-registration-consent"),
      "The Corten marketplace keeps the registration terms and the person's agreement in chase_sets_registration_consent for up to 30 minutes while they finish signing up through Google, Facebook or an emailed link.",
      "Work in progress",
    ),
    gaps: [
      {
        sectionId: cookiesSection,
        openQuestion: "Not disclosed in the text (registration agreement):",
        disclosedBy: ["terms you agreed to", "chase_sets_registration_consent"],
      },
    ],
  },
  cookieBinding(
    "cookie-guest-checkout",
    "chase_sets_guest_checkout",
    derivedEvidenceRefs("cookie-guest-checkout"),
    "Checkout sets and Auth clears a first-party cookie named chase_sets_guest_checkout carrying the guest-checkout token, with its Max-Age tracking the token's expiry. One Auth contract constant declares the shipped name.",
    "a guest checkout session",
  ),
  cookieBinding(
    "cookie-anonymous-cart",
    "chase_sets_anonymous_cart",
    derivedEvidenceRefs("cookie-anonymous-cart"),
    "Checkout sets and clears a first-party cookie named chase_sets_anonymous_cart that identifies a signed-out visitor's cart.",
    "Your cart",
  ),
  cookieBinding(
    "cookie-anonymous-sell-list",
    "chase_sets_anonymous_sell_list",
    derivedEvidenceRefs("cookie-anonymous-sell-list"),
    "Checkout sets and clears a first-party cookie named chase_sets_anonymous_sell_list that identifies a signed-out visitor's sell list.",
    "sell list",
  ),
  cookieBinding(
    "cookie-anonymous-saved-lists",
    "chase_sets_anonymous_saved_lists",
    derivedEvidenceRefs("cookie-anonymous-saved-lists"),
    "Collections sets a first-party cookie named chase_sets_anonymous_saved_lists that identifies a signed-out visitor's saved lists.",
    "saved lists",
  ),
  cookieBinding(
    "cookie-anonymous-product-alerts",
    "chase_sets_anonymous_product_alerts",
    derivedEvidenceRefs("cookie-anonymous-product-alerts"),
    "Discovery sets a first-party cookie named chase_sets_anonymous_product_alerts that identifies a signed-out visitor's product alerts.",
    "product alerts",
  ),
  cookieBinding(
    "cookie-anonymous-listing-drafts",
    "chase_sets_anonymous_listing_drafts",
    derivedEvidenceRefs("cookie-anonymous-listing-drafts"),
    "Marketplace sets a first-party cookie named chase_sets_anonymous_listing_drafts that identifies a signed-out visitor's listing drafts.",
    "listing drafts",
  ),
  cookieBinding(
    "cookie-anonymous-reports",
    "chase_sets_anonymous_reports",
    derivedEvidenceRefs("cookie-anonymous-reports"),
    "Marketplace sets a first-party cookie named chase_sets_anonymous_reports that identifies a signed-out visitor's listing reports.",
    "and reports",
  ),
  cookieBinding(
    "cookie-color-mode",
    "chase_sets_color_mode",
    [...derivedEvidenceRefs("cookie-color-mode"), ...colorModeWriters.map(({ ref }) => ref)],
    "Identity, the public site, marketplace and admin set the first-party chase_sets_color_mode cookie to remember the visitor's colour-mode preference on that host.",
    "Light or dark mode",
  ),
  cookieBinding(
    "cookie-corten-notice",
    "__Host-corten-notice",
    pilotEvidenceRefs("cookie-corten-notice"),
    "When a Corten app redirects after a write with a notice (redirect_with_notice), the Corten runtime sets a first-party __Host-corten-notice cookie (Max-Age 60, HttpOnly, Secure, SameSite=Lax) holding the notice text for the page it lands on, which clears it.",
    "short confirmation messages",
  ),
  cookieBinding(
    "cookie-corten-zone",
    "corten-zone",
    pilotEvidenceRefs("cookie-corten-zone"),
    "The Corten marketplace opts into Corten's client zone (client_zone), so Corten's script sets a first-party corten-zone cookie holding the browser's IANA time-zone name for a year so later requests can write dates in it.",
    "your time zone for up to a year",
  ),

  {
    factId: "web-storage-recent-searches",
    classification: { noticeBoundary: "consumer-notice", factFamily: "web-storage" },
    inventorySubject: "chase-sets:marketplace:recent-searches",
    evidenceRefs: pilotEvidenceRefs("web-storage-recent-searches"),
    factualSummary:
      "The Corten marketplace's header search reads, writes, and removes a localStorage entry named chase-sets:marketplace:recent-searches holding the visitor's recent search terms.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["chase-sets:marketplace:recent-searches"],
        wording: { "chase-sets:marketplace:recent-searches": "Recent searches" },
      },
    ],
  },
  {
    factId: "web-storage-review-draft",
    classification: { noticeBoundary: "consumer-notice", factFamily: "web-storage" },
    inventorySubject: "chase-sets:review-draft:*",
    evidenceRefs: derivedEvidenceRefs("web-storage-review-draft"),
    factualSummary:
      "The review submission page reads, writes, and removes sessionStorage entries in the order-scoped chase-sets:review-draft: key family holding an unfinished review's rating, feedback text, and problem categories.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["chase-sets:review-draft:"],
        wording: { "chase-sets:review-draft:": "an unfinished review" },
      },
    ],
  },
  {
    factId: "web-storage-inventory-recovery",
    classification: { noticeBoundary: "consumer-notice", factFamily: "web-storage" },
    inventorySubject: "inventory-mutation/v1:*",
    evidenceRefs: derivedEvidenceRefs("web-storage-inventory-recovery"),
    factualSummary:
      "Inventory recovery reads, writes, and removes sessionStorage entries in the inventory-mutation/v1: key family through an injected Storage seam. A record holds the opaque attempt, account, acting User, operation family, target and creation time, not the mutation payload or result.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["inventory-mutation/v1:"],
        wording: { "inventory-mutation/v1:": "identifiers that let us finish an interrupted change" },
      },
    ],
  },
  {
    factId: "web-storage-shipment-recovery",
    classification: { noticeBoundary: "consumer-notice", factFamily: "web-storage" },
    inventorySubject: "shipment-mutation/v1:*",
    evidenceRefs: pilotEvidenceRefs("web-storage-shipment-recovery"),
    factualSummary:
      "The Corten marketplace's packing form writes, reads, and removes sessionStorage entries in the shipment-mutation/v1: key family, keyed by Account and shipment. A record holds its version, the opaque attempt, Account, shipment and creation time, not the change or its result.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["shipment-mutation/v1:"],
        wording: { "shipment-mutation/v1:": "identifiers that let us finish an interrupted change" },
      },
    ],
  },
  {
    factId: "web-storage-registration-method",
    classification: { noticeBoundary: "consumer-notice", factFamily: "web-storage" },
    inventorySubject: "chase-sets:registration-chosen",
    evidenceRefs: pilotEvidenceRefs("web-storage-registration-method"),
    factualSummary:
      "The Corten marketplace's sign-up page writes a sessionStorage entry named chase-sets:registration-chosen holding the sign-up method a link chose, and the page that link opens reads and removes it.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["chase-sets:registration-chosen"],
        wording: { "chase-sets:registration-chosen": "a chosen sign-up method" },
      },
    ],
  },
  {
    factId: "web-storage-corten-notice",
    classification: { noticeBoundary: "consumer-notice", factFamily: "web-storage" },
    inventorySubject: "corten-notice",
    evidenceRefs: pilotEvidenceRefs("web-storage-corten-notice"),
    factualSummary:
      "When the page a Corten notice lands on has to reload, Corten's script keeps the notice path, text and a one-minute expiry in a sessionStorage entry named corten-notice and removes it when the reloaded page reads it.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["corten-notice"],
        wording: { "corten-notice": "short confirmation messages" },
      },
    ],
  },
  {
    factId: "web-storage-operator-primary-workbench-selection",
    classification: { noticeBoundary: "operator-only", factFamily: "web-storage" },
    inventorySubject: "catalog.primaryWorkbench.observationSelection.*",
    evidenceRefs: derivedEvidenceRefs("web-storage-operator-primary-workbench-selection"),
    factualSummary:
      "The Catalog primary workbench reads, writes, and removes sessionStorage entries in the catalog.primaryWorkbench.observationSelection. key family holding an operator's review working set. The surface is operator-only, so it sits outside the consumer notice boundary and stays a counsel-owned question.",
    disclosures: [],
  },

  {
    factId: "provider-loader-stripe-js-confirmation-card",
    classification: { noticeBoundary: "consumer-notice", factFamily: "provider-injected-client-storage" },
    inventorySubject: "stripe.js@deployables/corten-pilot/marketplace/src/views/payment_entry.js",
    evidenceRefs: pilotEvidenceRefs("provider-loader-stripe-js-confirmation-card"),
    factualSummary:
      "The Corten marketplace's payment step (payment_entry.js) calls the pilot's Stripe.js loader, which loads Stripe's own browser script from https://js.stripe.com, on /account/payments/:paymentId and /checkout/payments/:paymentId. Both pages' areas carry the Stripe content-security policy, which permits https://js.stripe.com for scripts and frames. Source entails only that the provider script loads on those surfaces and may use provider-controlled client-side storage.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["/account/payments/:paymentId", "/checkout/payments/:paymentId"],
        wording: {
          "/account/payments/:paymentId": stripePages,
          "/checkout/payments/:paymentId": stripePages,
        },
      },
    ],
  },
  {
    factId: "provider-loader-stripe-js-setup-card",
    classification: { noticeBoundary: "consumer-notice", factFamily: "provider-injected-client-storage" },
    inventorySubject: "stripe.js@deployables/corten-pilot/marketplace/src/views/payment_setup.js",
    evidenceRefs: pilotEvidenceRefs("provider-loader-stripe-js-setup-card"),
    factualSummary:
      "The Corten marketplace's Add payment method step (payment_setup.js) calls the pilot's Stripe.js loader, which loads Stripe's own browser script from https://js.stripe.com, on /account/payment-methods. The page's area carries the Stripe content-security policy, which permits https://js.stripe.com for scripts and frames. Source entails only that the provider script loads on that surface and may use provider-controlled client-side storage.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["/account/payment-methods"],
        wording: { "/account/payment-methods": stripePages },
      },
    ],
  },
  {
    factId: "provider-loader-stripe-js-deferred-payment",
    classification: { noticeBoundary: "consumer-notice", factFamily: "provider-injected-client-storage" },
    inventorySubject: "stripe.js@deployables/corten-pilot/marketplace/src/views/checkout_page.js",
    evidenceRefs: pilotEvidenceRefs("provider-loader-stripe-js-deferred-payment"),
    factualSummary:
      "The Corten marketplace's checkout page (checkout_page.js) takes a new card and confirms it on Pay now, calling the pilot's Stripe.js loader on /checkout/buy/session/:sessionId. The page's area carries the Stripe content-security policy, which permits https://js.stripe.com for scripts and frames. The script may use provider-controlled client-side storage.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["/checkout/buy/session/:sessionId"],
        wording: { "/checkout/buy/session/:sessionId": stripePages },
      },
    ],
  },
  {
    factId: "provider-loader-connect-js-payout-setup-page",
    classification: { noticeBoundary: "consumer-notice", factFamily: "provider-injected-client-storage" },
    inventorySubject: "connect.js@deployables/corten-pilot/marketplace/src/views/connect_surface.js#account-onboarding",
    evidenceRefs: pilotEvidenceRefs("provider-loader-connect-js-payout-setup-page"),
    factualSummary:
      "The Corten marketplace's payout setup page mounts Stripe's Connect onboarding component (connect_surface.js), which adds Stripe's Connect.js script from https://connect-js.stripe.com, on /account/desk/settings. The page's area carries the Connect content-security policy, which permits https://connect-js.stripe.com and https://js.stripe.com for scripts and frames. Source entails only that the provider script loads on that surface and may use provider-controlled client-side storage.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["/account/desk/settings"],
        wording: { "/account/desk/settings": stripePages },
      },
    ],
  },
  {
    factId: "provider-loader-connect-js-notification-banner",
    classification: { noticeBoundary: "consumer-notice", factFamily: "provider-injected-client-storage" },
    inventorySubject:
      "connect.js@deployables/corten-pilot/marketplace/src/views/connect_surface.js#notification-banner",
    evidenceRefs: pilotEvidenceRefs("provider-loader-connect-js-notification-banner"),
    factualSummary:
      "The Corten marketplace's payout setup page also mounts Stripe's Connect notification banner (connect_surface.js), through the same Connect.js script from https://connect-js.stripe.com, on /account/desk/settings, under the same Connect content-security policy. Source entails only that the provider script loads on that surface and may use provider-controlled client-side storage.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["/account/desk/settings"],
        wording: { "/account/desk/settings": stripePages },
      },
    ],
  },

  {
    factId: "cache-storage-marketplace-pwa",
    classification: { noticeBoundary: "consumer-notice", factFamily: "cache-storage" },
    inventorySubject: "corten-pwa@deployables/corten-pilot/marketplace",
    evidenceRefs: pilotEvidenceRefs("cache-storage-marketplace-pwa"),
    factualSummary:
      "The Corten marketplace registers Corten's service worker through the pilot's pwa(), served from /service-worker.js: pages come from the network, with an offline page when there is none, and static files from the worker's cache. The pilot leaves /guest-checkout/exit, /sign-in, /sign-out, /register, /api/, /account, /checkout, /payment, /payments and /orders to the network. Corten names that cache from its own version. These are technical facts about which responses the browser cache holds, not a legal classification.",
    disclosures: [
      {
        sectionId: cookiesSection,
        requiredTokens: ["/service-worker.js", "/guest-checkout/exit"],
        wording: {
          "/service-worker.js": "Styles, scripts, images and an offline page",
          "/guest-checkout/exit": "We do not save the pages you visit",
        },
      },
    ],
  },
  {
    factId: "cache-storage-admin-pwa",
    classification: { noticeBoundary: "operator-only", factFamily: "cache-storage" },
    inventorySubject: "corten-pwa@deployables/corten-pilot/admin",
    evidenceRefs: pilotEvidenceRefs("cache-storage-admin-pwa"),
    factualSummary:
      "The Corten admin registers Corten's service worker through the pilot's pwa(): pages come from the network, with an offline page when there is none, and static files from the worker's cache. The pilot leaves its sign-in, sign-out and account selection paths, /api/ and /health/ to the network. Admin is the operator surface, so this cache family sits outside the consumer notice boundary and stays a counsel-owned question.",
    disclosures: [],
  },

  {
    factId: "ebay-listing-census",
    classification: { noticeBoundary: "consumer-notice", factFamily: "connected-seller-account" },
    inventorySubject: "ebay-listing-census",
    evidenceRefs: pilotEvidenceRefs("ebay-listing-census"),
    factualSummary:
      "When a seller connects an eBay account with the listing scope, Channels reads every active listing on it through eBay's Listing API, including listings made outside Chase Sets: the listing ID, marketplace, format, lot size, hold status, title, card condition descriptors (grader, grade and certificate number), and for each item its eBay product ID, quantity available and fixed price. The seller's custom label (SKU) is kept only as a SHA-256 hash. The latest check's results stay with the seller's listing check until the next check replaces them or the Chase Sets account closes, the scan records the eBay product IDs it holds back and the listings Chase Sets moved, and each check records its binding, kind and call counts for two days to stay within eBay's call limits.",
    disclosures: [
      {
        sectionId: connectedSection,
        requiredTokens: [
          "ebay",
          "title",
          "productId",
          "quantityAvailable",
          "fixedPrice",
          "conditionDescriptors",
          "sku",
          "hash",
        ],
        wording: {
          title: "we read your active listings",
          productId: ebayDetailsKept,
          quantityAvailable: "so that stock and sales stay correct",
          fixedPrice: ebayDetailsKept,
          conditionDescriptors: ebayDetailsKept,
          sku: ebayDetailsKept,
          hash: ebayDetailsKept,
        },
      },
    ],
  },
  {
    factId: "ebay-location-creation",
    classification: { noticeBoundary: "consumer-notice", factFamily: "connected-seller-account" },
    inventorySubject: "ebay-location-creation",
    evidenceRefs: pilotEvidenceRefs("ebay-location-creation"),
    factualSummary:
      "When a seller asks Chase Sets to create an eBay inventory location during eBay setup, Channels sends eBay the storage location's name, postal code and country through eBay's Inventory API. The street address and contact details stay in Inventory.",
    disclosures: [{ sectionId: recipientsSection, requiredTokens: ["ebay"] }],
    gaps: [
      {
        sectionId: recipientsSection,
        openQuestion: "Not disclosed in the text (eBay location):",
        disclosedBy: ["storage location", "postal code"],
      },
    ],
  },
  {
    factId: "ebay-order-lines",
    classification: { noticeBoundary: "consumer-notice", factFamily: "connected-seller-account" },
    inventorySubject: "ebay-order-lines",
    evidenceRefs: pilotEvidenceRefs("ebay-order-lines"),
    factualSummary:
      "When a seller connects an eBay account with the order scope, Channels reads the orders on it that were created or changed since the seller first managed a listing in Chase Sets, through eBay's Fulfillment API. An older order that comes back because it changed is not kept. eBay's answer also holds buyer details, which Channels neither takes from the answer nor stores. For a line that sold a listing the seller manages in Chase Sets it keeps the order ID, line item ID, listing ID, a SHA-256 hash of the custom label (SKU), quantity, unit price, sale time and whether the order was canceled or the line refunded in full, and for the whole order the amount paid without tax, eBay's fees, refunds and the number of items. A settled line is deleted 180 days after the sale, one the seller still has to check stays until they do, and disconnecting deletes them all. A sale recorded in Inventory stays there.",
    disclosures: [
      {
        sectionId: connectedSection,
        requiredTokens: ["ebay", "order", "quantity", "buyer", "sku", "hash", "180"],
        wording: {
          order: "your orders so that stock and sales stay correct",
          quantity: ebayDetailsKept,
          buyer: "not the buyer details in eBay's answer",
          sku: ebayDetailsKept,
          hash: ebayDetailsKept,
          "180": "We delete the item lines of a settled eBay sale 180 days after the sale",
        },
      },
    ],
  },
  {
    factId: "ebay-order-shipped",
    classification: { noticeBoundary: "consumer-notice", factFamily: "connected-seller-account" },
    inventorySubject: "ebay-order-shipped",
    evidenceRefs: pilotEvidenceRefs("ebay-order-shipped"),
    factualSummary:
      "When a seller marks a package holding an eBay order shipped, Channels sends eBay the order's line items and quantities, the carrier, the tracking number and the ship time through eBay's Fulfillment API. It first reads the shipments eBay already lists for the order and keeps nothing from them. Channels keeps the order ID, carrier, tracking number and ship time as part of the order's shipping history, without the buyer's name or address.",
    disclosures: [
      { sectionId: recipientsSection, requiredTokens: ["ebay"] },
      {
        sectionId: connectedSection,
        requiredTokens: ["carrier", "trackingNumber", "ship"],
        wording: {
          carrier: "We send eBay tracking details when you ship",
          trackingNumber: "We send eBay tracking details when you ship",
          ship: "We send eBay tracking details when you ship",
        },
      },
    ],
  },
  {
    factId: "ebay-order-shipping",
    classification: { noticeBoundary: "consumer-notice", factFamily: "connected-seller-account" },
    inventorySubject: "ebay-order-shipping",
    evidenceRefs: pilotEvidenceRefs("ebay-order-shipping"),
    factualSummary:
      "An eBay order that is ready to ship is recorded in Fulfillment with its order ID, items, amounts and shipping choice, and no address. When the seller reviews or buys its label or prints its slip, Channels reads the buyer's name and delivery address from eBay's Fulfillment API and Fulfillment passes them to the postage provider and the slip. Neither stores them; the confirmed batch keeps a SHA-256 hash of the reviewed shipment, which covers both addresses and the parcel. Phone number and email are not taken from eBay's answer.",
    disclosures: [
      {
        sectionId: connectedSection,
        requiredTokens: ["ebay", "buyer", "name", "address", "label", "slip"],
        wording: {
          buyer: "we ask eBay for the buyer's name and address",
          name: "we ask eBay for the buyer's name and address",
          address: "we ask eBay for the buyer's name and address",
          label: "When you price or buy a label",
          slip: "print a packing slip",
        },
      },
    ],
    gaps: [
      {
        sectionId: connectedSection,
        openQuestion: "Not disclosed in the text (shipment hash):",
        disclosedBy: ["hash", "fingerprint"],
      },
    ],
  },
  {
    factId: "tcgplayer-order-shipping",
    classification: { noticeBoundary: "consumer-notice", factFamily: "connected-seller-account" },
    inventorySubject: "tcgplayer-order-shipping",
    evidenceRefs: pilotEvidenceRefs("tcgplayer-order-shipping"),
    factualSummary:
      "When a seller connects a TCGplayer account and allows the Chase Sets browser extension to read orders, the extension reads them in the seller's own signed-in browser and sends each order's number, sale time, status, items, amounts, fees and refunds, and nothing about the buyer. While automatic sales are on, it also sends the shipping choice and the buyer's name and delivery address of an order that is ready to ship. Channels keeps them with that read, which is deleted 90 days after it arrived or when the Chase Sets account closes, and records them in no event. That closure also ends the extension's access and deletes the imported order history; recorded sales, orders and imported stock stay without the buyer's name or address. When the seller reviews or buys the order's label or prints its slip, Fulfillment takes the latest address from Channels, passes it to the postage provider and the slip, and keeps a SHA-256 hash of the reviewed shipment. A seller may correct that address before buying the label. Fulfillment keeps the correction beside the original, in no event, uses it for the postage provider and the slip in place of the original, and deletes it 90 days after the latest read of the original arrived or once the seller's account is closed. For a return label of a shipped eBay or TCGplayer order the seller enters the buyer's name and address. Fulfillment passes them to the postage provider with the review and the purchase, and keeps only a SHA-256 hash of the reviewed shipment.",
    disclosures: [
      {
        sectionId: connectedSection,
        requiredTokens: [
          "tcgplayer",
          "browser",
          "buyer",
          "name",
          "address",
          "label",
          "slip",
          "90",
          "correct",
          "return label",
        ],
        wording: {
          browser: "our browser extension works in your own signed-in browser",
          buyer: "it can send us the buyer's name and delivery address",
          name: "it can send us the buyer's name and delivery address",
          address: "it can send us the buyer's name and delivery address",
          label: "We use them for the label and packing slip",
          slip: "We use them for the label and packing slip",
          "90": "for up to 90 days after the extension last read them",
          correct: "any correction you make",
          "return label": "If you buy a return label for one of these orders, we send the name and address you enter",
        },
      },
    ],
  },
  {
    factId: "social-provider-google",
    classification: { noticeBoundary: "consumer-notice", factFamily: "social-provider-profile" },
    inventorySubject: "google",
    evidenceRefs: derivedEvidenceRefs("social-provider-google"),
    factualSummary:
      "A registered social-login provider named google maps a provider profile containing providerName, providerSubject, email, emailVerified, hostedDomain, displayName, givenName, and familyName. The platform API registers the provider executably.",
    disclosures: [
      {
        sectionId: sourcesSection,
        requiredTokens: ["google", "hostedDomain"],
        wording: { hostedDomain: "for Google, your workspace domain" },
      },
      { sectionId: recipientsSection, requiredTokens: ["google"] },
    ],
  },
  {
    factId: "social-provider-facebook",
    classification: { noticeBoundary: "consumer-notice", factFamily: "social-provider-profile" },
    inventorySubject: "facebook",
    evidenceRefs: derivedEvidenceRefs("social-provider-facebook"),
    factualSummary:
      "A registered social-login provider named facebook maps a provider profile containing providerName, providerSubject, email, emailVerified, displayName, givenName, and familyName. The platform API registers the provider executably.",
    disclosures: [
      { sectionId: sourcesSection, requiredTokens: ["facebook"] },
      { sectionId: recipientsSection, requiredTokens: ["facebook"] },
    ],
  },
];

/** The exact inventory-backed product-truth references a Privacy section
 *  cites, resolved through the binding tuples rather than typed twice. */
export function privacyProductTruthRefsForSection(sectionId: string): readonly string[] {
  return [
    ...new Set(
      privacyProductTruthBindings
        .filter((binding) => binding.disclosures.some((disclosure) => disclosure.sectionId === sectionId))
        .flatMap((binding) => binding.evidenceRefs),
    ),
  ].sort();
}

export function privacyProductTruthConsumingSectionIds(binding: PrivacyProductTruthBinding): readonly string[] {
  return [...new Set(binding.disclosures.map((disclosure) => disclosure.sectionId))].sort();
}

/**
 * Characterizations that a counsel-owned open question reserves. While the
 * question is unresolved, the exact phrase may appear only in the manifest
 * that reserves it — never in operative public prose. This is the
 * manifest/text consistency boundary for role language: the notice describes
 * providers by function, and the legal role stays visibly counsel-owned.
 */
export const privacyReservedCharacterizations = [
  {
    phrase: "service provider",
    reservedBySectionId: "recipients-and-disclosures",
    reason:
      "the N6 counsel question owns whether any provider is a 'service provider', 'contractor', 'processor', or an independent business",
  },
] as const;

/** Everything a reader sees, without the marks: the title, the text the notice opens with, then each section and its title. */
function operativeTexts(artifact: PublicPolicyArtifact): readonly Readonly<{ place: string; text: string }>[] {
  return [
    { place: "the title", text: policyPlainText(artifact.title) },
    { place: "the description", text: policyPlainText(artifact.description) },
    ...artifact.sections.map(({ id, title, draftText }) => ({
      place: `section '${id}'`,
      text: `${title}\n${policyPlainText(draftText)}`,
    })),
  ];
}

export function evaluatePrivacyReservedCharacterizations(artifact: PublicPolicyArtifact): readonly string[] {
  const violations: string[] = [];
  for (const reserved of privacyReservedCharacterizations) {
    const needle = reserved.phrase.toLowerCase();
    for (const { place, text } of operativeTexts(artifact)) {
      if (text.toLowerCase().includes(needle)) {
        violations.push(
          `Privacy ${place} uses the reserved characterization '${reserved.phrase}' in operative copy; ${reserved.reason}.`,
        );
      }
    }
    const reservingSection = artifact.sections.find((section) => section.id === reserved.reservedBySectionId);
    if (reservingSection === undefined) {
      violations.push(
        `Privacy is missing the section '${reserved.reservedBySectionId}' that reserves '${reserved.phrase}'.`,
      );
      continue;
    }
    if (!reservingSection.reviewManifest.openQuestions.some((question) => question.toLowerCase().includes(needle))) {
      violations.push(
        `Privacy section '${reserved.reservedBySectionId}' no longer carries the counsel question that reserves '${reserved.phrase}'.`,
      );
    }
  }
  return violations.sort();
}

// ---------------------------------------------------------------------------
// Binding integrity evaluation
// ---------------------------------------------------------------------------

export type PrivacyProductTruthInventoryFact = Readonly<{
  factFamily: string;
  subject: string;
  evidenceRefs: readonly string[];
  trackedGeneratedDerived?: boolean;
  detail: Readonly<Record<string, unknown>>;
}>;

export type PrivacyProductTruthInventory = Readonly<{
  facts: readonly PrivacyProductTruthInventoryFact[];
  indeterminate: readonly Readonly<{ factFamily: string; reason: string }>[];
  readFailures?: readonly Readonly<{ relativePath: string; reason: string }>[];
}>;

function asStringArray(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * The tokens a fact's own derived evidence entails. A binding may only require
 * a disclosure token drawn from this set, so a disclosure requirement can
 * never assert something the source does not support — in particular, no
 * provider storage name, write, duration, purpose, cookie category, or legal
 * role is derivable here.
 */
export function derivePrivacyDisclosureTokenUniverse(fact: PrivacyProductTruthInventoryFact): readonly string[] {
  const tokens = new Set<string>([fact.subject]);
  if (fact.subject.endsWith("*")) tokens.add(fact.subject.slice(0, -1));
  switch (fact.factFamily) {
    case "first-party-cookie":
      break;
    case "web-storage":
      for (const area of asStringArray(fact.detail.storageAreas)) tokens.add(area);
      break;
    case "provider-injected-client-storage":
      for (const route of asStringArray(fact.detail.consumerRoutes)) tokens.add(route);
      for (const origin of asStringArray(fact.detail.cspScriptOrigins)) tokens.add(origin);
      if (typeof fact.detail.providerPackage === "string") tokens.add(fact.detail.providerPackage);
      break;
    case "cache-storage":
      for (const value of asStringArray(fact.detail.excludedExactPaths)) tokens.add(value);
      for (const value of asStringArray(fact.detail.excludedPathPrefixes)) tokens.add(value);
      if (typeof fact.detail.workerRoutePath === "string") tokens.add(fact.detail.workerRoutePath);
      if (typeof fact.detail.credentialedRequestHandling === "string") {
        tokens.add(fact.detail.credentialedRequestHandling);
      }
      break;
    case "social-provider-profile":
      for (const field of asStringArray(fact.detail.mappedProfileFields)) tokens.add(field);
      break;
    default:
      return [];
  }
  return [...tokens].sort();
}

/** Case- and separator-insensitive containment, so a derived token such as
 *  `hostedDomain` is satisfied by the plain-language phrase "hosted domain"
 *  and a route token by its literal path. */
function normalizeForTokenMatch(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function textDisclosesToken(text: string, token: string): boolean {
  const normalizedToken = normalizeForTokenMatch(token);
  return normalizedToken.length > 0 && normalizeForTokenMatch(text).includes(normalizedToken);
}

/**
 * The one binding-integrity evaluation. Returns a stable, sorted violation
 * list; an empty list is the only passing result.
 */
export type PrivacyCitedSourceReader = (
  ref: string,
) => Readonly<{ relativePath?: string; start?: number; end?: number; text?: string; error?: string }>;

/** Route parameters compare by position, so a policy's `:paymentId` matches
 *  the pilot's `{id}`; everything else compares literally. */
function canonicalRouteParameters(value: string): string {
  return value.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, "{}").replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, "{}");
}

/** Checks one pilot-evidenced binding against its list entry and returns the
 *  cited lines it read, which are the only source its disclosure tokens may
 *  be drawn from. */
function evaluatePilotEvidence(
  binding: PrivacyProductTruthBinding,
  pilot: PrivacyPilotEvidencedFact,
  readCitedSource: PrivacyCitedSourceReader | undefined,
  violations: string[],
): readonly string[] | undefined {
  const { factId } = binding;
  if (pilot.reason.trim().length === 0) violations.push(`pilot-evidenced fact '${factId}' gives no reason.`);
  if (pilot.evidence.length === 0) violations.push(`pilot-evidenced fact '${factId}' cites no evidence.`);
  const listedRefs = [...new Set(pilot.evidence.map((entry) => entry.ref))].sort();
  const bindingRefs = [...binding.evidenceRefs].sort();
  if (bindingRefs.length !== listedRefs.length || bindingRefs.some((ref, at) => ref !== listedRefs[at])) {
    violations.push(
      `stale evidence on binding '${factId}': cited [${bindingRefs.join(", ")}] but its pilot evidence lists [${listedRefs.join(", ")}].`,
    );
  }
  return readPilotEvidence(factId, pilot.evidence, readCitedSource, violations);
}

function readPilotEvidence(
  factId: string,
  evidence: readonly PrivacyPilotEvidence[],
  readCitedSource: PrivacyCitedSourceReader | undefined,
  violations: string[],
): readonly string[] | undefined {
  if (readCitedSource === undefined) {
    violations.push(`pilot-evidenced binding '${factId}' cannot be checked without a cited-source reader.`);
    return undefined;
  }
  const texts: string[] = [];
  for (const { ref, token } of evidence) {
    const slice = readCitedSource(ref);
    if (slice.error !== undefined || slice.text === undefined) {
      violations.push(`pilot evidence '${ref}' for binding '${factId}' does not resolve: ${slice.error ?? "no text"}.`);
      continue;
    }
    if (token.length === 0 || !slice.text.includes(token)) {
      violations.push(`pilot evidence '${ref}' for binding '${factId}' no longer carries '${token}'.`);
      continue;
    }
    texts.push(canonicalRouteParameters(slice.text));
  }
  return texts;
}

/** Checks one derived binding: every named ref must resolve, and together they
 *  must be exactly the ranges the inventory derived for the fact. */
function evaluateDerivedEvidence(
  binding: PrivacyProductTruthBinding,
  fact: PrivacyProductTruthInventoryFact,
  readCitedSource: PrivacyCitedSourceReader | undefined,
  violations: string[],
): void {
  const { factId } = binding;
  if (readCitedSource === undefined) {
    violations.push(`derived binding '${factId}' cannot be checked without a cited-source reader.`);
    return;
  }
  const writers =
    fact.factFamily === "first-party-cookie" && fact.subject === "chase_sets_color_mode" ? colorModeWriters : [];
  if (writers.length) readPilotEvidence(factId, writers, readCitedSource, violations);
  const writerRefs = new Set(writers.map(({ ref }) => ref));

  const citedRefs: string[] = [];
  let unresolved = false;
  for (const ref of binding.evidenceRefs) {
    if (writerRefs.has(ref) || !ref.includes("#")) {
      citedRefs.push(ref);
      continue;
    }
    const { relativePath, start, end, error } = readCitedSource(ref);
    if (error !== undefined || relativePath === undefined || start === undefined || end === undefined) {
      violations.push(`derived evidence '${ref}' for binding '${factId}' does not resolve: ${error ?? "no range"}.`);
      unresolved = true;
      continue;
    }
    citedRefs.push(`${relativePath}:${start === end ? start : `${start}-${end}`}`);
  }
  if (unresolved) return;

  citedRefs.sort();
  const derivedRefs = [...fact.evidenceRefs, ...writerRefs].sort();
  if (citedRefs.length !== derivedRefs.length || citedRefs.some((ref, at) => ref !== derivedRefs[at])) {
    violations.push(
      `stale evidence on binding '${factId}': cited [${citedRefs.join(", ")}] but the inventory derives [${derivedRefs.join(", ")}].`,
    );
  }
}

export function evaluatePrivacyProductTruthBindings(
  input: Readonly<{
    inventory: PrivacyProductTruthInventory;
    artifact: PublicPolicyArtifact;
    bindings?: readonly PrivacyProductTruthBinding[];
    pilotEvidencedFacts?: readonly PrivacyPilotEvidencedFact[];
    readCitedSource?: PrivacyCitedSourceReader;
  }>,
): readonly string[] {
  const { inventory, artifact, readCitedSource } = input;
  const bindings = input.bindings ?? privacyProductTruthBindings;
  const pilotEvidencedFacts = input.pilotEvidencedFacts ?? privacyPilotEvidencedFacts;
  const violations: string[] = [];

  const pilotById = new Map<string, PrivacyPilotEvidencedFact>();
  for (const pilot of pilotEvidencedFacts) {
    if (pilotById.has(pilot.factId)) violations.push(`duplicate pilot-evidenced fact '${pilot.factId}'.`);
    pilotById.set(pilot.factId, pilot);
  }

  for (const failure of inventory.readFailures ?? []) {
    violations.push(`unreadable tracked production module ${failure.relativePath}: ${failure.reason}`);
  }
  for (const entry of inventory.indeterminate) {
    violations.push(`unresolved product-truth derivation [${entry.factFamily}]: ${entry.reason}`);
  }

  const factsByKey = new Map(inventory.facts.map((fact) => [`${fact.factFamily} ${fact.subject}`, fact]));
  const sectionsById = new Map(artifact.sections.map((section) => [section.id, section]));
  const boundKeys = new Set<string>();
  const seenFactIds = new Set<string>();
  const classificationBySubject = new Map<string, string>();

  for (const binding of bindings) {
    const { factId, classification, inventorySubject } = binding;
    if (seenFactIds.has(factId)) {
      violations.push(`duplicate binding factId '${factId}'.`);
      continue;
    }
    seenFactIds.add(factId);

    if (!(privacyNoticeBoundaries as readonly string[]).includes(classification.noticeBoundary)) {
      violations.push(`binding '${factId}' declares unknown notice boundary '${classification.noticeBoundary}'.`);
      continue;
    }
    if (!(privacyFactFamilies as readonly string[]).includes(classification.factFamily)) {
      violations.push(`binding '${factId}' declares unknown fact family '${classification.factFamily}'.`);
      continue;
    }

    const classificationKey = `${classification.noticeBoundary}/${classification.factFamily}`;
    const previous = classificationBySubject.get(inventorySubject);
    if (previous !== undefined && previous !== classificationKey) {
      violations.push(
        `subject '${inventorySubject}' is multiply classified ('${previous}' and '${classificationKey}').`,
      );
    }
    classificationBySubject.set(inventorySubject, classificationKey);

    const key = `${classification.factFamily} ${inventorySubject}`;
    if (boundKeys.has(key)) {
      violations.push(`duplicate binding for ${classification.factFamily} subject '${inventorySubject}'.`);
    }
    boundKeys.add(key);

    const fact = factsByKey.get(key);
    const pilot = pilotById.get(factId);
    let entailed: (token: string) => boolean;
    if (pilot !== undefined) {
      if (fact !== undefined) {
        violations.push(
          `pilot-evidenced binding '${factId}' is derived by the inventory again; drop it from the pilot-evidenced facts and cite the derived evidence.`,
        );
      }
      const pilotTexts = evaluatePilotEvidence(binding, pilot, readCitedSource, violations);
      // Without a reader the binding has already failed closed above; its
      // tokens are not reported again as unentailed.
      entailed =
        pilotTexts === undefined
          ? () => true
          : (token) => pilotTexts.some((text) => text.includes(canonicalRouteParameters(token)));
    } else {
      if (fact === undefined) {
        violations.push(
          `orphan binding '${factId}': the inventory derives no ${classification.factFamily} subject '${inventorySubject}'.`,
        );
        continue;
      }

      evaluateDerivedEvidence(binding, fact, readCitedSource, violations);

      if (fact.trackedGeneratedDerived === true) {
        violations.push(
          `binding '${factId}' rests on a tracked generated module; generated modules may reconcile a derived fact but may never be its evidence authority.`,
        );
      }

      const universe = new Set(derivePrivacyDisclosureTokenUniverse(fact));
      entailed = (token) => universe.has(token);
    }

    if (binding.factualSummary.trim().length === 0) {
      violations.push(`binding '${factId}' has an empty factual summary.`);
    }

    const consumingSectionIds = privacyProductTruthConsumingSectionIds(binding);

    if (classification.noticeBoundary === "consumer-notice" && consumingSectionIds.length === 0) {
      violations.push(`consumer-notice binding '${factId}' names no consuming Privacy section.`);
    }
    if (classification.noticeBoundary === "operator-only" && consumingSectionIds.length > 0) {
      violations.push(
        `operator-only binding '${factId}' names consuming Privacy section(s) [${consumingSectionIds.join(", ")}]; operator-only facts are proved outside the consumer disclosure boundary.`,
      );
    }

    for (const disclosure of binding.disclosures) {
      const section = sectionsById.get(disclosure.sectionId);
      if (section === undefined) {
        violations.push(`binding '${factId}' names unknown consuming section '${disclosure.sectionId}'.`);
        continue;
      }
      if (disclosure.requiredTokens.length === 0) {
        violations.push(`binding '${factId}' requires no disclosure token in section '${disclosure.sectionId}'.`);
      }
      for (const token of Object.keys(disclosure.wording ?? {})) {
        if (!disclosure.requiredTokens.includes(token)) {
          violations.push(
            `binding '${factId}' gives wording for '${token}', which section '${disclosure.sectionId}' is not required to disclose.`,
          );
        }
      }
      for (const token of disclosure.requiredTokens) {
        if (!entailed(token)) {
          violations.push(
            `binding '${factId}' requires disclosure token '${token}', which its ${pilot === undefined ? "derived" : "pilot"} evidence does not entail.`,
          );
          continue;
        }
        const wording = disclosure.wording?.[token];
        const disclosed =
          wording === undefined
            ? textDisclosesToken(section.draftText, token)
            : wording.trim().length > 0 && section.draftText.includes(wording);
        if (!disclosed) {
          violations.push(
            `Privacy section '${disclosure.sectionId}' does not disclose '${token}'${wording === undefined ? "" : ` as '${wording}'`} required by binding '${factId}'.`,
          );
        }
      }
    }

    for (const gap of binding.gaps ?? []) {
      const section = sectionsById.get(gap.sectionId);
      if (section === undefined) {
        violations.push(`binding '${factId}' names unknown section '${gap.sectionId}' for a fact the text leaves out.`);
        continue;
      }
      if (
        gap.openQuestion.trim().length === 0 ||
        !section.reviewManifest.openQuestions.some((question) => question.startsWith(gap.openQuestion))
      ) {
        violations.push(
          `Privacy section '${gap.sectionId}' asks no open question '${gap.openQuestion}' about a fact of binding '${factId}' that the text leaves out.`,
        );
      }
      if (
        gap.disclosedBy.length === 0 ||
        gap.disclosedBy.some((words) => textDisclosesToken(policyPlainText(section.draftText), words))
      ) {
        violations.push(
          `binding '${factId}' says section '${gap.sectionId}' leaves out '${gap.openQuestion}', but the text now covers it or nothing would show that it does; require the disclosure instead.`,
        );
      }
    }

    if (classification.noticeBoundary === "operator-only") {
      const bare = binding.inventorySubject.endsWith("*")
        ? binding.inventorySubject.slice(0, -1)
        : binding.inventorySubject;
      for (const { place, text } of operativeTexts(artifact)) {
        if (textDisclosesToken(text, bare)) {
          violations.push(
            `operator-only subject '${binding.inventorySubject}' appears in the operative copy of ${place}; it must stay outside the consumer disclosure boundary.`,
          );
        }
      }
      const counselVisible = artifact.sections.some((section) =>
        section.reviewManifest.openQuestions.some((question) => textDisclosesToken(question, bare)),
      );
      if (!counselVisible) {
        violations.push(
          `operator-only subject '${binding.inventorySubject}' is not counsel-visible in any Privacy review manifest open question.`,
        );
      }
    }
  }

  for (const pilot of pilotById.values()) {
    if (!seenFactIds.has(pilot.factId)) {
      violations.push(`pilot-evidenced fact '${pilot.factId}' has no binding.`);
    }
  }

  for (const fact of inventory.facts) {
    const key = `${fact.factFamily} ${fact.subject}`;
    if (!boundKeys.has(key)) {
      violations.push(
        `missing binding: the inventory derives ${fact.factFamily} subject '${fact.subject}' with no classification binding.`,
      );
    }
  }

  return violations.sort();
}
