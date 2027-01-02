// Selects the native (Rust) crates under bounded-contexts/ and infrastructure/, and the platform
// API's and worker's native hosts, whose cargo tests a change can affect. Most of them pin a TypeScript incumbent
// in their own unit tests (include_str! of the incumbent's projection.ts, contracts and fixtures), so
// a change to that incumbent must run the crate's tests even though no Rust changed.
//
// A crate's tests read its own files and every file its Rust sources include (include_str!,
// include_bytes!, include! and #[path]). They also compile the library code of every crate in its
// Cargo path-dependency closure, with what that code includes; a dependency's tests, examples,
// benches and Markdown do not reach them. Cargo reads only one lock file for a crate, its own or its
// workspace's, so a changed lock file selects the crates that use it and whose locked packages moved.
// A change to a workspace's manifest selects its members, unless it only lists others. Paths built with
// concat! from a macro argument become a wildcard, so the selection stays conservative. When the
// changed files are unknown, every crate is selected; when only the workflow that runs the tests
// changed, one small crate exercises it.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseCargoToml, TomlError } from "../check-structure/cargo-toml.mjs";

const rootDir = fileURLToPath(new URL("../../", import.meta.url));

const crateRoots = ["bounded-contexts", "infrastructure"];
// The image build compiles both native hosts without running their tests. The Corten pilot is tested by
// a job of its own.
const hostCrates = ["deployables/platform-api/native", "deployables/platform-worker/native"];
const skippedDirectories = new Set(["node_modules", "target", "dist", "coverage"]);

export const nativeCrateScopeSelector = "scripts/lib/native-crate-test-scope.mjs";
export const nativeCrateTestsWorkflow = ".github/workflows/platform-pr.yml";

function toPosix(file) {
  return file.split(path.sep).join("/");
}

// The manifests of the crates to test, and those of workspaces that describe no crate themselves.
function findManifests(root) {
  const found = [];
  const workspaces = [];
  const add = (file) => {
    const isCrate = /^\[package\]/m.test(readFileSync(path.join(root, ...file.split("/")), "utf8"));
    (isCrate ? found : workspaces).push(file);
  };
  const walk = (relative) => {
    for (const entry of readdirSync(path.join(root, ...relative.split("/")), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || skippedDirectories.has(entry.name)) continue;
      const child = relative + "/" + entry.name;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && entry.name === "Cargo.toml") add(child);
    }
  };
  if (existsSync(path.join(root, "Cargo.toml"))) add("Cargo.toml");
  for (const crateRoot of crateRoots) walk(crateRoot);
  for (const host of hostCrates) {
    if (existsSync(path.join(root, ...host.split("/"), "Cargo.toml"))) found.push(host + "/Cargo.toml");
  }
  return { crates: found.sort(), workspaces };
}

function cargoMetadata(cargo, manifestPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      cargo,
      ["metadata", "--no-deps", "--offline", "--format-version", "1", "--manifest-path", manifestPath],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      if (status !== 0) {
        reject(new Error("cargo metadata failed for " + manifestPath + ": " + Buffer.concat(stderr).toString().trim()));
        return;
      }
      resolve(JSON.parse(Buffer.concat(stdout).toString()));
    });
  });
}

async function mapLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function relativeInside(root, absolute, what) {
  const relative = path.relative(root, absolute);
  if (relative === "" || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error(what + " resolves outside the repository (" + absolute + ").");
  }
  return toPosix(relative);
}

// Reads one Rust string literal (plain or raw) at index; returns its value and the index after it.
function readStringLiteral(source, index) {
  const raw = /^r(#*)"/.exec(source.slice(index, index + 16));
  if (raw) {
    const close = '"' + raw[1];
    const start = index + raw[0].length;
    const end = source.indexOf(close, start);
    if (end < 0) return undefined;
    return { value: source.slice(start, end), end: end + close.length };
  }
  if (source[index] !== '"') return undefined;
  let value = "";
  for (let i = index + 1; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      value += source[i + 1];
      i++;
    } else if (char === '"') {
      return { value, end: i + 1 };
    } else {
      value += char;
    }
  }
  return undefined;
}

function skipSpace(source, index) {
  while (index < source.length && /\s/.test(source[index])) index++;
  return index;
}

