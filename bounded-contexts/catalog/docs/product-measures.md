# Product Measures

Catalog owns the physical facts needed to ship a Product: unit length, width, height or thickness, unit weight, physical flags, stack behavior, source, and confidence.

## Product Measure Profiles

A `Product Measure Profile` is a reusable measurement rule for Products that are physically uniform. Examples include standard Pokemon raw singles, PSA Pokemon slabs, booster packs, booster boxes, elite trainer boxes, and booster bundles.

Profiles match Catalog Items and resolved Products by:

- Blueprint.
- Category.
- Field values the Catalog Item records, such as a sealed product's form. These profiles are stored as `active-by-field`, which releases that cannot read the values skip.
- Selected Product Options.

When several profiles match a Product, the one with the lowest precedence gives its size, and among equals the first key.

The profile produces a `Resolved Product Measure` for each matching Product. A selection with an Option that does not apply to the other selected Options is not a Product, so it gets no measure. Downstream contexts consume the resolved snapshot rather than reading Catalog profile tables.

### Changing A Profile

Operators and agents change profiles through the same commands, as tools and under `/api/catalog/product-measure-profiles`:

- `catalog.list-product-measure-profiles` lists them all, archived ones too.
- `catalog.preview-product-measure-profile` shows what a create, revise or archive would do and saves nothing.
- `catalog.create-product-measure-profile`, `catalog.revise-product-measure-profile` and `catalog.archive-product-measure-profile` do it. Repeating one changes nothing.

Every answer holds the change's `impact` on the active Catalog Items:

- `matchedItems`: how many the profile matches. Read it before saving a profile that names little.
- `itemsGainingMeasure` and `itemsLosingMeasure`: items without a size can be neither listed nor packed.
- `alsoMatchedBy`: the other profiles that match the same Products.
- `moves`: items whose size would come from another profile. The command refuses these and names both profiles, unless `acceptedProfileIds` holds the other one.

Give only a size that was measured or that the maker or a provider states, and say which with `confidence`. A new size gets a new measure version, such as `pokemon-booster-box:v2`. Orders and Listings keep the snapshot they recorded.

Each profile is an event stream, `catalog.product-measure-profile-<id>`. Its row in `catalog_product_measure_profiles` is saved in the same transaction, so no projection has to catch up. The Catalog seed writes every row again from the events, on each bootstrap that seeds Catalog. That rebuilds a lost row.

Releases before these events wrote their own seeded values on every bootstrap. After a rollback to one, a seeded profile has its first size again and an archived one is active, and items can be published with that size. The next release that knows the events puts the right rows back, and the sweep publishes again.

## Publishing Resolved Product Measures

Catalog publishes one Product Measure Publication per Catalog Item: the Resolved Product Measure of every Product a profile matches. The `catalog-product-measure-resolution` reaction publishes it when a Catalog Item is published, when its Blueprint changes, when a Category is assigned to or removed from it, and when one of its Field values is set or cleared.

Before moving an active item, publish its new Blueprint, its size profiles and its title template. Wait for their projections to catch up. A missing or draft Blueprint stalls this reaction for every card. Each active size profile specific to the source must have a destination or global profile with the same or fewer requirements on Categories, Fields and Options. Set up sizes for the new choices too. On staging, compare the actual pair of Pokemon Blueprints: only the original wrapper option should differ. Check the live photo policy before the first move: rules scoped to the ordinary Blueprint do not cover the new one.

Use separate profiles for raw and graded cards and compare their sizes on both Blueprints before moving a card.

Wait until the release that handles Blueprint assignments is complete and no older worker remains in the environment. An older worker, including one brought back by a rollback, can advance the checkpoint past an assignment without resolving it. A later Category or Field change on that item, or a sweep of its new Blueprint, repairs a missed assignment.

A changed Blueprint or profile, or a change to when an Option applies, gives Catalog Items other measures without an event of their own. The worker job `catalog.product-measure-sweep` publishes those:

