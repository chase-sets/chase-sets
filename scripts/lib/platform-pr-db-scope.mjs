import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";

export const platformPrWorkflow = ".github/workflows/platform-pr.yml";
export const setupPnpmAction = ".github/actions/setup-pnpm-workspace/action.yml";
const setupPnpmUse = "./.github/actions/setup-pnpm-workspace";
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

function validSteps(steps) {
  return Array.isArray(steps) && steps.length > 0 && steps.every((step) => step instanceof Map);
}

function setupActionIsIsolated(source, yaml) {
  const action = workflowDocument(source, yaml);
  const runs = action instanceof Map ? action.get("runs") : null;
  const steps = runs instanceof Map ? runs.get("steps") : null;
  return (
    validSteps(steps) &&
    runs.get("using") === "composite" &&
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

function dbDependsOnChangedJob(jobs, changedJobs, readSetupAction, yaml) {
  const stack = ["db-tests"];
  const visited = new Set();
  while (stack.length) {
    const name = stack.pop();
    if (changedJobs.has(name)) return true;
    if (visited.has(name)) continue;
    visited.add(name);
    const job = jobs.get(name);
    // Reusable jobs have their own dependency graph. Do not infer it here.
    if (!(job instanceof Map) || job.has("uses")) return true;
    const steps = job.get("steps");
    if (!validSteps(steps)) return true;
    for (const step of steps) {
      if (!step.has("uses")) continue;
      const uses = step.get("uses");
      if (isExternalAction(uses)) continue;
      if (uses !== setupPnpmUse || !setupActionIsIsolated(readSetupAction?.(), yaml)) return true;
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

export function platformPrChangeDoesNotAffectDb(before, after, { readSetupAction } = {}) {
  try {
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
    return changedJobs.size > 0 && !dbDependsOnChangedJob(headJobs, changedJobs, readSetupAction, yaml);
  } catch {
    return false;
  }
}
