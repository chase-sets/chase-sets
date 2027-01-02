# Rate Limit Operations

Every `auth.*` surface is counted in the Auth database, in the table `auth_attempt_counts`, so its limit holds across API instances and restarts. Each key is the surface and a SHA-256 digest of the person or address. Treat the table as pseudonymous, not anonymous: an address or phone number can be found by trying them all. A database crash keeps the counts, and the database's backups hold them too. A new window also deletes up to 20 that ended, so the table needs no sweep.

The password limits count an attempt before the password is checked, and take it back unless the password was wrong. So five sign-ins being checked at the same moment from one address fill `auth.sign-in.ip-failures` until they are answered, and a sixth is refused even if its password is right.

Refused attempts keep adding to the count, and a restart does not clear it. To let somebody in before their window ends, raise the surface's limit above what they have already used, or set its `_DISABLED` variable. Both need a deploy. Do not edit the table.

The other surfaces are counted in each API instance's memory, so with several instances the effective limit is up to the configured one per instance. Move a surface to a shared count when that is not good enough for it.

## Policy-Backed Surfaces (m110 #4290)

Five surfaces were born as compiled constants and have been migrated onto the shared `platform-policy` machinery so they can be tuned without a deploy:

- `checkout.anonymous-rail-capture` (both `checkout:anonymous-cart-capture` and `checkout:anonymous-sell-list-capture` buckets share this one policy dial)
- `discovery.product-alert.anonymous-capture`
- `marketplace.anonymous-listing-draft.capture`
- `marketplace.public-standard-terms-preview`
- `public-presence.waitlist.submit`

These surfaces read a `createPolicyBackedRateLimiter` instance instead of a static `createInMemoryRateLimiter`. Platform Operations owns the single `platform-operations.rate-limits` policy document (see `bounded-contexts/platform-operations/features/rate-limit-policy`), admin-managed via `POST`/`PUT /api/platform/rate-limit-policy` (gated by the `security.manage` permission). Its value carries:

- **Per-surface overrides** (`surfaces.<key>.max` / `.windowMs` / `.disabled`) -- tune one surface, or turn its limiter off, without touching any other. `disabled: true` removes that surface's limit; it does not close the surface.
- **`incidentMultiplier`** (0.1-10, default 1) -- a single dial that divides every resolved surface's `max` at once (clamped to a minimum of 1 request). Set it above 1 during a launch wave or abuse spike to tighten everything; below 1 to loosen a specific rollout.

An unset policy resolves every surface to its compiled fallback byte-for-byte, so an empty policy table never breaks the hot path.

**Propagation**: every process resolves the policy through a `platform-policy` resolver whose copy of the policy's documents expires 1,000 ms after the read that produced it began. Platform Operations' own admin routes use the context's mounted policy runtime; the four cross-context consumers (Checkout, Discovery, Marketplace, Public Presence) read through a `rateLimitPolicyResolver` host port that holds one long-lived resolver. Either way, while reads succeed and return within a second, each resolver issues at most one Postgres read per second, shared by concurrent requests, however many requests arrive (including the flood an abusive client sends specifically to defeat the limiter). `platform-api` holds both resolvers, so it issues up to two. Expect a revision to change enforcement within one second of the policy read model having it, not immediately and never only after a deploy. A process that applies the policy projection also drops its copy as it applies a revision.

