import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const inventoryVersion = 2;
const defaultOutput = "scripts/workflow-inventory.json";
const workflowPattern = /\.ya?ml$/i;
const secretReferencePattern = /\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)\b/g;

function sortedUnique(values) {
  return [...new Set(values.filter(Boolean))].sort();
}
function walkYamlFiles(root, directory) {
  const absolute = join(root, directory);
  if (!existsSync(absolute)) return [];
  const files = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const path = join(absolute, entry.name);
    if (entry.isDirectory()) files.push(...walkYamlFiles(root, join(directory, entry.name)));
    else if (entry.isFile() && workflowPattern.test(entry.name)) files.push(path);
  }
  return files;
}
function scalar(value) {
  if (value === undefined || value === null) return null;
  if (["string", "number", "boolean"].includes(typeof value)) return value;
  return null;
}
function stringList(value) {
  if (Array.isArray(value))
    return sortedUnique(
      value
        .map(scalar)
        .filter((item) => item !== null)
        .map(String),
    );
  const item = scalar(value);
  return item === null ? [] : [String(item)];
}
function objectKeys(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).sort() : [];
}
function normalizedObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return scalar(value);
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, normalizedObject(value[key])]),
  );
}
function outputReferences(value, output = new Set()) {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\b(needs|steps)\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)/g))
      output.add(`${match[1]}.${match[2]}.outputs.${match[3]}`);
  } else if (Array.isArray(value)) {
    for (const item of value) outputReferences(item, output);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) outputReferences(item, output);
  }
  return output;
}
function collectSecretReferences(value, output = new Set()) {
  if (typeof value === "string") for (const match of value.matchAll(secretReferencePattern)) output.add(match[1]);
  else if (Array.isArray(value)) for (const item of value) collectSecretReferences(item, output);
  else if (value && typeof value === "object")
    for (const item of Object.values(value)) collectSecretReferences(item, output);
  return output;
}
function normalizeArtifactStep(step) {
  const uses = scalar(step?.uses);
  if (typeof uses !== "string" || !/(?:upload|download)-artifact@/.test(uses)) return null;
  const values = step.with && typeof step.with === "object" ? step.with : {};
  return {
    direction: uses.includes("upload-artifact@") ? "upload" : "download",
    action: uses.split("@")[0],
    name: scalar(values.name),
    path: scalar(values.path),
    ifNoFilesFound: scalar(values["if-no-files-found"]),
    runId: scalar(values["run-id"]),
  };
}
function normalizeStep(step) {
  if (!step || typeof step !== "object") return null;
  return {
    id: scalar(step.id),
    name: scalar(step.name),
    uses: scalar(step.uses),
    run: typeof step.run === "string",
    if: scalar(step.if),
    outputReferences: [...outputReferences(step)].sort(),
    artifact: normalizeArtifactStep(step),
  };
}
function normalizeJob(id, job) {
  const environment = job?.environment;
  return {
    id,
    name: scalar(job?.name),
    needs: stringList(job?.needs),
    if: scalar(job?.if),
    uses: scalar(job?.uses),
    runsOn: scalar(job?.["runs-on"]),
    timeoutMinutes: scalar(job?.["timeout-minutes"]),
    environment: typeof environment === "string" ? environment : scalar(environment?.name),
    permissions: normalizedObject(job?.permissions),
    strategyKeys: objectKeys(job?.strategy),
    outputs: normalizedObject(job?.outputs),
    steps: Array.isArray(job?.steps) ? job.steps.map(normalizeStep).filter(Boolean) : [],
    secretReferences: [...collectSecretReferences(job)].sort(),
  };
}
function normalizeWorkflow(root, path) {
  const file = relative(root, path).replaceAll("\\", "/");
  const document = parse(readFileSync(path, "utf8"), { merge: true, prettyErrors: false }) ?? {};
  const jobs = document.jobs && typeof document.jobs === "object" ? document.jobs : {};
  return {
    file,
    name: scalar(document.name),
    triggers: objectKeys(document.on),
    permissions: normalizedObject(document.permissions),
    concurrency: normalizedObject(document.concurrency),
    jobs: Object.keys(jobs)
      .sort()
      .map((id) => normalizeJob(id, jobs[id])),
    secretReferences: [...collectSecretReferences(document)].sort(),
  };
}
export function createWorkflowInventory({ root = process.cwd() } = {}) {
  const files = [...walkYamlFiles(root, ".github/workflows"), ...walkYamlFiles(root, ".github/actions")]
    .map((path) => resolve(path))
    .sort();
  return {
    schemaVersion: inventoryVersion,
    generatedFrom: ".github/workflows and .github/actions",
    workflows: files.map((path) => normalizeWorkflow(root, path)),
  };
}
export function writeWorkflowInventory({ root = process.cwd(), output = defaultOutput, check = false } = {}) {
  const target = resolve(root, output);
  const expected = `${JSON.stringify(createWorkflowInventory({ root }), null, 2)}\n`;
  if (check) {
    let current;
    try {
      current = JSON.parse(readFileSync(target, "utf8"));
    } catch {
      current = null;
    }
    if (!current || JSON.stringify(current) !== JSON.stringify(JSON.parse(expected)))
      throw new Error(`workflow inventory is stale: ${relative(root, target)}`);
    return false;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, expected);
  return true;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const output = process.argv.find((argument) => argument.startsWith("--out="))?.slice(6) ?? defaultOutput;
  try {
    writeWorkflowInventory({ output, check });
    process.stdout.write(check ? "Workflow inventory is current.\n" : "Workflow inventory written.\n");
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
