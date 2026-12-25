# Marketplace Glossary

This file is the cross-context index for marketplace language. Detailed definitions live in the owning bounded context glossary; use those local glossaries as the source of truth when changing behavior, events, schemas, APIs, or UI copy.

Aggregate language and projection language may differ. When they do, each model name must stay within its surface: the Ordering aggregate is `Order`, the buyer read model is `Purchase`, and the seller read model is `Sale`.

## Scheduled Job Declaration

A **Scheduled Job Declaration** is a context's `scheduledJobs` manifest contribution: an existing runner's identity, scheduling metadata, factory binding, runtime-profile eligibility, runner group and lock scope. The owning context defines its work; infrastructure composes it through the static worker context registry and retains scheduling and lease mechanics. See [Bounded Context Module](../contracts/bounded-context-module/README.md#scheduled-jobs).

## Language Constitution

Bounded contexts own behavior and the words for that behavior. A context-local `GLOSSARY.md` is the source of truth for local terms; this master glossary indexes cross-context terms, external-facing terms, and language families that are easy to confuse.

Ubiquitous language must use natural marketplace words that can appear in code, API docs, operator docs, and account-facing copy without translation. If a term is too internal for product copy, keep it out of the domain glossary or name the domain concept more plainly.

Shared words are allowed only when the owning behavior stays clear. When two contexts need the same plain word for different behavior, the local glossary must qualify the term, and the master glossary must disambiguate the family before the word spreads into schemas, events, APIs, or UI copy.

## Adaptation Rules

Use the owning context's term unchanged when consuming its published fact. For example, a projection that consumes Inventory hold events still says Inventory Hold, Hold Purpose, or Hold Release Reason.

Name a qualified local term when the behavior changes ownership or lifecycle. For example, Settlement uses Payout Release Hold because it blocks wallet availability, not Inventory stock.

Adapters translate provider, protocol, or transport vocabulary at the boundary. Domain code and durable docs keep the Chase Sets term unless the external word is itself the marketplace term users see.

Avoid generic family names as standalone durable terms outside their owner. Do not introduce bare Policy, Channel, or Hold in a new context; qualify the behavior, owner, or surface.

## Ratchet Rules

Every new `context.json` owned noun and declared event noun must resolve to a local glossary term heading before it ships.

Every new repeated or overloaded glossary heading must either reuse the same behavior owner or add a Cross-Context Disambiguation row here.

The glossary coverage baseline is only a migration ledger. Existing rows may be removed as local glossaries catch up, but new drift belongs in the same guard and should not create a parallel allowlist.

## Account Role Language

Use **Account** for identity, permissions, setup, wallet, inventory ownership, listings, navigation, and account settings.

Use **Buyer** and **Seller** only when naming transaction endpoints: the buyer account pays and receives products, while the seller account provides products and receives settlement. When both meanings could be confused, use phrases such as "buyer account in this order" or "seller account for this sale."

Preferred account-language examples include account cart, account inventory, listing owner, inventory owner, purchasing account, selling account, and payout-ready account. Avoid language that implies separate buyer-capable or seller-capable account classes.

Do not create buyer-specific or seller-specific account profiles, onboarding identities, or endpoint families. Public profile and trust surfaces should be account profile/reputation surfaces, with buyer or seller labels added only inside a concrete transaction, listing, offer, purchase, sale, shipment, support, fee, or payout context.

Do not rename durable event fields, persisted columns, provider metadata, or transaction projections merely to remove buyer or seller. Rename only when the term describes account identity or account capability rather than the endpoint role inside a commerce transaction.

## Term Ownership

| Term | Owning source | Notes |
| --- | --- | --- |
| Acknowledged Epoch Closure | Event Core | Owner configuration lifecycle: `OPEN` → `CLOSING` → `APPLIED`, installed only after every registered consumer receipt. |
| Guard History | Event Core | Canonical per-key, per-incarnation epoch records; caches and snapshots never seed it. |
| CLOSED-THROUGH Receipt | Event Core | Durable consumer acknowledgement that a source epoch is no longer observable in that store incarnation. |
| Store Incarnation | Event Core | The identity of one consumer or owner store lifetime used to reject stale grants. |
| Owner-Stream Reservation | Event Core | Owner-local promise for one consumer request, target and command fingerprint; it is not an Owner-Stream Seal. |
| Owner-Stream Seal | Event Core | Canonical owner-state version and store incarnation captured by a reservation. |
| Request Terminal | Event Core | Consumer-local final CAS record that moves one request from OPEN to COMMITTED or ABORTED. |
| Invalidation Intent | Event Core | Durable owner-side request to close a generation after affected request terminals settle. |
| Source Topology | Event Core | Registered consumer store incarnations and their topology revision for one configuration key. |
| Account | [Identity](../bounded-contexts/identity/GLOSSARY.md) | Root identity for marketplace participation. |
| Shipping Address | [Identity](../bounded-contexts/identity/GLOSSARY.md) | Account-owned recipient destination reused during checkout; not an Inventory storage location or Fulfillment ship-from location. |
| Buyer | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Transaction role played by an Account. |
| Seller | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Transaction role played by an Account. |
| Catalog Item | [Catalog](../bounded-contexts/catalog/GLOSSARY.md) | Canonical parent definition of a thing. |
| Product | [Catalog](../bounded-contexts/catalog/GLOSSARY.md) | Valid sellable option combination under a Catalog Item. |
| Product Measure Profile | [Catalog](../bounded-contexts/catalog/GLOSSARY.md) | Reusable physical measurement rule for Products that share size, weight, stack behavior, and physical flags. |
| Physical Flag | [Catalog](../bounded-contexts/catalog/GLOSSARY.md) | Physical property of a Product (rigid, bendable, metal, jumbo, or irregular) declared on its Product Measure Profile; never a product kind. |
| Resolved Product Measure | [Catalog](../bounded-contexts/catalog/GLOSSARY.md) | Per-Product measurement snapshot published for shipping quote and fulfillment use. |
| Product Contents | [Catalog](../bounded-contexts/catalog/GLOSSARY.md) | Catalog-owned relationship describing what one configured Product contains. |
| Product Content Type | [Catalog](../bounded-contexts/catalog/GLOSSARY.md) | Configured Catalog data that names and orders the meaning of a Product Content Line. |
| Product Content Inclusion Policy | [Catalog](../bounded-contexts/catalog/GLOSSARY.md) | Configured Catalog data that describes exact, variable, random, optional, choice-based, or other inclusion semantics. |
| Reference Type | [Catalog](../bounded-contexts/catalog/GLOSSARY.md) | Reusable kind of rich descriptive catalog value, such as Expansion, Series, or Product Line. |
| Reference Record | [Catalog](../bounded-contexts/catalog/GLOSSARY.md) | Rich reusable catalog value that can be selected by item fields and carry attributes or relationships. |
| Inventory Item | [Inventory](../bounded-contexts/inventory/GLOSSARY.md) | Account-owned stock for one resolved product and storage location. |
| Hold | [Inventory](../bounded-contexts/inventory/GLOSSARY.md) | Inventory-owned block against available stock. |
| Hold Purpose | [Inventory](../bounded-contexts/inventory/GLOSSARY.md) | Structured vocabulary for why stock is held; Marketplace mirrors it from Inventory events. |
| Hold Release Reason | [Inventory](../bounded-contexts/inventory/GLOSSARY.md) | Structured vocabulary for why held stock returned to availability without consumption. |
| Hold Collision | [Inventory](../bounded-contexts/inventory/GLOSSARY.md) | A stock reduction that conflicts with active Inventory Holds and resolves through Protect Orders or Honor Offline. |
| Restock Decision | [Inventory](../bounded-contexts/inventory/GLOSSARY.md) | Seller choice for returned stock after dispatch; outcomes are `restocked` and `written-off`, with `return-restocked` as the restock adjustment reason. |
| Listing | [Marketplace](../bounded-contexts/marketplace/GLOSSARY.md) | Seller-published ask before an order exists. |
| Offer | [Marketplace](../bounded-contexts/marketplace/GLOSSARY.md) | Account-submitted purchase proposal before an order exists. |
| Seller Listing Availability | [Marketplace](../bounded-contexts/marketplace/GLOSSARY.md) | Account-level overlay that temporarily prevents active listings from creating new seller commitments without changing listing status. |
| Cart | [Checkout](../bounded-contexts/checkout/GLOSSARY.md) | Internal Checkout term for mutable saved buyer purchase intent. Use `Buy Cart` in marketplace UI when seller-side Sell List is also present. |
| Buy Cart | [Checkout](../bounded-contexts/checkout/GLOSSARY.md) | Account-facing buyer review surface for selected listings and product-level Smart Match listing lines before checkout commitment. |
| Sell List | [Checkout](../bounded-contexts/checkout/GLOSSARY.md) | Account-facing seller review surface for selected offers and product-level Smart Match offer lines before sale commitment. Marketplace Offer Matches can source selected offers into it, but Checkout owns the durable review state. |
| Smart Match | [Checkout](../bounded-contexts/checkout/GLOSSARY.md) | User-facing label for Checkout-owned matching and optimization over product-level Buy Cart or Sell List lines. |
| Checkout Session | [Checkout](../bounded-contexts/checkout/GLOSSARY.md) | Active purchase workflow before orders and payment. |
| Offer Intent | [Checkout](../bounded-contexts/checkout/GLOSSARY.md) | Checkout-owned source intent that captures purchase intent before submitting a Marketplace-owned Offer. |
| Order | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Commercial commitment between buyer and seller accounts. |
| Line Item Amount Publication | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Additive Ordering fact publishing canonical line totals for downstream validation. |
| Purchase | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Buyer-facing order projection. |
| Sale | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Seller-facing order projection. |
| Self-Service Purchase Cancellation | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Buyer-initiated cancellation of a paid purchase before Fulfillment starts package preparation. |
| Shipment | [Fulfillment](../bounded-contexts/fulfillment/GLOSSARY.md) | Physical delivery execution for an order. |
| Package Plan | [Fulfillment](../bounded-contexts/fulfillment/GLOSSARY.md) | Immutable package dimensions, weight, mailpiece class, and measurement-version snapshot executed by Fulfillment. |
| Letter Mailpiece | [Fulfillment](../bounded-contexts/fulfillment/GLOSSARY.md) | Non-parcel shipment path for low-risk orders the Postage Policy finds letter eligible. |
| Shipping Evidence Tier | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Evaluated delivery-evidence level committed to the order shipping plan and consumed by Fulfillment. |
| Carrier Insurance Required | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Postage policy result requiring carrier insurance on the label request for high-value orders. |
| Cancellation Cutoff | [Fulfillment](../bounded-contexts/fulfillment/GLOSSARY.md) | Shipment state boundary that closes self-service purchase cancellation. |
| Review | [Marketplace](../bounded-contexts/marketplace/GLOSSARY.md) | Post-transaction account evaluation. |
| Payment | [Payments](../bounded-contexts/payments/GLOSSARY.md) | External charge or refund workflow. |
| Payment Dispute Evidence | [Payments](../bounded-contexts/payments/GLOSSARY.md) | Processor dispute evidence assembled from Payments-owned order mirrors and Fulfillment-owned shipment facts. |
| Buyer-Paid Share | [Payments](../bounded-contexts/payments/GLOSSARY.md) | Captured payment amount attributable to a cancelled order, including allocated checkout fee. |
| Wallet | [Settlement](../bounded-contexts/settlement/GLOSSARY.md) | Marketplace ledger balance container. |
| Payout | [Settlement](../bounded-contexts/settlement/GLOSSARY.md) | Transfer of eligible funds to an account. |
| Payout Fee | [Settlement](../bounded-contexts/settlement/GLOSSARY.md) | Percentage-plus-fixed policy amount associated with a requested Payout, including a separately configurable first-Payout-of-month fixed component. |
| Wallet Adjustment | [Settlement](../bounded-contexts/settlement/GLOSSARY.md) | Cash-equivalent, operator-requested-and-approved correction to a Wallet balance, posted as one immutable `adjustment`-kind Ledger Entry. Distinct from the future non-withdrawable Marketplace Credit (#4891). See [ADR 0020: Wallet Adjustment Authority And Balance Types](./adr/0020-wallet-adjustment-authority-and-balance-types.md). |
| Commercial Terms Resolution | [Commercial Terms](../bounded-contexts/commercial-terms/GLOSSARY.md) | Deterministic seller-side fee policy resolution. |
| Marketplace Sales Fee | [Commercial Terms](../bounded-contexts/commercial-terms/GLOSSARY.md) | Marketplace sales fee policy. Confirmation rules live in [Marketplace Sales Fee Confirmation](../bounded-contexts/marketplace/docs/marketplace-sales-fee-confirmation.md). |
| Marketplace Sales Fee Snapshot | [Marketplace](../bounded-contexts/marketplace/docs/marketplace-sales-fee-confirmation.md) | Account-confirmed per-unit fee snapshot consumed by Ordering. |
| Founders Cohort | [Identity](../bounded-contexts/identity/GLOSSARY.md) | Capped set of beta-admitted Accounts eligible to claim 500 activation-order Founder Numbers. |
| Founder Number | [Identity](../bounded-contexts/identity/GLOSSARY.md) | Permanent number claimed by an admitted Account's first Qualifying Act. |
| Founders Window | [Identity](../bounded-contexts/identity/GLOSSARY.md) | Beta-access-anchored 60-day eligibility period implemented by Commercial Terms as a Founders Window Agreement. |
| Qualifying Act | [Identity](../bounded-contexts/identity/GLOSSARY.md) | Listing creation or Offer submission that can claim a Founder Number for the acting Account. |
| Marketplace Checkout Fee | [Payments](../bounded-contexts/payments/GLOSSARY.md) | Buyer-side payment-level fee policy. Current policy lives in [Payments Marketplace Checkout Fee Policy](../bounded-contexts/payments/docs/marketplace-checkout-fee-policy.md). |
| Promo Bar Message | [Public Presence](../bounded-contexts/public-presence/GLOSSARY.md) | Public marketplace copy shown in the site promo bar for marketplace-wide information. |
| Cohort Quality Signal | [Public Presence](../bounded-contexts/public-presence/GLOSSARY.md) | Wave-1 campaign field (games sold, store link, inventory size) captured only from sell/both-intent Waitlist Signups. |
| Qualified Seller Signup | [Public Presence](../bounded-contexts/public-presence/GLOSSARY.md) | Sell/both-intent Waitlist Signup with a real Cohort Quality Signal (named game plus inventory-size bucket). |
| Wave-1 Admission Bar | [Public Presence](../bounded-contexts/public-presence/GLOSSARY.md) | Pre-declared campaign pass/fail threshold: qualified sellers, five-game coverage, and overall signup floor. |
| Campaign Channel Attribution | [Public Presence](../bounded-contexts/public-presence/GLOSSARY.md) | Durable per-channel Waitlist Signup breakdown by UTM source/medium/campaign. |
| Founders Circle | [Public Presence](../bounded-contexts/public-presence/GLOSSARY.md) | Open warm-holding Discord community surface with a role-gated `#founders-lounge`, ruled by #5893 option A. |
| Creator Seeding | [Public Presence](../bounded-contexts/public-presence/GLOSSARY.md) | Weeks-3–4 outreach channel inviting mid-size creators to share a personal tracked (`?ref=`, `utm_source=creator`) link with their audience; zero new build (#4074). |
| Tax Quote | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Provider-agnostic sales tax calculation. |
| Tax Nexus Readiness | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | State-by-state sales-tax threshold and collection-provider readiness. |
| Collection-Required Jurisdiction | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Jurisdiction where Chase Sets must collect sales tax before accepting covered marketplace orders. |
| Price Signal | [Pricing](../bounded-contexts/pricing/GLOSSARY.md) | Observed input for product-scoped price estimation. |
| Market Price Snapshot | [Pricing](../bounded-contexts/pricing/GLOSSARY.md) | Recorded fair-value output for a resolved product over a defined time window. |
| Notification Center | [Notifications](../bounded-contexts/notifications/GLOSSARY.md) | Account-level surface for recent marketplace updates and simple notification actions. |
| Notification Feed Item | [Notifications](../bounded-contexts/notifications/GLOSSARY.md) | Account-visible update projected into the Notification Center. |
| Notification Preference | [Notifications](../bounded-contexts/notifications/GLOSSARY.md) | Account-level setting that controls notification delivery or notification-center behavior. |
| Product Alert | [Discovery](../bounded-contexts/discovery/GLOSSARY.md) | Account-owned watch on one resolved Catalog Product for listing or limited offer-demand notifications. |
| Wake Intent | [Projection Wake-Intent Scheduler](./architecture/projection-wake-scheduler.md) | Durable control-plane request for a projection group to catch up to a required checkpoint; the scheduler owns claiming, execution, retry, and completion semantics. |
| Projection Wake Relay | [Projection Wake Relay](./architecture/projection-wake-relay.md) | Worker-owned bridge that consumes source event-store wake hints and fans them out into durable projection wake intents. |
| Projection Interest Index | [Projection Interest Index](./architecture/projection-interest-index.md) | Versioned source-to-projection lookup used by the relay and API wake-before-wait paths to decide which checkpoints need wake intents. |
| Inline Apply | [ADR 0025](./adr/0025-write-path-inline-projection-apply.md) | Post-commit, best-effort application of a command's own events to an explicitly eligible same-context projection through the shared application ledger; it is request-bounded, never advances checkpoints, and always defers failures to the asynchronous runner. |
| Source-Context Wake Registry | [Source-Context Wake Registry](./architecture/source-context-wake-registry.md) | Platform rollout source of truth for which source contexts may emit event-store wake notifications and relay fan-out. |
| Platform Work-Signal Composite | [Platform Work-Signal Composite](./architecture/work-signal-composite.md) | Shared internal wake-notification envelope, emitter, waiter, fallback, redaction, metrics, and disposition inventory for wake families. |
| Google Shopping Export Row | [Architecture](./adr/0007-google-shopping-merchant-center-integration.md) | Discovery-owned public export row for one Marketplace Listing submitted or dry-run-evaluated for Google Merchant Center. |
| Merchant Offer ID | [Architecture](./adr/0007-google-shopping-merchant-center-integration.md) | Stable Google-facing offer id derived from immutable Chase Sets Listing identity. |
| External Seller ID | [Architecture](./adr/0007-google-shopping-merchant-center-integration.md) | Google marketplace seller identifier derived from Chase Sets Account identity for multi-seller Merchant Center submissions. |
| Platform Feedback | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Internal product feedback, not public account reputation. |
| Feature Flag Definition | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Platform-owned flag key and fallback declaration. |
| Feature Flag Document | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Versioned staging and production flag state record. |
| Flag Fallback Value | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Definition-level boolean used when no environment document supplies a value. |
| Targeting Default | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Environment-level boolean used when targeting does not select an account or badge. |
| Flag Revision | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Immutable authored revision of a Feature Flag Document. |
| Flag Environment State | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Closed per-environment enablement and targeting state. |
| Targeting Rule | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Future rule for selecting whether an environment state applies. |
| Flag Evaluation Context | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Reserved term for #7185; no shipped type or behavior. |
| Affected Line Item Amount | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Order-line amount and currency fact used by Support to cap offers and adjudications; Payments and Settlement still own accounting. |
| Affected Line Item Amount Contract | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Support validation boundary for selected lines, one currency, and a non-exceeding remedy amount. |
| Sign-In Identifier | [Auth](../bounded-contexts/auth/GLOSSARY.md) | Contact value Auth accepts to start an authentication journey, such as email or phone. |
| Phone Code | [Auth](../bounded-contexts/auth/GLOSSARY.md) | Short-lived Auth challenge sent over SMS and consumed to start or continue a session. |
| Social Login | [Auth](../bounded-contexts/auth/GLOSSARY.md) | Auth-owned sign-in or registration journey through an external provider. |
| Social Login Provider | [Auth](../bounded-contexts/auth/GLOSSARY.md) | External identity provider configured for Social Login, starting with Google and Facebook. |
| Social Login Link | [Identity](../bounded-contexts/identity/GLOSSARY.md) | Identity-owned User fact linking one external provider identity to one User. |
| UCP Profile | [Architecture](./architecture/ucp-agent-commerce.md) | Public `/.well-known/ucp` document that advertises supported Universal Commerce Protocol services and capabilities. |
| UCP Capability | [Architecture](./architecture/ucp-agent-commerce.md) | Standards-facing protocol capability such as catalog search, checkout, or order read; maps to existing bounded-context behavior instead of owning domain state. |
| Agent Coverage | [Architecture](./architecture/ucp-agent-commerce.md#native-mcp-bridge) | Per-route declaration in a context manifest's `agentCoverage` key: the native MCP tools that cover an admin route, a closed exemption code with a note, or the pending issue that owns the gap. |
| Staging Receipt Lookup Service Actor | [Auth](../bounded-contexts/auth/GLOSSARY.md) | The staging-only service actor resolved from the dedicated eBay receipt lookup bearer; it never accepts a human session or cookie. |
| `channels.receipt.lookup` | [Channels](../bounded-contexts/channels/GLOSSARY.md) | The exact Channels permission required by the staging receipt lookup service actor for the eBay account-deletion receipt lookup operation. |
| Linked Platform Authorization | [Identity](../bounded-contexts/identity/GLOSSARY.md) | User/account consent that lets an external platform act through UCP scopes. |
| Payment Handler | [Payments](../bounded-contexts/payments/GLOSSARY.md) | UCP-facing payment method declaration and instrument-processing contract owned by Payments. |
| Shared Payment Token | [Payments](../bounded-contexts/payments/GLOSSARY.md) | Provider-scoped agent payment credential grant processed without raw card handling. |
| AP2 Mandate | Removed | Retired with the UCP `2026-04-08` mandate scaffold; no context defines it. Headless checkout completion uses a Saved Checkout Instrument under the agent grant spending mandate. |
| Authenticity Case | [Authenticity](../bounded-contexts/authenticity/GLOSSARY.md) | Judgment record for one authenticity-checked order; forwarded on a passed verdict, returned on a failed or inconclusive verdict. |
| Offer Economics Summary | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Live-computed founders 0%-locked-fee cohort report aggregated from Marketplace, Pricing, and Commercial Terms; substantiation source for public campaign fee claims (#4075). |
| Locked-Fee Listing Cohort | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Marketplace listings whose listing-time fee snapshot locked a 0% fee via a Commercial Terms agreement; membership read from Marketplace's `marketplace_listing_pages` snapshot fields. |
| Foregone Fee Estimate | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Offer-economics monitor projection of what the Locked-Fee Listing Cohort's GMV would have cost under Commercial Terms' current published standard schedule. |

## Cross-Context Disambiguation

Channel Sale Observations are Channels' PII-free sale-recording inputs to Inventory.
Channel Order Fulfillment Observations are Channels' shipping facts joined to those
committed sales, not another sale or Fulfillment record. Both definitions and
External Order Reference are owned by the [Channels glossary](../bounded-contexts/channels/GLOSSARY.md).

| Term | Source of truth | Other context use |
| --- | --- | --- |
| Channel Inbound Clamp | [Marketplace](../bounded-contexts/marketplace/GLOSSARY.md) | Marketplace owns the revision-fenced Listing pause and recovery record; [Channels](../bounded-contexts/channels/GLOSSARY.md) coordinates it from a genuine Channel Sync Run and presents its outcome. |
| Hold family | [Inventory](../bounded-contexts/inventory/GLOSSARY.md) owns stock Holds, Hold Purpose, Hold Source Reference, Hold Expiry, Hold Release Reason, Hold Collision, Protect Orders, and Honor Offline. | [Settlement](../bounded-contexts/settlement/GLOSSARY.md) owns Payout Release Hold for wallet availability and Payout Review Hold, the account-scoped operator or risk-alert review signal that lengthens a Payout Release Hold to extended clearance while active and never blocks a payout. Other contexts consume the qualified Inventory terms or name a qualified local hold. |
| Policy family | The context that owns the decision owns each named policy, such as Ordering Postage Policy, Marketplace High-Dollar Listing Publication Policy, Pricing Repricing Policy, or Payments Marketplace Checkout Fee Policy. | Do not use bare Policy as a durable term. Consumers reference the named policy and its owner, and adapters translate provider policy vocabulary at the boundary. |
| Channel family | [Channels](../bounded-contexts/channels/GLOSSARY.md) owns Sales Channel connections and channel-sync language. [Notifications](../bounded-contexts/notifications/GLOSSARY.md) owns account notification delivery language, while platform architecture docs own wake/listener transport channels. | Qualify channel by surface or transport, such as Sales Channel, notification channel, wake channel, or listener channel. Do not let connection or transport channels become notification preferences. |
| Shipping Evidence Tier | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) evaluates and stores the tier in the order shipping plan. | [Fulfillment](../bounded-contexts/fulfillment/GLOSSARY.md) consumes the committed tier during label purchase and records it on postage diagnostics. |
| Adjustment and correction family | [Settlement](../bounded-contexts/settlement/GLOSSARY.md) owns Wallet Adjustment (operator-requested-and-approved cash-equivalent correction), Rebate, and Chargeback Clawback as distinct ledger-entry kinds and posting paths; [ADR 0020](./adr/0020-wallet-adjustment-authority-and-balance-types.md) is the authority. | [Payments](../bounded-contexts/payments/GLOSSARY.md) owns Refund as the external processor-rail reversal of captured buyer funds — a Wallet Adjustment coded `refund-correction` only supplements its wallet-side consequence, never the external transaction itself. The future Marketplace Credit (#4891) is non-withdrawable and must not reuse the Wallet Adjustment command, lifecycle, or available-balance total. |

## Planned Term Ownership

Wallet Funding Payment, Wallet Funding Fee and Wallet Funding Refund belong to [Payments](../bounded-contexts/payments/GLOSSARY.md). Prepaid Balance and its lots belong to [Settlement](../bounded-contexts/settlement/GLOSSARY.md#prepaid-balance); [ADR 0035](./adr/0035-prepaid-balance.md) is the authority. A Refund Reservation is Settlement money authority consumed by Payments; the external charge workflow does not own or write the wallet ledger.

These sections pre-register upcoming milestone vocabulary so future slices have one canonical term and owning context before implementation. Planned terms do not imply shipped behavior; they reserve language for the owning context and prevent drift in issues, docs, APIs, and UI copy.

| Milestone family | Owning source | Planned terms |
| --- | --- | --- |
| m108 reputation | [Marketplace](../bounded-contexts/marketplace/GLOSSARY.md) | Reputation Profile; Reputation Score; Reputation Band; Reputation Signal; Reputation Event; Reputation Window; Reputation Weight; Reputation Adjustment; Reputation Hold; Reputation Appeal; Transaction Review Window; Review Response; Review Revision; Review Moderation; Feedback Tag; Account Trust Signal; Seller Reliability; Buyer Reliability; On-Time Shipment Rate; Dispute Rate; Cancellation Rate. |
| m109 authenticity (remaining phases) | [Authenticity](../bounded-contexts/authenticity/GLOSSARY.md) | Authenticity Claim; Authenticity Evidence; Authenticity Review; Authenticity Decision; Authenticity Exception; Authenticity Badge; Authenticity Guarantee; Authenticity Dispute; Authenticity Chain Of Custody; Listing Authenticity Requirement; Authenticity Photo Set. Authenticity Case, Authenticity Verdict, Verdict Reason Code, and Authenticity Facility are implemented; see the local glossary. |
| m110 platform policy | [Platform Operations](../bounded-contexts/platform-operations/GLOSSARY.md) | Platform Policy; Policy Version; Policy Scope; Policy Decision; Policy Evaluation; Policy Override; Policy Exception; Policy Review; Policy Incident; Enforcement Action; Moderation Action; Trust Queue; Safety Hold. |
| m111-m113 market analytics and repricing | [Pricing](../bounded-contexts/pricing/GLOSSARY.md) | Price Observation; Market-Value Estimate; Comparable Sale; Active Ask; Demand Bid; Spread; Market Depth; Liquidity Score; Sell-Through Rate; Price Volatility; Confidence Band; Market Segment; Price Index; Price Benchmark; Repricing Run; Repricing Candidate; Repricing Recommendation; Repricing Guardrail; Repricing Anchor; Repricing Tolerance; Terminal Price; Floor Price; Ceiling Price; Target Margin; Margin Band; Markdown; Price Experiment; Pricing Alert; Competitive Position; Market Movement. Trades Tape is implemented; see the local glossary. |
| m116-m121 store and inventory locations | [Inventory](../bounded-contexts/inventory/GLOSSARY.md) | Store; Storefront; Store Profile; Location Group; Stock Zone; Bin; Shelf; Aisle; Location Transfer; Transfer Batch; Transfer Line; Transfer Status; Replenishment Need; Inventory Count; Cycle Count; Count Variance; Stock Ledger; Channel Reservation; Channel Fulfillment Rule. Offline Sale, Channel Stock Allocation, and Channel Allocation Mode are implemented; see the local glossary. |
| m116-m121 account capabilities and store teams | [Identity](../bounded-contexts/identity/GLOSSARY.md) | Account Capability; Capability Grant; Capability Restriction; Capability Requirement; Capability Level; Account Standing; Capability Status; Capability Review; Store Team; Store Role; Store Invitation. |
| m116-m121 sales channels | [Channels](../bounded-contexts/channels/GLOSSARY.md) | Sales Channel; Channel Connection; BYO Channel; Channel Account; Channel Authorization; Channel Credential; Channel Webhook; Channel Health; Channel Mapping; Channel Listing Link; Channel Publication; Channel Publication Facts; Channel Composition Profile; Channel Publication Settings; Channel Publication Eligibility; Channel Listing Desired State; Channel Listing Reconciliation Run; Channel Provider Registry; Channel Provider Descriptor; Channel Sync; Channel Sync Run; Channel Sync Error; Channel Inventory Snapshot; Staged Import Batch; Snapshot Basis; Channel Export Surface; Mapping Bootstrap Candidate; Channel Outbound Operation; Outbound Operation Lane; Outbound Operation Attempt; Claimed Operation Reservation; Manual Sync Panel; Channel Inbound Coverage; Channel Inbound Clamp. |
| m116-m121 counter ordering | [Ordering](../bounded-contexts/ordering/GLOSSARY.md) | Counter Order; Drawer Session. |
| m116-m121 multi-location fulfillment | [Fulfillment](../bounded-contexts/fulfillment/GLOSSARY.md) | Fulfillment Location; Ship-From Location; Fulfillment Network; Fulfillment Route; Fulfillment Assignment; Origin Selection; Split Shipment; Pickup; Intake; Transfer Shipment; Packing Station; Handoff Scan; Location Service Area. |
| Wallet billing / capability-usage credit (#4891) | [Settlement](../bounded-contexts/settlement/GLOSSARY.md) | Marketplace Credit; Capability Usage Ledger Entry; Usage Statement Line. Non-withdrawable and usage-scoped; must not reuse the Wallet Adjustment command, lifecycle, or reason-code taxonomy ratified by [ADR 0020](./adr/0020-wallet-adjustment-authority-and-balance-types.md). |
| Card scanning (#4926) | Scanning (planned; no local glossary yet) — [ADR 0031](./adr/0031-card-identification-authority-and-provider-boundary.md) | Card Scan; Scan Session; Identification Attempt; Identification Candidate; Match Confidence Tier; Confirmed Match; Match Correction; Unidentified Scan. Provider identification output is advisory evidence; only an explicit seller-confirmed complete Catalog Product selection is authoritative. Product, Dimension, Option, `catalogItemId`, and `selectedOptions` stay Catalog-owned, and Import Batch stays Inventory-owned. Printing and Variant remain seller-facing descriptions of a Catalog Option selection, not Scanning-owned terms, and bare Correction is never registered — the term is Match Correction. |

## Local Glossaries

Each bounded context keeps its own `GLOSSARY.md` beside its `README.md`. Add terms there first, then add or update this index only when the term crosses context boundaries or appears in product/API docs.
