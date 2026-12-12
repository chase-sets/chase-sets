import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import ts from "@chase-sets/typescript-compiler-api";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { SUBCOMMANDS } from "../ops.mjs";
import { evaluateProspectiveIssueReadiness } from "../issue-readiness.mjs";

const roots = [".github/workflows", ".github/actions", "scripts"];
const actionPath = ".github/actions/report-scheduled-workflow-alert/action.yml";
const scriptCreators = [
  ["scripts/release-health-delivery-health.mjs", "publishSliIssues"],
  ["scripts/release-health-merge-group-failure-signatures.mjs", "upsertCircuitIssue"],
  ["scripts/release-lock-monitor.mjs", "monitorReleaseLock"],
  ["scripts/release-health-db-duration-drift.mjs", "reconcileDbDurationIssues"],
];
const documents = [
  ".agents/skills/planning/SKILL.md",
  ".agents/skills/planning/references/issue-standard.md",
  ".agents/skills/delivery/SKILL.md",
  ".claude/skills/planning/SKILL.md",
  ".claude/skills/planning/references/issue-standard.md",
  ".claude/skills/delivery/SKILL.md",
  "docs/contributing/backlog-model.md",
];
const typedCommand = "gh api --method POST repos/chase-sets/chase-sets/issues -f type=<Slice|Bug|Decision|Probe>";
const read = (path) => readFileSync(path, "utf8");
const hash = (text) => createHash("sha256").update(text).digest("hex");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
// Non-issue POSTs and read-only gh api calls are deliberately counted too.
// A new site, including one using a dynamic URL or argument array, requires
// reviewing this census rather than silently bypassing the typed creators.
const reviewedSites = {
  ".github/actions/report-scheduled-workflow-alert/action.yml": 1,
  ".github/workflows/platform-ephemeral-verification.yml": 3,
  ".github/workflows/platform-merge-gate-verification.yml": 2,
  ".github/workflows/platform-merge-qualification-observer.yml": 4,
  ".github/workflows/platform-merge-qualification.yml": 3,
  // Includes the added read-only current-head lookup before preview deploy.
  ".github/workflows/platform-pr.yml": 6,
  // The worker uses one read-only PR lookup for closed rechecks and one for idle drafts.
  ".github/workflows/platform-preview-cleanup-worker.yml": 2,
  ".github/workflows/platform-preview-cleanup.yml": 4,
  // Both calls read the literal main ref; the production workflow cannot create issues.
  ".github/workflows/platform-production-cluster-addons.yml": 2,
  ".github/workflows/platform-production-stale-helm-recovery.yml": 1,
  ".github/workflows/platform-production.yml": 10,
  ".github/workflows/platform-registry-cleanup.yml": 1,
  ".github/workflows/platform-seed-packs-apply.yml": 2,
  ".github/workflows/platform-staging-advisory-evidence.yml": 2,
  ".github/workflows/platform-staging-reset.yml": 1,
  ".github/workflows/platform-staging-route-matrix-evidence.yml": 3,
  "scripts/catalog-staging-count-lifecycle.mjs": 1,
  "scripts/catalog-staging-count-preparation.mjs": 1,
  "scripts/catalog-staging-scrydex-coordinate-preview.mjs": 1,
  "scripts/connector-pairing-drill-deploy-binding.mjs": 4,
  "scripts/dispatch-unlock-count.mjs": 2,
  "scripts/easypost-refund-event-replay.mjs": 1,
  "scripts/guest-buy-now-freshness-probe.mjs": 4,
  "scripts/issue-form-labels.mjs": 1,
  "scripts/issue-readiness.mjs": 2,
  "scripts/label-registry.mjs": 4,
  "scripts/lib/synthetic-account-invitations.mjs": 3,
  "scripts/marketplace-production-proof-topology-evidence.mjs": 18,
  "scripts/merge-qualification.mjs": 1,
  "scripts/next-work.mjs": 1,
  "scripts/platform-pr-scope.mjs": 1,
  "scripts/platform-risk-review.mjs": 1,
  "scripts/platform-smoke.mjs": 10,
  "scripts/project-status-sync.mjs": 1,
  "scripts/provider-object-disposition/browser-boundary/bootstrap.mjs": 1,
  "scripts/provider-webhook-lifecycle.mjs": 3,
  "scripts/release-health-db-duration-drift.mjs": 4,
  "scripts/release-health-delivery-health.mjs": 3,
  "scripts/release-health-flake-digest.mjs": 1,
  "scripts/release-health-merge-group-failure-signatures.mjs": 4,
  "scripts/release-lock-monitor.mjs": 2,
  "scripts/review-cadence-digest.mjs": 1,
  "scripts/roadmap-authority-probe.mjs": 2,
  "scripts/roadmap-status.mjs": 2,
  "scripts/staging-evidence-authority.mjs": 1,
  "scripts/staging-evidence-window.mjs": 3,
  "scripts/staging-projection-operations.mjs": 2,
  "scripts/staging-refresh-preflight.mjs": 1,
  "scripts/staging-wake-drills.mjs": 1,
  "scripts/stripe-money-smoke-test.mjs": 13,
  "scripts/stripe-payment-create-uncertain-outcome-probe.mjs": 1, // Stripe test fixture attachment, not a GitHub issue.
  "scripts/stripe-webhook-endpoint.mjs": 5,
};
const reviewedSiteContexts = {
  ".github/actions/report-scheduled-workflow-alert/action.yml":
    "5595752c7d1460851b2dbc0fb881dbd62538bb35e4e3508eba1f1220574e0c6c",
  ".github/workflows/platform-ephemeral-verification.yml":
    "7f1144d23dcd3cf55046c2541219a6bfcfcca1cfa84d09814c496f710776c9a0",
  ".github/workflows/platform-merge-gate-verification.yml":
    "6fa344fe648338f5869c1b251a63634c4abd5ce96f206df921e87364b267090d",
  ".github/workflows/platform-merge-qualification-observer.yml":
    "4cc464eb0efccd4db0ad4b72a8d927522c0ead34f51ac484052c1aaa53195307",
  ".github/workflows/platform-merge-qualification.yml":
    "9cf77243f7f8d72afe23dfc74edc861c9cb0fb301065d90eca041212198a9884",
  ".github/workflows/platform-pr.yml": "35d1728c25f11e0e77c8a383b50c424a1b6491218fae6d0f4bc0023e3d0c86de",
  ".github/workflows/platform-preview-cleanup-worker.yml":
    "d1ed697cf2b9fdb7aba944f082da9944cbf0820a6b0b38052e3ad88d80a69cc8",
  ".github/workflows/platform-preview-cleanup.yml": "3c611eb68eb498a537e5b0cb057d661d019af1c4ab8cb003f213fcddb3913b76",
  ".github/workflows/platform-production-cluster-addons.yml":
    "75613c8838d7cdc0ec6d2326677e3740f3a88d38b01b98575a73e438a5fdf60e",
  ".github/workflows/platform-production-stale-helm-recovery.yml":
    "874cc16209c22390554079f4f5232158e578673c4d387afa04fadcac8d0c6e3d",
  ".github/workflows/platform-production.yml": "ee0eef3db4c3cf9929c28c3adbde8db10909f6f927b1801420438899b3695d40",
  ".github/workflows/platform-registry-cleanup.yml": "c500979160961b98da3ecc8db439bba5370f5e3914f8ab784bebb2c88f562e71",
  ".github/workflows/platform-seed-packs-apply.yml": "c7d398976c70d96686f0197e193ca25328c6b2fb93efba73b189de5aa0b0c082",
  ".github/workflows/platform-staging-advisory-evidence.yml":
    "ca7b3b2b0c547dc6c86e8228f5d50199c3e74427b923fbbbe82773cc991e71ab",
  ".github/workflows/platform-staging-reset.yml": "faba2302a5172c8c9b901b226c759a64cc28c51f54fb9d429be81565e877d6fe",
  ".github/workflows/platform-staging-route-matrix-evidence.yml":
    "1fba522423d44818b04cbf723508822fdd9bc4dfca9324fa48f22f0b459cf58b",
  "scripts/catalog-staging-count-lifecycle.mjs": "e907595d2051ec5f6c9501b2982ec1c6a49160bc0d70f552e18b3884b69702b8",
  "scripts/catalog-staging-count-preparation.mjs": "477f6bc71a857bc6e6e724c8eeeae45fbd7ed70d5f5bf8888ead78514a1f2774",
  "scripts/catalog-staging-scrydex-coordinate-preview.mjs":
    "88bf8951053cb10e58344cec26324b4f9ae12f85113d9bb24c47ee6ca7f482cc",
  "scripts/connector-pairing-drill-deploy-binding.mjs":
    "c2b6c684c2607611f4a900c0e6745afc688f2ff98c1844e014a96944b2d717ad",
  "scripts/dispatch-unlock-count.mjs": "9644204da02c0fc73905850ec49ed319e3d5499178968e7b4770fc38230d5450",
  "scripts/easypost-refund-event-replay.mjs": "83193af98438c15ebfd9a94f9647dea521c958e79a64ddf9e21260fece10a207",
  "scripts/guest-buy-now-freshness-probe.mjs": "3932927e8825f2a3cdaae06d4928934ccc43fb1cc3c5797f4b04eb2d0a1e51e3",
  "scripts/issue-form-labels.mjs": "1d966a02e13a7546b8504577bb0b59e0099e91b53975c578958ab6a45a05ef4b",
  "scripts/issue-readiness.mjs": "a46f116051d65c9cd19d25e7303fc2accb5d3133d021394423ae6b0294262cce",
  "scripts/label-registry.mjs": "86b714be909e03987a7e3a89f50311044efd34ac45777504b4e026fde89d4915",
  "scripts/lib/synthetic-account-invitations.mjs": "33543d1f9e9d86f27616cc24a7310b680aba21b3b8976901835096f14d8b4129",
  "scripts/marketplace-production-proof-topology-evidence.mjs":
    "6b3c532d1459e78acd43396ff23048a4dfd78660c40690b95b54823672b22f21",
  "scripts/merge-qualification.mjs": "68833ff65d992c7b85a194787c4c778fe579bcb2fec43111f165df862c9b2c1d",
  "scripts/next-work.mjs": "f5e621b77918d5bd8bff28f441fbe119ccf6ea28314de51d0b38ddc89657073c",
  "scripts/platform-pr-scope.mjs": "9d434673468415fd41dd3d34da5a9065ebb46d334fcda4aabff253ea2a0bbb17",
  "scripts/platform-risk-review.mjs": "85e31d566fa46ca8a97e1d5190134f91cc1b20fe079277ade7075bf40f4e10e8",
  "scripts/platform-smoke.mjs": "54a25d1136a2c06bca5d9f06f2a2dceff43b90c9bcebba9e36c99282e4e11391",
  "scripts/project-status-sync.mjs": "6b5662c12375311e7f4b95a7172a815b854f200cde036261e25d0fe6f6880923",
  "scripts/provider-object-disposition/browser-boundary/bootstrap.mjs":
    "59360f5b250504b445af3467536ef1bf47de2fbb7db2c32437a7da1403e94724",
  "scripts/provider-webhook-lifecycle.mjs": "b7d39c99076159f35aea1c3b2d5f5131e28ef38e5189f075c13dae6b8e69c2af",
  "scripts/release-health-db-duration-drift.mjs": "ea3d4d2253b1202e8411a95828decf30297dc5af20d31e73d631af54ebab1dd9",
  "scripts/release-health-delivery-health.mjs": "d52faf216406ddcf6b018379caa3663522704251d080ea59de75d936520c485b",
  "scripts/release-health-flake-digest.mjs": "83f76fb82f6ce43c6973690f4caac5283b2af82034e5471462d6772e7ee0a10d",
  "scripts/release-health-merge-group-failure-signatures.mjs":
    "6b69e0b8ee9d84bd3fc65101b155f8874c1ed3457b4e45cbbeaeeb627ec0ee80",
  "scripts/release-lock-monitor.mjs": "bcfd677079a827f9e6e62809e63a76557ec561e9b8fd271e33ff630d13c47a77",
  "scripts/review-cadence-digest.mjs": "e155a460dc5ce6faca7d702fa4a6220f7281c210bce84b35a1df7492b108e2a3",
  "scripts/roadmap-authority-probe.mjs": "b912f8c670ba9eff3c55bc45b9454ccac1d142e3d6836de7a035f8cdcaf1adf0",
  "scripts/roadmap-status.mjs": "652d8bfadafe779ca97f8238c6449207a9fe74d6ca0be59bdaec0f3c3caca2ba",
  "scripts/staging-evidence-authority.mjs": "32b32631ece6f7937c62ce2201cb62f303fbf1fcc480ff8eaee875e5446189e4",
  "scripts/staging-evidence-window.mjs": "94c342580e96286cbdf1d170411e086c34b05e8f6fbd3841e372db3ac8acffdf",
  "scripts/staging-projection-operations.mjs": "aa503e3069ee493d4fcbf2fb0f0ac7200c2f0deb73fb8b22aeac1c9784a9dd31",
  "scripts/staging-refresh-preflight.mjs": "072b387b1a25db87bf19053c5561334da86c3db938ea937df4751df9989bc0a4",
  "scripts/staging-wake-drills.mjs": "1ae5ac6f9a7544d6f53548c9010b6aec022dad542c7dd2da888e0c3fcf30becf",
  "scripts/stripe-money-smoke-test.mjs": "c05c14583517d26b8527e5d4d7d16ae23dd50c5faa96469c572c0614e1ddb1c7",
  "scripts/stripe-payment-create-uncertain-outcome-probe.mjs":
    "3b5ab04213de7a4ddc014d3635a1d6a526a9bf088c0d7c692ae6b4edf02acd3d",
  "scripts/stripe-webhook-endpoint.mjs": "f43aee4ca77ecfc39eda129da8e1fc8cdbc7ce3b6f0280e159c9c72b3384ad65",
};
const sharedCallers = [
  "catalog-provider-refresh-watch.yml",
  "platform-ci-flake-digest.yml",
  "platform-coverage.yml",
  "platform-credential-health.yml",
  "platform-database-restore-drill.yml",
  "platform-db-duration-drift.yml",
  "platform-delivery-health.yml",
  "platform-dependency-audit.yml",
  "platform-digitalocean-drift-digest.yml",
  "platform-merge-group-failure-signatures.yml",
  "platform-merge-queue-posture.yml",
  "platform-postgres-growth-evidence.yml",
  "platform-postgres-slow-query-digest.yml",
  "platform-preview-cleanup-observer.yml",
  "platform-preview-cleanup.yml",
  "platform-production-restore-point-cleanup.yml",
  "platform-registry-cleanup.yml",
  "platform-staging-rollback-drill.yml",
  "platform-terraform-state-snapshot.yml",
  "public-docs-stale-review.yml",
  "review-cadence-digest.yml",
];
const shellCreators = [
  [".github/workflows/platform-production.yml", "Create or update advisory evidence incident"],
  [".github/workflows/platform-production.yml", "Create, update, or resolve incident issue"],
  [".github/workflows/platform-production.yml", "Create or update rollback incident issue"],
  [".github/workflows/platform-staging-advisory-evidence.yml", "Create, update, or resolve advisory evidence incident"],
];
const bash =
  process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";

