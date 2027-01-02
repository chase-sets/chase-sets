# Provider Integration Profiles

Catalog provider integrations own the Catalog structure required to ingest and promote provider facts.

## Purpose

A provider integration profile is Catalog-owned setup for a product line or provider. It can create or reconcile Fields, Dimensions, Options, Components, Blueprints, Categories, Reference Types, and Reference Records needed by the integration. It also carries the provider semantics used after bootstrap: provider key, label, capabilities, supported scopes, option queries, normalized observation mapping, Catalog field mapping, reference hierarchy mapping, external reference extraction rules, reference target level, and ambiguity rules.

Provider integration profiles are not fake data. They are the authoring structure that lets operators import, review, promote, and publish real provider observations.

Executable mapping semantics are documented in [Provider Integration Mapping Contract](./provider-integration-mapping-contract.md). The overall control-plane boundary is documented in [Catalog Integration Control Plane](./catalog-integration-control-plane.md). That contract is the clean launch target for profile versions, selectors, transforms, normalized Source Observation output, hash material, merge identity, external references, selected Options, Reference Record hierarchy, duplicate-prevention rules, and Catalog aggregate promotion command plans. Provider transport adapters should fetch provider payloads only; Catalog-owned profile data decides how those payloads become Catalog review facts.

The operator-facing workflow is documented in [Provider Integration Admin Module](./provider-integration-admin-module.md). Normal profile authoring, validation, dry-run, comparison, activation, import, promotion/reapply, rollback, migration-evidence, and retirement workflows must be typed and guided in admin. Operators should not need to edit raw JSON to complete supported work.

Idempotency, lifecycle concurrency, retry/resume, partial-failure, and deploy-skew guarantees are documented in [Catalog Integration Job Consistency](./catalog-integration-job-consistency.md). Schema versioning, retained-data and deploy-skew compatibility are documented in [Catalog Integration Schema Compatibility](./catalog-integration-schema-compatibility.md). Provider payload, fixture, dry-run, diagnostics, audit, logging, export, and policy/legal review and approval rules are documented in [Catalog Integration Data Governance](./catalog-integration-data-governance.md). Fixture storage, provenance, sampling, coverage sufficiency, validation inputs, and activation-readiness behavior are documented in [Catalog Integration Fixture Lifecycle](./catalog-integration-fixture-lifecycle.md). Activation, rollback, retirement, replay, and reapply workload previews are documented in [Catalog Integration Impact Analysis](./catalog-integration-impact-analysis.md). Retained-data verification, rollback, and cleanup are documented in [Catalog Integration Verification and Cleanup](./catalog-integration-verification-and-cleanup.md). First-slice provider proof criteria, transport reliability categories, selected proof provider, and performance budgets are documented in [Catalog Integration Provider Transport Budgets](./catalog-integration-provider-transport-budgets.md).

## Versioned Data Path

Catalog persists provider integration profiles in `catalog_provider_integration_profile_versions`.
Each row carries the provider key, profile key, profile version, ingestion-unit key, lifecycle, active flag, profile JSON, source contract metadata, fixture contract metadata, optional executable mapping contract, and optional retirement plan.
Admin-authored rows also carry migration evidence and authoring audit metadata so operators can see who cloned or changed a version and what replay or fixture evidence justified activation.

Current production and proof profiles are seeded through this versioned data path during Catalog bootstrap. Active production import/reference units include TCGdex Pokemon, TCGplayer Magic, MTGJSON, Scryfall, Scrydex One Piece, and TCGplayer One Piece units when their source authority gates are accepted. Fixture-backed `test` profile versions remain explicit non-production contract evidence only.

Profile lifecycle values are:

- `draft`: authored but not selectable for normal imports.
- `test`: fixture-backed and available for dry-run or explicit non-production validation.
- `active`: the default profile version for new imports.
- `deprecated`: still readable for replay and rollback, but not selected for new imports.
- `retired`: retained only for historical observations that still reference it.

Activating a profile version validates fixture coverage, profile identity, ingestion-unit identity, and the executable mapping contract. Profile versions should express normalization, external reference extraction, selected Option resolution, Reference Record hierarchy, duplicate-prevention policy, and promotion command plan through the executable mapping contract.

Active profile selection is unit-aware. A provider may have more than one active profile version when those versions represent different ingestion units, such as separate card, set/reference-data, or image-evidence units. Activating a new version deactivates only competing active versions for the same provider profile key or ingestion-unit key; unrelated active units for the same provider remain active. Provider-only active lookup is compatibility sugar: it returns the single active unit, returns `null` when none exists, and fails closed with a selector-required diagnostic when multiple active units exist.

Admin activation is guarded by the fixture harness and migration evidence. A version without fixture cases of its own, such as a clone, is checked against those of the same provider and profile key. The activation request returns structured diagnostics when fixture coverage, mapping identity, redaction, or migration evidence is incomplete. Activation must not make live provider calls; fixtures and committed profile data are the only allowed evidence for this gate.

Rollback means activating a prior validated profile version and deprecating the currently active version. It does not edit or delete historical profile rows. Source Observations should continue to record the profile version that produced their normalized data so replay can use the same version by default and operator-initiated reapply can explicitly choose the current active version.

Retirement is stricter than deprecation. A profile version can be retired only after no Source Observations reference it as either their source profile version or promotion profile version. Retired versions remain readable for historical review but cannot be activated for new imports. This profile lifecycle state is not permission to retain unlaunched legacy control-plane code, product patterns, route/API/client/read-model behavior, tests, fixtures, seeds, screenshots, documentation, runbooks, release notes, operator instructions, flags, aliases, redirects, support-only routes, compatibility shims, or migration shims; retiring those launch-blocking surfaces means complete removal.

