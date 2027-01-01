import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "vitest";
import { repositoryWideTests, repositoryWideTestsCoveredElsewhere } from "../repository-wide-tests.mjs";

// Fails a test file that reads repository files Change Scope does not run it for, unless repository-wide-tests.mjs
// lists it. Without that, a change to those files merges green and breaks main for everyone after it. A DB test cannot
// run with the script tests, so only the repository scripts it imports count.
// Vitest's VM pools copy a built-in module's named exports when a file first imports it, so import none of these here.
const childProcess = process.getBuiltinModule("node:child_process");
const fs = process.getBuiltinModule("node:fs");
const fsp = process.getBuiltinModule("node:fs/promises");
const { spawnSync: realSpawnSync } = childProcess;
// A browser test environment replaces URL, so the paths below use none of its objects.
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const scopeCommand = path.join(here, "repository-read-scope.mjs");
// The record sits on the shared fs module, so a second file in the same worker replaces it instead of wrapping twice.
const recordKey = Symbol.for("chase-sets.repository-reads");
const promisified = Symbol.for("nodejs.util.promisify.custom");

function relativeToRepository(target) {
  const url = target?.href;
  if (typeof target !== "string" && typeof url !== "string" && !Buffer.isBuffer(target)) return null;
  let absolute;
  try {
    absolute = path.resolve(url ? fileURLToPath(url) : String(target));
  } catch {
    return null;
  }
  const relative = path.relative(repoRoot, absolute).replaceAll("\\", "/");
  if (/^\.\.(?:\/|$)/.test(relative) || path.isAbsolute(relative)) return null;
  return /(?:^|\/)(?:node_modules|\.git)(?:\/|$)/.test(relative) ? null : relative;
}

// Vitest keeps every module a test file loads, with those its imports load. This throws if Vitest stops doing so. A
// script that a test starts as a process of its own is not in it.
function loadedScripts() {
  return [...globalThis.__vitest_worker__.evaluatedModules.idToModuleMap.keys()]
    .map((id) => relativeToRepository(id.replace(/\?.*$/, "")))
    .filter((file) => file?.startsWith("scripts/"));
}

const isRust = (file) => /(?:\.rs|(?:^|\/)Cargo\.(?:toml|lock))$/.test(file);

function gitScan(command, args, options) {
  const words = Array.isArray(args) ? args.map(String) : String(command).split(/\s+/).slice(1);
  if (!/^git(?:\.exe)?$/.test(path.basename(String(command).split(/\s+/)[0]))) return null;
  if (!words.some((word) => word === "ls-files" || word === "grep")) return null;
  const cwd = relativeToRepository((Array.isArray(args) ? options : args)?.cwd ?? process.cwd());
  if (cwd === null) return null;
  const separator = words.indexOf("--");
  if (separator >= 0) return { cwd, pathspecs: words.slice(separator + 1) };
  const listing = words.indexOf("ls-files");
  return { cwd, pathspecs: listing < 0 ? [] : words.slice(listing + 1).filter((word) => !word.startsWith("-")) };
}

function globScan(patterns, options) {
  const base = options?.cwd?.href ? fileURLToPath(options.cwd.href) : (options?.cwd ?? process.cwd());
  const pathspecs = [patterns]
    .flat()
    .map((pattern) => relativeToRepository(path.resolve(base, String(pattern))))
    .filter((pattern) => pattern !== null);
  return pathspecs.length > 0 ? { cwd: "", pathspecs } : null;
}

export function recordRepositoryReads() {
  const record = { files: new Set(), directories: new Set(), scans: [] };
  const installed = Object.hasOwn(fs, recordKey);
  Object.defineProperty(fs, recordKey, { value: record, configurable: true });
  if (installed) return record;

  const wrap = (object, name, note) => {
    const original = object[name];
    const recording = (target) =>
      function (...args) {
        note(fs[recordKey], args);
        return target.apply(this, args);
      };
    const properties = Object.getOwnPropertyDescriptors(original);
    if (properties[promisified]) properties[promisified].value = recording(original[promisified]);
    object[name] = Object.defineProperties(recording(original), properties);
  };
  const notePath = (kind) => (current, args) => {
    const relative = relativeToRepository(args[0]);
    if (relative !== null) current[kind].add(relative);
  };
  for (const name of ["readFile", "readFileSync", "open", "openSync", "createReadStream"]) {
    wrap(fs, name, notePath("files"));
  }
  for (const name of ["readFile", "open"]) wrap(fsp, name, notePath("files"));
  for (const name of ["readdir", "readdirSync", "opendir", "opendirSync"]) wrap(fs, name, notePath("directories"));
  for (const name of ["readdir", "opendir"]) wrap(fsp, name, notePath("directories"));
  const noteScan = (read) => (current, args) => {
    const scan = read(...args);
    if (scan) current.scans.push(scan);
  };
  for (const name of ["glob", "globSync"]) wrap(fs, name, noteScan(globScan));
  wrap(fsp, "glob", noteScan(globScan));
  for (const name of ["execFile", "execFileSync", "spawn", "spawnSync", "exec", "execSync"]) {
    wrap(childProcess, name, noteScan(gitScan));
  }
  syncBuiltinESMExports();
  return record;
}

const testPath = relativeToRepository(expect.getState().testPath ?? "");
if (!testPath) throw new Error("The repository read guard cannot tell which test file it runs for.");
if (
  !testPath.startsWith("scripts/") &&
  !repositoryWideTests.includes(testPath) &&
  !repositoryWideTestsCoveredElsewhere.has(testPath)
) {
  const workspace = `${testPath.split("/").slice(0, 2).join("/")}/`;
  const isDbTest = /\.db\.test\./.test(testPath);
  const record = isDbTest ? { files: [], directories: [], scans: [] } : recordRepositoryReads();
  // The setup files themselves. A change to one runs every workspace.
  const loadedBefore = new Set(loadedScripts());
  afterAll(() => {
    // Change Scope runs a workspace's tests for every file of its own except Rust. A listing of its own directories does
    // not count: most walk past Rust folders to TypeScript, and a test that wants the Rust also reads it.
    const isOwn = (entry) => `${entry}/`.startsWith(workspace);
    const reads = {
      test: testPath,
      files: [...record.files].filter((file) => !isOwn(file) || isRust(file)),
      directories: [...record.directories].filter((entry) => !isOwn(entry)),
      scans: record.scans,
      imports: loadedScripts().filter((file) => !loadedBefore.has(file)),
    };
    if (reads.files.length + reads.directories.length + reads.scans.length + reads.imports.length === 0) return;
    // A process of its own, because the test may have replaced the modules this needs.
    const result = realSpawnSync(process.execPath, [scopeCommand], {
      input: JSON.stringify(reads),
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, NODE_OPTIONS: "" },
    });
    if (result.status !== 0) throw new Error(result.stderr || String(result.error));
  });
}
