import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  batchBrowserE2eSuiteIds,
  cortenAdminBrowserSelectedByChangedFile,
  cortenMarketplaceBrowserSelectedByChangedFile,
  e2eSuites,
  e2eSuiteIdsForChangedFile,
  orderE2eSuiteIds,
} from "./e2e-suites.mjs";
import { listWorkspacePackages, normalizePath, repoRoot } from "./lib/repo.mjs";
import { classifyIntegrationRisk } from "./lib/risk-policy-v1.mjs";
import { resolveRequiredProofPaths, unavailableChangeSetSelectionMode } from "./lib/context-proof-sets.mjs";
import { touchesDiscoverySuggestionParity } from "./lib/discovery-suggestion-parity-scope.mjs";
import {
  onlySelectedBrowserStepsChanged,
  platformPrChangeDoesNotAffectDb,
  platformPrWorkflow,
  setupPnpmAction,
} from "./lib/platform-pr-db-scope.mjs";

const rootDir = fileURLToPath(new URL("../", import.meta.url));

export class StaticScopeDerivationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "StaticScopeDerivationError";
    this.code = code;
  }
}

function normalizeStaticChangedPath(filePath, repoRoot) {
  const absolutePath = path.resolve(repoRoot, filePath);
  const relativePath = path.relative(repoRoot, absolutePath);
  if (
    relativePath === "" ||
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  ) {
    throw new StaticScopeDerivationError(
      "STATIC_SCOPE_CHANGED_FILES_INVALID",
      `changed path is outside the repository: ${filePath}`,
    );
  }
  return relativePath.replaceAll("\\", "/");
}

function parseChangedFilesJson(value, repoRoot) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new StaticScopeDerivationError("STATIC_SCOPE_CHANGED_FILES_INVALID", "CHANGED_FILES_JSON must be valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string" || entry.length === 0)) {
    throw new StaticScopeDerivationError(
      "STATIC_SCOPE_CHANGED_FILES_INVALID",
      "CHANGED_FILES_JSON must be an array of non-empty paths",
    );
  }
  return [...new Set(parsed.map((filePath) => normalizeStaticChangedPath(filePath, repoRoot)))];
}

export function parseNameStatusZ(output) {
  const tokens = String(output).split("\0").filter(Boolean);
  const files = [];
  for (let index = 0; index < tokens.length; ) {
    const status = tokens[index++];
    if (/^[RC]\d*$/.test(status)) {
      if (index + 1 >= tokens.length) {
        throw new StaticScopeDerivationError(
          "STATIC_SCOPE_DIFF_INVALID",
          `git diff returned an incomplete ${status} record`,
        );
      }
      files.push(tokens[index++], tokens[index++]);
      continue;
    }
    if (!/^[AMDTUXB]$/.test(status) || index >= tokens.length) {
      throw new StaticScopeDerivationError(
        "STATIC_SCOPE_DIFF_INVALID",
        `git diff returned an invalid name-status record near ${status}`,
      );
    }
    files.push(tokens[index++]);
  }
  return [...new Set(files)];
}