- Every minute it compares each published Blueprint's rules, the Options of its Dimensions that apply only with certain other Options, and the profiles that can match it, with what it last checked that Blueprint's items against. When they differ, it goes through the active items of that Blueprint in pages, for about ten seconds a minute, and publishes where the measures differ.
- `catalog_product_measure_sweeps` holds one row per Blueprint with the position, so a stopped job goes on where it was. `completed_at` is empty while items are left.
- An item it cannot publish is counted in `failed_items`, with the latest reason in `last_error`, and the others go on. The job then fails that pass, so the worker logs an error, and tries the Blueprint's items again after an hour.
- It waits while the Catalog Item, Blueprint or Dimension projection is behind or being rebuilt, and logs why.
- A rebuild of the Blueprint or Dimension projection, by an operator, after a database crash or by the Catalog seed, can end with the rows it began with, while an item event that arrived during it was resolved from missing or older ones. So the job also compares the rebuild count (`active_generation`) of the Blueprint projection for every Blueprint, and that of the Dimension projection for a Blueprint with a Dimension whose Options were ever limited to certain other Options. It checks the items when the rebuild ends and again two minutes later, for a reaction that was still publishing, and publishes only where the measures differ. After a rebuild of the Blueprint projection that is every active item, twice.
- When a code change gives other measures for the same rules, Options and profiles, raise `sweepVersion` in `features/product-measures/read-model/sweeps.ts`; the job then checks every item once.

Both follow the same rules for an item:

- Only an active Catalog Item with a Blueprint is resolved. An event for a draft, archived or removed item is handled without a publication.
- An active item that no profile matches gets one publication with no Products. A Category or Field value change that leaves no match replaces the previous set with an empty one.
- Equal measures are not published again: a publication is appended only when the resolved set differs from the latest complete one.
- The reaction retries an event until the Catalog Item projection has applied it, the item's Blueprint is projected and no longer draft, and at least one profile exists. While it waits, the event shows as a `transient` failure and as lag on the `catalog-product-measure-resolution` checkpoint, and later events wait behind it.
- Its first run starts from the first Catalog event, so it also publishes for the Catalog Items that were published before the reaction existed. Events it passed before a release taught it to read them are not read again. The sweep corrects those items the next time it checks their Blueprint, which it did for every item when it was first released. A worker that is rolled back to a release without the Field value events skips them again: raise `sweepVersion` in the release after it, and the job checks every item once.
- A Catalog Item the reaction cannot resolve or publish, for example one whose publication history is invalid, has its stream blocked at its next published, Category or Field value event. Its later events are deferred until the cause is repaired and the stream is retried; other items keep publishing. A stored publication that does not hold together is not such a case: the reaction publishes over it.

## Missing Measures

If no profile applies, Catalog records an explicit missing measurement state for that Product. Checkout and Ordering must treat missing measures as a blocker instead of falling back to arbitrary package defaults.

## Launch Supply Readiness

Before public marketplace promotion, Catalog must produce a launch-supply measurement sweep proving every active checkout-eligible launch listing has a resolved product measure snapshot. The sweep is referenced by `PRODUCTION_LAUNCH_SUPPLY_MEASUREMENTS_REFERENCE` and approved with `PRODUCTION_LAUNCH_SUPPLY_MEASUREMENTS_APPROVED=true` only when:

- active launch listings are present;
- at least one active seller account is represented, and the evidence includes a redacted sample of concrete active launch listing IDs;
- active checkout-eligible listings missing resolved product measures equals `0`;
- resolved product measure coverage equals `100`;
- the canonical launch-supply measurement command output, production environment, query version, timestamp, operator, and projection freshness record are attached to the external evidence record.

Run `pnpm run ops marketplace:launch-supply-measurement --environment production` against production read models to produce the redacted measurement fields for the Catalog-owned approval record. The command fails closed unless the production sweep has non-empty launch supply, non-empty seller coverage, sampled concrete listing IDs, zero missing resolved measures, 100% coverage, a valid timestamp, an operator, a production query evidence reference, and a projection-freshness evidence reference. Catalog owns the measurement facts and proof; Ordering keeps the runtime checkout blocker when a stale or newly created listing still lacks a measurement snapshot.

## Context Boundary

Catalog does not decide whether a package can ship as a letter, what shipping costs, or which carrier service should be used. Ordering owns quote policy and letter eligibility. Fulfillment owns shipment execution and label purchase.

## Initial Seed Profiles

The seed creates a profile once, where no profile had its id or key. After that the profile belongs to the operators: the seed neither changes a revised profile nor brings back an archived one, and another value in the code reaches only new environments.

The seeded profiles cover, for every game:

- Raw single.
- Graded slab.
- Booster pack.
- Booster box.

Pokemon also has an Elite Trainer Box profile, matched by Category. Magic booster packs have their own size, and the other games share one. Magic has profiles for Commander decks, bundles, starter kits and collector booster boxes, and Lorcana for starter decks, Illumineer's Troves and gift sets.

