# Catalog Integration Observability

Catalog Integration Control Plane observability covers provider adapters, provider option queries, Catalog Integration Engine workflows, durable import/reapply/bulk review jobs, Admin readiness, and Source Observation read-model freshness.

## Ownership

- Catalog owns Source Observation semantics, provider profile readiness, diagnostic codes, operator status concepts, job outcomes, and Admin health presentation.
- Provider adapters own transport facts: provider reachability, auth/session state, pagination, retry, rate-limit, cooldown, and typed payload acquisition diagnostics.
- Platform owns OpenTelemetry export, request/worker/projection metrics, trace propagation, logs, local LGTM stack, and generic durable job runtime behavior.
- Deployables wire the Catalog `sourceObservationTelemetry` host port to platform observability. Catalog does not import the OpenTelemetry runtime directly.
- Grafana owns telemetry visualization and alert history. The canonical dashboard is `Catalog Integration Control Plane` (`chase-sets-catalog-control-plane`); Admin links may deep-link there, but Admin must stay focused on readiness, blocked actions, durable jobs, and audit evidence.

## Metrics

Catalog Integration metrics use bounded labels only. Never label by account id, user id, job id, observation id, cache key, source URL, fixture path, raw provider value, credential name, token, email, address, card data, or payload body.

| Metric | Meaning | Labels |
| --- | --- | --- |
| `chase_sets_catalog_integration_option_queries_total` | Provider option query attempts, from the Catalog authoring API and from the worker's provider scope refresh. | `context`, `provider`, `query_kind`, `cache_status`, `cache_source`, `result`, `degraded`, `cache_only`, `force_refresh` |
| `chase_sets_catalog_integration_jobs_total` | Catalog integration job and bulk review work-unit outcomes. | `context`, `operation`, `job_kind`, `result` |
| `chase_sets_catalog_control_plane_events_total` | Import and promotion results that the Catalog workers record. | `context`, `event`, `provider`, `unit`, `scope`, `profile`, `job_ref`, `observation_status`, `observation_count`, `promotion_result`, `promotion_count`, `blocker_category`, `detour_target`, `detour_outcome`, `role_bucket`, `read_model_freshness` |

Related platform metrics remain authoritative for generic runtime health:

- `chase_sets_http_server_requests_total`
- `chase_sets_http_server_request_duration_ms`
- `chase_sets_worker_runs_total`
- `chase_sets_worker_run_duration_ms`
- `chase_sets_projection_pass_unfinished`
- `chase_sets_projection_pass_progress_timestamp_seconds`

## Logs And Traces

Catalog integration logs should use stable `type` fields and redacted evidence:

- Provider option queries: provider key, query kind, cache/degraded outcome, and diagnostic code only.
- Adapter readiness: provider key, unit key, readiness status, diagnostic code, and retry/cooldown seconds.
- Jobs: job kind, action, terminal status, counts, and diagnostic code. Do not log job payloads, raw provider responses, work-unit payloads, or source hashes when they can reveal provider payload content.
- Projection lag: projection name, read-model key, lag amount, and status.

Trace context is attached to event-store contexts where request flows already pass through platform observability. Durable worker turns should remain safe if telemetry export is unavailable.

## Control Plane Funnel Events

Workers record these events through the Catalog `sourceObservationTelemetry` host port and the `chase_sets_catalog_control_plane_events_total` metric:

| Event | Emitted From | Meaning |
| --- | --- | --- |
| `catalog_control_plane.import_completed` | Catalog integration job worker | Provider import reached a terminal successful or partial-success state. |
| `catalog_control_plane.import_failed` | Catalog integration job worker | A durable import job reached a failed state. |
| `catalog_control_plane.promotion_completed` | Bulk review worker | A promote work unit completed. |
| `catalog_control_plane.promotion_failed` | Bulk review worker | A promote work unit failed. |

The event dimensions are intentionally bounded:

- `provider`, `unit`, `scope`, and `profile` are sanitized tokens derived only from provider keys, ingestion-unit keys, safe route scope identifiers, and stable profile references.
- `job_ref` is `present` or `none`; raw job IDs stay in durable job evidence and must not become metric labels.
- `observation_status`, `observation_count`, `promotion_result`, and `promotion_count` are enum or count buckets, not raw Source Observation facts or provider values.
- `blocker_category` is one of `permission`, `rollout`, `readiness`, `active-job`, `missing-profile`, `missing-fixture`, `provider-transport`, `promotion-conflict`, `stale-context`, or `unknown`.
- `detour_target` and `detour_outcome` are `none` and `not-applicable` for what a worker records.
- `role_bucket` is a persona bucket when available and never a user, account, email, or membership identifier.

Example Prometheus funnel query path:

```promql
sum by (event) (
  increase(chase_sets_catalog_control_plane_events_total{
    context="catalog",
    event=~"catalog_control_plane.import_completed|catalog_control_plane.import_failed|catalog_control_plane.promotion_completed|catalog_control_plane.promotion_failed"
  }[24h])
)
```

## Status Alignment

Admin Control Plane statuses and production observability use the same concepts:

