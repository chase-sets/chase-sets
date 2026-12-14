# Playwright E2E

Browser e2e tests use the official Playwright test runner and the worktree sandbox ports.

## Charter

The Playwright e2e layer exists to catch composition and wiring failures that only surface in a real browser against the assembled deployable -- server-side rendering, hydration, redirect chains, cross-context route handoffs, and the payment iframe handoff -- and not to re-test domain logic that the vitest unit, route, and acceptance suites already own; concretely, the browser suites assert that decomposed and critical routes mount, authenticate, redirect, and recover (rendering their recovery surfaces instead of the root error boundary) when SSR composes cross-context loaders, while the depth of checkout fee math, payment capture, sell-list readiness, and claim-token lifecycles stays with the vitest suites, so e2e specs are added only where launch risk lives in the composition seam (auth gates, readiness redirect chains, confirmation-surface error boundaries, guest claim entry points) and are kept in the change-scope-gated CI lane with no always-on browser matrix.

## Suite coverage

The named suites in `scripts/e2e-suites.mjs` are command suites (agent apps, the MCP SDK journey and the TCGplayer extensions) that `scripts/run-e2e-suite.mjs` runs. Change-scope selection (`e2eSuiteIdsForChangedFile`) decides _whether_ e2e runs and _which_ suites, keyed off path globs.

The marketplace host is served by the Corten marketplace, so the marketplace has no named suite. Its browser coverage is the required `Corten Marketplace Browser Tests` job in `platform-pr.yml`, which runs the kept specs under `deployables/corten-pilot/e2e/` by path. Change scope selects it (`corten_marketplace_browser_required`) for the pilot's marketplace paths and for the Bounded Context, route and spec ownership that used to select a marketplace suite (`cortenMarketplaceBrowserOwnership()` in `scripts/e2e-suites.mjs`). The `@marketplace-*` tags left in those specs are labels only; nothing greps for them.

The admin host is served by the Corten admin, so the admin has no named suite either. Its browser coverage is the required `Corten Admin Browser Tests` job in `platform-pr.yml`, which runs the kept specs under `deployables/corten-pilot/e2e/admin/` by path (`CHASE_SETS_BROWSER_E2E_SYSTEM=corten-admin`) through the `admin-web-chromium` Playwright project (the name predates the Corten admin). Change scope selects it (`corten_admin_browser_required`) for the pilot's admin paths, the Bounded Context and route ownership that used to select an admin suite, and seed changes in the contexts those specs read. A new admin spec joins the job by being added to its path list. The `@catalog-admin-*` and `@admin-*` tags left in those specs are labels only.

### Public specs

The kept public specs live in `deployables/corten-pilot/e2e/public/**/*.spec.ts`, outside this named-suite catalog: `e2eSuites` has no public entry, and `e2eNoSuiteExclusions` records the tree. The `public-web-chromium` Playwright project exists exactly when `PUBLIC_WEB_URL` names a running public host (`includePublicWebProject` in `playwright.config.ts`). On PR CI the required `Corten Public Browser Tests` job in `platform-pr.yml` runs these specs by path against the Corten public app (`CHASE_SETS_BROWSER_E2E_SYSTEM=corten-public`, which sets `PUBLIC_WEB_URL` to that app), and change scope selects it (`corten_public_browser_required`) for the pilot's public and platform paths and for these specs. Against a deployed target they run under `pnpm run test:e2e:deployed` with `PUBLIC_WEB_URL` set.

Without `PUBLIC_WEB_URL` no project matches the tree, so the specs simply do not run. That is what keeps a Public Presence route such as `/privacy`, which only the public host serves, from being answered on the marketplace host, which serves it as the deterministic not-found shell.

## Local Setup

```powershell
pnpm run deps:install
pnpm run sandbox:doctor
pnpm run test:e2e:install
```

## Run

```powershell
pnpm run test:e2e
```

The Playwright config starts `pnpm run dev:browser-e2e` when the sandbox server is not already running. That command boots platform API, platform worker and the Corten admin (`browser-e2e-corten-admin`) for the current worktree; build the admin binary first with `cargo build -p corten-pilot-admin` in `deployables/corten-pilot`. It does not boot the Corten public app, so public specs cannot run in this mode -- use a deployed target instead.

Run one or more named suites with a comma-separated list:

```powershell
pnpm run test:e2e:suite agent_apps
```

Run kept admin specs by path against the Corten admin:

```powershell
pnpm exec playwright test deployables/corten-pilot/e2e/admin/catalog-integrations.spec.ts
```

Reports and failure artifacts are written under ignored `artifacts/playwright/` folders for local diagnosis. Raw
`report` and `test-results` trees are intentionally not uploaded by repository workflows.

## Responsive evidence

Screenshot-backed responsive claims are registered in
`infrastructure/playwright-evidence/responsive-evidence-manifest.json` and captured only through
`captureResponsiveEvidence`. The contract sets the registered viewport, verifies
the exact route, requires one visible target with populated target-relative
children, executes the registered layout measurements, and writes paired
screenshot and runtime-manifest attachments. The closed runtime manifest binds
the exact claim, route, fixture, viewport, target, screenshot path/digest,
source-claim digest, and Playwright-config digest. It does not declare a trace
unless the configured successful run produces and binds one.

The structure check applies only to manifest-designated claims. It rejects
optional locator-count or visibility gates, swallowed assertion failures, and
direct screenshots in those tests; ordinary conditional Playwright behavior
outside designated evidence remains valid.

After a complete suite run, artifact validation rejects missing, stale,
substituted, duplicate, cross-claim, and unknown-field payloads. Validation remains part of the E2E command, but the
validated files remain local to the runner until the separately reviewed publication boundary is available.