An import records a sealed product's form in a field and assigns the same Category to every form, so sealed products are matched by that field. Every other form resolves no measure rather than a guessed one: a theme deck, a case, a product whose name says it holds several packs or decks, or one whose form the import could not tell (`sealed-product`). A case never gets the size of its boxes multiplied. Observations stored before the deck forms existed can say `deck` for any deck, and fat packs can say `bundle`, until they are imported again; `deck` has no profile. The seeded Pokemon packs and boxes and the seeded Magic, One Piece and Lorcana boxes record no form and are matched by their booster Category instead. No profile matches Magic's Booster Packs Category, because imports assign it to every Magic sealed product.

Migration `20261229_catalog_product_measure_profiles_by_card_variant` removes four profiles that found the form in an item's Card Variant. After a rollback, the seed of the release before it writes them again and they stay when the next release rolls forward. They are harmless: they give the same sizes, and match only an item that holds its form there. Such a row has no events, so it is listed but cannot be revised or archived.

### Sizes The Maker States

Nobody at Chase Sets measured these. Each side and the weight are the largest value the maker, or the maker's listing in a shop, states for a product of that form, rounded up to a tenth. A row names the products that set those values. Their profiles have the confidence `provider`. Once a copy is measured, revise the profile with `catalog.revise-product-measure-profile` and the confidence `measured`. All were read on 2026-12-31; a dash is a value the listing does not state.