Bootstrap seeds static profile rows only as initial or reconciliation data. It preserves admin-authored rows with migration evidence or authoring audit metadata, then verifies that each seeded active provider still has an active persisted row. Only an operator replaces a version an operator activated: while an active row with migration evidence or an authoring audit competes with a built-in version, bootstrap leaves that row active, stores the built-in version as `deprecated` and logs `catalog-provider-profile-built-in-not-activated`. Bootstrap never activates a deprecated admin-authored row by itself. If an operator edits or retires the seeded active version without activating a replacement, bootstrap fails loudly instead of letting imports fall back to static runtime config.

Durable import jobs snapshot provider key, profile key, profile version, ingestion-unit key, lifecycle, connector kind, connector source version, and source mapping fingerprint at enqueue time. Retries and worker handoff reload that snapshotted profile version, so activating a newer version while a job is queued does not change what the queued job writes. Integration reapply jobs snapshot `current-active-profile` mode and the active profile version for the selected profile/unit; direct replay-style reapply uses the Source Observation's original source profile version and fails closed when that metadata is missing or still carries retired `legacy` markers. Legacy Source Observation profile markers are cleanup verification evidence, not a fallback to the active promotion profile.

Profile version rows use the `catalog-provider-profile-version-v1` launch contract. Referenced active, deprecated, retired, rollback, audit, job, or Source Observation profile versions remain readable through that contract. Do not add compatibility adapters for unreferenced profile versions.

Profile edits, activation, rollback, deprecation, and retirement are blocked while same-provider import, reapply, or promote jobs are queued or running. This keeps activation and authoring decisions from racing a worker that is executing against an older snapshot or a review job that may refresh promoted Catalog Items.

## Ingestion-Unit Profile Sections

Catalog-facing profile authoring is organized around ingestion-unit profile sections. The section domain module assembles a versioned provider profile row into named value objects scoped to one ingestion unit:

- ingestion-unit identity
- profile identity and lifecycle
- source contract and fixture contract
- provider options
- connector/adapter binding metadata
- normalized observation mapping and Catalog field mapping
- condition/certification mapping
- external references
- selected Options
- Reference Record hierarchy
- duplicate prevention and ambiguity policy
- promotion plan
- migration evidence
- retirement plan

Every section carries the ingestion-unit key and editability status so Admin Control Plane workflows can reason about a profile without falling back to raw JSON snapshots. The section model is assembled from the existing versioned profile row, then persisted as a deterministic read-model projection for queryability and stale-edit detection.

Ingestion-unit identity uses `providerKey:productDomain:productForm:ingestionPurpose` for provider profile versions. Current seeded Source Observation profiles include `tcgdex:pokemon:single-card:source-observation-import`, `tcgplayer:mtg:single-card:source-observation-import`, `mtgjson:mtg:set:reference-data`, `mtgjson:mtg:single-card:reference-data`, `scryfall:mtg:single-card:reference-data`, and `scryfall:mtg:single-card:image-evidence`. The older `tcgplayer:pokemon:single-card:source-observation-import` automation profile remains test lifecycle evidence, not the active TCGplayer import unit. Raw and graded card differences stay inside the `single-card` unit as condition/certification or selected Option semantics; they are not separate ingestion units unless a future profile proves a distinct aggregate target, lifecycle, promotion plan, or duplicate-prevention policy.

Lifecycle policy is a Catalog domain decision. Draft and test profile versions are editable and can be evaluated for activation readiness. Active versions can be deprecated. Retirement is stricter: the profile must be inactive, not already retired, and unreferenced by Source Observations. Activation readiness evaluates executable mapping presence, Source Observation import capability, fixture isolation, required fixture coverage, profile validation diagnostics, and migration evidence when a mapping fingerprint change requires it.

Connector binding sections expose metadata only. Provider adapters own auth, domains, endpoint paths, pagination, throttling, retries, cooldowns, raw provider parsing, and other transport behavior. Profile sections may record which transport concerns the adapter owns and which mapping concerns Catalog owns, but they must not move provider transport implementation into Catalog profile data.

Editable section behavior is defined through the Source Observations provider profile section registry. Registry entries own the stable Admin command section key, display metadata, command validation, and patch composition for their section. Adding a new editable section should add a registry entry and focused tests for that definition rather than editing separate central validation and patch switches.

Section rows are persisted as projections in `catalog_provider_profile_version_sections` with matching diagnostics in `catalog_provider_profile_version_section_diagnostics`. The canonical source of truth remains `catalog_provider_integration_profile_versions`; section rows are rebuilt from that snapshot whenever profile versions are seeded, created, updated, activated, deprecated, or retired through the profile version store. Each section row stores the section JSON, validation status, ingestion-unit key, editability flag, last-edit metadata from the authoring audit, and a deterministic `sha256:` fingerprint that Admin workflows can use as a section etag for stale-edit detection.

The projection tables are query/read-model infrastructure, not a new profile authoring source. If a section projection is missing or stale, replaying the canonical provider profile version snapshot must recreate the same section rows and diagnostics.

Normal Admin Control Plane authoring must use section-scoped typed commands, and every editable section metadata entry must report `rawJsonBacked=false`. There is no supported profile-shaped JSON patch route for launch workflows.