function shellProbe(path, name, type, milestone, source = read(path)) {
  const workflow = parse(source);
  const step = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .find((candidate) => candidate.name === name);
  if (!step?.run) throw new Error(`Missing shell creator ${path}::${name}`);
  const root = mkdtempSync(join(tmpdir(), "issue-creation-type-contract-"));
  const stubs = `
    gh() {
      printf '%s\\n' "$@" >> trace
      if [[ "$1" == api && "$2" == --paginate ]]; then printf '%s' "$SYNTHETIC_MILESTONE";
      elif [[ "$1" == api ]]; then printf '%s' "$SYNTHETIC_RETURNED_TYPE"; fi
    }
    node() { printf '%s' 'synthetic incident body'; }
  `;
  try {
    const result = spawnSync(bash, ["-c", `${stubs}\n${step.run}`], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        ...Object.fromEntries(Object.keys(step.env ?? {}).map((key) => [key, ""])),
        GITHUB_REPOSITORY: "synthetic/synthetic",
        RELEASE_COMMIT: "a".repeat(40),
        ADVISORY_RESULT: "failure",
        DEPLOY_INCIDENT_ACTION: "create",
        ROOT_CAUSE_SIGNATURE: "synthetic",
        SYNTHETIC_RETURNED_TYPE: type?.is_enabled === true ? type.name : "",
        SYNTHETIC_MILESTONE: milestone,
      },
    });
    if (result.error) throw result.error;
    return { ...result, trace: read(join(root, "trace")) };
  } finally {
    if (!root.startsWith(join(tmpdir(), "issue-creation-type-contract-")))
      throw new Error("Unexpected fixture cleanup root");
    rmSync(root, { recursive: true, force: true });
  }
}

