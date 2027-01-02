# UCP Agent Commerce Runbook

## Smoke Checks

Check profile discovery:

```powershell
Invoke-RestMethod http://localhost:7712/.well-known/ucp
```

Check REST transport:

```powershell
Invoke-RestMethod http://localhost:7712/ucp/v1
```

Check MCP tool listing:

```powershell
Invoke-RestMethod http://localhost:7712/ucp/mcp -Method Post -ContentType "application/json" -Body '{"jsonrpc":"2.0","id":"tools","method":"tools/list"}'
```

Check the native Chase Sets MCP bridge. Anonymous discovery should be rejected:

```powershell
Invoke-RestMethod http://localhost:7712/mcp -Method Post -ContentType "application/json" -Body '{"jsonrpc":"2.0","id":"tools","method":"tools/list"}'
```

With a platform session token and the session account id, discovery should list the serviceable Inventory import tools and the safe source read should return import-source profiles:

```powershell
$headers = @{ Authorization = "Bearer <session-token>" }
Invoke-RestMethod http://localhost:7712/mcp -Method Post -ContentType "application/json" -Headers $headers -Body '{"jsonrpc":"2.0","id":"tools","method":"tools/list"}'
Invoke-RestMethod http://localhost:7712/mcp -Method Post -ContentType "application/json" -Headers $headers -Body '{"jsonrpc":"2.0","id":"sources","method":"tools/call","params":{"name":"inventory.list-import-sources","arguments":{"accountId":"<account-id>"}}}'
```

## Platform Profile Negotiation

REST operations read `UCP-Agent: profile="https://platform.example/profile.json"` and the `Idempotency-Key` header. MCP operations read `params.arguments.meta["ucp-agent"].profile` and `params.arguments.meta["idempotency-key"]`. MCP protocol metadata stays at `params._meta`; it is not UCP request metadata. Handlers receive arguments without `meta`. Signed MCP writes also carry `UCP-Agent`; argument and header profiles must agree, as must retry keys supplied in both locations.

Negotiation runs before handlers and idempotency reservations, regardless of whether an access token is valid, invalid, or missing. Failures are `invalid_profile_url` (REST 400), `profile_unreachable` (424), `profile_malformed` (422), `version_unsupported` (422), and `rate_limited` (429 with `Retry-After`). MCP returns `-32001` with `error.data.code`; `rate_limited` also answers HTTP 429 there. An incompatible operation capability returns REST 200 or an MCP result with `capabilities_incompatible`, without an effect. After negotiation, an OAuth actor's claimed profile must equal its grant's profile; mismatch returns REST 403 or MCP `-32000` with `profile_mismatch`. Disagreeing retry keys return `idempotency_key_mismatch`.

The shared negotiation/signature resolver uses HTTPS without redirects, validates every DNS address and pins the connection to a public address while retaining Host and SNI. It has a 5-second total deadline, a 128 KiB body limit, four concurrent resolutions and 60 fetch starts per rolling minute per process. Concurrent requests for one URL share resolution. One client address can start 10 fetches a minute (`ucp.profile-fetch.ip`, counted per process); a profile that is already kept or being fetched does not count. Only valid profiles are persisted for 300 seconds; failures are not cached. At most 1,000 unexpired profiles are kept. Past that, a new profile is used for its request and not stored. Each time a profile is kept, up to 100 expired rows are removed, the longest expired first. Failure logs contain the kind and host, never the raw exception or full profile URL.

Two intentional Chase Sets extensions allow profile-less callers:

- Public, read-only catalog search and lookup work on REST and MCP. REST checkout and order operations still require a profile.
- `/ucp/mcp` is the buyer connector: profile-less checkout/order calls follow normal OAuth handling, with `authentication_required` and `mcp/www_authenticate` for unauthenticated callers. Authenticated buyers use the business capability set without fetching a profile. A supplied or malformed profile never falls back to this extension.

`pnpm run smoke:platform` checks profile-less REST checkout rejection and profile-less catalog success. Pre-merge proof belongs to exact-head hosted `Compose Boot Smoke`; the first post-merge staging smoke supplies deployed proof.

