# Catalog Game Provider Sync Operations

This runbook covers staging and production runtime posture for Catalog provider sync across every product domain that can participate in the complete production Catalog synchronization: Magic: The Gathering, Pokemon, Yu-Gi-Oh!, One Piece, and Disney Lorcana. The active provider profile/unit registry (`catalogProviderIntegrationProfileVersions` in `bounded-contexts/catalog/features/source-observations/api/provider-integration-profiles.ts`) and its accepted mappings are the executable source of truth for "all production providers"; treat this runbook and the [Catalog Integration Production Signoff](../../bounded-contexts/catalog/docs/catalog-integration-production-signoff.md) as the operating narrative bound to that state. The shared operating posture below applies to all product domains; the per-domain sections add only the provider, credit, validation, and signoff facts that differ. `scripts/check-structure/catalog-integration-production-signoff-coverage.ts` fails if an active production-capable provider unit lacks a matching signoff/runbook section.

## Shared operating posture

### Detach a wrongly claimed promotion reference

When a Catalog Item is permanently bound to a marketplace reference that belongs to another language or print, an operator with `catalog.manage` may press **Unlink and release** beside the reference on the Item's admin page, or call the Catalog MCP tool `catalog.detach-promotion-target-reference` (or `POST /api/catalog/items/:id/detach-promotion-target-references`) with the Item id and up to 50 `{ level, providerKey, externalKey }` references. The command atomically unlinks references held by the Item and appends `catalog.promotion-target.released` to matching bindings. It refuses without writing when the binding belongs to another Item or an execution fence is incomplete. Repeating the same request is a no-op. The button stands beside references the Item still holds, so after a plain **Unlink** link the reference again first, or use the tool. Verify the release event and then rerun the bounded promotion observation; never replay a spent import batch or contact TCGplayer.

Do not paste provider API keys, team identifiers, cookies, request headers, account screenshots, raw provider payloads, full provider URLs, retained provider samples, usage account details, or unredacted provider errors into runbook files, issue comments, logs, fixtures, or PR bodies.

### Runtime defaults and activation gates

Staging can run the interface UAT after approved profile versions and provider credentials are present. When the variables are unset, the code keeps production safe: `CATALOG_INTEGRATION_CONTROL_PLANE_MODE` defaults to `dry-run-only`, `CATALOG_INTEGRATION_ACTIVATION_MODE` defaults to `test-profiles-only`, and imports, promotion, and reapply default to disabled for `mtgjson,scryfall,tcgplayer`.

Production ships an open control plane behind enforced game signoff gates. The posture lives in `productionEnvOverrides` in `infrastructure/helm/platform/runtime-values.json`, which `scripts/render-platform-helm-values.mjs` renders into `values.production.yaml`:

- `CATALOG_INTEGRATION_CONTROL_PLANE_MODE=open` and `CATALOG_INTEGRATION_ACTIVATION_MODE=open`.
- `CATALOG_INTEGRATION_IMPORTS_DISABLED`, `CATALOG_INTEGRATION_PROMOTION_DISABLED`, and `CATALOG_INTEGRATION_REAPPLY_DISABLED` are `open`. Leaving one unset would bring back the default stop on `mtgjson,scryfall,tcgplayer`. The stops on `tcgdex,ygoprodeck,ygojson` were removed in [#9430 Remove the retained Pokemon, Yu-Gi-Oh! and Lorcana production Catalog stops after per-game approval](https://github.com/chase-sets/chase-sets/issues/9430) after the Pokemon and Yu-Gi-Oh! single card rehearsals and audits passed. The registry-derived Lorcana import and promotion unit stops remain, and the two lists also stop `ygojson:yugioh:sealed-product:reference-data`.
- The Magic and One Piece gates remain unchanged. Magic's provider-wide gate also covers shared TCGplayer units; opening a game's own gate does not override it.
- Pokemon, Yu-Gi-Oh!, and Lorcana each have two entries under their `<game>-production-signoff-required` id: registry-derived units and registry-derived exclusive providers. Every version of an exclusive provider must belong to that game. Shared TCGplayer/Scrydex providers remain unit-scoped; their unregistered identities retain base governance, not per-game signoff coverage.
- Missing, blank, whitespace-only, or case-insensitive `open`, `false`, or `none` references block import, promotion, and reapply. A valid reference opens only its signoff gate, never another control or a retained stop. Empty game membership raises a named initialization error; an empty exclusive-provider set emits no provider entry, never a wildcard.
- The activate route evaluates `activation` without a unit key. Only the exclusive-provider entry can match it; the unit entry cannot. Unsigned exclusive providers deny profile activation. The Lorcana unit stops do not block profile activation; its missing reference does.
- `CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP` stays empty during normal operation. It can be set to a provider key or `all`.
- Provider-scoped disabled, imports-disabled, promotion-disabled, reapply-disabled, cache-only, and emergency-stop controls must remain available for every provider that backs the game.

Magic and One Piece remain required production GitHub environment variables for the opened posture. The other three are optional at deploy time and open only their own signoff gate:

- `CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE`
- `CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE`
- `CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE`
- `CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE`
- `CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE`

The production deploy threads all five into the API, worker, and bootstrap runtime. All are code-enforced. A game's checked-in stops are removed in a separately reviewed change after its rehearsal, audit and authority approval, before #5204 freezes the post-change manifest. Pokemon and Yu-Gi-Oh! have been through that; Lorcana has not. #5205 executes the manifest; neither a deployment nor possession of a reference authorizes pulls or spend. Lorcana provider-use approval is recorded at #9229 comment 6089796167, but does not remove its stops or supply its runtime reference.

The deploy step "Validate production configuration" checks the inputs whenever the shipped control plane admits writes. It fails with `Missing required production Catalog integration configuration: <names>` when any of these is missing:

- `SCRYDEX_API_KEY`
- `SCRYDEX_TEAM_ID`
- either required Magic or One Piece signoff reference

Missing Pokemon, Yu-Gi-Oh!, or Lorcana references do not fail deployment: their signoff gate stays blocked at runtime. A configured blank, whitespace-only, `false`, `none`, or `open` optional reference fails preflight in open and closed modes with `Invalid production Catalog integration signoff reference: <names>`. Only three per-name presence booleans and targeted reference values reach validation, never the aggregate variable map. Messages print names only, never values.

Post-deploy proof is operator/verifier-owned. Before the deploy request, paginate and reconcile production environment and repository variable names; read organization scope or mark it unknown, never absent. Bind the successful, executed Deploy Production job URL, conclusion and times to the deployed commit, running image digest and Helm revision. Do not capture from a mixed or unverified rollout.

Use the authenticated Catalog-view `GET /api/catalog/source-observations/integration-control-plane/rollout-evidence` directly. Do not load the Catalog Integrations page or substitute general readiness or Overview; those paths can contact providers for usage. If the provider-free endpoint is not deployed or cannot be read on the verified target, record the signoff evidence as missing and stop.

Retain the redacted `catalog-rollout-evidence/v1` policy timestamp, control IDs, states, severities, capabilities, and provider/profile/unit scopes, plus the effective decisions per provider and unit. The policy timestamp is not deployment identity. Expected recorded posture: Pokemon/Yu-Gi-Oh! `open/info` with tcgdex/ygoprodeck/ygojson import/promotion/reapply allowed, except import and promotion of `ygojson:yugioh:sealed-product:reference-data`; Lorcana `blocked/error`; Magic/One Piece admission unchanged. Reconcile drift without deleting variables. Do not retain credentials or signoff reference values. The deployed capture, not YAML or a trigger job, is the evidence for [#9421 Add per-game production signoff gates for Pokemon, Yu-Gi-Oh! and Lorcana while keeping provider stops](https://github.com/chase-sets/chase-sets/issues/9421) AC5; do not close [#9226 Enforce production signoff for Pokemon, Yu-Gi-Oh! and Lorcana](https://github.com/chase-sets/chase-sets/issues/9226) on merge alone.

To stop one game's own providers again, put them back in the three provider lists in `runtime-values.json` and release: `tcgdex` for Pokemon, `ygoprodeck,ygojson` for Yu-Gi-Oh!. The other game stays open, and so do that game's TCGplayer units; add those to the two unit lists to stop their imports and promotion too. No variable or data mutation is required, and Items already published stay. Capture the effective posture after the release. For a faster stop during an incident, use the emergency stop below.

A per-game production-signoff reference env var (named in each game section) must name the accepted provider-data approval and the game's UAT evidence before production-like writes are opened for that game.

### Credential posture

- Public transports (MTGJSON, Scryfall, TCGdex, YGOPRODeck, YGOJSON, LorcanaJSON, Lorcast) do not require credentials.
- Scrydex requires a shared runtime API key and team identifier in the API and worker environments that execute provider transport. Configure `SCRYDEX_API_KEY` and `SCRYDEX_TEAM_ID` once per environment for all Scrydex-backed product lines; do not create game-specific Scrydex secrets.
- TCGplayer needs no credential: Chase Sets never contacts TCGplayer servers and never stores or uses a TCGplayer cookie, session, or credential. Catalog credential readiness reports TCGplayer `not-required` with diagnostic `provider-retired`, never `configured`; see [TCGplayer boundary](#tcgplayer-boundary).

### Shared-provider handling (TCGplayer and Scrydex)

Provider-scoped controls accept one provider key, a comma-separated provider list, or `all`. Use the narrowest provider scope first so one provider can stop without stopping the others.

Because TCGplayer and Scrydex units serve more than one product line, do not use a broad TCGplayer or Scrydex enablement as proof that a specific game's units are approved. Production enablement for a game must name that game's unit/profile evidence, and shared-provider work must stay unit-aware so the other games' units remain independently governed.

| Control | Behavior | Code-supported reference |
| --- | --- | --- |
| Disabled provider adapter | Stops provider transport, provider option queries, and imports for the scoped provider; other providers continue unless also scoped. | `provider-adapter-disabled` in `catalog-integration-rollout-controls.ts`. |
| Dry-run-only control plane | Blocks import, promotion, reapply, and activation while leaving reads and dry-run evidence available. | `dry-run-only` in `catalog-integration-rollout-controls.ts`; production default when unset. |
| Imports disabled | Blocks import enqueue and import worker turns for the scoped provider; existing observations remain inspectable. | `imports-disabled` in `catalog-integration-rollout-controls.ts`. |
| Promotion disabled | Blocks single and bulk Source Observation promotion for the scoped provider; import and reapply stay governed by their own controls. | `promotion-disabled` in `catalog-integration-rollout-controls.ts`. |
| Reapply disabled | Blocks explicit and scoped reapply for the scoped provider; import and promotion stay governed by their own controls. | `reapply-disabled` in `catalog-integration-rollout-controls.ts`. |
| Provider API emergency stop | Blocks provider transport, provider option queries, and imports for the scoped provider during provider incidents; Catalog review of already-recorded observations can continue. | `provider-api-emergency-stop` in `catalog-integration-rollout-controls.ts`. |
| Provider option cache-only | Stops live option queries and serves only fresh or stale cached option pages. If no safe cached page exists, the provider option selector is unavailable. | `provider-option-queries-cache-only` in `catalog-integration-rollout-controls.ts` and cache metadata from provider option query responses. |

Operator-visible denial evidence uses `catalog_integration_rollout_control_denied`, `catalog-integration-rollout-control-denied`, the `controlId`, the affected provider, and the capability that was stopped. Do not treat disabled Admin buttons as the enforcement boundary; the server and worker controls enforce the stop.

### Emergency disablement pattern

Use the narrowest switch that stops the unsafe behavior:

- Provider outage, suspected auth leak, credit exhaustion, or unexpected high-call import plan: `CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP=<provider>`.
- One game unit only: `CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP_UNITS=<unit key>`.
- Stop live option queries while keeping cached choices visible: `CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES=cache-only`.
- Stop or cache-only one provider/product-line selector: `CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_DISABLED=<unit key>` or `CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_CACHE_ONLY=<unit key>`.
- A unit switch covers that unit's imports or option queries as listed for its control, and the provider's other units continue. A stopped unit is also left out of the provider list. A scope refresh, scheduled or run now, skips a stopped unit and still records the scope observations of the provider's other units. The run is recorded as failed with the control's message, and names the units it did not refresh, until the switch is cleared.
- Stop imports for one provider: `CATALOG_INTEGRATION_IMPORTS_DISABLED=<provider>`.
- Stop one import lane without blocking the same provider elsewhere: `CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED=<unit key>`.
- Stop writes into Catalog truth: `CATALOG_INTEGRATION_PROMOTION_DISABLED=<provider>`.
- Stop one promotion lane: `CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED=<unit key>`.
- Freeze reapply/replay: `CATALOG_INTEGRATION_REAPPLY_DISABLED=<provider>` or `CATALOG_INTEGRATION_REAPPLY_UNITS_DISABLED=<unit key>`.
- Freeze the whole control plane except dry-run evidence: `CATALOG_INTEGRATION_CONTROL_PLANE_MODE=dry-run-only`.

Operator-visible diagnostics may include provider key, unit key, readiness state, domain key, HTTP status class, retry outcome, and redacted diagnostic code. They must not include cookies, authorization headers, seller or account facts, prices, listings, raw request bodies, or raw response bodies.

### Credit-aware and bulk-first imports

For paid/credited transports (Scrydex), every request uses credits, so imports must be bulk-first and preflighted. Scrydex imports must use bulk/list/search pagination with the highest safe page size and minimal selected fields whenever the provider can return the required data for the selected source scope. Operators should reject or block an import plan that shows one-call-per-card, one-call-per-variant, or one-call-per-sealed-product behavior as the normal path; per-record fallback requires a visible reason and call impact before import.

A Scrydex import runs through a Scope Sync Batch, which holds its credit limit. Starting one directly, or retrying or resuming its job, answers `credit_limit_required`; retry the set in its batch instead. Confirming the same plan again while its batch is queued or running returns that batch. A batch that shares a set and its Scrydex unit with one still queued or running, or with a cancelled one whose import has not stopped yet, is refused with `scope_sync_batch_overlap` and that batch's id: wait until it has finished, or cancel it.

Before starting a Scrydex import from the shared Catalog importer, confirm:

1. Scrydex credential readiness is `configured`, with only a redacted secret reference shown.
2. Team, usage, credit, rate-limit, cache, and option freshness state are visible.
3. The selected source scope shows estimated request count and credit impact, or an explicit `estimate-unavailable` diagnostic with a reason.
4. The import plan names the selected provider, unit, profile version, and source scope.
5. The plan uses paginated bulk/list/search retrieval and minimal selected fields for the chosen import unit.

Integration health shows the cached Scrydex usage snapshot: credits as remaining of total, budget readiness, usage freshness with the last observed-at, and provider usage lag. Health reads at most one `/account/v1/usage` request per 15-minute window; Scrydex itself refreshes usage every 20-30 minutes and reports no update time, so lag is always `documented-window`. Scrydex reports credits consumed, overage credits consumed, and credits remaining for the current billing period, but no allowance: the allowance shown is consumed plus remaining while no overage was consumed, and is not reported otherwise. A response whose billing period does not cover the read is treated as not reported. A fresh balance without a reported allowance is shown but leaves budget readiness unknown, and Integration health shows the usage diagnostic for every budget that is not fresh and ready. Credit counts are non-negative safe integers; any other count, including a derived allowance past that range, is not reported. A stale snapshot keeps its last observed values and marks budget readiness degraded; after an hour without a successful read the balance is withheld as not reported. Not reported never means zero credits. Import preflight reads usage live and shows the estimate count or `estimate-unavailable` with its reason, the usage-check state, and any degraded diagnostic.

#### Scrydex usage launch gate

The bounded `scrydex-force-refresh-bounded` staging journey is the only route for refreshing the five accepted Scrydex option caches before cache capture. It reads the daily Integration health projection, requires fresh ready usage with a non-null allowance and at least 1,000 remaining credits, then makes one typed `sets` force-read per declared unit. The hosted runner records `scrydex-option-refresh/v1`; a refused or stopped run is diagnostic and must not be treated as a zero-credit result. It never refreshes cursors, provider-wide targets, TCGplayer, imports, previews, or confirmations.

The launch gate never authorizes a paid import. It refuses when the usage read is unchecked, older than 15 minutes, missing the remaining balance or the total allowance, or exhausted (a reported remaining balance of zero refuses whatever credit state accompanies it); otherwise it requires explicit operator confirmation. Launch evidence has two stages. Before merge, the committed fixture, derived unchanged through the production sanitizer from a real usage read, proves parser and gate behavior only. After staging deployment, the host dispatches an attributed verifier that binds the deployed Integration health `usageBudget` and a selected-scope Import preflight to a recorded no-launch decision; a standalone usage read or a replay is not a substitute. To derive the fixture:

1. In a checkout of the reviewed branch with dependencies installed, supply staging credentials only through `SCRYDEX_API_KEY` and `SCRYDEX_TEAM_ID`, and leave `CATALOG_PROVIDER_SEND_WINDOW_ENABLED` unset.
2. Run `node --import ./infrastructure/platform-runtime/typescript-resolver-register.mjs ./bounded-contexts/catalog/features/source-observations/api/providers/scrydex/usage-test-mode-probe.ts`. It sends one `/account/v1/usage` request (Scrydex tariffs it as one general credit; Scrydex documents no separate test-mode key) through the production adapter's redaction boundary and prints only the closed-schema fixture: observed-at, attempt state, lag category, credit counts and state, diagnostic code, `operatorConfirmation: "required"`, and `importAuthorization: "none"`.
3. Commit the printed JSON unedited as `usage.test-mode.fixture.json` beside the probe and run `usage-test-mode-capture.test.ts`. When the read is instead taken in-cluster with the runtime's own credentials, keep only the HTTP status, observed-at, and response body outside the repository and derive the fixture with the same probe's `--replay <capture.json>`, which runs the production adapter at the captured instant without sending a request. Record the observed-at, lag category, and gate decision in the launch issue; never paste credentials, account identifiers, URLs, or raw provider responses.

#### Retained Scrydex usage authority

Count quotes and admission spend only against retained usage authority. Each API replica retains every Scrydex usage read once, when the read completes, with its own attempt and response times. That includes the live read import planning makes. A cached read is never retained again. For the latest billing period, the authority holds the most conservative view of every read that returned values: the lowest allowance and remaining balance, and the highest consumption and overage. Usage only grows within a period, so replica clock order never raises headroom.

Only a complete read can open authority. A complete read reports the allowance, the remaining balance (within the allowance) and the billing period with its overage. A failed read, and a read missing any of those values, closes authority, although its adverse values (any overage, a lower balance) still count. Authority stays closed until a complete read strictly newer than the latest failed or incomplete one. Scrydex omits the allowance once overage starts, so in practice overage keeps authority closed.

A period counts as new only when it starts at or after the latest end ever reported for the held period. An overlapping period merges into the held one and never resets it, even when it reports an earlier end.

Authority stays closed or at zero for the rest of the billing period in three cases:

1. Any overage was reported for the period.
2. Retained reads contradict each other, with more consumed than the lowest allowance.
3. The summary row is unreadable.

Count quotes then refuse with no headroom, and no paid count request is sent. Operators cannot override this in Admin or MCP, and must not retry the quote hoping it reopens. Authority reopens on its own with the first complete read of the next non-overlapping billing period.

The safe default is to wait for the next billing period. Until then, operators continue zero-spend work and record the closure on the rehearsal issue.

The only earlier path is a human-only data repair that Todd must authorize for that environment, because it changes spend authority. Whoever holds that environment's database access does it, after Todd confirms the provider-side usage in the Scrydex dashboard. First export the slot's `usage` rows from `catalog_scope_sync_count_history` as evidence. Then remove only the rows shown to be wrong, and delete that slot's `catalog_scope_sync_count_usage_authority` row. The next retained read rebuilds the authority from the remaining history.

After a Scrydex import completes, record job id, provider key, unit key, profile version, source scope, actual request count, page count, cache hit/miss count, usage-check result, credit/rate/degraded diagnostics, bulk-first confirmation or documented per-record fallback reason, Source Observation counts, promotion preview counts, conflict counts, and duplicate-prevention outcomes.

When Scrydex readiness is degraded, credits are low, usage checks fail, rate limits are active, cache state is unavailable, or preflight estimates look too large: stop the affected Scrydex unit with `CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP_UNITS=<unit key>` or keep selectors cache-only with `CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_CACHE_ONLY=<unit key>`; do not start or resume imports until the Admin preflight shows the provider, unit, source scope, estimated request count/credit impact or `estimate-unavailable`, usage-check state, and bulk-first plan; prefer a smaller bulk/list/search source scope over per-record fallback; after recovery run a dry-run or smallest approved import and record the actual usage diagnostics; and escalate to provider-account review only with redacted usage summaries and provider-safe diagnostic codes.

### TCGplayer boundary

TCGplayer has no server transport and no session to rotate. Chase Sets never
contacts TCGplayer servers; any TCGplayer request must happen in the operator's
own browser. Pairing the operator extension hands it a grant that carries no
provider credential, and neither the grant nor the `not-required` /
`provider-retired` readiness proves that TCGplayer accepted anything; see
[TCGplayer Automation Operations](./tcgplayer-automation-operations.md#pairing).
The provider/unit emergency stops above remain available. A grant does not
clear a stop or approve another game's units; remove a stop only through the
approved incident/rollout workflow.

### Credential rotation (Scrydex shared secrets)

Rotate provider credentials from the approved secret-management UI and release control workflow only. Never paste secret values, team ids, account ids, request headers, or provider screenshots into runbook notes, issue comments, PR bodies, fixtures, logs, or audit evidence.

1. Activate a unit-scoped emergency stop for the affected Scrydex game unit from the release/Ops controls.
2. Confirm Integration health shows the intended provider/unit blocked and that the other games' TCGplayer and Scrydex units remain independently governed.
3. Replace the secret value in the secret-management UI, preserving the existing shared Scrydex secret names `SCRYDEX_API_KEY` and `SCRYDEX_TEAM_ID`.
4. Redeploy or restart only the affected runtime/worker environment through the normal platform UI.
5. Open Provider setup and Integration health in Admin and verify credential readiness is `configured` or `ready` with redacted references only.
6. Run a dry-run preflight for the smallest approved source scope and review estimated calls/credit impact or `estimate-unavailable`.
7. Remove the unit-scoped stop only after readiness, cache state, and usage diagnostics are visible and redacted.

### Image evidence operations

Only paid/marketplace provider image URI evidence approved by the provider-data signoff (for example Scrydex and TCGplayer) may enter the shared Catalog importer/review surfaces. Official validation-reference and fallback/community images remain comparison-only and must not be linked, cached, transformed, rehosted, or retained. Promotion must publish Chase Sets asset URLs from a Catalog-owned Product Asset Set, not provider image URLs. If an image is missing or from an unapproved source, keep the Source Observation reviewable and do not rehost it until the source is approved. A record's own date does not matter: Scrydex and Lorcast send the set's release date there, so an old set is not out-of-date evidence.

Retained Product Asset Sets follow `catalog-product-image-retention-v1`: preview assets expire after 90 days, staging/production assets are retained while referenced, and takedown/removal requests target deletion within 30 days after approval through the Catalog asset takedown path. Evidence packets may include provider key, source URL host/hash, source hash, Catalog storage key or public Chase Sets URL, image count, status, and redacted diagnostics. They must not include full provider image URLs, raw payload bodies, provider image bytes, provider screenshots, prices, inventory, quantities, seller/account facts, cookies, API keys, team ids, or console captures.

### Monitoring signals

During staging UAT and production launch, the Admin Integration health surface and the Catalog Integration Control Plane dashboard must show these signals without exposing provider cookies, account facts, raw payloads, or raw provider URLs:

| Signal | Operator source | Healthy launch expectation |
| --- | --- | --- |
| Provider availability | Integration health provider readiness and provider transport diagnostics. | Public providers are ready or not-required; credentialed providers are configured before live work. Provider-specific outages name only the provider and diagnostic code. |
| Option-query freshness, cache-only, and stale state | Import scope option selectors and Integration health option-query status. | Required selectors show fresh or accepted stale/cache-only state before import. Empty cache-only pages block selection. |
| Job lag | Import jobs activity and Integration health job progress. | Queued and running import/reapply/bulk review jobs advance, or show a clear blocked/stale state with the affected provider. |
| Failure rate | Integration job and bulk review terminal outcomes. | Failed import, reapply, promote, reject, and defer work stays at zero for the launch slice or is explained by reviewed diagnostics. |
| Blocked promotions | Promotion preview and review controls. | Blocked counts are reviewed before promotion; production promotion is not enabled while unexplained blocked counts remain. |
| Conflict counts | Conflict resolution workspace and promotion preview summary. | Provider disagreements have an owner decision or remain blocked from promotion. |
| Duplicate-prevention blocks | Source Observation review, dry-run evidence, and duplicate-prevention preview. | Duplicate blocks are expected, counted, and reviewed; repeated imports do not create duplicate Catalog Items or Products. |
| Emergency-stop state | Integration health rollout controls summary and provider readiness diagnostics. | Emergency stop is clear for normal launch, or active only for the intentionally stopped provider during a drill or incident. |

### Interface-only operator actions

Normal UAT and launch operations happen through the Chase Sets Admin interface: the Integrations Import workbench, Provider setup, Governance, Integration health, validation readiness, conflict resolution, lifecycle recovery, downstream read-model surfaces, and audit evidence views. Operators must not use handcrafted URLs, direct API calls, CLI commands, SQL, Postman, browser console commands, provider endpoints, or hidden routes for normal UAT actions.

1. Provider setup: review active profile versions, credential readiness, fixture coverage, dry-run readiness, and provider-data approval state for the game's providers.
2. Dry run / source-scope selection: open Provider setup or validation readiness, or the Integrations Import workbench, select the game, provider, unit, approved profile version, and source scope from guided controls, and review option freshness/cache state plus normalized facts, diagnostics, duplicate-prevention preview, conflict preview, source hash status, and redaction summary.
3. Preflight (credited providers): review request strategy, estimated request count, selected fields, cache/usage state, credit impact or `estimate-unavailable`, and per-record fallback diagnostics before starting a sync.
4. Import: start the import and follow the visible job card until it reaches a terminal successful, empty-change, blocked, or failed state.
5. Review: inspect Source Observation counts, diagnostics, conflict/duplicate outcomes, and normalized facts from the shared review surfaces.
6. Promotion and reapply: review the promotion preview for the selected scope, promote only the approved scope, then reapply through visible lifecycle controls (current-active-profile reapply or original-source-profile replay) when testing idempotence; use the visible job controls to cancel, retry, or resume.
7. Downstream smoke: verify the promoted/reapplied item or set appears in a representative downstream Catalog read model/UI through normal navigation.
8. Emergency stop and rollback: use the approved release/Ops control workflow to stop only the affected provider/unit, verify Integration health shows the rollout control active for that provider and not the others, continue only with read-only review of already-recorded observations until cleared, and use Provider setup lifecycle recovery to roll back the provider profile and verify rollback audit evidence before re-enabling imports or promotions.

### Staging UAT posture

Run UAT through Chase Sets screens and redacted job artifacts only. Confirm public-provider readiness is `not-required` and credentialed-provider readiness is `configured` with only redacted runtime secret references; keep provider option queries open only for the selected set scope; keep production dry-run and disable defaults unchanged unless the production signoff checklist is complete; and exercise disabled, dry-run-only, imports-disabled, promotion-disabled, reapply-disabled, provider emergency-stop, and cache-only option-query states for every backing provider through Admin surfaces only.

Record an interface-only packet that captures, per active provider/unit: provider key, unit key, profile version, selected scope/set label with source-specific identifiers redacted, readiness states, import job id, terminal job state, estimated (and where credited, actual) request/page/cache counts, bulk-first confirmation or redacted per-record fallback reason, Source Observation counts, promotion preview/result counts, conflict/duplicate outcomes, read-model visibility, and rollout-control proof that only the intended provider/unit is blocked or opened. Packets must not include API keys, team ids, account identifiers, raw usage responses, full provider URLs, raw provider payloads, provider imagery, provider screenshots exposing sensitive values, or console captures.

When a game shares transports, UAT must include the cross-game regression scopes named in that game's section, exercised through the same Admin importer controls, proving the other games' units remain governed independently.

### Whole-game rehearsal

Rehearse whole-game seeding on staging through the host-dispatched `Catalog Staging Provider UAT` workflow (`.github/workflows/catalog-staging-provider-uat.yml`), never by hand. Whole-game dispatches admit only the exact `https://admin.staging.chasesets.com` target before the credential-bearing job; the browser rechecks its effective origin before credential entry and each submission, refusing redirects. Every mutation goes through the Scope Sync Batches page, the scope page's **Promote all ready** toolbar and the Catalog Items bulk publish dialog; the journeys read back progress through the same Admin read routes those pages load. The journeys live in `deployables/corten-pilot/e2e/admin/catalog-staging-provider-sync.uat.spec.ts` and their decisions in `deployables/corten-pilot/e2e/admin/support/whole-game-rehearsal.ts`.

**Count preparation precedes each pass's preview and start.** Before step 1 below, the host runs the separate `Catalog Staging Count Preparation` workflow (`.github/workflows/catalog-staging-count-preparation.yml`) with that pass's `pass`, `product_domain` and `language_code`, exactly as the start dispatch will use them. It admits the exact reviewed SHA and staging origin before the credential-bearing job, signs in without a browser and never receives provider credentials. `mode=quote` buys no counts and normally makes no provider call. When the host opts in with `observe_usage=true`, the workflow uses the same staging Admin session to read the Catalog control-plane overview once before requesting the quote. Scrydex charges one general credit out of the 50,000-credit monthly allowance if the cached observation needs a provider request; a cache hit makes no provider request. To authorize another observation, use a fresh dispatch; GitHub reruns cannot reuse the opt-in. The receipt records only that observation was requested, its `observedAt` and its `attemptState`. If the observation is not `checked`, preparation stops with `usage-observation-not-checked` before requesting the quote. Without the opt-in, use the retained Admin usage observation as before.

The workflow requests one quote of the complete matching-scope selection (`set`, Pokemon `expansion`) and uploads one validated receipt, `artifacts/catalog-count-preparation/receipt.json`, showing the quote and membership fingerprints, expiry, roster and reuse, per-kind cost, P and cap. P is at most one cards and one sealed credit per set (Lorcana cards only), so P <= 2N; fresh reused counts cost zero. The host then posts the pre-spend notice with fresh Admin headroom and dispatches `mode=acquire` with its closed approval JSON: the quote id and fingerprints, pass, displayed P, per-kind cost, cap, expiry, and the authority fingerprint, headroom and observation time, plus (approval v2) the `periodReserve` for the current Scrydex billing period whose `runId` is the workflow `dispatch_id`; a v1 approval refuses before any request. Acquire first reads the quote's current net authority (retained usage less unreflected debits, batch reservations and quote allocations, never a usage refresh) and refuses without submitting unless the quote still matches the approval, is unexpired and untouched, its usage fingerprint is unchanged and current headroom covers all of P.

It then submits whole-quote admission once: under the account headroom lock the server holds all of P as one quote allocation before any debit or send only when the billing-period cap also admits it (`consumed + U + P <= 50,000` from the retained usage snapshot and the reserve), or refuses the submission (a cap refusal is `usage-period-cap`, and the v3 receipt records the decision once), so a race after the read costs one refused request and no spend. It reads the quote once more and records every debit the quote owns, whether complete, failed, uncertain or still acquiring, or marks the accounting unknown when it cannot be read; unknown is never zero spend. Acquire ignores `observe_usage`. Neither mode retries, follows redirects, or reads a second page. Operators must not rerun either mode; the runner enforces this restriction for quotes with `observe_usage=true`.

A validated `not-required` quote (no Scrydex units, or every count fresh and reused, so nothing is acquired) or a validated `complete` acquisition lets the pass continue, but neither is batch-ready. A validated `quoted` receipt continues only to the host's notice, approval and acquire dispatch. `refused`, `admission-refused`, `partial`, `failed`, `uncertain` and `readback-failed` stop with every possible-send debit retained; a later run needs fresh host authority, reconciled uncertainty and net headroom, never a top-up. Link the receipt in the domain packet. Preparation grants no batch spend or confirm authority. Counts must still be 0-15 minutes old at preview and confirm; a roster that expires stops rather than being split, trimmed or automatically reacquired. While a quote allocation still holds unused credits, a new batch reservation on that account is refused until the allocation ends or expires. Pass 2 needs its own preparation authority.

1. **Start.** Use the branch that matches provider participation:
   - **Without Scrydex.** Dispatch `journey_scope=full-game-start` with `product_domain`, an optional `language_code` (blank batches every language) and optional `budget` overrides (for example, `maxScopesPerTurn=2`); leave `scrydexRequestLimit=0`. The journey previews the matching scopes, records the plan fingerprint, scope count and per-provider units and planned requests, confirms, and records the `batch_id`. It refuses to confirm if any Scrydex units participate, even with a positive credited limit, or when the preview is empty or not confirmable.
   - **With Scrydex, preview only.** Dispatch `journey_scope=full-game-preview` with the same reviewed SHA, staging origin and whole-game selection as preparation. It never confirms, enqueues or acquires counts. Its redacted `previewed` receipt has no batch ID and records `preview.planFingerprint`, `preview.confirmAllowed`, `preview.scrydexRequestLimit` and the Scrydex row's `plannedRequests` estimate. Compute `L = ceil(1.25 x estimate)`. If the preview used a different credited limit (including a sizing preview at zero), dispatch another preview with `budget` set to `scrydexRequestLimit=L` and all other inputs unchanged. Only a confirmable preview whose own estimate yields its input L can be approved; the budget is part of the fingerprint.
   - **With Scrydex, decide and confirm separately.** Before approving, the host checks current staging Admin billing-period headroom covers L. L caps this batch's credited requests; batch confirm does not repeat the period-cap admission used for count acquisition. Record the decision on this pass for the exact preview and keep the same reviewed SHA, staging origin, selection and budget. Dispatch `journey_scope=full-game-confirm` with `approved_preview_fingerprint` from that receipt and `budget` including the approved `scrydexRequestLimit=L`. It re-previews live and confirms once only when the fingerprint and L match, the preview is confirmable, and the existing confirm form carries the same fingerprint and L. The server replans, checks the fingerprint and rereads the selected count sources under the account lock; its freshness rule refuses stale counts. The receipt does not expose an earliest count-source expiry. Stop on refusal or an unknown outcome; do not hand-confirm, rerun the confirm dispatch, or reuse the old decision. On success, take the `batch_id` from the confirm receipt.
2. **Settle.** Dispatch `journey_scope=full-game-settle` with that `batch_id`, repeatedly, until the receipt reports `settled` or `blocked`. Each dispatch acts on that batch only:
   - `queued`, or `running` without an open provider circuit: records progress and exits `running`.
   - `running` with an open circuit, `partial` or `failed`: with `retry_failed=true` retries each failed unit once and exits `running`; otherwise records the failures and continues to promotion.
   - `cancelled`: resumes only with `resume_cancelled=true`, otherwise exits `cancelled`.
   - `completed`, or continuing from the rows above: runs **Promote all ready** for each completed scope (adopting a promote job an earlier dispatch left running instead of duplicating active work), including approved-but-unapplied catch-up when no candidate is ready. A completed job with promotions is followed by another scope submission until a version-1 job reports zero promotions and no failures. Then it reads every completed promote job for those scopes, following the job list `cursor`, and reconciles application identities across retained and new history. Only completed `appliedCatalogItemId`/`appliedMode` facts supply blueprint filters; historical `catalogItemId` matches never do. The landed API exposes the absent stored legacy discriminator as `promotionApplicationVersion: null`; legacy approvals without a matching application remain unresolved. Malformed version-1 or conflicting facts refuse. Bulk publication filters drafts by blueprint, batch provider source and language. For each 40-item publication batch, the journey reads the complete publish preview before its confirm, withholds only `publication-precondition` candidates, and submits ready plus display-identity-blocked candidates; a blocked terminal receipt means drafts failed a publication precondition, usually a missing required Catalog field and otherwise an inactive or missing blueprint. See [#13119 Fill a promoted Catalog Item's missing required facts from another admitted source](https://github.com/chase-sets/chase-sets/issues/13119) for the follow-up source decision.
3. **Resume a killed dispatch.** Promotion and publication progress is server-side, so rerun `full-game-settle` with the same `batch_id`; a rerun after `settled` reports 0 promoted and 0 published. The operator owns how many retry and resume dispatches to spend; the journey never retries on its own.

A run fails closed, with no receipt, when it refuses, aborts publication, or finds promoted outcomes it cannot map to a Catalog Item (`promoted-catalog-item-unresolved`). A publication-precondition block is different: the settle journey classifies each batch of created drafts through the read-only publish preview, withholds only `publication-precondition` candidates and submits the rest (Catalog repairs display identity during publish; a draft that still does not publish refuses with `promoted-draft-not-published`), then uploads a schema-checked `blocked` receipt with the count and closed reason-code breakdown, then refuses with `promoted-drafts-blocked`. The receipt path is `artifacts/catalog-whole-game-rehearsal/receipt.json`; it carries the run identity, states, counts and applicable batch id and redacted preview — never titles, URLs, raw payloads or credentials. Each read checks the remaining dispatch deadline and has cancellation bounded to that budget. Incomplete history, item detail, recount or preview reads return `running`, never publish from incomplete evidence or claim `settled`; an initial interrupted batch read leaves `settle=null` rather than inventing batch facts. These limits stay inside the unchanged 60-minute workflow limit. Bounded `running` is not proof that repeated game-scale scans will converge; measure real staging read costs before proposing batching or persistent cursors.

## Magic

Magic Catalog sync draws from MTGJSON and Scryfall; TCGplayer remains a Magic provider key whose server transport is retired. The three Magic provider keys are `mtgjson`, `scryfall`, and `tcgplayer`; the production default for `CATALOG_INTEGRATION_IMPORTS_DISABLED`, `CATALOG_INTEGRATION_PROMOTION_DISABLED`, and `CATALOG_INTEGRATION_REAPPLY_DISABLED` is `mtgjson,scryfall,tcgplayer` when unset.

| Provider | Credentials | Role |
| --- | --- | --- |
| MTGJSON | None (public) | Set-reference data promoted into Reference Records (never plans Catalog Item commands). |
| Scryfall | None (public) | Card data. |
| TCGplayer | None; server transport retired (`provider-retired`) | Marketplace product ids, SKU mapping, sealed products; shared provider key. |

Operator notes:

- MTGJSON and Scryfall public transports do not require credentials; TCGplayer needs none because its server transport is retired, under the shared credential posture above.
- Staging UAT readiness check: MTGJSON and Scryfall are `not-required`; TCGplayer is `not-required` with diagnostic `provider-retired`, and that badge never proves that TCGplayer accepted anything. Keep provider option queries open only for the selected Magic set scope.
- MTGJSON set-reference promotion/reapply must keep the same Reference Record identity and plan fingerprint across repeated reapply; TCGplayer sealed-product reapply/retry must keep the same Catalog Item identity, SKU selected options, and plan fingerprint without creating a replacement Catalog Item.
- Post-UAT launch requires Magic production signoff evidence (provider policy approval, profile versions, dry-run/import/promotion outcomes, conflicts, duplicate-prevention blocks, emergency-stop proof, and redaction review) before production imports or promotions are enabled.

### Magic automated coverage map

Use this map when staging UAT records an expected failure mode. The automated tests do not replace interface UAT; they identify the code-level proof that the interface evidence should align with.

| UAT expected failure mode | Automated proof |
| --- | --- |
| An active Magic profile is missing an executable mapping contract, allows live provider calls in fixture gates, omits a required fixture flow, lacks a matching fixture case, or has profile validation errors. | `bounded-contexts/catalog/features/source-observations/api/providers/provider-integration-profiles.test.ts` -> `gates every active Magic profile version on executable fixture-backed mapping coverage`. |
| A partial Magic provider payload should block normalization with structured diagnostics instead of silently appearing promotable. | `bounded-contexts/catalog/features/source-observations/api/providers/provider-profile-contract-harness.test.ts` -> `classifies Magic fixture dry-runs as blocked, changed, ambiguous, promotable, and replay-safe`; backed by partial fixtures for MTGJSON, Scryfall, and TCGplayer Magic profile units. |
| Changed Magic provider payloads should move the source record hash while replay payloads keep the same source record hash and source mapping fingerprint. | `bounded-contexts/catalog/features/source-observations/api/providers/provider-profile-contract-harness.test.ts` -> `keeps replay deterministic while changed fixtures move the source hash`. |
| Ambiguous Magic rows should remain reviewable/blockable through duplicate-prevention policy instead of bypassing operator review. | `bounded-contexts/catalog/features/source-observations/api/providers/provider-profile-contract-harness.test.ts` -> `validates every executable profile against local golden fixtures without provider calls` and `classifies Magic fixture dry-runs as blocked, changed, ambiguous, promotable, and replay-safe`. |
| Promotable TCGplayer Magic sealed products should expose promotion command inputs, selected options, and duplicate-prevention evidence without pricing, inventory, seller, or secret facts. | `bounded-contexts/catalog/features/source-observations/api/providers/provider-profile-contract-harness.test.ts` -> `classifies Magic fixture dry-runs as blocked, changed, ambiguous, promotable, and replay-safe`; `runtime-promotion.test.ts` -> `promotes Magic sealed products with set fields and TCGplayer SKU selected options`. |
| MTGJSON set-reference promotion/reapply should never plan Catalog Item commands and should keep the same Reference Record identity and plan fingerprint across repeated reapply. | `bounded-contexts/catalog/features/source-observations/api/runtime-promotion.test.ts` -> `promotes MTGJSON Magic set-reference observations into Reference Records` and `reapplies promoted MTGJSON Magic set-reference observations without Catalog Item commands`. |
| TCGplayer Magic sealed-product reapply/retry should keep the same Catalog Item identity, SKU selected options, and plan fingerprint across repeated reapply without creating a replacement Catalog Item. | `bounded-contexts/catalog/features/source-observations/api/runtime-promotion.test.ts` -> `reapplies promoted Magic sealed products without replacing the Catalog Item or SKU options`. |

### Magic related docs

- [Catalog Integration Rollout Controls](../../bounded-contexts/catalog/docs/catalog-integration-rollout-controls.md)
- [Catalog Integration Credential Readiness](../../bounded-contexts/catalog/docs/catalog-integration-credential-readiness.md)
- [TCGplayer Automation Operations](./tcgplayer-automation-operations.md)

## Pokemon

Pokemon Catalog sync draws from TCGdex; TCGplayer remains a Pokemon provider key whose server transport is retired. Pokemon is the foundational importer baseline, so `CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE` must name the accepted provider-data approval and the regression-baseline UAT evidence (#2039, #2285, and milestone #50 `all-provider-regression`) before production-like Pokemon writes are opened. The Pokemon provider keys are `tcgdex` and `tcgplayer`.

| Provider | Credentials | Role |
| --- | --- | --- |
| TCGdex | None (public) | Card-print, series/expansion, language, and image-evidence data; bulk/list ingestion first. |
| TCGplayer | None; server transport retired (`provider-retired`) | Marketplace product ids, SKU mapping, sealed products; shared provider key. |

Operator notes:

- An import asks TCGdex for a set or card again when it answers 429, 502, 503, 504 or 520 to 524, or when the connection drops or times out: at most three more times, after about 1, 4 and 15 seconds, or after `Retry-After` up to 30 seconds. All pauses of one set together stay within two minutes. Every try counts as a request. After that the set fails and an operator can retry its unit. An import of a whole series or language reads the list of its sets before each set, by the same rule; if that list stays unavailable, the job fails. Any other refusal fails at once.
- TCGdex public transport does not require credentials; TCGplayer needs none because its server transport is retired, under the shared credential posture above.
- Because TCGplayer is shared with Magic, Yu-Gi-Oh!, One Piece, and Lorcana, do not use a broad TCGplayer enablement as proof that Pokemon TCGplayer units are approved; production Pokemon enablement must name the Pokemon unit/profile evidence, and the other domains' TCGplayer units must remain independently governed.
- Only TCGdex and TCGplayer Pokemon image URI evidence may enter the shared importer/review surfaces, and only when the provider-data signoff covers image evidence for that source. Official Pokemon (pokemon.com) images remain comparison-only.
- Pokemon is the shared regression anchor: every other product domain's UAT must repeat UI-only smoke proof for one Pokemon set through the same shared importer controls.

### Pokemon related docs

- [Catalog Integration Pokemon Production Signoff](../../bounded-contexts/catalog/docs/catalog-integration-production-signoff.md#pokemon)
- [Catalog Integration Rollout Controls](../../bounded-contexts/catalog/docs/catalog-integration-rollout-controls.md)
- [Catalog Integration Credential Readiness](../../bounded-contexts/catalog/docs/catalog-integration-credential-readiness.md)
- [TCGplayer Automation Operations](./tcgplayer-automation-operations.md)

## Yu-Gi-Oh!

Yu-Gi-Oh! Catalog sync draws from YGOPRODeck and YGOJSON; TCGplayer remains a Yu-Gi-Oh! provider key whose server transport is retired. `CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE` must name the accepted provider-data approval and milestone #44 (#2126) UAT evidence before production-like Yu-Gi-Oh! writes are opened. The Yu-Gi-Oh! provider keys are `ygoprodeck`, `ygojson`, and `tcgplayer`.

| Provider | Credentials | Role |
| --- | --- | --- |
| YGOPRODeck | None (public) | Card, printing, set, archetype, banlist/format, and image-evidence baseline; bulk/list ingestion first. |
| YGOJSON | None (public) | Structured set/product, sealed-product, and pack-metadata reference and normalization cross-check; set-file/bulk ingestion first. |
| TCGplayer | None; server transport retired (`provider-retired`) | Marketplace product ids, group/set identity, SKU mapping, condition/language/printing/edition variants, and price-reference evidence; shared provider key. |

Operator notes:

- YGOPRODeck and YGOJSON public transports do not require credentials; their normal path must be bulk/list/search or set-file first and must not make one provider call per card, printing, or sealed product.
- TCGplayer needs no credential because its server transport is retired; because it is shared with Magic, Pokemon, One Piece, and Lorcana, do not use a broad TCGplayer enablement as proof that Yu-Gi-Oh! TCGplayer units are approved, and the other domains' TCGplayer units must remain independently governed.
- Only YGOPRODeck and TCGplayer Yu-Gi-Oh! image URI evidence may enter the shared importer/review surfaces, and only when the provider-data signoff covers image evidence for that source. Official Konami database images remain comparison-only.
- Regression: repeat UI-only smoke proof for one Pokemon set, one MTG set, and one One Piece set through the same shared importer controls.

### Yu-Gi-Oh! related docs

- [Catalog Integration Yu-Gi-Oh! Production Signoff](../../bounded-contexts/catalog/docs/catalog-integration-production-signoff.md#yu-gi-oh)
- [Catalog Integration Rollout Controls](../../bounded-contexts/catalog/docs/catalog-integration-rollout-controls.md)
- [Catalog Integration Credential Readiness](../../bounded-contexts/catalog/docs/catalog-integration-credential-readiness.md)
- [TCGplayer Automation Operations](./tcgplayer-automation-operations.md)

## One Piece

One Piece Catalog sync draws from Scrydex; TCGplayer remains a One Piece provider key whose server transport is retired. `CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE` must name the accepted provider-data approval and #2285 UAT evidence before production-like One Piece writes are opened.

| Provider | Role | Operator note |
| --- | --- | --- |
| Scrydex | Preferred paid seed provider for One Piece cards, variants, expansions, sealed products, approved price-history evidence, and webhook freshness | Every request uses credits, so imports must be bulk-first and preflighted |
| TCGplayer | Marketplace product ids, group/set identity, SKU mapping, condition/language/printing variants, and price-reference evidence | Shared provider key with Magic; One Piece enablement must be unit-aware |
| Bandai official One Piece Card Game | Canonical validation reference only unless separate approval permits ingestion | Do not scrape or retain official text/images without approval |
| Fallback/community/free sources | Comparison-only or fallback evidence after source approval | Do not promote as default production authority |

Operator notes:

- Only Scrydex and TCGplayer One Piece image URI evidence may enter the shared importer/review surfaces, and only when the provider-data signoff covers image evidence for that source. Bandai official and fallback/community images remain comparison-only.
- Because TCGplayer is shared with Pokemon and Magic, do not use a broad TCGplayer enablement as proof that One Piece TCGplayer units are approved; production One Piece enablement must name the One Piece unit/profile evidence, and Pokemon and MTG TCGplayer units must remain independently governed.
- Regression: repeat UI-only smoke proof for one Pokemon set and one MTG set through the same shared importer controls.

### One Piece staging UAT evidence

The #2285 staging UAT must include selected One Piece, Pokemon, and MTG source scopes; Scrydex and TCGplayer readiness state; Scrydex credential, team, usage, credit/rate, cache, and option freshness state; preflight estimated Scrydex request count/credit impact or `estimate-unavailable` with a reason; actual Scrydex request count, page count, cache hit/miss count, usage-check result, and credit/degraded diagnostics; proof that Scrydex used bulk/search pagination and did not make one provider call per card, variant, or sealed product in the normal path; Source Observation counts, promotion preview/result, conflict/duplicate outcomes, and read-model visibility; TCGplayer external reference/SKU evidence without forbidden commerce facts; and screenshots or operator-visible artifacts for dry-run-only, emergency stop, imports-disabled, promotion-disabled, reapply-disabled, and cache-only option query states.

Record the proof as an interface-only packet with these sections:

- One Piece scope: provider key, unit key, profile version, source scope summary with source-specific identifiers redacted, readiness states, import job id, Source Observation counts, promotion preview/result counts, and read-model visibility.
- Scrydex usage summary: data class `provider-usage-summary`, estimated request count or `estimate-unavailable`, actual request count, page count, cache hit count, cache miss count, usage-check state, credit state, bulk-first confirmation or redacted per-record fallback reason, and redacted diagnostics.
- Regression scopes: one Pokemon scope and one MTG scope exercised through the same Admin interface controls, with provider key, unit key, profile version, import state, Source Observation counts, and promotion preview/result counts.
- Rollout controls: operator-visible proof that only the intended One Piece provider/unit is blocked or opened, including the shared TCGplayer regression that Pokemon and MTG units remain governed independently.

The packet must not include Scrydex API keys, team ids, account identifiers, raw usage responses, full provider URLs, provider-controlled labels, raw provider payloads, provider imagery, or screenshots that expose those values.

### One Piece related docs

- [Catalog Integration One Piece Production Signoff](../../bounded-contexts/catalog/docs/catalog-integration-production-signoff.md#one-piece)
- [Catalog Integration Data Governance](../../bounded-contexts/catalog/docs/catalog-integration-data-governance.md)
- [Catalog Integration Credential Readiness](../../bounded-contexts/catalog/docs/catalog-integration-credential-readiness.md)
- [Catalog Integration Rollout Controls](../../bounded-contexts/catalog/docs/catalog-integration-rollout-controls.md)
- [Catalog Integration Provider Transport Budgets](../../bounded-contexts/catalog/docs/catalog-integration-provider-transport-budgets.md)
- [TCGplayer Automation Operations](./tcgplayer-automation-operations.md)

## Lorcana

Disney Lorcana Catalog sync draws from LorcanaJSON, Lorcast, and Scrydex; TCGplayer remains a Lorcana provider key whose server transport is retired. `CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE` must name the accepted provider-data approval and milestone #50 UAT evidence before production-like Lorcana writes are opened.

| Provider | Role | Operator note |
| --- | --- | --- |
| LorcanaJSON | Free public baseline for Lorcana sets, cards, card metadata, image evidence references, and repeatable fixtures | Import selected sets from bulk set files; use all-cards data for option discovery |
| Lorcast | Free public supplemental card and set reference source, including set-scoped card payloads and TCGplayer ids where present | Respect published cache guidance; prefer cached set payloads and set-card endpoints over per-card calls |
| Scrydex | Paid supplemental source when its Lorcana coverage is better for cards, sealed products, variants, or image/price-history evidence | Every request uses credits, so imports must be bulk-first, preflighted, and credit-aware |
| TCGplayer | Marketplace product ids, group/set identity, SKU mapping, condition/language/printing variants, and price-reference evidence | Shared provider key with other games; Lorcana enablement must be unit-aware |
| Ravensburger official Lorcana | Canonical validation reference only unless separate approval permits ingestion | Do not scrape or retain official text/images without approval |

Operator notes:

- Active launch profiles are LorcanaJSON card/set reference data, Lorcast
  card/set reference data, Scrydex card/set reference data, and TCGplayer
  card/sealed-product source observations. The Scrydex Lorcana sealed-product
  profile is fixture-backed `test` lifecycle evidence only and must not be used
  as a production import choice or UAT launch scope until separately approved.
- LorcanaJSON and Lorcast public transports do not require credentials; their normal selected-set path must be bulk/list/search first. LorcanaJSON card and set imports use the selected set file and avoid per-card provider calls; Lorcast card imports use the selected set cards endpoint and selected-card imports still use the set-scoped cards endpoint and filter locally.
- Scrydex and TCGplayer are shared with other games, so do not use broad provider enablement as proof that Lorcana units are approved; production Lorcana enablement must name the Lorcana unit/profile evidence.
- Ravensburger is canonical validation reference only; do not scrape or retain official text/images without separate approval. LorcanaJSON also names pictures on Ravensburger's own host. Catalog does not ask for those, so a card that only LorcanaJSON supplies has no picture until Lorcast or Scrydex supplies one.
- Regression: repeat UI-only smoke proof for one Pokemon set, one MTG set, and one One Piece set through the same shared importer controls.

### Lorcana staging UAT evidence

Milestone #50 accepted the interface-only Lorcana launch proof on `0fc9f20279428b78d19c079cb61085a7f6d0cfd6`. The accepted evidence is:

- `lorcana-launch` run `28278540059`: all active Lorcana providers completed from the shared importer and downstream Catalog Items projection passed.
- second same-SHA `lorcana-launch` run `28278807826`: rerun idempotency proof passed and reached the same downstream projection.
- `all-provider-regression` run `28279080021`: Lorcana providers, One Piece Scrydex/TCGplayer, Pokemon TCGdex, and MTG MTGJSON completed through the same Admin importer; downstream Lorcana Catalog Items projection passed.

The downstream smoke row observed `Abu - Mischievous Monkey ... The First Chapter ... English Lorcana Card Print ... lorcanajson, tcgplayer ... draft`. The proof used Chase Sets screens and redacted workflow logs only; it did not use direct provider URLs, direct APIs, SQL, browser console commands, hidden routes, raw provider payloads, provider imagery, or secrets.

Future milestone #50 revalidation or rollback evidence should use the `lorcana-launch` journey from `deployables/corten-pilot/e2e/admin/catalog-staging-provider-sync.uat.spec.ts` plus the `all-provider-regression` journey, or an equivalent operator-recorded walkthrough through the same visible controls.

Record an interface-only packet with:

- LorcanaJSON card and set reference scopes: provider key, unit key, profile version, selected set label, import job id, terminal job state, estimated request count, Source Observation counts, and review/promotion summary.
- Lorcast card and set reference scopes: provider key, unit key, profile version, selected set label, cache guidance evidence, import job id, terminal job state, request estimate, Source Observation counts, and review/promotion summary where applicable.
- Active Scrydex Lorcana card/set scopes: shared credential readiness using `SCRYDEX_API_KEY` and `SCRYDEX_TEAM_ID`, usage/credit state, estimated and actual request/page/cache counts, bulk-first confirmation, selected fields, redacted diagnostics, job id, terminal state, and Source Observation counts. Do not include the gated Scrydex sealed-product test profile in launch UAT evidence.
- TCGplayer Lorcana card and sealed scopes: provider key, unit key, profile version, selected product line and set labels, job id, terminal state, external reference/SKU evidence without pricing, inventory, seller, or account facts.
- Downstream smoke: the promoted/reapplied Lorcana item or set visible through a representative Catalog read model/UI.
- Regression scopes: one Pokemon set, one MTG set, and one One Piece set exercised through the same Admin importer controls, with provider key, unit key, profile version, import state, Source Observation counts, and promotion preview/result counts.
- Rollout controls: operator-visible proof that dry-run-only, emergency stop, imports-disabled, promotion-disabled, reapply-disabled, and cache-only option query states block or open only the intended provider/unit.

The packet must not include Scrydex API keys, team ids, account identifiers, raw usage responses, full provider URLs, raw provider payloads, provider imagery, provider screenshots exposing sensitive values, or console captures.

### Lorcana related docs

- [Catalog Integration Lorcana Production Signoff](../../bounded-contexts/catalog/docs/catalog-integration-production-signoff.md#lorcana)
- [Catalog Integration Rollout Controls](../../bounded-contexts/catalog/docs/catalog-integration-rollout-controls.md)
- [Catalog Integration Credential Readiness](../../bounded-contexts/catalog/docs/catalog-integration-credential-readiness.md)
- [Catalog Integration Provider Transport Budgets](../../bounded-contexts/catalog/docs/catalog-integration-provider-transport-budgets.md)
- [Catalog Integration Data Governance](../../bounded-contexts/catalog/docs/catalog-integration-data-governance.md)
- [Catalog Integration Operations](./catalog-integration-operations.md)
- [TCGplayer Automation Operations](./tcgplayer-automation-operations.md)
