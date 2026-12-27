# Marketplace Design System Direction

What a marketplace screen has to show, in what order, and in which words. The Corten marketplace (`deployables/corten-pilot/marketplace`) draws these screens with the platform's shared parts.

## Operating Hierarchy

Trust -> Clarity -> Speed -> Comparison -> Aesthetic polish -> Delight

When tradeoffs appear, choose the option that helps buyers make confident purchasing decisions faster.

Design for accounts that can both buy and sell. Buyer and seller labels are contextual transaction roles; account identity, navigation, setup, reputation, profile, inventory, wallet, and onboarding patterns should use account language.

## Design Principles

1. Trust before persuasion.
2. Clarity before cleverness.
3. Speed before visual complexity.
4. Comparison before exploration.
5. Consistency before novelty.
6. Accessibility before aesthetics.
7. Conversion through confidence, not pressure.

## Responsive Design Rules

All functionality must remain available on every supported form factor. Use the token breakpoints (`sm`, `md`, `lg`, `xl`, and `2xl`); do not introduce fixed pixel dimensions, custom pixel breakpoints, or hide interactive functionality without a responsive counterpart. Deliberate fixed-format contracts such as print layouts require a leading `@responsive-exempt <reason>` comment.

Touch targets must remain at least 44px where interaction is expected. Apply the target size to the interactive element or its label while keeping icons, checkbox marks, radio indicators, and other visual glyphs at their intended size. The only exception is `compact` density on pointer-primary dense workbenches; default/comfortable density and coarse-pointer or mobile surfaces always keep the 44px floor.

`pnpm run check:responsive-safety` machine-enforces these rules with the ratcheted [`RESPONSIVE_SAFETY.json`](./RESPONSIVE_SAFETY.json) ledger. The check runs through `verify:static` in scope-gated CI for every pull request that touches production UI paths.

## Visual Language

[Ink & Foil](./INK_FOIL_LANGUAGE.md) sets the surfaces, type, color roles and imagery. On top of it, the marketplace keeps one dominant primary action in each decision area, and gives a reason in words wherever it uses a status color.

Avoid ornamental animation, hidden fees, hidden policies, sparse cards that omit decision signals, and multiple competing primary actions.

Brand expression is allowed in homepage heroes, category campaigns, account stories, onboarding, featured collections, and confirmation moments. Search results, listing cards, detail pages, checkout, payment, support recovery, and policy comprehension should stay calm and task-first.

## Listing Card Contract

The Corten marketplace draws listing cards in its own markup; this contract governs them. Every card must show price, listing account name, account trust, availability, fulfillment, and one primary action. Save, compare, and watchlist are secondary affordances and should never compete visually with the primary action.

Cards may adapt to products, services, rentals, bookings, digital goods, quotes, and local listings, but the signal hierarchy stays stable: item identity, price, account trust, fulfillment, availability, risk reduction, then action.

Real product media renders as the collectible, not as a framed UI thumbnail. Use the shared product media treatment for catalog imagery so alpha-shaped assets, such as Pokemon cards with transparent rounded corners, remain chrome-less in light and dark mode. Catalog cuts a single card's corners into the picture at its game's own size, so a card that shows square corners needs its picture prepared again, not a radius on the page. Do not add image borders, square media backgrounds, wrapper shadows, padding, or forced corner radii around real product images. Empty states, placeholders, and loading-only fallbacks may use neutral surfaces because they describe UI state rather than the physical card.

Product media must use the shared responsive image source contract. Routes should pass the role-appropriate source, `srcset`, `sizes`, width, and height from the owning bounded context's asset set instead of hand-authoring route-local image policy. Search-card product media renders in the compact product slot so Catalog's 224 CSS pixel `search-card` role can use its 448w variant on high-DPR displays without being stretched blurry.

Search result cards use the `search-result` card layout. This layout is a compact horizontal card on mobile and desktop, so product media stays prominent while leaving enough room for wrapped product identity. Two-sided cards may show the permanent fallback image as a subtle card-back preview behind the front image; loading-only fallbacks do not render that preview. Search result cards avoid image-overlay and body status badges, keep the Catalog `search-card` responsive image within its crisp source-size contract, and use one dominant Buy or Sell action with secondary intents quieter beside it. Repeated metadata such as default language and common blueprint labels should not appear before the product title on every search result.

## Product Options Display Contract

Wherever a resolved product's selected options are shown, show the options only: `Raw • Excellent` or `Graded • PSA • 10 Gem Mint`. Do not show Dimension labels such as `Form:` or `Condition:` in the visual label unless the surface is explicitly Catalog authoring or technical diagnostics.

Where the Dimension labels are known, give them to a screen reader: `Product options: Form Raw, Condition Excellent`. A picture that needs the options names them after the item, for example `Pikachu, Raw, Excellent`.

## Account Reputation Summary Contract

Reputation belongs to an account: listing surfaces show the account that published the listing, and offer surfaces show the account that submitted marketplace-wide demand.

