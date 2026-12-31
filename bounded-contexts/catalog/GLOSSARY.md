# Catalog Glossary

## Purpose

This glossary defines the formal concepts within the Catalog bounded context.

Use these terms consistently across APIs, internal tools, docs, and formal UI copy:

- `Catalog Item`
- `Dimension`
- `Option`
- `Option Matching`
- `Option Applicability`
- `Product`
- `Product Key`
- `Blueprint`
- `Field`
- `Component`
- `Category`
- `Source Observation`
- `Observation Pack`
- `Catalog Sync Scope`
- `Catalog Scope Record`
- `Provider Scope Observation`
- `Provider Scope Mapping`
- `Scope Coverage`
- `Scope Sync`
- `Scope Sync Batch`
- `Held-Set Export`
- `Production Catalog Completion Report`
- `Provider Participation Preview`
- `Product Asset Set`
- `Reference Type`
- `Reference Record`
- `Display Template`
- `External Catalog Item Reference`
- `External Product Reference`
- `Provider Integration Profile`
- `Catalog Item Image Fallback`
- `Product Measure Profile`
- `Resolved Product Measure`
- `Resolved Display Identity`
- `Catalog Alias`
- `Alias Candidate`
- `Alias Type`
- `Alias Confidence`
- `Alias Review Status`
- `Provider Option Query Key Synonym`
- `Provider Option Value Synonym`
- `Product Contents`
- `Product Content Line`
- `Product Content Type`
- `Product Content Inclusion Policy`
- `TCGplayer Market Observation Request`
- `TCGplayer Market Observation Batch`

This glossary focuses on catalog truth and identity. Browsing, filtering, and listing aggregation belong to other bounded contexts such as Discovery and Marketplace.

## Operator Session

A TCGplayer Operator Session is the pairing status Admin shows for the TCGplayer Operator Extension: whether an Operator Session Push Grant is active, with its created, last-used and idle-expiry times. It holds no cookie, browser session, username/password or other TCGplayer credential; Catalog never stores or uses one, never contacts TCGplayer servers, and reports server credential custody as unavailable.

### Operator Session Push Grant

An Operator Session Push Grant is an opaque bearer pairing grant that a platform administrator with `catalog.manage`, authenticated within the last ten minutes, mints in Admin for the TCGplayer Operator Extension. It carries no provider credential. Catalog shows it once and stores only its hash. Mint requires the live Identity Membership aggregate, not the projected actor role, and replaces the previous active grant. The grant authorizes only the extension's current-request reads, observation uploads and unpairing; it grants no Admin access. Every observation route rechecks the grant creator's live active Identity Membership, user and account before reading the observation body; a missing, demoted, suspended or closed authority commits `authority-lost` revocation and fails closed, while an unavailable authority returns a retryable error and leaves the grant active. Each successful authorization renews the grant's 30-day idle expiry using database time; expired or revoked grants cannot revive. Unpairing is checked against the stored hash alone and revokes only that grant. Disconnect in Admin revokes every active grant. Neither proves that TCGplayer accepted anything, and neither logs out the browser or provider.

## Core Model

### Market Observation Upload

A Market Observation Upload is one grant-authorized, chunked TCGplayer market
observation batch in Catalog. Pricing selects the current request through a
host port. Catalog records ordered ASCII parts and admits a batch only after
C0 assembly, digest, byte-count and endpoint-time validation. Admission records
the grant creator and database time; it neither fetches provider data nor
creates a Catalog market projection.

### TCGplayer Operator Extension

The TCGplayer Operator Extension holds one Operator Session Push Grant per
environment in Todd's operator browser. It never reads, stores or forwards a
TCGplayer session, cookie or credential. It is separate from the seller
connector. Pairing is per environment; unpairing revokes the grant, not the
browser/provider session. The popup cannot read stored grants or cookies. Its
Run now control wakes the same service-worker poll as the scheduled alarm; it
does not choose or approve the work. The separate SetNames probe is diagnostic.
When its last check for work failed, or its last piece of work broke or Catalog
did not record the answer, the extension shows that per environment as one of a
few fixed reasons and a time, until the next check or recorded answer succeeds.
It keeps no error text.

- `Catalog observation request` is a durable, grant-bound offer for one
  browser-only Scope Sync child: either refresh SetNames for a product line or
  collect sealed products for one mapped set. The child waits without a server
  provider claim, and no Catalog server contacts TCGplayer.
- `Sealed completion receipt` records the verified manifest for one sealed
  request. Every numbered part must match its digest and set; even a zero-part
  answer must explicitly confirm a verified empty collection. Replaying an
  accepted receipt does not repeat observations, candidates or events.

- `Admin pair handoff` is the primary pairing path: after a successful mint,
  the Admin TCGplayer provider page sends the grant once to the extension
  without displaying it. The extension takes the environment from the Admin
  origin, which is the trust principal, not proof of a mint. `paired` means the
  grant was committed to local storage only. Otherwise Admin shows the grant as
  not confirmed for popup paste, which is not proof of non-receipt. The grant
  is never recorded.

- `Provider-send quota` is an installed, durable maximum of admitted application HTTP attempts for a supervised staging window. Retries, redirects and uncertain sends retain their debits; unused quota is not transferable or refillable.
- `Enforced admission maximum` is a policy reservation enforced before sending, not a measured provider inventory or page-count estimate. Ordinal 18 may use its installed 256-attempt maximum while its estimate remains unavailable.

