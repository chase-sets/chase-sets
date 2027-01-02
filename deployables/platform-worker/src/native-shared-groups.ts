import { NATIVE_JOBS, nativeJobFurtherContexts, type NativeJobName } from "./native-jobs";

/**
 * The projection groups the native host serves through the shared runner's
 * endpoints (a source, a target and the control plane), by the name its socket,
 * verbs and owner carry. The names must match the host's registry in
 * native/src/projections/shared.rs; each group's replay contract comes from the
 * worker's own subscription, and the host's fingerprint must attest the same.
 * A group that reads several sources (one subscription per source, sharing one
 * target, checkpoint table and lease) lists them in `sourceContextNames`, in the
 * order the host's registry (`multi_groups!`) binds them. A single-source group
 * whose runner refreshes a bounded cascade declares that budget in
 * `cascadeBudget`, which its worker subscription's chunk size must equal, or in
 * `nativeCascadeBudget` where the TypeScript handler does the whole fan-out at once; a
 * multi-source group declares each cascading member's budget in
 * `memberCascadeBudgets`, by the source that member reads. A group of any arity
 * that is a reaction declares `reaction`, and one whose handlers also append
 * events to its target declares `signals`; the host of either also takes the
 * worker's decision whether those appends notify the wake relay. A single-source
 * group whose reads count a fact as seen once it is applied, before the
 * checkpoint has passed it, declares `inlineApply`. A
 * group whose runner opens sessions on other databases names their contexts in
 * `furtherContextNames`, in the order the host's registry holds them: first the
 * one whose request terminals its writes settle (a single-source group's only),
 * then those its handlers read or its deferred work writes, which may include a
 * source of a multi-source group. Its host binds and attests each once, and opens one more session at a
 * time for them.
 * A single-source group whose TypeScript subscription reads events it has no
 * handler for lists them in `unhandledEventTypes`; its runner passes over them too.
 * A group whose runner creates orders with the zero-tax quote declares
 * `zeroTaxOrders`; it stays on TypeScript while the worker refuses such orders.
 * A group whose handlers ask Stripe declares `asksStripe`; its host is given the
 * worker's account, and without one the group stays on TypeScript.
 * A group its context declares `nativeHost` is `standalone`: no TypeScript runner can take
 * it, so every worker must list it, and it stands still where the host refuses it at boot.
 */
