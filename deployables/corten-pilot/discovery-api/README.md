# Discovery read service

By default this binary serves only the Discovery suggestions API, plus Corten's runtime
and health paths. It is not part of a deployed image or routed in any
environment. At cutover, only GET and HEAD at the exact public suggestions
path may be moved here. Leave other paths and methods with the existing API
unless their contract is separately migrated.

Suggestions require `DISCOVERY_SUGGESTION_DATABASE_URL`. The service
does not use the platform API's database URL or fall back to a different role.
Startup verifies TLS and login before listening, with a five-second deadline.
`/health/live` checks the HTTP process. `/health/ready` must be able to read
the projected columns from both restricted views without fetching rows.
It returns HTTP 503 if either read fails or the combined check exceeds
Corten's 800 ms readiness deadline. That deadline does not apply to the
suggestion handler. A lost connection ends the process; a future deployment
must restart it rather than leave it serving on an unusable connection.

Setting a separate `DISCOVERY_ITEM_PAGE_DATABASE_URL` adds GET and HEAD on
`/api/marketplace/items/{id}` to this process only. Missing or whitespace-only
leaves that route unmounted. Neither login falls back to the other. The item
page opens its own verified connection before listening, with the same five-second
deadline; either driver's exit stops the service. Readiness still probes the
suggestion views only: the item reader has no cheap readiness method, and a
full item lookup would not establish access to all projections on a miss.

An independent `DISCOVERY_SIMILAR_ITEMS_DATABASE_URL` enables GET and HEAD at
`/api/marketplace/items/{id}/similar` only in this standalone process. An absent
or whitespace-only login leaves the route unmounted and ignores
`DISCOVERY_SIMILAR_ITEMS_SEMANTIC`. With a login, that setting must be exactly
`true` or `false` before startup; choose it to match whether the incumbent has
a retrieval provider. There is no inferred default. The reader uses the same
verified login deadline and fatal disconnect handling, with no fallback login
or additional readiness probe. No production configuration sets either variable;
this mount changes no grants, traffic selection or deployment. The host keeps its
existing sorted JSON object keys rather than enabling insertion-order maps for
every route; the detached similar-items crates keep their standalone defaults.

The literal `suggest` path belongs to the inner suggestions API. Other item
references use Discovery's item route and its Hono-compatible parameter decoder,
en-US ICU collation and exported English not-found message. GET and bodyless
HEAD preserve the public item status and JSON media type. Unlike Hono's bare
item route, Corten sends `Cache-Control: private, no-cache`, refuses an encoded static
prefix, and returns 501 for POST (no route in the app implements it), not Hono's 404.
Internal errors stay sanitized. This mount does not enable public selection,
provision views or grants, or establish restricted item-page readiness.

The disposable parity fixture tests each missing grant through the router and
compares successful reads to Hono. It also starts the server on a loopback
listener to verify readiness, the Hono GET result, a bodyless HEAD, consistent
reads across rebuilds without reconnecting, and exit after a database
disconnect. This does not verify live ingress or rollout. Stale vocabulary use is
logged without policy contents and measured by the existing
`chase_sets_platform_policy_stale_served_age_ms` histogram. Verify export
from the deployed service before moving traffic. The two public methods at the
suggestions route keep the existing HTTP request counter and duration
histogram, labeled only by method, route and status class.
When tracing is enabled, the service joins a valid incoming W3C trace, as
the incumbent API does. Trace context affects observability only.

`Dockerfile.corten-discovery-api` packages the standalone release binary as
a non-root image, without Node or a shell in the runtime. The API uses the
shared platform observability without its `web-ui` feature, so building the
service does not require exporting design tokens from the web apps. The build
checks static linkage and refuses to start with only the generic database variable,
with networking disabled. The trust root for the restricted Postgres login
must still be mounted at the approved connector path; system CA certificates
are not used in its place. No deploy workflow currently builds or runs this
image. Platform PR's `DB Profile Tests (discovery-parity)` job builds and tests
the local image on packaging or serving input changes. It does not publish it.
The job checks that the exact built image defaults to the non-root service
user and the expected binary before exercising its listener.

On a Linux runner with a local Docker daemon, pass the built image's exact
`sha256:` image ID as `DISCOVERY_SUGGESTION_PARITY_IMAGE_ID` when invoking
the existing disposable DB parity test. This replaces the loopback binary
check with a container serving on the same loopback interfaces. The test
never pulls an image. It mounts only the generated public CA, passes the
generated login by environment, and uses the production image's default
entrypoint and user. This checks the artifact, not the live ingress.