A section save sends only the section form's fields, by name (`{ "fields": { ... } }`), and Catalog composes the section over the stored version. Catalog owns the form: each entry of the authoring model's `editableSections` lists its `fields` with label, control, whether it is required, its choices, the `defaultValue` Catalog stores when neither the save nor the stored section has a value, and any `fixedValue` the section always has (fixtures never call the provider live; promotion is always reviewed). A fixed field is shown read-only and not sent; a save that sends one with another value, or sends a field the section does not take, is refused (`400`, `invalid_profile_section_command`).

A section save is checked against the revision its form was drawn from. The version review carries each editable section's revision (`sectionFingerprints`), and each workbench section workspace carries its own (`sectionFingerprint`); the save sends it as `If-Match`. The command refuses a save without one (`428`, `profile_section_fingerprint_required`) and a save whose section changed since it was read (`409`, `profile_section_changed`). A change to another section of the same version does not conflict: the revision covers only the stored values that section's command composes over, computed from the canonical version rather than the section projection, and a save that loses a race with another section's save reads the version again before it writes.

## TCGdex Pokemon TCG Profile

The TCGdex Pokemon TCG profile is seeded in Catalog config and installs the Pokemon card and sealed-product structure used by TCGdex Source Observations:

- card identity Fields such as Card Number, Card Name, Expansion, Rarity, Card Illustrator, and Release Year
- product-resolution Dimensions such as Form, Condition, Grading Company, and Grade
- Pokemon TCG Components and Blueprints
- Pokemon TCG Categories
- Reference Types and Reference Records for Manufacturer, Product Line, Series, and Expansion
- provider options for language, Series, and Expansion selection
- provider endpoint templates for the small TCGdex JSON connector
- TCGdex variant rules, such as `normal` -> `Standard Set` and `reverse` -> `Parallel Set - Reverse Foil`
- TCGplayer and Cardmarket Product ID extraction rules for Catalog Item-level references

Expansion Reference Records may carry `printed-card-count` when the number printed on cards differs from the provider's official count or when promo-style numbering should omit a denominator.

TCGdex imports still write Source Observations. Promotion remains a Catalog review action. Staging and production do not auto-import provider content during bootstrap.

The active TCGdex profile version carries an executable mapping contract for Source Observation IDs, external keys, normalized Pokemon card facts, source hash material, merge identity, external reference evidence, duplicate-prevention evidence, reference hierarchy evidence, and promotion command-plan intent. The TCGdex ProviderAdapter is the live transport boundary: it lists the `tcgdex:pokemon:single-card:source-observation-import` ingestion unit, serves language/Series/Expansion option queries, plans Expansion import scopes, fetches TCGdex JSON payloads, attaches source provenance, and emits transport diagnostics. It must not decide which provider fields are Catalog fields, which identifiers are Catalog Item references, which identifiers are Product SKU references, or how duplicate marketplace identifiers are handled.

The real-provider proof exercises this profile-backed unit with a redacted proof packet keyed to `tcgdex:pokemon:single-card:source-observation-import`. The packet runs through bounded option queries, TCGdex ProviderAdapter import planning/fetch, the Catalog Integration Engine, Source Observation review summaries, and promotion-preview counts before any Catalog Item write. CI keeps deterministic adapter-response coverage for the same contract; staging/local operator proof uses live or staging TCGdex transport through `pnpm run catalog:real-provider-proof`. Neither path may add provider-specific runtime/API/Admin/promotion branches, raw payload shortcuts, compatibility redirects, support-only retired routes, or retired admin patterns. The current adapter provenance does not include a payload content hash, so readiness and proof evidence document `sourceHash: null` until hash material is implemented against the governed payload and retention policy.

TCGdex variant expansion, corrections to facts TCGdex records wrongly for whole sets, marketplace reference extraction, Pokemon Reference Record hierarchy provisioning, and Pokemon Catalog Item promotion planning use reviewed named semantic helpers referenced by the executable mapping contract and provider profile data where generic profile interpretation cannot yet express the behavior safely. These helpers are clean launch extension points only when they are deterministic, fixture-backed, free of live provider calls, and covered by profile contract evidence; they are not retained compatibility branches.

TCGdex records some printings wrongly for whole sets. The corrections, in `card-corrections.ts`, are:

- Early sets that never had reverse foils: a reverse mark is dropped, and unless the card is a holo it stays as its ordinary printing.
- EX Team Rocket Returns to EX Power Keepers (`ex7` to `ex16`): every reverse foil carries the set's logo, also where TCGdex lists it as a stamped ordinary version or says nothing of the logo. In `ex11` to `ex16` TCGdex can leave the reverse foil unmarked, and then the version stamped with the logo is it.
- English cards of Base Set (`base1`) with 1999-2000 in the copyright line are its last print, a variant of its own. TCGdex details the same line for cards of Fossil (`base3`), where it is no print of its own: those cards share their products with the Unlimited ones.
- Legendary Collection (`lc`): every reverse foil has the firework pattern, which TCGdex's API does not name.
- Two Quick Ball cards of Sword & Shield (`swsh1`): TCGdex names a Quick Ball pattern, which is the card's own artwork and no parallel, so their reverse foil stays a plain one.
- English cards of the Trainer Galleries (`swsh9tg` to `swsh12tg`) and the Galarian Gallery (`swsh12.5gg`) get their gallery's rarity by number, such as `Galarian Gallery Secret Rare`. TCGdex has the main set's words for them.
- A card marked as ordinary only, whose only version TCGdex generated itself, takes the printings its TCGplayer prices name. Without such prices the finish comes from what is known of the card:
  - Pokemon-EX, Pokemon-GX and Prism Star cards, and `Ultra Rare`, `Secret Rare` and `Shiny rare` cards, are foils.
  - `Common` and `Uncommon` cards outside promo sets are ordinary prints.
  - Single cards that differ, and the XY and Black & White promos, are listed by number in `card-corrections.ts`.
  - Any other card, and any reprint whose number ends in a letter, gets the variant `Unclassified Variant - Unknown Finish`. Its merge candidate has the blocking conflict `unknown-finish`, so a set's promotion leaves it out. Look up the printed finish and add the card to the list; do not guess.
