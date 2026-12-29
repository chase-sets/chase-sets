# Admin Workflows Staging QA

This runbook lists the staging actors for manual admin QA, how to provision them, what public evidence must leave out, and the state to check first. Read it before a manual round, so that a missing credential or missing state is not reported as a product bug.

## Scope

Use the deployed staging admin interface only. Do not use direct database reads, hidden routes, browser console mutations, provider dashboards, Postman, or ad hoc API calls in place of a manual check. Local tests and smoke probes can support diagnosis.

## Actor Matrix

Record only the actor alias in GitHub evidence. Keep emails, passwords, user ids, account ids, session cookies, provider references, and one-time codes private.

| Alias | Role | Capability matrix | Sign-in host | Primary QA purpose | Account-select expectation |
| --- | --- | --- | --- | --- | --- |
| `admin-qa-platform-admin` | `platform-admin` | `customer-submit`; staff `view/manage/export` | `/access/sign-in` | Full Access, Commerce, Growth, Support, and Platform workflows, including staff feedback review. | If multiple accounts are visible, select the operator-owned QA account and record only the account alias. |
| `admin-qa-owner` | `owner` | `customer-submit`; no staff feedback capability | `/access/sign-in` | Account-scoped Access and membership visibility plus customer feedback submission. | Lands on or selects the owned representative account alias. |
| `admin-qa-manager` | `manager` | `customer-submit`; no staff feedback capability | `/access/sign-in` | Manager-level account operations, restricted security behavior, and customer feedback submission. | Lands on or selects the managed representative account alias. |
| `admin-qa-fulfillment` | `fulfillment` | `customer-submit`; no staff feedback capability | `/access/sign-in` | Fulfillment-limited Access and commerce/support visibility plus customer feedback submission. | Lands on or selects the fulfillment representative account alias. |
| `admin-qa-viewer` | `viewer` | `customer-submit`; no staff feedback capability | `/access/sign-in` | Read-only account-scoped navigation, denied writes, and customer feedback submission. | Lands on or selects the viewer representative account alias. |
| `admin-qa-security-manage` | `security.manage` only | Local-only partial actor | `/access/sign-in` | Access and Platform section entry without unrelated section shortcuts. | No account selector unless the permission grant is intentionally account-scoped. |
| `admin-qa-memberships-view` | `memberships.view` only | Local-only partial actor | `/access/sign-in` | Access membership route visibility and denied writes. | Selects the memberships fixture account alias when prompted. |
| `admin-qa-postage-policies-view` | `postage-policies.view` only | Local-only partial actor | `/access/sign-in` | Commerce postage-policy read-only route visibility. | No account selector unless the permission grant is intentionally account-scoped. |
| `admin-qa-public-presence-view` | `public-presence.view` only | Local-only partial actor | `/access/sign-in` | Growth waitlist and promo-bar read-only route visibility. | No account selector unless the permission grant is intentionally account-scoped. |
| `admin-qa-catalog-admin` | `manager` role | `customer-submit`; no staff feedback capability | `/catalog/sign-in` | Catalog modeling and integrations workbench QA. | Catalog routes must not require the Access sign-in host. |

The partial-actor rows mirror the local evidence rows in [Admin Shell Smoke Matrix](./admin-shell-smoke-matrix.md). Those local tests are regression guardrails, not deployed evidence.

The four single-permission rows (`admin-qa-security-manage`, `admin-qa-memberships-view`, `admin-qa-postage-policies-view`, `admin-qa-public-presence-view`) stay local-only: Identity grants whole roles (`platform-admin`, `owner`, `manager`, `fulfillment`, `viewer`), not scoped single-permission memberships, so there is no way to provision a real staging identity that holds exactly one permission. They remain proven by [Admin Shell Smoke Matrix](./admin-shell-smoke-matrix.md) partial-actor rows until a scoped permission grant primitive exists in Identity. Do not fabricate deployed evidence for these four rows; record them as `controlled-unavailable` with a reference to this limitation.

Feedback capability rules are intentionally separate from the role names:

- `customer-submit` is an authenticated-subject capability. The account and user come from the session, so each role fixture can submit only its own customer feedback; it does not grant access to the operator queue.
- Staff `view`, `manage`, and `export` are separate operator capabilities and belong only to `admin-qa-platform-admin` in this fixture model. `export` must remain independently gated because it exposes the free-text comment corpus.
- There is no `admin-qa-platform-feedback-view` fixture. Ordinary account roles must not regain operator feedback permissions merely to satisfy the older matrix shape; use the platform-admin fixture for staff feedback e2e and the role fixtures for customer-submit coverage.

The deployed platform-feedback e2e uses the separately configured platform-admin operator credentials for queue/detail/manage coverage. Its feedback creation request is still the customer-submit surface, so the matrix must not treat that request as evidence that an ordinary role can read or manage the operator queue.

## Fixture Provisioning

The six grantable actor matrix rows map to real roles and are provisioned by an idempotent, staging-only operator action, following the same explicit-action pattern as [Staging Representative Commerce State](./staging-representative-commerce-state.md):

```bash
ADMIN_QA_ACTOR_FIXTURES_CONFIRM="provision admin qa fixtures" \
pnpm --filter @chase-sets/app-platform-api run admin-qa-actor-fixtures:production
```

For local or non-standard non-production environments, set `ADMIN_QA_ACTOR_FIXTURES_ALLOW_LOCAL=true` with the same confirmation phrase. The command refuses to run when `DEPLOYMENT_ENVIRONMENT=production`.

