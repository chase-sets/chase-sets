import { execFileSync } from "node:child_process";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { classifyChanges } from "../change-scope.mjs";
import { GIT_LISTING_MAX_BUFFER } from "./git-listing.mjs";
import { listWorkspacePackages, repoRoot, workspaceRoots } from "./repo.mjs";

function trackedFiles() {
  return execFileSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split("\0")
    .filter(Boolean);
}

function scansOnly(workspacePath, { cwd, pathspecs }) {
  const prefix = `${workspacePath}/`;
  if (`${cwd}/`.startsWith(prefix)) return true;
  const included = pathspecs.filter((spec) => !/^:(?:[!^]|\([^)]*exclude)/.test(spec));
  return (
    included.length > 0 &&
    included.every((spec) => `${path.posix.join(cwd, spec.replace(/^:\([^)]*\)/, ""))}/`.startsWith(prefix))
  );
}

/** The files a test read, or a file added where it looked, for which Change Scope would not run the test. */
export function unselectedReads(
  { test, files, directories, gitScans },
  { workspaces = listWorkspacePackages({ repoRoot }), tracked = trackedFiles() } = {},
) {
  const workspacePath = test.split("/").slice(0, 2).join("/");
  const workspace = workspaces.find(({ root, dirName }) => `${root}/${dirName}` === workspacePath);
  if (!workspace) return [];
  const selected = (file) =>
    classifyChanges({ changedFiles: [file], workspaces }).affectedWorkspaces.includes(workspace.name);
  const anyFile = "added-file.ts";
  if (selected(anyFile)) return [];

  const known = new Set(tracked);
  const candidates = new Set();
  if (gitScans.some((scan) => !scansOnly(workspacePath, scan))) candidates.add(anyFile);
  for (const directory of directories) {
    // A new workspace also changes pnpm-lock.yaml, which selects every workspace.
    if (workspaceRoots.includes(directory)) continue;
    if (directory === "" || tracked.some((file) => file.startsWith(`${directory}/`))) {
      candidates.add(path.posix.join(directory, anyFile));
    }
  }
  for (const file of files) {
    // Package manifests are read to resolve modules. The typecheck and check:package-export-targets cover them.
    if (known.has(file) && path.posix.basename(file) !== "package.json") candidates.add(file);
  }
  const unselected = [];
  for (const file of candidates) {
    if (!selected(file)) unselected.push(file);
    if (unselected.length === 5) break;
  }
  return unselected;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reads = JSON.parse(await text(process.stdin));
  const unselected = unselectedReads(reads);
  if (unselected.length > 0) {
    console.error(
      `${reads.test} depends on files that Change Scope does not run it for, so a change to them could break main ` +
        `unseen:\n${unselected.map((file) => `  ${file}`).join("\n")}\n` +
        "Read only this workspace and its dependencies, or add the test to scripts/repository-wide-tests.mjs. If it is slow " +
        "and reads a few named files, add those to foreignTestInputPatterns in scripts/change-scope.mjs instead.",
    );
    process.exitCode = 1;
  }
}
