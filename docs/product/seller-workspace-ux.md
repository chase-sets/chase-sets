# Seller Workspace UX Blueprint

The design contract for the seller workspace: one place where a seller's inventory, prices, orders and shipping stay current across TCGplayer, eBay and Chase Sets with no routine clicks. Every slice of [#12486 Epic: Replace the founder's TCGplayer automation app with Chase Sets for every seller](https://github.com/chase-sets/chase-sets/issues/12486) builds to it. It applies [Todd's product bar](https://github.com/chase-sets/chase-sets/issues/12486#issuecomment-7703947466) and extends the [Seller Desk Blueprint](../../contracts/seller-desk/blueprint.md), which stays the source for the home attention queue, entity actions and ordering policy.

The founder's tools show the jobs, not the design. They expose machinery a seller should never operate: a six-step shipping wizard, a batch pricer, publication and HTTP settings, a cookie warning in the header. This blueprint keeps the jobs and hides the machinery. Product state was read at `origin/main` `361ed62723` (2026-12-14). Numbers in example copy are illustrative.

## Rules For Every Screen

1. **One workspace. Channel is a property.** There is one Inventory, one Orders list, one shipping run and one Pricing page. TCGplayer, eBay and Chase Sets appear as a badge and a filter on a card or an order, never as separate tools.
2. **Automation is the resting state.** A page opens with a status sentence, then what needs the seller, then one primary action. A healthy workspace says so in one line and asks for nothing.
3. **One exception, one sentence, one action.** An exception says what happened and what it means in plain words, with a single recovery action. It clears by itself when the cause clears. The seller never dismisses or restarts machinery.
4. **Safe defaults, no setup ritual.** Nothing is required before pairing. Every setting has a default that is safe to leave alone and shows where its value came from: `Default`, `From your orders` or `You set this`. Presets are named starting points a seller may apply, never universal values.
5. **Decision facts stay visible.** Per [Progressive Disclosure](../../packages/design-system/PROGRESSIVE_DISCLOSURE.md#what-stays-visible), identity, condition, quantity, price, fees, shipping, current status, blocking errors and the primary action are never hidden. Tuning, evidence, history and channel detail are [disclosed](../../packages/design-system/PROGRESSIVE_DISCLOSURE.md#what-can-be-disclosed). If a disclosed setting affects price or margin, the collapsed summary shows its current effect. Explanations of a visible number use [Reference Info](../../packages/design-system/REFERENCE_INFO.md), one trigger per action cluster, and never carry an error or a recovery step.
6. **Summary first.** Each page renders from one read that already holds status, counts and the next action (section 5). A page never joins reads or works out state.
7. **Server-rendered, works without JavaScript.** The seller host is the Corten marketplace (`deployables/corten-pilot/marketplace`). Every action is a link or a posted form. Partial updates use `data-patch` and fall back to the full page. Long work shows server-rendered progress that reads itself again and offers `Refresh` without script. Every write carries an attempt key, so a second click or a reload cannot repeat it. Depth opens as an inline disclosure or a linked page. A confirmation is a posted review step, never a script-only overlay. Per the [Panel Interaction Patterns](../../packages/design-system/PANEL_INTERACTIONS.md#decision-tree) decision tree, sequential or high-stakes work (the shipping run, matching, receiving, the authorization) is a full page.

## 1. Information Architecture

### Destinations

| Destination | Route | The seller's job there | Today |
| --- | --- | --- | --- |
| Home | `/account/desk` | See sync status, today's shipping and what needs them | Exists. Gains the status line and Ship today. |
| Ship | `/account/sales/shipments` | Run the day's shipping: pick, postage, print, pack, ship | Exists. Gains the run steps. |
| Pick list | `/account/sales/shipments/picks` | One trip through storage for the run | New |
| Postage | `/account/sales/shipments/postage` | Review one total, confirm once, watch progress | New |
| Labels | `/account/sales/shipments/labels` | Print or reprint bought labels | New |
| Packing slips | `/account/sales/shipments/packing-slips` | Print price-free slips | Exists |
| Orders | `/account/sales` | Find any order on any channel | Exists. Gains channel orders and filters. |
| Performance | `/account/sales/performance` | Read turnaround and shipping cost | New |
| Inventory | `/account/inventory` | See stock and where it is listed; match cards | Exists. Gains channel badges and the match queue. |
| Receive | `/account/inventory/receive` | Add a purchase with what it cost | New |
| Pricing | `/account/desk/repricing` | Read the goal, limits and results; pause | Exists. Gains the summary header. |
| Channels | `/account/channels`, `/account/channels/{id}` | Connect a channel; see automatic updates on or paused | Exists. Gains pairing and the authorization. |
| Money | `/account/desk/money` | Wallet and payouts | Exists. Unchanged. |

New order-work pages sit under `/account/sales`, which product extends on the Corten host. `/account/inventory/receive` is the only new page outside it; every other row extends a page that already exists. The Sell navigation lists the destinations in this order: Home, Ship, Orders, Inventory, Pricing, Channels, Performance, Money. The phone bottom bar's Sell menu holds Home, Ship and Orders. Offers, the sell list and buyer pages keep their current places.

### Home: Status, Today, Needs You

Top to bottom on `/account/desk`:

1. **Sync status.** One line per connected channel, for example `TCGplayer: in sync, checked 4 minutes ago`. When every channel is healthy it collapses to `Everything is in sync.`
2. **Ship today.** `12 orders to ship today. Earliest ship-by: tomorrow.` with the action `Start shipping`. Routine shipping is one card, not twelve queue rows.
3. **Needs you.** The existing attention queue, one row per reason with a count (`3 orders are past their ship-by date`) and one action. Every exception in section 2 is a row here with the same sentence and action as on its own page. The empty state stays `Nothing needs you`.
4. **At a glance.** The four existing numbers. Depth lives on Performance, not here.

### Channel As A Property

- An Inventory row carries a badge for each place the card is listed and a `Listed on` filter.
- An Orders row carries a channel badge and the channel's own order number.
- Channel-only facts (TCGplayer shipping tiers, eBay listing format, grader and certificate number) are fields on the listing or order page where the seller decides. They never form a separate channel tool.

## 2. Jobs

Each job lists what runs unattended, what is always visible, what is disclosed, defaults, mobile and print notes, then the exceptions as `Seller sees` and `One action`.

### 2.1 Stay Connected

- **Runs by itself:** the extension keeps its connection alive, paces its own requests and resumes after a browser restart.
- **Always visible:** one status line per channel, the connected account name, and `Automatic updates: On` with `Pause`.
- **Disclosed:** activity (what was sent and confirmed), limits in force, extension version, `Disconnect`.
- **Defaults:** automatic updates are on after the one-time authorization (section 3). How a sign-in problem reaches a seller who is not looking is open question 6.
- **Mobile:** status and alerts read well on a phone. Signing in happens on the computer that runs the extension, and the copy says so.

| Seller sees | One action |
| --- | --- |
| `Sign in to TCGplayer to resume syncing. Cards also listed on Chase Sets are on hold until then so they cannot sell twice.` | `Open TCGplayer` (new tab). Syncing resumes by itself with no return click. |
| `Chase Sets has not heard from your browser since 9:14 AM. Open the browser that has the Chase Sets extension.` | `Check extension` |
| `Update the Chase Sets extension to keep syncing.` | `Update extension` |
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
| `12 cards are not supported yet. They stay as they are on TCGplayer.` | `See cards` (information only) |
| `TCGplayer shows a different quantity for 2 cards.` | `Review quantities` |

### 2.3 Receive Stock

- **Flow:** scan or search a card, confirm condition and quantity, repeat. Enter what the purchase cost once, then `Add to inventory`.
- **Runs by itself afterwards:** the cost is spread across the cards, and each card is listed and priced on the connected channels under the standing authorization. There is no separate pricing or publishing step.
- **Always visible:** card count and market value of the purchase so far, the `What you paid` field, the primary action.
- **Disclosed:** per-card cost, storage location, `Add without listing`.
- **Defaults:** quantity 1. Condition, printing, language and location repeat the last card entered. A blank cost is recorded as unknown, never guessed. `Estimate from market value` (the founder's 75% less $0.30) is a preset, off by default.
- **Mobile:** scan-first input and a sticky footer per [Operational Workflow Patterns](../../packages/design-system/OPERATIONAL_WORKFLOWS.md). The purchase in progress is held on the server, so it survives a reload and moves between phone and desktop.

| Seller sees | One action |
| --- | --- |
| `2 cards could not be added. The rest of the purchase is saved.` | `Try again` |
| `This purchase was changed somewhere else.` | `Show latest` |

### 2.4 Pricing

- **Runs by itself:** prices every in-stock card toward the seller's goal from fresh market prices, applies the seller's limits, updates each channel and confirms the result.
- **Always visible:** the goal as a sentence (`Sell steadily within 30 days`), the limits as a sentence (`Never below $0.25. No more than 20% change in a day.`), today's result (`312 prices updated today. 3,800 unchanged.`), coverage (`Market prices checked for 92% of in-stock cards in the last day`) and `Pause pricing`. On a card: current price, market price, lowest price and a one-phrase reason such as `Lowered to sell within 30 days`, `Held at your lowest price` or `Kept at $4.99: earns more after shipping`.
- **Disclosed:** goal tuning, overrides by game or price, shipping thresholds, fee and shipping-cost assumptions with their source, market price detail, price history, a preview before a change applies.
- **Defaults:** the default goal (open question 1), plus a lowest-price limit and a daily change limit that are on from the start. Pricing just under a shipping threshold stays off until the seller has thresholds. Fee, handling and shipping-cost values start from the channel's terms and switch to `From your orders` once enough of the seller's orders exist. The founder's values ship as one preset.
- **Mobile:** results and `Pause pricing` work from a phone. Tuning forms are usable there but designed for desktop.

| Seller sees | One action |
| --- | --- |
| `Pricing is paused.` | `Resume pricing` |
| `210 cards are held at your lowest price.` | `Review lowest prices` |
| `140 cards have no recent market price, so they keep their current price.` | `See cards` (information only; clears by itself) |
| `Today's price change limit was reached. 80 cards update tomorrow.` | None (information only) |

### 2.5 Listings Stay Current

- **Runs by itself:** works out what differs between what should be listed and what the channel shows, sends only those changes and confirms each one on the channel. A large update goes out in parts and is not reported as done until every part is confirmed.
- **Always visible:** `All 4,112 listings are up to date on TCGplayer. Last confirmed 9:42 AM.` Each listing has one of three states: `Up to date`, `Updating` or `Needs a look`.
- **Disclosed:** what changed (old and new price or quantity), when it was confirmed, activity.
- **Defaults:** nothing to configure.

| Seller sees | One action |
| --- | --- |
| `Confirming 24 updates with TCGplayer. Nothing is needed from you.` | None. If it cannot be confirmed, it becomes the next row. |
| `24 updates could not be confirmed. These listings are on hold until you check them.` | `Review listings` |

### 2.6 Orders Arrive

- **Runs by itself:** orders from every channel appear in Orders and stock drops on every channel at once. Past orders import in the background and never change stock.
- **Always visible:** order number, channel badge, buyer, item count, total, ship-by date and status (`To ship`, `Shipped`, `Delivered`, `Cancelled`, `Refunded`). On an order page: items, price, fees, shipping and what the seller keeps.
- **Disclosed:** order history and channel references.
- **Mobile:** the list collapses to cards with ship-by and status first.

| Seller sees | One action |
| --- | --- |
| `An order sold 1 more copy of a card than you have.` | `Resolve order` |
| `Order history is importing (62%). Reports fill in as it finishes.` | None (information only) |

### 2.7 Pick

- **Default:** `Start shipping` selects every order that is ready and builds one pick list sorted by storage location and bin. The seller may remove orders before starting.
- **Always visible:** per line, the picture, name, set and number, condition, printing, language, total quantity, bin, and where it goes (`2 for package 7, 1 for package 12`). Progress reads `38 of 120 picked`.
- **Choices on the page:** table or picture view, search, per-order contents.
- **Mobile:** picture view by default, one large tap target per line (a posted form with `data-patch`) and a sticky progress footer above the bottom bar.
- **Print:** Letter, table view, grouped by bin, a checkbox column, date and totals in the header, no prices. Print layouts are a fixed format and carry the `@responsive-exempt` note that [Marketplace Design System Direction](../../packages/design-system/MARKETPLACE_SYSTEM.md#responsive-design-rules) requires.

| Seller sees | One action |
| --- | --- |
| `1 short: Charizard ex (Near Mint). Order 1234 cannot ship complete.` | `Resolve shortage` |

### 2.8 Postage And Labels

- **Default:** packages are planned automatically (size, service, same-address orders combined). The seller reads one line, `42 packages. $38.16 total. Wallet balance after: $174.24.`, and confirms once with `Buy 42 labels for $38.16`. Postage may be bought before packing.
- **Always visible:** package count, total, funding source and balance after, subtotals by service, and anything that will not be bought with the reason.
- **Disclosed:** per-package rate, package size override, why a package needs signature or insurance.
- **After confirming:** progress reads `31 of 42 bought`. Labels print as they complete. The page is safe to leave, reload or reopen on another device.
- **Defaults:** label size and slip format are asked once at the first print and remembered. Packaging sizes and weights have defaults and stay editable. Letters ship as letters with no tracking. Flats are never bought automatically.
- **Print:** one PDF per label size in pick order, reprintable from Labels without buying again.
- **Mobile:** review and confirm work on a phone. Printing is expected from desktop.

| Seller sees | One action |
| --- | --- |
| `Your wallet covers 30 of 42 labels.` | `Add funds` (labels already bought are unaffected) |
| `Rates changed for 3 packages. New total $38.58.` | `Review new total` |
| `Checking whether 1 label was bought. You will not be charged twice.` | None. If it cannot be confirmed: `Check label`. |
| `2 addresses could not be verified.` | `Fix addresses` |

### 2.9 Pack And Slips

- **Default:** packages appear in label order. Each shows its lines. `Packed` records the whole package in one tap; scanning a card checks a single line for sellers who verify each one.
- **Always visible:** package number, buyer, lines with quantity, and progress `18 of 42 packed`.
- **Disclosed:** shipment detail and slip format.
- **Print:** native price-free slips, Letter or 4x6, for the whole run in pack order.
- **Mobile:** the existing packing workstation, with the scan field and sticky footer.

| Seller sees | One action |
| --- | --- |
| `1 line in package 7 is not packed.` | `Finish packing` |

### 2.10 Ship And Tracking

- **Default:** `Mark 42 shipped` once at the end of the run. Only packed packages can be marked shipped. Tracking and the shipped message reach the channel by themselves; letters are marked shipped without tracking.
- **Always visible:** per order, `Shipped. Tracking sent to TCGplayer.` or `Shipped as a letter, no tracking.`
- **Disclosed:** carrier events and activity.

| Seller sees | One action |
| --- | --- |
| `3 orders are past their ship-by date.` | `Ship now` |
| `Tracking for 2 orders is still on its way to TCGplayer.` | None. A sign-in problem shows as the sign-in row in 2.1. |

### 2.11 eBay And Graded Items

- **Runs by itself:** finds the seller's existing eBay listings, matches the eligible ones to inventory and manages them like any other card.
- **Always visible:** grader, grade and certificate number are part of the card's identity, so they show wherever the card shows, with photos, price and where it is listed.
- **Disclosed:** eBay listing format detail and the comparable sales behind a price.
- **Defaults:** a graded card with too few comparable sales keeps the seller's price. Nothing on eBay is ended or relisted without a separate confirmation.
- **Mobile:** photographing a slab works from the phone camera.

| Seller sees | One action |
| --- | --- |
| `We found 42 of your eBay listings. 38 match your inventory.` | `Manage these 38` |
| `4 eBay listings need a look before Chase Sets can manage them.` | `Review listings` |
| `This slab appears in two eBay listings.` | `Choose listing` |
| `Not enough sales to price this slab.` | `Set a price` |

### 2.12 Performance

- **Always visible:** four numbers in plain words: `Days from a sale to new stock listed`, `Shipping cost against shipping collected`, `Sold in the last 30 days` and `Stock with a known cost`. Each is labeled `From your orders` or `Estimate`.
- **Disclosed:** how each number is worked out, money still waiting against money back in listed stock, and the older quantity-based estimate under its own label.
- **Defaults:** a 90-day window. There are no exceptions; thin history reads `Not enough history yet. Showing estimates.`
- **Mobile:** four stacked numbers. Charts follow [Chart Primitives](../../packages/design-system/CHART_PRIMITIVES.md).

## 3. First Run

| Step | The seller | Chase Sets |
| --- | --- | --- |
| 1 | Chooses `Connect TCGplayer` on Channels | Shows one page with two steps: `Add the Chase Sets extension`, then `Click the Chase Sets button in your browser toolbar`. The page moves on by itself when the extension answers. Nothing is typed. |
| 2 | Nothing | `Reading your TCGplayer inventory: 1,240 of about 4,180 cards.` Safe to close. Nothing changes on TCGplayer. Cards are matched to the catalog as they arrive. |
| 3 | Reads one screen and chooses `Turn on automatic updates` | Shows the standing authorization below, filled with numbers from the seller's own inventory. |
| 4 | Nothing | Home reads `TCGplayer: in sync`. Orders, prices and quantities stay current from here. |

Nothing else is asked up front: no fees, shipping tiers, packaging, storage locations, label printer or wallet funding. Each has a default and is asked at the moment it is first needed: the ship-from address and funds at the first postage purchase, label size at the first print.

### The Standing Authorization, Shown Once

One screen per connection, reached from step 3 and from a `Turn on automatic updates` row on Home:

- **Heading:** `Let Chase Sets keep TCGplayer up to date`
- **What it will do:** `Keep quantities in sync for 4,112 cards.` `Price toward your goal: Sell steadily within 30 days.` `Bring in your orders so you can ship them here.`
- **Limits:** `Never below your lowest price. No more than 20% change in a day.` Each has a `Change` link to its disclosed editor.
- **What it will not do:** `Chase Sets never signs in for you and never stores your TCGplayer password. The 68 cards we could not match are left alone.`
- **Preview:** `Turning this on would change 312 prices today.` with `See changes`.
- **Actions:** primary `Turn on automatic updates`, secondary `Compare first`. `Pause` is always one click away afterwards.

It is asked again only when the authorization would grow: a new channel becomes a destination, or a channel requires approval again. Editing the goal or limits is itself the seller's instruction and does not prompt again. The connection page always shows what is in force: `Automatic updates: On since Dec 14`, the goal, the limits, `Pause` and `Change`.

### Moving From Another Tool

`Compare first` runs everything except sending changes and reads `Chase Sets and your current prices agree on 3,950 of 4,112 cards` with `See differences`. `Bring your purchase history` (a disclosed file upload from the old tool) fills in costs and past orders. `Switch to Chase Sets` is enabled only when no card is wrong or counted twice, and asks for one confirmation: `I have turned off my other tool`.

| Seller sees | One action |
| --- | --- |
| `3 cards do not match your old records. Fix these before switching.` | `Review cards` |

## 4. Copy Glossary

| Internal term | Seller words |
| --- | --- |
| Connector, Connector Pairing | `Chase Sets extension`, `connected` |
| Channel Connection | `your TCGplayer account`, `your eBay account` |
| Standing authorization, grant | `Automatic updates` (On, Paused) |
| Shadow run, dry run | `Compare first`, `Preview` |
| Basis (a Staged or Live export) | `what TCGplayer shows` |
| Delta | `change`, `update` |
| Staged, staged-applied | `Updating` |
| Live-applied, readback verified | `Up to date`, `confirmed on TCGplayer` |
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
| Hard limit, price floor, change budget | `Lowest price`, `Daily change limit` |
| Shipping threshold snap | `Kept at $4.99: earns more after shipping` |
| Market evidence, coverage | `market prices`, `checked for 92% of in-stock cards` |
| Cutover baseline | `starting inventory` |

**Never shown:** basis, delta, staged, quarantine, lease, projection, clamp, drift, readback, reconcile, fence, revision, generation, nonce, digest, executor, journal, protocol version, idempotency, IMb, HTTP status codes and internal identifiers (connection, shipment, SKU or listing ids). A seller-facing reference is the channel's own order number or the card's name.

**Existing copy to replace when its page is next touched:** `Inbound clamp recovery needs review for connection {connectionId}`, `A manual sync has an unknown application outcome for connection {connectionId}` and `Health reasons needing attention: {reasonCount}. First: {topReason}.` in the Seller Desk queue, and the Staged batch wording of the `Manual TCGplayer sync` panel, which becomes a disclosed fallback.

## 5. API Shape Per Screen

Every screen read returns the same top level, so the page draws without joining or deriving:

```json
{
  "status": { "state": "ok", "code": "in-sync", "params": { "checkedAt": "2026-12-14T15:42:00Z" } },
  "attention": [
    {
      "code": "channel-sign-in-needed",
      "params": { "channel": "tcgplayer" },
      "count": 1,
      "severity": "critical",
      "action": { "code": "open-channel-sign-in", "target": "/account/channels/{id}" }
    }
  ],
  "counts": { "managed": 4112, "needsLook": 68 },
  "primaryAction": { "code": "start-shipping", "target": "/account/sales/shipments", "count": 12 }
}
```

1. **Codes and parameters, not sentences.** The page owns the words, as the Seller Desk queue does today. Each `code` maps to one sentence and one action in section 2.
2. **Closed state sets.** `status.state` is `ok`, `working`, `needs-you` or `paused`. A row state is one of a short named list (a listing: `up-to-date`, `updating`, `needs-a-look`, `not-managed`). Internal states map to these on the server.
3. **Counts are totals** worked out by the read, never by counting a page of rows. Lists page by cursor.
4. **Detail on demand** is a second read by link: activity, evidence, history, per-package rates.
5. **Every command takes an attempt key** and answers a receipt the page reads after. Progress reads are small and safe to poll.

| Screen | Summary read returns | Detail on demand | Commands |
| --- | --- | --- | --- |
| Home | Per-channel `status`; `shipToday {count, earliestShipBy}`; `attention[]` grouped by reason with `count`; the four numbers | Each row's own page | None |
| Channel | `status`, account name, `automaticUpdates {state, since, goal, limits}`, `setup {step, done, total}`, the authorization preview | Activity, limit editors | Start pairing, turn on, pause, resume, disconnect |
| Inventory | `counts {inStock, managed, needsLook}`; rows with identity, quantity, price, `listedOn[]`, `state` | Match queue with `reason` and candidates | Match, leave unmanaged, accept quantity |
| Compare first | `agree`, `differ`, `unresolved`, `canSwitch`; totals by game, form, language, location and currency | Differing rows | Switch |
| Receive | The purchase in progress: `lines`, `cardCount`, `marketValue`, `paid` | Per-line cost | Add line, set paid, add to inventory |
| Pricing | `goal`, `limits`, `today {updated, unchanged, held, waiting}`, `coverage {freshPercent, withoutPrice, oldestAt}`, `paused` | Per-card `reason` and params, price history | Set goal, set limits, preview, pause, resume |
| Listing state | Per channel `{upToDate, updating, confirming, needsLook, lastConfirmedAt}`; row `state` | Old and new values, confirmed time | None |
| Orders | Counts by status, `shipToday`, `history {percent}`; rows with channel, total, ship-by, status | Order page | None |
| Pick list | `{lines, picked, short}`; lines sorted by location and bin with identity, quantity and `packages[]` | Per-order contents | Mark picked, mark short |
| Postage | Before: frozen `{packages, total, currency, balanceAfter, byService[], excluded[]}`. After: `{bought, total, failed[], documents[]}` | Per-package rate | Confirm once, retry what is safe, reprint |
| Performance | `turnaround`, `shipping {cost, collected}`, `soldLast30Days`, `knownCostPercent`, each with `source` | Method and cohort | Set window |
| eBay adoption | `{found, matched, needsLook}` | Per-listing `reason` | Manage matched, choose listing |

Child issues and the screen each one feeds:

- [#12490 Resolve a seller's TCGplayer SKUs to exact Catalog products through the connector](https://github.com/chase-sets/chase-sets/issues/12490): the Inventory counts and match queue. Each unmatched card carries a reason code and never appears as managed.
- [#12492 Import a seller's channel order history without reselling old stock](https://github.com/chase-sets/chase-sets/issues/12492): Orders `history {percent}` and the rows marked as imported history. No stock or status change, no buyer address.
- [#12493 Import a seller's legacy inventory ledger and prove parity before cutover](https://github.com/chase-sets/chase-sets/issues/12493): the Compare first read and `canSwitch`.
- [#12494 Compose Staged basis and deltas automatically in the seller connector](https://github.com/chase-sets/chase-sets/issues/12494): Listing state `updating` and the count of changes waiting, with a reason code when one is held.
- [#12495 Move proven staged changes to Live and verify the Live result](https://github.com/chase-sets/chase-sets/issues/12495): Listing state `confirming`, `up-to-date` and `lastConfirmedAt`. `Updating` and `Up to date` are separate states end to end.
- [#12496 Admit seller-private TCGplayer market evidence from the seller's connector](https://github.com/chase-sets/chase-sets/issues/12496): the per-card market price source on Pricing. No seller action and no new screen.
- [#12497 Refresh in-stock market evidence within each seller's browser budget](https://github.com/chase-sets/chase-sets/issues/12497): Pricing `coverage`.
- [#12498 Snap prices below seller shipping thresholds when it nets more](https://github.com/chase-sets/chase-sets/issues/12498): the per-card reason `kept-under-threshold` with both prices, and threshold settings with their source.
- [#12499 Consolidate daily picks across ready channel orders](https://github.com/chase-sets/chase-sets/issues/12499): the Pick list read and its two commands.
- [#12500 Buy reviewed postage for a selected batch without duplicate charges](https://github.com/chase-sets/chase-sets/issues/12500): the Postage review, progress and documents.
- [#12501 Publish net shipping evidence for seller pricing](https://github.com/chase-sets/chase-sets/issues/12501): Performance `shipping` and the `From your orders` source on Pricing assumptions.
- [#12502 Measure proceeds-to-replacement turnaround](https://github.com/chase-sets/chase-sets/issues/12502): Performance `turnaround`, with the quantity estimate kept separate.
- [#12503 Adopt a seller's existing eBay listings without duplicates](https://github.com/chase-sets/chase-sets/issues/12503): the eBay adoption read and its commands.

Not covered by a child slice of the epic today: the Home sync status line and grouped `attention[]` rows (the Seller Desk contract returns one row per item today), the standing authorization read and commands, the sign-in needed status and its alert, the Receive purchase in progress, and the Performance page itself.

## 6. Open Questions

1. **Default goal for a newly paired seller.** Recommendation: `Sell steadily within 30 days`, because it needs no cost data. Offer `Maximize profit per day` on Pricing once costs cover most of the seller's stock.
2. **One list or two for stock.** Recommendation: Inventory is the one list with a `Listed on` filter. `/account/listings` stays reachable for native listing detail and leaves the top-level navigation.
3. **Two Pricing pages exist today.** `/account/repricing` lists recommendations to apply by hand; `/account/desk/repricing` holds policies. Recommendation: one Pricing destination at `/account/desk/repricing`, with the recommendation list reused as the `Preview` and `Compare first` view.
4. **One shipping run or several.** Recommendation: one open run per ship-from location holding every ready order the seller has not removed. Named or per-person runs wait for a shop that needs them.
5. **Confirming eBay adoption.** Recommendation: one confirmation covers every proven match. Listings that are not proven are reviewed one at a time.
6. **Alerts when nobody is looking.** Recommendation: email and in-app for sign-in needed and orders past ship-by, in-app only for the rest, and a badge on the extension button.
