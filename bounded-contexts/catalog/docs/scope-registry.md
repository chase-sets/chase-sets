# Catalog Scope Registry

The Catalog Scope Registry is the canonical Catalog-owned list of product-line, series, expansion, and set records that can define sync identity. It is a read model over Catalog Reference Records, so a scope record can exist before any provider exposes a matching product line, set id, set name, or category id.

## Scope Record Contract

Catalog Scope Records use these Reference Record type keys:

| Product domain | Product line | Series | Expansion or set |
| --- | --- | --- | --- |
| `pokemon` | `product-line` | `series` | `expansion` |
| `magic` | `product-line` | `series` | `set` |
| `yugioh` | `product-line` | `series` | `set` |
| `one-piece` | `product-line` | `series` | `set` |
| `lorcana` | `product-line` | `series` | `set` |

The canonical product-line Reference Record keys are `pokemon-trading-card-game`, `magic-the-gathering`, `yu-gi-oh-official-card-game`, `one-piece-card-game`, and `disney-lorcana`.

Expansion and set scope records use Reference Record attributes for:

- `release-date`: official first release date for the scope record when known.
- `official-set-code`: product-domain official code, such as `PAF`, `TSP`, `LOB`, `OP-01`, or `1`.
- `language-editions`: language codes for known official editions.

Legacy provider attributes such as `set-code` or `abbreviation` may remain as provider evidence, but the registry contract names `official-set-code` as the canonical scope attribute.

## Read Model

`catalog_scope_records` projects `catalog.reference-record.*` lifecycle events into one row per canonical scope Reference Record. Rows keep:

- product domain and scope kind
- Reference Record id, key, localized name, attributes, and relationships
- parent scope, product-line scope, and series scope ids
- release date, official set code, and language editions
- lifecycle status: `draft`, `active`, `deprecated`, or `archived`

The projection does not rewrite Source Observation sync planning. Provider-specific ids, names, and category mappings remain provider evidence until the Provider Scope Mapping slice maps them onto these canonical Scope Records through review.

## Boundaries

Catalog Scope Record is canonical Catalog identity. Provider Scope Mapping is the reviewed provider-to-canonical bridge keyed by `scope_record_id`, `provider_key`, and `unit_key`. Scope Coverage is the future read model that will show which providers can cover each canonical Scope Record. Scope Sync is the future workflow that starts from a Scope Record, applies approved provider mappings, and then delegates provider pulls.

## Destructive Reset And Merge Candidate v2 (#3807)