export const NATIVE_SHARED_GROUPS = Object.freeze({
  allocation: Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-channel-stock-allocation-projection",
    sourceContextName: "inventory",
  }),
  hold: Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-hold-projection",
    sourceContextName: "inventory",
  }),
  "hold-collision": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-hold-collision-projection",
    sourceContextName: "inventory",
  }),
  item: Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-item-projection",
    sourceContextName: "inventory",
  }),
  "item-ledger": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-item-ledger-projection",
    sourceContextName: "inventory",
  }),
  "recovered-item": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-recovered-item-projection",
    sourceContextName: "inventory",
  }),
  reservation: Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-reservation-projection",
    sourceContextName: "inventory",
  }),
  "restock-decision": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-restock-decision-projection",
    sourceContextName: "inventory",
  }),
  "storage-location": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-storage-location-projection",
    sourceContextName: "inventory",
  }),
  turnaround: Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-turnaround-projection",
    sourceContextName: "inventory",
  }),
  authenticity: Object.freeze({
    targetContextName: "authenticity",
    projectionName: "authenticity-case-projection",
    sourceContextName: "authenticity",
  }),
  dismissal: Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-attention-dismissal-projection",
    sourceContextName: "catalog",
  }),
  "scope-mapping": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-provider-scope-mapping-projection",
    sourceContextName: "catalog",
  }),
  "catalog-category": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-category-projection",
    sourceContextName: "catalog",
  }),
  "catalog-field": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-field-projection",
    sourceContextName: "catalog",
  }),
  "catalog-template": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-display-template-projection",
    sourceContextName: "catalog",
  }),
  blueprint: Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-blueprint-projection",
    sourceContextName: "catalog",
  }),
  component: Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-component-projection",
    sourceContextName: "catalog",
  }),
  dimension: Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-dimension-projection",
    sourceContextName: "catalog",
  }),
  "reference-data": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-reference-data-projection",
    sourceContextName: "catalog",
  }),
  "scope-registry": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-scope-registry-projection",
    sourceContextName: "catalog",
  }),
  "admin-blueprint": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-admin-blueprint-detail-projection",
    sourceContextName: "catalog",
  }),
  "admin-category": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-admin-category-projection",
    sourceContextName: "catalog",
  }),
  "admin-component": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-admin-component-detail-projection",
    sourceContextName: "catalog",
  }),
  "admin-item": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-admin-catalog-item-projection",
    sourceContextName: "catalog",
  }),
  "source-observe": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-source-observation-projection",
    sourceContextName: "catalog",
  }),
  alias: Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-alias-projection",
    sourceContextName: "catalog",
  }),
  measures: Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-product-measures-projection",
    sourceContextName: "catalog",
  }),
  "catalog-item": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-item-projection",
    sourceContextName: "catalog",
  }),
  "product-contents": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-product-contents-projection",
    sourceContextName: "catalog",
  }),
  cart: Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout.cart-projection",
    sourceContextName: "checkout",
    inlineApply: true,
  }),
  "checkout-session": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout.session-projection",
    sourceContextName: "checkout",
  }),
  "shared-page": Object.freeze({
    targetContextName: "collections",
    projectionName: "collections.saved-list-shared-page-projection",
    sourceContextName: "collections",
  }),
  "api-key": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-api-key-projection",
    sourceContextName: "identity",
  }),
  invitation: Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-invitation-projection",
    sourceContextName: "identity",
  }),
  "user-preferences": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-user-preferences-projection",
    sourceContextName: "identity",
  }),
  "shipping-address": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-shipping-address-projection",
    sourceContextName: "identity",
  }),
  "founder-claim": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-founders-cohort-projection",
    sourceContextName: "identity",
  }),
  "postage-policy": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-postage-policy-projection",
    sourceContextName: "ordering",
  }),
  "payment-page": Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-payment-projection",
    sourceContextName: "payments",
  }),
  "order-email": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-order-transactional-email-projection",
    sourceContextName: "ordering",
  }),
  // A reaction: a support resolution that cancels an order appends Ordering's own event.
  "support-cancel": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-support-cancellation",
    sourceContextName: "platform-operations",
    reaction: true,
  }),
  // Reactions: a support request's lifecycle appends the order's review hold and scoring events.
  "hold-reaction": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-review-hold-reaction",
    sourceContextName: "platform-operations",
    reaction: true,
  }),
  "scoring-reaction": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-review-scoring-reaction",
    sourceContextName: "platform-operations",
    reaction: true,
  }),
  // A reaction: an operator's moderation of a reported review appends the review's own event.
  "moderate-review": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-review-moderation-reaction",
    sourceContextName: "platform-operations",
    reaction: true,
  }),
  // A reaction: an operator's directive to remove a reported listing appends the listing's own event.
  "moderate-listing": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-listing-moderation-reaction",
    sourceContextName: "platform-operations",
    reaction: true,
  }),
  // A reaction: an operator's redaction of a reported account's display name appends the account's own events.
  "moderate-profile": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-profile-redaction-reaction",
    sourceContextName: "platform-operations",
    reaction: true,
  }),
  // A reaction that appends nothing: a closed account loses its seller market evidence.
  "evidence-erasure": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-seller-market-evidence-erasure",
    sourceContextName: "identity",
    reaction: true,
  }),
  "founders-window": Object.freeze({
    targetContextName: "commercial-terms",
    projectionName: "commercial-terms-founders-window-reaction",
    sourceContextName: "identity",
    reaction: true,
  }),
  "founder-number": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-founder-claim-reaction",
    sourceContextName: "marketplace",
    reaction: true,
  }),
  "case-opening": Object.freeze({
    targetContextName: "customer-feedback",
    projectionName: "customer-feedback-feedback-case-opening",
    sourceContextName: "customer-feedback",
    reaction: true,
  }),
  "case-delivery": Object.freeze({
    targetContextName: "customer-feedback",
    projectionName: "customer-feedback-notification-delivery-recording",
    sourceContextName: "notifications",
    reaction: true,
  }),
  "reserve-outcome": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-inventory-reservation-outcomes",
    sourceContextName: "inventory",
    reaction: true,
  }),
  "payment-capture": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-payment-capture",
    sourceContextName: "payments",
    reaction: true,
  }),
  // A reaction: an accepted offer, or a batch of them, becomes the orders its commands decide.
  // Its runner knows only the zero-tax quote.
  "offer-accept": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-marketplace-offer-acceptance",
    sourceContextName: "marketplace",
    reaction: true,
    zeroTaxOrders: true,
  }),
  // The same runner's other reaction: a sale that ended with part of its batch accepted orders that part.
  "offer-batch-end": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-unfinished-offer-batch",
    sourceContextName: "checkout",
    reaction: true,
    zeroTaxOrders: true,
  }),
  "offer-work": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-managed-offer-reaction",
    sourceContextName: "pricing",
    reaction: true,
  }),
  // A reaction: what TCGplayer or eBay sells uses up the quantity a seller typed.
  "channel-sold": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-channel-sale-quantity-reaction",
    sourceContextName: "inventory",
    reaction: true,
  }),
  "collision-case": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "support-inventory-hold-collision",
    sourceContextName: "inventory",
    reaction: true,
  }),
  "measure-publish": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-product-measure-resolution",
    sourceContextName: "catalog",
    reaction: true,
  }),
  // Both signal: the end of an Open Order appends its seller's capacity crossing.
  "order-page": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-order-projection",
    sourceContextName: "ordering",
    signals: true,
  }),
  "ship-cancel": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-fulfillment-cancellation-inputs",
    sourceContextName: "fulfillment",
    signals: true,
  }),
  // Signals: each step of a support case appends a fact about its hold.
  "hold-facts": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-support-hold-lifecycle-projection",
    sourceContextName: "platform-operations",
    signals: true,
  }),
  // Signals: a seller whose negative balance opens collections has their listings paused.
  "balance-pause": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-settlement-negative-balance-projection",
    sourceContextName: "settlement",
    signals: true,
  }),
  // Signals: an item without enough stock takes its listings off sale, and enough puts them back.
  "inventory-supply": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-inventory-supply-projection",
    sourceContextName: "inventory",
    signals: true,
  }),
  // Signals: a changed payout review badge appends a fact that places or releases the account's hold.
  "payout-hold": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-payout-review-hold-migration",
    sourceContextName: "identity",
    signals: true,
  }),
  // Signals: how telling a channel that an order shipped ended is appended to the order's package.
  "shipped-outcome": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-channel-tracking-writeback-subscription",
    sourceContextName: "channels",
    signals: true,
  }),
  // Signal: a support case's platform coverage is reserved, and a recovered item's value posted, by
  // appending to the currency's protection reserve.
  "coverage-reserve": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-liability-allocation-reserve-projection",
    sourceContextName: "platform-operations",
    signals: true,
  }),
  "coverage-recover": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-inventory-recovery-workflow",
    sourceContextName: "inventory",
    signals: true,
  }),
  // Signal: a returned shipment opens its seller's restock decisions, and a package a facility takes in
  // becomes a recovered item.
  "returned-stock": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-fulfillment-restock-workflow",
    sourceContextName: "fulfillment",
    signals: true,
  }),
  "recovered-intake": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-fulfillment-recovered-item-workflow",
    sourceContextName: "fulfillment",
    signals: true,
  }),
  // Signals: a return a carrier or a facility took records it on its support case, which can release the refund.
  "shipment-source": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "support-shipment-source-projection",
    sourceContextName: "fulfillment",
    signals: true,
  }),
  // Signals: an order's reservation requests hold its stock, and its cancellation gives the stock back. A stock
  // write first settles any exact repricing request that reserved the item, whose terminals Marketplace holds.
  "order-reserve": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-order-reservation-workflow",
    sourceContextName: "ordering",
    furtherContextNames: Object.freeze(["marketplace"] as const),
    signals: true,
  }),
  // The same runner's other projection: a shipment that left takes its order's units out of stock.
  "order-dispatch": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-order-dispatch-workflow",
    sourceContextName: "fulfillment",
    furtherContextNames: Object.freeze(["marketplace"] as const),
    signals: true,
  }),
  // Signals: an order group reserves, commits and releases its anchor order's shipment.
  "group-admission": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-order-group-admission-subscription",
    sourceContextName: "ordering",
    signals: true,
  }),
  // Signals: an order that is ready creates its shipment, and a cancelled one cancels it.
  "order-source": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-order-source-projection",
    sourceContextName: "ordering",
    signals: true,
  }),
  // Signals: an early fraud warning cancels the shipments of the orders it names.
  "fraud-hold": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-payment-fraud-source-projection",
    sourceContextName: "payments",
    signals: true,
  }),
  // Signals: an order sold on another channel becomes a fulfillment record. Its package is planned from the
  // postage policy, product measures and storage locations that the further contexts hold.
  "channel-order": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-channel-observation-subscription",
    sourceContextName: "channels",
    furtherContextNames: Object.freeze(["ordering", "catalog", "inventory"] as const),
    signals: true,
  }),
  // Signals: a marketplace label's postage is debited from its seller's wallet and credited back. Payments and
  // Identity say when money added by card can be spent.
  "label-postage": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-fulfillment-source-projection",
    sourceContextName: "fulfillment",
    furtherContextNames: Object.freeze(["payments", "identity"] as const),
    signals: true,
  }),
  // Signals: a payment, its refunds and its disputes move money in its buyer's and sellers' wallets. Identity
  // says when an account was created, and with it when money added by card can be spent.
  "payment-source": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-payment-input-projection",
    sourceContextName: "payments",
    furtherContextNames: Object.freeze(["identity"] as const),
    signals: true,
  }),
  // Signals: money added by card becomes Prepaid Balance on the account's wallet.
  "funding-source": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-wallet-funding-source-projection",
    sourceContextName: "payments",
    signals: true,
    readsPrepaidSetting: true,
  }),
  // Signals: a buyer's saved payment methods are mirrored, and the mirror tells the offers that name one.
  "buyer-instrument": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace.buyer-payment-instrument-projection",
    sourceContextName: "payments",
    signals: true,
  }),
  // A reaction: an offer's payment authorization ends when its buyer no longer has the method it names.
  "instrument-check": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace.offer-payment-authorization-reconcile",
    sourceContextName: "marketplace",
    reaction: true,
  }),
  // A reaction: a closed account loses its channel connections and what was kept for them. Marketplace then ends
  // what it may write for each connection, and Auth the access of the connectors paired with it.
  "account-closure": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-account-closure",
    sourceContextName: "identity",
    furtherContextNames: Object.freeze(["marketplace", "auth"] as const),
    reaction: true,
  }),
  // A reaction: a payment's dispute has its evidence sent to Stripe, and the payment records what became of it.
  "dispute-submit": Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-dispute-evidence-submission",
    sourceContextName: "payments",
    reaction: true,
    asksStripe: true,
  }),
  economics: Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-economics-overrides-projection",
    sourceContextName: "pricing",
  }),
  "forecast-ledger": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-forecast-ledger-projection",
    sourceContextName: "pricing",
  }),
  "market-estimate": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-market-price-estimate-projection",
    sourceContextName: "pricing",
  }),
  "repricing-halt": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-repricing-halt-projection",
    sourceContextName: "pricing",
  }),
  "repricing-eval": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-repricing-evaluation-projection",
    sourceContextName: "pricing",
  }),
  "repricing-policy": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-repricing-policy-projection",
    sourceContextName: "pricing",
  }),
  recommendation: Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-recommendation-projection",
    sourceContextName: "pricing",
  }),
  waitlist: Object.freeze({
    targetContextName: "public-presence",
    projectionName: "public-presence-waitlist-projection",
    sourceContextName: "public-presence",
  }),
  "payout-readiness": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-payout-readiness-projection",
    sourceContextName: "settlement",
  }),
  coverage: Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-protection-coverage-projection",
    sourceContextName: "settlement",
  }),
  payouts: Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-payout-projection",
    sourceContextName: "settlement",
  }),
  "payout-email": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-payout-transactional-email-projection",
    sourceContextName: "settlement",
  }),
  wallets: Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-wallet-projection",
    sourceContextName: "settlement",
  }),
  "auth-account": Object.freeze({
    targetContextName: "auth",
    projectionName: "auth-identity-account-projection",
    sourceContextName: "identity",
  }),
  "auth-capability": Object.freeze({
    targetContextName: "auth",
    projectionName: "auth-identity-account-capability-projection",
    sourceContextName: "identity",
  }),
  "auth-invitation": Object.freeze({
    targetContextName: "auth",
    projectionName: "auth-identity-invitation-projection",
    sourceContextName: "identity",
  }),
  "auth-membership": Object.freeze({
    targetContextName: "auth",
    projectionName: "auth-identity-membership-projection",
    sourceContextName: "identity",
  }),
  "auth-user": Object.freeze({
    targetContextName: "auth",
    projectionName: "auth-identity-user-projection",
    sourceContextName: "identity",
  }),
  "item-facts": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-fulfillment-item-facts",
    sourceContextName: "inventory",
  }),
  "channel-shipped": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-tracking-writeback",
    sourceContextName: "fulfillment",
  }),
  "channel-catalog": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-catalog-publication-facts",
    sourceContextName: "catalog",
  }),
  "channel-stock": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-inventory-publication-facts",
    sourceContextName: "inventory",
  }),
  "channel-listing": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-marketplace-publication-facts",
    sourceContextName: "marketplace",
  }),
  "channel-state": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-owned-publication-state",
    sourceContextName: "channels",
  }),
  "channel-connect": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-connection-projection",
    sourceContextName: "channels",
  }),
  "sync-run": Object.freeze({
    targetContextName: "channels",
    projectionName: "tcgplayer-csv-projection",
    sourceContextName: "channels",
  }),
  "checkout-supply": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout-inventory-supply-projection",
    sourceContextName: "inventory",
  }),
  "checkout-offer": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout.offer-standing-projection",
    sourceContextName: "marketplace",
  }),
  "pay-affordance": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout.payment-affordance-projection",
    sourceContextName: "payments",
  }),
  "payment-summary": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout.payment-summary-projection",
    sourceContextName: "payments",
  }),
  "list-picker": Object.freeze({
    targetContextName: "collections",
    projectionName: "collections-saved-list-picker-projection",
    sourceContextName: "collections",
  }),
  "saved-list": Object.freeze({
    targetContextName: "collections",
    projectionName: "collections-saved-list-projection",
    sourceContextName: "collections",
  }),
  "terms-account": Object.freeze({
    targetContextName: "commercial-terms",
    projectionName: "commercial-terms-account-projection",
    sourceContextName: "identity",
  }),
  "alert-notify": Object.freeze({
    targetContextName: "discovery",
    projectionName: "discovery-product-alert-notification-projection",
    sourceContextName: "marketplace",
  }),
  "alert-page": Object.freeze({
    targetContextName: "discovery",
    projectionName: "discovery-product-alert-page-projection",
    sourceContextName: "discovery",
  }),
  // The logos and symbols of sets and games, for Discovery's set list and set pages.
  "set-artwork": Object.freeze({
    targetContextName: "discovery",
    projectionName: "discovery-reference-artwork-projection",
    sourceContextName: "catalog",
  }),
  "listing-photo": Object.freeze({
    targetContextName: "discovery",
    projectionName: "discovery-listing-photo-projection",
    sourceContextName: "marketplace",
  }),
  "fulfill-account": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-account-projection",
    sourceContextName: "identity",
  }),
  // It queues return label work. The worker's label job asks the carrier.
  "support-return": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-support-return-source-projection",
    sourceContextName: "platform-operations",
  }),
  "shipment-email": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-shipment-transactional-email-projection",
    sourceContextName: "fulfillment",
  }),
  "channel-record": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-channel-record-projection",
    sourceContextName: "fulfillment",
  }),
  "shipment-page": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-shipment-projection",
    sourceContextName: "fulfillment",
  }),
  "return-shipment": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-return-shipment-projection",
    sourceContextName: "fulfillment",
  }),
  "inv-catalog": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-catalog-item-projection",
    sourceContextName: "catalog",
    nativeCascadeBudget: 500,
  }),
  "cart-catalog": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout-catalog-item-projection",
    sourceContextName: "catalog",
    nativeCascadeBudget: 500,
  }),
  "cart-picture": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout-catalog-picture-projection",
    sourceContextName: "catalog",
  }),
  "list-catalog": Object.freeze({
    targetContextName: "collections",
    projectionName: "collections-catalog-product-projection",
    sourceContextName: "catalog",
    nativeCascadeBudget: 500,
  }),
  "listing-catalog": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-catalog-item-projection",
    sourceContextName: "catalog",
    nativeCascadeBudget: 500,
  }),
  "listing-picture": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-catalog-picture-projection",
    sourceContextName: "catalog",
  }),
  // Which printing of a card each catalog item is, for the lines of an order.
  "card-variant": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-catalog-card-variant-projection",
    sourceContextName: "catalog",
  }),
  "policy-channels": Object.freeze({
    targetContextName: "channels",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "channels",
  }),
  "policy-feedback": Object.freeze({
    targetContextName: "customer-feedback",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "customer-feedback",
  }),
  "policy-discovery": Object.freeze({
    targetContextName: "discovery",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "discovery",
  }),
  "policy-identity": Object.freeze({
    targetContextName: "identity",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "identity",
  }),
  "policy-market": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "marketplace",
  }),
  "policy-ordering": Object.freeze({
    targetContextName: "ordering",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "ordering",
  }),
  "policy-payments": Object.freeze({
    targetContextName: "payments",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "payments",
  }),
  "policy-ops": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "platform-operations",
  }),
  "policy-pricing": Object.freeze({
    targetContextName: "pricing",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "pricing",
  }),
  "policy-presence": Object.freeze({
    targetContextName: "public-presence",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "public-presence",
  }),
  "policy-settle": Object.freeze({
    targetContextName: "settlement",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "settlement",
  }),
  // Commercial Terms also keeps a document for each fee schedule and account agreement.
  "policy-terms": Object.freeze({
    targetContextName: "commercial-terms",
    projectionName: "platform-policy-document-projection",
    sourceContextName: "commercial-terms",
  }),
  "turnaround-pub": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-turnaround-publication-projection",
    sourceContextName: "marketplace",
  }),
  "review-account": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-review-account-source-projection",
    sourceContextName: "identity",
  }),
  // The review source groups: Ordering, Fulfillment and Platform Operations
  // (support requests) into Marketplace's review eligibility pages.
  "review-orders": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-review-order-source-projection",
    sourceContextName: "ordering",
  }),
  "review-ships": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-review-shipment-source-projection",
    sourceContextName: "fulfillment",
  }),
  "review-support": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-review-support-source-projection",
    sourceContextName: "platform-operations",
  }),
  "metrics-orders": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-seller-metrics-order-source-projection",
    sourceContextName: "ordering",
  }),
  "metrics-ships": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-seller-metrics-shipment-source-projection",
    sourceContextName: "fulfillment",
  }),
  "metrics-support": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-seller-metrics-support-source-projection",
    sourceContextName: "platform-operations",
  }),
  "metrics-disputes": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-seller-metrics-payment-dispute-source-projection",
    sourceContextName: "payments",
  }),
  // What Payments reports of a dispute, as each context that holds an order for it keeps it.
  "dispute-holds": Object.freeze({
    targetContextName: "fulfillment",
    projectionName: "fulfillment-payment-dispute-source-projection",
    sourceContextName: "payments",
  }),
  "dispute-orders": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-order-payment-dispute-projection",
    sourceContextName: "payments",
  }),
  "dispute-support": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "support-payment-dispute-source-projection",
    sourceContextName: "payments",
  }),
  "notice-disputes": Object.freeze({
    targetContextName: "notifications",
    projectionName: "notifications-payment-dispute-outbox-projection",
    sourceContextName: "payments",
  }),
  "offer-payment": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace.offer-payment-authorization-projection",
    sourceContextName: "marketplace",
  }),
  "offer-policy": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-offer-policy-projection",
    sourceContextName: "marketplace",
  }),
  "managed-offer": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-managed-offer-projection",
    sourceContextName: "marketplace",
  }),
  offer: Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-offer-projection",
    sourceContextName: "marketplace",
  }),
  "review-hold": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-review-hold-projection",
    sourceContextName: "marketplace",
  }),
  review: Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-review-projection",
    sourceContextName: "marketplace",
  }),
  "review-notice": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-review-notification-projection",
    sourceContextName: "marketplace",
  }),
  "ordering-supply": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-inventory-supply-input-projection",
    sourceContextName: "inventory",
  }),
  "ordering-account": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-account-projection",
    sourceContextName: "identity",
  }),
  "dispute-evidence": Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-fulfillment-dispute-evidence-source-projection",
    sourceContextName: "fulfillment",
  }),
  "payment-orders": Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-order-input-projection",
    sourceContextName: "ordering",
  }),
  refunds: Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-refund-projection",
    sourceContextName: "payments",
  }),
  "wallet-funding": Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-wallet-funding-projection",
    sourceContextName: "payments",
  }),
  "payment-email": Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-payment-transactional-email-projection",
    sourceContextName: "payments",
  }),
  "refund-email": Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-refund-transactional-email-projection",
    sourceContextName: "payments",
  }),
  "account-appeal": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "account-appeal-projection",
    sourceContextName: "platform-operations",
  }),
  "terms-attention": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "commercial-terms-effective-date-attention-projection",
    sourceContextName: "commercial-terms",
  }),
  "support-orders": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "support-order-source-projection",
    sourceContextName: "ordering",
  }),
  "return-label": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "support-return-label-source-projection",
    sourceContextName: "fulfillment",
  }),
  "support-email": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "support-request-transactional-email-projection",
    sourceContextName: "platform-operations",
  }),
  "price-fulfill": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-fulfillment-input-projection",
    sourceContextName: "fulfillment",
  }),
  "price-market": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-market-input-projection",
    sourceContextName: "marketplace",
  }),
  "price-orders": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-order-input-projection",
    sourceContextName: "ordering",
  }),
  "price-inventory": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-inventory-input-projection",
    sourceContextName: "inventory",
  }),
  "price-catalog": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-catalog-input-projection",
    sourceContextName: "catalog",
  }),
  "discovery-offer": Object.freeze({
    targetContextName: "discovery",
    projectionName: "discovery.offer-standing-projection",
    sourceContextName: "marketplace",
  }),
  // Catalog into Discovery; its runner refreshes at most one 500-item cascade per pass.
  "item-detail": Object.freeze({
    targetContextName: "discovery",
    projectionName: "discovery-item-detail-projection",
    sourceContextName: "catalog",
    cascadeBudget: 500,
    // Subscribed without a handler; the runner's `UNHANDLED` types.
    unhandledEventTypes: Object.freeze([
      "catalog.category.published",
      "catalog.category.deprecated",
      "catalog.category.archived",
    ] as const),
  }),
  // Catalog into Discovery; its runner refreshes at most one 500-listing cascade per
  // pass and reads the worker's marketplace indexing decision, which the host attests.
  "feed-row": Object.freeze({
    targetContextName: "discovery",
    projectionName: "discovery-google-shopping-feed-row-projection",
    sourceContextName: "catalog",
    cascadeBudget: 500,
    indexing: true,
  }),
  "identity-account": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-account-projection",
    sourceContextName: "identity",
  }),
  consent: Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-consent-projection",
    sourceContextName: "identity",
  }),
  "consent-state": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-consent-current-state-projection",
    sourceContextName: "identity",
  }),
  membership: Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-membership-projection",
    sourceContextName: "identity",
  }),
  "identity-user": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-user-projection",
    sourceContextName: "identity",
  }),
  "magic-link-email": Object.freeze({
    targetContextName: "auth",
    projectionName: "auth-session-transactional-email-projection",
    sourceContextName: "auth",
  }),
  "auth-session": Object.freeze({
    targetContextName: "auth",
    projectionName: "auth-session-projection",
    sourceContextName: "auth",
  }),
  "csat-invitation": Object.freeze({
    targetContextName: "customer-feedback",
    projectionName: "customer-feedback-csat-invitation-projection",
    sourceContextName: "customer-feedback",
  }),
  "feedback-case": Object.freeze({
    targetContextName: "customer-feedback",
    projectionName: "customer-feedback-feedback-case-projection",
    sourceContextName: "customer-feedback",
  }),
  "case-attention": Object.freeze({
    targetContextName: "customer-feedback",
    projectionName: "customer-feedback-case-attention-projection",
    sourceContextName: "customer-feedback",
  }),
  "ops-feedback": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "experience-platform-feedback-projection",
    sourceContextName: "platform-operations",
  }),
  "csat-analytics": Object.freeze({
    targetContextName: "customer-feedback",
    projectionName: "customer-feedback-csat-analytics-projection",
    sourceContextName: "customer-feedback",
  }),
  "evidence-locator": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "support-evidence-cleanup-locator-projection",
    sourceContextName: "platform-operations",
  }),
  "ebay-setup": Object.freeze({
    targetContextName: "channels",
    projectionName: "ebay-seller-setup-reconciliation",
    sourceContextName: "channels",
  }),
  "support-page": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "support-request-projection",
    sourceContextName: "platform-operations",
  }),
  "affected-line": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "support-affected-line-amount-projection",
    sourceContextNames: Object.freeze(["ordering", "payments"] as const),
  }),
  "refund-basis": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "support-order-refund-source-projection",
    sourceContextNames: Object.freeze(["ordering", "payments"] as const),
  }),
  "seller-accounts": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout-seller-accounts-projection",
    sourceContextNames: Object.freeze(["identity", "marketplace"] as const),
  }),
  "sell-list": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout.sell-list-projection",
    sourceContextNames: Object.freeze(["checkout", "marketplace", "settlement"] as const),
  }),
  "listing-options": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout-marketplace-listing-options-projection",
    sourceContextNames: Object.freeze(["catalog", "marketplace", "ordering"] as const),
  }),
  "payments-risk": Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-account-risk-source-projection",
    sourceContextNames: Object.freeze(["settlement", "payments"] as const),
  }),
  "support-hold": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-support-hold-projection",
    sourceContextNames: Object.freeze(["payments", "settlement", "platform-operations"] as const),
  }),
  "hold-release": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-support-hold-release-projection",
    sourceContextNames: Object.freeze(["payments", "settlement", "platform-operations"] as const),
  }),
  // Reads the worker's marketplace indexing decision, which the host attests.
  market: Object.freeze({
    targetContextName: "discovery",
    projectionName: "discovery-market-projection",
    sourceContextNames: Object.freeze([
      "identity",
      "catalog",
      "inventory",
      "checkout",
      "marketplace",
      "ordering",
    ] as const),
    indexing: true,
  }),
  "ship-evidence": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-shipping-evidence-projection",
    sourceContextNames: Object.freeze(["ordering", "payments", "fulfillment"] as const),
  }),
  "doc-review": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "public-doc-review-queue-projection",
    sourceContextNames: Object.freeze(["commercial-terms", "platform-operations"] as const),
  }),
  // Pricing's member cascades by its subscription's chunk size, though its handler refreshes none.
  "list-valuation": Object.freeze({
    targetContextName: "collections",
    projectionName: "collections-saved-list-valuation-projection",
    sourceContextNames: Object.freeze(["collections", "pricing"] as const),
    memberCascadeBudgets: Object.freeze({ pricing: 100 }),
  }),
  "review-opp": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-order-review-opportunity-projection",
    sourceContextNames: Object.freeze(["ordering", "fulfillment", "platform-operations", "marketplace"] as const),
  }),
  "money-timeline": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-order-money-timeline-projection",
    sourceContextNames: Object.freeze(["payments", "platform-operations", "settlement"] as const),
  }),
  "risk-alert": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "risk-alert-queue-projection",
    sourceContextNames: Object.freeze(["identity", "marketplace", "payments", "platform-operations"] as const),
  }),
  "reported-content": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "reported-content-queue-projection",
    sourceContextNames: Object.freeze(["identity", "marketplace", "platform-operations"] as const),
  }),
  "appeal-interest": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "account-appeal-interest-projection",
    sourceContextNames: Object.freeze(["identity", "marketplace"] as const),
  }),
  "compliance-sales": Object.freeze({
    targetContextName: "platform-operations",
    projectionName: "seller-compliance-sales-projection",
    sourceContextNames: Object.freeze(["ordering", "payments"] as const),
  }),
  "waitlist-email": Object.freeze({
    targetContextName: "public-presence",
    projectionName: "public-presence-waitlist-transactional-email-projection",
    sourceContextNames: Object.freeze(["public-presence", "identity"] as const),
  }),
  "account-page": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-identity-account-projection",
    sourceContextNames: Object.freeze(["identity", "marketplace"] as const),
  }),
  // Signals: a seller's new Open Order cap appends their capacity crossing.
  "listing-supply": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-marketplace-supply-input-projection",
    sourceContextNames: Object.freeze(["marketplace", "catalog"] as const),
    signals: true,
  }),
  "settle-risk": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-account-risk-source-projection",
    sourceContextNames: Object.freeze(["identity", "marketplace", "payments", "settlement"] as const),
  }),
  "listing-page": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-listing-projection",
    sourceContextNames: Object.freeze(["catalog", "marketplace"] as const),
  }),
  "market-trades": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-market-trades-projection",
    sourceContextNames: Object.freeze([
      "ordering",
      "fulfillment",
      "identity",
      "payments",
      "authenticity",
      "settlement",
    ] as const),
  }),
  "notice-facts": Object.freeze({
    targetContextName: "notifications",
    projectionName: "notifications-source-facts-outbox-projection",
    sourceContextNames: Object.freeze([
      "ordering",
      "fulfillment",
      "inventory",
      "settlement",
      "marketplace",
      "customer-feedback",
      "platform-operations",
      "pricing",
    ] as const),
  }),
  // A reaction: a competing ask or a moved Market Price queues an evaluation of the product's prices.
  "repricing-signal": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-repricing-evaluation-reaction",
    sourceContextNames: Object.freeze(["marketplace", "pricing"] as const),
    reaction: true,
  }),
  // A reaction: a recorded sale or a changed listing has a connection's unsettled order reads tried again.
  "observe-retry": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-fulfillment-observation-retry",
    sourceContextNames: Object.freeze(["inventory", "channels"] as const),
    reaction: true,
  }),
  // A reaction: added or freed stock raises a listing that offers everything in stock. It locks the added
  // units' fees at the seller's Commercial Terms.
  "listing-stock": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-listing-stock-reaction",
    sourceContextNames: Object.freeze(["inventory", "marketplace"] as const),
    furtherContextNames: Object.freeze(["commercial-terms"] as const),
    reaction: true,
  }),
  // A reaction: an order uses up the quantity a seller typed for each of its listings, and gives it back when it is
  // cancelled.
  "sold-quantity": Object.freeze({
    targetContextName: "marketplace",
    projectionName: "marketplace-listing-quantity-reaction",
    sourceContextNames: Object.freeze(["ordering", "inventory"] as const),
    reaction: true,
  }),
  // A reaction that appends nothing: it keeps the units each listing offers, and gives back an order's claim on
  // them once Marketplace has counted the order or the order is cancelled.
  "quantity-claims": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-listing-quantity-reaction",
    sourceContextNames: Object.freeze(["marketplace", "ordering"] as const),
    reaction: true,
  }),
  // A reaction: a changed fact composes a listing for its channels again, and queues what they should show.
  "desired-state": Object.freeze({
    targetContextName: "channels",
    projectionName: "channel-listing-desired-state-reaction",
    sourceContextNames: Object.freeze(["marketplace", "catalog", "inventory", "channels"] as const),
    reaction: true,
  }),
  // Queues an update for each agent platform of an order's buyer. It reads the order's buyer from Ordering,
  // a shipment's order from Fulfillment and the buyer's agent grants from Identity.
  "order-webhook": Object.freeze({
    targetContextName: "auth",
    projectionName: "auth-agent-order-webhook-projection",
    sourceContextNames: Object.freeze(["ordering", "fulfillment", "payments"] as const),
    furtherContextNames: Object.freeze(["ordering", "fulfillment", "identity"] as const),
  }),
  // Keeps the TCGplayer market evidence sellers admitted. It reads from Channels which seller a capture is of.
  "seller-evidence": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-seller-market-evidence-projection",
    sourceContextNames: Object.freeze(["channels", "identity"] as const),
    furtherContextNames: Object.freeze(["channels"] as const),
  }),
  // Signals: a cancelled order's refund is reserved here, and payments.reconciliation asks Stripe for it.
  "cancel-refund": Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-order-cancellation-refund-effect",
    sourceContextNames: Object.freeze(["ordering", "payments"] as const),
    signals: true,
  }),
  // Signals: so is the refund a support request ends in, once any return it waits for allows it.
  "support-refund": Object.freeze({
    targetContextName: "payments",
    projectionName: "payments-support-refund-effect",
    sourceContextNames: Object.freeze(["platform-operations", "fulfillment"] as const),
    signals: true,
  }),
} as const);