// Skips one balanced token tree, stopping before a top-level comma or closing delimiter.
function skipArgument(source, index) {
  let depth = 0;
  while (index < source.length) {
    const literal = readStringLiteral(source, index);
    if (literal) {
      index = literal.end;
      continue;
    }
    const char = source[index];
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) {
      if (depth === 0) return index;
      depth--;
    } else if (char === "," && depth === 0) return index;
    index++;
  }
  return index;
}

// The path a macro argument names, with "*" for any part that is not a literal.
function readPathArgument(source, index) {
  index = skipSpace(source, index);
  const literal = readStringLiteral(source, index);
  if (literal) return literal.value;
  const concat = /^concat!\s*\(/.exec(source.slice(index));
  if (!concat) return "*";
  index += concat[0].length;
  let pattern = "";
  for (;;) {
    index = skipSpace(source, index);
    if (index >= source.length || source[index] === ")") return pattern;
    const part = readStringLiteral(source, index);
    let end;
    if (part && [",", ")"].includes(source[skipSpace(source, part.end)])) {
      pattern += part.value;
      end = skipSpace(source, part.end);
    } else {
      pattern += "*";
      end = skipArgument(source, index);
    }
    if (end >= source.length) return pattern;
    index = source[end] === "," ? end + 1 : end;
  }
}

// Every file path (relative to the source file, "*" for a non-literal part) a Rust source reads at compile time.
export function rustSourceInputs(source) {
  const paths = [];
  const macro = /\binclude(?:_str|_bytes)?!\s*\(/g;
  for (let match = macro.exec(source); match; match = macro.exec(source)) {
    paths.push(readPathArgument(source, match.index + match[0].length));
  }
  const attribute = /#\[\s*path\s*=\s*/g;
  for (let match = attribute.exec(source); match; match = attribute.exec(source)) {
    const literal = readStringLiteral(source, match.index + match[0].length);
    if (literal) paths.push(literal.value);
  }
  return paths;
}

// Files a crate's own tests read but its dependents never compile, relative to the crate directory.
export function testOnlyCrateFile(relative) {
  const name = path.posix.basename(relative);
  return (
    /^(?:tests|examples|benches)\//.test(relative) ||
    name === "tests.rs" ||
    /_tests?\.rs$/.test(name) ||
    name.endsWith(".md")
  );
}

// The crate's own files, leaving out nested crates, which own theirs.
function crateFiles(root, directory, crateDirectories) {
  const found = [];
  const walk = (relative) => {
    for (const entry of readdirSync(path.join(root, ...relative.split("/")), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || skippedDirectories.has(entry.name)) continue;
      const child = relative + "/" + entry.name;
      if (entry.isDirectory()) {
        if (!crateDirectories.has(child)) walk(child);
      } else if (entry.isFile() && entry.name.endsWith(".rs")) found.push(child);
    }
  };
  walk(directory);
  return found;
}

function patternMatcher(pattern) {
  if (!pattern.includes("*")) return (file) => file === pattern;
  const expression = new RegExp(
    "^" +
      pattern
        .split("*")
        .map((part) => part.replace(/[.+?^$()|[\]{}\\]/g, "\\$&"))
        .join(".*") +
      "$",
  );
  return (file) => expression.test(file);
}

// Resolves a source-relative input against the repository; a pattern that is not anchored in the
// repository (a wildcard before any directory) matches every file.
function resolveInput(sourceFile, input) {
  if (input.startsWith("*")) return "*";
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(sourceFile), input));
  if (resolved.startsWith("../") || resolved === ".." || path.posix.isAbsolute(resolved)) {
    throw new Error(sourceFile + " includes " + input + ", which resolves outside the repository.");
  }
  return resolved;
}