`CatalogSyncScope` v2 (#3794) and the Catalog Merge Candidate identity re-key (#3799) both require pre-launch destructive reset/rebuild of Catalog Merge Candidate review state. `bounded-contexts/catalog/features/source-observations/api/promotion/catalog-scope-merge-candidate-reset.ts` is the P0 plan and machinery both slices must reference before any destructive execution:

- **Reset targets** (`catalogScopeMergeCandidateResetSurfacePolicies`): `catalog_merge_candidates`, `catalog_merge_candidate_observations`, unreviewed `catalog_provider_scope_mappings` rows (`review_status = 'proposed'`), and the `catalog.merge-candidate-*` event streams (`event_store_streams` / `event_store_events`). Old Merge Candidate streams encode the pre-reset candidate identity and are wiped rather than replayed forward.
- **Preserved surfaces** (`catalogScopeMergeCandidatePreservedSurfaces`): `catalog_scope_records` in full, every reviewed `catalog_provider_scope_mappings` row (`accepted`, `auto-accepted`, `rejected`, `revoked`), `catalog_source_observations` in full, and promoted Catalog Items/aliases/external references. `resetCatalogMergeCandidateDerivedState` asserts these row counts are unchanged after every reset run and throws instead of committing an unsafe reset.
- **Catalog sync parent runs** are outside the Merge Candidate reset. Catalog Integration reset was retired NOT RUN under [#1900 Launch readiness: catalog integration prelaunch reset & complete old-surface removal](https://github.com/chase-sets/chase-sets/issues/1900).
- **Rebuild** is deterministic: `generateCatalogMergeCandidates` (`POST /merge-candidates/generate` with no scope filter) re-derives every candidate from preserved Source Observations through the active matcher. See `catalogScopeMergeCandidateRebuildChecklist()` for the full wipe-then-rebuild sequence and `evaluateCatalogScopeMergeCandidateResetEvidence()` for the Merge Candidate staging/production approval, backup, dry-run, before/after, and rebuild-verification gates.

Merge Candidate v2 persists canonical identity as `{scopeRecordId, collectorNumber, languageCode, productForm, variantKey, barcode}`. Provider product-line and set names remain proposed Catalog facts and provenance; they no longer participate in identity. A sealed product with neither a collector number nor a barcode is also told apart by its printed name, which joins the identity fingerprint only; a candidate recorded before that rule keeps its first fingerprint while it holds one product. Before matching, each Source Observation resolves its provider coordinates through an `accepted` or `auto-accepted` Provider Scope Mapping. Only a mapping that matches by set id or set name places an observation. A mapping's series and product line still have to agree where both sides name them, but alone they place nothing, because they cover many sets. A product that names no single set, such as a sealed product that boxes cards of several sets, gets no candidate. Two sets that both match stay ambiguous. An import's outcome says how many of its products got no merge candidate, and why. The generate response reports `unmapped-provider-scope` and `ambiguous-provider-scope` exclusions with observation ids and visible reasons, so unresolved observations stay out of candidate streams without disappearing from operational evidence.

An earlier rule could place a card in the Scope of its series. An import no longer changes such a candidate and doesn't retire it. To retire one that is still open:

1. List the candidates of the series' Scope with `GET /api/catalog/source-observations/merge-candidates?scopeRecordId=<series scope>`. Leave `promoted` and `rejected` ones alone: their decision is final, and a published Catalog Item stays as it is.
2. Check that a candidate in the Scope of the card's set holds the same Source Observation. If none does, map the set and import it first.
3. Ignore the candidate in the series' Scope on its page, with that as the reason. This changes only that candidate: its Source Observations and the candidate in the set's Scope stay, and a later import doesn't open it again.

Don't start a promotion of the whole series' Scope while such candidates are open. It could publish the same card a second time.

The earlier rule could also place a sealed product in a set's Scope by its product line alone. That happened when the mapping has no set id, its set name doesn't fit exactly one listed set, and the product carries no set name of its own. While such a candidate is open, every later import of that Scope fails and says that it "would leave an existing candidate stale after re-keying", with the candidate's id. Either of these lets the import run again:

- If the product belongs to the set, propose and accept a mapping for the same Scope, provider and unit that has the set id the product carries. The next import places the product by it.
- If it doesn't, ignore the named candidate on its page. An import leaves ignored candidates alone.

Migration `20260713_catalog_merge_candidate_scope_identity_v2` covers existing databases. Under the schema-bootstrap lock and a five-second `lock_timeout`, it deletes only Merge Candidate membership rows, candidate rows, and `catalog.merge-candidate-*` streams, then requires and indexes `scope_record_id`. It also added a foreign key to `catalog_scope_records`, which migration `20261223_catalog_merge_candidate_scope_record_key` drops: the Scope Registry projection and the Source Observation projection each rebuild their own tables, so a candidate can be stored before its Scope Record. `scope_record_id` stays required, and the completion report names a candidate's unprojected scope as an unknown fact. Source Observations, every Provider Scope Mapping review status, Scope Records, promoted Catalog Items, aliases, profiles, and credentials are not delete targets of this identity migration. After bootstrap, operators run the unfiltered generate command and retain its matched/excluded counts as rebuild evidence. Re-running generation is idempotent because canonical identity produces stable candidate ids and refreshes the same streams rather than creating duplicates.