It is two lines of text, not a card: no icon, no border, no background, and no separate "View feedback" action. The account name is on the first line, and the rating, review count, or compact new-account state on the second. Only the account name is a link; the feedback state remains plain text.

Do not render the same account name, rating, or review count in multiple cells of the same listing, offer, or checkout row. The account row is the canonical home for account name, feedback summary, and profile navigation. Accounts without feedback use the compact visible label `New` with accessible text that explains there is no feedback yet. Aggregate marketplace labels such as "verified supply" or "marketplace sellers" are not accounts and get no reputation line. Public profile links use `/accounts/:accountSlug`; do not introduce `/sellers/:slug` or profile routes segmented by marketplace side.

## Search And Filtering

Marketplace search filters must preserve buyer momentum: selections stay visible, result counts refresh predictably, and scrolling always has one obvious owner.

- Applied filters stay outside temporary filter surfaces as reversible chips. A selected value also remains visible in its owning facet group even if the refreshed Result Set would otherwise hide that option.
- Facet groups are ordered by usefulness, not by fewest options alone. Use buyer decision value, active-result coverage, selected state, meaningful distinct counts, and stable labels before falling back to alphabetical order.
- Facet option counts refresh from the active Result Set. Counts for one facet group should answer "what options remain if every other filter stays applied and this group can vary?"
- Hide unavailable zero-count options by default, except selected values must remain visible. Do not fill marketplace filters with disabled taxonomy rows unless an expert workflow explicitly needs unavailable comparison.
- Long option lists use progressive depth, not nested scrollbars. Show the most useful values first, provide `Show more` / `Show less`, and add option search for high-cardinality facets such as card name, card number, set, player, team, listing owner, franchise, character, or other catalog-specific attributes.
- Desktop uses a persistent left filter rail or side sheet with one scrollable filter surface. Individual facet groups must not create their own independent scroll containers.
- Mobile uses a compact filter bar plus Bottom Sheet for normal filtering. The sheet body may scroll as one surface with a sticky footer for `Clear` and `Show results`; dense single-facet search should become a focused sheet section or Full Page rather than a scrollbar inside the sheet.
- Live dynamic filtering should update results, counts, and availability without making the layout jump unpredictably. Preserve active chips, group ordering stability, and the user's current place in the filter surface whenever possible.

## Product Action Surfaces

Marketplace product actions use three user-facing intents: Buy, Sell, and Watch. Search captures intent quickly from item cards. Item detail resolves the exact Product and, when needed, the selected Listing or Offer.

- Search result cards may use compact Buy / Sell / Watch language because the user is still scanning, but the card should show one dominant primary action at a time. Buy is primary when active supply exists; Sell is primary when supply is wanted. Watch and the opposite trade-side intent stay visually secondary.
- Item detail should use one action rail, not a long flat action list. Buy, Sell, and Watch are the rail's top-level choices, and it shows the actions of one at a time.
- Inside Buy and Sell, show selected counterparty actions before product-level actions. For Buy, selected Listing actions are `Buy this listing` and `Add listing to Buy Cart`; product actions are `Add product to Buy Cart` and `Make offer`. For Sell, selected Offer actions are `Accept offer` and `Add offer to Sell List`; product actions are `Add product to Sell List` and `Create listing`.
- Watch belongs beside Buy and Sell in the intent control. Listing alerts and offer alerts should not appear as buying or selling actions.
- Item-detail rail labels are object-first. Use `Best available listing` or `Selected listing`, `Selected product`, `Make an offer`, `Best available offer` or `Selected offer`, `List this product`, `Watch listings`, and `Watch offers` as the visible section frame before any mechanism copy.
- Guests see the same Buy, Sell, and Watch choices as signed-in accounts. The rail can explain that account setup happens before checkout, offer acceptance, listing publication, payout, or alert activation, but it must not replace the action with `Register to sell` or similar account-gate copy.
- Advanced matching, optimization, fallback, fee, payout-term, registration, stale-recovery, and alert-delivery rules do not belong in item-detail rails by default. Put them in Buy Cart, Sell List, or checkout, depending on where the user needs the detail.

## Fine Print

Some explanations help a few people and would crowd out the work for everyone else: how the Buy Cart picks a listing, how a fee is worked out, when an alert is sent.

- Required decision facts stay visible. Price, quantity, selected product options, public account identity and reputation, availability, essential payout preview, blocking errors, and final action buttons are never fine print.
- Say it in one plain sentence beside the fact it explains. When that is not enough, put the rest where the person acts on it: the Buy Cart, the Sell List, or checkout.
- A longer explanation goes behind a link or a fold that names its topic, such as `Estimated payout`, never `More info`. Link to the policy page when it affects money or expectations.
- Never use a tooltip alone: a phone has no pointer, and these explanations affect buying, selling, payout, or alert expectations.
- Never put private contact details, a shipping destination, account-specific agreement ids, fee quote fingerprints or raw provider payloads in an explanation.

## Market Book

