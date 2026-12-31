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

Catalog publishes one Product Measure Publication per Catalog Item: the Resolved Product Measure of every Product a profile matches. The `catalog-product-measure-resolution` reaction publishes it when a Catalog Item is published, when a Category is assigned to or removed from it, and when one of its Field values is set or cleared.

A changed Blueprint or profile, or a change to when an Option applies, gives Catalog Items other measures without an event of their own. The worker job `catalog.product-measure-sweep` publishes those:

- Every minute it compares each published Blueprint's rules, the Options of its Dimensions that apply only with certain other Options, and the profiles that can match it, with what it last checked that Blueprint's items against. When they differ, it goes through the active items of that Blueprint in pages, for about five seconds a minute, and publishes where the measures differ.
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

Pokemon also has an Elite Trainer Box profile, matched by Category. Magic has profiles for Commander decks, bundles and starter kits, and Lorcana for starter decks, Illumineer's Troves and gift sets.

An import records a sealed product's form in a field and assigns the same Category to every form, so sealed products are matched by that field. Every other form resolves no measure rather than a guessed one: a theme deck, a case, a collector booster box (12 packs, where the booster box size is for 24 to 36), a product whose name says it holds several packs or decks, or one whose form the import could not tell (`sealed-product`). A case never gets the size of its boxes multiplied. Observations stored before the deck forms existed can say `deck` for any deck, and fat packs can say `bundle`, until they are imported again; `deck` has no profile. The seeded Pokemon packs and boxes and the seeded Magic, One Piece and Lorcana boxes record no form and are matched by their booster Category instead. No profile matches Magic's Booster Packs Category, because imports assign it to every Magic sealed product.

Migration `20261229_catalog_product_measure_profiles_by_card_variant` removes four profiles that found the form in an item's Card Variant. After a rollback, the seed of the release before it writes them again and they stay when the next release rolls forward. They are harmless: they give the same sizes, and match only an item that holds its form there. Such a row has no events, so it is listed but cannot be revised or archived.

### Sizes The Maker States

Nobody at Chase Sets measured these. Each side and the weight are the largest value the maker, or the maker's listing in a shop, states for a product of that form, rounded up to a tenth. Their profiles have the confidence `provider`. Once a copy is measured, revise the profile with `catalog.revise-product-measure-profile` and the confidence `measured`. All were read on 2026-12-31; a dash is a value the listing does not state.

| Profile | Size (in) and weight (oz) | Listings: size, weight |
| --- | --- | --- |
| `magic-commander-deck` | 7.8 x 7.6 x 3.2, 12.0 | Amazon, filled in by Wizards of the Coast: B09M91LBNH (7.52 x 5.51 x 3.19, 11.4), B0BVMV7272 (7.76 x 7.52 x 2.13, 10.6), B0CDNL5X2J (7.32 x 6.18 x 2.21, 10.6), B0C3SYGRFT (6.73 x 4.37 x 2.52, 12.0), B0BNLY66TM (7.32 x 6.18 x 2.21, 12.0), B0CKD4ZCT3 (7.68 x 7.05 x 2.13, 10.7) |
| `magic-bundle` | 7.6 x 6.5 x 3.5, 23.2 | Amazon, filled in by Wizards of the Coast: B0CTKXN28J (7.6 x 3.5 x -, 16.8), B0DTRW3GMM (7.6 x 5.39 x 3.5, 18.4), B0BNLXCFHJ (7.36 x 6.46 x 3.43, 20.2), B07YLHQZ5D (7.36 x 6.38 x 3.47, 23.2) |
| `magic-starter-kit` | 7.7 x 7.1 x 2.1, 11.6 | Amazon, filled in by Wizards of the Coast: B0DTMVS4NM (7.6 x 5.98 x 2.01, 10.4), B0DXN82QSB (-, 11.6), B089SYL8Z3 (7.68 x 7.01 x 1.97, 7.1) |
| `lorcana-starter-deck` | 7.1 x 3.9 x 1.1, 6.7 | Amazon, filled in by Ravensburger: B0BT7HKWRF, B0BT6NK58G and B0BT7664FN (7.01 x 3.78 x 1.02, 4.7), B0DDL8HJ2M (6.18 x 3.82 x -, 5.3), B0DJT348H7 (6.18 x 3.82 x -, 6.7) |
| `lorcana-trove` | 6.3 x 6.2 x 4.0, 16.7 | Amazon, filled in by Ravensburger: B0BT6Y138Q (6.22 x 6.18 x 3.94, 1.04 lb) |
| `lorcana-gift-set` | 11.8 x 9.1 x 3.2, 10.2 | [Ravensburger 11098843](https://www.ravensburger.de/de-DE/produkte/disney-lorcana/geschenk-sets/winterspell-scrooge-mcduck-englisch-11098843) (29.8 x 23.0 x 4.8 cm, -); Amazon, filled in by Ravensburger: B0CD2Z93GM (-, 8.6), B0DTK2D12T (6.3 x 3.94 x 3.15, 10.2) |
| `lorcana-booster-box`, both profiles | 8.2 x 5.0 x 1.6 | [Ravensburger 11090043](https://www.ravensburger.de/de-DE/produkte/disney-lorcana/booster-packs/disney-lorcana-tcg-angriff-der-ranke-booster-display-mit-24-booster-packs-deutsch-11090043) (20.7 x 12.7 x 3.9 cm). The weight of 27 oz stays an estimate, and so does the confidence. |

An environment seeded before the Lorcana booster box had this size keeps 5.5 x 5 x 2.75 until an operator revises `lorcana-booster-box` and `lorcana-booster-box-category`.

Irregular products such as metal cards, jumbo cards, and collection boxes should receive a more specific profile or override before checkout is allowed.

Bootstrap seeds the reusable profiles before the seed publishes any Catalog Item, so a rerun after an interrupted seed never finds published items without a profile. Under the production data profiles it publishes no measures and does not run the reaction; the worker's reaction publishes them after deployment, existing Catalog Items included. A `scenario-seed` bootstrap also runs the sweep to its end, so it costs time only when a Blueprint or a profile changed, and the reaction's catch-up in that bootstrap publishes nothing further for those items.