## Answers To Agents

JSON answers under `/mcp` and `/ucp`, and those of any other route called with an agent's grant, never carry a payment provider's client secret or the provider's own address for a payment that waits for its buyer: `processor_client_secret`, `processor_redirect_url`, `payment_authentication_url` and the address in `buyer_action` stay with `null`. Any other address that carries a client secret is `null` as a whole. `createAgentAnswerMiddleware` does this once for the whole platform API.

While a payment waits for confirmation, `payments.get-payment` and the payment resource give `payment_page_url`, the payment's page on the marketplace (`/account/payments/<paymentId>`). The agent gives the buyer that address; the buyer signs in there and pays, or finishes what the bank asks for. The hosted page of `payments.start-payment-method-setup` is not a payment and stays in its answer.

An MCP tool or resource answers a provider's failure in Chase Sets' own words. The kind of failure and the provider's status and code are in the API log under `failed at a provider`, without the provider's text, and the audit reason is `provider-error` unless the tool keeps its own.

## ChatGPT App Connector

ChatGPT now calls connectors "apps." Configure Chase Sets as a data-and-action ChatGPT app from the remote MCP endpoint:

- MCP endpoint: `https://<marketplace-host>/ucp/mcp`
- Supported auth mode: Mixed Authentication
- OAuth issuer metadata: `https://<marketplace-host>/.well-known/oauth-authorization-server`
- OAuth authorization endpoint: `https://<marketplace-host>/ucp/oauth/authorize`
- OAuth token endpoint: `https://<marketplace-host>/ucp/oauth/token`

For local smoke tests, use the sandbox platform API host:

```powershell
$body = '{"jsonrpc":"2.0","id":"init","method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"chatgpt-smoke","version":"0.1.0"}}}'
Invoke-RestMethod http://localhost:6362/ucp/mcp -Method Post -ContentType "application/json" -Body $body
```

Verify the MCP protocol matrix. Both native `/mcp` and UCP `/ucp/mcp` support legacy `initialize` for `2025-06-18` and `2025-11-25`, plus handshakeless stateless requests for `2026-07-28`. Their request policies share `infrastructure/platform-runtime/mcp-protocol.ts`; native response contracts remain unchanged.

```powershell
$authHeaders = @{ Authorization = "Bearer <session-token>" }

$init20250618 = '{"jsonrpc":"2.0","id":"init","method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-smoke","version":"0.1.0"}}}'
Invoke-RestMethod http://localhost:6362/mcp -Method Post -ContentType "application/json" -Headers $authHeaders -Body $init20250618
Invoke-RestMethod http://localhost:6362/ucp/mcp -Method Post -ContentType "application/json" -Body $init20250618

$init20251125 = '{"jsonrpc":"2.0","id":"rev-20251125","method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"mcp-smoke","version":"0.1.0"}}}'
Invoke-RestMethod http://localhost:6362/mcp -Method Post -ContentType "application/json" -Headers $authHeaders -Body $init20251125
Invoke-RestMethod http://localhost:6362/ucp/mcp -Method Post -ContentType "application/json" -Body $init20251125

$meta20260728 = @{
  "io.modelcontextprotocol/protocolVersion" = "2026-07-28"
  "io.modelcontextprotocol/clientInfo" = @{ name = "mcp-smoke"; version = "0.1.0" }
  "io.modelcontextprotocol/clientCapabilities" = @{}
}
$statelessHeaders = @{
  Authorization = "Bearer <session-token>"
  "MCP-Protocol-Version" = "2026-07-28"
  "Mcp-Method" = "tools/list"
}
$statelessBody = @{
  jsonrpc = "2.0"
  id = "tools-20260728"
  method = "tools/list"
  params = @{ _meta = $meta20260728 }
} | ConvertTo-Json -Depth 8
Invoke-RestMethod http://localhost:6362/mcp -Method Post -ContentType "application/json" -Headers $statelessHeaders -Body $statelessBody
Invoke-RestMethod http://localhost:6362/ucp/mcp -Method Post -ContentType "application/json" -Headers $statelessHeaders -Body $statelessBody
```