| Profile | Size (in) and weight (oz) | Listings: size, weight |
| --- | --- | --- |
| `magic-booster-pack` | 5.3 x 2.8 x 0.3, 1.2 | Wizards of the Coast: [Bloomburrow collector booster](https://wpn.wizards.com/en/products/bloomburrow) (5.236 x 2.559 x 0.276, 0.066 lb), [Edge of Eternities collector booster](https://wpn.wizards.com/en/products/edge-of-eternities) (4.882 x 2.756 x 0.236, 0.071 lb), [Commander Masters draft booster](https://wpn.wizards.com/en/products/commander-masters) (4.724 x 2.520 x 0.039, 0.075 lb) |
| `magic-commander-deck` | 7.8 x 7.6 x 3.4, 14.0 | Wizards of the Coast: [March of the Machine](https://wpn.wizards.com/en/products/march-of-the-machine) (7.756 x 7.047 x 2.087, 0.805 lb), [Tales of Middle-earth](https://wpn.wizards.com/en/products/the-lord-of-the-rings-tales-of-middle-earth) (7.520 x 5.512 x 3.307, 0.721 lb), [Bloomburrow](https://wpn.wizards.com/en/products/bloomburrow) (7.638 x 5.394 x 3.268, 0.869 lb); Amazon, filled in by Wizards of the Coast: B0BVMV7272 (7.76 x 7.52 x 2.13, 10.6) |
| `magic-bundle` | 7.8 x 6.5 x 3.6, 30.8 | Wizards of the Coast: [The Hobbit](https://wpn.wizards.com/en/products/the-hobbit) (7.717 x 5.591 x 3.504, 1.274 lb), [Bloomburrow](https://wpn.wizards.com/en/products/bloomburrow) (7.362 x 6.496 x 3.465, 1.920 lb), [Assassin's Creed](https://wpn.wizards.com/en/products/magic-the-gathering-assassins-creed) (7.598 x 5.394 x 3.504, 1.173 lb) |
| `magic-starter-kit` | 7.7 x 7.1 x 2.1, 12.9 | Wizards of the Coast: [Assassin's Creed](https://wpn.wizards.com/en/products/magic-the-gathering-assassins-creed) (7.638 x 7.008 x 1.732, 0.805 lb), [2022 Starter Kit](https://wpn.wizards.com/en/products/product-set-or-2022-starter-kit) (7.638 x 7.008 x 2.008, 0.690 lb) |
| `magic-collector-booster-box` | 5.6 x 5.4 x 1.5, 14.5 | Wizards of the Coast: [Doctor Who](https://wpn.wizards.com/en/products/universes-beyond-doctor-who) (5.591 x 4.882 x 1.496, 0.902 lb), [Assassin's Creed](https://wpn.wizards.com/en/products/magic-the-gathering-assassins-creed) (5.512 x 5.315 x 0.787, 0.439 lb), [Bloomburrow](https://wpn.wizards.com/en/products/bloomburrow) (5.512 x 5.000 x 1.457, 0.796 lb) |
| `magic-booster-box`, both profiles | 10.4 x 5.2 x 4.1, 39.4 | Wizards of the Coast: [Commander Masters set booster display](https://wpn.wizards.com/en/products/commander-masters) (10.394 x 5.197 x 4.094, 1.8 lb), [Bloomburrow play booster display](https://wpn.wizards.com/en/products/bloomburrow) (8.189 x 5.000 x 2.913, 2.460 lb), [Dominaria United set booster display](https://wpn.wizards.com/en/products/dominaria-united) (8.425 x 4.252 x 4.055, 2.300 lb) |
| `lorcana-starter-deck` | 7.1 x 3.9 x 1.2, 6.7 | Amazon, filled in by Ravensburger: B0BT7HKWRF, B0BT6NK58G and B0BT7664FN (7.01 x 3.78 x 1.02, 4.7), B0DDL8HJ2M (6.18 x 3.82 x -, 5.3), B0DJT348H7 (6.18 x 3.82 x -, 6.7); [Ravensburger 11098415](https://www.ravensburger.de/de-DE/produkte/disney-lorcana/starter-decks/azurblaues-meer-bernstein-und-rubin-einzelspieler-deck-deutsch-11098415) (15.8 x 9.6 x 2.9 cm, -) |
| `lorcana-trove` | 6.3 x 6.2 x 4.0, 16.7 | Amazon, filled in by Ravensburger: B0BT6Y138Q (6.22 x 6.18 x 3.94, 1.04 lb) |
| `lorcana-gift-set` | 11.8 x 9.1 x 3.2, 10.2 | [Ravensburger 11098843](https://www.ravensburger.de/de-DE/produkte/disney-lorcana/geschenk-sets/winterspell-scrooge-mcduck-englisch-11098843) (29.8 x 23.0 x 4.8 cm, -); Amazon, filled in by Ravensburger: B0CD2Z93GM (-, 8.6), B0DTK2D12T (6.3 x 3.94 x 3.15, 10.2) |
| `lorcana-booster-box`, both profiles | 8.2 x 5.0 x 1.6 | [Ravensburger 11090043](https://www.ravensburger.de/de-DE/produkte/disney-lorcana/booster-packs/disney-lorcana-tcg-angriff-der-ranke-booster-display-mit-24-booster-packs-deutsch-11090043) (20.7 x 12.7 x 3.9 cm). The weight of 27 oz stays an estimate, and so does the confidence. |

An environment keeps the first size it was seeded with. One seeded before a value above changed needs an operator to revise that profile. That can be `magic-booster-pack`, `magic-booster-box`, `magic-booster-box-category`, `magic-commander-deck`, `magic-bundle`, `magic-starter-kit`, `lorcana-starter-deck`, `lorcana-booster-box` and `lorcana-booster-box-category`.

These values the maker states are not used, and the products get no size:

- Jumpstart boosters are up to 6.732 x 3.701 x 0.709 in and 0.179 lb, larger than an ordinary pack.
- Collector boosters of Commander Masters and Double Masters 2022 are four large packs to a box, unlike the 12 thin packs of every other set.
- Foundations Commander decks, the Bloomburrow Starter Kit and the 2023 Starter Kit are listed with exactly the size and weight of a bundle, so the values were probably copied.

### Forms Without A Size

| Form or product | Why it has none |
| --- | --- |
| Case, of any game | Makers state how many products a carton holds, not its size or weight. |
| Display of decks, a set of several, a blister, a gift or special bundle | One form name covers packages of very different sizes. |
| Magic theme deck | Wizards of the Coast states a size for the 60 card decks of 2026 only, not for the older decks we list. |
| Magic Tournament Pack and Omega Pack | No stated size and weight found. |
| Magic Secret Lair Drop | Wizards of the Coast states a size for a few sold through game stores only (about 7.3 x 4.4 x 0.2 in, 1.7 oz). Whether other drops use the same package is not known. |
| Lorcana two-player starter deck and D23 collections | Ravensburger states a box size and no weight. |
| Pokemon theme deck and booster bundle | The Pokemon Company states no size. No two independent shops that agree were found. |
| Yu-Gi-Oh! and One Piece decks and boxes other than a booster box | Konami and Bandai state no size. No two independent shops that agree were found. |

Such a product cannot be put on sale. A seller who chooses it for a listing reads that we have no shipping size for it, before anything is created, and is asked to contact support. A buyer therefore finds no listing of it to check out with. The item page says that nobody is selling it, not why.

Irregular products such as metal cards, jumbo cards, and collection boxes should receive a more specific profile or override before checkout is allowed.

Bootstrap seeds the reusable profiles before the seed publishes any Catalog Item, so a rerun after an interrupted seed never finds published items without a profile. Under the production data profiles it publishes no measures and does not run the reaction; the worker's reaction publishes them after deployment, existing Catalog Items included. A `scenario-seed` bootstrap also runs the sweep to its end, so it costs time only when a Blueprint or a profile changed, and the reaction's catch-up in that bootstrap publishes nothing further for those items.