The catalog is composed of four primary concepts:

- `Catalog Item` — the canonical parent definition of a thing
- `Dimension` — a category of variation used to distinguish Products
- `Option` — a specific selectable value of a Dimension
- `Product` — a valid sellable combination of selected Options under a Catalog Item

`Option Matching` is a Dimension's statement of how a want for one of its Options is satisfied. `exact` accepts only that Option. `or-better` also accepts every Option ordered before it, so an or-better Dimension lists its Options best first and requires an `ordered` or `numeric` value kind. A Product is always one exact Option; Option Matching describes what satisfies a want, and it never changes `product_id`.

`Option Applicability` is an Option's statement of when it can be selected: for each Dimension it names, the selection must hold one of the listed Options. An Option with no applicability always applies. It lets one Dimension hold a scale whose values depend on another Dimension, such as a Grade that only some grading companies award. A Blueprint's Dimension rule decides whether the Dimension is in play and which of its Options that Blueprint allows; Option Applicability narrows the Options further by what else is selected, for every Blueprint that uses the Dimension.

## Authoring Model

**Blueprint MCP actions.** Operators inspect Blueprints through `catalog.list-blueprints` and `catalog.get-blueprint`.
`catalog.create-blueprint`, `catalog.revise-blueprint`, `catalog.attach-component`,
`catalog.detach-component`, `catalog.set-blueprint-fields`, `catalog.set-blueprint-dimensions`,
and `catalog.set-blueprint-product-resolution-rules` author the same Blueprint aggregate as Admin.
`catalog.publish-blueprint`, `catalog.deprecate-blueprint`, and `catalog.archive-blueprint`
retain its lifecycle rules. `catalog.preview-bulk-blueprint-lifecycle` inspects an explicit or
filtered selection; `catalog.confirm-bulk-blueprint-lifecycle` queues the existing authoring job.
`catalog.get-authoring-job` returns its current snapshot, not an event stream.
All require live operator authority; writes require title-bound confirmation and platform idempotency.

The current implementation also uses four supporting authoring concepts:

- `Blueprint` — the structural definition that determines applicable Fields, applicable Dimensions, and canonical Dimension order for Product resolution
- `Field` — a descriptive attribute definition for Catalog Items that does not create Product variation
- `Component` — a reusable bundle of Field and Dimension rules used to compose Blueprints
- `Category` — a consumer-facing grouping for browsing and merchandising that does not affect Product identity
- `Source Observation` — a provider-sourced candidate record reviewed before it becomes Catalog truth
- `Observation Pack` — a governed, versioned replay corpus of redacted sampled provider transport envelopes and source image bytes for one provider unit and one set, wrapped in a sampled-provider fixture record; distinct from fixture evidence used by provider-profile contract tests
- `Catalog Sync Scope` — a provider-neutral Catalog sync intent, such as Pokemon TCG / English / Expansion, resolved before provider pulls create Source Observations
- `Catalog Scope Record` — a canonical Catalog-owned sync identity row derived from a Reference Record for a product line, series, Pokemon Expansion, or set-style product-domain scope
- `Provider Scope Observation` — hash-deduped evidence that one provider unit currently exposes a product-line, series, expansion, set, or language option in provider vocabulary
- `Provider Scope Mapping` — a reviewed mapping from provider vocabulary, such as a product-line/category id, set id, or set name, to one Catalog Scope Record
- `Scope Coverage` — the read model answer showing which provider units can cover a Catalog Scope Record and which mappings or provider capabilities are missing
- `Scope Sync` — the workflow that starts from a Catalog Scope Record, applies approved Provider Scope Mappings, and then plans provider pulls
- `Scope Sync Batch` — a durable, bounded Catalog workflow that previews and executes Scope Sync across explicit or server-resolved matching Catalog Scope Records while preserving per-scope planning, provider budgets, stale-evidence checks, and settled work
- `Count quote` — an expiring, fingerprinted display of selected sets, missing Scrydex card/sealed counts, per-kind credits, reuse and a server-bounded cap. Approval authorizes counts, not a Scope Sync Batch.
- `Count spend` — append-only credits debited before a possible count request, with its retained result or uncertainty. Separate from account usage and batch reservations; uncertainty never refunds or re-arms a query.
- `Whole-quote admission` — the opt-in, staging-only acquisition of a Count quote that buys all of its approved credits or none: under the account headroom lock, current net headroom must cover the whole quote before any debit or send, and each quote admits one execution.
- `Quote allocation` — the capacity a whole-quote admission holds for its quote. It is not Count spend or a batch reservation: each claim converts one credit of it into a debit, ordinary claims and new batch reservations cannot take it, and terminal end or quote expiry releases only credits never converted.
- `periodReserve` — the host dispatch-log reserve a staging non-capture count acquisition carries: its `runId` (the caller's host dispatch id), the Scrydex billing period it was observed for and the cross-path credits not yet in retained usage. Staging admits the acquisition's whole-quote P, or its up-front P and then each ordinary claim at P = 1, under the account headroom lock only while `consumed + U + P <= 50,000`; an absent, invalid, stale or mismatched reserve is unknown U and refuses `usage-period-cap` with zero sends. Outside staging a reserve refuses.
- `periodAuthority` — the closed in-process input that tells staging `acquireCounts` who governs the billing-period cap: `reserve` (a `periodReserve`) or `capture-run`, which only count capture builds from its active run and which is honored only inside that run's bound acquisition request. HTTP and MCP bodies cannot express it; a staging acquisition with neither refuses.
- `page-1-count` — validated total, observed page size and page-1 length retained on count spend without option items or any claim of all-page completion.
- `Possible-send debit` — a staging count-capture slot durably committed under one lock before a bound Scrydex transport call, within fixed per-phase caps. A failed, redirected or uncertain send keeps its debit and stops the run. Capture-only: it is neither count spend nor a send-window debit.
- `Capture run` — the one staging count capture a real platform-admin session owns, admitted from a validated host authority envelope that one host dispatch can admit only once. At most one is active across replicas; its identity is derived from the session, never supplied by a client, and its phases advance strictly in order and never re-arm. Capture-only.
- `Pre-spend notice` — the first of a Capture run's two notices, derived from its recorded baseline, the declared host authority and the fixed caps. This initial notice is durably recorded once and read back before any phase that can send; the second is the Final pre-spend notice before acquisition. Capture-only.
- `Final pre-spend notice` — the second notice of a Capture run, derived from its retained, read-back final Count quote. It binds the quote ID and fingerprint, authority and membership fingerprints, quote expiry, usage age, P (planned missing-kind credits), planned cards/sealed kinds, server cap = P, reused sources, remaining preview/pre-confirm/total caps, the declared host, and count debits kept separate from batch reservation. It is recorded once and read back before the single acquisition; a changed quote, authority, membership or expiry stops the run without re-quoting. Capture-only.
- `Capture freeze` — the seal of a Capture run, reachable from any admitted state and only for the run's own dispatch. The server's clock fixes `frozenAt` once, records the sealing runner and acknowledges the run ID and `frozenAt`; it collects, reads and assembles nothing, and refuses a deployment collection. A frozen run refuses every later action except one Capture completion of that exact run. Capture-only.
- `Capture completion` — the one terminal step of a frozen Capture run: the sealing runner's deployment collection, gathered once its clock reached the acknowledged `frozenAt`, is appended to that exact run within its lifetime. It reads only bounded local state, with no provider I/O, to compare effects against the baseline and retains the run's one closed `scope-sync-count-lifecycle` receipt (or stop receipt). It never moves `frozenAt`, reopens the run or replaces a receipt; a sealed run left without one stays visibly non-conforming. Capture-only.
- `pre-confirm-planner-read` — the capture label for one Scope Sync Batch planner read that resolves the plan and applies the same confirmation check as confirm, returning the compared and current fingerprints, eligibility and refusal code. It holds no batch store, reservation, worker or enqueue capability; it is never a confirm and never a renamed preview.
- `Count-source winner` — the count source a reader selected for one query in one observed planner read, with the reader's own read time. Every selected Scrydex unit's consumed source must match exactly one winner of that same read by query and source fingerprint; any other winner stops the read.
- `Provider Participation Preview` — a unit-aware pre-sync answer showing which provider units can participate in a Catalog Sync Scope, which are required or optional, why they are eligible or blocked, and which child Source Observation execution scope each selected unit would use
- `Product Asset Set` — the Catalog-owned normalized set of WebP image variants derived from one source image for a Catalog Item or Source Observation
- `Asset Variant` — one generated WebP file in a Product Asset Set, identified by role, pixel dimensions, device-pixel-ratio target, storage key, byte size, and public URL
- `Source Asset` — the highest-quality imported image retained for provenance and future variant regeneration
- `Reference Type` — a reusable kind of rich descriptive value, such as Expansion, Set, Series, or Product Line
- `Reference Record` — one rich reusable value under a Reference Type, such as Ascended Heroes under Expansion or Time Spiral under Set
- `Display Template` — a reusable rule that resolves Catalog Item title and subtitle copy from Fields, Reference Records, Categories, Blueprints, or item-specific overrides
- `Resolved Display Identity` — the Catalog-owned item-level title/subtitle fact produced from Display Templates and fallback metadata for downstream consumption
- `External Catalog Item Reference` — a provider-scoped product identifier mapped to one Catalog Item
- `External Product Reference` — a provider-scoped SKU or sellable identifier mapped to one Catalog Item plus selected Options for Product resolution
- `Provider Integration Profile` — Catalog-owned configuration that defines how one provider's observations, lookup scopes, normalized facts, Catalog mappings, external references, and ambiguity rules are interpreted
- `Catalog Item Image Fallback` — the configured fallback image for a Catalog Item, including whether it is permanent item imagery or loading-only presentation imagery
- `Product Measure Profile` — a reusable Catalog-owned physical measurement rule for Products that share size, weight, stack behavior, and physical flags
- `Physical Flag` — a physical property of a Product declared on its Product Measure Profile and carried on its Resolved Product Measure: `rigid`, `bendable`, `metal`, `jumbo`, or `irregular`
- `Profile move` — a change to one Product Measure Profile after which another profile sizes Products of an active item; refused unless the command accepts the other profile
- `Resolved Product Measure` — the per-Product measurement snapshot published for downstream shipping quote and fulfillment use
- `Product Measure Publication` — the complete resolved measure set for one Catalog Item, applied as one replacement
- `Publication Part` — a contiguous, zero-based portion of a Product Measure Publication, staged until completion
- `completion revision` — the stream version of the completion event for a Product Measure Publication
- `Product Contents` — the Catalog-owned relationship describing what one configured Product contains
- `Product Content Line` — one contained Catalog Item or Product selection inside Product Contents
- `Product Content Type` — configured Catalog data that names and orders the meaning of a Product Content Line
- `Product Content Inclusion Policy` — configured Catalog data that describes exact, variable, random, optional, choice-based, or other inclusion semantics

These are Catalog concepts, not compatibility aliases. They support authoring catalog truth while `Catalog Item`, `Dimension`, `Option`, and `Product` define catalog identity.

## Product Measure Publication

A Product Measure Publication is Catalog's complete resolved Product measure set for one Catalog Item. A legacy resolved event publishes the set directly; multipart publication records Publication Parts followed by completion. Consumers stage parts and replace their prior complete set only after verifying every part, the Product count and the canonical SHA-256 digest. The digest detects assembly errors, not authentication.

## Publication Part

A Publication Part carries the Catalog Item identity, a zero-based part index and Product measure snapshots. For completion at stream version V with k parts, the parts occupy precisely V-k through V-1 on the same Catalog Product Measures stream. Parts alone never change serving state.

## completion revision

The completion revision is the stream version of the Product Measure Publication completion event. It identifies the complete replacement, not an individual Publication Part.

## Rich Reference Model

Use a `Reference Record` when a field value needs its own durable identity, attributes, or relationships. For example, a Pokemon TCG Expansion or Magic: The Gathering Set is not just text on every card. It can be a Reference Record with card count, release date, abbreviation or set code, source ID, and a relationship to a Series or Product Line Reference Record.

Reference Record relationships may form a hierarchy. For example, an Expansion can point to a Series, the Series can point to a TCG/Product Line, and the TCG/Product Line can point to a Manufacturer. Catalog Items should select the most specific applicable Reference Record and inherit broader reusable facts through that hierarchy.

Reference Records enrich Catalog Item information. They do not create Product variation and do not affect Product identity unless a Blueprint separately models variation through Dimensions and Options.

## Scope Registry Model

A `Catalog Scope Record` is the canonical sync-facing projection of a Reference Record. Product-line, Series, Expansion, and Set Reference Records can become scope records for `pokemon`, `magic`, `yugioh`, `one-piece`, and `lorcana`. Pokemon uses `expansion` for leaf scope records; Magic, Yu-Gi-Oh!, One Piece, and Lorcana use `set`.

Expansion and set scope records carry canonical `release-date`, `official-set-code`, and `language-editions` attributes. Provider ids, provider category ids, provider set names, and provider-local aliases are not the Scope Record identity. They belong to Provider Scope Mapping.

`Scope Coverage` and `Scope Sync` are follow-on read/workflow concepts. They must consume Catalog Scope Records and reviewed Provider Scope Mappings instead of rebuilding scope identity from provider hints.

## Provider Scope Mapping

A `Provider Scope Mapping` is a reviewed, Catalog-owned mapping from provider vocabulary — a product-line or category id, set id, or set name — to exactly one Catalog Scope Record. Mappings carry review status and provenance; Scope Sync consumes only approved mappings and never rebuilds scope identity from provider hints.

## Scope Sync Batch

A `Scope Sync Batch` is Catalog-owned orchestration over existing Scope Sync Runs. Its preview resolves active Catalog Scope Records, accepted or auto-accepted Provider Scope Mappings, active production-capable Provider Integration Profile units, rollout and credential readiness, provider transport authority, and request or credit evidence. Confirmation re-resolves that evidence and fails closed when its plan fingerprint changes.

The batch advances a bounded number of scope units per leased worker turn. It never fans out the complete catalog in one request and never creates a provider-specific execution shortcut. Completed units remain completed through cancel, resume, and failed-unit retry; an unchanged settled fingerprint is a fast no-op. An operator can choose to import again, which asks every selected provider for a set that is already imported.

## Scope Sync Count Lifecycle Receipt

A `scope-sync-count-lifecycle` receipt is the closed, support-safe staging artifact of one combined count-lifecycle capture for #9424 AC5 and #9431 AC7: the host authority envelope it ran under, the approved page-1 count acquisitions, the card and sealed count sources each preview and pre-confirm planner read consumed, every possible provider send, and the zero-effects comparison. It classifies itself `CONFORMING` only when every claim holds, otherwise `INCOMPLETE` for missing evidence or `FAILED` for contradicted evidence, separately per acceptance criterion; a complete-cache source never satisfies a page-1 claim. Validating it proves shape and causal consistency only; the live deployment, pods, review and spend authority are bound by the host verifier. Contract: `features/scope-sync-batches/domain/count-lifecycle-receipt.ts`.

## Scrydex Coordinate Preview Receipt

A `scrydex-coordinate-preview/v1` receipt is the closed, support-safe staging artifact of the `scrydex-coordinate-preview` journey scope: one signed-in Admin session makes one ordinary two-ID Scope Sync Batch preview over one active One Piece and one active Lorcana `set` Scope Record and joins it to exactly five rows, one per participating Scrydex unit (One Piece set, card and sealed; Lorcana set and card). Each row carries the accepted mapping's id, version and review status, its coordinates, the coordinate the shipped planner reads from them (`setId` before `setName`), that coordinate's membership in the unit's cache-only option row, and the preview's plan fingerprint and sample entries for that mapping and profile. The coordinates are the Admin-recorded `setId` and `setName` on the accepted Provider Scope Mapping; there is no separate Admin set identity. The deployment generation read before sign-in must equal the one read after capture and name the runner's reviewed head. Only a Scrydex `scope-planning-blocked` blocker on a selected Scope Record, or on none, blocks; every other preview blocker, estimate-unavailable included, is kept verbatim. `requests.signIn` counts every allowed sign-in-phase request, the isolation document included, and `requests.forbidden` counts every refused request. The isolation document is the same-origin path `/__scrydex-coordinate-preview-isolation`, loaded as a sign-in navigation and fulfilled with a constant script-free page so no Admin app code issues requests during capture; anywhere else the fence treats that path like any other request. The receipt is `complete` only with zero reasons; any other receipt is `governed-unknown`, a diagnostic that never promotes. Contract: `features/scope-sync-batches/domain/scrydex-coordinate-preview.ts`.

## Held-Set Export

A `Held-Set Export` is a seller's TCGplayer Live CSV used by a Catalog operator to select Scope Sync Batch scope. Catalog reads only the exact `Product Line` and `Set Name` columns, resolves their distinct normalized pairs through TCGplayer single-card units and accepted Provider Scope Mappings, and discards the upload after the read-only response.

## Production Catalog Completion Report

A `Production Catalog Completion Report` is the versioned, Catalog-owned contract and verifier that decides whether a production Catalog synchronization is complete, reconciled, and convergent. It reconciles a frozen Scope Sync Batch completion manifest against a launch cutoff: eligible Catalog Scope Records and accepted Provider Scope Mappings, expected versus planned provider units, per-unit terminal state after the cutoff, Source Observation and merge-candidate dispositions, promotion outcomes, intended launch Catalog Item counts, approved asset-processing failures, and credited-provider usage. Completeness is derived from the manifest and never inferred from a hardcoded provider list.

Every scope or provider unit excluded from required coverage carries one stable reason — `ineligible`, `validation-only`, `comparison-only`, `unapproved`, `retired`, `rollout-blocked`, `provider-unavailable`, `mapping-missing`, or `operator-deferred`. Missing mappings, never-synced or stale or failed units, unresolved merge conflicts, duplicate-prevention blocks, blocked promotions, and unexplained exclusions are launch blockers. Repeat-run reconciliation compares a re-execution against the accepted manifest and fails on duplicate Catalog truth, a changed plan fingerprint, or unexpected new work. The retained ops verifier emits support-safe JSON plus a human summary and exits nonzero for any launch blocker.

`Provider Agreement` is the database-mode report aggregate of current merge-candidate observations by product domain and matcher fact key. Each candidate and field contributes exactly one of `agreed`, `single-source`, `mismatch`, `absent`, or `intra-provider-conflict`; mismatch pairs count unordered provider pairs once. Identity fallback values are omitted from agreement evidence, and only current candidate membership is observed.

## Provider Scope Observation

A `Provider Scope Observation` records the provider, ingestion unit, scope kind, external id, label, parent coordinates, language, provider metadata, and deterministic hash returned by an option sync. Observations are provider evidence, not canonical Scope Records. The matcher may auto-accept a unique exact canonical match, propose ambiguous mappings, or create one reviewable canonical Scope Record proposal for unmatched evidence. Accepted, rejected, and revoked mapping dispositions survive later observation refreshes.

## Usage Snapshot

A `Usage Snapshot` is a provider adapter's cached, redacted observation of a provider account's credit usage: credit state, total, remaining, and used credits, the observed-at time of the last successful read, the latest attempt state, and the provider lag category. It never carries credentials, account identifiers, endpoint URLs, pricing, or raw provider responses, and an unreported value stays null rather than zero. For Scrydex the total is consumed plus remaining credits for the current billing period and is unreported once overage credits are consumed. Health reads share one snapshot per adapter and freshness window; import planning reads usage live. The Admin usage budget derives `fresh`, `stale`, `unavailable`, or `never-observed` from the snapshot's observed age, withholds balances older than the provider's unavailable window, and projects `null` for providers that do not report usage.

## Alias Model

A `Catalog Alias` is reviewable item-level evidence that a piece of text refers to a Catalog Item: an official equivalent in another language or market, a translation, a provider-localized name, a species name, a romanization, or a generated translation. Translation is one kind of alias, not the whole model.

`Catalog Alias` is a distinct concept from the two provider-configuration synonym terms below. A Catalog Alias is reviewable evidence with a type, a confidence, and a review status; the synonym terms are deterministic provider configuration. See [Catalog Alias Vocabulary And Ownership ADR](./docs/catalog-alias-vocabulary-adr.md) for ownership, the auto-accept boundary, revocation semantics, edge cases, and the milestone delivery map.

Alias concepts:

- `Catalog Alias` — an accepted, published fact that a piece of text refers to one or more Catalog Items, carrying its `Alias Type`, `Alias Confidence`, language, and source.
- `Alias Candidate` — a proposed alias awaiting or undergoing review. It becomes a `Catalog Alias` only when its `Alias Review Status` reaches `accepted` or `auto-accepted`.
- `Alias Type` — the kind of equivalence the alias asserts. Initial set: `official-equivalent`, `provider-localized-name`, `species-name`, `literal-translation`, `romanization`, `generated-translation`, `set-equivalent`, `series-equivalent`. `set-equivalent` and `series-equivalent` operate at the Reference Record level; the rest operate at the Catalog Item level.
- `Alias Confidence` — how trustworthy the alias is, independent of type. Initial set: `exact`, `high`, `candidate`, `generated`, `manual`.
- `Alias Review Status` — the alias lifecycle. Initial set: `pending`, `accepted`, `rejected`, `auto-accepted`, `revoked`. `rejected` was never trusted; `revoked` was previously trusted and is being withdrawn, which triggers downstream removal.

Provider-configuration synonym terms (distinct from `Catalog Alias`, renamed to free the word `alias`):

- `Provider Option Query Key Synonym` — an alternate key that resolves to the same provider option query, expressed in code as `CatalogProviderOptionQuery.queryKeySynonyms`. For example, the query keyed `"languages"` also answers to `"language"`. These are deterministic key synonyms, not aliases.
- `Provider Option Value Synonym` — a mapping of provider value text to a canonical option key, expressed in code as `CatalogProviderSelectedOptionValueSynonym` within `valueSynonyms`. For example, the provider values `"Holo"` and `"Foil"` both map to the `"holofoil"` option key. These are deterministic value synonyms, not aliases.

Cardinality: one alias text may map to many Catalog Items (species names, alt arts, regional variants) and one Catalog Item may carry many aliases across languages, providers, and types. Catalog publishes the cardinality signal so Discovery can down-weight broad aliases and dedupe by `catalog_item_id`; a broad alias never floods or outranks a precise item match, and an alias never replaces the Resolved Display Identity as the primary label.

Ownership: Catalog owns alias facts, review, confidence, revocation, and the auto-accept boundary. Discovery consumes published alias facts into its search projection and never re-derives them from provider data. This follows the Resolved Display Identity boundary.

## Product Resolution Model

The current implementation resolves valid Product combinations through blueprint-driven rules. Catalog remains the owner of Product identity and selection validity; downstream contexts consume resolved Product data instead of deciding whether option combinations are valid.

Product identity is the tuple `(catalogItemId, selectedOptions)`. A Product is not an independently persisted aggregate and does not have a minted first-class `ProductId`.

### Product Key

`ProductKey` is the deterministic scalar derived from a Product's `catalogItemId` and normalized `selectedOptions`. It is a display and selection lookup key, not standalone Product identity. Existing API, storage, and append-only event payloads retain the field name `productId`; at the type level that field carries `ProductKey` so its derived role is explicit without renaming historical wire data.

## Relationships

- A `Catalog Item` may have one or more Products.
- A `Product` belongs to exactly one Catalog Item.
- A `Product` is defined by its selected Options.
- A `Dimension` may apply across many Catalog Items.
- An `Option` belongs to exactly one Dimension.
- A `Blueprint` defines the Fields and Dimensions that apply to a Catalog Item.
- A `Field` describes a Catalog Item without changing Product identity.
- A `Component` contributes reusable Field and Dimension rules to Blueprints.
- A `Category` organizes Catalog Items without changing Product identity.
- A `Source Observation` may be promoted into a Catalog Item after review.
- A `Catalog Sync Scope` may plan one or more provider-unit Source Observation pulls.
- A `Scope Sync Batch` contains one durable unit per selected Catalog Scope Record and composes one existing Scope Sync Run per unit.
- A `Catalog Scope Record` belongs to one product domain and points at one Reference Record.
- A `Provider Scope Mapping` points provider vocabulary at one Catalog Scope Record.
- A `Provider Participation Preview` belongs to one Catalog Sync Scope and resolves selected providers into child `SourceObservationIntegrationJobScope` values.
- A `Product Asset Set` belongs to the Source Observation or Catalog Item it describes.
- An `Asset Variant` belongs to exactly one Product Asset Set.
- A `Reference Type` groups Reference Records by natural kind.
- A `Reference Record` may be selected as a Field value on many Catalog Items.
- A `Reference Record` may relate to other Reference Records.
- A `Display Template` may target one Catalog Item, Reference Record, Category, Blueprint, or all Catalog Items.
- A `Resolved Display Identity` belongs to one Catalog Item and one resolved language.
- An `External Catalog Item Reference` belongs to one Catalog Item and does not carry selected Options.
- An `External Product Reference` belongs to one Catalog Item and carries the selected Options needed to resolve the mapped Product.
- A `Catalog Item Image Fallback` belongs to one Catalog Item and may point at a shared Catalog-owned asset used by many items.
- A `Product Measure Profile` may apply to many Products through Blueprint, Category, and selected Option rules.
- A `Resolved Product Measure` belongs to exactly one Product.
- Product Contents belongs to one container Catalog Item or Product selection and contains zero or more Product Content Lines.
- A Product Content Line may point at a contained Catalog Item, a contained Product selection, or unresolved provider evidence awaiting Catalog review.

## Identity and IDs

These are the canonical snake_case column names in Catalog SQL schemas and durable wire read-model rows. TypeScript, JSON API bodies, MCP arguments, and event payloads use the camelCase form of the same identifiers instead (`catalogItemId`, `productId`, `dimensionId`, and so on) — see [Identifier Conventions](../../docs/architecture/identifier-conventions.md) for the full camelCase-vs-snake_case scope rule.

- `catalog_item_id`
- `product_id`
- `dimension_id`
- `option_id`
- `reference_type_id`
- `reference_record_id`
- `scope_record_id`

## Natural-Key Normalization

Natural keys are normalized once at Source Observation ingest before they are persisted or used for Catalog identity and duplicate prevention. Existing stored external keys remain append-only history; this contract governs new observations and replayed mapping output.

| Field | Normal form | Scope |
| --- | --- | --- |
| `setCode` | Trimmed lowercase | Set codes are case-insensitive, including Magic `TSP` → `tsp`. |
| `cardNumber` | Trimmed; numeric-only values use their unpadded form | `0136` → `136`; alphanumeric or composite game-significant numbers retain their formatting. |
| `collectorNumber` | Trimmed; numeric-only values use their unpadded form | `0136` → `136`; alphanumeric or composite game-significant numbers retain their formatting. |
| `languageCode` | Canonical BCP-47 language tag | Uses the shared locale contract, such as `EN-us` → `en-US`. |
| `providerKey` | Trimmed lowercase | Provider identity is case-insensitive. |
| `externalKey` | Trimmed and otherwise preserved exactly as provider-issued | External identifiers are provider-owned and may be case/format significant. |

### Promotion Reference Canonical Form

Promotion discovery compares references by a canonical form `C(s)` that is
ECMAScript `s.trim().toLowerCase()`: Unicode default lowercase with the
language-independent special cases (dotted I expansion, final sigma), no case
folding, no normalization and no locale. It never rewrites stored keys; Catalog
Item references already store `C(value)` and Source Observation references keep
their case, so `C` is applied at the access path.

| Public term | Meaning |
| --- | --- |
| `catalog_promotion_reference_text_v1(text)` | Immutable Catalog SQL function computing `C` byte-for-byte with the supported Node runtime from pinned Unicode 17.0 casing data. A casing-data change is a new version with new function and index names. |
| `catalog_promotion_reference_pairs_v1(jsonb)` | Immutable Catalog SQL function mapping a Source Observation `normalized` header to `{ externalCatalogItemReferences, externalProductReferences }` arrays of canonical `{ providerKey, externalKey }` pairs. It keeps level and pairing and never flattens or lowercases serialized JSON. |

The dormant access paths these functions back are described in
`bounded-contexts/catalog/docs/catalog-scope-sync-merge-candidate-handoff.md`
under Promotion Reference Access Paths.

The promotion command planner and duplicate-prevention resolver use the same `languageCode:externalKey` composition after this normalization. Natural-key normalization does not rewrite historical event or reference keys.

Notes:

- `product_id` carries the derived `ProductKey` for a catalog-defined Product selection, not a first-class Product identifier, listing, inventory item, or physical item.
- Canonical Product identity is `(catalog_item_id, selected_options)`.
- Avoid formal `item_id` because it is ambiguous.

## Modeling Rules

- A Product must reference exactly one `catalog_item_id`.
- A Product is defined by a valid set of selected Options.
- Options must belong to their respective Dimension.
- A Catalog Item cannot be sold without a Product.
- A reference-shaped Field value must point at one Catalog-owned Reference Record.
- A Reference Record enriches item information but does not change `product_id`.
- A Display Template changes display copy only. It never changes `catalog_item_id`, `product_id`, selected Options, or product-resolution validity.
- Resolved Display Identity is the published Catalog Item display copy fact. Downstream contexts consume it instead of importing or interpreting Display Templates.
- An External Catalog Item Reference must be scoped by provider and must map only to Catalog Item identity.
- An External Product Reference must be scoped by provider and must map to selected Options that are valid for the Catalog Item's active Product schema.
- A Catalog Item Image Fallback never changes `product_id`; it only describes fallback imagery for item presentation.
- Product weight, dimensions, physical flags, and stack behavior are Catalog-owned product facts.
- A Physical Flag names a physical property, never a product kind. A raw single is `bendable`, a slab or a boxed sealed product is `rigid`, and a booster pack declares none.
- Measures published while product kinds were Physical Flags may still carry `raw-card`, `slab`, or `sealed`. Those values stay readable in stored publications and are never authored.
- Shipping price, letter eligibility, and carrier service selection are not Catalog facts; downstream contexts derive them from Resolved Product Measures and their own policies.

- Product Contents command inputs use `catalog_item_id` plus `selected_options`; `product_id` is derived in validation, projections, or read models.
- Product-line-specific content meanings belong in Product Content Type and Inclusion Policy configuration, not Catalog domain enums.
- Product Contents must not create cycles in the accepted resolved graph.

## SQL and Storage Field Guidance

This section names SQL columns and durable wire read-model row fields — not JSON API, command, or event payload fields. See [Identifier Conventions](../../docs/architecture/identifier-conventions.md): APIs, commands, and events use the camelCase form of every name below (`catalogItemId`, `productId`, `dimensionId`, `selectedOptions`, and so on).

Preferred SQL/storage field names:

- `catalog_item_id`
- `product_id`
- `dimension_id`
- `option_id`
- `selected_options`
- `product_schema`
- `product_summary`
- `reference_type_id`
- `reference_record_id`
- `scope_record_id`
- `display_template_id`
- `display_identity_hash`
- `provider_key`
- `external_key`
- `product_content_type_id`
- `product_content_inclusion_policy_id`

Avoid:

- `item_id`
- `entry_id`
- `catalog_version_key`
- `version_selection`
- `version_schema`
- `version_summary`

Canonical selection shape (camelCase, as sent/received over the API and stored in commands/events):

```json
[
  {
    "dimensionId": "dim_form",
    "optionId": "opt_graded"
  }
]
```

## Copy Guidance

### API and Technical Documentation

Use formal terms:

- Catalog Item
- Dimension
- Option
- Product
- Blueprint
- Field
- Component
- Category
- Reference Type
- Reference Record

### Internal Tools

Prefer the formal terms unless a simpler label is clearly better for usability.

### UI Copy

- `Item` may be used as shorthand for Catalog Item where it is unambiguous.
- `Options` may be used for selection flows.
- The UI does not need to expose the entire formal model if simpler wording is clearer.

## Boundary

Catalog defines:

- the canonical structure of Catalog Items
- the resolved set of valid Products
- the relationship between Dimensions, Options, and Products
- the authoring relationship between Blueprints, Fields, Components, Categories, Reference Records, and Catalog Items
- the template hierarchy used to resolve product-facing Catalog Item title and subtitle copy
- the resolved item-level display identity fact published for downstream title and subtitle updates
- external product references that map provider identifiers to Catalog Item and Product selection truth
- external catalog item references that map provider product identifiers to Catalog Item truth
- the review and promotion policy for provider Source Observations
- semantic Catalog Sync Scopes and provider participation previews before Source Observation provider jobs run
- Catalog Scope Records that canonicalize sync identity before provider-specific mappings are applied
- the normalized product imagery contract published as Product Asset Sets
- reusable Product Measure Profiles and Resolved Product Measures
- Product Contents and the resolved product-to-product containment fact

Catalog does not define:

- listing aggregation
- multi-select filtering
- faceted search behavior
- shipping quote policy
- package execution
- Discovery ranking, filtering, or presentation of Product Contents

Catalog sync decision vocabulary:

- `scrydex-option-refresh/v1` is the bounded hosted staging receipt for exactly five Scrydex `sets` option-cache force reads. A complete receipt proves five live/bypass responses; refused or stopped runs are diagnostic only and never imply zero spend.

- `split` means one provider-sourced candidate should become more than one Catalog candidate.
- `update` means an approved candidate refreshes existing Catalog Item/Product facts through Catalog commands.
- `delete` means a candidate is rejected, ignored, or withdrawn from the merged candidate set. It is not canonical Catalog Item/Product removal.

Catalog Merge Candidate approval is not application:

- `promoted` (candidate status and the `catalog.merge-candidate.promoted` event) means the candidate was approved for Catalog promotion. It never claims a Catalog Item was written.
- `promotion-planned` (`catalog.merge-candidate.promotion-planned`) is the candidate-owned, immutable application plan bound to one approval before any Catalog Item command: initiating job and work unit, target Catalog Item, actual mode, target baseline, resolved profile versions, mapping, reference and asset inputs, exact ordered commands and the validated plan fingerprint. A resumed application replays it; it is never regenerated or retargeted.
- `promotion-applied` (`catalog.merge-candidate.promotion-applied`) records that the bound plan's commands are proven complete on the target stream. It is appended once per approval.
- `superseded` (`catalog.merge-candidate.superseded`) records that a repeat import re-keyed every Source Observation of an unreviewed candidate into other candidates. The candidate releases its members, names its successors and stays `stale`, so it is not a review decision; a later import that regenerates its identity refreshes it. Reviewed candidates are never superseded.
- `appliedMode` is the action a completed application actually took: `create`, `refresh` (including a create intent redirected to a retained Catalog Item) or `link-existing`. It is not the reviewed `promotionIntent`.
- `appliedCatalogItemId` is the Catalog Item a completed application wrote. A scope job result's `catalogItemId` stays the historical matched target, never application evidence.
- `promotionApplicationVersion` is the persisted scope promotion job discriminator: `1` for jobs whose `promoted` outcomes are completed applications; absent for retained jobs whose `promoted` outcomes recorded approval only.

Owning contracts: `bounded-contexts/catalog/features/source-observations/domain/catalog-merge-candidate.ts` and `bounded-contexts/catalog/features/source-observations/api/source-observation-runtime-contracts.ts`; lifecycle, rollout and rollback in `bounded-contexts/catalog/docs/catalog-scope-sync-merge-candidate-handoff.md`.

## One-Line Summary

A Catalog Item defines the thing, Dimensions define axes of variation, Options define selectable values, and a Product is a valid sellable combination of selected Options under the Catalog Item; Blueprints, Fields, Components, Categories, Reference Types, Reference Records, Display Templates, Resolved Display Identity, Product Measure Profiles, Product Contents, and Catalog Sync Scopes support authoring, enriching, organizing, naming, measuring, relating, and syncing that truth.