export type NativeSharedGroupName = keyof typeof NATIVE_SHARED_GROUPS;
export type NativeSharedGroup = (typeof NATIVE_SHARED_GROUPS)[NativeSharedGroupName];

export function isNativeSharedGroupName(name: string): name is NativeSharedGroupName {
  return Object.hasOwn(NATIVE_SHARED_GROUPS, name);
}

type Registered = Readonly<Record<string, object>>;

/** The registered groups that only the native host can run. */
export function standaloneGroups(registered: Registered = NATIVE_SHARED_GROUPS): readonly string[] {
  return Object.keys(registered).filter((name) => "standalone" in registered[name]!);
}

/**
 * The list, refused where it leaves out a group nothing else would run. A landing worker, which
 * needs no host, runs no such group.
 */
export function requireStandaloneGroups<T extends string>(
  listed: readonly T[],
  needsHost: boolean,
  registered: Registered = NATIVE_SHARED_GROUPS,
): readonly T[] {
  const missing = standaloneGroups(registered).filter((name) => needsHost && !listed.some((other) => other === name));
  if (missing.length > 0)
    throw new Error(`WORKER_NATIVE_PROJECTION_GROUPS must list ${missing.join(", ")}: only the native host runs them.`);
  return listed;
}

/** The contexts a registered group reads, in the host's binding order. */
export function sharedGroupSources(name: NativeSharedGroupName): readonly string[] {
  const group: NativeSharedGroup = NATIVE_SHARED_GROUPS[name];
  return "sourceContextNames" in group ? group.sourceContextNames : [group.sourceContextName];
}

