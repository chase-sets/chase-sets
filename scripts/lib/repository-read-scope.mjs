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

// Change Scope treats Rust apart from a workspace's other files, so a scan of a place that holds some gets a new file of
// each kind.
function addedFiles(directory, tracked, extension) {
  const prefix = directory === "" || directory === "." ? "" : `${directory}/`;
  const holdsRust = tracked.some((file) => file.endsWith(".rs") && file.startsWith(prefix));
  const extensions = extension ? [extension] : holdsRust ? [".ts", ".rs"] : [".ts"];
  return extensions.map((added) => `${prefix}added-file${added}`);
}

/** What a Git listing, a Git search or a glob finds: the file it names, or a file added below its directory. */
function filesOfScan({ cwd, pathspecs }, tracked) {
  const included = pathspecs.filter((spec) => !/^:(?:[!^]|\([^)]*exclude)/.test(spec));
  return (included.length > 0 ? included : ["."]).flatMap((spec) => {
    const target = path.posix.join(cwd, spec.replace(/^:\([^)]*\)/, "")).replace(/\/$/, "");
    if (tracked.includes(target)) return [target];
    if (!/[*?[{]/.test(target)) return addedFiles(target, tracked);
    const directory = path.posix.dirname(`${/^[^*?[{]*/.exec(target)[0]}*`);
    return addedFiles(directory, tracked, /\.\w+$/.exec(target)?.[0]);
  });
}

/** The files a test read or imported, or a file added where it looked, for which Change Scope would not run the test. */
export function unselectedReads(
  { test, files, directories, scans, imports },
  { workspaces = listWorkspacePackages({ repoRoot }), tracked = trackedFiles() } = {},
) {
  const workspacePath = test.split("/").slice(0, 2).join("/");
  const workspace = workspaces.find(({ root, dirName }) => `${root}/${dirName}` === workspacePath);
  if (!workspace) return [];
  const isDbTest = /\.db\.test\./.test(test);
  const selected = (file) => {
    const scope = classifyChanges({ changedFiles: [file], workspaces });
    return scope.affectedWorkspaces.includes(workspace.name) && (!isDbTest || scope.dbTestsRequired);
  };
  if (selected("added-file.ts")) return [];

  const known = new Set(tracked);
  const candidates = new Set(imports.filter((file) => known.has(file)));
  for (const scan of scans) for (const file of filesOfScan(scan, tracked)) candidates.add(file);
  for (const directory of directories) {
    // A new workspace also changes pnpm-lock.yaml, which selects every workspace.
    if (workspaceRoots.includes(directory)) continue;
    if (directory === "" || tracked.some((file) => file.startsWith(`${directory}/`))) {
      for (const file of addedFiles(directory, tracked, ".ts")) candidates.add(file);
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
        "Import a repository script by its quoted relative path, so that Change Scope finds the import. Otherwise read " +
        "only this workspace and its dependencies, or add the test to scripts/repository-wide-tests.mjs. If it is slow " +
        "and reads a few named files, add those to foreignTestInputPatterns in scripts/change-scope.mjs instead.",
    );
    process.exitCode = 1;
  }
}
