// Says whether each Cargo.lock still names what the manifests of this repository's own crates ask
// for. A crate's lock file also holds the dependencies of every crate it reaches by path, so a new
// dependency makes the lock files of all crates above it stale, and `cargo --locked` then refuses to
// build them. This works that out from the manifests alone: it needs neither cargo nor the registry.
// It does not judge versions, or what registry and git packages depend on. Three things cargo knows
// and no manifest here uses are not read: members of a workspace that are not listed by name, crates
// of one workspace that another reaches by path and that inherit from it, and two crates of one name.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gitListingOptions } from "../lib/git-listing.mjs";
import { parseCargoToml, TomlError } from "./cargo-toml.mjs";

// A manifest or lock file that says nothing about its lock file, because it is absent or not understood.
class Unreadable extends Error {}

const kinds = ["dependencies", "build-dependencies", "dev-dependencies"];

function dependenciesOf(manifest, directory, workspace, withTests) {
  const found = [];
  for (const scope of [manifest, ...Object.values(manifest.target ?? {})]) {
    for (const kind of withTests ? kinds : kinds.slice(0, 2)) {
      for (const [key, written] of Object.entries(scope[kind] ?? {})) {
        const own = typeof written === "string" ? { version: written } : written;
        const shared = own.workspace === true ? workspace?.manifest.workspace.dependencies[key] : undefined;
        const from = typeof shared === "string" ? { version: shared } : (shared ?? {});
        const at = own.path === undefined ? workspace?.directory : directory;
        const target = own.path ?? from.path;
        found.push({
          key,
          name: own.package ?? from.package ?? key,
          crate: target === undefined ? undefined : path.posix.join(at, target),
          optional: own.optional === true,
          features: [...(from.features ?? []), ...(own.features ?? [])],
          // A crate can turn on what its workspace left off, not the other way round.
          defaults: shared
            ? from["default-features"] !== false || own["default-features"] === true
            : own["default-features"] !== false,
        });
      }
    }
  }
  return found;
}

// What cargo writes for one lock file: the name of every crate reached by path, with the packages it
// uses. The crates the lock file belongs to count with all their features and tests, the others with
// the features that are asked of them.
function expectedOf(lockDirectory, manifestAt) {
  const root = manifestAt(lockDirectory);
  const members = [
    ...(root.package ? [lockDirectory] : []),
    ...(root.workspace?.members ?? []).map((member) => path.posix.join(lockDirectory, member)),
  ];
  const workspace = root.workspace ? { manifest: root, directory: lockDirectory } : undefined;
  const crates = new Map();
  const pending = [];
  const visit = (directory, isMember) => {
    if (!crates.has(directory)) {
      const manifest = manifestAt(directory);
      const dependencies = dependenciesOf(manifest, directory, isMember ? workspace : undefined, isMember);
      crates.set(directory, { manifest, dependencies, asked: new Set(), used: new Map() });
    }
    return crates.get(directory);
  };
  const use = (crate, dependency, feature) => {
    const features = crate.used.get(dependency) ?? new Set();
    const isNew = !crate.used.has(dependency);
    crate.used.set(dependency, features);
    if (dependency.crate === undefined) return;
    if (isNew) {
      const reached = visit(dependency.crate, members.includes(dependency.crate));
      for (const each of reached.dependencies) if (!each.optional) use(reached, each);
      for (const each of dependency.features) pending.push([reached, each]);
      if (dependency.defaults) pending.push([reached, "default"]);
    }
    if (feature !== undefined) pending.push([visit(dependency.crate, false), feature]);
  };
  for (const member of members) visit(member, true);
  for (const member of members) {
    const crate = crates.get(member);
    for (const dependency of crate.dependencies) use(crate, dependency);
    for (const feature of Object.keys(crate.manifest.features ?? {})) pending.push([crate, feature]);
  }
  while (pending.length > 0) {
    const [crate, feature] = pending.pop();
    if (crate.asked.has(feature)) continue;
    crate.asked.add(feature);
    const [, key, weak, inner] = /^(?:dep:)?([^/?]+)(\?)?(?:\/(.+))?$/.exec(feature);
    // Asking for a feature of an optional dependency also asks for the feature of that dependency's name.
    const isOptional = crate.dependencies.some((each) => each.key === key && each.optional);
    if (inner !== undefined && !weak && isOptional && crate.manifest.features?.[key]) pending.push([crate, key]);
    const further = crate.manifest.features?.[feature];
    if (further) {
      for (const each of further) pending.push([crate, each]);
      continue;
    }
    // An optional dependency is also a feature of its name; cargo locks one that is only asked for with `?`.
    for (const each of crate.dependencies) if (each.key === key) use(crate, each, inner);
  }
  return new Map(
    [...crates.values()].map(({ manifest, used }) => [
      manifest.package.name,
      new Set([...used.keys()].map((dependency) => dependency.name)),
    ]),
  );
}

function parseFile(read, file) {
  try {
    return parseCargoToml(read(file)).root;
  } catch (error) {
    if (error instanceof TomlError) throw new Unreadable(`${file}:${error.line}: ${error.message}`);
    if (error.code === "ENOENT") throw new Unreadable(`${file} is not there`);
    throw error;
  }
}

