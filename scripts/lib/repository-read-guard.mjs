import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "vitest";
import { repositoryWideTests, repositoryWideTestsCoveredElsewhere } from "../repository-wide-tests.mjs";

// Fails a test file that reads repository files Change Scope does not run it for, unless repository-wide-tests.mjs
// lists it. Without that, a change to those files merges green and breaks main for everyone after it. DB tests are left
// out: they cannot run with the script tests.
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

function gitScan(command, args, options) {
  const words = Array.isArray(args) ? args.map(String) : String(command).split(/\s+/).slice(1);
  if (!/^git(?:\.exe)?$/.test(path.basename(String(command).split(/\s+/)[0]))) return null;
  if (!words.some((word) => word === "ls-files" || word === "grep")) return null;
  const cwd = relativeToRepository((Array.isArray(args) ? options : args)?.cwd ?? process.cwd());
  if (cwd === null) return null;
  const separator = words.indexOf("--");
  return { cwd, pathspecs: separator < 0 ? [] : words.slice(separator + 1) };
}

export function recordRepositoryReads() {
  const record = { files: new Set(), directories: new Set(), gitScans: [] };
  const installed = Object.hasOwn(fs, recordKey);
  Object.defineProperty(fs, recordKey, { value: record, configurable: true });
  if (installed) return record;

  const wrap = (object, name, note) => {
    const original = object[name];
    const recorded = function (...args) {
      note(fs[recordKey], args);
      return original.apply(this, args);
    };
    Object.defineProperties(recorded, Object.getOwnPropertyDescriptors(original));
    object[name] = recorded;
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
  for (const name of ["execFile", "execFileSync", "spawn", "spawnSync", "exec", "execSync"]) {
    wrap(childProcess, name, (current, args) => {
      const scan = gitScan(...args);
      if (scan) current.gitScans.push(scan);
    });
  }
  syncBuiltinESMExports();
  return record;
}

const testPath = relativeToRepository(expect.getState().testPath ?? "");
if (
  testPath &&
  !/\.db\.test\./.test(testPath) &&
  !testPath.startsWith("scripts/") &&
  !repositoryWideTests.includes(testPath) &&
  !repositoryWideTestsCoveredElsewhere.has(testPath)
) {
  const workspace = `${testPath.split("/").slice(0, 2).join("/")}/`;
  const record = recordRepositoryReads();
  afterAll(() => {
    const foreign = (entries) => [...entries].filter((entry) => !`${entry}/`.startsWith(workspace));
    const reads = {
      test: testPath,
      files: foreign(record.files),
      directories: foreign(record.directories),
      gitScans: record.gitScans,
    };
    if (reads.files.length + reads.directories.length + reads.gitScans.length === 0) return;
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
