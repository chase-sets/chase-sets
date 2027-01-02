# Credential Rotation

Platform credentials live as GitHub Actions secrets in the repository and its environments. This runbook defines the inventory, agent tier, daily health check, assisted and automatic rotation, and the GitHub Apps used for rotation and production markers.

## Definitions

- **Credential inventory**: `.github/credential-inventory.json`, one entry per secret name set in the repository or any environment, plus each name workflows reference but deliberately leave unset. It records metadata only (names, scopes, rotation rules), never a value. Always say "credential inventory"; it is unrelated to the Inventory bounded context.
- **Credential liveness**: whether a provider still accepts a credential, measured by one read-only request (see [Liveness checks](#liveness-checks)). A verdict is `live`, `dead`, `unknown` or `absent`.
- **Rotation kinds**:
  - `automatic`: tooling replaces the value on a schedule without a person.
  - `assisted`: a person starts the rotation and tooling validates and distributes the new value.
  - `on-demand`: unset between recoveries. Follow the recovery runbook to create and remove it; do not renew it.
  - `external-owner`: another workstream owns the value's lifecycle; the entry names its `owner` issue (the TCGplayer cookie belongs to #8447).
- **Value group**: the environments that share one value. By default each environment is its own group. A group ages from its oldest member's GitHub `updated_at`, so a stale copy is never hidden by a fresh one.
- **Provider expiry**: `updated_at` plus `providerExpiryDays` (30 for the three DigitalOcean OAuth deployment credentials). A `github-token` check's measured expiry replaces it.
- **Agent tier**: the credential inventory names whose test values a lane may receive through `scripts/agent-secrets/with-secrets.ps1` from Bitwarden Secrets Manager project `chase-sets-agent-dev`, listed in the inventory's `agentTier` (see [Agent tier](#agent-tier)). The agent value of a name is always a separately created test credential; its GitHub copies are never read.
- **CI/deploy-only**: every credential inventory entry the agent tier does not list. Its values reach only CI and deploy workflows, never a lane.
- **Agent token renewal**: replacing the Bitwarden machine-account token that `with-secrets.ps1` reads before its recorded `tokenExpiresOn` (see [Agent token renewal](#agent-token-renewal)). It is a recurring Todd step; `credential:rotate` does not apply.

## Credential Inventory Entries

Each entry has `name`, `scope` (`"repository"` or a list of inventoried environments, which may include `"repository"` when a name is set at both levels), optional `valueGroups`, `kind` (`credential` or `identifier`), `rotation`, `owner` (only for `external-owner`), `providerExpiryDays`, `maxAgeDays`, `liveness` (`{ "kind", "bucket"? }` or `null`), `pairedWith`, `proofWorkflows`, and `optional: true` for names referenced but deliberately unset.

Rules enforced by `scripts/credential-inventory.test.mjs` in `test:scripts`:

- Every `secrets.NAME` in `.github/workflows/**` and `.github/actions/**` (except `GITHUB_TOKEN`) has an entry, and `secrets[...]` index syntax is rejected because it hides the name from every static check.
- `scope: []` is only for agent-tier names with no GitHub placement. They cannot be referenced by workflows or actions and are not checked or rotated by GitHub credential tooling. Spaces pairing and bucket validation still apply.
- `valueGroups` partition `scope` with no overlap.
- Assisted credentials use `maxAgeDays` 365. Identifiers carry no age limit, provider expiry or liveness.
- `pairedWith` is reciprocal. A Spaces liveness entry pairs with exactly one secret key of the same scope.
- Each `proofWorkflows` file references the secret, and each `optional` name is referenced somewhere.

Add, rename or remove the entry in the same pull request that adds, renames or removes a secret reference. When a secret is set or deleted outside a pull request, the next daily run warns until the credential inventory matches.

## Agent Tier

The top-level `agentTier` holds `project`, the Bitwarden project name, and `keys`, sorted by name. Each key has `name`, an existing inventory entry, and `testPrefixes`, the prefixes its agent value must start with; the list is empty when the provider has no test-key shape. `node ./scripts/credential-inventory.mjs tiers` prints the names in each tier, never a value.

Membership rules, enforced by `scripts/credential-inventory.test.mjs` in `test:scripts` and settled by the [#10031 decision](https://github.com/chase-sets/chase-sets/issues/10031):

- A key must name an inventory entry.
- `DIGITALOCEAN_`, `SES_` and `TCGPLAYER_` names, names containing `ADMIN_PASSWORD`, `external-owner` and `on-demand` entries, and entries whose liveness is `digitalocean-account` or `spaces-list-buckets` are CI/deploy-only.
- Every `pairedWith` partner of a key is in the agent tier too, so a pair never joins by halves.
- A Spaces pair joins only when its liveness is `spaces-bucket`, neither member's scope includes `production` or `repository` (production jobs can read repository secrets), and no other entry with such a scope uses its bucket.
- `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY` list exactly the test-mode prefixes that `STRIPE_KEY_CASES` in `scripts/stripe-key-mode.mjs` gives their role.

`agentTier.accounts` is optional and lists the Bitwarden machine accounts whose tokens lanes hold. Each account has exactly `name` (the `with-secrets.ps1 -Account` name, matching `^[a-z0-9][a-z0-9-]{0,62}$`, unique), `machineAccount` (the Bitwarden machine account), `access` (`read`) and `tokenExpiresOn`, the expiry date recorded when its token was minted, as a calendar `YYYY-MM-DD` or `null` before a token is issued. The repository's `lanes` account is `chase-sets-lanes`. The committed date is the only record of the expiry: Bitwarden tokens carry no readable expiry and GitHub cannot reach the token.

Voyage and Scrydex keys stay CI/deploy-only: they bill real usage, so lanes that need them dispatch the CI workflows that hold them. Admitting a name is a pull request that adds it to `agentTier` and passes these rules; the value then goes into the Bitwarden project.

`scripts/agent-secrets/with-secrets.ps1` enforces the tier at run time. For `-Command` and `-Check` it first reads `agentTier` from `.github/credential-inventory.json` in the checkout it sits in, before it reads the token. If that file is missing, unparseable or has no valid `agentTier`, it refuses with `inventory-unavailable`. It then lists the project, keeping values in memory, and refuses with `tier-violation` while the project holds a key that `agentTier.keys` does not list, or a value that starts with none of its key's `testPrefixes`. The refusal names each offending key and never prints its value, and `-Command` never reaches `bws run`, with or without `-NoInheritEnv`. `-ListKeys` skips the guard, so the names stay inspectable. To clear a violation, delete the key from the project or replace its value with a test credential. A value added between the list and the run is not checked. After a passing check, `-Check` prints `token expires <date> (<n> days)` from the account's `tokenExpiresOn`, or `token expiry not recorded for account '<name>'`, and warns on stderr within 21 days of the date or past it. It never refuses on the date alone, because the date can be stale; a dead token surfaces as `bws-failed` on first use.

### Connector Staging Persona Sign-In

`CONNECTOR_STAGING_PERSONA_MAGIC_LINK_SECRET` is an agent-tier, Bitwarden-only staging bearer in `chase-sets-agent-dev`, with prefix `cs_stg_persona_`. It is non-optional in the existing staging inventory with no proof workflow. Its intentional absence from GitHub produces `warning: missing-from-scope`; do not suppress that warning, add a dummy workflow reference or upload the raw value to GitHub. Only its lowercase SHA-256 digest, `CONNECTOR_STAGING_PERSONA_MAGIC_LINK_VERIFIER_SHA256`, belongs in GitHub's staging environment and the staging runtime Secret. Neither value belongs in `CHANNELS_CREDENTIAL_KEYRING_JSON`, production, preview, worker or bootstrap configuration.

Before population or rotation, the host must refresh **every active helper reader** to a revision whose inventory admits the raw name and prefix, or retire that reader. Record each reader's checkout, revision and admission status; one updated checkout is not sufficient. Existing helpers refuse the entire project when they encounter an unadmitted name. Do not populate until all readers are accounted for.

After that rollout, Todd's signed-in Bitwarden session creates a cryptographically random prefixed value in the named project and derives the digest privately in memory. Protected-enter **only the digest** as the staging GitHub secret. Never put the raw value in argv, files, transcripts or GitHub. Record names and UTC time only. Rotate in the same order: readers first, raw value, verifier. Agents then own the helper check, completed immutable staging activation/runtime-secret-apply evidence, non-minting refusal probes and the staging check below.

Run the staging check of the extension, `pnpm --filter @chase-sets/app-tcgplayer-connector-extension run staging-pass --client-id <staging client>`, through `scripts/agent-secrets/with-secrets.ps1 -Command`. The command takes the bearer out of its environment before it builds the extension or starts Chromium, and sends it only to staging's sign-in address. The answer is a short-lived, single-use link, opened once in a throwaway browser profile that is deleted afterwards. Bearer, link and tokens stay out of argv, output and artifacts. The command pairs the extension with a new connection of a staging test seller, lets it do one job, takes its access away and disconnects the connection. In that browser no host but staging's marketplace resolves, so TCGplayer is never asked. An empty verifier leaves the route unmounted (404); malformed or non-staging nonempty verifier refuses boot. Staging proof never authorizes provider login or TCGplayer traffic.

## Daily Credential Health Check

`.github/workflows/platform-credential-health.yml` runs daily at 07:23 UTC and on `workflow_dispatch` from `main`:

1. `metadata` runs in environment `secret-rotation`, mints a read-only rotation App token, and lists every environment and the secret names and update dates of the repository and every environment, paginated and reconciled against each `total_count`.
2. `liveness` is a matrix over the repository and every inventoried environment. Each row binds to its own environment, and each secret reaches only the rows its inventory scope names. The checks run in process with `node`.
3. `report` classifies the result, writes the run summary table, and opens, updates or closes one `[ops-alert] Platform Credential Health failing` issue through the scheduled workflow alert action. A failure level also fails the run.

Locally, `pnpm run ops credential:health report --metadata <file> --liveness-dir <dir> --out <file>` reclassifies downloaded run artifacts. Outputs, the summary, the alert and artifacts carry only names, scopes, ages, expiry dates and verdicts.

## Levels

Levels apply per credential and value group:

| Level   | `assisted` and `external-owner`                                         | `automatic`                                                    | Any credential                                                                                                                       |
| ------- | ----------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| failure | within 7 days of provider expiry, or older than `maxAgeDays`            | older than `maxAgeDays` + 14, or within 7 days of provider expiry | liveness dead                                                                                                                      |
| warning | within 21 days of provider expiry, or within 30 days of `maxAgeDays`    | older than `maxAgeDays` + 7                                    | liveness unknown; a live name not in the credential inventory; a non-`optional` name missing from its scope; metadata not collected |
| success | otherwise                                                               | otherwise                                                      |                                                                                                                                      |

A collection failure never reports success: a failed or skipped `metadata` or `liveness` job, a missing liveness row, an undiscovered environment list or a scope whose listing does not reconcile is at least a warning. The absence of an `optional` name never warns.

Each `agentTier.accounts` row is classified from its `tokenExpiresOn` alone with the `assisted` provider-expiry levels, counting whole UTC calendar days: failure on or past the date or within 7 days of it, warning within 21 days, success otherwise. A `null` date shows as `not issued` at success. The row carries only the account name, date, days remaining and level; nothing is collected for it, and value-group counts exclude it. The run summary lists the rows under "Agent token accounts", and the alert lists every row after the collection findings.

## Liveness Checks

| Kind                   | Request                                                                     | Live       | Dead                 | Unknown                                                          |
| ---------------------- | --------------------------------------------------------------------------- | ---------- | -------------------- | ---------------------------------------------------------------- |
| `digitalocean-account` | `GET https://api.digitalocean.com/v2/account`                               | 200        | 401                  | 403 and anything else                                            |
| `spaces-list-buckets`  | SigV4 `GET /` on `https://nyc3.digitaloceanspaces.com` (root pair)           | 2xx        | `InvalidAccessKeyId` | `SignatureDoesNotMatch`, `AccessDenied`, other 4xx               |
| `spaces-bucket`        | SigV4 `GET /<bucket>?list-type=2&max-keys=0`, path-style (scoped pairs)      | 2xx        | `InvalidAccessKeyId` | `SignatureDoesNotMatch`, `AccessDenied`, other 4xx               |
| `spaces-bucket-bundle` | Same scoped request after validating both fields of the JSON bundle        | 2xx        | Malformed bundle or `InvalidAccessKeyId` | Same as `spaces-bucket`                                         |
| `github-token`         | `GET https://api.github.com/user`                                           | 200        | 401                  | anything else; a malformed expiry header; expiry within an hour of `Date` |

Network errors and 5xx are unknown for every kind. A secret absent from an environment is "absent", never dead. Spaces requests sign region `nyc3`, service `s3`, with `x-amz-content-sha256` set to the SHA-256 of the empty body. The `github-token` check reads `GitHub-Authentication-Token-Expiration` (`YYYY-MM-DD HH:MM:SS (UTC|±HHMM)`); an absent header means the token does not expire.

## Responding To The Alert

- **liveness-dead** or **provider-expiry-within-7-days**: rotate now. Create the replacement with the provider and rotate an `assisted` entry with [`credential:rotate`](#rotating-an-assisted-credential), which stores it only in the GitHub secrets the entry's value group names and dispatches each workflow in `proofWorkflows`; then revoke the old value. Never paste a value into an issue, PR, log or screenshot.
- **expired-on-demand-credential-still-set**: remove the GitHub secret and revoke the token. Do not replace it until the next authorized recovery.
- **provider-expiry-within-21-days** or **max-age-within-30-days**: schedule the rotation before the failure threshold.
- **liveness-unknown** on a DigitalOcean token: a 403 usually means the token lacks the `account:read` scope; add it at the next rotation. On Spaces, `SignatureDoesNotMatch` or `AccessDenied` means the pair or bucket grant does not match the credential inventory.
- **not-inventoried** or **missing-from-scope**: update the credential inventory, or set or delete the secret so the two agree.
- **metadata-not-collected**, **liveness-not-collected** or a `*-job-*` finding: open the run and fix the collection; the run is not evidence of health until it completes.
- **agent token** row at warning or failure: follow [Agent token renewal](#agent-token-renewal).

The run summary table lists every live name per scope with its update date, age, provider expiry, liveness verdict and level.

## Rotating An Assisted Credential

`pnpm run ops -- credential:rotate --secret <NAME> [--env <name>[,<name>...]] [--dry-run]` (`scripts/credential-rotate.mjs`) rotates one `assisted` entry together with its `pairedWith` partners. It runs on the operator's machine under the operator's own `gh` login, which is production credential custody: never in CI and never as the rotation App. It refuses every other rotation kind, including when part of a pair.

1. Create the replacement with the provider. Keep the old value until the last step.
2. Preview with `--dry-run`. It prints the values in prompt order with each one's validation, every `gh secret set` target in write order, and the proof workflows. It prompts, reads, validates, writes and dispatches nothing. The dry run is the per-credential reference; this runbook does not copy the credential inventory.
3. Choose the value group. `--env` must equal exactly one of the entry's value groups, in any order. It is required when the entry has more than one group, so a test-mode Stripe key takes `--env staging` and the live key `--env production`. A repository-scoped entry takes no `--env`; for a name set at both levels, `--env repository` selects the repository group.
4. Enter each value at the hidden prompt: the named secret first, then each partner in `pairedWith` order. Alternatively pipe them on stdin, one value per line, in the same order. Every value is a single line, so compact JSON before pasting it. The prompt hides input only where Node sees a terminal (Windows Terminal, PowerShell, macOS and Linux terminals); Git Bash's mintty is not one, so the command prints `stdin is not a terminal` instead of a prompt; stop there and rerun under `winpty` or another terminal rather than typing a value that echoes.
5. Validation finishes for the whole pair before the first write. A member with a `liveness` kind must check `live` against its provider (see [Liveness checks](#liveness-checks)); `dead`, `unknown` and `absent` are refused, so replace the value rather than retry. Every other member must be non-empty with no whitespace or line breaks; a value that needs whitespace cannot use this command.
6. Writes go to each target in the group's inventory order, every member of the pair per target, and stop at the first failure. The command then names the targets that already hold the new values, and any target holding only part of the pair; rerun with the same values to complete the set.
7. After every write succeeds, each `proofWorkflows` entry is dispatched with `gh workflow run <file> --ref main` and its run URL printed. A dispatch that fails or returns no run URL is reported as failed and the command exits non-zero; dispatch that workflow from the Actions tab.
8. Once every proof run passes, delete the old credential with the provider. When the entry lists no proof workflow, confirm its consumers first.

Examples:

- Before staging switches to the bundle, `pnpm run ops -- credential:rotate --secret STAGING_RUNTIME_SPACES_ACCESS_ID` checks the legacy pair against staging's bucket and writes both to `staging`. Once the bundle is set, changing either legacy secret no longer changes what runs.
- `pnpm run ops -- credential:rotate --secret STRIPE_SECRET_KEY --env staging`: prompts for the secret key, then `STRIPE_PUBLISHABLE_KEY`, and writes only `staging`.

Values never enter argv, a child process environment, stdout, stderr or a file; they reach only `gh secret set` on stdin and the in-process liveness check.

### Retired Release Qualification Key

No workflow uses this dedicated key. Remove `RELEASE_EVIDENCE_SPACES_ACCESS_ID`
and `RELEASE_EVIDENCE_SPACES_SECRET_KEY` from both the `merge-gate` and
`production` GitHub environments. With separate approval, revoke the dedicated
bucket key. Do not destroy the bucket for this cleanup. Its current and
noncurrent records retain the existing 400-day lifecycle; follow the
[bucket retirement instructions](../../infrastructure/digitalocean/release-qualification/README.md#retire-the-bucket)
only after confirming retention and evidence needs.

### Runtime Storage Keys

Staging and previews each have a storage key of their own for what runs there: Catalog pictures, listing photos and evidence pictures. Each is readwrite on the one bucket of its environment.

| Environment | GitHub secrets | Bucket |
| --- | --- | --- |
| `staging` | `STAGING_RUNTIME_SPACES_BUNDLE`, or the legacy `STAGING_RUNTIME_SPACES_ACCESS_ID` and `STAGING_RUNTIME_SPACES_SECRET_KEY` when the bundle is unset | `chase-sets-staging-catalog-assets` |
| `preview` | `PREVIEW_RUNTIME_SPACES_ACCESS_ID`, `PREVIEW_RUNTIME_SPACES_SECRET_KEY` | `chase-sets-preview-catalog-assets` |

Staging expects one JSON object with `accessKeyId` and `secretAccessKey`, both nonempty strings. Staging deploy and representative commerce refuse a malformed or incomplete bundle before changing staging. They name the offending field, never its value, and do not fall back to a legacy field. Credential health checks only the selected pair against the staging bucket. The deploy writes the two values into one runtime Secret as `CATALOG_ASSET_S3_ACCESS_KEY_ID` and `CATALOG_ASSET_S3_SECRET_ACCESS_KEY`, which listing photos read too. Terraform and its state keep `SPACES_ACCESS_ID` and `SPACES_SECRET_KEY`.

For manual rotation of an existing pair:

1. Create a key with `doctl spaces keys create <name> --grants 'bucket=<bucket>;permission=readwrite'`. DigitalOcean shows the secret once, so pass the output on without printing it.
2. Store the pair with `credential:rotate`. For staging, once the bundle is in use, give `--secret STAGING_RUNTIME_SPACES_BUNDLE` the complete compact JSON object as one value. Do not update the fallback names.
3. Release staging, or start new previews. Pods keep the key they started with. A preview that is already up keeps it until its branch is deployed again.
4. Delete the old key once no running pod uses it and the smoke of that release has passed.

#### First scheduled staging key rotation

This is the contract for [#9915 Rotate Spaces access keys automatically and revoke the old key after deploys pick up the new one](https://github.com/chase-sets/chase-sets/issues/9915), not an enabled operation. The implementation must use the existing daily DigitalOcean rotation workflow and resume at the saved phase, including across runs:

1. **Seed once.** After the staging readers and proof described below are live, explicitly enable `SPACES_KEYS` in a reviewed change. Use the DigitalOcean consent helper with `--set SPACES_KEYS` to seed its chains, run `prove ALL` and activate that set only after proof passes. This initial OAuth consent requires a team member. Record the incumbent provider key as the only eligible retirement target. Leave all other keys out of this set.
2. **Create and prove a candidate.** Under the rotation workflow's existing concurrency group, persist a staging-only intent with a nonce before calling Spaces to create a single `readwrite` grant for `chase-sets-staging-catalog-assets`. Persist the returned pair together in a rotation-only secret before validation. An ambiguous create with no saved pair must not issue a second create: reconcile by exact intent and provider key identity, without disturbing the incumbent. Verify the one bucket grant and put, read and delete a uniquely named probe object. Write the proven pair as one update to `STAGING_RUNTIME_SPACES_BUNDLE` in the staging GitHub environment; a resumed target write publishes only the same pair. Leave the old grant valid.
3. **Prove uptake.** Wait for a successful trusted-main staging deploy that started after publication, not a successful workflow with the apply or smoke skipped. Before enabling rotation, add a nonsecret receipt binding the candidate nonce to the actual applied runtime Secret, healthy replacement pods and successful staging storage smoke. Require the Catalog, listing-photo and evidence-picture paths to work and drain staging jobs and old pods that could still hold the old pair. Neither credential health nor the GitHub secret's update time proves pod uptake. If no deploy runs or proof is missing, remain pending and alert; do not dispatch a production deploy or revoke on elapsed time alone.
4. **Retire.** On the next scheduled check, confirm the stored receipt matches the current intent, no rollback or old job still needs the incumbent, and the provider still identifies it as the same staging-only key. Delete that exact old key, verify it is absent and close the intent. A failed probe, partial rollout, uncertain delete or missing receipt cannot advance the state. Once a full rotation is proven, remove the unused legacy secret references and then the old GitHub entries in a separate change.

## Automatic DigitalOcean Token Rotation

The [scope inventory](../../.github/digitalocean-oauth-scopes.json) is shared by the consent helper and the validator. It names the exact scopes, the API operation families that need them, and each set's GitHub targets. API operations are checked against the [DigitalOcean OpenAPI repository](https://github.com/digitalocean/openapi); a successful plan cannot test a mutation permission. `READONLY` serves production drift and convergence checks, `REGISTRY` serves staging registry cleanup, and `DEPLOY` serves `merge-gate`, `preview`, `production` and `staging`. `SPACES_KEYS` is configured but disabled until the separate Spaces key rotation work. The object storage API and the Terraform state backend still use their existing Spaces key pairs.

### Seed And Prove

1. Register one confidential DigitalOcean OAuth app for the correct team, with callback `http://127.0.0.1:38682/callback`. Keep the current valid PATs in operator custody with enough lifetime to complete the rollout and at least 14 more days after activation. Do not activate a set without a usable fallback. Do not revoke an old PAT on seed, proof, or activation.
2. On the operator machine with the intended GitHub login, run `pnpm run ops -- credential:do-authorize`. Enter the client ID and secret at its hidden prompts, or send two lines over stdin. Complete the nine consents in one session, starting with `READONLY` A, B, then C. The URL requests only the displayed scopes. Check the Chase Sets team and the displayed scopes before choosing **Authorize**. Keep the terminal and browser private; do not copy OAuth codes or tokens into chat or logs.
3. The helper validates each grant with `/v2/account`, the pinned Chase Sets team UUID and exact scope equality. It refreshes earlier chains after later consents in the same set and refreshes earlier sets' chains again after the final set's consent. It holds the latest unspent bundles in memory until these checks pass, then writes them to `secret-rotation`. It never changes a live release credential. A saved fingerprint prevents reseeding with a different OAuth client ID or secret. `--set READONLY|REGISTRY|DEPLOY` limits the session. To restart a partially seeded, still inactive set, use `--set <set> --replace-unactivated`. Do not run local seeding or repair concurrently with a rotation workflow.
4. The helper stages only the DEPLOY A access token with its candidate ID in `DIGITALOCEAN_ACCESS_TOKEN_CANDIDATE`, separately in `staging` and `production`. Run **Platform DigitalOcean Deploy Token Proof** on `main` with that ID. Both jobs must read a DOKS kubeconfig containing cluster, context and authentication and read the registry. They run normal, unlocked Terraform plans for the platform and environment DNS roots, first with the live token and then with the candidate. All plans must be no-ops; don't activate against unrelated drift. The refreshed candidate plan and fresh DigitalOcean API responses must contain cluster, context user, wake-listener and pool-or-context-user credentials. The API check matters because the Terraform provider can keep a previously stored password when a fresh response omits it. Production also runs the drift-digest reads using `DIGITALOCEAN_READONLY_TOKEN`. The proof prints only success and credential counts, never publishes a kubeconfig or plan, and never applies Terraform or touches either cluster through Kubernetes.
5. After seeding all sets, run **Platform DigitalOcean Token Refresh** in `prove` mode for `ALL`. It refreshes one idle chain per inactive set, checks that every chain still validates, and records the exact bundle IDs. It does not refresh DEPLOY candidate A or touch a release secret. The whole first attempt must finish green before any activation. Dispatch a fresh all-set proof after a failure or after reseeding; a single-set check or a rerun of an old attempt cannot authorize activation.
6. In **Platform DigitalOcean Token Refresh**, select `activate` and one scope set at a time. For DEPLOY enter the successful **first-attempt** deploy proof run ID for this candidate. It deletes the temporary candidate secrets after successful activation. Keep the live 2027-01-02 DEPLOY PAT as fallback until at least one full release has passed both staging and production on the rotated token. That PAT expires about three months after issue. Keep the previous PATs for at least 14 days and until the release, preview, READONLY drift read and REGISTRY cleanup dry-run using their replacements are green. Verify no consumer still needs the old credentials before revoking them.

The candidate plans prove reads of existing Terraform resources, not provider writes. DEPLOY needs `database:view_credentials`: a successful database read can otherwise omit passwords that Terraform uses to export runtime connections. READONLY's drift digest uses database and backup metadata, and its convergence plan targets the primary and, for standby inspection, the context databases. It does not export credentials, so it does not need password access. A normal preview after activation exercises DOKS access and registry image pushes with the replacement; it does not exercise provisioning or deletion of a DOKS cluster or database, DNS zone/records, uptime or monitoring objects, CDN/certificates, or seed-pack keys. The scope inventory records the provider-specified create, update, delete, and project-assignment permissions for those operations, plus the read companions listed under **Required Scopes** in [DigitalOcean's scope reference](https://docs.digitalocean.com/reference/api/scopes/). If a scope was wrong before activation, amend the scope inventory and repeat consent and proof. After activation, suspend the rotation workflow before restoring the still-live previous credential under operator control; do not treat an active journal as a new set. Resume only after reviewing the journal and proving the corrected grant. Do not exercise destructive provider operations to test scopes.

### Daily Rotation And Recovery

- One daily job uses only the `credential-rotation` concurrency group. It rotates active targets after 12 days, selecting the oldest safe idle chain, and services an idle spare from day 21. The credential health report fails at day 14 for an overdue target. The separate rotation alert also reports a blocked swap, invalid bundle, or lost spare; a lost spare does not stop rotation with the other two chains. Inventory may alert on an old, still-installed PAT until its initial activation.
- A retired chain is not refreshed for seven days. For DEPLOY it also needs a later successful main Platform Deploy with actual staging preview DNS-01 convergence and production add-on token apply; skipped steps do not count. Each deploy job must have started at least six hours after retirement, beyond older GitHub-hosted jobs' runtime. The rotation job never writes a cluster Secret or takes a release lock. If the evidence does not arrive, investigate before the active token expires; do not bypass the guard or refresh a token the clusters may still hold.
- GitHub stores a nonsecret intent (set journal, chain and nonce) before the provider refresh. It stores the new access and refresh token together, validates account and scope, writes each target and flips the active chain. An interrupted write resumes against that exact bundle without another refresh. If the provider consumed a refresh token but the resulting bundle was not durably stored, that chain is quarantined rather than retried. Neither guard failure nor a lost idle chain invalidates the active grant.
- To repair a quarantined idle grant, use `pnpm run ops -- credential:do-authorize --set <set> --repair-chain <chain>` with the same OAuth client and team. The replacement stays quarantined until the rotation workflow can refresh another safe idle chain, then refresh the repaired chain and revalidate the other chain. These passes may take two daily runs; a due swap takes priority, and retirement checks still apply. If no other healthy idle chain can witness the repair, investigate the remaining grants before changing any target. Do not erase the journal, reseed the active chain, overwrite a pending bundle or manually revive an ambiguous refresh token. If target writes were interrupted, rerun the workflow; it reuses the saved bundle. The refresh grant's idle lifetime is not documented, so keep the scheduled checks and alert enabled.

## Agent Token Renewal

The token for each `agentTier.accounts` account is minted in Bitwarden with a 90-day expiry and stored only in Windows Credential Manager on the lane host. `credential:rotate` does not apply: it writes GitHub secrets through `gh`, and this token is neither. Bitwarden offers agents no token-minting API for machine accounts, so renewal stays a recurring Todd step. Start it when the daily report or `-Check` warns, within 21 days of `tokenExpiresOn`:

1. Todd mints a new 90-day access token for machine account `chase-sets-lanes` in Bitwarden Secrets Manager.
2. Todd runs `pwsh -NoProfile -File scripts/agent-secrets/set-bitwarden-agent-token.ps1 -ProjectId <project-guid>` in an interactive terminal on the lane host and pastes the token at its masked prompt.
3. An agent PR sets the account's `tokenExpiresOn` in `.github/credential-inventory.json` to the new expiry date; Todd gives the agent the date only, never the token.
4. Todd revokes the old token in Bitwarden.

A stale date fails safe: the report alerts on the old date until step 3 lands. Never paste a token into an issue, PR, log or screenshot.

## Rotation App

Rotation tooling authenticates as the GitHub App `chase-sets-credential-rotation`, installed only on `chase-sets/chase-sets`, with repository permissions Environments read and write, Secrets read and write, Actions read and write, and Metadata read. A personal access token was rejected: it is long-lived, tied to one person and itself expires.

- The App ID is the variable `CREDENTIAL_ROTATION_APP_ID` and the private key is the secret `CREDENTIAL_ROTATION_APP_PRIVATE_KEY`, both only in environment `secret-rotation`, whose deployment branch policy allows only `main`.
- The daily check mints its token with a full-SHA `actions/create-github-app-token` and only `permission-environments: read` and `permission-secrets: read`, so it can list names and dates but cannot write.
- Creating the App and storing its private key is production credential custody and stays with the operator. Agents create `secret-rotation` with its `main`-only policy and set the ID variable.

## Production Marker App

The production marker push authenticates as the GitHub App `chase-sets-production-marker`, installed only on `chase-sets/chase-sets`, with repository permissions Contents write, Workflows write and Metadata read, and no Administration, Secrets or Actions write and no ruleset bypass. The default `github.token` cannot hold the Workflows permission, so it cannot move `production` across commits that change `.github/workflows`. It is a separate App from the rotation App; neither App's key serves the other's purpose.

- Custody: the App ID is the variable `PRODUCTION_MARKER_APP_ID` and the private key is the secret `PRODUCTION_MARKER_APP_PRIVATE_KEY`, both only in environment `production`. The key is CI/deploy-only: it is never in the agent tier or the Bitwarden project, and agents read only the App's nonsecret metadata. Creating the App, storing its key and changing its permissions or installation is production credential custody and stays with the operator.
- Use: `.github/workflows/platform-production.yml` mints a token with the full-SHA `actions/create-github-app-token`, `owner` and `repositories` set to this repository, and only `permission-contents: write` and `permission-workflows: write`, immediately before each step that can publish: `Capture production rollback target` on a retry attempt (its reconcile runs first), `Mark production release`, and the marker-only `Reconcile retained production marker`. The token expires after an hour and the action revokes it when the job ends. No other job or step reads the key or the token.
- Boundary: `scripts/production-release-marker.mjs` removes `PRODUCTION_MARKER_PUSH_TOKEN` from its environment before any read or child process and hands it only to the `git push --atomic` child, as `GIT_CONFIG_*` environment entries that reset and replace checkout's `http.https://github.com/.extraheader`. It never enters argv, a URL, persisted git config, logs, outputs or artifacts; every fetch and `ls-remote` keeps checkout's `github.token`, and registry and Helm commands never see it. Without a token the push refuses with `production marker publisher authority unavailable`; an already complete marker needs none. The mint steps continue on error, so a failed mint leaves the marker step as the job's only failed step for retry and marker-only admission.
- Triggers: a push made with an App token starts workflows, unlike one made with `github.token`, so no workflow may trigger on a push to `production` or a `release-*` tag. `scripts/digitalocean-platform-config.test.mjs` enforces this.
- Rotation: generate a new private key in the App's settings, store it as the `production` environment secret, confirm the next marker publication succeeds, then delete the old key. `credential:rotate` does not apply because the key spans several lines. The daily check ages the key against `maxAgeDays`; it has no liveness check.
- Revocation: to stop every marker push, suspend the App's installation on the repository. To retire one key, add its replacement first (GitHub keeps at least one key) and then delete it. A token already minted expires within an hour.
- Proof: only a marker publication whose push the repository rules accept with the App as actor proves the key; fixtures or a minted token alone do not.