export function deriveStaticChangedFiles({
  repoRoot = rootDir,
  env = process.env,
  execGit = (args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
} = {}) {
  if (Object.hasOwn(env, "CHANGED_FILES_JSON") && env.CHANGED_FILES_JSON !== undefined) {
    return {
      source: "CHANGED_FILES_JSON",
      files: parseChangedFilesJson(env.CHANGED_FILES_JSON, repoRoot),
    };
  }
  let insideWorkTree;
  try {
    insideWorkTree = execGit(["rev-parse", "--is-inside-work-tree"]).trim();
  } catch {
    throw new StaticScopeDerivationError(
      "STATIC_SCOPE_NOT_GIT_REPOSITORY",
      "could not confirm that changed-file derivation is running inside a Git worktree",
    );
  }
  if (insideWorkTree !== "true") {
    throw new StaticScopeDerivationError(
      "STATIC_SCOPE_NOT_GIT_REPOSITORY",
      "changed-file derivation is not running inside a Git worktree",
    );
  }
  let mergeBase;
  try {
    mergeBase = execGit(["merge-base", "refs/remotes/origin/main", "HEAD"]).trim();
  } catch {
    throw new StaticScopeDerivationError(
      "STATIC_SCOPE_MERGE_BASE_FAILED",
      "could not derive the merge-base for refs/remotes/origin/main and HEAD",
    );
  }
  if (!mergeBase) {
    throw new StaticScopeDerivationError(
      "STATIC_SCOPE_MERGE_BASE_FAILED",
      "the merge-base for refs/remotes/origin/main and HEAD was empty",
    );
  }
  try {
    return {
      source: "git merge-base",
      files: parseNameStatusZ(
        execGit(["diff", "--name-status", "-z", "--find-renames", "--diff-filter=ACMRTD", `${mergeBase}...HEAD`, "--"]),
      ),
    };
  } catch (error) {
    if (error instanceof StaticScopeDerivationError) throw error;
    throw new StaticScopeDerivationError(
      "STATIC_SCOPE_DIFF_FAILED",
      "could not derive changed paths from the merge-base",
    );
  }
}

const docsOnlyPatterns = [/^docs\//, /^artifacts\//, /^\.codex\//, /^README\.md$/, /^AGENTS\.md$/, /^.*\.md$/];
const platformApiParityDocPatterns = [/^docs\/api\/marketplace\.openapi\.json$/];
// The Catalog staging provider UAT spec's synthetic tests answer every request with page.route, so
// they run on PR CI without staging. A change to the spec, the support modules it imports, the
// Playwright config or the Corten admin's catalog screens can turn them red.
const catalogUatSyntheticPatterns = [
  /^deployables\/corten-pilot\/e2e\/admin\/catalog-staging-provider-sync\.uat\.spec\.ts$/,
  /^deployables\/corten-pilot\/e2e\/admin\/support\/(?:whole-game-rehearsal|whole-game-credential-probe-test-support|representative-catalog-evidence)\.ts$/,
  /^playwright\.config\.ts$/,
  /^deployables\/corten-pilot\/admin\/src\/catalog\//,
];
// The Corten marketplace browser tests run the kept browser specs in deployables/corten-pilot/e2e against
// the Corten pilot's marketplace, which serves production. A change to the pilot's marketplace or platform
// code, its build inputs, those specs and their support modules or the dev-system target that boots it can
// turn them red. The Bounded Context, route and spec ownership in e2e-suites.mjs selects it too, wherever
// that ownership picked a marketplace suite before the Corten marketplace replaced marketplace-web. Its worker
// runs the native Discovery host against the sandbox Postgres's TLS, so the host, the crates it builds from,
// the worker code that supervises it and dispatches to it, and that Postgres's definition select it as well.
const cortenMarketplaceBrowserPatterns = [
  /^deployables\/corten-pilot\/(?:marketplace|platform)\/(?!.*\.md$)/,
  /^deployables\/platform-worker\/native\/(?!.*\.md$)/,
  /^deployables\/platform-worker\/src\/(?:discovery-category-host|config|main)\.ts$/,
  /^infrastructure\/platform-runtime\/(?:projection-dispatch|worker)\.ts$/,
  /^infrastructure\/bounded-context-runtime\/projection-groups\.ts$/,
  /^bounded-contexts\/discovery\/support\/runtime-support\/slug-backend\/(?!.*\.md$)/,
  /^bounded-contexts\/discovery\/features\/(?:categories|search)\/read-model\/(?:category|search)-projection-(?:runner|backend)\/(?!.*\.md$)/,
  /^bounded-contexts\/identity\/features\/founders-cohort\/read-model\/founders-cohort-worker\/(?!.*\.md$)/,
  /^infrastructure\/bounded-context-runtime\/native(?:-projection-runner)?\/(?!.*\.md$)/,
  /^infrastructure\/platform-runtime\/native\/(?!.*\.md$)/,
  /^infrastructure\/event-core-postgres\/native(?:-read-model)?\/(?!.*\.md$)/,
  /^docker-compose\.dev\.yml$/,
  /^deployables\/corten-pilot\/Cargo\.(?:toml|lock)$/,
  /^deployables\/corten-pilot\/scripts\/export\.mjs$/,
  /^deployables\/corten-pilot\/e2e\/(?!admin\/|public\/|account-payment-stripe-embed\.uat\.spec\.ts$|support\/stripe-embed-uat-identity\.ts$)/,
  /^scripts\/(?:dev-system|dev-system-config|platform-compose-ingress)\.mjs$/,
];
// The Corten admin browser tests run the kept admin browser specs in deployables/corten-pilot/e2e/admin
// against the Corten pilot's admin, which serves production. A change to the pilot's admin or platform
// code, its build inputs, those specs and their support modules or the dev-system target that boots it can
// turn them red. The Bounded Context, route and spec ownership in e2e-suites.mjs selects it too, wherever
// that ownership picked an admin suite before the Corten admin replaced admin-web. The staging provider UAT
// and its support modules sit beside the kept specs but are not kept specs: the Catalog UAT Synthetic Tests
// gate runs them.
const cortenAdminBrowserPatterns = [
  /^deployables\/corten-pilot\/(?:admin|platform)\/(?!.*\.md$)/,
  /^deployables\/corten-pilot\/Cargo\.(?:toml|lock)$/,
  /^deployables\/corten-pilot\/scripts\/export\.mjs$/,
  /^deployables\/corten-pilot\/e2e\/admin\/(?!catalog-staging-provider-sync\.uat\.spec\.ts$|support\/(?:whole-game-rehearsal|whole-game-credential-probe-test-support|representative-catalog-evidence)\.ts$)/,
  /^scripts\/(?:dev-system|dev-system-config|platform-compose-ingress|browser-e2e-readiness)\.mjs$/,
];
// The Corten public browser tests run the kept public browser specs in deployables/corten-pilot/e2e/public
// against the Corten pilot's public app, which serves production. A change to the pilot's public or platform code, its build inputs, those
// specs or the dev-system target that boots it can turn them red. The specs import no support modules. This is
// the shortest of the three Corten browser jobs, so it also proves a change to the Chromium installer they share.
const cortenPublicBrowserPatterns = [
  /^scripts\/playwright-chromium-install\.mjs$/,
  /^deployables\/corten-pilot\/(?:public|platform)\/(?!.*\.md$)/,
  /^deployables\/corten-pilot\/Cargo\.(?:toml|lock)$/,
  /^deployables\/corten-pilot\/scripts\/export\.mjs$/,
  /^deployables\/corten-pilot\/e2e\/public\//,
  /^scripts\/(?:dev-system|dev-system-config|platform-compose-ingress|browser-e2e-readiness)\.mjs$/,
];
const boundedContextManifest = /^bounded-contexts\/[^/]+\/context\.json$/;
// The served Corten images build with the pilot workspace lock, which resolves these local
// dependency manifests even though the Discovery service is packaged separately. The marketplace's
// image also compiles the telemetry crate.
const cortenReleaseCargoPatterns = [
  /^bounded-contexts\/discovery\/features\/search\/read-model\/suggestion-backend\/Cargo\.toml$/,
  /^infrastructure\/event-core-postgres\/native\/Cargo\.toml$/,
  /^infrastructure\/observability\/native\/(?:Cargo\.toml|src\/.*\.rs)$/,
];
// The Corten pilot check is required for the apps, their build and export files, the action,
// and the sources that feed the marketplace route and analytics exports.
const cortenPilotCheckPatterns = [
  /^deployables\/corten-pilot\/(?:admin|discovery-api|marketplace|platform|public)\/(?!.*\.md$)/,
  ...cortenReleaseCargoPatterns,
  /^bounded-contexts\/discovery\/features\/search\/read-model\/suggestion-backend\/src\/.*\.rs$/,
  /^bounded-contexts\/discovery\/features\/search\/domain\/query-vocabulary-default\.json$/,
  /^infrastructure\/event-core-postgres\/native\/src\/.*\.rs$/,
  /^deployables\/corten-pilot\/Cargo\.(?:toml|lock)$/,
  /^deployables\/corten-pilot\/scripts\/export\.mjs$/,
  /^\.github\/actions\/corten-pilot-check\//,
  // The marketplace and public tests draw every state this contract lists.
  /^packages\/design-system\/ROUTE_VISUAL_CONTRACT\.json$/,
  boundedContextManifest,
  /^bounded-contexts\/discovery\/features\/item-detail\/domain\/rail-analytics-vocabulary\.json$/,
  // The marketplace's option labels are tested against Catalog's list.
  /^bounded-contexts\/catalog\/features\/dimensions\/api\/seed\.ts$/,
  // Its printings are tested against Catalog's field and card Blueprint ids.
  /^contracts\/catalog-seed\/ids\.ts$/,
  // Its connected agent page is tested to have a sentence for every reason in this list.
  /^infrastructure\/platform-runtime\/mcp-activity-reasons\.ts$/,
];
// The source-context wake registry is a static aggregate over per-context
// shard modules plus a shared entry builder. Every member of that file
// family must classify exactly like the pre-split single file did, including
// the platform-api contract coverage it feeds; a shard-only match would
// silently stop running those tests on a rollout-state change.
const contextMetadataRoutePatterns = [
  boundedContextManifest,
  /^infrastructure\/platform-runtime\/source-context-wake-registry(?:-entry)?\.ts$/,
  /^infrastructure\/platform-runtime\/source-context-wake-registry\/[^/]+\.ts$/,
  /^docs\/architecture\/push-first-projection-migration\.md$/,
];

const workflowPatterns = [/^\.github\/workflows\//, /^\.github\/actions\//];
const terraformPatterns = [/^infrastructure\/digitalocean\//, /^scripts\/terraform-offline-plan\.sh$/];
const planOnlyTerraformPatterns = [/^infrastructure\/digitalocean\/doks\//, /^scripts\/terraform-offline-plan\.sh$/];
const helmPatterns = [/^infrastructure\/helm\//];
const dockerPatterns = [/^Dockerfile$/, /^deployables\/[^/]+\/Dockerfile$/];
// The root Dockerfile's category-host stage builds the native Discovery category host from
// exactly these crates: the platform worker's native crate and its Cargo path closure, which the
// category-host-sources stage projects (scripts/native-host-sources.mjs). Their sources ship in
// the platform image.
export const categoryHostImageCrates = Object.freeze([
  "bounded-contexts/auth/features/agent-grants/api/revocation-recovery-runner",
  "bounded-contexts/auth/features/sessions/integrations/transactional-email/magic-link-email-runner",
  "bounded-contexts/auth/features/sessions/read-model/session-runner",
  "bounded-contexts/auth/support/auth-support/identity-account-capability-runner",
  "bounded-contexts/auth/support/auth-support/identity-account-runner",
  "bounded-contexts/auth/support/auth-support/identity-invitation-runner",
  "bounded-contexts/auth/support/auth-support/identity-membership-runner",
  "bounded-contexts/auth/support/auth-support/identity-user-runner",
  "bounded-contexts/auth/support/ucp-support/agent-webhooks/dispatch-runner",
  "bounded-contexts/auth/support/ucp-support/agent-webhooks/order-webhook-runner",
  "bounded-contexts/authenticity/features/cases/read-model/authenticity-case-runner",
  "bounded-contexts/catalog/features/alias-equivalence/read-model/alias-runner",
  "bounded-contexts/catalog/features/attention-queue/read-model/attention-dismissal-runner",
  "bounded-contexts/catalog/features/blueprints/read-model/admin-blueprint-runner",
  "bounded-contexts/catalog/features/blueprints/read-model/blueprint-runner",
  "bounded-contexts/catalog/features/catalog-items/read-model/admin-catalog-item-runner",
  "bounded-contexts/catalog/features/catalog-items/read-model/catalog-item-runner",
  "bounded-contexts/catalog/features/categories/read-model/admin-category-runner",
  "bounded-contexts/catalog/features/categories/read-model/category-runner",
  "bounded-contexts/catalog/features/components/read-model/admin-component-runner",
  "bounded-contexts/catalog/features/components/read-model/component-runner",
  "bounded-contexts/catalog/features/dimensions/read-model/dimension-runner",
  "bounded-contexts/catalog/features/display-templates/read-model/display-template-runner",
  "bounded-contexts/catalog/features/fields/read-model/field-runner",
  "bounded-contexts/catalog/features/product-contents/read-model/product-contents-runner",
  "bounded-contexts/catalog/features/product-measures/read-model/measure-resolution-runner",
  "bounded-contexts/catalog/features/product-measures/read-model/measures-runner",
  "bounded-contexts/catalog/features/provider-scope-discovery/api/provider-scope-refresh-runner",
  "bounded-contexts/catalog/features/provider-scope-mapping/read-model/provider-scope-mapping-runner",
  "bounded-contexts/catalog/features/reference-data/read-model/reference-data-runner",
  "bounded-contexts/catalog/features/scope-registry/read-model/scope-registry-runner",
  "bounded-contexts/catalog/features/source-observations/read-model/source-observation-runner",
  "bounded-contexts/catalog/support/authoring-support/bulk-authoring-jobs-runner",
  "bounded-contexts/channels/features/account-closure/integrations/account-closure-runner",
  "bounded-contexts/channels/features/connection-health/api/connection-health-runner",
  "bounded-contexts/channels/features/connections/read-model/connection-runner",
  "bounded-contexts/channels/features/connector-feed/integrations/market-evidence-erasure-runner",
  "bounded-contexts/channels/features/ebay-account-deletion/api/deletion-consumer-runner",
  "bounded-contexts/channels/features/ebay-account-deletion/api/receipt-expiry-runner",
  "bounded-contexts/channels/features/ebay-connection/api/credential-refresh-runner",
  "bounded-contexts/channels/features/ebay-connection/api/ebay-client",
  "bounded-contexts/channels/features/ebay-connection/api/listing-check-runner",
  "bounded-contexts/channels/features/ebay-connection/api/setup-check-runner",
  "bounded-contexts/channels/features/ebay-connection/read-model/setup-reconciliation-runner",
  "bounded-contexts/channels/features/ebay-listing-labels/api/listing-label-runner",
  "bounded-contexts/channels/features/ebay-orders/api/orders-runner",
  "bounded-contexts/channels/features/listing-composition/integrations/desired-state-runner",
  "bounded-contexts/channels/features/listing-composition/read-model/publication-facts-runner",
  "bounded-contexts/channels/features/live-export-snapshot/api/live-export-snapshot-runner",
  "bounded-contexts/channels/features/order-fulfillment-observations/integrations/observation-retry-runner",
  "bounded-contexts/channels/features/order-fulfillment-observations/read-model/item-facts-runner",
  "bounded-contexts/channels/features/outbound-sync/api/outbound-operations-runner",
  "bounded-contexts/channels/features/outbound-sync/read-model/tracking-writeback-runner",
  "bounded-contexts/channels/features/reconciliation/api/drift-reconciliation-runner",
  "bounded-contexts/channels/features/tcgplayer-csv/read-model/sync-run-runner",
  "bounded-contexts/channels/features/tcgplayer-orders/api/tcgplayer-order-runner",
  "bounded-contexts/checkout/features/cart/integrations/catalog/catalog-item-runner",
  "bounded-contexts/checkout/features/cart/integrations/catalog/catalog-picture-runner",
  "bounded-contexts/checkout/features/cart/integrations/identity/seller-accounts-runner",
  "bounded-contexts/checkout/features/cart/integrations/inventory/inventory-supply-runner",
  "bounded-contexts/checkout/features/cart/integrations/marketplace/listing-options-runner",
  "bounded-contexts/checkout/features/cart/read-model/cart-runner",
  "bounded-contexts/checkout/features/sell-list/integrations/marketplace/offer-standing-runner",
  "bounded-contexts/checkout/features/sell-list/read-model/sell-list-runner",
  "bounded-contexts/checkout/features/sessions/integrations/payments/payment-affordance-runner",
  "bounded-contexts/checkout/features/sessions/integrations/payments/payment-summary-runner",
  "bounded-contexts/checkout/features/sessions/read-model/session-runner",
  "bounded-contexts/collections/features/saved-list-valuation/read-model/valuation-runner",
  "bounded-contexts/collections/features/saved-lists/integrations/catalog/catalog-product-runner",
  "bounded-contexts/collections/features/saved-lists/read-model/picker-runner",
  "bounded-contexts/collections/features/saved-lists/read-model/saved-list-runner",
  "bounded-contexts/collections/features/saved-lists/read-model/shared-page-runner",
  "bounded-contexts/commercial-terms/features/agreements/integrations/identity/founders-window-runner",
  "bounded-contexts/commercial-terms/features/resolutions/integrations/account-source/account-runner",
  "bounded-contexts/commercial-terms/support/runtime-support/policy-document-runner",
  "bounded-contexts/customer-feedback/features/csat/read-model/csat-invitation-runner",
  "bounded-contexts/customer-feedback/features/cases/integrations/case-reaction-runner",
  "bounded-contexts/customer-feedback/features/cases/read-model/feedback-case-runner",
  "bounded-contexts/customer-feedback/features/attention/read-model/case-attention-runner",
  "bounded-contexts/customer-feedback/features/csat/read-model/csat-analytics-runner",
  "bounded-contexts/customer-feedback/features/csat/read-model/csat-outcome-fact-runner",
  "bounded-contexts/discovery/features/categories/read-model/category-projection-backend",
  "bounded-contexts/discovery/features/categories/read-model/category-projection-runner",
  "bounded-contexts/discovery/features/google-shopping-operations/api/sync-job-runner",
  "bounded-contexts/discovery/features/google-shopping-operations/read-model/feed-row-projection-backend",
  "bounded-contexts/discovery/features/google-shopping-operations/read-model/feed-row-projection-runner",
  "bounded-contexts/discovery/features/item-detail/read-model/item-detail-runner",
  "bounded-contexts/discovery/features/product-alerts/integrations/notifications/notification-runner",
  "bounded-contexts/discovery/features/product-alerts/read-model/alert-page-runner",
  "bounded-contexts/discovery/features/saved-list-addition/read-model/saved-list-picker-projection",
  "bounded-contexts/discovery/features/saved-list-addition/read-model/saved-list-picker-runner",
  "bounded-contexts/discovery/features/search/integrations/voyage-embeddings",
  "bounded-contexts/discovery/features/search/read-model/embedding-enrichment-runner",
  "bounded-contexts/discovery/features/search/read-model/search-projection-backend",
  "bounded-contexts/discovery/features/search/read-model/search-projection-runner",
  "bounded-contexts/discovery/support/market-support/listing-photo-runner",
  "bounded-contexts/discovery/support/market-support/market-projection-runner",
  "bounded-contexts/discovery/support/market-support/offer-standing-native",
  "bounded-contexts/discovery/support/market-support/offer-standing-runner",
  "bounded-contexts/discovery/support/runtime-support/slug-backend",
  "bounded-contexts/fulfillment/features/channel-fulfillment/integrations/order-observation-runner",
  "bounded-contexts/fulfillment/features/channel-fulfillment/integrations/tracking-outcome-runner",
  "bounded-contexts/fulfillment/features/channel-fulfillment/read-model/channel-record-runner",
  "bounded-contexts/fulfillment/features/return-shipments/api/return-label-runner",
  "bounded-contexts/fulfillment/features/return-shipments/integrations/support/support-return-source-runner",
  "bounded-contexts/fulfillment/features/return-shipments/read-model/return-shipment-runner",
  "bounded-contexts/fulfillment/features/shipments/api/postage-operation-runner",
  "bounded-contexts/fulfillment/features/shipments/integrations/source/fraud-source-runner",
  "bounded-contexts/fulfillment/features/shipments/integrations/source/group-admission-runner",
  "bounded-contexts/fulfillment/features/shipments/integrations/source/order-source-runner",
  "bounded-contexts/fulfillment/features/shipments/read-model/shipment-page-runner",
  "bounded-contexts/fulfillment/features/shipments/integrations/source/account-runner",
  "bounded-contexts/fulfillment/features/shipments/integrations/transactional-email/shipment-email-runner",
  "bounded-contexts/identity/features/account-profile-reports/integrations/moderation/profile-redaction-runner",
  "bounded-contexts/identity/features/accounts/domain/native-account-state",
  "bounded-contexts/identity/features/accounts/read-model/account-runner",
  "bounded-contexts/identity/features/api-keys/read-model/api-key-runner",
  "bounded-contexts/identity/features/consents/read-model/consent-runner",
  "bounded-contexts/identity/features/founders-cohort/integrations/marketplace/founder-number-runner",
  "bounded-contexts/identity/features/founders-cohort/read-model/founder-claim-runner",
  "bounded-contexts/identity/features/founders-cohort/read-model/founders-cohort-worker",
  "bounded-contexts/identity/features/invitations/read-model/invitation-runner",
  "bounded-contexts/identity/features/memberships/read-model/membership-runner",
  "bounded-contexts/identity/features/preferences/read-model/user-preferences-runner",
  "bounded-contexts/identity/features/shipping-addresses/read-model/shipping-address-runner",
  "bounded-contexts/identity/features/users/read-model/user-runner",
  "bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-projection",
  "bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-runner",
  "bounded-contexts/inventory/features/channel-sales/api/channel-sale-recorder",
  "bounded-contexts/inventory/features/channel-sku-links/api/channel-sku-read-port",
  "bounded-contexts/inventory/features/channel-sku-links/api/channel-sku-rematch-runner",
  "bounded-contexts/inventory/features/hold-collisions/read-model/hold-collision-runner",
  "bounded-contexts/inventory/features/holds/read-model/hold-runner",
  "bounded-contexts/inventory/features/import-batches/api/draft-listing-delivery-runner",
  "bounded-contexts/inventory/features/import-batches/api/import-batch-jobs-runner",
  "bounded-contexts/inventory/features/import-batches/api/import-retention-runner",
  "bounded-contexts/inventory/features/import-batches/api/live-export-checker",
  "bounded-contexts/inventory/features/import-batches/domain/native-draft-listing-message",
  "bounded-contexts/inventory/features/inventory-items/integrations/catalog/catalog-item-runner",
  "bounded-contexts/inventory/features/inventory-items/read-model/item-ledger-runner",
  "bounded-contexts/inventory/features/inventory-items/read-model/item-runner",
  "bounded-contexts/inventory/features/recovered-items/read-model/recovered-item-runner",
  "bounded-contexts/inventory/features/reservations/integrations/order-reservation-runner",
  "bounded-contexts/inventory/features/reservations/read-model/reservation-runner",
  "bounded-contexts/inventory/features/restock-decisions/integrations/fulfillment-workflow-runner",
  "bounded-contexts/inventory/features/restock-decisions/read-model/restock-decision-runner",
  "bounded-contexts/inventory/features/storage-locations/read-model/storage-location-runner",
  "bounded-contexts/inventory/features/turnaround/read-model/turnaround-publication-runner",
  "bounded-contexts/inventory/features/turnaround/read-model/turnaround-runner",
  "bounded-contexts/marketplace/features/channel-inbound-clamp/api/inbound-clamp-releaser",
  "bounded-contexts/marketplace/features/listings/api/inventory-draft-consumer-runner",
  "bounded-contexts/marketplace/features/listings/api/listing-command-runner",
  "bounded-contexts/marketplace/features/listings/api/seller-availability-sweeps-runner",
  "bounded-contexts/marketplace/features/listings/integrations/catalog/catalog-picture-runner",
  "bounded-contexts/marketplace/features/listings/integrations/moderation/listing-moderation-runner",
  "bounded-contexts/marketplace/features/listings/integrations/settlement/collections-pause-runner",
  "bounded-contexts/marketplace/features/listings/integrations/supply/account-page-runner",
  "bounded-contexts/marketplace/features/listings/integrations/supply/catalog-item-runner",
  "bounded-contexts/marketplace/features/listings/integrations/supply/inventory-supply-runner",
  "bounded-contexts/marketplace/features/listings/integrations/supply/listing-stock-runner",
  "bounded-contexts/marketplace/features/listings/read-model/listing-runner",
  "bounded-contexts/marketplace/features/offer-payment-authorization/integrations/payments/payment-instrument-runner",
  "bounded-contexts/marketplace/features/offer-payment-authorization/read-model/offer-payment-authorization-runner",
  "bounded-contexts/marketplace/features/offer-policy/read-model/offer-policy-runner",
  "bounded-contexts/marketplace/features/offers/integrations/managed-offer-request-runner",
  "bounded-contexts/marketplace/features/offers/integrations/managed-work-runner",
  "bounded-contexts/marketplace/features/offers/read-model/managed-offer-runner",
  "bounded-contexts/marketplace/features/offers/read-model/offer-runner",
  "bounded-contexts/marketplace/features/reviews/api/review-sweeps-runner",
  "bounded-contexts/marketplace/features/reviews/integrations/moderation/review-moderation-runner",
  "bounded-contexts/marketplace/features/reviews/integrations/notifications/review-notice-runner",
  "bounded-contexts/marketplace/features/reviews/integrations/opportunity-publication/review-opportunity-publication-runner",
  "bounded-contexts/marketplace/features/reviews/integrations/source/review-account-runner",
  "bounded-contexts/marketplace/features/reviews/integrations/source/review-source-runner",
  "bounded-contexts/marketplace/features/reviews/integrations/support/review-support-runner",
  "bounded-contexts/marketplace/features/reviews/read-model/review-hold-runner",
  "bounded-contexts/marketplace/features/reviews/read-model/review-runner",
  "bounded-contexts/marketplace/features/seller-metrics/integrations/source/seller-metrics-runner",
  "bounded-contexts/marketplace/features/unlisted-stock/api/unlisted-stock-runner",
  "bounded-contexts/notifications/features/notification-center/integrations/dispatch-runner",
  "bounded-contexts/notifications/features/notification-center/integrations/source-events/source-facts-runner",
  "bounded-contexts/ordering/features/orders/api/payment-deadline-runner",
  "bounded-contexts/ordering/features/orders/integrations/reputation/review-opportunity-runner",
  "bounded-contexts/ordering/features/orders/integrations/money-timeline/money-timeline-runner",
  "bounded-contexts/ordering/features/orders/integrations/supply/inventory-supply-runner",
  "bounded-contexts/ordering/features/orders/integrations/supply/marketplace-supply-runner",
  "bounded-contexts/ordering/features/orders/integrations/transactional-email/order-email-runner",
  "bounded-contexts/ordering/features/orders/integrations/order-outcomes/order-outcome-runner",
  "bounded-contexts/ordering/features/orders/integrations/offer-acceptance/offer-acceptance-runner",
  "bounded-contexts/ordering/features/orders/integrations/support-cancellation/support-cancellation-runner",
  "bounded-contexts/ordering/features/orders/read-model/order-page-runner",
  "bounded-contexts/ordering/features/postage-policies/read-model/postage-policy-runner",
  "bounded-contexts/ordering/support/account-support/account-runner",
  "bounded-contexts/payments/features/payments/api/payment-reconciliation-runner",
  "bounded-contexts/payments/features/payments/integrations/account-risk-source/account-risk-runner",
  "bounded-contexts/payments/features/payments/integrations/dispute-evidence/dispute-evidence-runner",
  "bounded-contexts/payments/features/payments/integrations/fraud-alerts/fraud-alert-runner",
  "bounded-contexts/payments/features/payments/integrations/order-input/order-input-runner",
  "bounded-contexts/payments/features/payments/integrations/transactional-email/payment-email-runner",
  "bounded-contexts/payments/features/payments/read-model/payment-runner",
  "bounded-contexts/payments/features/refunds/integrations/transactional-email/refund-email-runner",
  "bounded-contexts/payments/features/refunds/integrations/refund-effect-runner",
  "bounded-contexts/payments/features/refunds/read-model/refund-runner",
  "bounded-contexts/payments/features/wallet-funding/api/wallet-funding-reconciliation-runner",
  "bounded-contexts/payments/features/wallet-funding/read-model/wallet-funding-runner",
  "bounded-contexts/platform-operations/features/account-appeals/read-model/appeal-interest-runner",
  "bounded-contexts/platform-operations/features/account-appeals/read-model/appeal-runner",
  "bounded-contexts/platform-operations/features/insights-dashboards/read-model/gmv-reconciliation-runner",
  "bounded-contexts/platform-operations/features/public-doc-reviews/read-model/doc-review-runner",
  "bounded-contexts/platform-operations/features/commercial-terms-attention/read-model/attention-runner",
  "bounded-contexts/platform-operations/features/platform-feedback/read-model/platform-feedback-runner",
  "bounded-contexts/platform-operations/features/support-requests/api/evidence-cleanup-runner",
  "bounded-contexts/platform-operations/features/support-requests/integrations/inventory-collision/hold-collision-runner",
  "bounded-contexts/platform-operations/features/support-requests/integrations/source/shipment-source-runner",
  "bounded-contexts/platform-operations/features/support-requests/read-model/cleanup-locator-runner",
  "bounded-contexts/platform-operations/features/reported-content/read-model/reported-content-runner",
  "bounded-contexts/platform-operations/features/risk-alerts/read-model/risk-alert-runner",
  "bounded-contexts/platform-operations/features/seller-compliance-cohorts/read-model/cohort-sweep-runner",
  "bounded-contexts/platform-operations/features/seller-compliance-sales/read-model/seller-compliance-sales-runner",
  "bounded-contexts/platform-operations/features/support-requests/integrations/source/affected-line-amount-runner",
  "bounded-contexts/platform-operations/features/support-requests/integrations/source/order-source-runner",
  "bounded-contexts/platform-operations/features/support-requests/integrations/source/return-label-runner",
  "bounded-contexts/platform-operations/features/support-requests/integrations/transactional-email/support-email-runner",
  "bounded-contexts/platform-operations/features/support-requests/read-model/support-request-page-runner",
  "bounded-contexts/pricing/features/bulk-reprice-ingestion/api/bulk-reprice-jobs-runner",
  "bounded-contexts/pricing/features/economics/api/economics-resolver-native",
  "bounded-contexts/pricing/features/economics/read-model/economics-override-runner",
  "bounded-contexts/pricing/features/forecast-ledger/read-model/forecast-ledger-runner",
  "bounded-contexts/pricing/features/market-estimates/read-model/market-estimate-runner",
  "bounded-contexts/pricing/features/market-rollups/read-model/market-rollups-runner",
  "bounded-contexts/pricing/features/market-trades/integrations/source/market-trades-runner",
  "bounded-contexts/pricing/features/market-trades/integrations/source/shipping-evidence-runner",
  "bounded-contexts/pricing/features/price-signals/integrations/channels/seller-market-evidence-runner",
  "bounded-contexts/pricing/features/recommendations/api/recommendation-jobs-runner",
  "bounded-contexts/pricing/features/recommendations/integrations/source/catalog-input-runner",
  "bounded-contexts/pricing/features/recommendations/integrations/source/fulfillment-input-runner",
  "bounded-contexts/pricing/features/recommendations/integrations/source/inventory-input-runner",
  "bounded-contexts/pricing/features/recommendations/integrations/source/market-input-runner",
  "bounded-contexts/pricing/features/recommendations/integrations/source/order-input-runner",
  "bounded-contexts/pricing/features/recommendations/read-model/recommendation-runner",
  "bounded-contexts/pricing/features/repricing-engine/api/dry-run-jobs-runner",
  "bounded-contexts/pricing/features/repricing-engine/api/evaluation-jobs-runner",
  "bounded-contexts/pricing/features/repricing-engine/domain/round-planner-native",
  "bounded-contexts/pricing/features/repricing-engine/integrations/signal-reaction-runner",
  "bounded-contexts/pricing/features/repricing-engine/read-model/evaluation-runner",
  "bounded-contexts/pricing/features/repricing-engine/read-model/round-inputs-native",
  "bounded-contexts/pricing/features/repricing-policies/read-model/repricing-halt-runner",
  "bounded-contexts/pricing/features/repricing-policies/read-model/repricing-policy-runner",
  "bounded-contexts/pricing/support/runtime-support/native-js-math",
  "bounded-contexts/public-presence/features/waitlist/integrations/transactional-email/waitlist-email-runner",
  "bounded-contexts/public-presence/features/waitlist/read-model/waitlist-runner",
  "bounded-contexts/settlement/features/liability-reconciliation/api/liability-reconciliation-runner",
  "bounded-contexts/settlement/features/payout-readiness/read-model/payout-readiness-runner",
  "bounded-contexts/settlement/features/protection-coverage/integrations/coverage-command-runner",
  "bounded-contexts/settlement/features/protection-coverage/read-model/coverage-runner",
  "bounded-contexts/settlement/features/payouts/integrations/transactional-email/payout-email-runner",
  "bounded-contexts/settlement/features/payouts/read-model/payout-runner",
  "bounded-contexts/settlement/features/wallets/api/wallet-sweeps-runner",
  "bounded-contexts/settlement/features/wallets/integrations/account-risk-source/account-risk-runner",
  "bounded-contexts/settlement/features/wallets/integrations/account-risk-source/payout-hold-migration-runner",
  "bounded-contexts/settlement/features/wallets/integrations/fulfillment-source/fulfillment-source-runner",
  "bounded-contexts/settlement/features/wallets/integrations/payment-source/payment-source-runner",
  "bounded-contexts/settlement/features/wallets/integrations/support-hold-lifecycle/support-hold-facts-runner",
  "bounded-contexts/settlement/features/wallets/integrations/support-source/support-hold-runner",
  "bounded-contexts/settlement/features/wallets/integrations/wallet-funding-source/wallet-funding-source-runner",
  "bounded-contexts/settlement/features/wallets/read-model/clearance-window-backend",
  "bounded-contexts/settlement/features/wallets/read-model/wallet-runner",
  "infrastructure/bounded-context-runtime/native",
  "infrastructure/bounded-context-runtime/native-projection-runner",
  "infrastructure/easypost-postage/native",
  "infrastructure/event-core-postgres/native",
  "infrastructure/event-core-postgres/native-catalog-mirror",
  "infrastructure/event-core-postgres/native-read-model",
  "infrastructure/event-core-postgres/native-reported-content",
  "infrastructure/event-core-postgres/native-review-scoring",
  "infrastructure/google-merchant/native",
  "infrastructure/object-storage/native",
  "infrastructure/platform-policy/native-fresh-window",
  "infrastructure/platform-policy/native-projection-runner",
  "infrastructure/platform-runtime/native",
  "infrastructure/platform-runtime/native-projection-schedule",
  "deployables/platform-worker/native",
  "infrastructure/ses-email/native",
  "infrastructure/stripe-connect/native",
]);
// The api-host stage builds the platform API's native host the same way. These are the crates its
// closure adds to the ones above.
export const apiHostImageCrates = Object.freeze([
  "bounded-contexts/auth/support/auth-support/request-actor",
  "bounded-contexts/catalog/features/reference-data/api/set-keys-native",
  "bounded-contexts/catalog/support/authoring-support/catalog-api",
  "bounded-contexts/catalog/support/request-support/product-selection",
  "bounded-contexts/channels/features/connections/api/channels-api",
  "bounded-contexts/checkout/features/sessions/api/checkout-api",
  "bounded-contexts/collections/features/saved-lists/api/collections-api",
  "bounded-contexts/commercial-terms/features/home/api/commercial-terms-api",
  "bounded-contexts/commercial-terms/support/runtime-support/native-public-fee-windows",
  "bounded-contexts/customer-feedback/features/csat/api/customer-feedback-api",
  "bounded-contexts/discovery/features/browse/read-model/set-browse-backend",
  "bounded-contexts/discovery/features/categories/read-model/category-list-backend",
  "bounded-contexts/discovery/features/google-shopping-operations/read-model/feed-rows-backend",
  "bounded-contexts/discovery/features/google-shopping-operations/read-model/sync-job-status-backend",
  "bounded-contexts/discovery/features/item-detail/api/discovery-api",
  "bounded-contexts/discovery/features/item-detail/api/seller-overlay-backend",
  "bounded-contexts/discovery/features/item-detail/read-model/item-page-backend",
  "bounded-contexts/discovery/features/search/api/search-request",
  "bounded-contexts/discovery/features/search/read-model/search-paging",
  "bounded-contexts/discovery/features/search/read-model/similar-items-backend",
  "bounded-contexts/discovery/features/search/read-model/suggestion-backend",
  "bounded-contexts/discovery/support/market-support/account-detail-backend",
  "bounded-contexts/discovery/support/market-support/listing-detail-backend",
  "bounded-contexts/discovery/support/market-support/sitemap-backend",
  "bounded-contexts/fulfillment/features/shipments/api/fulfillment-api",
  "bounded-contexts/identity/features/accounts/api/identity-api",
  "bounded-contexts/inventory/features/inventory-items/api/inventory-api",
  "bounded-contexts/marketplace/features/listings/api/marketplace-api",
  "bounded-contexts/marketplace/features/listings/domain/native-public-gallery",
  "bounded-contexts/notifications/features/notification-center/api/notifications-api",
  "bounded-contexts/ordering/features/orders/api/ordering-api",
  "bounded-contexts/payments/features/payments/api/payments-api",
  "bounded-contexts/platform-operations/features/rate-limit-policy/read-model/native-rate-limit-window",
  "bounded-contexts/platform-operations/features/support-requests/read-model/native-deadline-window",
  "bounded-contexts/platform-operations/support/runtime-support/platform-operations-api",
  "bounded-contexts/pricing/features/repricing-policies/api/pricing-api",
  "bounded-contexts/public-presence/support/runtime-support/public-presence-api",
  "bounded-contexts/settlement/features/payouts/api/settlement-api",
  "bounded-contexts/settlement/features/payouts/read-model/native-payout-policy-windows",
  "deployables/platform-api/native",
  "infrastructure/bounded-context-runtime/native-api-mounts",
  "infrastructure/event-core-postgres/native-event-store",
  "infrastructure/observability/native",
]);
// Any file in those crates except build output under a target directory.
const nativeHostImagePatterns = [...categoryHostImageCrates, ...apiHostImageCrates].map(
  (dir) => new RegExp("^" + dir.replaceAll("/", "\\/") + "\\/(?!(?:[^/]+\\/)*target\\/)"),
);
// Keep the workspace exclusions in sync with the root .dockerignore, not the Corten image contexts.
const incumbentImageExcludedPatterns = [
  /^(?:bounded-contexts|infrastructure)\/(?:[^/]+\/)*(?:[^/]*\.rs|Cargo\.(?:toml|lock)|target)(?:\/|$)/,
  /^deployables\/platform-api\/native\//,
];
const imageAssetPatterns = [
  /^\.dockerignore$/,
  /^scripts\/native-host-sources\.mjs$/,
  // Not in the image, but it checks one: a change to it must run against a real image before a release uses it.
  /^scripts\/platform-image-boot-smoke\.mjs$/,
  /^scripts\/discovery-search-identity-terms-populate\.mjs$/,
  /^scripts\/typescript-resolver-caller-manifests\/discovery-search-identity-terms-populate\.manifest$/,
];
const rootRuntimePatterns = [
  /^package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /^\.npmrc$/,
  /^tsconfig\.json$/,
  /^tsconfig\.base\.json$/,
  /^tailwind\.config\.ts$/,
];
const rootTestTypecheckPatterns = [/^tsconfig\.tests\.json$/, /^test-env\.d\.ts$/];
// Shared test configuration can affect verification without changing the
// shipped runtime. scripts/e2e-suites.mjs selects the Corten admin and marketplace browser jobs for the Playwright config.
const rootTestConfigPatterns = [/^vitest\.shared\.mjs$/, /^playwright\.config\.ts$/];
const schedulerOwnedArtifacts = new Set([
  "scripts/run-workspaces.mjs",
  "scripts/run-workspaces.test.mjs",
  "scripts/workspace-test-duration-hints-v1.json",
]);
const deploymentScriptPatterns = [
  /^Dockerfile\.corten-(?:app|admin|marketplace|public)(?:\.dockerignore)?$/,
  // What the three app targets build from: the pilot's crates, its Cargo files and the
  // export they run. Markdown in the pilot (README, AGENTS.md, workarounds/) ships in no image.
  /^deployables\/corten-pilot\/(?:(?:admin|marketplace|platform|public)\/(?!.*\.md$)|Cargo\.(?:toml|lock)$|scripts\/export\.mjs$)/,
  /^\.github\/workflows\/platform-production-stale-helm-recovery\.yml$/,
  /^scripts\/digitalocean-(?![^/]*\.test\.mjs$)/,
  /^scripts\/platform-kubernetes-deployment\.mjs$/,
  /^scripts\/platform-smoke/,
  /^scripts\/stripe-money-smoke-test/,
  /^scripts\/apply-digitalocean-database-grant\.mjs$/,
];
const workflowLintScriptPatterns = [
  /^scripts\/actionlint-queue\.patch$/,
  /^scripts\/build-ci-actionlint-queue\.sh$/,
  /^scripts\/platform-ingress-wait\.mjs$/,
  /^scripts\/platform-kubernetes-secret\.mjs$/,
];
// Cluster-preview scoping: a change that only touches these deploy
// surfaces needs the real cluster preview (namespace + Helm release + TLS +
// smoke) to prove out; every other runtime change gets the cheaper CI
// compose boot+smoke instead (see platform-pr.yml's compose-preview-smoke
// job). This is intentionally a superset of `deploymentScriptPatterns`
// above: those patterns also drive the unrelated `deploy` output (the
// "will this promote to staging/production" release-status signal), which
// must not widen just because the cluster-preview surface widens.
const clusterPreviewScriptPatterns = [
  // Only the preview runs the first; it shares its registry commands and build cache with the second.
  /^scripts\/build-(?:preview|release)-image\.mjs$/,
  /^scripts\/doks-(?!.*\.(?:test|spec)\.[^/]+$)/,
  /^scripts\/digitalocean-(?!.*\.(?:test|spec)\.[^/]+$)/,
  /^scripts\/platform-kubernetes-deployment\.mjs$/,
  /^scripts\/platform-kubernetes-secret\.mjs$/,
  /^scripts\/platform-ingress-wait\.mjs$/,
  /^scripts\/platform-smoke(?!.*\.(?:test|spec)\.[^/]+$)/,
  /^scripts\/preview-native-discovery-host\.mjs$/,
  /^scripts\/public-web-route-smoke(?:\.test)?\.mjs$/,
  /^scripts\/render-platform-helm-values\.mjs$/,
  /^scripts\/stripe-money-smoke-test/,
  /^scripts\/apply-digitalocean-database-grant\.mjs$/,
];
const clusterPreviewWorkflowPatterns = [/^\.github\/workflows\/platform-pr\.yml$/];
// The native-crate test job is CI-only. Keep its selector and tests out of the
// disposable cluster-preview lane, while leaving every other platform-pr edit
// on the conservative preview path. Requiring the selector or its test makes a
// classifier-only edit unable to opt itself out accidentally.
const nativeCrateCiOnlyFiles = new Set([
  ".github/workflows/platform-pr.yml",
  "scripts/lib/native-crate-test-scope.mjs",
  "scripts/native-crate-test-scope.test.mjs",
  "scripts/change-scope.mjs",
  "scripts/change-scope.test.mjs",
]);
const nativeCrateCiSelectorFiles = new Set([
  "scripts/lib/native-crate-test-scope.mjs",
  "scripts/native-crate-test-scope.test.mjs",
]);
const nativeCrateSourcePatterns = [
  /^bounded-contexts\/(?:.+\/)?(?:native|[^/]+-native)(?:\/|$)/,
  /^infrastructure\/(?:.+\/)?native(?:\/|$)/,
];
const exposurePosturePatterns = {
  "public-marketplace-launch": [
    /^scripts\/marketplace-(?:launch|production|promotion|public-presence)/,
    /^docs\/runbooks\/marketplace-(?:launch|production-promotion)/,
    /^infrastructure\/digitalocean\/platform\/.*marketplace/i,
  ],
  "live-money-provider": [
    /^bounded-contexts\/(?:checkout|ordering|payments|settlement)\//,
    /^scripts\/(?:stripe|marketplace-stripe|marketplace-checkout-fee)/,
    /^docs\/runbooks\/money-operations\.md$/,
  ],
  "tax-posture": [
    /^bounded-contexts\/ordering\/features\/tax-/,
    /^bounded-contexts\/ordering\/docs\/(?:production-tax-readiness|tax-nexus-tracking)\.md$/,
    /^scripts\/marketplace-tax/,
    /^docs\/runbooks\/tax/i,
  ],
  "postage-provider": [
    /^bounded-contexts\/fulfillment\//,
    /^scripts\/marketplace-fulfillment-postage/,
    /^docs\/runbooks\/postage-operations\.md$/,
  ],
  "transactional-email-provider": [
    /^bounded-contexts\/notifications\//,
    /^scripts\/marketplace-transactional-email/,
    /^docs\/runbooks\/email-operations\.md$/,
  ],
  "ucp-signed-write": [/ucp/i, /^docs\/adr\/0002-adopt-ucp-for-agent-commerce\.md$/],
  "rollout-policy": [
    /^scripts\/release-lock/,
    /^\.github\/workflows\/platform-production-lock-monitor\.yml$/,
    /^docs\/runbooks\/(?:release-process-evolution|doks-platform-operations)\.md$/,
  ],
};

function normalizeFilePath(filePath) {
  return normalizePath(filePath).replace(/^\.\//, "");
}

function matchesAny(filePath, patterns) {
  return patterns.some((pattern) => pattern.test(filePath));
}

function isDocsOnlyFile(filePath) {
  if (matchesAny(filePath, platformApiParityDocPatterns)) {
    return false;
  }

  return matchesAny(filePath, docsOnlyPatterns);
}

function isTestOnlyOrDocumentationFile(filePath) {
  return (
    /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(filePath) ||
    /(?:^|\/)(?:__tests__|tests|test-support)\//.test(filePath) ||
    /\.(?:md|mdx)$/.test(filePath)
  );
}

function workspaceWorkspaceDependencyNames(dependencyRecord) {
  return Object.entries(dependencyRecord ?? {})
    .filter(([, version]) => typeof version === "string" && version.startsWith("workspace:"))
    .map(([name]) => name);
}

function workspaceDependencyNamesByKind(workspace) {
  const packageJson = workspace.packageJson;
  const runtime = workspaceWorkspaceDependencyNames({
    ...packageJson.dependencies,
    ...packageJson.peerDependencies,
    ...packageJson.optionalDependencies,
  });
  const runtimeNames = new Set(runtime);
  const dev = workspaceWorkspaceDependencyNames(packageJson.devDependencies).filter((name) => !runtimeNames.has(name));

  return { runtime, dev };
}

function buildReverseDependencyGraphs(workspaces) {
  const byName = new Map(workspaces.map((workspace) => [workspace.name, workspace]));
  const runtime = new Map(workspaces.map((workspace) => [workspace.name, new Set()]));
  const dev = new Map(workspaces.map((workspace) => [workspace.name, new Set()]));

  for (const workspace of workspaces) {
    const dependencyNames = workspaceDependencyNamesByKind(workspace);
    for (const dependencyName of dependencyNames.runtime) {
      if (byName.has(dependencyName)) {
        runtime.get(dependencyName)?.add(workspace.name);
      }
    }
    for (const dependencyName of dependencyNames.dev) {
      if (byName.has(dependencyName)) {
        dev.get(dependencyName)?.add(workspace.name);
      }
    }
  }

  return { runtime, dev };
}

function expandDependents(workspaceNames, reverseDependencyGraph) {
  const affected = new Set(workspaceNames);
  const queue = [...workspaceNames];

  while (queue.length > 0) {
    const current = queue.shift();
    for (const dependent of reverseDependencyGraph.get(current) ?? []) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }

  return affected;
}

function workspaceForFile(filePath, workspaces, baseDir) {
  const normalized = normalizeFilePath(filePath);
  return workspaces.find((workspace) => {
    const workspaceDir = normalizePath(path.relative(baseDir, workspace.dir));
    return normalized === workspaceDir || normalized.startsWith(`${workspaceDir}/`);
  });
}

function platformApiWorkspaceName(workspaces) {
  return workspaces.find((workspace) => workspace.root === "deployables" && workspace.dirName === "platform-api")?.name;
}

function platformRuntimeWorkspaceName(workspaces) {
  return workspaces.find((workspace) => workspace.root === "infrastructure" && workspace.dirName === "platform-runtime")
    ?.name;
}

function addTestOnlyWorkspace(workspaceName, filePath, directlyTestOnlyAffectedWorkspaces, testOnlyFilesByWorkspace) {
  if (!workspaceName) {
    return;
  }

  directlyTestOnlyAffectedWorkspaces.add(workspaceName);
  const existing = testOnlyFilesByWorkspace.get(workspaceName) ?? [];
  existing.push(filePath);
  testOnlyFilesByWorkspace.set(workspaceName, existing);
}

export function classifyChanges({
  changedFiles,
  workspaces = listWorkspacePackages({ repoRoot: rootDir }),
  baseDir = rootDir,
  unrelatedPlatformPrChange = false,
}) {
  const normalizedFiles = changedFiles.map(normalizeFilePath).filter(Boolean).sort();
  const directlyRuntimeAffectedWorkspaces = new Set();
  const directlyTestOnlyAffectedWorkspaces = new Set();
  const testOnlyFilesByWorkspace = new Map();
  let workflowChanged = false;
  let terraformChanged = false;
  let previewDeployTerraformChanged = false;
  let helmChanged = false;
  let dockerChanged = false;
  let nativeHostChanged = false;
  let imageAssetChanged = false;
  let rootRuntimeChanged = false;
  let rootTestTypecheckChanged = false;
  let rootTestConfigChanged = false;
  let schedulerOwnedArtifactChanged = false;
  let deploymentScriptChanged = false;
  let clusterPreviewScriptChanged = false;
  let clusterPreviewWorkflowChanged = false;
  let scriptOrConfigChanged = false;
  let catalogUatSyntheticChanged = false;
  let cortenMarketplaceBrowserChanged = false;
  let cortenAdminBrowserChanged = false;
  let cortenPublicBrowserChanged = false;
  let cortenPilotCheckChanged = false;
  const parityFiles = unrelatedPlatformPrChange
    ? normalizedFiles.filter((file) => file !== platformPrWorkflow)
    : normalizedFiles;
  const discoverySuggestionParityRequired = touchesDiscoverySuggestionParity(parityFiles);
  const cortenReleaseCargoChanged = normalizedFiles.some((file) => matchesAny(file, cortenReleaseCargoPatterns));
  const selectedE2eSuiteIds = new Set();
  const exposurePostureCategories = new Set();
  const integrationRisk = classifyIntegrationRisk({ changedFiles: normalizedFiles });
  const integrationRiskReasons = new Set(integrationRisk.reasons);
  let nonDocumentationChanged = false;
  const platformApiWorkspace = platformApiWorkspaceName(workspaces);
  const platformRuntimeWorkspace = platformRuntimeWorkspaceName(workspaces);
  const publicPresenceWorkspace = workspaces.find(
    (workspace) => workspace.root === "bounded-contexts" && workspace.dirName === "public-presence",
  )?.name;

  const nativeCrateCiOnly =
    normalizedFiles.includes(".github/workflows/platform-pr.yml") &&
    normalizedFiles.some((filePath) => nativeCrateCiSelectorFiles.has(filePath)) &&
    normalizedFiles.every(
      (filePath) =>
        nativeCrateCiOnlyFiles.has(filePath) || nativeCrateSourcePatterns.some((pattern) => pattern.test(filePath)),
    );

  for (const filePath of normalizedFiles) {
    catalogUatSyntheticChanged ||= matchesAny(filePath, catalogUatSyntheticPatterns);
    cortenMarketplaceBrowserChanged ||=
      matchesAny(filePath, cortenMarketplaceBrowserPatterns) || cortenMarketplaceBrowserSelectedByChangedFile(filePath);
    cortenAdminBrowserChanged ||=
      matchesAny(filePath, cortenAdminBrowserPatterns) || cortenAdminBrowserSelectedByChangedFile(filePath);
    cortenPublicBrowserChanged ||= matchesAny(filePath, cortenPublicBrowserPatterns);
    cortenPilotCheckChanged ||= matchesAny(filePath, cortenPilotCheckPatterns);
    for (const [category, patterns] of Object.entries(exposurePosturePatterns)) {
      if (matchesAny(filePath, patterns)) {
        exposurePostureCategories.add(category);
      }
    }

    for (const suiteId of e2eSuiteIdsForChangedFile(filePath)) {
      selectedE2eSuiteIds.add(suiteId);
    }

    if (matchesAny(filePath, platformApiParityDocPatterns)) {
      nonDocumentationChanged = true;
      addTestOnlyWorkspace(
        platformApiWorkspace,
        filePath,
        directlyTestOnlyAffectedWorkspaces,
        testOnlyFilesByWorkspace,
      );
      continue;
    }

    if (matchesAny(filePath, contextMetadataRoutePatterns)) {
      nonDocumentationChanged = true;
      addTestOnlyWorkspace(
        platformRuntimeWorkspace,
        filePath,
        directlyTestOnlyAffectedWorkspaces,
        testOnlyFilesByWorkspace,
      );
      addTestOnlyWorkspace(
        platformApiWorkspace,
        filePath,
        directlyTestOnlyAffectedWorkspaces,
        testOnlyFilesByWorkspace,
      );
    }

    // A native host input rebuilds the platform image even where the workspace excludes Rust.
    nativeHostChanged ||= matchesAny(filePath, nativeHostImagePatterns);
    const workspace = workspaceForFile(filePath, workspaces, baseDir);
    if (workspace) {
      nonDocumentationChanged = true;
      if (matchesAny(filePath, incumbentImageExcludedPatterns)) continue;

      if (isTestOnlyOrDocumentationFile(filePath)) {
        directlyTestOnlyAffectedWorkspaces.add(workspace.name);
        const existing = testOnlyFilesByWorkspace.get(workspace.name) ?? [];
        existing.push(filePath);
        testOnlyFilesByWorkspace.set(workspace.name, existing);
      } else {
        directlyRuntimeAffectedWorkspaces.add(workspace.name);
      }
      continue;
    }

    if (!isDocsOnlyFile(filePath)) {
      nonDocumentationChanged = true;
    }

    workflowChanged ||= matchesAny(filePath, workflowPatterns);
    const terraformFileChanged = matchesAny(filePath, terraformPatterns);
    terraformChanged ||= terraformFileChanged;
    previewDeployTerraformChanged ||= terraformFileChanged && !matchesAny(filePath, planOnlyTerraformPatterns);
    helmChanged ||= matchesAny(filePath, helmPatterns);
    dockerChanged ||= matchesAny(filePath, dockerPatterns);
    imageAssetChanged ||= matchesAny(filePath, imageAssetPatterns);
    rootRuntimeChanged ||= matchesAny(filePath, rootRuntimePatterns);
    rootTestTypecheckChanged ||= matchesAny(filePath, rootTestTypecheckPatterns);
    rootTestConfigChanged ||= matchesAny(filePath, rootTestConfigPatterns);
    schedulerOwnedArtifactChanged ||= schedulerOwnedArtifacts.has(filePath);
    deploymentScriptChanged ||= matchesAny(filePath, deploymentScriptPatterns);
    clusterPreviewScriptChanged ||= matchesAny(filePath, clusterPreviewScriptPatterns);
    clusterPreviewWorkflowChanged ||= matchesAny(filePath, clusterPreviewWorkflowPatterns) && !nativeCrateCiOnly;
    workflowChanged ||= matchesAny(filePath, workflowLintScriptPatterns);
    scriptOrConfigChanged ||=
      filePath.startsWith("scripts/") || rootRuntimeChanged || rootTestTypecheckChanged || rootTestConfigChanged;
  }

  if (rootTestConfigChanged) {
    for (const workspace of workspaces) {
      directlyTestOnlyAffectedWorkspaces.add(workspace.name);
    }
  }

  if (discoverySuggestionParityRequired && !normalizedFiles.includes(".github/workflows/platform-pr.yml")) {
    const discovery = workspaces.find(({ name }) => name === "@chase-sets/discovery");
    if (discovery) {
      directlyTestOnlyAffectedWorkspaces.add(discovery.name);
    }
  }

  if (rootRuntimeChanged) {
    for (const workspace of workspaces) {
      directlyRuntimeAffectedWorkspaces.add(workspace.name);
    }
  }

  const reverseDependencyGraphs = buildReverseDependencyGraphs(workspaces);
  const runtimeAffectedWorkspaceSet = expandDependents(
    directlyRuntimeAffectedWorkspaces,
    reverseDependencyGraphs.runtime,
  );
  // A dev-only workspace edge (devDependencies) means the dependent's tests
  // exercise the changed workspace, but its shipped runtime artifact does not
  // include it. Rerun the direct dependent's tests without fanning out to the
  // dependent's own dependents.
  const devDependencyTestAffectedWorkspaceSet = new Set();
  for (const workspaceName of runtimeAffectedWorkspaceSet) {
    for (const dependent of reverseDependencyGraphs.dev.get(workspaceName) ?? []) {
      if (!runtimeAffectedWorkspaceSet.has(dependent)) {
        devDependencyTestAffectedWorkspaceSet.add(dependent);
      }
    }
  }
  const affectedWorkspaceSet = new Set([
    ...runtimeAffectedWorkspaceSet,
    ...devDependencyTestAffectedWorkspaceSet,
    ...directlyTestOnlyAffectedWorkspaces,
    ...(schedulerOwnedArtifactChanged ? workspaces.map((workspace) => workspace.name) : []),
  ]);
  const runtimeAffectedWorkspaces = workspaces
    .map((workspace) => workspace.name)
    .filter((workspaceName) => runtimeAffectedWorkspaceSet.has(workspaceName));

  const runtimeChanged = runtimeAffectedWorkspaces.length > 0 || rootRuntimeChanged;
  const dockerImageRequired = runtimeChanged || dockerChanged || imageAssetChanged || nativeHostChanged;
  const terraformRequired = terraformChanged || deploymentScriptChanged;
  const deployRequired =
    dockerImageRequired ||
    cortenReleaseCargoChanged ||
    deploymentScriptChanged ||
    previewDeployTerraformChanged ||
    helmChanged;
  // Cluster-preview scoping: narrower than `deployRequired` above.
  // Deploy surfaces (Helm, preview-relevant Terraform, the Dockerfile,
  // deployment/DOKS/ingress/secret scripts, and the PR preview workflows)
  // still get the real cluster preview; every other runtime-affecting
  // change (dockerImageRequired alone) falls through to the cheaper CI
  // compose boot+smoke job instead of a chase-sets-pr-<n> namespace.
  const clusterPreviewRequired =
    helmChanged ||
    previewDeployTerraformChanged ||
    dockerChanged ||
    clusterPreviewScriptChanged ||
    clusterPreviewWorkflowChanged;
  const composeSmokeRequired = dockerImageRequired && !clusterPreviewRequired;
  const docsOnly = normalizedFiles.length > 0 && !nonDocumentationChanged;
  const localChecksRequired = docsOnly || nonDocumentationChanged || workflowChanged || scriptOrConfigChanged;
  const e2eSuiteIds = orderE2eSuiteIds(selectedE2eSuiteIds);
  const workspaceByName = new Map(workspaces.map((workspace) => [workspace.name, workspace]));

  function dbTestScripts(workspace) {
    return Object.entries(workspace?.packageJson.scripts ?? {})
      .filter(([name, command]) => typeof command === "string" && (name === "test:db" || name.startsWith("test:db:")))
      .map(([, command]) => command);
  }

  function workspaceRequiresDbForTestOnlyChange(workspaceName) {
    const workspace = workspaceByName.get(workspaceName);
    const scripts = workspace?.packageJson.scripts ?? {};
    const testDbScripts = dbTestScripts(workspace);
    if (testDbScripts.length === 0) {
      return false;
    }

    const hasNonDbTestScript = typeof scripts.test === "string" || typeof scripts["test:unit"] === "string";
    if (!hasNonDbTestScript) {
      return true;
    }

    // The test:db scripts select these files by name.
    return (testOnlyFilesByWorkspace.get(workspaceName) ?? []).some((filePath) => /\.db\.test\.tsx?$/.test(filePath));
  }

  // A scheduler-owned artifact is the process that selects, orders, times, and
  // bounds every DB execution unit, so a change to one must run those units.
  // The fan-out above already unions every workspace into `affectedWorkspaceSet`
  // for exactly this reason; this disjunct reads the same exact-path membership
  // boolean rather than re-testing any path, and stays gated on the same
  // DB-capability rule so it can never require a job with nothing to run.
  const schedulerOwnedChangeRequiresDbTests =
    schedulerOwnedArtifactChanged &&
    [...affectedWorkspaceSet].some((workspaceName) => dbTestScripts(workspaceByName.get(workspaceName)).length > 0);
  const dbTestsRequired =
    discoverySuggestionParityRequired ||
    [...runtimeAffectedWorkspaceSet, ...devDependencyTestAffectedWorkspaceSet].some((workspaceName) => {
      const workspace = workspaces.find((entry) => entry.name === workspaceName);
      return dbTestScripts(workspace).length > 0;
    }) ||
    [...directlyTestOnlyAffectedWorkspaces].some(workspaceRequiresDbForTestOnlyChange) ||
    schedulerOwnedChangeRequiresDbTests;
  // Public Presence source-authority tests read cited line spans and partition
  // tracked source across the whole repository, so no path vocabulary can name
  // every file they read: any nonempty diff enrolls them test-only. Enrolling
  // after every capability decision above keeps it from adding any, and no
  // foreign path is recorded as a Public Presence test file. An empty list is
  // how both DB-profile runners sweep every DB workspace, so enrollment never
  // narrows that sweep to this one workspace.
  if (publicPresenceWorkspace && normalizedFiles.length > 0 && !(dbTestsRequired && affectedWorkspaceSet.size === 0)) {
    directlyTestOnlyAffectedWorkspaces.add(publicPresenceWorkspace);
    affectedWorkspaceSet.add(publicPresenceWorkspace);
  }
  const affectedWorkspaces = workspaces
    .map((workspace) => workspace.name)
    .filter((workspaceName) => affectedWorkspaceSet.has(workspaceName));
  const unitTestsRequired = affectedWorkspaces.length > 0;
  return {
    changedFiles: normalizedFiles,
    affectedWorkspaces,
    runtimeAffectedWorkspaces,
    devDependencyTestAffectedWorkspaces: [...devDependencyTestAffectedWorkspaceSet].sort(),
    directlyAffectedWorkspaces: [
      ...new Set([...directlyRuntimeAffectedWorkspaces, ...directlyTestOnlyAffectedWorkspaces]),
    ].sort(),
    directlyRuntimeAffectedWorkspaces: [...directlyRuntimeAffectedWorkspaces].sort(),
    directlyTestOnlyAffectedWorkspaces: [...directlyTestOnlyAffectedWorkspaces].sort(),
    docsOnly,
    localChecksRequired,
    unitTestsRequired,
    dbTestsRequired,
    e2eSuiteIds,
    e2eTestsRequired: e2eSuiteIds.length > 0,
    integrationRiskRequired: integrationRiskReasons.size > 0,
    integrationRiskReason:
      integrationRiskReasons.size > 0 ? [...integrationRiskReasons].join("; ") : "No integration-risk change detected",
    buildRequired: runtimeAffectedWorkspaces.length > 0 || rootRuntimeChanged,
    dockerImageRequired,
    terraformRequired,
    workflowLintRequired: workflowChanged || helmChanged,
    deployRequired,
    clusterPreviewRequired,
    composeSmokeRequired,
    exposurePostureChanged: exposurePostureCategories.size > 0,
    exposurePostureCategories: [...exposurePostureCategories].sort(),
    requiredProofPaths: resolveRequiredProofPaths({ changedFiles: normalizedFiles, baseDir }),
    catalogUatSyntheticRequired: catalogUatSyntheticChanged,
    cortenMarketplaceBrowserRequired: cortenMarketplaceBrowserChanged,
    cortenAdminBrowserRequired: cortenAdminBrowserChanged,
    cortenPublicBrowserRequired: cortenPublicBrowserChanged,
    cortenPilotCheckRequired: cortenPilotCheckChanged,
  };
}

export function listChangedFiles(base, head, options = {}) {
  return readChangeSet(base, head, options).changedFiles;
}

function readChangeSet(base, head, options) {
  const exec = options.execFileSync ?? execFileSync;
  const cwd = options.cwd ?? repoRoot;
  let mergeBase = options.mergeBase;
  // PR and merge-group workflows check out a synthetic merge commit. Its
  // first parent is the current base tip, so diffing that parent keeps main's
  // intervening commits out of the PR-owned changed set.
  if (!mergeBase && options.firstParent) {
    let parentOutput;
    try {
      parentOutput = exec("git", ["rev-list", "--parents", "-n", "1", head], { cwd, encoding: "utf8" });
    } catch {
      throw new ScopeDerivationError("synthetic-parent-lookup-failed");
    }
    if (typeof parentOutput !== "string" || !parentOutput.trim()) {
      throw new ScopeDerivationError("synthetic-parent-lookup-empty");
    }
    const parents = parentOutput.trim().split(/\s+/);
    mergeBase = parents.length > 2 ? parents[1] : undefined;
  }
  if (!mergeBase) {
    let mergeBaseOutput;
    try {
      mergeBaseOutput = exec("git", ["merge-base", base, head], { cwd, encoding: "utf8" });
    } catch {
      throw new ScopeDerivationError("merge-base-failed");
    }
    if (typeof mergeBaseOutput !== "string" || !mergeBaseOutput.trim()) {
      throw new ScopeDerivationError("merge-base-empty");
    }
    mergeBase = mergeBaseOutput.trim();
  }
  // `--name-only` on its own collapses a detected rename to its destination
  // path only, which drops the source from the changed-file set and silently
  // unselects every gate keyed on that exact path — renaming a scheduler-owned
  // artifact away would stop requiring the DB profile tests it owns.
  // `--no-renames` reports a move conservatively as a deletion plus an
  // addition, so both sides reach the classifier.
  let output;
  try {
    output = exec("git", ["diff", "--no-renames", "--name-only", `${mergeBase}...${head}`], {
      cwd,
      encoding: "utf8",
    });
  } catch {
    throw new ScopeDerivationError("diff-failed");
  }
  if (typeof output !== "string") {
    throw new ScopeDerivationError("diff-invalid");
  }
  const changedFiles = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return { changedFiles, comparisonBase: mergeBase };
}

/**
 * Reads both versions of the workflow, or returns undefined when it was not simply modified. The hosted
 * checkout downloads old file contents on demand. A failed download throws, so that Change Scope fails:
 * carrying on would leave out unit tests, and the full scope has no changed-file list for the guards.
 */
function readPlatformPrChange(comparisonBase, head, options, changedFiles) {
  if (!changedFiles.includes(platformPrWorkflow)) return undefined;
  const exec = options.execFileSync ?? execFileSync;
  const git = (...args) =>
    exec("git", args, { cwd: options.cwd ?? repoRoot, encoding: "utf8", maxBuffer: 1024 * 1024 });
  const diffRef = `${comparisonBase}...${head}`;
  // Refuse a narrower selection if Git quoted or split any path.
  const names = git("diff", "--no-renames", "--name-only", "-z", diffRef);
  if (names !== `${changedFiles.join("\0")}\0`) return undefined;
  const status = git("diff", "--no-renames", "--name-status", diffRef, "--", platformPrWorkflow).trim();
  if (status !== `M\t${platformPrWorkflow}`) return undefined;
  return {
    before: git("show", `${comparisonBase}:${platformPrWorkflow}`),
    after: git("show", `${head}:${platformPrWorkflow}`),
    readSetupAction: () => {
      const before = git("show", `${comparisonBase}:${setupPnpmAction}`);
      return before === git("show", `${head}:${setupPnpmAction}`) ? before : undefined;
    },
  };
}

function checkPlatformPrChange(change, check) {
  if (!change) return false;
  try {
    return check(change.before, change.after, { readSetupAction: change.readSetupAction });
  } catch {
    return false;
  }
}

class ScopeDerivationError extends Error {
  constructor(reason) {
    super(reason);
    this.name = "ScopeDerivationError";
    this.reason = reason;
  }
}

function fullScopeForUnavailableChangeSet(workspaces, reason, baseDir) {
  const workspaceNames = workspaces.map((workspace) => workspace.name).sort();
  return {
    changedFiles: [],
    affectedWorkspaces: workspaceNames,
    runtimeAffectedWorkspaces: workspaceNames,
    devDependencyTestAffectedWorkspaces: workspaceNames,
    directlyAffectedWorkspaces: workspaceNames,
    directlyRuntimeAffectedWorkspaces: workspaceNames,
    directlyTestOnlyAffectedWorkspaces: workspaceNames,
    docsOnly: false,
    localChecksRequired: true,
    unitTestsRequired: true,
    dbTestsRequired: true,
    e2eSuiteIds: orderE2eSuiteIds(e2eSuites.map((suite) => suite.id)),
    e2eTestsRequired: true,
    integrationRiskRequired: true,
    integrationRiskReason: `Scope derivation unavailable; widened to full scope (${reason})`,
    buildRequired: true,
    dockerImageRequired: true,
    terraformRequired: true,
    workflowLintRequired: true,
    deployRequired: true,
    clusterPreviewRequired: true,
    composeSmokeRequired: true,
    exposurePostureChanged: true,
    exposurePostureCategories: Object.keys(exposurePosturePatterns).sort(),
    requiredProofPaths: resolveRequiredProofPaths({
      changedFiles: [],
      selectionMode: unavailableChangeSetSelectionMode,
      baseDir,
    }),
    requiredProofSelectionMode: unavailableChangeSetSelectionMode,
    catalogUatSyntheticRequired: true,
    cortenMarketplaceBrowserRequired: true,
    cortenAdminBrowserRequired: true,
    cortenPublicBrowserRequired: true,
    cortenPilotCheckRequired: true,
  };
}

export function resolveChangeScope(base, head, options = {}) {
  let inventoryComplete = true;
  const workspaces =
    options.workspaces ??
    listWorkspacePackages({
      repoRoot: rootDir,
      onSkippedWorkspace({ packageJsonPath, reason }) {
        inventoryComplete = false;
        console.warn(`[repo] Skipping workspace package at ${path.relative(rootDir, packageJsonPath)}: ${reason}.`);
      },
    });
  const baseDir = options.baseDir ?? rootDir;
  let changedFiles;
  let comparisonBase;
  try {
    ({ changedFiles, comparisonBase } = readChangeSet(base, head, options));
    if (changedFiles.length === 0) {
      throw new ScopeDerivationError("diff-empty");
    }
  } catch (error) {
    const reason = error instanceof ScopeDerivationError ? error.reason : "scope-derivation-failed";
    return {
      scope: fullScopeForUnavailableChangeSet(workspaces, reason, baseDir),
      fallbackReason: reason,
    };
  }
  const platformPrChange = readPlatformPrChange(comparisonBase, head, options, changedFiles);
  const input = { changedFiles, workspaces, baseDir };
  const scope = classifyChanges(input);
  // Selected browser steps run in their own jobs. Let the remaining paths
  // select cluster, Compose or neither, without changing any other gate.
  if (
    inventoryComplete &&
    checkPlatformPrChange(platformPrChange, (before, after) => onlySelectedBrowserStepsChanged(before, after, scope))
  ) {
    const otherFiles = changedFiles.filter((file) => file !== platformPrWorkflow);
    const other = classifyChanges({ ...input, changedFiles: otherFiles });
    return {
      scope: {
        ...scope,
        clusterPreviewRequired: other.clusterPreviewRequired,
        composeSmokeRequired: other.composeSmokeRequired,
      },
      fallbackReason: null,
    };
  }
  const hasDbCapability = (name) =>
    workspaces.some(
      (workspace) =>
        workspace.name === name &&
        typeof workspace.packageJson.scripts?.["test:db"] === "string" &&
        workspace.packageJson.scripts["test:db"].trim() !== "",
    );
  if (
    scope.dbTestsRequired &&
    changedFiles.length === 1 &&
    changedFiles[0] === platformPrWorkflow &&
    inventoryComplete &&
    hasDbCapability("@chase-sets/discovery") &&
    hasDbCapability("@chase-sets/app-platform-api") &&
    checkPlatformPrChange(platformPrChange, platformPrChangeDoesNotAffectDb)
  ) {
    const withoutWorkflowDbTrigger = classifyChanges({ ...input, unrelatedPlatformPrChange: true });
    // Preserve the entire existing DB profile when any other input selects it.
    if (!withoutWorkflowDbTrigger.dbTestsRequired) {
      return { scope: withoutWorkflowDbTrigger, fallbackReason: null };
    }
  }
  return { scope, fallbackReason: null };
}

function parseArgs(argv) {
  const command = argv[0] ?? "json";
  const options = {};

  for (const arg of argv.slice(1)) {
    if (arg.startsWith("--base=")) {
      options.base = arg.slice("--base=".length);
    } else if (arg.startsWith("--head=")) {
      options.head = arg.slice("--head=".length);
    } else if (arg === "--first-parent") {
      options.firstParent = true;
    } else if (arg.startsWith("--output=")) {
      options.output = arg.slice("--output=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (command !== "hosted-github-output" && (!options.base || !options.head)) {
    throw new Error(
      "Usage: node ./scripts/change-scope.mjs <json|github-output> --base=<commit> --head=<commit> [--first-parent] [--output=<path>]",
    );
  }

  return { command, options };
}

export function resolveHostedChangeScopeArgs({
  eventName,
  pullRequestBase,
  mergeGroupBase,
  mergeGroupHead,
  before,
  sha,
  execGit = (args) => execFileSync("git", args, { encoding: "utf8" }).trim(),
}) {
  let base;
  let head;
  if (eventName === "pull_request") {
    base = pullRequestBase;
    head = sha;
  } else if (eventName === "merge_group") {
    base = mergeGroupBase;
    head = mergeGroupHead;
  } else {
    base = before;
    head = sha;
  }

  if (!head) head = sha;
  if (!base) base = execGit(["rev-parse", "origin/main"]);
  if (/^0+$/.test(base)) base = execGit(["rev-list", "--max-parents=0", head]);

  return { base, head, firstParent: eventName === "pull_request" || eventName === "merge_group" };
}

export function toOutputMap(scope) {
  return {
    changed_files_json: JSON.stringify(scope.changedFiles),
    affected_workspaces: scope.affectedWorkspaces.join(","),
    affected_workspaces_json: JSON.stringify(scope.affectedWorkspaces),
    directly_affected_workspaces_json: JSON.stringify(scope.directlyAffectedWorkspaces),
    docs_only: String(scope.docsOnly),
    local_checks: String(scope.localChecksRequired),
    unit_tests: String(scope.unitTestsRequired),
    db_tests: String(scope.dbTestsRequired),
    e2e_tests: String(scope.e2eTestsRequired),
    e2e_suites: scope.e2eSuiteIds.join(","),
    e2e_suites_json: JSON.stringify(scope.e2eSuiteIds),
    e2e_suite_batches_json: JSON.stringify(batchBrowserE2eSuiteIds(scope.e2eSuiteIds)),
    integration_risk_required: String(scope.integrationRiskRequired),
    integration_risk_reason: scope.integrationRiskReason,
    build: String(scope.buildRequired),
    docker_image: String(scope.dockerImageRequired),
    terraform: String(scope.terraformRequired),
    workflow_lint: String(scope.workflowLintRequired),
    deploy: String(scope.deployRequired),
    cluster_preview: String(scope.clusterPreviewRequired),
    compose_smoke: String(scope.composeSmokeRequired),
    exposure_posture_changed: String(scope.exposurePostureChanged),
    exposure_posture_categories: scope.exposurePostureCategories.join(","),
    exposure_posture_categories_json: JSON.stringify(scope.exposurePostureCategories),
    required_proof_paths_json: JSON.stringify(scope.requiredProofPaths),
  };
}

export function toGithubOutputMap(scope) {
  return {
    ...toOutputMap(scope),
    scope_json: JSON.stringify(scope),
  };
}

function writeGithubOutputs(outputPath, scope) {
  const content = Object.entries(toGithubOutputMap(scope))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  appendFileSync(outputPath, `${content}\n`, "utf8");
}

function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  const resolved =
    command === "hosted-github-output"
      ? resolveHostedChangeScopeArgs({
          eventName: process.env.CHANGE_SCOPE_EVENT_NAME,
          pullRequestBase: process.env.CHANGE_SCOPE_PR_BASE,
          mergeGroupBase: process.env.CHANGE_SCOPE_MERGE_BASE,
          mergeGroupHead: process.env.CHANGE_SCOPE_MERGE_HEAD,
          before: process.env.CHANGE_SCOPE_BEFORE,
          sha: process.env.CHANGE_SCOPE_SHA,
        })
      : options;
  const { scope, fallbackReason } = resolveChangeScope(resolved.base, resolved.head, {
    firstParent: resolved.firstParent,
    baseDir: repoRoot,
  });
  if (fallbackReason) {
    console.error(`Change-scope derivation fallback: ${fallbackReason}; widened to full scope.`);
  }

  if (command === "json") {
    console.log(JSON.stringify(scope, null, 2));
    return;
  }

  if (command === "github-output" || command === "hosted-github-output") {
    const outputPath = options.output ?? process.env.GITHUB_OUTPUT;
    if (!outputPath) {
      throw new Error("GITHUB_OUTPUT is not set. Pass --output=<path> when running outside GitHub Actions.");
    }
    writeGithubOutputs(outputPath, scope);
    console.log(JSON.stringify(toGithubOutputMap(scope), null, 2));
    return;
  }

  throw new Error(
    "Usage: node ./scripts/change-scope.mjs <json|github-output> --base=<commit> --head=<commit> [--first-parent] [--output=<path>]",
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