- The Radiant Collection cards of Legendary Treasures listed there are foils, though TCGdex details an ordinary version.
- A card marked as ordinary only, whose TCGplayer prices name only a holofoil, is a holofoil.
- Asian sets, for a card without TCGplayer prices that TCGdex marks as ordinary and not as a holo:
  - In the Japanese `SV7`, `SV7a`, `SV8` and `SV8a`, ACE SPEC cards and cards numbered above the printed count are foils, without a reverse foil. TCGdex lacks their rarity there. It has both kinds as foils in every other Japanese Scarlet & Violet expansion. The printed count comes from the card, or from its set's `official` count when the card leaves it out.
  - The same cards in another language, and cards numbered above the count in any other Asian Scarlet & Violet or Mega Evolution set, get the unknown finish.
  - So do cards of those sets whose name ends in `ex`, and every card of the promo sets `S-P`, `SV-P` and `M-P`, where TCGdex marks all cards as ordinary.

TCGplayer's prices are used only when they name a printing and do not tell editions apart. TCGdex repeats those prices for a card's other languages, so they are corrected the same way.

TCGdex writes the rarity `None` both for a card printed without a rarity symbol and for a card whose rarity it does not know. The word itself is never stored as a rarity:

- A card numbered within the set's printed count gets `No rarity mark`.
- Any other card gets no rarity: one numbered above the count, one whose number is not a plain number, and one in a set without a printed count. Its item stays a draft that lacks a required field until someone enters the rarity.
- ACE SPEC cards of `SV7`, `SV7a`, `SV8` and `SV8a` get no rarity either. They are numbered within the count but carry the ACE SPEC mark.
- Black Star Promos keep `Promo`.

TCGdex also marks a finish when only a special copy of the card has it: a World Championship deck's copy of a holo without foil, stamped with the player's name, or a prize pack's foil copy of a common. Such a finish creates no observation (`specialCopyFinishes`), so the copy is not imported until Catalog can name it. A finish is left out when all of this holds:

- Every version TCGdex details of that finish carries a stamp other than the 1st Edition one. Jumbo versions do not count.
- The card has a version without such a stamp in another finish. A card that is stamped in every finish keeps them all, because the stamped print is the card.
- TCGplayer's prices do not name that finish.
- It is not a reverse foil stamped with the set's logo, which is how EX Team Rocket Returns to EX Unseen Forces (`ex7` to `ex10`) print their reverse foils.

The rule reads the stamp only as "special", not by name, because the players' names are open-ended. When it leaves out `Standard Set`, no other variant takes the card's own external key: that key may already belong to an Item made for the special copy. It reads TCGdex's English words, which TCGdex also sends for Japanese and Chinese cards. German, French, Spanish, Italian and Portuguese cards have translated words, so the rule leaves them alone.

A 1st Edition print is a variant of its own beside the ordinary one. TCGdex writes its stamp `1st-edition`, `1st edition` or `1st Edition`, and in most Japanese sets leaves the card's `firstEdition` mark false although it lists the stamped print. So the variant exists when the card is marked, or when TCGdex details a print of ordinary size and foil with that stamp and no other. A variant known only from that print never takes the card's own external key, and a card without the mark and the stamp gets none.

TCGdex marks a card as reverse foil when its only reverse foils are ball patterns, as in the Japanese sets `SV2a`, `S11a` and `S9a`. The ball and Team Rocket patterns are variants of their own, so the mark creates no plain reverse foil beside them. The plain reverse foil stays when TCGdex details none, when it also lists one that is plain or has another look, and when TCGplayer's prices name one.

A card's reverse foil is named by what TCGdex details of it:

- A plain one is `Parallel Set - Reverse Foil`, and so is one TCGdex marks without detailing it.
- Energy symbols, fireworks or the set's logo name it: `Parallel Set - Energy Foil`, `Parallel Set - Firework Foil`, `Parallel Set - Set Logo Stamp`. The card has no plain one then, so the named one keeps the variant key `reverse-holo` and with it the observation and Item of the card's reverse foil. Beside a plain one, as in the Japanese `M2a`, it is a variant with a key of its own.
- Any other reverse foil is called `Parallel Set` and nothing more. Look up what it is and name it in `profiles.ts`; do not guess. Beside a plain reverse foil it is no variant: it is a league's or a program's copy.

English cards were also printed for events, shops, decks and blister packs, with a stamp or a foil that no booster pack has. `special-prints.ts` names those that are an Item of the release they were printed in, as `Special Print - Prerelease Stamp`:

- The name comes from all the stamps of a version and its foil, such as `pre-release+staff` or `player-rewards-program+foil:cosmos`. A combination that is not listed stays as it was: it is no variant, and waits until someone adds its name.
- Left out on purpose are World Championship decks, oversized cards and prizes for a single place. Errors have a separate list below.
- The card must have an ordinary print. In a Black Star Promos set or a POP series each card is the print it is.
- Two finishes of one card under the same name are not told apart by it, so neither becomes a variant.
- A foil without a stamp is one only beside a normal print or a plain holo. Without either, packs had that holo.
- Such a foil, for example Cosmos Foil, can be the card's only holo. Then it is the card's holo: it keeps the variant key `holofoil` and with it the observation and Item it had as `Standard Set Foil`, and only its name changes. Beside a plain holo it is a variant with a key of its own.
- A stamp names the event, shop or product a print is from. A foil alone does not, so its origin is not confirmed.
- Each has a TCGplayer product of its own. The product tells the print, and its SKU can have any finish. A product that TCGdex records for the whole card is never a special print's. An Item that only gets the better name keeps the products it has.

