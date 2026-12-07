import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";

export const platformPrWorkflow = ".github/workflows/platform-pr.yml";
export const setupPnpmAction = ".github/actions/setup-pnpm-workspace/action.yml";
const authorityManifest = "scripts/managed-postgres-authority-manifest.json";
const previewCleanupWorkflows = new Set([
  ".github/workflows/platform-preview-cleanup-worker.yml",
  ".github/workflows/platform-preview-cleanup.yml",
]);
const setupPnpmUse = "./.github/actions/setup-pnpm-workspace";
// This exemption knows only these workflow-lint/preview-maintenance companions.
// Unclassified paths, including runtime helpers and workspace manifests, retain DB coverage.
const isolatedCompanions = new Set([
  platformPrWorkflow,
  ".github/authority/platform-preview-cleanup-worker/destroy-preview.json",
  ".github/authority/platform-preview-cleanup/destroy-preview.json",
  ".github/authority/platform-preview-cleanup/discover-preview-cleanup.json",
  ...previewCleanupWorkflows,
  "docs/runbooks/doks-platform-operations.md",
  "scripts/build-ci-actionlint-queue.sh",
  "scripts/check-github-actions-runtime.mjs",
  "scripts/check-github-actions-runtime.test.mjs",
  "scripts/check-structure/issue-creation-type-contract.test.mjs",
  "scripts/ci-image-sources.test.mjs",
  "scripts/digitalocean-platform-config.test.mjs",
  "scripts/digitalocean-preview-cleanup-sweep.mjs",
  "scripts/digitalocean-preview-cleanup-sweep.test.mjs",
  "scripts/lib/preview-cleanup-pr.mjs",
  authorityManifest,
  "scripts/managed-postgres-authority-sources.test.mjs",
  "scripts/platform-preview-cleanup-batching.test.mjs",
  "scripts/platform-preview-cleanup-namespace-guard.test.mjs",
  "scripts/release-qualification-scope.mjs",
  "scripts/release-qualification-scope.test.mjs",
  "scripts/report-scheduled-workflow-alert.test.mjs",
  "scripts/workflow-provider-credentials.test.mjs",
]);

export const hasOnlyIsolatedCompanions = (files) => files.every((file) => isolatedCompanions.has(file));
const comparableFields = new Map([
  ["static-source", ["steps"]],
  ["workflow-lint", ["steps"]],
  ["preview-deploy-smoke", ["steps"]],
]);
const previewMutationLock = new Map([
  [
    "group",
    "${{ github.event.pull_request.number && format('platform-preview-pr-{0}', github.event.pull_request.number) || format('platform-preview-run-{0}', github.run_id) }}",
  ],
  ["cancel-in-progress", false],
  ["queue", "max"],
]);
const require = createRequire(import.meta.url);

function workflowDocument(source, yaml) {
  const document = yaml.parseDocument(source, { strict: true, uniqueKeys: true, version: "1.2" });
  if (document.errors.length || document.warnings.length || document.directives.yaml.version !== "1.2") {
    return null;
  }
  let supported = true;
  yaml.visit(document, {
    Alias: () => {
      supported = false;
    },
    Node: (_, node) => {
      if (node.anchor || node.tag) supported = false;
    },
    Pair: (_, { key }) => {
      if (!yaml.isScalar(key) || typeof key.value !== "string" || key.value === "<<") supported = false;
    },
  });
  return supported ? document.toJS({ mapAsMap: true, maxAliasCount: 0 }) : null;
}

function includesChangedPath(value, changedPaths) {
  if (typeof value === "string") return changedPaths.some((file) => value.includes(file.split("/").at(-1)));
  if (Array.isArray(value)) return value.some((entry) => includesChangedPath(entry, changedPaths));
  if (value instanceof Map) return [...value.values()].some((entry) => includesChangedPath(entry, changedPaths));
  return false;
}

function validSteps(steps) {
  return Array.isArray(steps) && steps.length > 0 && steps.every((step) => step instanceof Map);
}

function setupActionIsIsolated(source, yaml, changedPaths) {
  const action = workflowDocument(source, yaml);
  const runs = action instanceof Map ? action.get("runs") : null;
  const steps = runs instanceof Map ? runs.get("steps") : null;
  return (
    validSteps(steps) &&
    runs.get("using") === "composite" &&
    !includesChangedPath(action, changedPaths) &&
    steps.every((step) => !step.has("uses") || isExternalAction(step.get("uses")))
  );
}