Expected result: both endpoints' `initialize` returns the requested legacy revision for `2025-06-18` and `2025-11-25`. Stateless `2026-07-28` requests must not call `initialize`; each request includes `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` for tool/resource targets. Native `/mcp` requires client info/capabilities in `_meta` or its supported client headers. Modern `/ucp/mcp` requires protocol version and client capabilities in `_meta`, ignores the capability header, and makes client info optional. Every modern UCP result includes `_meta["io.modelcontextprotocol/serverInfo"]`; `server/discover` returns `supportedVersions` (`2026-07-28`, `2025-11-25`, `2025-06-18`) and tools/resources capabilities. The platform must not require or return `Mcp-Session-Id`.

On `/ucp/mcp`, only per-request `_meta` protocol version selects modern semantics; a header alone never does. Header-only `2026-07-28` and unknown revisions keep the legacy HTTP 400 / `-32004` response, and legacy `initialize` naming `2026-07-28` still downgrades to `2025-06-18`. Keep legacy `initialize` for deployed ChatGPT and Claude connectors. **Re-open trigger:** drop it once #9459 and #9456 record that no target host uses it. The pinned MCP SDK is legacy evidence; test modern UCP with a scripted HTTP client using raw JSON-RPC.

Verify ChatGPT-compatible tool metadata:

```powershell
$tools = Invoke-RestMethod http://localhost:6362/ucp/mcp -Method Post -ContentType "application/json" -Body '{"jsonrpc":"2.0","id":"tools","method":"tools/list"}'
$tools.result.tools | Select-Object name,securitySchemes,annotations
```

MCP `2025-11-25` browser transport requirements are enforced on both MCP facades. Browser calls with a hostile `Origin` return HTTP 403; no-`Origin` server-to-server calls remain valid. Allowed Chase Sets browser origins receive explicit CORS headers for JSON-RPC, authorization, idempotency, signature, and MCP protocol/routing headers. Both endpoints accept the legacy revisions after initialization and `2026-07-28` with per-request metadata. Modern UCP decodes `=?base64?...?=` UTF-8 `Mcp-Name` values before comparing them with the tool name or resource URI; malformed encoding fails closed. Native `/mcp` retains its raw header comparison.

Native and UCP tool listings include MCP standard annotations. Read-only tools set `readOnlyHint`; destructive tools set `destructiveHint`; write tools protected by platform idempotency set `idempotentHint`. The richer Chase Sets guardrail metadata remains in `annotations` for operator review and packaging.

Verify a public catalog call returns `structuredContent`:

```powershell
Invoke-RestMethod http://localhost:6362/ucp/mcp -Method Post -ContentType "application/json" -Body '{"jsonrpc":"2.0","id":"search","method":"tools/call","params":{"name":"search_catalog","arguments":{"query":"charizard","limit":3}}}'
```

JSON-RPC MCP transport status convention: legacy `/ucp/mcp` and native `/mcp` return HTTP 200 with an in-band JSON-RPC `error` object for application errors such as unknown methods, unknown tools/resources, missing idempotency keys, signature rejection, authorization denial, and idempotency conflicts. Modern `/ucp/mcp` returns HTTP 404 / `-32601` for unknown methods, HTTP 400 / `-32022` with `{supported, requested}` for unsupported metadata versions, HTTP 400 / `-32020` for missing or mismatched routing/protocol headers, and HTTP 400 / `-32602` for invalid per-request metadata. Native `2026-07-28` header mismatches retain `-32001`. Other application-error behavior, signed-write, OAuth, and idempotency checks are unchanged across UCP eras.

