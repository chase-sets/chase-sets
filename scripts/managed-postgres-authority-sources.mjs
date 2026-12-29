import { execFile } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { parseDocument } from "yaml";

export const AUTHORITY_ROOT = ".github/authority";
const WORKFLOW_ROOT = ".github/workflows";
const execFileAsync = promisify(execFile);
export const GRANT_PURPOSES = new Set([
  "alerting",
  "application-runtime",
  "credential-rotation",
  "delivery-board",
  "digitalocean-ops",
  "managed-postgres-boundary",
  "marketplace-ops",
  "release-evidence",
  "release-marker-publication",
  "restore-drill-fork-ca",
  "spaces-evidence",
  "terraform-infra",
  "test-credentials",
]);

// How findings and grants name each step of a job. Only a step with neither a name nor an action is named by its
// position, so inserting a step changes no other step's anchor unless it repeats that step's name or action.
export function stepAnchors(steps) {
  const taken = new Set();
  return steps.map((step, index) => {
    const name = typeof step?.name === "string" ? step.name.trim() : "";
    const base = typeof step?.uses === "string" ? `uses:${step.uses}` : name ? `name:${name}` : `step:${index + 1}`;
    let anchor = base;
    for (let copy = 2; taken.has(anchor); copy += 1) anchor = `${base}#${copy}`;
    taken.add(anchor);
    return anchor;
  });
}

// Every reviewed grant, read from the tracked .github/authority/<workflow>/<job>.json files, and what is wrong with them.
export async function readSecretGrants(repositoryRoot) {
  const root = resolve(repositoryRoot);
  const { byStem, byFoldedStem, errors } = await loadWorkflowInfo(root);
  const grants = [];
  let files;
  try {
    files = await trackedGrantFiles(root);
  } catch {
    return { grants, errors: [{ file: AUTHORITY_ROOT, reason: "tracked files cannot be listed" }] };
  }
  for (const file of files) {
    const refuse = (reason) => errors.push({ file, reason });
    const info = await statIfPresent(resolve(root, file));
    if (!info) continue;
    if (!info.isFile()) {
      refuse("must be a regular file");
      continue;
    }
    const parts = file.slice(`${AUTHORITY_ROOT}/`.length).split("/");
    if (parts.length !== 2) {
      refuse("must be named <workflow>/<job>.json");
      continue;
    }
    const workflow = byStem.get(parts[0]);
    if (!workflow) {
      refuse(byFoldedStem.has(parts[0].toLowerCase()) ? "workflow name differs in case" : "no such workflow");
      continue;
    }
    const jobId = basename(parts[1], ".json");
    if (!workflow.jobs.has(jobId)) {
      refuse("the workflow has no such job");
      continue;
    }
    const text = (await readFile(resolve(root, file), "utf8")).replaceAll("\r\n", "\n");
    let steps;
    try {
      steps = JSON.parse(text);
    } catch {
      refuse("is not valid JSON");
      continue;
    }
    if (!filled(steps) || !Object.values(steps).every(filled)) {
      refuse("must name at least one step, and at least one secret under each step");
      continue;
    }
    // JSON.parse keeps only the last of two equal names, so a repeated one would read as a grant and do nothing.
    if (text !== `${JSON.stringify(steps, null, 2)}\n`) {
      refuse("repeats a name or is not formatted");
      continue;
    }
    for (const [stepAnchor, secrets] of Object.entries(steps)) {
      for (const [secretName, purpose] of Object.entries(secrets)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretName)) refuse("has an invalid secret name");
        else if (!GRANT_PURPOSES.has(purpose)) refuse("has an unknown purpose");
        else grants.push({ file: workflow.file, jobId, stepAnchor, secretName, purpose });
      }
    }
  }
  return { grants, errors };
}

// Git keeps the indexed spelling on case-insensitive filesystems, so a case-only rename could otherwise evade the
// owner-case check. Tracked paths are matched to their actual directory entries; untracked files are ignored.
async function trackedGrantFiles(root) {
  const { stdout } = await execFileAsync("git", ["-C", root, "ls-files", "-z", "--", `${AUTHORITY_ROOT}/`], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const actualByFoldedPath = new Map();
  for (const absolute of await listFiles(resolve(root, AUTHORITY_ROOT))) {
    const actual = toRepoPath(root, absolute);
    const folded = actual.toLowerCase();
    actualByFoldedPath.set(folded, [...(actualByFoldedPath.get(folded) ?? []), actual]);
  }
  return [...new Set(stdout.split("\0").filter((file) => file.endsWith(".json")))]
    .map((file) => {
      const candidates = actualByFoldedPath.get(file.toLowerCase()) ?? [];
      return candidates.length === 1 ? candidates[0] : file;
    })
    .sort();
}

async function loadWorkflowInfo(root) {
  const errors = [];
  const byStem = new Map();
  const byFoldedStem = new Map();
  for (const absolute of await listFiles(resolve(root, WORKFLOW_ROOT))) {
    const file = toRepoPath(root, absolute);
    if (![".yml", ".yaml"].includes(extname(file))) continue;
    const stem = basename(file, extname(file));
    let value;
    try {
      const document = parseDocument(await readFile(absolute, "utf8"), { prettyErrors: false, uniqueKeys: true });
      if (document.errors.length > 0) throw new Error("yaml");
      value = document.toJS({ maxAliasCount: 100 });
    } catch {
      errors.push({ file, reason: "workflow cannot be parsed" });
      continue;
    }
    const folded = stem.toLowerCase();
    if (byFoldedStem.has(folded)) errors.push({ file, reason: `shares its name with ${byFoldedStem.get(folded)}` });
    byStem.set(stem, { file, jobs: new Set(Object.keys(value?.jobs ?? {})) });
    byFoldedStem.set(folded, file);
  }
  return { byStem, byFoldedStem, errors };
}

function filled(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0;
}

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function listFiles(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

function toRepoPath(root, path) {
  return relative(root, path).split("\\").join("/");
}
