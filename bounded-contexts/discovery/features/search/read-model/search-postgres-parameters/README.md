# Discovery search PostgreSQL parameters

This adapter checks Discovery's typed search bindings against a prepared
statement description. It preserves decimal, timestamp, JSON and vector text
for PostgreSQL's parser and uses native binary encoders for fixed-width integers
and text arrays. It does not rewrite the SQL, truncate precision or infer a
type from the shape of an incoming string. It returns no parameters on an
arity or type mismatch. The caller supplies the trusted installed `halfvec`
type identity, not a name accepted from a request.

This crate owns no session, SQL execution, credential, TLS or deployment.
Before serving, bind it to the actual fixed-statement reader, verify the
prepared type descriptions and real round trips on the supported PostgreSQL
and pgvector versions, and keep the restricted login and lifecycle proofs
separate. Text transport requires the UTF-8 PostgreSQL session used by the
incumbent. The fixture uses artificial type identities and no database.

The lexical item result decoder verifies both supported column layouts
against the binary driver's description, including the text rank in the
ranked layout. It retains SQL NULLs where permitted, keeps decimal prices
as text, and formats timestamps at the same UTC millisecond precision as
the incumbent response. It does not decode other result families or admit
new databases. Test inputs are synthetic PostgreSQL wire values; verify the
layout and full response against the mounted Hono route on a disposable
database before using this decoder in a service.

The hydration decoders also cover the lexical total, category counts,
market summaries and facet rows. The binary total stays decimal text
until the page converts it to its public number. The lexical and semantic
read ports can opt in to the text market price projection. The selected-market
numeric sort and range predicates do not use this projection.

The disposable response fixture checks the exact market-only cast against
the mounted Hono statement, compares actual hydrated rows, and feeds those
rows into the Rust response mapper. It also exercises market hydration
after a structured hit. The native driver port is not installed, and this
fixture does not prove a native database login.

Fixed descriptions also cover structured item hits, semantic candidates,
served set codes, Catalog interpretation options, and ordered correction-term
arrays. Semantic similarity uses the PostgreSQL binary double and stays a
number (or JSON null for non-finite values); it does not use the text-rank
codec. These are result codecs only, not a configured executor. The lexical
port receives the compiler's result projection explicitly, including on
continuations where no count is requested. The native decoder refuses the
incumbent real-rank projection; structured hits use a distinct port method.

Prepare each result decoder against the same statement's description before
running the read. A valid empty result is distinct from a description mismatch;
the latter must fail even when no rows would have arrived. Decode the driver
rows in order and return the batch only if every row is valid.

The read port composes that preparation with typed bind validation on the
same prepared statement. It implements lexical, point, facet, correction,
Catalog option, set-code, and semantic candidate reads over a caller-owned
capability. Count/list and facet fanout preserve the independent reads and
facet order. The port has no database client or serving registration. The
fixture proves the fixed correction statement's text parameters and binary
row assembly without PostgreSQL; it is not evidence of login, cancellation,
real prepared descriptors, grants, or staging parity.

## Restricted read boundary

The current compiler reads these physical relations. This is a dependency
inventory, **not** a grant list. The suggestions login and its two views
do not implement this search surface.

| Relation | Reads that need it |
| --- | --- |
| `discovery_search_items` | Lexical list, count, categories, facets, structured point, set-code membership, semantic candidates |
| `discovery_search_item_identity_terms` | Correction literal, prefix and ordered candidates |
| `discovery_search_catalog_dimension_options` | Active Catalog interpretation options |
| `discovery_market_listings` | Selected price, listing visibility, constrained dimension facets and market hydration |
| `discovery_market_accounts` | Active seller/buyer and seller availability checks in the market reads |
| `discovery_offer_demand_matches` | Offer visibility and constrained dimension facets |
| `discovery_buyer_offer_standing` | Suppression of offers from away buyers |

Do not grant the serving login those tables wholesale. For example, the
listing source includes storage location and shipping data that these search
queries do not need, and away status is used only as a visibility predicate.
Prove the smallest read surface against the mounted incumbent: preserve
set-code membership and effective filters, available listings versus held or
away inventory, eligible offers versus away buyers, selected-price keysets,
and facet counts. A narrower surface must not silently default those cases
to a no-hit result. Verify effective privileges deny direct access to
unneeded data, writes, and shadow/retired generations.

### Market projection inputs

The market SQL in [`filters.rs`](../search-paging/src/lexical/filters.rs) reads
the following base columns. Separate values used by the search from inputs to
visibility checks when designing the restricted surface. This inventory does
not authorize exposing the base columns to the reader.

| Alias | Search uses | Owner-side join and visibility inputs |
| --- | --- | --- |
| `listing` | `catalog_catalog_item_id`, `listing_id` for facet activity identity, `selected_options`, `price_amount`, `price_currency_code`, and the derived visible quantity | `account_id`, `status`, `listing_stream_version`, `product_measure_snapshot` (presence only), `quantity_cap`, `supply_total_quantity`, `active_held_quantity`; non-null listing currency also gates visibility |
| `account` | None returned | `account_id`, `status`, `seller_listing_availability_status` (for listings only) |
| `offer` | `catalog_catalog_item_id`, `offer_id` for facet activity identity, `selected_options` | `buyer_account_id`, `status`, `offer_stream_version`, `price_currency_code` (presence only) |
| `standing` | None returned | `account_id`, `offers_away`; absence of an away row must continue to allow an otherwise eligible offer |

A restricted projection can keep join keys, held-quantity inputs, and the
measurement snapshot behind the owner-side visibility calculation. Preserve
the distinction between an offer eligible for a facet and a priced listing:
an offer contributes no price or visible quantity, and a listing aggregate
has a lowest price only when its visible rows use a single currency. Prove
the filtered rows, aggregates, and access denials before changing the SQL
source. A column inventory alone proves neither row eligibility nor grants.

The projection writer swaps both the item and identity-term tables by rename.
PostgreSQL keeps privileges and view dependencies on the original object,
not on the serving name. Installing a read surface therefore requires a
separate writer and rollback proof for both swaps. Exercise a held-open
reader and a fresh reader before and after replacement, plus an interrupted
publication, with the same restricted login. The suggestions writer's
existing view rebind is not that proof for search or correction. No login,
grant, view, writer change, or deployment is authorized by this inventory.