MCP protocol revision decision, 2026-07-07: native `/mcp` advertises `2025-06-18`, `2025-11-25`, and `2026-07-28`. The first two revisions keep the legacy handshake path; `2026-07-28` is request-scoped and must not rely on session affinity. Extension negotiation is scaffolded through `capabilities.extensions`, but Tasks (`io.modelcontextprotocol/tasks`) and MCP Apps (`io.modelcontextprotocol/ui`) are advertised only when the owning slices provide real handlers/resources. Operator review remains required when the public final `2026-07-28` specification page is published; as of 2026-07-07, the public Model Context Protocol specification site still exposes `2025-11-25` as the latest stable revision, so this implementation follows issue #3767 and the finalized stateless/header/error-code SEPs.

Primary references:

- `2026-07-28` stateless migration issue: https://github.com/chase-sets/chase-sets/issues/3767
- SEP-2575 stateless MCP transport
- SEP-2243 HTTP header standardization
- SEP-2164 resource-not-found `-32602` error code
- SEP-2133 MCP extensions
- `2025-11-25` changelog: https://modelcontextprotocol.io/specification/2025-11-25/changelog
- `2025-11-25` lifecycle: https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle
- `2025-11-25` authorization: https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization
- `2025-06-18` baseline: https://modelcontextprotocol.io/specification/2025-06-18

MCP tool calls are concurrency-limited before handler execution by the platform realtime limiter. Production-like deployments should keep `REALTIME_STREAM_LIMITER=postgres` or `redis`; local mode uses in-memory process limits. Tune `MCP_MAX_CONCURRENT_TOOL_CALLS`, `MCP_MAX_CONCURRENT_TOOL_CALLS_PER_PRINCIPAL`, `MCP_MAX_CONCURRENT_WRITE_TOOL_CALLS_PER_PRINCIPAL`, and `MCP_MAX_CONCURRENT_EXTERNAL_PROVIDER_TOOL_CALLS_PER_PRINCIPAL` when staging evidence shows legitimate agent fan-out needs more headroom. Limit rejections return a clear MCP error and are logged through native MCP audit or the UCP observer.

The platform smoke script checks native `/mcp` anonymous discovery on every run. When admin credentials produce a session with an account id, or `SMOKE_NATIVE_MCP_ACCOUNT_ID` is supplied, it performs authenticated native discovery and the safe `inventory.list-import-sources` read across the `2025-06-18`, `2025-11-25`, and `2026-07-28` native MCP matrix with the same deployment.

### Which server answers `/mcp`

Two servers can answer a native `/mcp` request. The API's native host stands in front and sends on what it does not answer. It answers once `agent-tools` is in `PLATFORM_API_NATIVE_CONTEXTS`, which staging and previews have and production does not. Then:

1. It answers discovery, the lists, and every call of a tool whose routes it answers itself. What `PLATFORM_API_NATIVE_EXCEPT` names is left to the TypeScript API, and with a route every tool that does the same. `<context>:writes` leaves all changes of a context.
2. Everything else goes to the TypeScript API as it came: the other tools, requests of web pages, and bodies over 64 KiB. [What agents find](../../deployables/platform-api/native/README.md#what-agents-find) lists both.
3. Both keep one audit log, one count of calls that run at once and one record of idempotency keys, so a call that is repeated after the switch is not made twice. How often a grant used a write tool is counted in each process.

To see who answered a call, look for its `mcp.audit.record` line: it is in the log of the container `platform-api-native` or of `platform-api`. A call that fails is an HTTP 200 with an error inside, so the alert on HTTP errors stays silent. Compare `chase_sets_mcp_audit_records_total` by `outcome` before and after a release that changes who answers.

To hand `/mcp` back, take `agent-tools` out of the contexts in `scripts/render-platform-helm-values.mjs`, render the values and release them. To hand back one tool, name its route in the exceptions there; the route itself and every other tool that needs it then go back with it. There is no data to convert.

Account-scoped checkout and order calls require the OAuth access token issued by `/ucp/oauth/token`. If ChatGPT calls `complete_checkout` or `cancel_checkout` with OAuth but without UCP HTTP Message Signature headers, the runtime must return a trusted checkout handoff and must not create orders, payments, or spend authorizations.

## Signed Checkout Writes

Checkout write requests must include:

- `UCP-Agent`
- `Signature-Input`
- `Signature`
- `Content-Digest`
- `Idempotency-Key`

Current runtime verifies required headers, SHA-256 body digest, and replay/idempotency before invoking checkout write handlers. Production platform-api composition must bootstrap `platformUcpRuntimeSchemaSql` and wire the Postgres-backed UCP idempotency store and profile/key cache from the platform control database. Route creation fails outside the test runtime when a UCP REST or MCP mount omits the durable idempotency store. When configured with a UCP profile/key resolver, it also verifies RFC 9421 HTTP Message Signatures against the signer's public key.

## Business Signing Keys

Configure the business signing key to publish it in `/.well-known/ucp`:

- `UCP_BUSINESS_SIGNING_KEY_ID`: current business signing key id, for example `merchant-2026-q2`.
- `UCP_BUSINESS_SIGNING_ALG`: `ES256`, `ES384`, or `ES512`; prefer `ES256`.
- `UCP_BUSINESS_SIGNING_PRIVATE_JWK`: EC private JWK for the current signing key. Keep it in environment-scoped secrets.
- `UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS`: JSON array of previous public JWKs retained during rotation.

After restart, verify `/.well-known/ucp` includes `keys` with public JWKs only. The runtime publishes the key set and signs no UCP response with it.

Rotate by adding the current public key to `UCP_BUSINESS_SIGNING_PREVIOUS_PUBLIC_JWKS`, installing the new private JWK and key id, deploying, then removing old public keys. A previous key is an EC key with an id (`kid`) in printable ASCII. It may name `alg`, which has to be the one of its curve, and `use`, which has to be `sig`. Staging's release refuses one with any other member.

The native API host never gets the private key. It answers `/.well-known` in previews and staging (`agent-documents` in `PLATFORM_API_NATIVE_CONTEXTS`) and reads the public JWKs to publish from `UCP_BUSINESS_SIGNING_PUBLIC_JWKS`, a JSON array with the current key first, or `[]` without a key. Nobody sets that one. The step that applies staging's runtime Secret works it out from the settings above (`scripts/lib/ucp-public-signing-keys.mjs`), so `keys` is the same whichever host answers. If the settings can't give public keys and nothing else, the step fails and leaves the Secret as it was: its message names the setting to correct. An older release that is deployed again writes the Secret without this value; until the next release the native host then leaves `/.well-known/ucp` to the TypeScript API. Previews sign with no key. Production's profile still comes from the TypeScript API.

To hand `/.well-known` back to the TypeScript API in staging, take `agent-documents` out of `nativeApiContexts` in `scripts/render-platform-helm-values.mjs` and render the values again. `GET /.well-known/ucp` among `nativeApiStagingExcept` hands back the profile alone.

## Forward Readiness Posture

General UCP response signing is deferred for v1, and no UCP response, including checkout, is signed. Operators should not promise signed UCP responses; protected writes rely on signed requests, digest verification, OAuth scope, durable idempotency, and audit evidence.

No agent completes a checkout headlessly. `complete_checkout` changes nothing, for signed agents and OAuth ChatGPT calls alike: while the checkout can still be paid it answers `requires_escalation` with a `continue_url`. It creates no order or payment, and it uses neither a saved checkout instrument nor an agent-provided payment instrument such as a Stripe shared payment token.

Check OAuth metadata:

```powershell
Invoke-RestMethod http://localhost:7712/.well-known/oauth-authorization-server
```

OAuth identity linking requires Authorization Code with PKCE S256. Token refresh rotates the refresh token on every successful refresh.

Authorization GET must redirect to `/account/agents/consent` (or `/sign-in` with the authorize return path), never directly to a callback with a code. Consent displays the client-provided name, redirect origin, active account, and grouped scope labels. Approve or Deny submits a native same-origin POST; only Approve can issue a code. Deny preserves state and returns `access_denied`. A stale, used, foreign-session, or switched-account token must be rejected without a client redirect. Restart from the agent after the ten-minute expiry. Switching accounts restarts authorize and requires a new consent decision. Agent-bearer and guest-checkout actors must sign in interactively instead.

### Operator Connection

Use an operator-only connection for platform administration; do not combine `operations:*` with commerce scopes. The signed-in user must have an active `platform-admin` membership for the selected account and interactive authentication no older than ten minutes. Operator grants expire seven days after approval.

Codex:

```powershell
codex mcp login <name> --scopes "operations:write"
```

Claude Code (confirmed at [#9239 Probe: prove an operator agent administers staging end to end](https://github.com/chase-sets/chase-sets/issues/9239)):

```powershell
claude mcp add-json <name> '{"type":"http","url":"https://<marketplace-host>/mcp","oauth":{"scopes":"operations:write"}}'
claude mcp login <name>
```

Do not retain raw consent tokens, callback codes, or full token-bearing URLs in diagnostic logs. Token, refresh, introspection, and revocation behavior is unchanged.

Token support endpoints:

- `/ucp/oauth/token`: `authorization_code` and `refresh_token`
- `/ucp/oauth/register`: RFC 7591 public-client registration for agent platforms
- `/ucp/oauth/introspect`: active token, account, scope, and client/profile diagnostics
- `/ucp/oauth/revoke`: access-token or refresh-token revocation
- `/ucp/oauth/authorizations` and its grant-management routes: interactive-session account list, detail, activity, webhook configuration/deliveries, consent revocation, and spending mandate. Agent bearer tokens and guest-checkout actors receive 401 `login_required` without management reads or writes. Token-holder revocation through `/ucp/oauth/revoke` remains available.

Order reads are available through the linked account when that account is the buyer or seller on the order:

```powershell
Invoke-RestMethod http://localhost:7712/ucp/v1/orders/<order-id> -Headers @{ Authorization = "Bearer <ucp-access-token>" }
```

## UCP 2026-08-25 Shape Drill

The served profile is the single `2026-08-25` version. REST and MCP share the same root-resource envelopes: successful Checkout and Order responses place the resource at the root, Catalog search returns `products[]`, and `get_product` returns a nested `product`. Resource-less failures use `ucp.status: "error"` with `messages[]` entries carrying `type`, `code`, `content`, and `severity`.

Run the shape drill against a disposable harness before a release: validate the profile, every REST/MCP capture, and every error with the pinned `ucpSchemaValidator`; confirm a profile-less catalog success is accepted, a legacy `ok` envelope is rejected, and an `action.url`-only handoff renders no card. The re-open trigger remains: reopen the retired 2026-04-08 path only when a named onboarding platform cannot negotiate 2026-08-25.

## Incident Response

For suspected replay or agent abuse:

- Pause the platform/client in Identity by revoking the Linked Platform Authorization.
- Revoke OAuth access tokens and refresh tokens through `/ucp/oauth/revoke`.
- Search UCP logs by `ucp.signed_write.rejected`, `ucp.signature_verification.failed`, `ucp.idempotency.replayed`, `ucp.idempotency.conflict`, and `ucp.operation.completed`.
- Check Grafana `UCP operation rate` and `UCP security and idempotency events` panels for spikes in failed signatures, signed-write rejects, or idempotency conflicts.
- Search replay records by agent profile, operation, account, and idempotency key while they remain inside the production retention window.
- A key answers `idempotency_key_in_progress` for two minutes after it was reserved. After that `idempotency_outcome_unknown` means no answer was recorded, because the process ended, the call failed on our side or the answer could not be stored. `idempotency_key_too_old` means the call finished more than seven days ago. Neither runs the call again. Look up the checkout, order or other record the call was about, and use a new key only when it shows no effect. Do not delete the row to free the key.
- Compare `Content-Digest` values for duplicate or tampered requests.
- Confirm no duplicate Ordering or Payments facts were emitted.

## Agent Tool Failure Alert

The alert "Agent tool calls fail on our side" looks at `/mcp`, not at `/ucp`. It names a tool and an environment, and stays for ten minutes after the last such call. A failed call is an HTTP 200 with an error inside, so the alert on HTTP errors does not see it. A call that is refused, or that fails at a provider, does not raise it. `tool` is `none` where a resource was read.

1. Find the `mcp.audit.record` lines of that tool with `outcome` `failed` or `denied`. They are in the log of the container that answered, `platform-api` or `platform-api-native`. Their `reason` says what failed:
   - `internal-error`: the call itself. The cause is in the log line just before it.
   - `operator-authority-authority-unavailable`: who operates the platform could not be read from Identity, so operators are refused.
   - `MCP tool call limiter is unavailable.`: the control database could not count the call, so it did not run.
2. Several tools at once point at a database or at the last release, one tool at its own context.
3. A change that failed this way may have been made. Look at the record it changes before anybody repeats it under a new key.
4. After the observability stack was away for a few minutes the alert can name failures from before that. Look at the time of the audit lines first.
5. No alert is no proof that every call works. An error the API does not recognise as its own keeps its own text as the `reason`, and only the audit lines show it.

## Production Readiness Gates

- UCP profile advertises only capabilities with wired bounded-context handlers.
- OAuth identity linking maps UCP scopes to Chase Sets permissions and persists Linked Platform Authorization records in Identity.
- OAuth identity linking requires PKCE S256, rotates refresh tokens, supports token introspection, and exposes linked-platform consent revocation.
- Signature verification resolves agent keys from UCP profile/key discovery and is enabled in production runtime composition.
- Idempotency records are durable and survive process restarts. A key runs its call once: its answer is repeated for seven days, and the key stays recorded after that. A tool whose answer works only once or for minutes keeps no answer: within the seven days a repeat of `settlement.create-payout-onboarding-link` gets a new link for the same account and changes nothing else. `payments.start-payment-method-setup` gives its page again only while the page is open and unused; after that it asks for a new key.
- `payment_handlers` is empty in the UCP profile and in every checkout answer, because no Payment Handler is declared.
- A completion request moves no money and returns the trusted checkout handoff while the checkout can still be paid, also when it names a saved checkout instrument.
- Stripe webhook configuration includes `shared_payment.granted_token.used` and `shared_payment.granted_token.deactivated` alongside PaymentIntent, Checkout Session, refund, dispute, Connect, and payout events.
- Staging smoke confirms `/.well-known/ucp`, `/.well-known/oauth-authorization-server`, PKCE/refresh metadata, `/ucp/v1`, `/ucp/mcp`, native `/mcp` discovery/authentication posture, and linked-account order reads on the marketplace host.

## Marketing Certification Gate

Do not market UCP or the Agent Payments Protocol as launch-ready, agent-commerce capable, autonomous-payment capable, or headless-checkout capable until a separate certification record is approved. The public launch posture is trusted checkout handoff: agents may prepare or inspect supported shopping flows, but account-scoped checkout completion always moves through buyer UI review.

The certification record must include:

- Signed-write rejection evidence for missing, expired, replayed, or untrusted signatures.
- Business signing key configuration, public-key discovery, and rotation rehearsal.
- Provider-backed Stripe Shared Payment Token PaymentIntent path, including token-use webhooks and replay-safe failure behavior.
- OAuth authorization-code plus PKCE evidence, refresh-token rotation, token introspection, revocation, and linked-platform consent removal.
- Trusted Checkout Handoff evidence showing unsupported or unsigned ChatGPT app calls do not create orders, payments, or spend authorizations.
- Incident-response evidence covering profile/client pause, token revocation, replay search, idempotency conflict review, and duplicate-effect checks.
- Support and Finance review for buyer consent, payment liability, refund/dispute handling, and agent-abuse escalation.

Until that record exists, Public Presence, launch notes, sales collateral, and promo-bar messages must avoid UCP, Agent Payments Protocol, autonomous payment, headless checkout, AI-agent checkout, Payment Handler, Shared Payment Token, and agent-commerce claims.