The preferred staging operation is the `Platform Staging Admin QA Actor Fixtures` GitHub Actions workflow (`.github/workflows/platform-staging-admin-qa-actor-fixtures.yml`). It is manually dispatched with the confirmation phrase, reads staging database URLs from Terraform state, and runs the fixture command against current staging. Run it after every `Platform Staging Reset` (#3350), since that reset destroys the admin-qa actor fixtures along with everything else.

Each fixture is magic-link only (no password to leak), stable across reruns, and skipped when it already exists, so reruns after a reset are cheap and reruns mid-cycle are no-ops. `admin-qa-platform-admin` is a dedicated QA identity distinct from the real `PLATFORM_ADMIN_EMAIL` bootstrap operator identity, granted through platform-bootstrap authority the same way normal deployment bootstrap grants it. The command's evidence output lists only `actorAlias`, `roleKey`, `signInHost`, and per-fixture `createdAccount`/`createdUser`/`createdMembership` booleans; it never prints emails, account ids, user ids, membership ids, or credentials. Use `ADMIN_QA_ACTOR_FIXTURES_EVIDENCE_OUT` to write that evidence to a file for the workflow artifact.

Signing in as a provisioned alias still requires the private magic-link credential from operator tooling; this command only ensures the identity, role grant, and sign-in host exist. It records no Consent: no human affirms anything during provisioning, so it authors no synthetic Consent fact (#6120). It does not replace the deployed browser evidence collection described below.

## Evidence Rules

Each GitHub issue comment should use this shape:

```text
Environment: staging admin (the Corten admin)
Actor alias: admin-qa-...
Sign-in host: /access/sign-in or /catalog/sign-in
Route or workflow: ...
Expected: ...
Observed: ...
Evidence artifact: <artifact folder or GitHub Actions run/artifact link>
Redaction review: passed / controlled-unavailable
Follow-up issue: #... or none
```

Evidence is support-safe only when it excludes:

- Emails, passwords, passkeys, one-time codes, session cookies, CSRF tokens, and raw authorization headers.
- User ids, account ids, membership ids, invitation tokens, API keys, provider account ids, provider tokens, provider raw payloads, and webhook signatures.
- Raw `afterWrite`, `postWriteToken`, event ids, checkout session ids, payment ids, payout ids, order ids, sale ids, inventory ids, listing ids, and offer ids.
- Session, job, operation, projection, stream and observation ids, provider data-source ids, private profile version ids, database rows, and details that identify an operator.
- Full URLs when they contain ids or recovery tokens. Prefer route templates such as `/commerce/postage-policies/:policyId`.
- Screenshots that show private customer, seller, provider, or account identity details.

If an artifact accidentally contains private material, do not attach it to GitHub. Replace it with a redacted screenshot, a support-safe transcript, or a new run.

Check a transcript against this list before you post it.

## Automated Coverage

Cite these instead of proving the same thing by hand:

- **API topology and SSE**: [Admin Shell Smoke Matrix](./admin-shell-smoke-matrix.md) lists the admin-shell API dependencies and stream probes that `pnpm run smoke:platform` and the deployed Playwright specs in `deployables/corten-pilot/e2e/admin/` check. A stream probe asserts a controlled `text/event-stream` open or a controlled JSON auth/not-found response, and rejects host-level HTML fallback. `platform-projection-operations.spec.ts` adds the projection operation stream.
- **Responsive and error states**: `admin-cross-cutting-topology.spec.ts` opens an unknown admin route at desktop and mobile (390x844) sizes and asserts the shared not-found shell, without a raw stack trace; it also asserts that the signed-in mobile shell does not overflow sideways. `auth-shell-rbac.spec.ts` covers mobile navigation, the account menu and sign-out.

Not automated: error text shown on a page, each section's own empty and loading states, sign-in methods other than password, account select with a multi-account user, the root hub (one section, several sections, no access), and the five-role permission matrix on deployed staging.

## Representative State Checks

Before section QA starts, confirm state exists for these visible workflows:

| Section | Required representative state | Missing-state action |
| --- | --- | --- |
| Access | Users, memberships, invitations, API keys, and sessions visible for the actor aliases. | File a narrow setup issue with the alias and route template. |
| Catalog | Catalog modeling data plus a safe provider/import workbench fixture. | File a catalog setup issue; do not use direct provider URLs as substitute evidence. |
| Commerce | Fee schedules, agreements, and postage policies available for read/write and read-only actor checks. | File a commerce setup issue, or refresh staging data if the row is controlled-empty. |
| Growth | Google Shopping, waitlist, and promo-bar state available without production provider side effects. | File a growth setup issue; production Merchant Center actions remain gated by launch approval. |
| Support | Support requests plus platform feedback records available for staff review/archive by the platform-admin actor. Customer-submit coverage uses an authenticated role fixture's own session. | File a support setup issue or create feedback through the public product UI when the workflow requires fresh state. |
| Platform | Projection operations and durable job streams visible without destructive production impact. | File a platform setup issue and keep destructive operations controlled-unavailable until approved. Rehearse a rebuild only on a disposable projection. |

For commerce marketplace data, prefer the [Staging Representative Commerce State](./staging-representative-commerce-state.md) workflow and copy only its support-safe selector fields into evidence.

## Verification Sequence

1. Run the [Fixture Provisioning](#fixture-provisioning) command or workflow so the six real-role actor aliases exist (skip if already provisioned and no staging reset has run since).
2. Confirm every actor alias has private credentials or a private credential owner.
3. Sign in through the intended host for each alias.
4. Capture the landing route, section navigation, account-select behavior, and denied-write behavior where applicable.
5. Run each section's checks with the least-privilege actor that proves the behavior.
6. File a narrow bug for any unexpected route error, permission leak, stale state, or missing fixture.