export function staleCargoLocks({ files, read }) {
  const manifests = new Map();
  const parse = (file) => parseFile(read, file);
  const manifestAt = (directory) => {
    if (!manifests.has(directory)) {
      manifests.set(directory, parse(path.posix.join(directory, "Cargo.toml")));
    }
    return manifests.get(directory);
  };
  const complaintOf = (file) => {
    const expected = expectedOf(path.posix.dirname(file), manifestAt);
    const locked = new Map();
    for (const entry of parse(file).package ?? []) {
      if (entry.source !== undefined) continue;
      locked.set(entry.name, new Set((entry.dependencies ?? []).map((each) => each.split(" ")[0])));
    }
    const missing = [];
    for (const [name, uses] of expected) {
      if (!locked.has(name)) missing.push(`lacks ${name}`);
      for (const each of uses)
        if (locked.has(name) && !locked.get(name).has(each)) missing.push(`${name} lacks ${each}`);
    }
    for (const [name, uses] of locked) {
      if (!expected.has(name)) missing.push(`still has ${name}`);
      for (const each of uses)
        if (expected.has(name) && !expected.get(name).has(each)) missing.push(`${name} still has ${each}`);
    }
    if (missing.length === 0) return [];
    const command = `cargo metadata --format-version 1 --manifest-path ${path.posix.dirname(file)}/Cargo.toml`;
    return [`${file}: ${missing.join(", ")}; write it again with \`${command}\` and discard what that prints`];
  };
  const locks = files.filter((each) => path.posix.basename(each) === "Cargo.lock");
  return locks.flatMap((file) => {
    try {
      return complaintOf(file);
    } catch (error) {
      if (error instanceof Unreadable) return [`${file} cannot be judged: ${error.message}`];
      throw error;
    }
  });
}

// What ships is built from a lock file of its own, so that no other crate's dependency compiles it again.
const ownLockFiles = [
  "bounded-contexts/catalog/features/source-observations/api/seeding/picture-maker/Cargo.lock",
  "deployables/corten-pilot/Cargo.lock",
  "deployables/platform-api/native/Cargo.lock",
  "deployables/platform-worker/native/Cargo.lock",
];

// Once the root has a Cargo.toml, the crates under bounded-contexts/ and infrastructure/ are its members and use the
// Cargo.lock beside it. Names the lock files and the crates that are on their own instead.
function unsharedCargoCrates({ files, read }) {
  if (!files.includes("Cargo.toml")) return [];
  const found = [];
  const manifestOf = (file) => {
    try {
      return parseFile(read, file);
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      found.push(error.message);
    }
  };
  const root = manifestOf("Cargo.toml");
  if (root === undefined) return found;
  const members = new Set(root.workspace?.members ?? []);
  const isShared = (file) => /^(?:bounded-contexts|infrastructure)\//.test(file);
  const repair =
    "then run `cargo metadata --format-version 1` in the root, discard what that prints and commit Cargo.lock";
  const alone =
    "only crates under bounded-contexts/ and infrastructure/ share the Cargo.lock in the root; move the crate there, or " +
    "give it a lock file and name that in `ownLockFiles` in scripts/check-structure/cargo-locks.mjs";
  const ownDirectories = ownLockFiles.map((file) => path.posix.dirname(file));
  for (const file of files) {
    const name = path.posix.basename(file);
    const crate = path.posix.dirname(file);
    if (crate === ".") continue;
    const own = ownDirectories.find((each) => crate === each || crate.startsWith(each + "/"));
    if (name === "Cargo.lock") {
      if (ownLockFiles.includes(file)) continue;
      found.push(
        isShared(file)
          ? `${file}: crates share the Cargo.lock in the root; delete this one, ${repair}`
          : `${file}: ${alone}`,
      );
    } else if (own !== undefined) {
      if (crate === own && !files.includes(own + "/Cargo.lock")) {
        found.push(`${file}: this crate ships from a Cargo.lock of its own, which is missing`);
      }
    } else if (!isShared(file)) {
      found.push(`${file}: ${alone}`);
    } else {
      if (!members.has(crate)) found.push(`${file}: add "${crate}" to \`members\` in the root Cargo.toml, ${repair}`);
      if (manifestOf(file)?.profile) {
        found.push(`${file}: cargo ignores [profile] in a member; move it to the root Cargo.toml`);
      }
    }
  }
  return found;
}

// What the structure check and, in a merge group, a step of its own refuse.
export function cargoLockViolations(cargoFiles) {
  return [...staleCargoLocks(cargoFiles), ...unsharedCargoCrates(cargoFiles)];
}

export function trackedCargoFiles(root) {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--", "*Cargo.toml", "*Cargo.lock"],
    gitListingOptions({ cwd: root, encoding: "utf8" }),
  );
  return { files: files.split("\0").filter(Boolean), read: (file) => readFileSync(path.join(root, file), "utf8") };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const found = cargoLockViolations(trackedCargoFiles(process.cwd()));
  for (const each of found) console.log(`::error title=Cargo.lock::${each}`);
  if (found.length > 0) process.exitCode = 1;
}