function filesUnder(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = `${root}/${entry.name}`;
    if (entry.isDirectory()) return filesUnder(path);
    return /\.(?:mjs|[cm]?js|[cm]?tsx?|ya?ml|ps1|sh|py)$/.test(path) && !/\.(?:test|spec)\./.test(path) ? [path] : [];
  });
}

function sourceInventory(root = ".") {
  return Object.fromEntries(
    roots
      .flatMap((path) => filesUnder(join(root, path)))
      .sort()
      .flatMap((path) => {
        const sites = creationSites(read(path));
        return sites.length ? [[relative(root, path).replaceAll("\\", "/"), sites.length]] : [];
      }),
  );
}

function creationContext(path, source) {
  source = source.replaceAll("\r\n", "\n");
  if (/\.ya?ml$/.test(path)) {
    const fragments = [];
    function visit(value, environments = []) {
      if (!value || typeof value !== "object") return;
      const scopes = value.env ? [...environments, value.env] : environments;
      for (const [key, child] of Object.entries(value)) {
        if (["run", "script"].includes(key) && typeof child === "string" && creationSites(child).length) {
          fragments.push({ key, source: child, environments: scopes });
        } else if (child && typeof child === "object") visit(child, scopes);
      }
    }
    visit(parse(source));
    return hash(JSON.stringify(fragments.length ? fragments : source));
  }
  if (!/\.[cm]?[jt]sx?$/.test(path)) return hash(source);
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const sites = creationSites(source);
  // Keep the enclosing declaration, not just the POST token, plus every
  // top-level variable, function, class and import it reaches by name: its
  // target, payload, local argument arrays and module configuration are review
  // input. Unreferenced module declarations are not.
  const statements = [...tree.statements];
  const included = new Set(
    statements.filter((node) => sites.some((site) => site.offset >= node.pos && site.offset < node.end)),
  );
  const declarations = new Map();
  for (const node of statements)
    for (const name of declaredNames(node)) declarations.set(name, [...(declarations.get(name) ?? []), node]);
  const pending = [...included];
  while (pending.length) {
    for (const name of referencedNames(pending.shift()))
      for (const node of declarations.get(name) ?? [])
        if (!included.has(node)) {
          included.add(node);
          pending.push(node);
        }
  }
  return hash(JSON.stringify(statements.filter((node) => included.has(node)).map((node) => node.getText(tree))));
}