| Admin concept | Production signal |
| --- | --- |
| `ready` | no blocking diagnostics, recent successful query/job signals, projections inside fresh SLO |
| `degraded` | stale cache used, provider retry/cooldown, partial read model, job partial failures |
| `blocked` | activation/import/promotion/reapply intentionally stopped by diagnostic or rollout control |
| `lagging` | projection/read-model lag exceeds fresh budget but has recoverable checkpoint evidence |
| `unavailable` | provider/API/read model cannot answer safely; workflow must not continue |

The canonical diagnostic vocabulary remains [Catalog Integration Diagnostic Taxonomy](./catalog-integration-diagnostic-taxonomy.md). Read-model freshness budgets remain [Admin Control Plane Read-Model SLOs](./admin-control-plane-read-model-slos.md). First-slice provider transport reliability categories, blocker mapping, proof criteria, and performance budgets are documented in [Catalog Integration Provider Transport Budgets](./catalog-integration-provider-transport-budgets.md).

## Magic Launch Monitor

Staging UAT and production launch for MTGJSON, Scryfall, and TCGplayer must monitor the same bounded signals in Admin and Grafana:

| Launch signal | Admin evidence | Telemetry or metric evidence |
| --- | --- | --- |
| Provider availability | Integration health provider readiness, credential readiness, transport readiness, and latest provider diagnostic by provider/unit. | Provider option query result labels, adapter diagnostics, request/worker metrics. |
| Option-query freshness and cache-only/stale state | Import scope option selectors show cache status, stale window, cache-only state, degraded state, and unavailable empty-cache state. | `chase_sets_catalog_integration_option_queries_total` labels `cache_status`, `cache_source`, `result`, `degraded`, `cache_only`, and `force_refresh`. |
| Job lag | Import jobs and bulk review job cards show queued/running age, progress, active-job conflicts, stale job state, and terminal status. | `chase_sets_catalog_integration_jobs_total`, worker processed counts, worker duration, and projection freshness metrics. |
| Failure rate | Failed import, reapply, promote, reject, and defer outcomes are visible in job cards and health triage. | `chase_sets_catalog_integration_jobs_total` by `job_kind` and `result`, plus control-plane events `import_failed` and `promotion_failed`. |
| Blocked promotions | Promotion preview shows blocked counts and blocker categories before writes. | None; read the promotion preview. |
| Conflict counts | Conflict resolution workspace and Source Observation review show conflicting counts and evidence summaries. | None; read the workspace and the review. |
| Duplicate-prevention blocks | Source Observation review and the promotion preview show duplicate candidates and the blocking rule. | Bounded control-plane promotion count buckets; do not export raw duplicate evidence lists as metric labels. |
| Emergency-stop state | Integration health rollout controls summary shows `provider-api-emergency-stop` active for the intended provider scope only. | Rollout denial evidence with `metricKey="catalog.integration.rollout.provider_api_emergency_stop"` and `blocker_category="rollout"`; provider keys remain bounded labels. |

Launch monitoring is passing only when the three providers are distinguishable by bounded provider key, no signal requires raw provider payloads or credentials to diagnose, and a single-provider stop is visible without hiding the readiness of the other two providers.

## Alert Starters

Start with low-noise alerts and tune thresholds after production baselines:

- Provider option query failures: elevated `result="failure"` by provider/query kind over 15 minutes.
- Stale/cache-only option queries: elevated `degraded="true"` for required import selectors.
- Integration job failures: any sustained `operation="integration-job", result="failed"` for active provider imports or reapply.
- Bulk review failures: sustained `operation="bulk-review-work-unit", result="failed"` for promote/reject/reapply.
- Worker starvation: Catalog job runner processed count stays zero while active work units or queued jobs exist.
- Read-model lag: Source Observation, profile section, audit, or projection-lag views exceed SLO `staleAfterSeconds`.
- Adapter auth failure: credential-readiness diagnostics show missing, expired, revoked, invalid, or authentication-failed states.

Alerts should route to Catalog/Ops first. Provider policy/legal review is required before changing retention or exposing additional provider evidence.

The starter Grafana rules live in `infrastructure/observability/stack/grafana/provisioning/alerting/catalog-integration-alerts.yml`. Keep alert labels bounded and tune thresholds in Grafana/observability provisioning, not in Admin UI copy.

## Redaction Rules

- Logs and metrics may include provider key, query kind, unit key, profile version, diagnostic code, severity, status, and bounded retry/cooldown values.
- Logs and metrics must not include provider credentials, cookies, auth headers, raw payloads, payload body values, source URLs that contain secrets, customer data, seller data, price/inventory facts, job ids, observation ids, selected observation id lists, free-form operator text, or cache keys.
- Diagnostic evidence follows [Catalog Integration Data Governance](./catalog-integration-data-governance.md).

## Verification

Release verification should include:

- option-query metrics for cache hit, live success, stale fallback, cache-only, and unavailable/failure paths when practical;
- job metrics for import/reapply and bulk promote/reject/reapply terminal outcomes;
- control-plane metrics for import completion/failure and promotion completion/failure;
- platform worker/request/projection metrics still present in Grafana/Prometheus;
- runbook links available from release notes and docs map;
- redaction checks proving provider credentials and raw payload data are absent from logs and metric labels.
- provider proof evidence that links at least one degraded transport condition to the canonical workbench `providerTransport` and blocker categories from [Catalog Integration Provider Transport Budgets](./catalog-integration-provider-transport-budgets.md).