function sorted(values) {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// Every native crate with what its tests read: its own directory and includes (all of them), and its
// path-dependency closure's directories and library includes.
export async function nativeCrateInputs(root = rootDir, { cargo = "cargo", concurrency = 8 } = {}) {
  const repository = realpathSync(root);
  const manifests = findManifests(repository);
  const tested = manifests.crates.map((manifest) => path.posix.dirname(manifest));
  const crateDirectories = new Set(tested);
  const crates = new Map();
  // cargo answers for a whole workspace at once, so each one is asked only once.
  const described = new Map();
  const canonicalOf = (manifest) => realpathSync(path.join(repository, ...manifest.split("/")));
  const describe = async (canonical) => {
    const metadata = await cargoMetadata(cargo, canonical);
    const workspace = path.join(realpathSync(metadata.workspace_root), "Cargo.toml");
    for (const pkg of metadata.packages) described.set(realpathSync(pkg.manifest_path), { pkg, workspace });
  };
  for (const manifest of manifests.workspaces) await describe(canonicalOf(manifest));
  const readCrate = async (dir) => {
    const canonical = canonicalOf(dir + "/Cargo.toml");
    if (!described.has(canonical)) await describe(canonical);
    if (!described.has(canonical)) throw new Error("cargo metadata did not describe " + dir + ".");
    const { pkg, workspace } = described.get(canonical);
    for (const target of pkg.targets) {
      const source = relativeInside(repository, realpathSync(target.src_path), dir + "'s target " + target.name);
      if (!source.startsWith(dir + "/")) {
        throw new Error(dir + "'s target " + target.name + " is outside its crate directory (" + source + ").");
      }
    }
    const dependencies = pkg.dependencies
      .filter((dependency) => dependency.path !== undefined)
      .map((dependency) =>
        relativeInside(repository, realpathSync(dependency.path), dir + "'s path dependency " + dependency.name),
      );
    const inputs = new Set();
    const libraryInputs = new Set();
    for (const file of crateFiles(repository, dir, crateDirectories)) {
      const text = readFileSync(path.join(repository, ...file.split("/")), "utf8");
      const testOnly = testOnlyCrateFile(file.slice(dir.length + 1));
      for (const input of rustSourceInputs(text)) {
        const resolved = resolveInput(file, input);
        inputs.add(resolved);
        // A file inside the crate reaches dependents through the crate's own directory, test files aside.
        if (!testOnly && !resolved.startsWith(dir + "/")) libraryInputs.add(resolved);
      }
    }
    const workspaceManifest = relativeInside(repository, workspace, dir + "'s workspace");
    const locked = { name: pkg.name, file: workspaceManifest.replace(/toml$/, "lock") };
    if (workspace !== canonical) {
      // A crate outside the workspace reads the workspace's manifest only for what this crate inherits from it.
      if (/\bworkspace\s*=\s*true\b/.test(readFileSync(canonical, "utf8"))) libraryInputs.add(workspaceManifest);
    }
    crates.set(dir, { dependencies, inputs, libraryInputs, locked, workspaceManifest });
  };
  // A path dependency may be a crate that is tested elsewhere. It is read too, but never selected.
  let unread = tested;
  while (unread.length > 0) {
    await mapLimited(unread, concurrency, readCrate);
    const named = new Set(unread.flatMap((dir) => crates.get(dir).dependencies));
    unread = [...named].filter((dir) => !crates.has(dir));
  }

  return sorted(tested).map((dir) => {
    const closure = new Set();
    const pending = [...crates.get(dir).dependencies];
    while (pending.length > 0) {
      const next = pending.pop();
      if (next === dir || closure.has(next)) continue;
      closure.add(next);
      pending.push(...crates.get(next).dependencies);
    }
    const libraryInputs = new Set();
    for (const member of closure) for (const input of crates.get(member).libraryInputs) libraryInputs.add(input);
    return {
      crate: dir,
      inputs: sorted(crates.get(dir).inputs),
      dependencies: sorted(closure),
      dependencyInputs: sorted(libraryInputs),
      locked: crates.get(dir).locked,
      workspaceManifest: crates.get(dir).workspaceManifest,
    };
  });
}

// The innermost crate directory holding a file, or undefined.
function owningCrate(crateDirectories, file) {
  let owner;
  for (const directory of crateDirectories) {
    if (file.startsWith(directory + "/") && (owner === undefined || directory.length > owner.length)) owner = directory;
  }
  return owner;
}

function readLock(text) {
  const byName = new Map();
  for (const each of parseCargoToml(text).root.package ?? []) {
    byName.set(each.name, [...(byName.get(each.name) ?? []), each]);
  }
  return byName;
}

// Every package a crate reaches in a lock file and what each uses, without the short forms cargo writes. A lock
// file that lacks the crate or a package it names is stale or not understood: the answer then equals no other.
function lockedClosure(byName, name) {
  const identity = (each) => [each.name, each.version, each.source, each.checksum].join(" ");
  const reached = new Map();
  const pending = [...(byName.get(name) ?? [])];
  if (pending.length === 0) return Symbol(name);
  while (pending.length > 0) {
    const from = pending.pop();
    if (reached.has(identity(from))) continue;
    // "name", "name version" or "name version (source)", as short as it is unique. A Git source lacks its commit.
    const named = (from.dependencies ?? []).map((written) => {
      const [wanted, version, source] = written.split(" ");
      return (byName.get(wanted) ?? []).filter(
        (each) =>
          (version === undefined || each.version === version) &&
          (source === undefined || `(${each.source?.replace(/#.*$/, "")})` === source.replace(/#.*$/, "")),
      );
    });
    if (named.some((found) => found.length === 0)) return Symbol(from.name);
    const uses = named.flat();
    reached.set(identity(from), sorted(uses.map(identity)));
    pending.push(...uses);
  }
  return JSON.stringify(sorted([...reached].map((entry) => JSON.stringify(entry))));
}

const sharedLock = "Cargo.lock";
const sharedManifest = "Cargo.toml";

// Whether the root's Cargo files, where they changed, reach one of the packages with these names.
export function sharedCargoFilesReach(names, changedFiles, texts) {
  const reaches = sharedFileChanges(changedFiles, texts);
  const lockedAt = (name) => ({ crate: name, locked: { name, file: sharedLock }, workspaceManifest: sharedManifest });
  return names.some((name) => reaches(lockedAt(name)));
}

// How a changed file read at the base of the change, and how it reads in `head` or, without one, on disk. Undefined
// where there is none.
export function changedFileTexts(base, { root = rootDir, head } = {}) {
  const at = (revision) => (file) => {
    const shown = spawnSync("git", ["show", revision + ":" + file], { cwd: root, encoding: "utf8", maxBuffer: 16e6 });
    return shown.status === 0 ? shown.stdout : undefined;
  };
  const onDisk = (file) => {
    const target = path.join(root, ...file.split("/"));
    return existsSync(target) ? readFileSync(target, "utf8") : undefined;
  };
  return { before: base ? at(base) : undefined, after: head ? at(head) : onDisk };
}

// Whether a changed lock file or workspace manifest reaches a crate. When either text cannot be read, it does.
function sharedFileChanges(changedFiles, { before, after } = {}) {
  const pairs = new Map();
  const pairOf = (file, parse) => {
    const texts = [before?.(file), after?.(file)];
    if (texts.includes(undefined)) return undefined;
    try {
      return texts.map(parse);
    } catch (error) {
      if (error instanceof TomlError) return undefined;
      throw error;
    }
  };
  const reaches = (file, parse, view) => {
    if (!changedFiles.includes(file)) return false;
    if (!pairs.has(file)) pairs.set(file, pairOf(file, parse));
    const pair = pairs.get(file);
    return pair === undefined || view(pair[0]) !== view(pair[1]);
  };
  const withoutMembers = ({ root }) => {
    return JSON.stringify({ ...root, workspace: { ...root.workspace, members: [] } });
  };
  return ({ crate, locked, workspaceManifest }) =>
    reaches(locked.file, readLock, (lock) => lockedClosure(lock, locked.name)) ||
    (workspaceManifest !== crate + "/Cargo.toml" && reaches(workspaceManifest, parseCargoToml, withoutMembers));
}

// The crates (sorted) whose tests a change can affect; every crate when the list is unknown. `before` and `after`
// read a file as it was and as it is, and answer undefined when they cannot.
export function selectNativeCrates(crateInputs, changedFiles, texts) {
  const all = crateInputs.map((entry) => entry.crate);
  if (
    !Array.isArray(changedFiles) ||
    changedFiles.length === 0 ||
    changedFiles.some((file) => typeof file !== "string" || !file) ||
    changedFiles.includes(nativeCrateScopeSelector)
  ) {
    return all;
  }
  const directories = new Set(crateInputs.flatMap((entry) => [entry.crate, ...entry.dependencies]));
  const reachedByShared = sharedFileChanges(changedFiles, texts);
  const owners = changedFiles.map((file) => {
    const crate = path.posix.basename(file) === "Cargo.lock" ? undefined : owningCrate(directories, file);
    return { file, crate, testOnly: crate !== undefined && testOnlyCrateFile(file.slice(crate.length + 1)) };
  });
  const selected = crateInputs
    .filter((entry) => {
      const { crate, inputs, dependencies, dependencyInputs } = entry;
      if (reachedByShared(entry)) return true;
      const own = inputs.map(patternMatcher);
      const library = dependencyInputs.map(patternMatcher);
      return owners.some(
        (change) =>
          (change.crate === crate && !change.file.endsWith(".md")) ||
          (!change.testOnly && dependencies.includes(change.crate)) ||
          own.some((matches) => matches(change.file)) ||
          library.some((matches) => matches(change.file)),
      );
    })
    .map((entry) => entry.crate);
  // A workflow change runs the job's command on one crate without paying for all of them.
  if (selected.length === 0 && changedFiles.includes(nativeCrateTestsWorkflow) && all.length > 0) return [all[0]];
  return selected;
}

// Seconds each of these added to a run with 307 to 312 crates: the median of seven runs on 2026-12-31. The other
// crates averaged about two. An outdated number only makes the two jobs less even.
const slowCrateSeconds = {
  "bounded-contexts/auth/features/agent-grants/api/revocation-recovery-runner": 29,
  "bounded-contexts/auth/support/runtime-support/auth-api": 24,
  "bounded-contexts/catalog/features/scope-sync-batches/api/batch-runner": 37,
  "bounded-contexts/catalog/features/source-observations/api/bulk-review-jobs-runner": 26,
  "bounded-contexts/catalog/features/source-observations/api/integration-jobs-runner": 21,
  "bounded-contexts/catalog/features/source-observations/read-model/control-plane-readiness-native/corten": 70,
  "bounded-contexts/catalog/support/authoring-support/catalog-api": 24,
  "bounded-contexts/channels/features/ebay-connection/api/listing-check-runner": 22,
  "bounded-contexts/channels/features/ebay-listing-photos/api/listing-photos-runner": 15,
  "bounded-contexts/checkout/features/sessions/api/checkout-api": 16,
  "deployables/platform-api/native": 89,
  "deployables/platform-worker/native": 81,
};

// The crates one job tests: all of them ("1/1"), or one of two halves ("1/2", "2/2"). The selection is sorted, so cutting
// it once keeps most of a context's crates together. For 312 crates the first half is 140 seconds longer by the median
// times, which is about what the second half needs to compile the packages both use once more.
export function nativeCratesOfPart(crates, part) {
  if (part === "1/1") return crates;
  if (part !== "1/2" && part !== "2/2") throw new Error("Native Crate Tests has no part '" + part + "'.");
  const seconds = crates.map((crate) => slowCrateSeconds[crate] ?? 2);
  const half = seconds.reduce((sum, value) => sum + value, 0) / 2;
  let cut = 0;
  for (let sum = 0; sum + seconds[cut] / 2 < half; cut += 1) sum += seconds[cut];
  return part === "1/2" ? crates.slice(0, cut) : crates.slice(cut);
}

function parseJson(json) {
  try {
    return JSON.parse(json ?? "");
  } catch {
    return undefined;
  }
}

// PR Required's check: Native Crate Tests must succeed when it had crates to test, and may only be
// skipped when the selection was empty.
export function nativeCrateTestsResultProblem(cratesJson, result) {
  const crates = parseJson(cratesJson);
  if (!Array.isArray(crates) || crates.some((crate) => typeof crate !== "string" || !crate)) {
    return "Native Crate Tests has an unknown or missing crate selection.";
  }
  if (crates.length > 0 && result !== "success") {
    return (
      "Native Crate Tests was required for " + crates.length + " crate(s) but finished with result '" + result + "'."
    );
  }
  if (crates.length === 0 && result !== "skipped" && result !== "success") {
    return "Native Crate Tests was not required but finished with unexpected result '" + result + "'.";
  }
  return undefined;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  if (rest.length > 0 || !["select", "part", "require-result"].includes(mode)) {
    throw new Error(
      "Expected select (CHANGED_FILES_JSON), part (NATIVE_CRATES_JSON, NATIVE_CRATE_PART) or require-result (NATIVE_CRATES_JSON, NATIVE_CRATE_TESTS_RESULT).",
    );
  }
  if (mode === "select") {
    const crateInputs = await nativeCrateInputs();
    const texts = changedFileTexts(process.env.CHANGED_FILES_BASE);
    const selected = selectNativeCrates(crateInputs, parseJson(process.env.CHANGED_FILES_JSON), texts);
    console.log(JSON.stringify(selected));
  } else if (mode === "part") {
    const crates = nativeCratesOfPart(JSON.parse(process.env.NATIVE_CRATES_JSON), process.env.NATIVE_CRATE_PART);
    for (const crate of crates) console.log(crate);
  } else {
    const problem = nativeCrateTestsResultProblem(
      process.env.NATIVE_CRATES_JSON,
      process.env.NATIVE_CRATE_TESTS_RESULT,
    );
    if (problem) {
      console.error(problem);
      process.exitCode = 1;
    }
  }
}