/**
 * Whether a registered group reads the worker's marketplace indexing decision
 * (CHASE_SETS_MARKETPLACE_INDEXING); the host is given it and attests it.
 */
export function sharedGroupReadsIndexing(name: NativeSharedGroupName) {
  return "indexing" in NATIVE_SHARED_GROUPS[name];
}

/** The host's environment variable for a group's indexing decision, `on` or `off`. */
export function sharedGroupIndexingVariable(name: NativeSharedGroupName) {
  return `NATIVE_HOST_${contextEnvironmentToken(name)}_INDEXING`;
}

/** Whether a registered group is a reaction: its ledger records the events it appends to its target. */
export function sharedGroupReacts(name: NativeSharedGroupName) {
  return "reaction" in NATIVE_SHARED_GROUPS[name];
}

/**
 * Whether a registered group's handlers append events to its target: a reaction,
 * or a projection that also signals. Its host takes the worker's wake decision.
 */
export function sharedGroupAppends(name: NativeSharedGroupName) {
  return sharedGroupReacts(name) || "signals" in NATIVE_SHARED_GROUPS[name];
}

/** Whether this group works by whether the worker holds added funds as Prepaid Balance. */
export function sharedGroupReadsPrepaidSetting(name: NativeSharedGroupName) {
  return "readsPrepaidSetting" in NATIVE_SHARED_GROUPS[name];
}

