# Discovery Bounded Context

## Purpose

Discovery owns the browse, search, and detail experience for catalog items.

## Owns

- Search query behavior
- Search relevance and sort behavior
- Browse-oriented read models
- Filter state and facet presentation
- Catalog item detail presentation models
- Product Alerts created from product detail selection
- Item-detail rail analytics ingestion and browser event vocabulary, documented in [Item Detail Rail Analytics](./docs/item-detail-rail-analytics.md)
- Add to List picker views projected from Collections facts
- Search index rebuild and projection workflows

## Search Suggestions

Header suggestions use bounded prefix matching against Discovery's existing `search_text_simple` vector, so the same
projected aliases used by full search also participate in typeahead. The final normalized token is matched as a prefix;
queries and result counts are capped, and only active items are eligible.

Discovery installs `pg_trgm` and maintains `discovery_search_item_identity_terms`, indexed by
`GIN (term gin_trgm_ops)`. The vocabulary contains distinct normalized Latin-alphabetic tokens of at least three
characters from the served title, subtitle and resolved aliases. It uses the existing Latin diacritic fold,
lowercase and punctuation-to-space normalization. Fields, descriptions, categories and Product Contents do not
contribute. Alias terms honor `DISCOVERY_ALIAS_SEARCH` and language-specific retractions. Inactive items have no
terms. This is projection infrastructure only; #9105 owns the conservative correction reader and policy.

Latin diacritics are folded in application code before both weighted vectors and every lexical query are built, so
accented and unaccented spellings match symmetrically without a database extension. The fold is limited to Latin
combining marks so native CJK marks and the existing bigram behavior remain intact. Projection subscription version 7
replays Catalog facts to refresh existing Search Index rows with the folded text.

## Does Not Own

- Canonical catalog item truth
- Listing lifecycle or offer lifecycle
- Inventory availability truth
- Ordering, payment, or fulfillment decisions

## Ubiquitous Language

Discovery terminology is defined in [GLOSSARY.md](./GLOSSARY.md).
Dynamic search filter eligibility, priority, and URL contract are documented in [Dynamic Search Filters](./docs/dynamic-search-filters.md).
Google Shopping feed row mapping is documented in [Google Shopping Feed Mapping](./docs/google-shopping-feed-mapping.md).

## Core Models

- Discovery Query
- Search Index
- Search Result
- Result Set
- Filter State
- Detail Page

## Incoming Dependencies

- Catalog for canonical item, category, blueprint, dimension, and field facts
- Catalog resolved-alias facts (`catalog.catalog-item.aliases-resolved`) for alias-aware search matching
- Catalog resolved Product Contents facts (`catalog.product-contents.resolved`) for item-detail containment, reverse lookup, and optional content-aware search weighting
- Marketplace for future visibility or listing signals when browse behavior needs commercial state
- Collections for Saved List summaries rendered by Search and Item Detail Add to List controls

## Catalog Alias Search

