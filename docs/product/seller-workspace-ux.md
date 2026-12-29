# Seller Workspace UX Blueprint

The design contract for the seller workspace: one place where a seller's inventory, prices, orders and shipping stay current across TCGplayer, eBay and Chase Sets with no routine clicks. Every slice of [#12486 Epic: Replace the founder's TCGplayer automation app with Chase Sets for every seller](https://github.com/chase-sets/chase-sets/issues/12486) builds to it. It applies [Todd's product bar](https://github.com/chase-sets/chase-sets/issues/12486#issuecomment-7703947466) and extends the [Seller Desk Blueprint](../../contracts/seller-desk/blueprint.md), which stays the source for the home attention queue, entity actions and ordering policy.

The founder's tools show the jobs, not the design. They expose machinery a seller should never operate: a six-step shipping wizard, a batch pricer, publication and HTTP settings, a cookie warning in the header. This blueprint keeps the jobs and hides the machinery. Product state was read at `origin/main` `361ed62723` (2026-12-14). Numbers in example copy are illustrative. Anything marked **New** does not exist on that commit.

## Rules For Every Screen

1. **One workspace. Channel is a property.** There is one Inventory, one Orders list, one shipping run per ship-from location and one Pricing page. TCGplayer, eBay and Chase Sets appear as a badge and a filter on a card or an order, never as separate tools.
2. **Automation is the resting state.** A page opens with a status sentence, then what needs the seller, then one primary action. A healthy workspace says so in one line and asks for nothing.
3. **One exception, one sentence, one action.** An exception says what happened and what it means in plain words, with a single recovery action, and exists only when the seller can act. Work that is running, waiting or being confirmed is shown as progress with no action. An exception clears by itself when its cause clears.
4. **Safe defaults, no setup ritual.** Nothing is required before pairing. Every setting has a default that is safe to leave alone and shows where its value came from: `Default`, `From your orders` or `You set this`. Presets are named starting points a seller may apply, never universal values.
5. **Decision facts stay visible.** Per [Progressive Disclosure](../../packages/design-system/PROGRESSIVE_DISCLOSURE.md#what-stays-visible), identity, condition, quantity, price, fees, shipping, current status, blocking errors and the primary action are never hidden. Tuning, evidence, history and channel detail are [disclosed](../../packages/design-system/PROGRESSIVE_DISCLOSURE.md#what-can-be-disclosed). If a disclosed setting affects price or margin, the collapsed summary shows its current effect. A longer explanation of a visible number is [fine print](../../packages/design-system/MARKETPLACE_SYSTEM.md#fine-print): it names its topic and never carries an error or a recovery step.
6. **Summary first.** Each page renders from one read that already holds status, counts and the next action (section 5). A page never joins reads or works out state.
7. **Server-rendered, works without JavaScript.** The seller host is the Corten marketplace (`deployables/corten-pilot/marketplace`). Every action is a link or a posted form. Partial updates use `data-patch` and fall back to the full page. Long work shows server-rendered progress that reads itself again and offers `Refresh` without script. Every write carries an attempt key, so a second click or a reload cannot repeat it. Depth opens as an inline disclosure or a linked page. A confirmation is a posted review step, never a script-only overlay. Per the [Panel Interaction Patterns](../../packages/design-system/PANEL_INTERACTIONS.md#decision-tree) decision tree, sequential or high-stakes work (the shipping run, matching, receiving, the authorization, switching tools) is a full page.

## Guarantees The Design Keeps

No screen, default or shortcut may weaken these. They come from [Todd's seller automation ruling](https://github.com/chase-sets/chase-sets/issues/7700#issuecomment-7678100349) and the decisions adopted in the epic.

1. **Only the seller's paired extension talks to TCGplayer.** Chase Sets servers never contact TCGplayer and never receive its credentials, cookies or sessions. No screen asks for a TCGplayer password or offers to sign in for the seller.
2. **Writes run only on qualified behavior.** Each kind of TCGplayer write is qualified once per protocol version by Chase Sets, not by the seller. Until then it is off for every seller and the page says so (`Price updates for TCGplayer are not available yet`). The seller has no ritual either way.
3. **The pace is TCGplayer's.** The extension spaces its requests to each TCGplayer service by that service's own limit (from five a second to one every ten seconds) and slows down when TCGplayer asks. A first import reads orders and cards in turn, about one every two seconds, for as long as there is something to read. The steps of an update stay at least 60 seconds apart. Progress shows honest counts and time, and no control offers to go faster. Orders and unconfirmed checks go ahead of routine market price refresh.
4. **An unconfirmed write is recovered by reading, never by sending again.** There is no inferred rollback and no replay. The seller sees `Confirming with TCGplayer` and is never offered a retry while the outcome is unknown.
5. **Market prices gathered by a seller's extension are private to that seller.** They feed only that seller's pricing, leave out that seller's own listings, and never reach shared estimates or another seller.
6. **One writer per channel account.** Chase Sets writes only while the server has evidence that nothing else is writing (section 3).

## 1. Information Architecture

### Destinations

| Destination | Route | The seller's job there | Today |
| --- | --- | --- | --- |
| Home | `/account/desk` | See sync status, today's shipping and what needs them | Exists with the queue and two working tiles. The status line, Ship today and grouped rows are new. |
| Ship | `/account/sales/shipments` | Run the day's shipping: pick, postage, print, pack, ship | Exists for Chase Sets shipments. Channel orders and the run are new. |
| Pick list | `/account/sales/shipments/picks` | One trip through storage for the run | New |
| Postage | `/account/sales/shipments/postage` | Review packages and one total, confirm once, watch progress | New |
| Labels | `/account/sales/shipments/labels` | Print or reprint bought labels | New |
| Packing slips | `/account/sales/shipments/packing-slips` | Print price-free slips | Exists for Chase Sets shipments |
| Orders | `/account/sales` | Find any order on any channel | Exists for Chase Sets orders. Channel orders and filters are new. |
| Performance | `/account/sales/performance` | Read turnaround and shipping cost | New |
| Inventory | `/account/inventory` | See stock and where it is listed; match cards | Exists. Channel badges and the match queue are new. |
| Receive | `/account/inventory/receive` | Add a purchase with what it cost | New |
| Pricing | `/account/desk/repricing` | Read the goal, limits and results; pause | Exists. The summary header is new. |
| Channels | `/account/channels` and each connection's page | Connect a channel; see automatic updates on or paused | Exists. Pairing, sync status and the authorization are new on this host. |
| Money | `/account/desk/money` | Wallet and payouts | Exists. Unchanged. |

New order-work pages sit under `/account/sales`. Receive sits in the existing Inventory area; seller pages on the Corten host are product's to extend. The Sell navigation lists the destinations in this order: Home, Ship, Orders, Inventory, Pricing, Channels, Performance, Money. The phone bottom bar's Sell menu holds Home, Ship and Orders. Offers, the sell list and buyer pages keep their current places.

### Home: Status, Today, Needs You

Top to bottom on `/account/desk`:

1. **Sync status (new).** One line per connected channel: `TCGplayer: in sync, checked 4 minutes ago`, or the blocking reason (`TCGplayer: sign in to resume`). It collapses to `Everything is in sync.` only when every channel is healthy.
2. **Ship today (new).** `12 orders to ship today. Earliest ship-by: tomorrow.` with the action `Start shipping`. Routine shipping is one card, not twelve queue rows.
3. **Needs you.** The existing attention queue, with its ordering and its `Some signals are temporarily unavailable` marker kept. New: one row per reason with a count (`3 orders are past their ship-by date`) instead of one row per item, and every exception in section 2 appears here with the same sentence and action as on its own page. Progress never appears in this queue.
4. **At a glance.** The band has four tiles. `Active listings` and `Open orders to ship` are read today. `Next payout` and `Wallet balance` are drawn but not wired, so they always read `Unavailable`; wiring them is new work. No other numbers are added here. Depth lives on Performance.

### Channel As A Property

- An Inventory row carries a badge for each place the card is listed and a `Listed on` filter.
- An Orders row carries a channel badge and the channel's own order number.
- Channel-only facts (TCGplayer shipping tiers, eBay listing format, grader and certificate number) are fields on the listing or order page where the seller decides. They never form a separate channel tool.

## 2. Jobs

Each job lists what runs unattended, what is always visible, what is disclosed, defaults, mobile and print notes, then the exceptions as `Seller sees` and `One action`.

### 2.1 Stay Connected

- **Runs by itself:** the extension keeps its connection alive, paces its own requests and resumes after a browser restart. It never signs in for the seller.
- **Always visible:** one status line per channel, the connected account name, and `Automatic updates: On` with `Pause`.
- **Disclosed:** activity (what was sent and confirmed), limits in force, extension version, `Disconnect`.
- **While the seller is signed out of TCGplayer**, the connection page states all of it in four lines: TCGplayer listings stay exactly as last confirmed, and Chase Sets can neither change them nor see sales there. The same cards are on hold everywhere else Chase Sets can reach (Chase Sets listings today, eBay once it publishes) so they cannot sell twice. Orders already brought in can still be picked, labeled and packed, and their shipped and tracking updates wait. Price and quantity updates wait and are worked out again on return, never sent from an old batch.
- **On return:** Chase Sets reads TCGplayer first to catch up on sales, releases a hold only where nothing else changed, then resumes. No return click.
- **Mobile:** status and alerts read well on a phone. Signing in happens on the computer that runs the extension; the phone action is in decision 6.

| Seller sees | One action |
| --- | --- |
| `Sign in to TCGplayer to resume syncing. Until then your TCGplayer listings stay as they are, and the same cards are on hold on your other channels so they cannot sell twice.` | `Open TCGplayer` (new tab on the paired computer) |
| `Chase Sets has not heard from your browser since 9:14 AM. Open the browser that has the Chase Sets extension.` | `Check extension` |
| `Update the Chase Sets extension to keep syncing.` | `Update extension` |
| `Something else changed 14 listings on TCGplayer. Automatic updates are paused so the two do not fight.` | `See changes` |
| `eBay needs you to approve access again.` | `Reconnect eBay` |

### 2.2 Inventory In Sync

- **Runs by itself:** reads the seller's channel inventory, matches each card to the exact Catalog product (printing, language, condition), and keeps quantity equal on every channel after a sale or a receipt.
- **Always visible:** the summary `4,180 cards in stock. 4,112 managed. 68 need a look.` Each row shows card identity, condition, quantity, price and channel badges, and a state only when it is not normal.
- **Disclosed:** cost and purchase history, storage location, per-channel listing detail, activity.
- **Defaults:** a card that is not matched is never listed, repriced or removed. Its channel listing stays as the seller left it.
- **Mobile:** rows collapse to cards. Matching is a full page, one card per screen.

| Seller sees | One action |
| --- | --- |
| `68 cards could not be matched to the catalog, so Chase Sets is not managing them yet.` | `Match cards` |
| `TCGplayer shows a different quantity for 2 cards.` | `Review quantities` |

Information in Inventory, not an exception and never on Home: `12 cards are not supported yet. They stay as they are on TCGplayer.` The list behind the count is disclosed on request.

### 2.3 Receive Stock

- **Flow:** scan or search, choose the exact card, confirm condition and quantity, repeat. Printing and language are part of which card it is, so they are chosen for every card and never carried over from the previous one. Enter `What you paid` once.
- **Always visible before committing:** a `What happens next` summary stating that adding also lists the cards, and where: each channel with its card count and quantity (`TCGplayer: 40 cards, 52 copies`), the price each card will get or `Price held: no market price yet`, fees, shipping and estimated net for the purchase. Beside it, the cost in force (`Cost: $125.00, spread by market value`, `Cost: unknown` or `Cost: estimated at 75% of market less $0.30 a card`) and every missing or estimated input (`6 cards have no market price`). Two actions stay visible: primary `Add and list 40 cards`, secondary `Add without listing`.
- **Disclosed:** only the calculations (how the cost is spread, the fee and shipping math, how an estimate is made) and the storage location editor.
- **Runs by itself afterwards:** the cards are listed and priced under the standing authorization, with no separate pricing or publishing step. When automatic updates are off or paused, the summary says nothing will be listed and the primary action reads `Add to inventory`.
- **Defaults:** quantity 1. Condition and storage location repeat the last entry and stay visible on each line. A blank cost is recorded as unknown, never guessed. `Estimate from market value` (the founder's 75% less $0.30) is a preset, off by default.
- **Mobile:** scan-first input and a sticky footer. The purchase in progress is held on the server, so it survives a reload and moves between phone and desktop.

| Seller sees | One action |
| --- | --- |
| `38 of 40 cards were added. $118.40 of the $125.00 you paid is recorded on them. The other $6.60 stays with the 2 cards still to add.` | `Add the 2 cards` (retries only those lines; the purchase total never changes) |
| `This purchase was changed somewhere else.` | `Show latest` |

### 2.4 Pricing

- **Runs by itself:** prices every in-stock card toward the seller's goal from fresh market prices, applies the seller's limits, updates each channel and confirms the result.
- **Always visible:** the goal as a sentence (`Goal: sell steadily within 30 days`), the limits with their actual values (`Never below $0.25 or 60% of market price. No more than 20% change in a day.`), today's result (`312 prices updated today. 3,800 unchanged.`), coverage (`Market prices checked for 92% of in-stock cards in the last day`) and `Pause pricing`. On a card: current price, market price, lowest price and a one-phrase reason such as `Lowered toward your 30-day goal`, `Held at your lowest price` or `Kept at $4.99: earns more after shipping`.
- **Disclosed:** goal tuning, overrides by game or price, shipping thresholds, fee and shipping-cost assumptions with their source, market price detail, price history, a preview before a change applies.
- **Defaults:** the default goal (decision 1), plus a lowest-price limit and a daily change limit that are on from the start. Pricing just under a shipping threshold stays off until the seller has thresholds. Fee, handling and shipping-cost values start from the channel's terms and switch to `From your orders` once enough of the seller's orders exist. The founder's values ship as one preset.
- **Mobile:** results and `Pause pricing` work from a phone. Tuning forms are usable there but designed for desktop.

| Seller sees | One action |
| --- | --- |
| `Pricing is paused.` | `Resume pricing` |
| `210 cards are held at your lowest price.` | `Review lowest prices` |

Progress, with no action: `140 cards have no recent market price, so they keep their current price.` `Today's price change limit was reached. 80 cards update tomorrow.`

### 2.5 Listings Stay Current

- **Runs by itself:** works out what differs between what should be listed and what the channel shows, sends only those changes and confirms each one by reading the channel. A large update goes out in parts and is not reported as done until every part is confirmed.
- **Always visible:** `All 4,112 listings are up to date on TCGplayer. Last confirmed 9:42 AM.` Each listing has one of three states: `Up to date`, `Updating` or `Needs a look`.
- **Disclosed:** what changed (old and new price or quantity), when it was confirmed, activity.
- **Defaults:** nothing to configure.

| Seller sees | One action |
| --- | --- |
| `24 updates could not be confirmed. These listings are on hold until you check them.` | `Review listings` |

Progress, with no action: `Updating 1,900 listings. 500 confirmed. About 4 hours at TCGplayer's pace.` `Confirming 24 updates with TCGplayer.`

### 2.6 Orders Arrive

- **Runs by itself:** orders from every channel appear in Orders. When a sale is recorded, its stock is reserved in Chase Sets immediately. The quantity on each other channel is then updated and reads `Updating` until that channel confirms it. Past orders import in the background and never change stock.
- **Always visible:** order number, channel badge, buyer, item count, total, ship-by date and status (`To ship`, `Shipped`, `Delivered`, `Cancelled`, `Refunded`). On an order page: items, price, fees, shipping and what the seller keeps.
- **Disclosed:** order history and channel references.
- **Mobile:** the list collapses to cards with ship-by and status first.

| Seller sees | One action |
| --- | --- |
| `An order sold 1 more copy of a card than you have.` | `Resolve order` |

Progress, with no action: `Order history is importing (62%). Reports fill in as it finishes.`

### 2.7 Pick

- **Default:** `Start shipping` opens the run for one ship-from location with every ready order selected, and builds one pick list sorted by storage location and bin. The seller may remove orders before starting; removed orders are listed with `Add back`.
- **Always visible:** per line, the picture, name, set and number, condition, printing, language, total quantity, bin, and where it goes (`2 for package 7, 1 for package 12`). Progress reads `38 of 120 picked`.
- **Choices on the page:** table or picture view, search, per-order contents.
- **Mobile:** picture view by default, one large tap target per line (a posted form with `data-patch`) and a sticky progress footer above the bottom bar.
- **Print:** Letter, table view, grouped by bin, a checkbox column, date and totals in the header, no prices. Print layouts are a fixed format and carry the `@responsive-exempt` note that [Marketplace Design System Direction](../../packages/design-system/MARKETPLACE_SYSTEM.md#responsive-design-rules) requires.

| Seller sees | One action |
| --- | --- |
| `1 short: Charizard ex (Near Mint). Order 1234 cannot ship complete.` | `Resolve shortage` |

### 2.8 Packages, Postage And Labels

- **Default:** each order's package comes from its committed plan. The seller reads one line, `42 packages. $38.16 total. Wallet balance after: $174.24.`, and confirms once with `Buy 42 labels for $38.16`. Postage may be bought before packing.
- **Combining orders.** Chase Sets proposes one package for several orders only when all of this holds: they are channel orders on the same connection (the server compares `connectionId`), their ship-to addresses are identical after normalization including the suite or unit, and none has a label yet. Combining happens before postage is bought and never after. Chase Sets marketplace shipments are never combined with channel orders and keep their own rules. The review reads `3 packages combine 2 orders each` with `Ship separately` on each. Every order keeps its own order number and its own channel update; a shared tracking number is sent once to each eligible order.
- **Letters.** A package ships as a letter only when its contents are letter eligible and, for a TCGplayer order, its verified product value is strictly below USD 50.00 before tax and shipping. A value that cannot be verified, or a missing or unqualified currency, is not a letter, and no exchange rate is guessed. At USD 50.00 or more it ships tracked; above USD 250.00 it needs a signature. Signature, insurance and service requirements hold even when the seller overrides a package size. Flats are never bought automatically; until flat classification is qualified, a package that is not letter eligible is planned as a tracked parcel. A letter's barcode (the IMb) is never sent to a channel as tracking.
- **Always visible:** package count, total, funding source and balance after, subtotals by service, and one line for every package that is not a letter or will not be bought, with the reason (`Order 1234 is worth too much for a letter, so it ships tracked.` `Order 1251 cannot ship as a letter because its value could not be verified.`).
- **Disclosed:** per-package rate, package size override, which orders a combined package holds.
- **After confirming:** progress reads `31 of 42 bought`. Labels print as they complete. The page is safe to leave, reload or reopen on another device.
- **Defaults:** label size and slip format are asked once at the first print and remembered. Packaging sizes and weights have defaults and stay editable.
- **Print:** one PDF per label size in package order, N packages giving exactly N labels, reprintable from Labels without buying again.
- **Mobile:** review and confirm work on a phone. Printing is expected from desktop.

| Seller sees | One action |
| --- | --- |
| `Your wallet covers 30 of 42 labels.` | `Add funds` (labels already bought are unaffected) |
| `Rates changed for 3 packages. New total $38.58.` | `Review new total` |
| `1 label purchase could not be confirmed. You have not been charged twice.` | `Check label` |
| `2 addresses could not be verified.` | `Fix addresses` |

Progress, with no action: `Checking whether 1 label was bought. You will not be charged twice.`

### 2.9 Pack And Slips

- **Default (new):** packages appear in label order, each with its lines, and `Packed` records the whole package in one tap. Today every line must be confirmed before a package is recorded. One-tap packing is one server command that records every line of the package or refuses the whole package when a line is short or has changed; the page never loops over lines. Checking or scanning single lines stays for sellers who verify each card.
- **Always visible:** package number, buyer, lines with quantity, and progress `18 of 42 packed`.
- **Disclosed:** shipment detail and slip format.
- **Print:** native price-free slips, Letter or 4x6, for the whole run in pack order. A combined package has one slip listing each order.
- **Mobile:** the existing packing workstation, with the scan field and sticky footer.

| Seller sees | One action |
| --- | --- |
| `1 line in package 7 is not packed.` | `Finish packing` |

### 2.10 Ship And Channel Updates

- **Default:** `Mark 42 shipped` once at the end of the run. Only packed packages can be marked shipped. Each order's channel is then told with no further click, by the route that channel uses: TCGplayer orders through the seller's paired extension, eBay orders by Chase Sets through eBay's official access (inline, per [#7024 Decision: provider-port execution mode for connector-backed channels](https://github.com/chase-sets/chase-sets/issues/7024)), and native Chase Sets orders need no channel update. Only TCGplayer orders depend on the paired browser.
- **What the channel is told** follows the label's service, not whether a code exists. A tracked package sends its carrier and tracking number. A letter marks the order shipped without tracking and sends nothing else.
- **Buyer message.** Optional and per channel account; with no message written, none is sent. It goes out at most once per order, only after the channel update is confirmed, and only with the exact public tracking link stored when the label was bought. With no such link the message is not sent and the order reads `Buyer message not sent: no tracking link`; the update itself stands. Sending tracking again never sends a second message.
- **Always visible per order:** the channel update. For a TCGplayer order it is one of `Sending to TCGplayer`, `Tracking sent 9:42 AM`, `Marked shipped, no tracking, 9:42 AM`, `Confirming with TCGplayer`, `Not accepted by TCGplayer` or `Waiting for sign-in`; an eBay order shows the same states naming eBay, without `Waiting for sign-in`; a native order shows none. The buyer message shows as `Sent`, `Not sent` with its reason, or `Off`.
- **Disclosed:** carrier events and each attempt.

| Seller sees | One action |
| --- | --- |
| `TCGplayer did not accept tracking for order 1234.` | `Send again` (a new attempt for the update only, never a second buyer message), shown only while the server says a retry is allowed. A proven rejection allows one retry as a new attempt; after a second rejection the seller sees the reason and `Open order 1234 on TCGplayer`, with no further retry. |
| `Chase Sets could not confirm that order 1240 was marked shipped on TCGplayer and will not send it twice.` | `Check order on TCGplayer` (clears when the extension next reads the order as shipped) |
| `3 orders are past their ship-by date.` | `Ship now` |

Progress, with no action and never a retry: `Confirming with TCGplayer that order 1240 was marked shipped.`

### 2.11 eBay And Graded Items

- **Runs by itself:** reads the seller's existing eBay listings through eBay's official access and proposes only matches that are proven (listing, variation, seller, Catalog printing, options, certificate and quantity) and writable. Nothing is managed until the seller confirms once. Unsupported or unproven listings stay exactly as they are, and a missing listing never counts as a sale. Listings made in Seller Hub or other tools are read too and hold their stock; an eligible one moves to Chase Sets only after a confirmed, one-way move through eBay, and the rest stay on eBay with the reason and the one thing the seller can do.
- **Adding a slab that is only on eBay:** a listing of one slab, with a certificate number the inventory does not know, offers `Add to inventory`. The title, certificate number and price come along, and the seller checks the card, grade and location. With a price, a seller who may list also gets a draft listing, which the next check matches; without one, only the stock is added and its item page opens. A raw card gets no such link, because nothing on its listing would tell a later check that it is already counted.
- **Adding many slabs at once:** the seller finds the graded cards on eBay that inventory does not know, ticks one or up to 25, and confirms the card for each in one step. No card is chosen for them. Each listing ends as added, not added with the reason, or not added yet with one button to go on. An added one links to its inventory item. Its draft listing is made a little later and can be refused, so the page says so and does not link to it. Nothing goes on sale and nothing changes on eBay.
- **Labels for listings without one:** a listing made on eBay can move only once it has a custom label. The seller sees each listing beside the item it matches and the label it would get, ticks the ones they want, and confirms once. Only the label changes on eBay. Each listing then shows whether its label is set, refused with eBay's reason, or not known yet.
- **Always visible:** grader, grade and certificate number are part of the card's identity, so they show wherever the card shows, with photos, price and where it is listed.
- **Disclosed:** eBay listing format detail and the comparable sales behind a price.
- **Graded prices:** evidence comes from eligible Chase Sets trades first, then licensed data only after a rights review. Seller Hub is never scraped and the seller's own sales are never used as market comparisons. Without evidence the seller's existing price is kept, and a price is asked for only when there is none to keep.
- **Defaults:** nothing on eBay is ended or relisted without a separate confirmation.
- **Mobile:** photographing a slab works from the phone camera.

| Seller sees | One action |
| --- | --- |
| `We found 42 of your eBay listings. 38 are proven matches Chase Sets can manage.` | `Manage these 38` (one confirmation) |
| `This slab appears in two eBay listings.` | `Choose listing` |
| `This slab has no price yet.` | `Set a price` |

Progress, with no action: `4 eBay listings are not supported. Chase Sets leaves them alone.`

### 2.12 Performance

- **Always visible:** four numbers in plain words: `Days for sale proceeds to become replacement stock that is listed and confirmed`, `Shipping cost against shipping collected`, `Sold in the last 30 days` and `Stock with a known cost`. Each is labeled `From your orders` or `Estimate`, and an estimate shows its coverage beside it (`Estimate, based on 82% of your sales`).
- **Disclosed:** how each number is worked out, proceeds still waiting against proceeds back in listed stock, and the older quantity-based estimate under its own label.
- **Defaults:** a 90-day window. There are no exceptions; thin history reads `Not enough history yet. Showing estimates.`
- **Mobile:** four stacked numbers. Charts are the platform's `TimeSeries` (`deployables/corten-pilot/platform/src/chart.rs`).

## 3. First Run

### A New Seller

| Step | The seller | Chase Sets |
| --- | --- | --- |
| 1 | Chooses `Connect TCGplayer` on Channels | Shows one page with two steps: `Add the Chase Sets extension`, then `Click the Chase Sets button in your browser toolbar`. The page moves on by itself when the extension answers. Nothing is typed. |
| 2 | Nothing | `Reading your TCGplayer inventory: 1,240 of about 4,180 cards.` Safe to close. Reading only; nothing changes on TCGplayer. Cards are matched to the catalog as they arrive. |
| 3 | Reads one screen and chooses `Turn on automatic updates` | Shows the standing authorization below, filled with the seller's own numbers. |
| 4 | Nothing | Home reads `TCGplayer: in sync`. Orders, prices and quantities stay current from here. |

Nothing else is asked up front: no fees, shipping tiers, packaging, storage locations, label printer or wallet funding. Each has a default and is asked when first needed: the ship-from address and funds at the first postage purchase, label size at the first print. The server offers step 3 only when the inventory read is complete, the writes involved are qualified, and nothing else has changed the seller's listings since reading began. If something has, the seller is on the path in "Moving From Another Tool" instead.

### The Standing Authorization, Shown Once

One screen per connection, reached from step 3 and from a `Turn on automatic updates` row on Home:

- **Heading:** `Let Chase Sets keep TCGplayer up to date`
- **Where:** every authorized destination by name, and what is not included: `Your TCGplayer account "Card Shop": prices and quantities. Not eBay.`
- **What:** `4,112 matched cards. The 68 we could not match are left alone.` `New stock you receive is listed and priced the same way.` (a visible choice, on by default) `Orders are brought in so you can ship them here.`
- **Goal and limits, with the actual values:** `Goal: sell steadily within 30 days.` `Never below $0.25 or 60% of market price. No more than 20% change in a day.` Each has a `Change` link to its disclosed editor.
- **How:** `Only the Chase Sets extension in your browser talks to TCGplayer. Chase Sets never receives your TCGplayer password or sign-in.`
- **Preview:** `Turning this on would change 312 prices today.` with `See changes`.
- **Actions:** primary `Turn on automatic updates`, secondary `Not now`. `Pause` is always one click away afterwards.

It is asked again only when the authorization would grow: a new destination, future stock switched on after being off, or a channel requiring approval again. Editing the goal or limits is itself the seller's instruction and does not prompt again. The connection page always shows what is in force: `Automatic updates: On since Dec 14`, the destinations, the goal, the limit values, `Pause` and `Change`.

### Moving From Another Tool

A distinct path, entered when the seller chooses `I use another tool to update TCGplayer` on the connect page, or when the server sees listings change that Chase Sets did not make and sales do not explain. On this path `Turn on automatic updates` is not offered, and the server refuses to activate until every check below passes. The seller sees one progress page and gives one confirmation.

| Check | What the seller sees | What the server requires |
| --- | --- | --- |
| Records | Optional `Bring your records`: an upload from the old tool with stock, purchases, costs and past orders. It resumes if interrupted. | Imported history never changes live stock. |
| Compare, reading only | `Units: 4,112 of 4,112 cards agree.` `Prices: Chase Sets would set a different price on 162 cards.` with `See differences` | Chase Sets runs beside the old tool and sends nothing. Every managed card is compared for units and for price, with totals by game, form, language, location and currency over all managed stock, never a sample or a first page. Zero wrong or duplicated units. Price differences inform and do not block. |
| Other tool stopped | `Checking that nothing else is updating TCGplayer: 40 minutes of 2 hours.` | A quiet period of complete reads in which every change on TCGplayer is explained by a recorded sale. An outside change restarts it and voids any stored switch confirmation. |
| Switch | One confirmation, on the authorization screen above: `I turned off my other tool. Switch to Chase Sets when the checks pass.` | The confirmation is stored. Chase Sets starts writing by itself only when all checks pass, and the seller may cancel until then. An outside change seen after the confirmation voids it, so the seller confirms again once the other tool is truly off. |

| Seller sees | One action |
| --- | --- |
| `3 cards do not match your old records. Chase Sets cannot switch until they agree.` | `Review cards` |
| `Something else changed 14 listings on TCGplayer at 3:10 PM. Turn off your other tool, then confirm again.` | `See changes` |

## 4. Copy Glossary

| Internal term | Seller words |
| --- | --- |
| Connector, Connector Pairing | `Chase Sets extension`, `connected` |
| Channel Connection | `your TCGplayer account`, `your eBay account` |
| Standing authorization, grant | `Automatic updates` (On, Paused) |
| Shadow comparison, dry run | `Compare`, `Preview` |
| Exclusive writer, fence | `nothing else is updating TCGplayer` |
| Protocol qualification | `not available yet` |
| Basis (a Staged or Live export) | `what TCGplayer shows` |
| Delta | `change`, `update` |
| Staged, staged-applied | `Updating` |
| Live-applied, readback verified | `Up to date`, `confirmed on TCGplayer` |
| Write-back, applied | `Tracking sent`, `Marked shipped, no tracking` |
| Rejected write | `Not accepted by TCGplayer` |
| Unknown or ambiguous outcome | `Confirming with TCGplayer`, `Checking whether the label was bought` |
| Quarantine (an unresolved SKU) | `Not matched yet`, `Not supported yet` |
| Managed supply | `Managed by Chase Sets` |
| Clamp, system pause | `On hold so it cannot sell twice`, `Paused` |
| Drift, reconciliation finding | `A different quantity on TCGplayer` |
| Projection or read-model lag | `Still catching up` |
| Session loss | `Sign in to TCGplayer` |
| Lease, claim, heartbeat | No words. At most `checked 4 minutes ago`. |
| Receipt lot, cost basis | `purchase`, `what you paid`, `cost` |
| Channel Fulfillment Record | `order` |
| Shipment, Package Plan | `package` |
| Postage Operation | `label` |
| Letter Mailpiece, Ship Without Tracking | `Letter, no tracking` |
| Shortfall | `1 short` |
| Pricing Goal, repricing policy | `goal` |
| Hard limit, price floor, change budget | `Lowest price` (shown as its value), `Daily change limit` |
| Shipping threshold snap | `Kept at $4.99: earns more after shipping` |
| Market evidence, coverage | `market prices`, `checked for 92% of in-stock cards` |
| Cutover baseline | `starting inventory` |

**Never shown:** basis, delta, staged, quarantine, lease, projection, clamp, drift, readback, write-back, reconcile, fence, revision, generation, nonce, digest, executor, journal, protocol version, idempotency, IMb, HTTP status codes and internal identifiers (connection, shipment, SKU or listing ids). A seller-facing reference is the channel's own order number or the card's name.

The `Manual TCGplayer sync` panel is a disclosed fallback. It names TCGplayer's own `Staged` and `Live` exports, because the seller has to pick one there, and uses these words for everything else.

## 5. API Shape Per Screen

Every screen read returns the same top level, so the page draws without joining or deriving. This sample is a channel waiting for sign-in:

```json
{
  "status": { "state": "needs-you", "code": "channel-sign-in-needed", "params": { "channel": "tcgplayer" } },
  "attention": {
    "items": [
      {
        "id": "att_01",
        "source": "channel-action",
        "severity": "critical",
        "summary": { "code": "channel-sign-in-needed", "params": { "channel": "tcgplayer" } },
        "count": 1,
        "action": { "code": "open-channel-sign-in", "target": { "surface": "channel-connection", "connectionId": "con_01" } },
        "dueAt": null,
        "observedAt": "2026-12-14T15:14:00Z"
      }
    ],
    "rollup": { "total": 1, "bySeverity": { "critical": 1, "warning": 0, "info": 0 } },
    "sources": [{ "id": "channel-action", "status": "available", "itemCount": 1 }],
    "degraded": false
  },
  "progress": [{ "code": "order-history-importing", "params": { "percent": 62 } }],
  "counts": { "managed": 4112, "needsLook": 68 },
  "primaryAction": { "code": "start-shipping", "target": { "surface": "ship-run" }, "count": 12 }
}
```

1. **Codes and parameters, not sentences.** The page owns the words, as the Seller Desk queue does today. Each `code` maps to one sentence in section 2.
2. **Attention is actionable; progress is not.** An `attention` item has exactly one `action`. `progress[]` holds work that is running, waiting or being confirmed and never carries an action. An item moves to `attention` only when the seller can do something. `status.state` is the worst of the two: it cannot be `ok` while a blocking item is open.
3. **Attention keeps the Seller Desk contract.** Item identity, `source`, `severity`, `dueAt`, `observedAt`, the rollup, and `sources[]` marking each source `available` or `unavailable` stay, so one failed source degrades visibly instead of blanking the queue. Ordering stays `compareSellerAttentionItems`. `count` (one row per reason) and `action` are new.
4. **Typed destinations.** A `target` names a surface and its identifiers. The host builds the address from its route types. No read returns a link template.
5. **Closed state sets.** `status.state` is `ok`, `working`, `needs-you` or `paused`. Row states are short named lists (a listing: `up-to-date`, `updating`, `needs-a-look`, `not-managed`). Internal states map to these on the server.
6. **Counts are totals** worked out by the read over everything in scope, never by counting a page of rows. Lists page by cursor.
7. **Every command takes an attempt key** and answers a receipt the page reads after. A recovery read answers what came of an attempt: `applied`, `not-applied` or `unknown`. While it is `unknown` that subject's writes are off, and a command that is not safe to repeat offers no retry.
8. **The server enforces every gate:** activation, combining, letter eligibility, packed-before-shipped and one-command packing. The page only draws the answer.

| Screen | Summary read returns | Detail on demand | Commands |
| --- | --- | --- | --- |
| Home | Per-channel `status`; `shipToday {count, earliestShipBy}`; `attention`; `progress[]`; `kpis {activeListings, openOrdersToShip}` today, `nextPayout` and `walletBalance` new | Each row's own page | None |
| Channel | `status`; account name; `automaticUpdates {state, since, destinations[], includesFutureStock, goal, limits {floorAmount, floorPercentOfMarket, dailyChangePercent}}`; `activation {allowed, blockers[]}`; `setup {step, done, total}`; while signed out `exposure {listingsFrozen, heldElsewhere, updatesWaiting, orderUpdatesWaiting}` | Activity, first-change preview | Start pairing, turn on, pause, resume, disconnect |
| Switching tools | `units {agree, differ, duplicated, unresolved}`; `prices {agree, differ}`; totals by game, form, language, location and currency; `otherWriter {state, quietSince, quietRequired}`; `confirmedAt`; `activation {allowed, blockers[]}` | Differing rows by cursor | Upload records, confirm switch, cancel |
| Inventory | `counts {inStock, managed, needsLook}`; rows with identity, quantity, price, `listedOn[]`, `state` | Match queue with `reason` and candidates | Match, leave unmanaged, accept quantity |
| Receive | The purchase in progress: `lines[] {state}`, `cardCount`, `marketValue`, `paid`, `allocated`, `unallocated`, `cost {kind, rule}`, `publish {destinations[] {channel, cards, quantity}, priced, priceHeld, fees, shipping, estimatedNet}`, `missingInputs[]` | Per-line cost and the calculations | Add line, set paid, add and list, add without listing, retry failed lines |
| Pricing | `goal`, `limits`, `today {updated, unchanged, held, waiting}`, `coverage {freshPercent, withoutPrice, oldestAt}`, `paused` | Per-card `reason` and params, price history, read-only preview | Set goal, set limits, preview, pause, resume |
| Listing state | Per channel `{upToDate, updating, confirming, needsLook, lastConfirmedAt}`; row `state` | Old and new values, confirmed time | None |
| Orders | Counts by status, `shipToday`, `history {percent}`; rows with channel, total, ship-by, status, `channelUpdate` | Order page | None |
| Ship run | `run {shipFrom, selected, excluded[] {order, reason}}`; step counts `{toPick, picked, labelBought, packed, shipped}`; `next` | None | Start run, remove order, add back |
| Pick list | `{lines, picked, short}`; lines sorted by location and bin with identity, quantity and `packages[]` | Per-order contents | Mark picked, mark short |
| Packages | `packages[] {number, orders[], combined, mailpiece, service, requirements[], notLetter {code, params}}`; `combinable[]` | Per-package rate | Ship separately, combine (before purchase only), override size |
| Postage | Before: frozen `{packages, total, currency, balanceAfter, byService[], excluded[]}`. After: `{bought, total, failed[], unknown[]}` | Per-package receipt | Confirm once, retry only what is proven safe |
| Labels and slips | `documents[] {kind, size, count, ready}` in package order | None | Regenerate (never repurchases), set slip format |
| Pack | `{packages, packed}`; each package's lines with packed quantity | Shipment detail | Pack package (new: all lines or refused), set line quantity, scan, report shortage |
| Ship | `{ready, notPacked[], noLabel[]}` | None | Mark shipped (packed packages only) |
| Order channel update | Per order `channelUpdate {kind, state, at, reason}` where `kind` is `tracking` or `shipped-no-tracking` and `state` is `queued`, `sending`, `applied`, `rejected`, `unknown` or `waiting-sign-in`; `retryAllowed`; `buyerMessage {state, reason}` | Attempts | Send again, offered only when `rejected` and `retryAllowed` (server computed; one retry after a proven rejection, none after `unknown`) |
| Performance | `turnaround`, `shipping {cost, collected}`, `soldLast30Days`, `knownCostPercent`, each with `source` and `coveragePercent` | Method and cohort | Set window |
| eBay adoption | `{found, proven, unsupported}` | Per-listing `reason` | Manage proven matches, choose listing |

Child issues and the screen each one feeds:

- [#12490 Resolve a seller's TCGplayer SKUs to exact Catalog products through the connector](https://github.com/chase-sets/chase-sets/issues/12490): the Inventory counts and match queue. Each unmatched card carries a reason code and never appears as managed.
- [#12492 Import a seller's channel order history without reselling old stock](https://github.com/chase-sets/chase-sets/issues/12492): Orders `history {percent}` and the rows marked as imported history. No stock or status change, no buyer address.
- [#12493 Import a seller's legacy inventory ledger and prove parity before cutover](https://github.com/chase-sets/chase-sets/issues/12493): the Switching tools read, its upload command and `activation`.
- [#12494 Compose Staged basis and deltas automatically in the seller connector](https://github.com/chase-sets/chase-sets/issues/12494): Listing state `updating` and the count of changes waiting, with a reason code when one is held.
- [#12495 Move proven staged changes to Live and verify the Live result](https://github.com/chase-sets/chase-sets/issues/12495): Listing state `confirming`, `up-to-date` and `lastConfirmedAt`. `Updating` and `Up to date` are separate states end to end.
- [#12496 Admit seller-private TCGplayer market evidence from the seller's connector](https://github.com/chase-sets/chase-sets/issues/12496): the per-card market price source on Pricing. No seller action and no new screen.
- [#12497 Refresh in-stock market evidence within each seller's browser budget](https://github.com/chase-sets/chase-sets/issues/12497): Pricing `coverage`.
- [#12498 Snap prices below seller shipping thresholds when it nets more](https://github.com/chase-sets/chase-sets/issues/12498): the per-card reason `kept-under-threshold` with both prices, and threshold settings with their source.
- [#12499 Consolidate daily picks across ready channel orders](https://github.com/chase-sets/chase-sets/issues/12499): the Ship run selection and the Pick list read with its two commands.
- [#12500 Buy reviewed postage for a selected batch without duplicate charges](https://github.com/chase-sets/chase-sets/issues/12500): the Postage review, progress and documents.
- [#12501 Publish net shipping evidence for seller pricing](https://github.com/chase-sets/chase-sets/issues/12501): Performance `shipping` and the `From your orders` source on Pricing assumptions.
- [#12502 Measure proceeds-to-replacement turnaround](https://github.com/chase-sets/chase-sets/issues/12502): Performance `turnaround` with its coverage, the quantity estimate kept separate.
- [#12503 Adopt a seller's existing eBay listings without duplicates](https://github.com/chase-sets/chase-sets/issues/12503): the eBay adoption read and its commands.

Fulfillment issues outside the epic that the shipping screens depend on: [#7799 Pack, label, print, and track Channel Fulfillment Records](https://github.com/chase-sets/chase-sets/issues/7799) (packages, labels, slips), [#7803 Combine channel records to one address into one package with a batch label document](https://github.com/chase-sets/chase-sets/issues/7803) (combining), [#7806 Fund channel order labels from the seller wallet](https://github.com/chase-sets/chase-sets/issues/7806) (wallet funding), [#7800 Queue tracking and shipped-message write-back as claimed connector operations](https://github.com/chase-sets/chase-sets/issues/7800) and [#7801 Execute channel order write-back operations in the TCGplayer connector](https://github.com/chase-sets/chase-sets/issues/7801) (tracking and the buyer message), [#8554 Queue Ship Without Tracking write-back for letter Channel Fulfillment Records](https://github.com/chase-sets/chase-sets/issues/8554) and [#8555 Execute Ship Without Tracking in the TCGplayer connector](https://github.com/chase-sets/chase-sets/issues/8555) (letters).

Not covered by a child slice of the epic today: the Home sync status line, grouped attention rows and the two unwired tiles; the standing authorization read, its commands and `activation`; the other-writer check; the sign-in status with `exposure` and its alert; the Receive purchase in progress with its publish summary; one-command packing; and the Performance page itself.

## 6. Decisions

Decided by the product owner on 2026-12-14. Todd may override any of them.

1. **Decided: the default goal is `Sell steadily within 30 days`**, because it needs no cost data. The 30 days is an objective the pricing aims for, not a promise of a sale: copy always leads with `Goal:` and its Reference Info says so. `Maximize profit per day` is offered on Pricing once costs cover most of the seller's stock.
2. **Decided: Inventory is the one stock list**, with a `Listed on` filter. `/account/listings` stays reachable for Chase Sets listing detail and leaves the top-level navigation.
3. **Decided: one Pricing destination at `/account/desk/repricing`.** The recommendation list on `/account/repricing` is reused as the read-only `Preview` layout. Its apply and dismiss behavior is not reused: prices change only under the standing authorization. Its window of the first 100 rows is a display page only and is never evidence for switching tools, which comes from server totals over all managed stock.
4. **Decided: one open shipping run per ship-from location**, holding every ready order the seller has not removed. Named or per-person runs wait for a shop that needs them.
5. **Decided: one confirmation adopts every proven, writable eBay match.** Anything unproven or unsupported is left alone.
6. **Decided: alerts.** Email and in-app for sign-in needed and orders past ship-by, in-app only for the rest, and a badge on the extension button. There is one alert per reason and channel account while it stays open, never one per failed attempt or per order. On a phone the sign-in row's action is `Remind my computer`: the extension shows the sign-in prompt on the paired computer and the same link is emailed.
7. **Decided: Performance measures reusable sale proceeds through to replacement stock whose listing is confirmed**, and shows coverage beside every estimate.
8. **Decided: `/account/inventory/receive` is the Receive page.** Seller pages on the Corten host are product's to extend.