/** Whether a registered group's runner creates orders that carry no sales tax. */
export function sharedGroupCreatesZeroTaxOrders(name: NativeSharedGroupName) {
  return "zeroTaxOrders" in NATIVE_SHARED_GROUPS[name];
}

/** Whether a registered group's handlers ask Stripe. Its host takes the worker's account. */
export function sharedGroupAsksStripe(name: NativeSharedGroupName) {
  return "asksStripe" in NATIVE_SHARED_GROUPS[name];
}

/** Whether a read counts a registered group's fact as seen once it is applied, before its checkpoint. */
export function sharedGroupAppliesInline(name: NativeSharedGroupName) {
  return "inlineApply" in NATIVE_SHARED_GROUPS[name];
}

/** The events a registered single-source group subscribes to without a handler, which its runner passes over. */
export function sharedGroupUnhandledEventTypes(name: NativeSharedGroupName): readonly string[] {
  const group: NativeSharedGroup = NATIVE_SHARED_GROUPS[name];
  return "unhandledEventTypes" in group ? group.unhandledEventTypes : [];
}

/** The contexts a registered group's host opens further sessions on, one at a time. */
export function sharedGroupFurtherContexts(name: NativeSharedGroupName): readonly string[] {
  const group: NativeSharedGroup = NATIVE_SHARED_GROUPS[name];
  return "furtherContextNames" in group ? group.furtherContextNames : [];
}

