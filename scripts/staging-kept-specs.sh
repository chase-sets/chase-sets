#!/usr/bin/env bash
# Runs the kept Corten browser specs against the deployed staging hosts and prepares their responsive evidence.
# Usage: staging-kept-specs.sh <release checkout>, from a directory that holds scripts/staging-kept-spec-report.mjs.
# The staging advisory workflow takes both files from its own commit; the applied release's checkout holds the
# specs, their tools and the Terraform root.
set -euo pipefail
scripts_root="$PWD"
cd "$1"
platform_root="infrastructure/digitalocean/platform"
missing_trust_inputs=()
for name in PLATFORM_ADMIN_EMAIL PLATFORM_ADMIN_PASSWORD; do
  if [ -z "${!name:-}" ]; then
    missing_trust_inputs+=("$name")
  fi
done
if [ "${#missing_trust_inputs[@]}" -gt 0 ]; then
  printf 'credentials-not-threaded: staging marketplace E2E missing required trust inputs: %s\n' "${missing_trust_inputs[*]}" >&2
  exit 1
fi
admin_domain="$(terraform -chdir="$platform_root" output -raw admin_domain)"
marketplace_domain="$(terraform -chdir="$platform_root" output -json marketplace_domains | jq -r '.[0] // empty')"
landing_domain="$(terraform -chdir="$platform_root" output -raw landing_domain)"
if [ -z "$admin_domain" ] || [ -z "$marketplace_domain" ] || [ -z "$landing_domain" ]; then
  echo "Required staging admin, marketplace, or landing domain was not present in Terraform outputs." >&2
  exit 1
fi
export ADMIN_WEB_URL="https://${admin_domain}" MARKETPLACE_WEB_URL="https://${marketplace_domain}" PUBLIC_WEB_URL="https://${landing_domain}"
# Corten serves all three staging hosts, so each host runs the same kept spec list as its Corten
# browser gate in platform-pr.yml, under that gate's system flag; marketplace-web and admin-web
# contracts are skipped or not run there. Every list runs even when an earlier one fails.
# Each list has its own time budget, so an overrun list is stopped with time left to report what
# failed, and cannot use up the time of the lists after it. The native wait (at most 135s) and the
# three budgets (180s, 420s and 120s, each plus a 10s kill grace) fit inside the step's 16 minutes.
# Staging pages show live values (an admin spec shows a freshly created API key before revoking it, and
# builds locators from it), so nothing Playwright prints reaches this log: its output streams are
# discarded and each list writes a JSON report to its own file. A reader then prints only repo-derived
# metadata (counts, failed spec lines, projects, titles, statuses) plus a fixed error category, and an
# error location only when it is one of the list's own spec files. Any reader failure prints a fixed line.
declare -A list_budget_seconds=([corten-marketplace]=180 [corten-admin]=420 [corten-public]=120)
# The scenario seed leaves the native Discovery host's groups to the host. Wait, bounded and
# before the lists' budgets start, for its category and search groups to report caught up
# before the lists search the seeded items. The gate checks its budget between polls, so a hard
# timeout bounds a hung request. It exits 0 when its budget runs out and nonzero only when it
# cannot run; the hard timeout ends it with 124 (or 137 after the kill grace), reported as not
# finishing in time. Only its convergence fields are printed. In every case the lists still run.
native_gate="${RUNNER_TEMP}/native-discovery-convergence.json"
native_status=0
timeout --kill-after=5s 130s node ./scripts/guest-buy-now-freshness-probe.mjs \
  --convergence-gate \
  --environment staging \
  --admin-base-url "https://${admin_domain}" \
  --convergence-budget-ms 120000 \
  --convergence-poll-interval-ms 5000 \
  --convergence-projection-names "discovery-category-projection,discovery-search-item-projection" \
  --out "$native_gate" >/dev/null 2>&1 || native_status=$?
if [ "$native_status" -eq 124 ] || [ "$native_status" -eq 137 ]; then
  echo "The native Discovery convergence wait did not finish within 130s; running the lists anyway." >&2
elif [ "$native_status" -ne 0 ]; then
  echo "The native Discovery convergence wait could not run; running the lists anyway." >&2
fi
echo "Native Discovery host converged: $(jq -r 'if .gate.converged == null then "unknown" else (.gate.converged | tostring) end' "$native_gate" 2>/dev/null || echo unknown), after ms: $(jq -r '.gate.convergedAfterMs // "none"' "$native_gate" 2>/dev/null || echo none)"
reports_dir="${RUNNER_TEMP}/staging-kept-specs"
rm -rf "$reports_dir"
mkdir -p "$reports_dir"
failed_lists=()
# Playwright empties its output directory when a run starts, so each list writes to its own: the
# responsive evidence check below reads all three.
run_kept_specs() {
  local system="$1" project="$2" budget report progress
  shift 2
  budget="${list_budget_seconds[$system]}"
  report="${reports_dir}/${system}.json"
  progress="${reports_dir}/${system}.progress.jsonl"
  echo "::group::Staging ${system} kept specs"
  if ! CHASE_SETS_BROWSER_E2E_SYSTEM="$system" PLAYWRIGHT_JSON_OUTPUT_FILE="$report" \
    PLAYWRIGHT_PROGRESS_FILE="$progress" \
    timeout --kill-after=10s "${budget}s" \
    pnpm exec playwright test "$@" --project="$project" \
    --output="artifacts/playwright/test-results/${system}" \
    --reporter=json,./scripts/lib/playwright-progress-reporter.ts >/dev/null 2>&1; then
    failed_lists+=("$system")
  fi
  (
    cd "$scripts_root" &&
      node scripts/staging-kept-spec-report.mjs "$system" "$report" "$progress" "$@"
  ) 2>/dev/null ||
    echo "${system}: the Playwright report was unreadable; details withheld."
  echo "::endgroup::"
}
run_kept_specs corten-marketplace marketplace-chromium \
  deployables/corten-pilot/e2e/critical-flows.spec.ts \
  deployables/corten-pilot/e2e/buyer-purchase-journey.spec.ts \
  deployables/corten-pilot/e2e/marketplace-navigation.spec.ts \
  deployables/corten-pilot/e2e/marketplace-shell-header.spec.ts \
  deployables/corten-pilot/e2e/responsive-evidence-contract.spec.ts \
  deployables/corten-pilot/e2e/search-scroll-restoration.spec.ts