Item detail market data should use a market-book tab set for `Listings`, `Offers`, `Sales`, and `Details`.

- Listings and Offers are the active liquidity views and should support row selection when exact counterparty action is available.
- Sales can be an empty or deferred state until a trustworthy sales-history read model exists.
- Details can wrap existing catalog facts, but it should not replace the selected Product summary.
- Keep the market book visually distinct from the action rail: the market book explains liquidity, while the rail commits or saves intent.

## Buy Cart And Sell List Review

Buy Cart and Sell List are checkout-plan review surfaces, not generic dashboards.

- Buy Cart groups `Selected listings` separately from `Products`. Selected listing lines preserve exact Listing intent; product lines use Smart Match listings and may fall back to offers.
- Sell List groups `Selected offers` separately from `Products`. Selected offer lines preserve exact Offer intent; product lines use Smart Match offers and may fall back to listing creation.
- Use `Smart Match` as the visible name for matching and optimization. Keep implementation terms such as optimize, locked listing, fulfillment mode, and batch id out of primary UI copy.
- Review surfaces should show the current optimization goal and fallback posture even when detailed controls are progressively disclosed.
- Sellers should see Sell List language, never cart language. The Sell List can still live in Checkout because payment readiness, ordering, payout, and fulfillment orchestration follow the checkout-plan shape.

## Checkout Confidence

Checkout must show item subtotal, shipping, fees, tax, discounts, wallet credit, and final total before payment. The sticky CTA should include the final action, payment confidence copy, and at most one secondary edit or escape action.

## Preview-Backed Forms

Marketplace forms that edit inputs while showing server-calculated previews, totals, fees, eligibility, or fulfillment state must use explicit submit commands. Field blur, keyboard tabbing, and ordinary select/input changes should update local UI state only; they must not route-submit, navigate, or reload the page.

When edits make a visible preview stale, show a concise stale-review state and keep the explicit command visible. Examples include `Refresh totals`, `Save changes`, or `Create purchases and continue to secure payment`. Route actions should keep refresh/review intent separate from commit intent so buyers understand whether they are updating a preview or creating a commercial commitment.

Autosave or live-preview behavior is allowed only when it redraws part of the page without leaving it, drops answers that a later edit has overtaken, preserves keyboard flow, and does not clear partially entered values. Write-then-redirect flows that depend on projected read models must append fresh-write metadata so the reloaded page reads the written state before rendering defaults.

## Real-App Validation

The real marketplace and admin apps are the validation surfaces. Do not recreate a separate showcase project for marketplace UI validation.

Each marketplace route should keep the most decision-critical information visible:

- Relevance: title, category, media, condition, availability.
- Fair price: item price, fees, shipping, taxes, discounts, total.
- Account trust: name, rating, review count, and a badge an operator has given.
- Fulfillment: how it ships, and a delivery estimate where there is one.
- Risk: order protection, return/refund/cancellation policy, secure payment, dispute path.
- Next action: one primary action per decision area.

## Mobile-First Rules

- Listing cards must stay information-rich on mobile and support compact comparison.
- Tables must collapse into scan-friendly cards in mobile contexts.
- Filters should be sheet-friendly, reversible, and summarized as chips. Use desktop side sheets or filter rails and mobile bottom sheets; do not describe filter controls as navigation drawers.
- Facet controls that allow more than one value, such as dynamic condition filters, keep each selected value reversible as an applied chip.
- Avoid scrollbars inside facet groups on mobile. The filter sheet owns vertical scroll, while dense option lists use search, show more/show less, focused section replacement, or a full page.
- Sticky CTAs are mobile-first; desktop should prefer sticky sidebars or inline CTAs that do not cover content.
- Touch targets must remain at least 44px where interaction is expected.

## Accessibility Rules

- Do not rely on color alone for trust, warnings, or status.
- Keep focus visible, and never under a bar that stays in view.
- Use semantic labels on search, filters, controls, and media.
- Preserve readable type sizes and tabular numerals for prices, fees, ratings, and quantities.
- Respect reduced motion and avoid heavy animated surfaces in transactional flows.

## Content Rules

- Required marketplace facts should not be hidden behind tooltip-only disclosure.
- Words live in the locale catalogs, not in the shared parts.
- Trust copy should be calm and specific: explain verification, payment safety, return paths, delivery expectations, and support options without using alarmist language.
- Promotional copy should not compete with checkout, policy, or payment comprehension.

## Promo Bar

The promo bar carries marketplace-wide announcements, fee promotions, shipping-credit reminders, and short operational notices. It stays above public marketplace content, uses concise copy, links to durable policy pages when the message affects money or expectations, and cycles only when more than one active message is present. It must not replace required checkout, fee, policy, or payment disclosure inside transactional flows.

## Progressive Disclosure Defaults

[Progressive Disclosure](./PROGRESSIVE_DISCLOSURE.md) lists what stays in view and what may be folded. In the marketplace, if an advanced setting affects the margin of a low-value card or what a buyer commits to, its current effect is in the fold's note.