Discovery counts them as `Special Prints` beside a release's editions and not as part of its checklist.

[Confirmed English error cards](pokemon-error-cards.md) also have their own Items. The set, number, subtype, finish and stamp must agree with the listed print. Discovery groups them as `Error Cards`, outside the ordinary editions. An error need not have a marketplace product. If it shares one with an ordinary print, only the ordinary prints keep their existing references. TCGplayer product 147229 covers just the two Red Cheeks prints: Shadowless keeps the plain key and the stamped print gets `:1st-edition`. Cardmarket has no such split, so only Shadowless keeps 660170.

Provider option queries are profile-driven. The TCGdex profile declares language,
Series, and Expansion query aliases, parent value policy, named transport
operations, and option DTO output selectors. Runtime supplies those operations
through the registered TCGdex ProviderAdapter; profile data decides which
operation and mapping are used. Cache keys, TTLs, stale fallback, cursor
pagination, cache-only rollout behavior, and degraded Admin display are governed
by [Catalog Integration Provider Option Query Controls](./catalog-integration-provider-option-query-controls.md).
The first-slice proof budgets select this TCGdex unit as the primary proof
provider; see [Catalog Integration Provider Transport Budgets](./catalog-integration-provider-transport-budgets.md).

Reference hierarchy provisioning is profile-driven. The TCGdex profile declares
Reference Types for Manufacturer, Product Line, Series, and Expansion, static
root Reference Records for The Pokemon Company International and Pokemon TCG,
and provider-derived Series and Expansion records using TCGdex provider
attributes. Replays preserve the existing deterministic `ref_tcgdex_*` record
ids and reuse records by type/key or provider attribute.

A TCGdex expansion id names one product per language, so each Expansion record
is one language edition. Its `language-editions` attribute records the payload
language, and reuse by type/key or provider attribute accepts only a record
holding that language; a record of another language that holds the requested
key or id refuses promotion instead of being reused or duplicated. A
non-English edition gets a language-qualified id and key, such as
`ref_tcgdex_expansion_ja_xy2` with key `ja-xy2`. English keeps its unqualified
id and key and also reuses a record that records no language edition yet.

Catalog Item promotion planning is profile-driven at the same boundary. The
current TCGdex Pokemon planner converts normalized Source Observation facts plus
resolved profile Catalog IDs into a reviewed command plan before the runtime
writes Catalog Item aggregate commands. The plan covers create-vs-refresh,
blueprint assignment, category assignment, field values, tags, image URL and
Product Asset Set commands, source Product references, and external Catalog Item
references.

Duplicate prevention is profile-driven and ordered. The TCGdex profile first
checks exact external Catalog Item references such as TCGplayer Product IDs,
then source observation links, deterministic Pokemon card fields, and finally a
partial-draft retry rule. Ambiguous reusable matches block automatic promotion.

## TCGplayer Automation Client Profile

The TCGplayer server transport is retired: Chase Sets never contacts TCGplayer
servers and never stores or uses a TCGplayer cookie, session, or credential.
The retired
[TCGplayer Automation Client Contract](./tcgplayer-automation-client-contract.md),
not the official TCGplayer API docs, remains the historical vocabulary for the
provider concepts this profile maps.

The TCGplayer profile models product lines, set names, product search, product
details, category filters, and SKUs from the automation app. Its executable
provider-product mapping contract covers Source Observation IDs, Product ID
external keys, normalized provider-product facts, hash material, merge identity,
Product ID Catalog Item references, SKU Product reference evidence, selected
Option review evidence, product form, barcode/GTIN evidence, duplicate-prevention
evidence, and Reference Record hierarchy evidence. It maps TCGplayer Product IDs
to Catalog Item-level external references and TCGplayer SKUs/productConditionIds
to Product-level external references only when condition, variant/printing, and
language can be mapped to valid selected Options.

TCGplayer option queries use the same profile-driven resolver. Product line and
set-name queries declare legacy aliases such as `categories` and `sets`,
required parent values, named automation-client operations, and constrained
output selectors. Product and SKU query definitions remain profile data only;
the retired adapter executes no option query.

TCGplayer SKU selected Options are profile-driven: each mapped dimension defines
the provider evidence path, requiredness, unknown-value policy, provider aliases,
and product-form value mapping. Runtime code resolves those rules against the
active Product schema before an external Product reference can be published.
Unknown, inactive, or missing selected-option evidence remains review evidence.

The TCGplayer profile can represent product-line and set-name Reference Record
evidence through the same hierarchy rules, including `tcgplayer-product-line-id`
and `tcgplayer-set-name` attributes. The TCGplayer Magic single-card profile is
the active production import profile. The ProviderAdapter lists the
`tcgplayer:mtg:single-card:source-observation-import` ingestion unit, but it
declares no option-query, import-planning, or payload-fetch capability and
refuses each as retired. It reports transport diagnostic `provider-retired` and
credential readiness `not-required` with diagnostic `provider-retired`
according to
[Catalog Integration Credential Readiness](./catalog-integration-credential-readiness.md).
It must not decide which TCGplayer facts are Catalog
Fields, which Product IDs are Catalog Item references, which SKUs are Product
references, or whether a provider-product observation is promotable.