run_kept_specs corten-admin admin-web-chromium \
  deployables/corten-pilot/e2e/admin/access-account-badges.spec.ts \
  deployables/corten-pilot/e2e/admin/access-api-keys.spec.ts \
  deployables/corten-pilot/e2e/admin/access-invitations.spec.ts \
  deployables/corten-pilot/e2e/admin/access-sessions.spec.ts \
  deployables/corten-pilot/e2e/admin/access-users-memberships.spec.ts \
  deployables/corten-pilot/e2e/admin/admin-cross-cutting-topology.spec.ts \
  deployables/corten-pilot/e2e/admin/admin-tablet-navigation.spec.ts \
  deployables/corten-pilot/e2e/admin/auth-shell-rbac.spec.ts \
  deployables/corten-pilot/e2e/admin/catalog-import-job-status-filter.spec.ts \
  deployables/corten-pilot/e2e/admin/catalog-integrations.spec.ts \
  deployables/corten-pilot/e2e/admin/catalog-modeling.spec.ts \
  deployables/corten-pilot/e2e/admin/catalog-provider-job-diagnostics.spec.ts \
  deployables/corten-pilot/e2e/admin/catalog-scopes.spec.ts \
  deployables/corten-pilot/e2e/admin/commerce-commercial-terms.spec.ts \
  deployables/corten-pilot/e2e/admin/commerce-postage-policies.spec.ts \
  deployables/corten-pilot/e2e/admin/commerce-wallet-adjustments.spec.ts \
  deployables/corten-pilot/e2e/admin/growth-google-shopping-waitlist.spec.ts \
  deployables/corten-pilot/e2e/admin/growth-promo-bar.spec.ts \
  deployables/corten-pilot/e2e/admin/platform-projection-operations.spec.ts \
  deployables/corten-pilot/e2e/admin/support-platform-feedback.spec.ts \
  deployables/corten-pilot/e2e/admin/support-requests.spec.ts
run_kept_specs corten-public public-web-chromium \
  deployables/corten-pilot/e2e/public/landing-disclosure.spec.ts \
  deployables/corten-pilot/e2e/public/privacy-policy.spec.ts \
  deployables/corten-pilot/e2e/public/public-shell-gutter.spec.ts
if [ "${#failed_lists[@]}" -gt 0 ]; then
  echo "::error::Staging kept browser specs failed: ${failed_lists[*]}" >&2
  exit 1
fi
checkout_tree="$(git rev-parse --verify "${RELEASE_COMMIT}^{tree}")"
checkout_parents="$(git show -s --diff-merges=off --format=%P "$RELEASE_COMMIT")"
executed_base="$(printf '%s\n' "$checkout_parents" | awk '{print $1}')"
[ -n "$executed_base" ] || { echo "The released commit has no parent; retained evidence cannot bind to a release history." >&2; exit 1; }
export RESPONSIVE_EVIDENCE_PRODUCER_OUTCOME=success
export RESPONSIVE_EVIDENCE_PRODUCER_REPORTS="${RUNNER_TEMP}/staging-kept-specs/corten-marketplace.json:${RUNNER_TEMP}/staging-kept-specs/corten-admin.json:${RUNNER_TEMP}/staging-kept-specs/corten-public.json"
export RESPONSIVE_EVIDENCE_SOURCE_HEAD_SHA="$RELEASE_COMMIT"
export RESPONSIVE_EVIDENCE_SOURCE_HEAD_TREE_SHA="$checkout_tree"
export RESPONSIVE_EVIDENCE_CHECKOUT_SHA="$RELEASE_COMMIT"
export RESPONSIVE_EVIDENCE_CHECKOUT_TREE_SHA="$checkout_tree"
export RESPONSIVE_EVIDENCE_CHECKOUT_PARENTS="$checkout_parents"
export RESPONSIVE_EVIDENCE_EXECUTED_BASE_SHA="$executed_base"
executed_base_tree="$(git rev-parse --verify "${executed_base}^{tree}")"
export RESPONSIVE_EVIDENCE_EXECUTED_BASE_TREE_SHA="$executed_base_tree"
export RESPONSIVE_EVIDENCE_EVENT_BASE_SHA="$executed_base"
export RESPONSIVE_EVIDENCE_JOB_INDEX=0
node ./scripts/validate-responsive-evidence-artifacts.mjs --prepare-hosted-artifact --suite-batch=staging-advisory \
  --artifact-root=artifacts/playwright/test-results/corten-marketplace \
  --artifact-root=artifacts/playwright/test-results/corten-admin \
  --artifact-root=artifacts/playwright/test-results/corten-public
