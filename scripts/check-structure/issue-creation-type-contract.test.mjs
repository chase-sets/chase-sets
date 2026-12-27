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
  ".github/workflows/platform-delivery-health.yml": 1,
  ".github/workflows/platform-ephemeral-verification.yml": 3,
  ".github/workflows/platform-merge-gate-verification.yml": 2,
  ".github/workflows/platform-merge-qualification-observer.yml": 4,
  ".github/workflows/platform-merge-qualification.yml": 3,
  // Run metadata, merge queue, and the PR reads before preview deploy and release.
  ".github/workflows/platform-pr.yml": 4,
  // The worker uses one read-only PR lookup for closed rechecks and one for idle drafts.
  ".github/workflows/platform-preview-cleanup-worker.yml": 2,
  ".github/workflows/platform-preview-cleanup.yml": 4,
  // Both calls read the literal main ref; the production workflow cannot create issues.
  ".github/workflows/platform-production-cluster-addons.yml": 2,
  ".github/workflows/platform-production-stale-helm-recovery.yml": 1,
  ".github/workflows/platform-production.yml": 1,
  ".github/workflows/platform-seed-packs-apply.yml": 2,
  ".github/workflows/platform-staging-route-matrix-evidence.yml": 3,
  // Reads the production ref and the kept picture artifacts; its token cannot write.
  ".github/workflows/release-route-pictures.yml": 2,
  "scripts/catalog-staging-count-lifecycle.mjs": 1,
  "scripts/catalog-staging-count-preparation.mjs": 1,
  "scripts/catalog-staging-scrydex-coordinate-preview.mjs": 1,
  "scripts/connector-pairing-drill-deploy-binding.mjs": 4,
  "scripts/easypost-refund-event-replay.mjs": 1,
  "scripts/file-incident.sh": 2,
  "scripts/guest-buy-now-freshness-probe.mjs": 4,
  "scripts/issue-form-labels.mjs": 1,
  "scripts/label-registry.mjs": 4,
  "scripts/lib/synthetic-account-invitations.mjs": 3,
  "scripts/marketplace-production-proof-topology-evidence.mjs": 18,
  "scripts/merge-qualification.mjs": 1,
  "scripts/platform-smoke.mjs": 10,
  "scripts/project-status-sync.mjs": 1,
  "scripts/provider-object-disposition/browser-boundary/bootstrap.mjs": 1,
  "scripts/provider-webhook-lifecycle.mjs": 3,
  // Lists workflow runs only.
  "scripts/registry-cleanup-workflow.mjs": 1,
  // Includes the read-only DbDurationCompletionBounds GraphQL POST.
  "scripts/release-health-db-duration-drift.mjs": 5,
  "scripts/release-health-delivery-health.mjs": 3,
  "scripts/release-health-flake-digest.mjs": 1,
  "scripts/release-health-merge-group-failure-signatures.mjs": 4,
  "scripts/release-lock-monitor.mjs": 2,
  "scripts/review-cadence-digest.mjs": 1,
  // Registers an uninvited address on the marketplace, which must refuse it; it never calls GitHub.
  "scripts/served-marketplace-smoke.mjs": 1,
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
  ".github/workflows/platform-delivery-health.yml": "31189e010456a8a37a26f81304b5980e9f466d49ad313d691cf056310c74bf9c",
  ".github/workflows/platform-ephemeral-verification.yml":
    "ef73a8d0bc0f8a9cc72bd2726fcd78c82440d797578b5a011641c28eac7982a8",
  ".github/workflows/platform-merge-gate-verification.yml":
    "6fa344fe648338f5869c1b251a63634c4abd5ce96f206df921e87364b267090d",
  ".github/workflows/platform-merge-qualification-observer.yml":
    "4cc464eb0efccd4db0ad4b72a8d927522c0ead34f51ac484052c1aaa53195307",
  ".github/workflows/platform-merge-qualification.yml":
    "9cf77243f7f8d72afe23dfc74edc861c9cb0fb301065d90eca041212198a9884",
  ".github/workflows/platform-pr.yml": "f450bb50711a09ea64eb9750d8564849b979dd874f2c684e869a82f74872a4a6",
  ".github/workflows/platform-preview-cleanup-worker.yml":
    "d1ed697cf2b9fdb7aba944f082da9944cbf0820a6b0b38052e3ad88d80a69cc8",
  ".github/workflows/platform-preview-cleanup.yml": "3c611eb68eb498a537e5b0cb057d661d019af1c4ab8cb003f213fcddb3913b76",
  ".github/workflows/platform-production-cluster-addons.yml":
    "75613c8838d7cdc0ec6d2326677e3740f3a88d38b01b98575a73e438a5fdf60e",
  ".github/workflows/platform-production-stale-helm-recovery.yml":
    "e8c8db0eed7f72dcb661a9fc8545863eff4faa39346a53957b96164f57d821c4",
  ".github/workflows/platform-production.yml": "954bab9b413d65fc1932a00ec573b65d50a676ee250327dc03b908fee6eb7a66",
  ".github/workflows/platform-seed-packs-apply.yml": "c7d398976c70d96686f0197e193ca25328c6b2fb93efba73b189de5aa0b0c082",
  ".github/workflows/platform-staging-route-matrix-evidence.yml":
    "1fba522423d44818b04cbf723508822fdd9bc4dfca9324fa48f22f0b459cf58b",
  ".github/workflows/release-route-pictures.yml": "6a20472415d9f6ff1ea6f291615cf00f8879b00cc53e2a745c39760a0c863c3f",
  "scripts/catalog-staging-count-lifecycle.mjs": "743f308bf2b21cff783674ab9f69601a0ec04959d034253a3fe1d269257663bd",
  "scripts/catalog-staging-count-preparation.mjs": "441a612dbf19637932fb8436258593d7b521ab1da6c2606b557e3c240cd46f0a",
  "scripts/catalog-staging-scrydex-coordinate-preview.mjs":
    "9074c190b4a94e3e32314b3e4e4322075ffa9440cc637dd196c6c6242b7945b2",
  "scripts/connector-pairing-drill-deploy-binding.mjs":
    "6d3785ad8bc20505e7c58f78b51be268755920eef80a3ba888a7a54c72acaa60",
  "scripts/easypost-refund-event-replay.mjs": "0a1980a7006e3c58b1df5f799bb0092c322c9a41659314ebbd50679de83a6cfd",
  "scripts/file-incident.sh": "032a906cf5847025e52dc0f338538d29f140dd3fdcc23bb8ec37b7c8152bee52",
  "scripts/guest-buy-now-freshness-probe.mjs": "2faa364ba0e4b78dee01b4002df76145288c0ff4441d70bdf8a5c4ce4733ea38",
  "scripts/issue-form-labels.mjs": "685730538343e74f740e9a91d792adc0bf59597da76d723371afc6650066f7c9",
  "scripts/label-registry.mjs": "46c313eb294da7b9b35da564bff14ec0a94987b53c8c15a6b297cdf265ddf23c",
  "scripts/lib/synthetic-account-invitations.mjs": "39497c2c3996892252430b8a4eafd95bb35a48cb7a172fc1247c06e7def35069",
  "scripts/marketplace-production-proof-topology-evidence.mjs":
    "d9afa69618c0fc844e2b6c82bd1ad7b74784eeea07b3a975b78721852ef879d6",
  "scripts/merge-qualification.mjs": "b04be2a584d6aa22fe04bc464f65a1bb317c9f62393c447d4e4a66daadfd1e3e",
  "scripts/platform-smoke.mjs": "cc323615bd934cb46c8ed4ec75188e39f13f4a8f3570008d87d57ec4781174eb",
  "scripts/project-status-sync.mjs": "d252047a30e103137afaf7838ab13af78e13926272cca8a85509e3087b3f2acc",
  "scripts/provider-object-disposition/browser-boundary/bootstrap.mjs":
    "f80e3e9f0740b6ad3dd65abd4390807146f896f57abae2edb2bcaff8b146d349",
  "scripts/provider-webhook-lifecycle.mjs": "60348f37a131d7b5e12d49396282334dd776a15bb4a75476efcb88cb774ea9f9",
  "scripts/registry-cleanup-workflow.mjs": "e2bb24b2f7104f538a37cdfad6e20e7888ecbfccb68e2f8eeb481ad5ba4ec167",
  "scripts/release-health-db-duration-drift.mjs": "eac11de38cedc71c18765cc68ecf7c77d00b11e8c439e30d40cf0c58cb44f6ff",
  "scripts/release-health-delivery-health.mjs": "de432bacabc40e3bc527ffb8e29fadaf528154d9a4cf8cae8fbf2500f7d4b9eb",
  "scripts/release-health-flake-digest.mjs": "0930383f04e4e354b9d5be17f25cd3d146f398a981b98742df33071d05ad7888",
  "scripts/release-health-merge-group-failure-signatures.mjs":
    "2f693946381c20c605a2683dbfa9b0d79b693845131c74c8191198da0eeca0ea",
  "scripts/release-lock-monitor.mjs": "2b383c4870bdeba629901c995aa95cb7aabac8c3ff3b3a097a9157ae3b88a384",
  "scripts/review-cadence-digest.mjs": "078900adf917f1134e1145d7c7a1be86c96733de48db09e2942a6df362ad345d",
  "scripts/served-marketplace-smoke.mjs": "e38a01c10745303740db6c043d394dc2b0279e90f4b6734bc7053c56528b5f06",
  "scripts/staging-evidence-authority.mjs": "21fac8a5bed15b704efe60f8c10326334354ab0376aee2906af0f72d70b3b20b",
  "scripts/staging-evidence-window.mjs": "7dce45794b45e8378c1b25e2f5165d061e0777f10fd7b3c11185e53d7a5df816",
  "scripts/staging-projection-operations.mjs": "ab2d69296083f225b19579adce4156c0155bbd77d8959222321fb77cc6074d74",
  "scripts/staging-refresh-preflight.mjs": "8327da03d2d0ea8d486d3f456f9daf2fd5301ba15068a034ddf30f28b41267e3",
  "scripts/staging-wake-drills.mjs": "3c5544f6031c2473f2e69b9bf20f4c2c64f55afb08bb0be1e93a481a51c50937",
  "scripts/stripe-money-smoke-test.mjs": "1de94d351b5734fd972266bcfaa99486748e56ddbe2c93e29d25e72754a5810c",
  "scripts/stripe-payment-create-uncertain-outcome-probe.mjs":
    "22daa7b7296f5934175d4e7033c6735a975c0eac67cf33efbc0676818d0b4a08",
  "scripts/stripe-webhook-endpoint.mjs": "d6e3f6d474afd012e8062e469b5253477dd04fa481a67ad011abd728c94a20cd",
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
// These steps build an incident's title and body; the script creates, updates or closes it.
const incidentScript = "scripts/file-incident.sh";
const incidentSteps = [
  [".github/workflows/platform-production.yml", "Create or update advisory evidence incident"],
  [".github/workflows/platform-production.yml", "Create or update incident issue"],
  [".github/workflows/platform-production.yml", "Create or update rollback incident issue"],
  [".github/workflows/platform-staging-advisory-evidence.yml", "Create, update, or resolve advisory evidence incident"],
];
// Only this step closes incidents without filing one.
const closingStep = [".github/workflows/platform-production.yml", "Close resolved deploy incidents"];
const bash =
  process.platform === "win32"
    ? resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe")
    : "bash";