The adapter identifies TCGplayer integration work as narrow ingestion units
rather than one broad provider semantic profile. Implemented active production
units include `tcgplayer:mtg:single-card:source-observation-import`,
`tcgplayer:mtg:sealed-product:source-observation-import`,
`tcgplayer:yugioh:single-card:source-observation-import`,
`tcgplayer:one-piece:single-card:source-observation-import`, and
`tcgplayer:one-piece:sealed-product:source-observation-import`. The Pokemon
automation unit is retained as a test profile for contract coverage. Raw and
graded card differences stay inside the single-card unit as
condition/certification and selected Option evidence unless a future provider
payload proves a distinct aggregate target, lifecycle, duplicate-prevention
policy, or promotion plan.

TCGplayer provider-product Source Observations remain non-promotable until an
active profile declares Catalog Item promotion capability and a valid promotion
command plan. Its duplicate-prevention mapping still records review-only
identity evidence such as sealed product form, barcode/GTIN values, and future
bridge provider references.

TCGplayer contributes no transport-budget evidence because its server transport
is retired. It must not replace the selected TCGdex first-slice proof provider
until its promotion path is launch-active and the provider choice is explicitly
changed with evidence.

The server automation client, its cookie authentication, domain-specific HTTP
clients, and throttling are removed. Retained TCGplayer DTO adaptation may
assemble deterministic product-form, barcode, source hash, and selected-option
context before invoking the profile contract only as a reviewed clean launch
helper. If a future generic
profile section replaces one of these helpers, the old helper, tests, fixtures,
seeds, documentation, runbooks, release notes, and operator instructions must be
deleted completely. These helpers must not import price, listing, seller,
inventory, order, or message facts into Catalog truth or hash material.

The runtime terminally fails any queued TCGplayer import job without a request,
and new server enqueue and preview commands return an explicit retired-provider
refusal. Complete deletion of retired page
or route patterns follows once the rebuilt workbench is accepted. Future generic
executor replacement must remove the replaced branch, tests, fixtures, seeds,
screenshots, documentation, runbooks, release notes, and operator instructions
in the same cleanup, not leave a compatibility alias.

## Scrydex Scryfall-Style Proof Profile

The Scrydex Scryfall-style profile is a retired, fixture-backed `test` profile
for Scryfall-shaped Magic card payloads. It remains only as explicit
test-scoped contract evidence for the provider mapping framework's
extensibility. It is not seeded in the active profile registry, cannot be
activated as a production sync unit, must not appear as a production import
choice, and must not drive staging UAT or rollout evidence.

Production Magic sync uses MTGJSON, Scryfall, and the TCGplayer Magic profile
units, whose server transport is retired, through the shared
product-line-agnostic importer. The #2039 interface-only staging UAT accepted
after PR #2108 (merge `07d7f99cb604da2dd682e0e38b05b8f5e796d7f1`) is the
launch proof for that shared importer path, not this retired Scrydex proof.

The executable Scrydex profile maps raw card payload evidence such as Scryfall
ID, set code, set name, collector number, language, image URLs, and
`tcgplayer_id` into a provider-product Source Observation. The `tcgplayer_id`
is converted by profile config into the existing TCGplayer Catalog Item
reference strategy: `providerKey: "tcgplayer"` and `externalKey:
"product:<tcgplayer_id>"`. Duplicate prevention then uses the shared exact
external Catalog Item reference rule before any review-only bridge evidence,
which lets Scrydex supplement existing TCGdex or TCGplayer observations without
creating duplicate Catalog Items.

Its historical promotion mapping remains executable only in explicit
test-scoped normalizer, duplicate-prevention, and promotion-planner contract
tests. It is quarantined evidence, not an Admin workflow, provider registry
entry, runtime adapter, or fallback production path.

Scrydex fixtures deliberately exclude price, seller, inventory, ruling, and
legality facts from Catalog truth and hash material. Those facts may belong in
other bounded contexts or later reviewed integrations, but they are not part of
this Catalog identity proof.

## Scryfall World Championship Decks

Wizards sold the decks of 40 players of the Magic World Championships of 1996
to 2004, each deck by itself. Scryfall keeps them in nine sets: `ptc` for 1996
and `wc97` to `wc04`. In the Catalog each deck is a set of its own, so that a
buyer can complete one player's deck and a card does not mix with the same card
from another.

- The set options offer the 40 decks in place of the nine sets. A deck's code is
  Scryfall's set code, a hyphen and the letters its card numbers start with:
  `wc97-jk`. No Scryfall set code has a hyphen. Its name is the year's name, a
  colon, the player and the deck: "World Championship Decks 1997: Janosch
  Kühn, Red-White-Blue Speed Control".
- An import of a deck asks Scryfall for the year's set and takes the cards whose
  letters are the deck's. All letters count: in `wc99`, `ml` is Matt Linde and
  `mlp` is Mark Le Pine. `sb` after the number marks a copy from the sideboard,
  which belongs to the deck.
- A card's set code, set id and set name become the deck's. Its number, source
  key, finishes and TCGplayer product stay as Scryfall gives them.
- Player bios (`jk0a`), printed deck lists (`jk0b`), blank cards (`00`) and
  adverts (`0`) are left out.
- One of the nine sets cannot be imported whole. The refusal lists its decks. A
  card imported by its id goes to its deck.
- A set code is letters and digits, or the code of a deck. Anything else is
  refused before Scryfall is asked, because it would go into a search: `"wc97"`
  in quotes and `wc97,ptc` both bring whole years. If the answer for another set
  has a card of the nine, the import fails and records nothing.