## Market-following journey package

The package's only target below left with marketplace-web, so every run is now "absent or unenrolled" and produces no package. [#12101 [ci] Retarget or retire the market-following journey package, whose only target left with marketplace-web](https://github.com/chase-sets/chase-sets/issues/12101) retargets or retires it; until then this section describes the mechanism only.

The `e2e-tests` job keeps a closed, trace-free package for one target: the test in
`deployables/marketplace/e2e/market-following-offers.spec.ts` under `marketplace-chromium`. The target is enrolled only
when its first attempt attaches a v1 `market-following-command-timeline` JSON timeline. Each capture is attached as
`testInfo.attach(<checkpoint>, { body, contentType: "image/png" })` after its matching `capture` timeline entry:
`journey-review-390`, `journey-review-1440`, `journey-active-390`, `journey-active-1440` (buyer,
`/account/offers/submitted`) and `journey-checkout-confirmation-1440` (seller,
`/checkout/sell/session/:sessionId/confirmation`), at 390x844 or 1440x1000. The closed timeline, result and manifest
schemas, enums and caps live in `scripts/lib/journey-package-contract.mjs`.

`scripts/lib/journey-package-reporter.mjs` records only the target's attempts in the runner-local
`artifacts/playwright/test-results/journey-package-record/`; it is inert under `--list`, a command-line `--reporter`,
and for every other test. After every non-cancelled producer run, `Prepare journey package` runs
`node ./scripts/prepare-journey-package.mjs`, which rebuilds `artifacts/journey-package/` (`result.json`,
`timeline.json`, `captures/<checkpoint>.png`, `manifest.json`) from parsed values, validates the staged copy, and
renames it into place:

| Producer | Target (first attempt) | Upload | Step exit |
| --- | --- | --- | --- |
| success | passed, complete timeline, all five captures | `journey-package-<run>-<attempt>-<job-index>` | 0 |
| success | skipped, expected failure, retry-recovered | `journey-package-diagnostics-<run>-<attempt>-<job-index>` | 0 |
| failure | failed, timed out, interrupted, not executed | diagnostics, `partial: true` | 0 (job stays red) |
| either | absent or unenrolled | none; step summary only | 0 |
| success | passed but incomplete | none | non-zero |
| either | unsafe, conflicting, stale or over-cap content | none | non-zero |

Caps are 12 MiB per PNG, 256 KiB for the timeline and 64 KiB for `result.json` and `manifest.json`; over cap refuses
and nothing is truncated. PNGs are rebuilt from CRC-checked critical chunks, and text or EXIF chunks refuse. Traces,
video, the HTML report, error text, `error-context`, logs and every automatic or unlisted attachment stay on the
runner; the step summary counts the excluded attachments. The raw `report` and `test-results` roots are still never
uploaded.

Check a downloaded package before relying on it:

```powershell
node scripts/prepare-journey-package.mjs --inspect <download-dir> --expect-test deployables/marketplace/e2e/market-following-offers.spec.ts --expect-run <run> --expect-attempt <attempt> --expect-job <check-run-id> --expect-job-index <job-index> --expect-source-head <sha>
```

## Deployed Targets

Playwright can run against an already deployed environment without starting the local sandbox server:

```bash
PLAYWRIGHT_SKIP_WEB_SERVER=true \
ADMIN_WEB_URL=https://admin.staging.chasesets.com \
CATALOG_ADMIN_E2E_EMAIL=admin@example.com \
CATALOG_ADMIN_E2E_PASSWORD=... \
MARKETPLACE_WEB_URL=https://marketplace.staging.chasesets.com \
PUBLIC_WEB_URL=https://www.staging.chasesets.com \
pnpm run test:e2e:deployed
```

Use `MARKETPLACE_E2E_EMAIL`, `MARKETPLACE_E2E_PASSWORD`, and `MARKETPLACE_E2E_SEARCH_QUERY` to override the default synthetic account and search term. Deployed staging and production registration is invitation-only, so the Corten marketplace cart sign-in check is skipped on a deployed target unless `MARKETPLACE_E2E_EMAIL` and `MARKETPLACE_E2E_PASSWORD` name an existing account; against the local sandbox the suite registers a throwaway account instead. Use `CATALOG_ADMIN_E2E_EMAIL` and `CATALOG_ADMIN_E2E_PASSWORD` when running admin-web suites against a deployed target; deployed admin-web checks are skipped when either admin credential is missing. `PUBLIC_WEB_URL` is the sole opt-in for public coverage: set it to a running public host to add the `public-web-chromium` project and run `deployables/corten-pilot/e2e/public/**`, and omit it to leave those specs uncollected. Staging production promotion runs this mode after staging smoke checks and before production deployment can start.

## CI

The Platform PR workflow runs `E2E Tests` as a required full-battery job before `PR Required` can pass on merge-group runs and on pull requests labeled `full-ci` or `preview`. CI installs Chromium and Linux browser dependencies with:

```bash
pnpm exec playwright install --with-deps chromium
```

The job then runs:

```bash
pnpm run test:e2e:suite "$E2E_SUITES"
```

The selected suite list comes from change-scope metadata. CI runs those suites in one Playwright invocation so Chromium installation and the marketplace sandbox boot happen once per PR job.

The PR and catalog-provider UAT workflows do not publish Playwright output. Production failure handling preserves only
the existing release-health JSON evidence, and the staging advisory workflow preserves only its closed-schema
`artifacts/staging-advisory-evidence/summary.json` under the existing advisory artifact identity and retention. A
disable-only rollback may turn either safe upload off or repair that exact safe path; it must never restore a raw
Playwright root.