/** The host's environment variable for whether a group's appends notify the wake relay, `on` or `off`. */
export function sharedGroupWakesVariable(name: NativeSharedGroupName) {
  return `NATIVE_HOST_${contextEnvironmentToken(name)}_WAKES`;
}

/** The cascade budget a registered single-source group declares, if it cascades. */
export function sharedGroupCascadeBudget(name: NativeSharedGroupName): number | undefined {
  const group: NativeSharedGroup = NATIVE_SHARED_GROUPS[name];
  if ("nativeCascadeBudget" in group) return group.nativeCascadeBudget;
  return "cascadeBudget" in group ? group.cascadeBudget : undefined;
}

/** Whether only a registered group's runner cascades, and its TypeScript handler does not. */
export function sharedGroupCascadesNatively(name: NativeSharedGroupName) {
  return "nativeCascadeBudget" in NATIVE_SHARED_GROUPS[name];
}

/**
 * The cascade budget a registered multi-source group declares for the member
 * that reads `source`, if that member cascades.
 */
export function sharedGroupMemberCascadeBudget(name: NativeSharedGroupName, source: string): number | undefined {
  const group: NativeSharedGroup = NATIVE_SHARED_GROUPS[name];
  if (!("memberCascadeBudgets" in group)) return undefined;
  const budgets = group.memberCascadeBudgets as Readonly<Record<string, number>>;
  return Object.hasOwn(budgets, source) ? budgets[source] : undefined;
}