Discovery search consumes the published Catalog resolved-alias fact (`catalog.catalog-item.aliases-resolved`, #1910) so an English query can find a non-English imported card and native-script queries stay searchable. Discovery consumes the stable fact only; it never calls provider APIs or reads alias candidates, provider profiles, or the alias review state machine. The search read model (`features/search/read-model`) owns this behavior.

- **Weighting.** Alias text folds into the `search_text` / `search_text_simple` tsvectors at type- and confidence-aware weights: official equivalent and exact set/series at the top tier (A, alongside the title), non-exact set/series and species at medium (B), provider-localized/literal at C, and romanization/generated at the lowest tier (D). Any generated-confidence alias is pinned to D. A `broad` alias is demoted one tier so a species name can never outrank an exact title or an official equivalent. Aliases never replace the title, subtitle, or slug; display is owned by item detail (#1914).
- **Cardinality.** Matches dedupe by `catalog_item_id` (one row per item), and broad aliases are down-weighted, so a high-fan-out alias text cannot flood or outrank specific matches.
- **Rollout kill-switch.** Alias contribution to search is gated by the `DISCOVERY_ALIAS_SEARCH` environment value (control id `discovery-alias-search-disabled`), mirroring the Catalog Integration Rollout Controls style. It defaults open. Setting it to a disabling value (`disabled`/`off`/`false`/`0`/`kill`) and rebuilding the search index drops alias text from `search_text` for every item with no code deploy; the resolved alias rows stay stored so re-enabling re-folds them on the next rebuild. The platform worker runs the search-item projection only on the native host, so a search rebuild runs on that host, which the worker starts with the same alias setting, so the switch works the same way.
- **Removal propagation.** A revoked alias arrives as an empty (retracted) resolved fact for an `(item, language)`; Discovery removes that language's aliases from the source row, so the alias drops out of `search_text` both on the event and on a later rebuild (the rebuild reads the same source row). The item, its display identity, and its other-language aliases are unaffected.
- **Native-script (CJK) searchability.** The stock Postgres `simple` config emits one token for a whole contiguous CJK run, so substring search of native kana would not work and `pg_bigm`/`pgroonga` are not available in this stack. Discovery instead indexes overlapping character bigrams per CJK run and queries those bigrams, which makes native kana whole-run and substring search work under the `simple` config without a database extension. This lives in `features/search/domain/normalization.ts` and is proven by the acceptance test "keeps native Japanese kana queries searchable, including substrings".

## Product Alerts

Product Alert matching is documented in [Product Alerts](./docs/product-alerts.md). Discovery owns the subscription and matching behavior; Marketplace remains the source of Listing and Offer facts.

## Product Contents

Discovery consumes the published Catalog Product Contents fact (`catalog.product-contents.resolved`) for detail-page containment, "included in" reverse lookup, and content-aware search. Catalog owns the relationship, review state, Product Content Type configuration, inclusion policy configuration, and provider evidence. Discovery may weight and present the resolved lines, but it must not infer Product Contents from fields, tags, categories, Reference Record relationships, provider text, or external references.

## Search Embedding Enrichment

The Search Index owns a Discovery-local semantic embedding populated by an asynchronous platform-worker job. Projection handlers only build deterministic multilingual text hashes and mark changed rows dirty; external Voyage calls are prohibited from the serial projector. Provider choice, kill-switch behavior, backfill, capability checks, and rebuild preservation are documented in [Search Embedding Enrichment](./docs/search-embedding-enrichment.md).

Live search relevance is checked with the checked-in golden-query harness documented in the same note. The DB-lane command compares lexical-only and semantic-fallback modes without Voyage or staging access and hard-fails exact/lexical regressions.

Runtime semantic retrieval is filter-respecting and fail-open: Rescue is independently kill-switchable. Query embeddings use the Voyage `query` input type and a bounded process-local cache; provider or vector-index failures preserve the lexical Result Set.

Item detail also uses the stored Search Embedding for a bounded **Similar Items** Result Set. This item-to-item path never calls an embedding provider at request time and falls back to active same-category peers when semantic retrieval is disabled, unavailable, or fails.

## Search Market Signals

The Search Index denormalizes buyer-visible `lowest_price_amount` and `visible_quantity` from Discovery's local
market projection. Listing creation, price and quantity changes, inventory holds, publication or delisting, account
availability, and Search Index rebuilds recompute these signals through the canonical buyer-visible listing predicate.
Both values are null when no listing is buyer-visible. Price Sort Orders keep those items after priced items in both
directions, with catalog item identity as the deterministic keyset tie-breaker; the in-stock Filter excludes them.

Listing count is intentionally not a secondary Relevance key. Commercial intent is expressed through explicit price,
availability, and market-activity Filters or Sort Orders while lexical and semantic match quality remains stable.

## Search Filter Indexes

Search finds the items that hold a selected field or reference value through two expression indexes on
`discovery_search_items`. `discovery_search_facet_tokens` turns a filter-value column into one text per stored id and
value pair, and every statement of a search asks, once per field or reference group, whether those texts overlap the
texts of the selected pairs. An index entry has a size limit, so the function leaves out a text longer than 512
characters; a group with a selected value that long compares the stored elements themselves. Dimension groups always
compare the stored elements and have no such index. The function is part of the boot schema. It declares the measured
planner cost of a call, well above the default, so the planner asks an index for the matching rows where it can. A
ledgered migration builds the indexes concurrently, and a second one analyzes the table so the planner knows how common
each text is.

Results do not depend on the indexes. Without them, or while one is still being built or was left invalid by an
interrupted build, PostgreSQL evaluates the same condition row by row; a bootstrap retry drops an invalid index and
builds it again. Earlier code ignores the function and the indexes, so a rollback can leave them in place. The texts the
function returns must never change while an index holds them: a different encoding needs a new function and new
indexes.

A Search Index rebuild copies the indexes to the table it swaps in, but not their statistics. Until that table is
analyzed, the planner may read through an index where walking the sort order is cheaper, so run
`ANALYZE discovery_search_items` after a rebuild instead of waiting for autovacuum.

A rebuild that began before the migration created the indexes swaps in a table without them. Search stays correct but
reads every candidate row. Delete the ledger rows of both migrations, `20261226_discovery_search_facet_token_indexes`
and `20261226_discovery_search_facet_token_statistics`, and run the schema bootstrap again: it builds the indexes on
the serving table and then analyzes it. With only the first row deleted the indexes come back without statistics, until
`ANALYZE discovery_search_items` runs.

## Search Filter Counts

The filter and category counts of a search are shared between the requests of one API process for a minute, and an
older count is still answered for ten minutes while one request's replacement is counted
(`features/search/read-model/search-facet-cache.ts`). The items, the total and the page of an answer are always read
anew.

A field's values and the categories are counted one for each stored element: the count does not check whether the
item has been counted already, which took most of the time of counting a large catalog. That is right because an item
lists a field that is not a reference, and a category, once. The Search Index projection is the only writer of
`field_filter_values` and `category_slugs`: Catalog keeps one value for each field of an item, the projection's
copy of the item replaces a field's entry when the field is set, each entry becomes at most one element, repeated
category ids are dropped, and a slug that is not blank belongs to one category: the unique index
`discovery_search_catalog_categories_slug_idx` holds the categories to that, so the category counts depend on it.
Categories from before slugs existed
share the blank slug, so an item in two of them lists it twice; the blank slug names no category to choose, and the
count leaves it out. `tests/projection-row-identity.db.test.ts` holds the projection to that, and the native search
route counts the same way. A writer that repeated a field or a category in an item would make search count that item
once for each repeat. An item does repeat a reference type and a dimension, so those counts still take only an item's
first element of a group or value.

A search with no words, no filter and no price order counts every active item. On a full catalog that takes longer
than a page waits for its answer, and it holds one of the context's few database connections meanwhile. Its counts are
therefore kept in the one-row table `discovery_search_unfiltered_counts`, and requests answer from that row
(`features/search/read-model/search-facet-store.ts`). `support/item-support/runtime.ts` sends a search there when
`isUnfilteredSearch` says so; every other search counts as described above and never touches the row.

1. A process reads the row at most once a minute, and answers from it when its count was under 24 hours old at that
   read. So an answer can show counts up to a minute over 24 hours old.
2. When the row it read is over ten minutes old, the process counts again behind that answer, in one transaction. The
   transaction asks for the advisory lock `hashtextextended('discovery_search_unfiltered_counts', 0)` without waiting
   and ends if another transaction holds it. It reads the row again and ends if that is now under ten minutes old.
   Otherwise it counts and writes the row, with the time the transaction began as the time of the count. So one count
   runs in the database at a time, on one connection, however many processes there are, and a count never replaces
   one that began later.
3. Without a row under 24 hours old a request waits for a count, as it did before the table existed: in that
   transaction, or on an ordinary connection when another process holds the lock. That is the one case in which two
   counts can run at once.

So with steady traffic these counts are up to about twelve minutes old. With unfiltered searches more than ten minutes
apart, an answer shows the counts made behind the search before it, up to a day old.

The row is keyed by `UNFILTERED_COUNTING_RULE`. A test pins the statements that count an unfiltered search: a change
to them, or to the shape of the counts, takes a new rule name, so counts from the old statements are not read. Rows of
earlier rules stay and are ignored. The native search route counts in its own process and does not read the row.

Nothing replays the row and no projection owns it. The table is unlogged, so a restored or failed-over database starts
without it, and a Search Index rebuild leaves it alone: the recount behind the next answer from a row over ten minutes
old replaces it. To drop stored counts at once, `DELETE FROM discovery_search_unfiltered_counts`; the next unfiltered
search then counts before it answers.

Reading or writing the row never fails a search. A failed read of the row and a failed recount are each logged as
`Discovery search retrieval failed.`, with the error class and SQLSTATE category. That record without a failed search
request points here.
## Search Index Rebuild

Projection Operations invokes the Search Index rebuild through Discovery's projection-group reset adapter. Discovery
builds a complete shadow table while queries continue reading the current Search Index, preserves Search Embeddings
whose deterministic text hash is unchanged, and atomically swaps the shadow into service. The Catalog subscription then
replays through the same incremental handlers, so rebuild and incremental projection converge.

Identity terms are replaced only when the served-row freshness guard accepts the refresh. Rebuild creates both item
and term shadows with their indexes and cuts them over in the same transaction, retaining the existing final market
refresh and same-hash vector preservation.

Items from before the terms existed got them from one population run, in staging on 2026-10-10 and in production on
2026-10-13. An environment whose search rows lack terms gets them from a rebuild.

Blueprint name and dimension facts shape Search Results and Facets, so Search subscribes to their created, revised, and
dimensions-set facts. Blueprint publication and product-resolution-rule facts do not shape the Search Index and are
intentionally absent from the subscription. The Category projection similarly subscribes only to category lifecycle and
item-category/status facts; it does not silently checkpoint unrelated blueprint, field, dimension, or item metadata.

## Item Detail Rail Analytics

The simplified item-detail rail analytics contract is documented in [Item Detail Rail Analytics](./docs/item-detail-rail-analytics.md). Discovery owns the browser event vocabulary and ingestion route; the marketplace deployable composes the shared browser bridge and registers the observability adapter at server startup.

Search Query and Result Set click telemetry is documented in [Discovery Search Observability](./docs/search-observability.md).

## Item Detail Discovery

Detail Pages use the first assigned category from Catalog's stable `category_ids` order as the primary category for
the visible breadcrumb and structured data. When no category is assigned, the visible breadcrumb links to Search and
the structured breadcrumb omits the category. Similar Items uses stored Search Embeddings when available and falls
back to active category peers; an empty Result Set is omitted. Product Contents and Included In relationships reuse
the same visual item-card treatment and preserve selected dimension options in their Detail Page links.

## Outgoing Integration Events

- None in the current extraction

## Invariants

1. Discovery is downstream and projection-oriented.
2. Discovery may reshape upstream facts for search and browse, but it does not take ownership of source transactions.
3. Search, filters, and item detail stay in one vertical slice so browse behavior is evolved together.
4. Discovery may preserve marketplace-branded public routes while still owning the implementation.
5. Public marketplace slugs are generated from natural-language display fields plus a stable entity id suffix, so names stay readable while collisions stay deterministic.
6. When a display name changes, the previous slug redirects to the current slug for that entity.
7. Product Contents search/detail behavior consumes only the resolved Catalog fact and does not own containment truth.

## Tests

Run `pnpm --filter @chase-sets/discovery run test:watch` for the sub-second watch-mode inner loop. Run `pnpm --filter @chase-sets/discovery run test` before opening a PR.

## Structure Notes

- `features/home` owns marketplace home merchandising composed from Discovery's existing category and search read models.
- `features/browse` owns the set pages and the list of sets. The logos and symbols they show come from a small projection of Catalog's `catalog.reference-artwork.set` event alone; a set or game without a picture has none there and is listed all the same.
- `features/item-detail` and `features/search` keep their own slice-local runtime, projection, schema, query, route, and UI files.
- `features/saved-list-addition` owns the Collections-fed local picker projection that Add to List reads on Search and Item Detail.
- Context-local reusable code should live under `support/*-support/` with purpose-specific names such as `client-support`, `item-support`, or `market-support`.

## Open Extraction Candidates

- Personalized recommendations can be extracted later if discovery evolves beyond shared browse behavior into account-specific ranking or merchandising workflows.