No import makes a record for the year or ties a deck to it. Accepting a deck's
proposal makes its record with `part-of` Magic only, and a promotion takes that
record as it is, so a rule in the import profile would never reach it. An
operator does this once, in admin and before the first deck is imported:

1. Create and publish nine Reference Records of the type `set`, each with
   `part-of` the Magic: The Gathering product line and without a provider's
   code. The set page cuts the year's name off the front of a deck's name, so the
   names must be exactly "Pro Tour Collector Set 1996" and "World Championship
   Decks 1997" to "World Championship Decks 2004".
2. Accept the 40 deck proposals from Scryfall's discovery, which creates the
   decks' records.
3. Add `section-of` to each deck's record, beside its `part-of`. Decks with
   `ptc-` in front of their code go under 1996, those with `wc97-` under 1997,
   and so on to `wc04-` under 2004. The parent picker in admin lists only the
   first 500 sets, so check before the first one that the year can be selected.
4. Import the decks.

A Scryfall mapping of a whole year that was accepted before this rule no longer
imports: every sync of it fails with the list of decks. Revoke the mapping on the
scope's provider coverage, then follow the steps above. That record can stay as
the year's if its name is the one in step 1. Look first whether it already has
items from Scryfall: revoking does not move them to the decks.

The decks are listed in `providers/scryfall/championship-decks.json`, and the
native import has a copy that a test compares. Players and deck names are those
of MTGJSON, whose lists come from
[magic-preconstructed-decks-data](https://github.com/taw/magic-preconstructed-decks-data).
On 2027-01-02 all 40 lists were compared with Scryfall's 1,320 records: 1,238
are in a deck, and the other 82 are the extras above. Scryfall numbers six split
cards without the `a` that the lists give them (`ar128`, `ar293`, `jt128`,
`bk128`, `bk296` and `shh128`). The decks of 1996 have no names, so their names
end with how far the player came. Scryfall calls that year "Pro Tour Collector
Set"; the year in "Pro Tour Collector Set 1996" is ours.

MTGJSON also lists the nine sets, each as one set. Its card unit refuses them,
and the deck codes, in the same way: the refusal lists the decks to import from
Scryfall. Its set unit still imports a year as a set. Discovery can accept
MTGJSON's mapping of a year to the year's record by itself, because both have the
same name. Every card sync of that record then fails, so revoke its mapping for
the MTGJSON card unit.

## Scrydex One Piece Production Shape

One Piece production sync uses dedicated active Scrydex One Piece profile units
and the shared Scrydex transport credential. Production-like writes remain gated
until [Catalog Integration One Piece Production Signoff](./catalog-integration-production-signoff.md#one-piece)
is accepted. The live adapter is a provider transport boundary: it owns
Scrydex auth, team id handling, endpoint paths, pagination, throttling, usage
checks, rate limits, credit diagnostics, raw response parsing, and sanitized
transport evidence. Provider profiles and executable mapping contracts own which
Scrydex facts become Source Observation facts, duplicate-prevention evidence,
Reference Records, external references, selected Options, and promotion command
plans.

One Piece Scrydex profile units are narrow ingestion units, not one broad
provider semantic profile:

- `scrydex:one-piece:single-card:source-observation-import`
- `scrydex:one-piece:set:reference-data`
- `scrydex:one-piece:sealed-product:source-observation-import`

Scrydex returns a One Piece card once, with its printings as variants. The
adapter records one observation for each variant that came out in the card's own
set, and each becomes its own Catalog Item. The ordinary printing (nonfoil, else
foil, else the first one listed) keeps the card's plain key, such as `card:OP01-001`. Any other printing
adds its Scrydex variant name, as in `card:OP01-001:altArt`. The label a buyer
sees ("Nonfoil", "Foil", "Alternate Art") goes to the Item's Card Variant field.
A printing without its own picture has none; it never borrows the ordinary
printing's. A variant came out in the first set Scrydex lists for it. That order
is what the imported cards show; the importer cannot check it. Variants that
came out in another set, such as promos, reprints and a later set's special
cards under an old number, are not imported with the card. A card with no
variant of its own set still gets one record, without a label.

No active Scrydex One Piece price-history profile version is seeded for this
milestone. Price-history evidence stays source-authority-gated because Scrydex
exposes it as per-card data and One Piece policy excludes unapproved
price-history bodies from Catalog truth. If a future source-authority decision
approves a bounded price/freshness evidence class, it must add a separate
ingestion unit, bulk/call-budget proof or documented operator-visible fallback,
and tests before runtime import can enable it.

A One Piece sealed product's form comes from its printed name, by the rules
TCGplayer sealed products use: a booster box or booster display is `booster-box`,
a booster pack `booster-pack` and a starter deck `starter-deck`. A case, a bundle, a
blister, several packs or decks sold together (`[Set of 3]`, `3x Booster Packs`,
`Booster Pack 10-Count`), a collector booster box, which holds fewer packs, or
a name that says none of these stays `sealed-product`. The form is what gives a product its
shipping measure, so an unclear name gets none instead of a wrong size.

Every Scrydex One Piece unit must follow the bulk-first policy in the One Piece
signoff. Normal imports use paginated list/search or filtered bulk calls with
minimal selected fields. One-call-per-card, one-call-per-variant, and
one-call-per-sealed-product are forbidden normal paths. Any per-record fallback
must be documented, tested, preflighted with call impact, and surfaced to the
operator before execution.

The Scrydex Scryfall-style proof profile remains test-scoped validation
evidence for Scryfall-shaped Magic fixtures only. Production One Piece imports
use the `scrydex:one-piece:*` profile units and must not inherit proof-only
Scryfall fixture language, Admin labels, runbook steps, or promotion semantics.
The active Scrydex One Piece connector is live credentialed transport with
fixture-backed activation evidence; it is not a fixture-only production path.

## Lorcana Production Shape

Disney Lorcana production sync uses active LorcanaJSON, Lorcast, Scrydex, and
TCGplayer Lorcana profile units through the shared product-line-agnostic
importer; the TCGplayer server transport is retired. Milestone #50 accepted the source-authority signoff and the #2481 /
#2486 interface-only UAT on SHA `0fc9f20279428b78d19c079cb61085a7f6d0cfd6`
with runs `28278540059`, `28278807826`, and `28279080021`. Production-like
writes still require the normal
`CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE` and rollout controls
from [Catalog Integration Lorcana Production Signoff](./catalog-integration-production-signoff.md#lorcana).

Lorcana profile units are narrow ingestion units, not one broad importer branch:

- `lorcanajson:lorcana:single-card:reference-data`
- `lorcanajson:lorcana:set:reference-data`
- `lorcast:lorcana:single-card:reference-data`
- `lorcast:lorcana:set:reference-data`
- `tcgplayer:lorcana:single-card:source-observation-import`
- `tcgplayer:lorcana:sealed-product:source-observation-import`
- `scrydex:lorcana:single-card:source-observation-import`
- `scrydex:lorcana:set:reference-data`

The `scrydex:lorcana:sealed-product:source-observation-import` profile exists
only as fixture-backed `test` lifecycle contract evidence. It is inactive, is
not a production import choice, must not appear in Lorcana launch UAT evidence,
and must not be activated until source authority approves the sealed-product
data class, rollout controls cover the unit, and UAT expands to that scope.
Production Lorcana sealed products stay on the
`tcgplayer:lorcana:sealed-product:source-observation-import` unit for this
milestone.

Version `2026.11.15` of that TCGplayer unit promotes operator-extension Source
Observations to draft `lorcana-sealed-product` Catalog Items in
`lorcana-sealed-products`, retaining the TCGplayer `product:` reference. The
shared sealed mapper maps Lorcana bundles to `sealed-product`, not a new form. The
inactive Scrydex unit reads the form from the printed name by the same rules.
Version `2026.06.23` is deprecated and remains readable for replay, without
promotion capability. This does not enrol either version in Scope Sync or
restore server transport.

The importer shell must discover these units through generic provider,
product-line, source-scope, and import-purpose metadata. Do not add a Disney
Lorcana-specific importer page, route, panel, operator workaround, or hidden
source URL field. Pokemon, MTG, One Piece, and future product lines must keep
using the same shared source-scope controls.

LorcanaJSON is the preferred free bulk-first reference source for set and card
facts. Lorcast is supplemental and must respect cache/pacing behavior. TCGplayer
Lorcana units map marketplace product ids, SKUs, sealed products, variants, and
price-reference evidence, with the TCGplayer server transport retired; TCGCSV
is not a production provider for this milestone. Scrydex Lorcana uses the shared
Scrydex connector and shared `SCRYDEX_API_KEY`/`SCRYDEX_TEAM_ID` settings once
per environment. No Lorcana-specific or game-specific Scrydex secret may be
introduced.

Every Scrydex Lorcana unit must follow the bulk-first policy in the Lorcana
signoff. Normal imports use paginated list/search or filtered bulk calls with
minimal selected fields. One-call-per-card, one-call-per-variant, and
one-call-per-sealed-product are forbidden normal paths. Any per-record fallback
must be documented, tested, preflighted with call impact, and surfaced to the
operator before execution.

Disney Lorcana/Ravensburger official sources are validation-only references for
set names, release dates, official product lineup, pack counts, card-gallery
presence, and official app references unless a later legal/source-authority
decision explicitly approves ingestion. Their raw text, imagery, scraped
payload bodies, and hidden URLs must not appear in fixtures, logs, PR bodies, or
UAT evidence.

The accepted milestone #50 UAT evidence used only the active profile units above
and the shared importer. It completed the LorcanaJSON, Lorcast, Scrydex, and
TCGplayer Lorcana units, completed One Piece/Pokemon/MTG regression units, and
verified downstream Catalog Items projection for `Abu - Mischievous Monkey ...
lorcanajson, tcgplayer ... draft`. The proof did not use a Lorcana-specific
importer area, direct provider URLs, APIs, SQL, browser console commands, hidden
routes, raw provider payloads, provider imagery, or secrets.

## Future Integrations

Future TCG integrations should add their own provider integration profile when their structure differs from Pokemon TCG. Do not place integration-specific fields or blueprints in deployables, and do not make scenario data the source of structural truth.

Each profile should define:

- provider key and supported lookup/import scopes
- provider label and capabilities
- option query definitions and parent scope requirements
- required Fields and value types
- reusable Reference Types and Reference Records
- reference hierarchy rules for static roots, provider-derived records, attributes, and relationships
- Dimensions and Options that affect product identity
- Components and Blueprints used to author and resolve Products
- Categories used for browse grouping
- external reference extraction rules and item-level vs product-level target
- selected-option mapping rules for Product-level external references
- ambiguity rules for repeated or incomplete provider identifiers
- promotion mapping from normalized provider observations into Catalog Item commands

## Boundary

Catalog owns provider integration profiles. Discovery, Inventory, Marketplace, Checkout, Ordering, Pricing, and other downstream contexts consume promoted Catalog facts and resolved Product structure; they do not own provider structure.