/** Whether a registered group reads several sources through one subscription each. */
export function isMultiSourceGroup(name: NativeSharedGroupName) {
  return "sourceContextNames" in NATIVE_SHARED_GROUPS[name];
}

// The bindings every host holds: Catalog, Discovery and the control plane.
const BASE_CONTEXTS: readonly string[] = ["catalog", "discovery", "control"];

/**
 * The contexts the picker (Collections), these groups and these scheduled jobs
 * bind beyond Catalog, Discovery and control, each once, in a stable order.
 */
export function hostContexts(
  picker: boolean,
  groups: readonly NativeSharedGroupName[],
  jobs: readonly NativeJobName[] = [],
): string[] {
  const contexts: string[] = picker ? ["collections"] : [];
  for (const name of groups) {
    for (const context of [
      ...sharedGroupSources(name),
      NATIVE_SHARED_GROUPS[name].targetContextName,
      ...sharedGroupFurtherContexts(name),
    ]) {
      if (!BASE_CONTEXTS.includes(context) && !contexts.includes(context)) contexts.push(context);
    }
  }
  for (const name of jobs) {
    for (const context of [NATIVE_JOBS[name].targetContextName, ...nativeJobFurtherContexts(name)]) {
      if (!BASE_CONTEXTS.includes(context) && !contexts.includes(context)) contexts.push(context);
    }
  }
  return contexts;
}