function declaredNames(node) {
  const names = [];
  const bind = (name) => {
    if (ts.isIdentifier(name)) names.push(name.text);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bind(element.name);
  };
  if (ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations) bind(declaration.name);
  else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) names.push(node.name.text);
  else if (ts.isImportDeclaration(node) && node.importClause) {
    const { name, namedBindings } = node.importClause;
    if (name) names.push(name.text);
    if (namedBindings && ts.isNamespaceImport(namedBindings)) names.push(namedBindings.name.text);
    else if (namedBindings) for (const element of namedBindings.elements) names.push(element.name.text);
  }
  return names;
}

function referencedNames(node) {
  const names = new Set();
  const visit = (child) => {
    if (ts.isIdentifier(child)) names.add(child.text);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return names;
}

function contextInventory(root = ".") {
  return Object.fromEntries(
    roots
      .flatMap((path) => filesUnder(join(root, path)))
      .sort()
      .flatMap((path) => {
        const source = read(path);
        return creationSites(source).length
          ? [[relative(root, path).replaceAll("\\", "/"), creationContext(path, source)]]
          : [];
      }),
  );
}

function assertCreatorCallers(workflow, path, readSource = read) {
  const aliases = Object.entries(SUBCOMMANDS)
    .filter(([, command]) => scriptCreators.some(([file]) => file === `scripts/${command.script}`))
    .map(([alias]) => alias);
  const creatorFiles = scriptCreators.map(([file]) => file);
  function unresolved(location) {
    throw new Error(`Unresolved or ambiguous creator forwarding: ${location}`);
  }
  function workspacePath(value, directory, location) {
    if (typeof value !== "string" || typeof directory !== "string") unresolved(location);
    const rooted = /^(?:\$\{\{\s*github\.workspace\s*\}\}|\$\{GITHUB_WORKSPACE\}|\$GITHUB_WORKSPACE)(?:\/|$)/.test(
      value,
    );
    const expanded = value.replace(/\$\{\{\s*github\.workspace\s*\}\}|\$\{GITHUB_WORKSPACE\}|\$GITHUB_WORKSPACE/g, ".");
    if (/[$`]|^[\\/]|^[A-Za-z]:/.test(expanded) || /[$`]/.test(directory)) unresolved(location);
    const result = posix.normalize(posix.join(rooted ? "." : directory, expanded));
    if (result === ".." || result.startsWith("../")) unresolved(location);
    return result;
  }
  function callsScript(run, directory, location) {
    const candidates = (run.match(/"[^"\n]*"|'[^'\n]*'|[^\s;&|()<>]+/g) ?? [])
      .map((token) => token.replace(/^["']|["']$/g, ""))
      .filter((token) => creatorFiles.some((file) => token.endsWith(file.split("/").at(-1))));
    const aliasCall = aliases.some((alias) => run.includes(alias));
    if (!candidates.length && !aliasCall) return false;
    // Shell directory changes and computed paths need explicit review rather
    // than guessing which creator a command will invoke.
    if (/(?:^|[;\n&|])\s*(?:cd|pushd|popd)\b/.test(run)) unresolved(location);
    for (const token of candidates) {
      const effectiveDirectory = workspacePath(directory, ".", location);
      if (!creatorFiles.includes(workspacePath(token, effectiveDirectory, location))) unresolved(location);
    }
    return true;
  }
  function actionCallsCreator(reference, location, chain) {
    const directory = workspacePath(reference, ".", location);
    if (chain.includes(directory)) unresolved(`${location} (composite cycle)`);
    const manifests = ["action.yml", "action.yaml"].flatMap((name) => {
      try {
        const source = readSource(`${directory}/${name}`);
        return typeof source === "string" ? [source] : [];
      } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }
    });
    if (manifests.length !== 1) unresolved(location);
    const action = parse(manifests[0]);
    if (action?.runs?.using !== "composite" || !Array.isArray(action.runs.steps)) unresolved(location);
    // Composite run steps default to the workspace, not the action directory.
    return inspectSteps(action.runs.steps, {}, ".", `${location} -> ${directory}`, [...chain, directory]) > 0;
  }
  function inspectSteps(steps, job, defaultDirectory, location, chain = []) {
    let count = 0;
    for (const [index, step] of steps.entries()) {
      const boundary = `${location} step ${index + 1}`;
      const run = step.run ?? "";
      const directory = step["working-directory"] ?? defaultDirectory;
      const scriptCall = callsScript(run, directory, boundary);
      const shellCreate = creationSites(run).some((site) => site.kind === "issue-target");
      const inlineCreate = creationSites(step.with?.script ?? "").some((site) =>
        ["cli", "graphql", "octokit", "issue-target"].includes(site.kind),
      );
      const actionCall =
        typeof step.uses === "string" && step.uses.startsWith("./")
          ? actionCallsCreator(step.uses, boundary, chain)
          : false;
      if (!scriptCall && !shellCreate && !inlineCreate && !actionCall) continue;
      count += 1;
      expect(job["continue-on-error"], boundary).toBeUndefined();
      expect(step["continue-on-error"], boundary).toBeUndefined();
      // Shell creators' close-only branches may return 0 before creation; the
      // actual create probes above exercise the other branch. Command callers
      // have no such branch and may not normalize the command's error.
      if (scriptCall) expect(run, boundary).not.toMatch(/\|\|\s*(?:true|:|exit\s+0)|set\s+\+e|exit\s+0/);
    }
    return count;
  }
  let count = 0;
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    const directory = job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"] ?? ".";
    count += inspectSteps(job.steps ?? [], job, directory, `${path} ${jobId}`);
  }
  return count;
}

function functionBody(path, name, source = read(path)) {
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const declaration = tree.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!declaration?.body) throw new Error(`Missing function ${path}::${name}`);
  return declaration.body.getText(tree).slice(1, -1);
}

function executeFunction(path, name, dependencies, args, source) {
  const body = functionBody(path, name, source);
  return new AsyncFunction(...Object.keys(dependencies), `return async function(${args}) {${body}}`)(
    ...Object.values(dependencies),
  );
}

function creationSites(source) {
  const sites = [];
  for (const match of source.matchAll(/\bgh\s+issue\s+create\b|\bcreateIssue\b|\bissues\s*\.\s*create\s*\(/g)) {
    sites.push({
      kind: match[0].startsWith("gh") ? "cli" : match[0] === "createIssue" ? "graphql" : "octokit",
      offset: match.index,
    });
  }
  // Inventory every REST POST, not only literal /issues URLs: wrappers and
  // dynamic argument arrays must not make a future creator invisible.
  for (const match of source.matchAll(/\bmethod\s*:\s*(?:[^\n,]*?)["']POST["']|\bgh\s+api\b[^\n]*(?:\\\n[^\n]*)*/g)) {
    sites.push({ kind: "rest", offset: match.index });
  }
  // Index create targets independently of POST counts. Retargeting a reviewed
  // comment/label POST to /issues must not inherit that site's review.
  for (const match of source.matchAll(/["'`](?:[^"'`\n]*\/)?issues["'`]/g)) {
    sites.push({ kind: "issue-target", offset: match.index });
  }
  return sites;
}

function docErrors(source) {
  return [
    source.includes(`${typedCommand} ... --jq .type.name`) ? null : "typed-command",
    source.includes("`gh issue create` cannot set type") ? null : "unsupported-cli",
    source.includes("Machine alerts use native `Bug`") ? null : "machine-policy",
    source.includes("scripts/check-structure/issue-creation-type-contract.test.mjs") ? null : "guard-pointer",
    /\bgh issue create\s+(?:--repo|--title|--body)/.test(source) ? "bare-create" : null,
  ].filter(Boolean);
}

async function scriptProbe(path, name, type, source, requestError) {
  const requests = [];
  const receipt = { number: 123, id: 456, html_url: "https://synthetic.invalid/issues/123", state: "open", type };
  const request = async (...args) => {
    requests.push(args);
    if (requestError) throw requestError;
    return receipt;
  };
  let invoke;
  if (name === "publishSliIssues") {
    const fn = await executeFunction(
      path,
      name,
      {
        API_BASE_URL: "https://synthetic.invalid",
        DELIVERY_HEALTH_SLI_MARKER_VERSION: "synthetic",
        parseSliMarker: () => null,
        renderSliIssue: () => "synthetic body",
      },
      "{ client, repository, record }",
      source,
    );
    invoke = () =>
      fn({
        client: { paginate: async () => [], json: request },
        repository: "synthetic/synthetic",
        record: { slis: [{ id: "synthetic", status: "breaching", severity: "p1" }] },
      });
  } else if (name === "upsertCircuitIssue") {
    const fn = await executeFunction(
      path,
      name,
      {
        githubJson: async (_options, ...args) => request(...args),
        circuitTitle: () => "synthetic title",
        renderCircuitSummary: () => "synthetic body",
        updateCircuitIssue: () => {
          throw new Error("unexpected update");
        },
      },
      "options, issue, record",
      source,
    );
    invoke = () => fn({ mutate: true }, null, {});
  } else if (name === "monitorReleaseLock") {
    const fn = await executeFunction(
      path,
      name,
      {
        isNonEmptyString: Boolean,
        evaluateLockMonitorDecision: () => ({ shouldNotify: true, identity: "synthetic" }),
        buildRunUrl: () => "https://synthetic.invalid/run",
        createGitHubClient: () => ({ request }),
        listMatchingIssues: async () => [],
        RELEASE_LOCK_MONITOR_IDENTITY_MARKER: "synthetic",
        RELEASE_LOCK_MONITOR_ISSUE_TITLE: "synthetic title",
        buildIncidentBody: () => "synthetic body",
      },
      "options, dependencies = {}",
      source,
    );
    invoke = () => fn({ repository: "chase-sets/chase-sets", token: "synthetic-token" });
  } else {
    const fn = await executeFunction(
      path,
      name,
      {
        apiClient:
          () =>
          async (...args) => ({ payload: await request(...args) }),
        collectPages: async () => [],
        WORKFLOW: "synthetic.yml",
      },
      "digest, options",
      source,
    );
    invoke = () =>
      fn(
        {
          state: "ratified",
          collection: { status: "complete" },
          verdicts: [{ key: "synthetic", state: "breach" }],
          includedJobIds: [],
        },
        {
          repository: "synthetic/synthetic",
          env: {
            GITHUB_ACTIONS: "true",
            GITHUB_EVENT_NAME: "schedule",
            GITHUB_WORKFLOW_REF: "synthetic/synthetic/.github/workflows/synthetic.yml@refs/heads/main",
          },
        },
      );
  }
  let error;
  try {
    await invoke();
  } catch (caught) {
    error = caught;
  }
  const [, options] = requests[0] ?? [];
  const payload = typeof options?.body === "string" ? JSON.parse(options.body) : options?.body;
  return { error, payload };
}

async function scriptFailureExit(path, name, error) {
  const fail = async () => {
    throw error;
  };
  const console = { error: () => {}, log: () => {} };
  if (name === "publishSliIssues") {
    const main = await executeFunction(
      path,
      "runDeliveryHealthCommand",
      {
        parseDeliveryHealthArgs: () => ({}),
        collectDeliveryHealth: fail,
        writeOutputs: async () => {},
        console,
      },
      "argv, env = {}, dependencies = {}",
    );
    return main([]);
  }
  if (name === "monitorReleaseLock") {
    const main = await executeFunction(
      path,
      "main",
      {
        parseReleaseLockMonitorArgs: () => ({}),
        monitorReleaseLock: fail,
        console,
      },
      "argv, env = {}",
    );
    return main([]);
  }
  if (name === "upsertCircuitIssue") {
    const main = await executeFunction(
      path,
      "main",
      {
        parseMergeGroupFailureSignaturesArgs: () => ({ enforcement: false }),
        collectMergeGroupFailureSignatures: fail,
        writeOutputs: async () => {},
        console,
        appendFile: async () => {},
      },
      "argv, env = {}",
    );
    return main([]);
  }
}

describe("issue creation type contract", () => {
  it("retains the dispatch-time readiness fallback for missing, disabled and non-dispatchable types", () => {
    const fixture = JSON.parse(read("scripts/fixtures/issue-readiness-v1.json"));
    for (const issueType of [
      { nodeId: "synthetic-type", name: "Slice", isEnabled: true },
      null,
      { nodeId: "synthetic-type", name: "Slice", isEnabled: false },
      { nodeId: "synthetic-type", name: "Task", isEnabled: true },
      { nodeId: "synthetic-type", name: "Unknown", isEnabled: true },
    ]) {
      const result = evaluateProspectiveIssueReadiness({
        body: fixture.readyBody,
        metadata: {
          repository: "synthetic/synthetic",
          number: 1,
          state: "open",
          issueType,
          milestone: {
            number: 1,
            title: "Synthetic outcome",
            description: '<!-- outcome: {"version":1,"track":"wave","order":1,"status":"committed"} -->',
            state: "open",
          },
          labels: ["priority:p1", "area:ops", "kind:tech-debt"],
          parentNumber: null,
          dependencies: [],
        },
        checkedAt: "2026-11-05T00:00:00Z",
        checkerSha: "a".repeat(40),
      });
      expect(result.reasonCodes.includes("ISSUE_TYPE_NOT_DISPATCHABLE")).toBe(
        issueType === null || issueType.isEnabled !== true || issueType.name === "Unknown",
      );
      if (issueType?.name === "Task") expect(result.reasonCodes).toContain("ISSUE_NOT_CLASSIFIED");
      expect(result.status).toBe(issueType?.name === "Slice" && issueType.isEnabled ? "ready" : "not-ready");
    }
  });
  it("fails the merge-signature command when the authority rejects the typed create request", async () => {
    const [path, name] = scriptCreators[1];
    const result = await scriptProbe(path, name, null, undefined, new Error("synthetic GitHub 422: rejected type"));
    expect(result.error?.code).toBe("ISSUE_CREATION_FAILED");
    expect(result.error?.cause?.message).toContain("422");
    expect(await scriptFailureExit(path, name, result.error)).toBe(2);
  });
  it.each(shellCreators)(
    "executes typed %s::%s with and without a milestone and rejects bad receipts",
    (path, name) => {
      for (const milestone of ["", "146"]) {
        for (const type of [
          { name: "Bug", is_enabled: true },
          null,
          { name: "Slice", is_enabled: true },
          { name: "Bug", is_enabled: false },
        ]) {
          const result = shellProbe(path, name, type, milestone);
          expect(result.trace).toContain("type=Bug\n");
          expect(result.trace).toContain(".type | select(.is_enabled == true) | .name\n");
          if (type?.name === "Bug" && type.is_enabled === true) expect(result.status, result.stderr).toBe(0);
          else {
            expect(result.status).toBe(1);
            expect(result.stderr).toContain("ISSUE_CREATION_TYPE_MISMATCH");
          }
          if (name.includes("rollback") || name === "Create, update, or resolve incident issue") {
            expect(result.trace.includes("milestone=146\n")).toBe(Boolean(milestone));
          }
        }
      }
      const original = read(path);
      const before = hash(original);
      const mutant = original.replaceAll("-f type=Bug", "-f omitted=Bug");
      expect(
        shellProbe(path, name, { name: "Bug", is_enabled: true }, "", mutant).trace,
        "REMOVE_SHELL_TYPE mutant is red",
      ).not.toContain("type=Bug\n");
      expect(hash(read(path))).toBe(before);
    },
  );

  it.each(scriptCreators)(
    "types the real %s::%s create function and fails every invalid response",
    async (path, name) => {
      for (const type of [
        { name: "Bug", is_enabled: true },
        null,
        undefined,
        { name: "Slice", is_enabled: true },
        { name: "Bug", is_enabled: false },
        { name: "Bug" },
      ]) {
        const result = await scriptProbe(path, name, type);
        expect(result.payload?.type).toBe("Bug");
        if (type?.name === "Bug" && type.is_enabled === true) expect(result.error).toBeUndefined();
        else {
          expect(result.error?.message).toContain("ISSUE_CREATION_TYPE_MISMATCH");
          if (name !== "reconcileDbDurationIssues")
            expect(await scriptFailureExit(path, name, result.error)).toBeGreaterThan(0);
        }
      }
      const original = read(path);
      const before = hash(original);
      const mutant = original.replace('type: "Bug"', 'omitted: "Bug"');
      expect(mutant).not.toBe(original);
      expect(
        (await scriptProbe(path, name, { name: "Bug", is_enabled: true }, mutant)).payload?.type,
        "REMOVE_CREATE_TYPE mutant is red",
      ).not.toBe("Bug");
      expect(hash(read(path)), "restored source hash after named in-memory mutant").toBe(before);
    },
  );

  it("never converts a merge-group create type failure to advisory success", async () => {
    const path = scriptCreators[1][0];
    const fn = await executeFunction(
      path,
      "main",
      {
        parseMergeGroupFailureSignaturesArgs: () => ({ enforcement: false }),
        collectMergeGroupFailureSignatures: async () => {
          const error = new Error("synthetic type mismatch");
          error.code = "ISSUE_CREATION_TYPE_MISMATCH";
          throw error;
        },
        writeOutputs: async () => {},
        console: { error: () => {}, log: () => {} },
        appendFile: async () => {},
      },
      "argv, env = {} ",
    );
    expect(await fn([])).toBe(2);
  });

  it("inventories every creation-sensitive site under workflows, actions and scripts", () => {
    expect(sourceInventory()).toEqual(reviewedSites);
  });

  it("pins the inspected creation contexts so unchanged counts cannot authorize a different target", () => {
    expect(contextInventory()).toEqual(reviewedSiteContexts);
  });

  it.each(roots)("rejects retargeting an existing non-issue POST under %s without adding a POST", (root) => {
    const source = 'await client.request(`/repos/${repo}/issues/${number}/comments`, { method: "POST", body });';
    const mutant = source.replace("/issues/${number}/comments", "/issues");
    expect(creationSites(source).filter((site) => site.kind === "rest")).toHaveLength(1);
    expect(creationSites(mutant).filter((site) => site.kind === "rest")).toHaveLength(1);
    expect(creationSites(source)).toHaveLength(1);
    expect(creationSites(mutant)).toHaveLength(2);
    const fixture = mkdtempSync(join(tmpdir(), "issue-creation-retarget-"));
    try {
      const path = join(fixture, root, "synthetic.mjs");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, source);
      const before = sourceInventory(fixture);
      writeFileSync(path, mutant);
      expect(sourceInventory(fixture)).not.toEqual(before);
      const existingTarget = 'const issueUrl = "/issues"; await client.request(commentUrl, { method: "POST", body });';
      writeFileSync(path, existingTarget);
      const sameCount = sourceInventory(fixture);
      const contexts = contextInventory(fixture);
      writeFileSync(path, existingTarget.replace("request(commentUrl", "request(issueUrl"));
      expect(sourceInventory(fixture)).toEqual(sameCount);
      expect(contextInventory(fixture)).not.toEqual(contexts);
    } finally {
      if (!fixture.startsWith(join(tmpdir(), "issue-creation-retarget-")))
        throw new Error("Unexpected fixture cleanup root");
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("pins module declarations the creation site reaches and ignores unreferenced ones", () => {
    const path = "scripts/synthetic.mjs";
    const source = [
      'import { request } from "./client.mjs";',
      'const OWNER = "chase-sets";',
      "const TIMEOUT_MS = 900_000;",
      "function issuesPath() { return `/repos/${OWNER}/issues`; }",
      'export async function file(body) { return request(issuesPath(), { method: "POST", body }); }',
      "",
    ].join("\n");
    const context = creationContext(path, source);
    // Unrelated module configuration, including a new export, leaves the review pin alone.
    expect(creationContext(path, source.replace("900_000", "1_800_000"))).toBe(context);
    expect(creationContext(path, `${source}export const LIMIT = 3;\n`)).toBe(context);
    // Anything the creator reaches by name, directly or through a helper, is still review input.
    expect(creationContext(path, source.replace('"chase-sets"', '"other-owner"'))).not.toBe(context);
    expect(creationContext(path, source.replace("/issues`", "/issues/1/comments`"))).not.toBe(context);
    expect(creationContext(path, source.replace('"./client.mjs"', '"./other-client.mjs"'))).not.toBe(context);
    expect(creationContext(path, source.replace("{ method", "{ headers: {}, method"))).not.toBe(context);
  });

  it("enumerates all shared-action callers and preserves their failure propagation", () => {
    const callers = [];
    let count = 0;
    for (const path of filesUnder(".github/workflows")) {
      const workflow = parse(read(path));
      for (const job of Object.values(workflow.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (step.uses !== "./.github/actions/report-scheduled-workflow-alert") continue;
          callers.push(path.split("/").at(-1));
          count += 1;
          expect(step["continue-on-error"], path).not.toBe(true);
          expect(job["continue-on-error"], path).not.toBe(true);
        }
      }
    }
    expect([...new Set(callers)].sort()).toEqual(sharedCallers);
    expect(count).toBe(39);
  });

  it("discovers creator callers by action, direct script, ops alias and create target, rejecting suppression at each node", () => {
    let count = 0;
    for (const path of filesUnder(".github/workflows")) {
      const workflow = parse(read(path));
      count += assertCreatorCallers(workflow, path);
      for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
        for (const [stepIndex, step] of (job.steps ?? []).entries()) {
          const isolated = { ...workflow, jobs: { [jobId]: { ...job, steps: [step] } } };
          if (!assertCreatorCallers(isolated, path)) continue;
          for (const boundary of ["job", "step"]) {
            const mutant = structuredClone(workflow);
            const target = boundary === "job" ? mutant.jobs[jobId] : mutant.jobs[jobId].steps[stepIndex];
            target["continue-on-error"] = true;
            expect(() => assertCreatorCallers(mutant, path), `${path} ${jobId} ${boundary}`).toThrow();
          }
        }
      }
    }
    expect(count).toBeGreaterThanOrEqual(47);
  });

  it.each(["step", "job-default", "workflow-default", "step-overrides-job", "job-overrides-workflow"])(
    "resolves relative creator scripts through the effective %s working directory",
    (scope) => {
      const workflow = { jobs: { reporter: { steps: [{ run: "node release-lock-monitor.mjs" }] } } };
      const job = workflow.jobs.reporter;
      const step = job.steps[0];
      if (scope === "workflow-default" || scope === "job-overrides-workflow")
        workflow.defaults = { run: { "working-directory": scope === "workflow-default" ? "scripts" : "wrong" } };
      if (["job-default", "step-overrides-job", "job-overrides-workflow"].includes(scope))
        job.defaults = { run: { "working-directory": scope === "step-overrides-job" ? "wrong" : "scripts" } };
      if (["step", "step-overrides-job"].includes(scope)) step["working-directory"] = "scripts";
      const before = hash(JSON.stringify(workflow));
      expect(assertCreatorCallers(workflow, "synthetic-relative.yml")).toBe(1);
      for (const boundary of ["job", "step", "shell"]) {
        const mutant = structuredClone(workflow);
        if (boundary === "shell") mutant.jobs.reporter.steps[0].run += " || true";
        else (boundary === "job" ? mutant.jobs.reporter : mutant.jobs.reporter.steps[0])["continue-on-error"] = true;
        expect(
          () => assertCreatorCallers(mutant, "synthetic-relative.yml"),
          `RELATIVE_${boundary}_SUPPRESSION`,
        ).toThrow();
      }
      expect(hash(JSON.stringify(workflow)), "restored relative fixture hash").toBe(before);
    },
  );

  it.each(["shared-action", "relative-script"])(
    "follows nested local composites to the %s boundary and rejects every suppressed forwarding node",
    (target) => {
      const wrapper = ".github/actions/synthetic-wrapper/action.yml";
      const nested = ".github/actions/synthetic-nested/action.yml";
      const leaf =
        target === "shared-action"
          ? { uses: "./.github/actions/report-scheduled-workflow-alert" }
          : { shell: "bash", "working-directory": "scripts", run: "node release-lock-monitor.mjs" };
      const sources = new Map([
        [wrapper, { runs: { using: "composite", steps: [{ uses: "./.github/actions/synthetic-nested" }] } }],
        [nested, { runs: { using: "composite", steps: [leaf] } }],
      ]);
      const reader = (path) => (sources.has(path) ? JSON.stringify(sources.get(path)) : read(path));
      const workflow = { jobs: { reporter: { steps: [{ uses: "./.github/actions/synthetic-wrapper" }] } } };
      const before = hash(JSON.stringify([...sources]));
      expect(assertCreatorCallers(workflow, "synthetic-wrapper.yml", reader)).toBe(1);
      for (const boundary of ["job", "caller", wrapper, nested]) {
        const mutant = structuredClone(workflow);
        let step;
        if (boundary === "job") step = mutant.jobs.reporter;
        else if (boundary === "caller") step = mutant.jobs.reporter.steps[0];
        else step = sources.get(boundary).runs.steps[0];
        step["continue-on-error"] = true;
        try {
          expect(
            () => assertCreatorCallers(mutant, "synthetic-wrapper.yml", reader),
            `COMPOSITE_SUPPRESSION ${boundary}`,
          ).toThrow();
        } finally {
          delete step["continue-on-error"];
        }
      }
      if (target === "relative-script") {
        leaf.run += " || true";
        try {
          expect(
            () => assertCreatorCallers(workflow, "synthetic-wrapper.yml", reader),
            "COMPOSITE_SHELL_SUPPRESSION",
          ).toThrow();
        } finally {
          leaf.run = "node release-lock-monitor.mjs";
        }
      }
      expect(hash(JSON.stringify([...sources])), "restored composite fixture hash").toBe(before);
      expect(assertCreatorCallers(workflow, "synthetic-wrapper.yml", reader)).toBe(1);
    },
  );

  it("fails closed on unresolved or ambiguous creator forwarding", () => {
    for (const step of [
      { uses: "./.github/actions/synthetic-missing" },
      { uses: "./.github/actions/${{ inputs.wrapper }}" },
      { run: "node release-lock-monitor.mjs", "working-directory": "${{ inputs.directory }}" },
      { run: "node scripts/other/release-lock-monitor.mjs" },
      { run: "cd scripts\nnode release-lock-monitor.mjs" },
      { run: "node $CREATOR/release-lock-monitor.mjs" },
    ]) {
      expect(() => assertCreatorCallers({ jobs: { reporter: { steps: [step] } } }, "synthetic-unresolved.yml")).toThrow(
        "Unresolved or ambiguous creator forwarding",
      );
    }
    const workflow = { jobs: { reporter: { steps: [{ uses: "./.github/actions/synthetic-cycle" }] } } };
    const cycle = JSON.stringify({
      runs: { using: "composite", steps: [{ uses: "./.github/actions/synthetic-cycle" }] },
    });
    expect(() =>
      assertCreatorCallers(workflow, "synthetic-cycle.yml", (path) =>
        path.endsWith("action.yml") ? cycle : undefined,
      ),
    ).toThrow("composite cycle");
    const ambiguous = JSON.stringify({
      runs: { using: "composite", steps: [{ run: "node scripts/release-lock-monitor.mjs" }] },
    });
    expect(() => assertCreatorCallers(workflow, "synthetic-ambiguous.yml", () => ambiguous)).toThrow(
      "Unresolved or ambiguous creator forwarding",
    );
  });
  it("sets Bug at the shared action create boundary and rejects missing, disabled and wrong native types", async () => {
    const script = parse(read(actionPath)).runs.steps[0].with.script;
    for (const type of [
      { name: "Bug", is_enabled: true },
      undefined,
      null,
      { name: "Slice" },
      { name: "Bug", is_enabled: false },
      { name: "Bug" },
    ]) {
      const failures = [];
      const creates = [];
      const successes = [];
      const github = {
        rest: {
          search: { issuesAndPullRequests: async () => ({ data: { items: [] } }) },
          issues: {
            create: async (request) => {
              creates.push(request);
              return { data: { number: 123, type } };
            },
          },
        },
      };
      await new AsyncFunction("github", "context", "core", "process", script)(
        github,
        {
          repo: { owner: "synthetic", repo: "synthetic" },
          serverUrl: "https://synthetic.invalid",
          runId: 123,
          eventName: "schedule",
          ref: "refs/heads/main",
        },
        { info: (message) => successes.push(message), setFailed: (message) => failures.push(message) },
        {
          env: {
            ALERT_WORKFLOW_NAME: "synthetic",
            ALERT_STATUS: "failure",
            ALERT_DRY_RUN: "false",
            ALERT_RUN_ATTEMPT: "1",
            ALERT_LABELS: "kind:ops",
          },
        },
      );
      expect(creates).toHaveLength(1);
      expect(creates[0].type).toBe("Bug");
      expect(failures.length).toBe(type?.name === "Bug" && type.is_enabled === true ? 0 : 1);
      if (failures.length) expect(successes.some((message) => message.startsWith("Created"))).toBe(false);
    }
  });

  it.each(documents)("pins typed headless registration and rejects documentation mutants: %s", (path) => {
    const source = read(path);
    const before = hash(source);
    expect(docErrors(source)).toEqual([]);
    expect(docErrors(source.replace("-f type=", "-f omitted="))).toContain("typed-command");
    expect(docErrors(`${source}\ngh issue create --repo chase-sets/chase-sets`)).toContain("bare-create");
    expect(hash(read(path)), "documentation mutants never modify the checkout").toBe(before);
  });

  it.each([
    ["cli", "gh issue create --title synthetic"],
    ["rest", "gh api --method POST repos/synthetic/synthetic/issues -f title=synthetic"],
    ["octokit", "await github.rest.issues.create({ title: 'synthetic' });"],
    ["rest", 'await fetch(url, { method: "POST", body: JSON.stringify({ title: "synthetic" }) });'],
    ["graphql", 'await graphql("mutation { createIssue(input: $input) { issue { id } } }");'],
  ])("discovers a newly added untyped %s creator in every source root", (kind, source) => {
    const fixture = mkdtempSync(join(tmpdir(), "issue-creation-new-site-"));
    try {
      for (const root of roots) {
        const path = `${root}/synthetic-new-creator.${root === "scripts" ? "mjs" : "yml"}`;
        const target = join(fixture, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, source);
        expect(creationSites(source).some((site) => site.kind === kind)).toBe(true);
        const inventory = sourceInventory(fixture);
        expect(inventory[path]).toBeGreaterThan(0);
        expect({ ...reviewedSites, ...inventory }, "new creator cannot match the reviewed source census").not.toEqual(
          reviewedSites,
        );
      }
    } finally {
      if (!fixture.startsWith(join(tmpdir(), "issue-creation-new-site-")))
        throw new Error("Unexpected fixture cleanup root");
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