function isExternalAction(uses) {
  return (
    typeof uses === "string" &&
    /^(?:docker:\/\/|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+[^@]*@)/.test(uses) &&
    !uses.startsWith("./")
  );
}

function dbDependsOnChangedJob(jobs, changedJobs, changedPaths, readSetupAction, yaml) {
  const stack = ["db-tests"];
  const visited = new Set();
  while (stack.length) {
    const name = stack.pop();
    if (changedJobs.has(name)) return true;
    if (visited.has(name)) continue;
    visited.add(name);
    const job = jobs.get(name);
    // Reusable jobs have their own dependency graph. Do not infer it here.
    if (!(job instanceof Map) || job.has("uses") || includesChangedPath(job, changedPaths)) return true;
    const steps = job.get("steps");
    if (!validSteps(steps)) return true;
    for (const step of steps) {
      if (!step.has("uses")) continue;
      const uses = step.get("uses");
      if (isExternalAction(uses)) continue;
      if (uses !== setupPnpmUse || !setupActionIsIsolated(readSetupAction?.(), yaml, changedPaths)) return true;
    }
    if (!job.has("needs")) continue;
    const needs = job.get("needs");
    const dependencies = typeof needs === "string" ? [needs] : needs;
    if (!Array.isArray(dependencies) || dependencies.some((dependency) => typeof dependency !== "string")) {
      return true;
    }
    stack.push(...dependencies);
  }
  return false;
}

function isIsolatedJobChange(name, before, after) {
  const fields = comparableFields.get(name);
  if (!fields || !validSteps(before.get("steps")) || !validSteps(after.get("steps"))) return false;
  const base = new Map(before);
  const head = new Map(after);
  for (const field of fields) {
    base.delete(field);
    head.delete(field);
  }
  if (
    name === "workflow-lint" &&
    !base.has("permissions") &&
    isDeepStrictEqual(head.get("permissions"), new Map([["contents", "read"]]))
  ) {
    head.delete("permissions");
  }
  if (
    name === "preview-deploy-smoke" &&
    !base.has("concurrency") &&
    isDeepStrictEqual(head.get("concurrency"), previewMutationLock)
  ) {
    head.delete("concurrency");
  }
  return isDeepStrictEqual(base, head);
}

function nonPreviewAuthority(source) {
  const manifest = JSON.parse(source);
  if (!Array.isArray(manifest.grants) || manifest.grants.some((grant) => typeof grant?.file !== "string")) {
    throw new Error("Invalid managed Postgres authority manifest");
  }
  return { ...manifest, grants: manifest.grants.filter((grant) => !previewCleanupWorkflows.has(grant.file)) };
}

export function platformPrChangeDoesNotAffectDb(before, after, { changedFiles = [], readSetupAction, readBlobs } = {}) {
  try {
    if (changedFiles.includes(authorityManifest)) {
      const [before, after] = readBlobs(authorityManifest);
      if (!isDeepStrictEqual(nonPreviewAuthority(before), nonPreviewAuthority(after))) return false;
    }
    const yaml = require("yaml");
    const base = workflowDocument(before, yaml);
    const head = workflowDocument(after, yaml);
    if (!(base instanceof Map) || !(head instanceof Map)) return false;
    const baseJobs = base.get("jobs");
    const headJobs = head.get("jobs");
    if (!(baseJobs instanceof Map) || !(headJobs instanceof Map) || baseJobs.size !== headJobs.size) return false;
    base.delete("jobs");
    head.delete("jobs");
    if (!isDeepStrictEqual(base, head)) return false;
    const changedJobs = new Set();
    for (const [name, baseJob] of baseJobs) {
      const headJob = headJobs.get(name);
      if (!(baseJob instanceof Map) || !(headJob instanceof Map)) return false;
      if (isDeepStrictEqual(baseJob, headJob)) continue;
      if (!isIsolatedJobChange(name, baseJob, headJob)) return false;
      changedJobs.add(name);
    }
    const changedCompanions = changedFiles.filter((file) => file !== platformPrWorkflow);
    return (
      changedJobs.size > 0 && !dbDependsOnChangedJob(headJobs, changedJobs, changedCompanions, readSetupAction, yaml)
    );
  } catch {
    return false;
  }
}