function shellProbe(path, name, type, { script = read(incidentScript), openIssue = "", env = {} } = {}) {
  const workflow = parse(read(path));
  const step = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .find((candidate) => candidate.name === name);
  if (!step?.run) throw new Error(`Missing shell creator ${path}::${name}`);
  const root = mkdtempSync(join(tmpdir(), "issue-creation-type-contract-"));
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, incidentScript), script.replaceAll("\r\n", "\n"));
  const stubs = `
    gh() {
      printf '%s\\n' "$@" >> trace
      if [[ "$1 $2" == "issue list" ]]; then printf '%s' "$SYNTHETIC_OPEN_ISSUE";
      elif [[ "$1" == api ]]; then printf '%s' "$SYNTHETIC_RETURNED_TYPE"; fi
    }
    node() { printf '%s' 'synthetic incident body'; }
    export -f gh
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
        ROOT_CAUSE_SIGNATURE: "synthetic",
        SYNTHETIC_RETURNED_TYPE: type?.is_enabled === true ? type.name : "",
        SYNTHETIC_OPEN_ISSUE: openIssue,
        ...env,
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
  // Keep the enclosing declaration, not just the POST token: its target,
  // payload, local argument arrays and module configuration are review input.
  const statements = tree.statements.filter(
    (node) => ts.isVariableStatement(node) || sites.some((site) => site.offset >= node.pos && site.offset < node.end),
  );
  return hash(JSON.stringify(statements.map((node) => node.getText(tree))));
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
  const creatorFiles = [...scriptCreators.map(([file]) => file), incidentScript];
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
      if (!scriptCall) continue;
      // No caller may normalize the command's error.
      expect(run, boundary).not.toMatch(/\|\|\s*(?:true|:|exit\s+0)|set\s+\+e/);
      // An incident step's close-only branch may return 0 before it files, so filing must be its last command.
      if (run.includes(incidentScript)) {
        const closes = path === closingStep[0] && step.name === closingStep[1];
        expect(run.trimEnd().split("\n").at(-1), boundary).toBe(
          closes
            ? `bash ./${incidentScript} resolve-all "Incident: Platform Deploy" "$close_comment"`
            : `bash ./${incidentScript} file "$title" "$body"`,
        );
      } else expect(run, boundary).not.toMatch(/exit\s+0/);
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
        loadCanonicalSliIssues: async () => new Map(),
        renderSliIssue: () => "synthetic body",
      },
      "{ client, repository, record }",
      source,
    );
    invoke = () =>
      fn({
        client: { json: request },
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
  it.each(incidentSteps)("executes typed %s::%s and rejects bad receipts", (path, name) => {
    for (const type of [
      { name: "Bug", is_enabled: true },
      null,
      { name: "Slice", is_enabled: true },
      { name: "Bug", is_enabled: false },
    ]) {
      const result = shellProbe(path, name, type);
      expect(result.trace).toContain("repos/synthetic/synthetic/issues\n");
      expect(result.trace).toContain("type=Bug\n");
      expect(result.trace).toContain("title=Incident: ");
      expect(result.trace).toContain("labels[]=kind:ops\n");
      expect(result.trace).toContain("labels[]=area:infrastructure\n");
      expect(result.trace).toContain(".type | select(.is_enabled == true) | .name\n");
      if (type?.name === "Bug" && type.is_enabled === true) expect(result.status, result.stderr).toBe(0);
      else {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("ISSUE_CREATION_TYPE_MISMATCH");
      }
    }
    const updated = shellProbe(path, name, null, { openIssue: "123" });
    expect(updated.status, updated.stderr).toBe(0);
    expect(updated.trace).toContain("issue\ncomment\n123\n");
    expect(updated.trace).not.toContain("type=Bug\n");
    const script = read(incidentScript).replace("-f type=Bug", "-f omitted=Bug");
    expect(
      shellProbe(path, name, { name: "Bug", is_enabled: true }, { script }).trace,
      "REMOVE_SHELL_TYPE mutant is red",
    ).not.toContain("type=Bug\n");
  });

  it("checks the repository out before every incident step that runs the script", () => {
    for (const [path, name] of [...incidentSteps, closingStep]) {
      const { steps } = Object.values(parse(read(path)).jobs).find((job) =>
        job.steps?.some((step) => step.name === name),
      );
      expect(steps[0].uses, `${path}::${name}`).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
      expect(steps[0].if, `${path}::${name}`).toBeUndefined();
    }
  });

  it("resolves the advisory incident only when one is open", () => {
    const [path, name] = incidentSteps.at(-1);
    const env = { ADVISORY_RESULT: "success" };
    const closed = shellProbe(path, name, null, { openIssue: "123", env });
    expect(closed.status, closed.stderr).toBe(0);
    expect(closed.trace).toContain("issue\nclose\n123\n");
    expect(closed.trace).toContain(`Advisory staging evidence recovered for ${"a".repeat(40)}: `);
    const absent = shellProbe(path, name, null, { env });
    expect(absent.status, absent.stderr).toBe(0);
    expect(absent.trace).not.toMatch(/issue\n(?:close|comment)\n|type=Bug/);
  });

  it.each([
    [],
    ["file"],
    ["file", "title"],
    ["file", "", "body"],
    ["resolve-all", "", "body"],
    ["resolve-all", "title"],
    ["close", "title", "body"],
  ])("refuses incident script arguments %j before reading GitHub", (...args) => {
    const result = spawnSync(
      bash,
      ["-c", `gh() { echo called; }; export -f gh; bash ./${incidentScript} "$@"`, "probe", ...args],
      { encoding: "utf8", env: { ...process.env, GITHUB_REPOSITORY: "synthetic/synthetic" } },
    );
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Usage: file-incident.sh");
  });

  it("closes every open deploy incident after a release, and no other issue", () => {
    const step = parse(read(closingStep[0])).jobs["close-resolved-deploy-incidents"].steps.find(
      ({ name }) => name === closingStep[1],
    );
    // The stand-in applies the script's own filter to the issues a title search could return.
    const stubs = `
      gh() {
        if [[ "$1 $2" == "issue list" ]]; then
          printf 'list %s\\n' "$*" >&2
          while [[ "$1" != --jq ]]; do shift; done
          printf '%s' "$SYNTHETIC_ISSUES" | jq -r "$2" | tr -d '\\r'
        else
          printf 'call %s\\n' "$*" >&2
          return "$SYNTHETIC_CLOSE_EXIT"
        fi
      }
      export -f gh
    `;
    const run = (issues, closeExit = 0) =>
      spawnSync(bash, ["-c", `${stubs}\n${step.run}`], {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_REPOSITORY: "synthetic/synthetic",
          RUN_URL: "https://synthetic.invalid/runs/1",
          RELEASE_COMMIT: "a".repeat(40),
          SYNTHETIC_ISSUES: JSON.stringify(issues),
          SYNTHETIC_CLOSE_EXIT: String(closeExit),
        },
      });
    const incidents = [
      { number: 1, title: "Incident: Platform Deploy unknown [c55a9ae95746]" },
      { number: 2, title: "Incident: Platform Deploy rollback failed for aaaaaaaaaaaa" },
    ];
    const others = [
      { number: 3, title: 'Explain "Incident: Platform Deploy unknown" better' },
      { number: 4, title: "Incident: Platform Deployment notes" },
      { number: 5, title: "Incident: Platform Deploy" },
    ];

    const closed = run([others[0], incidents[0], others[1], incidents[1], others[2]]);
    expect(closed.status, closed.stderr).toBe(0);
    expect(closed.stderr).toContain('--state open --search "Incident: Platform Deploy" in:title --limit 200');
    expect(closed.stderr.match(/^call .*/gm)).toEqual(
      incidents.map(
        ({ number }) =>
          `call issue close ${number} --repo synthetic/synthetic --comment Automated production deploy incident resolution.`,
      ),
    );
    expect(closed.stderr).toContain("- Resolving workflow run: https://synthetic.invalid/runs/1\n");
    expect(closed.stderr).toContain(`- Resolving release commit: ${"a".repeat(40)}\n`);

    const none = run(others);
    expect(none.status, none.stderr).toBe(0);
    expect(none.stderr).not.toContain("call ");
    const refused = run(incidents, 1);
    expect(refused.status).toBe(1);
    expect(refused.stderr.match(/^call /gm)).toHaveLength(1);
  });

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
    expect(count).toBe(43);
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
