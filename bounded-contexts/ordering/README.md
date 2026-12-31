# Ordering Bounded Context

## Purpose

Ordering owns the commercial commitment between buyer and seller after Checkout asks for orders grouped by seller account.

Cart lines and order lines are product-scoped commitments. Ordering carries the resolved product through checkout and order creation:

- `catalogItemId`
- `productId`
- normalized `selectedOptions`

If an item uses a `condition` dimension, that condition is represented inside the selected dimensions and product summary. Ordering does not persist a separate condition field.

## Owns

- Order creation from listing purchases and accepted offers
- Order lines
- Marketplace sales fee snapshots emitted by listing and offer workflows
- Buyer and seller pairing per order
- Pending-payment and cancelled order status
- Pre-shipment cancellation rules
- Buyer self-service purchase cancellation and seller self-service sale cancellation while Fulfillment has not started packing
- Provider-agnostic tax quote contracts and local deterministic tax quote behavior (`features/tax-quotes`)
- State-by-state tax nexus threshold tracking and collection-provider dependency posture (`features/tax-nexus`)
- Tax readiness language for production marketplace promotion
- Customer-facing purchase and sale money timelines projected from Payments refund, Support case, and Settlement reconciliation facts
- Whether the bank disputes an order's payment, and how that ended, on every order read. Fulfillment holds the shipment
- Cancelling an unshipped order whose whole payment was lost in a dispute, once an operator switches that on

## Does Not Own

- Listing negotiation
- Payment processor state
- Shipment tracking
- Shipment cancellation execution
- Seller payout accounting
- Tax remittance or filing workflows
- Tax provider adapter selection by deployables

## Ubiquitous Language

Ordering terminology is defined in [GLOSSARY.md](./GLOSSARY.md).
Postage policy evaluation and package-plan snapshots are documented in [Postage Policy](./docs/postage-policy.md).
Order Protection allocation and the ratified worked examples are documented in [Order Protection Economics](./docs/order-protection-economics.md).
Buyer and seller self-service cancellation are documented in [Self-Service Purchase Cancellation](./docs/self-service-purchase-cancellation.md).

## Core Aggregates and Process Managers

- Order
- Order Line
- Accepted Offer Commitment Projector

## Incoming Dependencies

- Identity for transaction-party account references
- Marketplace for active product supply and accepted offer decisions, and Checkout for Sell List sales that ended with part of an acceptance batch
- Catalog for which printing a single card is. An order line keeps it as it was when the order was placed, and says nothing when Ordering had not heard it yet
- Inventory reservation outcome events for post-commitment hold execution and release
- Payments for refund progress, actual per-order refunded amounts and payment disputes
- Platform Operations for support case resolution context
- Settlement for reconciled proceeds-hold release facts

## Outgoing Integration Events

- `OrderCreated`
- `OrderSplit`
- `OrderCancelled`

## Invariants

1. Checkout owns cart intent and checkout session lifecycle.
2. Ordering consumes Marketplace sales fee snapshots and does not resolve sales fee policy at order time.
3. Checkout lines express buyer intent for a product; concrete listing and inventory matching happen when Ordering creates orders.
4. A checkout session may produce one or more orders grouped by seller account.
5. Inventory holds are placed only when an order is committed and released if the order is cancelled while pending.
6. Buyer self-service purchase cancellation and seller self-service sale cancellation after payment are available only before Fulfillment records packing start.
7. Buyers correct purchase mistakes by cancelling and rebuying, not by editing committed order terms.
8. Tax quotes stay provider-agnostic behind resolver interfaces; orders store immutable tax snapshots after quote resolution.
9. Production marketplace launch may use zero-tax snapshots only while tax readiness evidence confirms no tracked jurisdiction requires collection; provider-backed quotes become required before collecting sales tax in any registered or collecting jurisdiction.
10. One durable Order Source Claim owns the complete order-id set for each checkout source identity, so retries never depend on order-page projection freshness.
11. Order creation validates line multiplication, item-subtotal summation, buyer-charge summation, and Marketplace fee/seller-net splits with integer-cent arithmetic before recording an order.
12. Order detail owns fulfillment and cancellation status but serves Marketplace's canonical directional Review facts from an Ordering-owned projection; it does not duplicate review eligibility, hold, reveal, or response policy.
13. Offers accepted together carry one acceptance batch, and Ordering waits for the whole batch so that Offers with the same buyer, destination, seller and origin share one order and one shipping quote. When Checkout records that the sale ended with part of a batch accepted, Ordering records how many Offers that was and orders them as soon as it has that many. Neither fact waits for the other. An Offer accepted beyond that number gets its own order.
14. Orders in progress never take more units of a Listing than the quantity its seller typed. Ordering claims the units under a lock on the Listing before it creates a checkout's orders, and before Marketplace accepts an Offer. A Listing with too few units left refuses the whole checkout, or the Offer. The claim ends in the transaction that stores the quantity Marketplace counted the order in, when the order is cancelled, or after 15 minutes. An accepted Offer always gets its order. A Listing that offers everything in stock is guarded by Inventory's holds instead.

## Order Outcome

Purchase and sale detail pages present order status, the role-aware Support entry point, and Marketplace's canonical Review state as one outcome surface. Marketplace remains authoritative for Review eligibility, holds, expiry, reveal, and account responses. Ordering projects those published facts locally so order-detail rendering never fans out to Marketplace at request time; projection lag remains explicit and never invents a resolution, remedy, money movement, or responsibility fact.

## Tests

Run `pnpm --filter @chase-sets/ordering run test:watch` for the sub-second watch-mode inner loop. Run `pnpm --filter @chase-sets/ordering run test` before opening a PR.

## Tax

Ordering hosts the former Tax bounded context as the `tax-quotes` and `tax-nexus` slices. Order creation requests tax through the injected `taxQuoteResolver` host port and stores the resulting tax snapshot with the order. The slices stay intentionally provider-light so production tax providers can be added without coupling order creation to vendor APIs.

Production launch posture and promotion gates live in [Production Tax Readiness](docs/production-tax-readiness.md), and state-by-state threshold tracking lives in [Tax Nexus Tracking](docs/tax-nexus-tracking.md).

## Open Extraction Candidates

- Tax calculation (`tax-quotes`, `tax-nexus`) can be extracted into a standalone context later if it grows beyond order-term enrichment.