**When the policy store cannot be read**: a process that already loaded the policy keeps enforcing the value it loaded, tries the read again on every resolution, and records each resolution served that way in the `chase_sets_platform_policy_stale_served_age_ms` histogram (labels `policy_key` and `context`; the value is the loaded copy's age). It does not fall back to the compiled rules, so an operator's override or incident multiplier stays in force through a database blip. A process that never loaded the policy, such as one started during the outage, enforces each surface's compiled rule until its first read succeeds.

The m107 surfaces below (env-only today, born before this mechanism existed) are candidates to adopt the same `createPolicyBackedRateLimiter` factory in a follow-up; env overrides remain the mechanism for them until then.

## Runtime Configuration

Each surface can be tuned with environment variables:

- `CHASE_SETS_RATE_LIMIT_<SURFACE>_MAX`
- `CHASE_SETS_RATE_LIMIT_<SURFACE>_WINDOW_MS`
- `CHASE_SETS_RATE_LIMIT_<SURFACE>_DISABLED=true`

Surface names are uppercased with punctuation converted to underscores. For example, `auth.magic-link.request.identifier` uses `CHASE_SETS_RATE_LIMIT_AUTH_MAGIC_LINK_REQUEST_IDENTIFIER_MAX`.

`CHASE_SETS_RATE_LIMITS_DISABLED=true` disables all shared limiter surfaces and is intended only for emergency rollback.

## Environment Posture

Production runs the documented defaults unless an incident response explicitly tunes a surface.

Staging keeps rate limits active so deploy smoke exercises the same limiter behavior as production. The staging Helm values set `CHASE_SETS_RATE_LIMIT_AUTH_REGISTER_IP_MAX=30` so the deployed smoke suite's serial synthetic-account registrations and Playwright retries fit inside the one-hour `auth.register.ip` window from a single GitHub runner IP without disabling abuse protection.

## Defaults

| Surface | Default |
| --- | --- |
| `auth.sign-in.ip-failures` | 5 failed attempts / 5 minutes |
| `auth.sign-in.identifier-failures` | 5 failed attempts / 5 minutes |
| `auth.password-change.user-failures` | 5 wrong current passwords / 5 minutes |
| `auth.password-change.ip-failures` | 5 wrong current passwords / 5 minutes |
| `auth.register.ip` | 3 attempts / 1 hour |
| `auth.ucp-oauth.register.ip` | 120 attempts / 1 hour |
| `auth.ucp-oauth.authorize.ip` | 60 attempts / 1 minute |
| `auth.ucp-oauth.token.ip` | 300 attempts / 1 minute |
| `auth.ucp-oauth.consent.user` | 30 attempts / 1 minute |
| `auth.magic-link.request.identifier` | 3 attempts / 1 hour |
| `auth.magic-link.request.ip` | 10 attempts / 1 hour |
| `auth.magic-link.consume.ip` | 10 attempts / 10 minutes |
| `auth.magic-link.consume.token` | 5 attempts / 10 minutes |
| `auth.invitation.acceptance-link.ip` | 10 attempts / 1 hour |
| `auth.invitation.acceptance-link.identifier` | 3 attempts / 1 hour |
| `auth.invitation.accept.ip` | 10 attempts / 1 hour |
| `auth.invitation.accept.identifier` | 5 attempts / 1 hour |
| `auth.passkey.challenge.ip` | 30 attempts / 5 minutes |
| `auth.guest-checkout.start.ip` | 30 attempts / 5 minutes |
| `auth.guest-checkout.claim.ip` | 20 attempts / 1 hour |
| `auth.guest-checkout.claim.account` | 5 attempts / 1 hour |
| `marketplace.offer.submit.account` | 50 attempts / 1 day |
| `marketplace.offer.submit.ip` | 20 attempts / 1 hour |
| `marketplace.offer.accept.account` | 100 attempts / 1 day |
| `marketplace.offer.accept.ip` | 60 attempts / 1 hour |
| `marketplace.review.authoring` | 30 Review, update, and Review Response attempts per account / 10 minutes |
| `payments.payment.create.account` | 10 attempts / 10 minutes |
| `payments.payment.create.ip` | 20 attempts / 10 minutes |
| `payments.card-decline.fingerprint` | 5 declined card attempts / 1 hour |
| `ucp.profile-fetch.ip` | 10 agent profile fetches / 1 minute |
| `discovery.search.query-embedding` | 60 provider requests / 1 minute, all callers together |

`discovery.search.query-embedding` never refuses a request. A search over it returns its text results without the closest matches, and `query_embedding_outcome="over-limit"` counts those searches. Turning it off leaves only the bound of 8 requests at once.

Webhook ingress and internal service traffic are intentionally not rate limited by these surfaces.