/**
 * The contexts the host's projections read events from or write to, each once: its
 * idle check reads these, and none that only a handler or a job opens.
 */
export function projectionContexts(picker: boolean, groups: readonly NativeSharedGroupName[]): string[] {
  return [
    ...new Set([
      "catalog",
      "discovery",
      ...(picker ? ["collections"] : []),
      ...groups.flatMap((name) => [...sharedGroupSources(name), NATIVE_SHARED_GROUPS[name].targetContextName]),
    ]),
  ];
}

/** Every context the host could bind beyond Catalog, Discovery and control. */
export const NATIVE_HOST_CONTEXTS: readonly string[] = Object.freeze(
  hostContexts(
    true,
    Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[],
    Object.keys(NATIVE_JOBS) as NativeJobName[],
  ),
);

/** A context's token in environment names: `inventory`, `commercial-terms` -> `INVENTORY`, `COMMERCIAL_TERMS`. */
export function contextEnvironmentToken(context: string) {
  return context.toUpperCase().replaceAll("-", "_");
}

/** The host's environment variable for a group's socket. */
export function sharedGroupSocketVariable(name: NativeSharedGroupName) {
  return `NATIVE_HOST_${contextEnvironmentToken(name)}_SOCKET`;
}

/**
 * Groups that rewrite the same rows and so move between the TypeScript worker
 * and the native host only together: the review source groups each rewrite
 * Marketplace's review eligibility pages and notification outbox.
 */
export const NATIVE_GROUP_COHORTS: readonly (readonly NativeSharedGroupName[])[] = Object.freeze([
  Object.freeze(["review-orders", "review-ships", "review-support"] as const),
]);

/**
 * The shared groups a worker hands to the native host: a comma-separated list of
 * registered names, empty by default. They ride the category host's process, so
 * they need that host. A cohort is listed whole or not at all.
 */
export function loadNativeProjectionGroups(
  value: string | undefined,
  categoryHost: "off" | "native",
): readonly NativeSharedGroupName[] {
  const names = (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  for (const [i, name] of names.entries()) {
    if (!isNativeSharedGroupName(name) || names.indexOf(name) !== i)
      throw new Error("WORKER_NATIVE_PROJECTION_GROUPS must list registered native groups, each once.");
  }
  if (names.length > 0 && categoryHost !== "native")
    throw new Error("WORKER_NATIVE_PROJECTION_GROUPS requires WORKER_DISCOVERY_CATEGORY_HOST=native.");
  for (const cohort of NATIVE_GROUP_COHORTS) {
    const listed = cohort.filter((name) => names.includes(name));
    if (listed.length > 0 && listed.length < cohort.length)
      throw new Error(`WORKER_NATIVE_PROJECTION_GROUPS must list ${cohort.join(", ")} together.`);
  }
  return Object.freeze(names as NativeSharedGroupName[]);
}
