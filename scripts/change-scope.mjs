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
import { dbTestsOfHelper, readTestImporters, unitTestsOfScript } from "./lib/db-test-helper-scope.mjs";
import { touchesDiscoverySuggestionParity } from "./lib/discovery-suggestion-parity-scope.mjs";
import { changedFileTexts } from "./lib/native-crate-test-scope.mjs";
import {
  platformPrChangeDoesNotAffectDb,
  platformPrChangeDoesNotAffectPreview,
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
  /^scripts\/(?:dev-system|dev-system-config|dev-native-api|dev-native-worker|dev-provider-stand-ins|lib\/worker-without-node|platform-compose-ingress)\.mjs$/,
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
  /^scripts\/(?:dev-system|dev-system-config|dev-native-api|dev-native-worker|dev-provider-stand-ins|lib\/worker-without-node|platform-compose-ingress|browser-e2e-readiness)\.mjs$/,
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
  /^scripts\/(?:dev-system|dev-system-config|dev-native-api|dev-native-worker|dev-provider-stand-ins|lib\/worker-without-node|platform-compose-ingress|browser-e2e-readiness)\.mjs$/,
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
// The Corten pilot check is required for everything that can change its result: the apps, their build and
// export files, the action, the sources that feed the marketplace route and analytics exports, and what
// the apps' Rust compiles in from elsewhere (change-scope.test.mjs finds those). Every other source of the
// export can only make a committed export stale, which Static Source Checks refuses for every change.
const cortenPilotCheckPatterns = [
  /^deployables\/corten-pilot\/(?:admin|discovery-api|marketplace|platform|public)\/(?!.*\.md$)/,
  ...cortenReleaseCargoPatterns,
  /^bounded-contexts\/discovery\/features\/search\/read-model\/suggestion-backend\/src\/.*\.rs$/,
  /^bounded-contexts\/discovery\/features\/search\/domain\/query-vocabulary-default\.json$/,
  /^bounded-contexts\/discovery\/features\/(?:item-detail\/read-model\/item-page|search\/read-model\/similar-items)-backend\/(?:http\/)?(?:Cargo\.toml$|src\/)/,
  /^infrastructure\/event-core-postgres\/native\/src\/.*\.rs$/,
  /^deployables\/corten-pilot\/(?:Cargo\.(?:toml|lock)|rustfmt\.toml)$/,
  /^deployables\/corten-pilot\/scripts\/export\.mjs$/,
  /^\.github\/actions\/(?:corten-pilot-check|setup-pnpm-workspace)\//,
  // The marketplace and public tests draw every state this contract lists.
  /^packages\/design-system\/ROUTE_VISUAL_CONTRACT\.json$/,
  boundedContextManifest,
  /^bounded-contexts\/discovery\/features\/item-detail\/domain\/rail-analytics-vocabulary\.json$/,
  // The marketplace's option labels are tested against Catalog's list.
  /^bounded-contexts\/catalog\/features\/dimensions\/api\/seed\.ts$/,
  // Its printings are tested against Catalog's field and card Blueprint ids.
  /^contracts\/catalog-seed\/ids\.ts$/,
  // Its fallback pictures are tested against Catalog's.
  /^contracts\/catalog-seed\/fallback-assets\.ts$/,
  // The export writes the design tokens and the favicons from these without committing them.
  /^packages\/design-system\/src\/(?:styles\/styles\.css|brand\/chase-sets-logo\.tsx)$/,
  // The check compiles the apps' scripts with the workspace's TypeScript.
  /^pnpm-lock\.yaml$/,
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
// Files a workspace's unit tests read from outside its dependencies, where those tests are too slow to run for every
// change. scripts/repository-wide-tests.mjs lists the ones that do run every time. A script that such a test imports
// needs no entry: the import selects the test.
const foreignTestInputPatterns = new Map([
  [
    "bounded-contexts/marketplace",
    [
      /^bounded-contexts\/checkout\/(?:features\/sell-list\/api\/marketplace-handoff|support\/request-support\/checkout-confirmation)\.ts$/,
      /^deployables\/platform-api\/__tests__\/listing-channel-activation-composition\.db\.test\.ts$/,
    ],
  ],
  ["bounded-contexts/payments", [/^scripts\/provider-object-disposition\//]],
  [
    "deployables/platform-api",
    [
      /^deployables\/platform-worker\/src\/(?:context-registry|test-support\/provider-gateways)\.ts$/,
      /^bounded-contexts\/catalog\/features\/provider-scope-discovery\/api\/provider-scope-refresh-runner\/tests\/fixtures\/options\.json$/,
      /^bounded-contexts\/identity\/features\/accounts\/api\/identity-api\/src\/preference_changes\.rs$/,
      /^bounded-contexts\/inventory\/tests\/worker-graph\.contract\.json$/,
      /^infrastructure\/helm\/platform\/runtime-values\.json$/,
    ],
  ],
  [
    "deployables/platform-worker",
    [
      boundedContextManifest,
      /^bounded-contexts\/[^/]+\/tests\/worker-graph\.contract\.json$/,
      /^bounded-contexts\/discovery\/features\/item-detail\/read-model\/item-detail-runner\/src\/lib\.rs$/,
      /^bounded-contexts\/discovery\/features\/google-shopping-operations\/read-model\/feed-row-projection-backend\/src\/apply\.rs$/,
      /^bounded-contexts\/(?:checkout\/features\/cart|inventory\/features\/inventory-items)\/integrations\/catalog\/catalog-item-runner\/src\/lib\.rs$/,
      /^bounded-contexts\/collections\/features\/saved-lists\/integrations\/catalog\/catalog-product-runner\/src\/lib\.rs$/,
      /^bounded-contexts\/marketplace\/features\/listings\/integrations\/supply\/catalog-item-runner\/src\/lib\.rs$/,
    ],
  ],
  [
    "infrastructure/observability",
    [
      /^infrastructure\/digitalocean\/observability\//,
      /^infrastructure\/helm\/platform\/templates\/observability-/,
      /^deployables\/platform-worker\/src\/main\.ts$/,
      /^bounded-contexts\/checkout\/features\/sessions\/api\/checkout-observability-contract\.ts$/,
    ],
  ],
]);

const workflowPatterns = [/^\.github\/workflows\//, /^\.github\/actions\//];
const terraformPatterns = [/^infrastructure\/digitalocean\//, /^scripts\/terraform-offline-plan\.sh$/];
// A preview deploys neither the clusters nor the shared monitoring host.
const planOnlyTerraformPatterns = [
  /^infrastructure\/digitalocean\/(?:doks|observability)\//,
  /^scripts\/terraform-offline-plan\.sh$/,
];
const helmPatterns = [/^infrastructure\/helm\//];
const dockerPatterns = [/^Dockerfile$/, /^deployables\/[^/]+\/Dockerfile$/];
// The root Dockerfile compiles the native hosts from Rust crates under these two roots, beside the
// hosts' own crates. scripts/native-host-sources.mjs copies the crates a host needs, so a crate no
// host uses yet costs one image build here and nothing in the image. The files a crate compiles in,
// such as SQL and JSON, are runtime files of their workspace.
const nativeHostImagePatterns = [
  /^(?:bounded-contexts|infrastructure)\/(?!(?:[^/]+\/)*target\/)(?:[^/]+\/)*(?:[^/]+\.rs|Cargo\.(?:toml|lock))$/,
  /^deployables\/platform-(?:api|worker)\/native\/(?!(?:[^/]+\/)*target\/)/,
];
// Rust does not change what the TypeScript workspaces run.
const incumbentImageExcludedPatterns = [
  /^(?:bounded-contexts|infrastructure)\/(?:[^/]+\/)*(?:[^/]*\.rs|Cargo\.(?:toml|lock)|target)(?:\/|$)/,
  /^deployables\/platform-api\/native\//,
];
const imageAssetPatterns = [
  /^\.dockerignore$/,
  /^scripts\/native-host-sources\.mjs$/,
  // Not in the image, but it checks one: a change to it must run against a real image before a release uses it.
  /^scripts\/platform-image-boot-smoke\.mjs$/,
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
// What decides which unit tests may read which files: a weaker list or guard must face every unit test. This file decides
// it too, but it changes too often to run them all each time.
const repositoryReadGuardPatterns = [/^scripts\/(?:repository-wide-tests|lib\/repository-read-(?:guard|scope))\.mjs$/];
const schedulerOwnedArtifacts = new Set([
  "scripts/db-test-groups.mjs",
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
  /^scripts\/(?:preview-native-discovery-host|native-only-groups-check)\.mjs$/,
  /^scripts\/public-web-route-smoke(?:\.test)?\.mjs$/,
  /^scripts\/render-platform-helm-values\.mjs$/,
  /^scripts\/stripe-money-smoke-test/,
  /^scripts\/apply-digitalocean-database-grant\.mjs$/,
  /^scripts\/(?:deployment-configuration|managed-registry-readiness)\.mjs$/,
  /^scripts\/use-staging-cluster\.sh$/,
];
const clusterPreviewWorkflowPatterns = [/^\.github\/workflows\/platform-pr\.yml$/];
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

// production-recovery-mode.mjs uses this too: a production release takes no database restore point for these files.
// Match only files that never run in production.
export function isTestOnlyOrDocumentationFile(filePath) {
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
  texts,
}) {
  const normalizedFiles = changedFiles.map(normalizeFilePath).filter(Boolean).sort();
  const directlyRuntimeAffectedWorkspaces = new Set();
  const directlyTestOnlyAffectedWorkspaces = new Set();
  const testOnlyFilesByWorkspace = new Map();
  const changedTestHelpers = [];
  const changedScripts = [];
  const scriptTestWorkspaces = new Set();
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
  const discoverySuggestionParityRequired = touchesDiscoverySuggestionParity(parityFiles, texts);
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

    for (const { root, dirName, name } of workspaces) {
      if (matchesAny(filePath, foreignTestInputPatterns.get(`${root}/${dirName}`) ?? [])) {
        directlyTestOnlyAffectedWorkspaces.add(name);
      }
    }

    // The guard files have a rule of their own below.
    if (
      filePath.startsWith("scripts/") &&
      !isTestOnlyOrDocumentationFile(filePath) &&
      !matchesAny(filePath, repositoryReadGuardPatterns)
    ) {
      changedScripts.push(filePath);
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
        if (!/\.(?:(?:test|spec)\.[cm]?[jt]sx?|mdx?)$/.test(filePath)) changedTestHelpers.push(filePath);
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
    clusterPreviewWorkflowChanged ||= matchesAny(filePath, clusterPreviewWorkflowPatterns);
    workflowChanged ||= matchesAny(filePath, workflowLintScriptPatterns);
    scriptOrConfigChanged ||=
      filePath.startsWith("scripts/") || rootRuntimeChanged || rootTestTypecheckChanged || rootTestConfigChanged;
  }

  let helperSearchFailed = false;
  if (changedTestHelpers.length + changedScripts.length > 0) {
    try {
      const importers = readTestImporters(baseDir, workspaces);
      // More than half of a helper's tests must be DB tests. An exact half selects none: its other tests run anyway.
      for (const test of changedTestHelpers.flatMap((helper) => dbTestsOfHelper(helper, importers))) {
        const { name } = workspaceForFile(test, workspaces, baseDir) ?? {};
        addTestOnlyWorkspace(name, test, directlyTestOnlyAffectedWorkspaces, testOnlyFilesByWorkspace);
      }
      for (const test of changedScripts.flatMap((script) => unitTestsOfScript(script, importers))) {
        const workspace = workspaceForFile(test, workspaces, baseDir);
        if (workspace) scriptTestWorkspaces.add(workspace.name);
      }
    } catch (error) {
      console.error(
        `Could not read which tests use the changed files, so every workspace's tests run: ${error.message}`,
      );
      helperSearchFailed = changedTestHelpers.length > 0;
      for (const workspace of workspaces) scriptTestWorkspaces.add(workspace.name);
    }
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
    schedulerOwnedChangeRequiresDbTests ||
    helperSearchFailed;
  // Added after the DB decision, because a script selects unit tests only. An empty list runs every DB workspace, so name
  // them all before adding to one.
  if (scriptTestWorkspaces.size > 0 && dbTestsRequired && affectedWorkspaceSet.size === 0) {
    for (const workspace of workspaces) {
      if (dbTestScripts(workspace).length > 0) scriptTestWorkspaces.add(workspace.name);
    }
  }
  for (const name of scriptTestWorkspaces) {
    directlyTestOnlyAffectedWorkspaces.add(name);
    affectedWorkspaceSet.add(name);
  }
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
  // Added after the DB decision too, because the guard leaves DB tests out.
  if (normalizedFiles.some((filePath) => matchesAny(filePath, repositoryReadGuardPatterns))) {
    for (const { name } of workspaces) {
      directlyTestOnlyAffectedWorkspaces.add(name);
      affectedWorkspaceSet.add(name);
    }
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

function fullScopeForUnavailableChangeSet(workspaces, reason) {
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
      scope: fullScopeForUnavailableChangeSet(workspaces, reason),
      fallbackReason: reason,
    };
  }
  const platformPrChange = readPlatformPrChange(comparisonBase, head, options, changedFiles);
  const input = {
    changedFiles,
    workspaces,
    baseDir,
    texts: changedFileTexts(comparisonBase, { root: options.cwd ?? repoRoot, head }),
  };
  const scope = classifyChanges(input);
  // A workflow edit outside the preview's own setup leaves the choice of cluster, Compose or neither to the other files.
  let selectSmoke = (selected) => selected;
  if (inventoryComplete && checkPlatformPrChange(platformPrChange, platformPrChangeDoesNotAffectPreview)) {
    const otherFiles = changedFiles.filter((file) => file !== platformPrWorkflow);
    const { clusterPreviewRequired, composeSmokeRequired } = classifyChanges({ ...input, changedFiles: otherFiles });
    selectSmoke = (selected) => ({ ...selected, clusterPreviewRequired, composeSmokeRequired });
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
      return { scope: selectSmoke(withoutWorkflowDbTrigger), fallbackReason: null };
    }
  }
  return { scope: selectSmoke(scope), fallbackReason: null };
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
