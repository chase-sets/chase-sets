// The root Dockerfile's category-host-sources and api-host-sources stages project a native host's
// sources out of the build context with this script: its root crate (the platform worker's unless
// another is named) and every crate in its Cargo path-dependency closure (normal, dev and build, on
// every target), each directory copied file for file as `COPY <crate>/ <crate>/` would. The host build
// (and the worker host's build id) then sees exactly those files, and a new path dependency needs only
// its Cargo.toml entry, not another Dockerfile line.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const nativeHostRootCrate = "deployables/platform-worker/native";

function cargoMetadata(manifestPath, cargo) {
  const result = spawnSync(
    cargo,
    ["metadata", "--no-deps", "--offline", "--format-version", "1", "--manifest-path", manifestPath],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`cargo metadata failed for ${manifestPath}: ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout);
}

function contextRelative(root, absolute, what) {
  let resolved;
  try {
    resolved = realpathSync(absolute);
  } catch {
    throw new Error(
      `${what} is not in the build context (${absolute}); check .dockerignore and the roots the Dockerfile stage mounts.`,
    );
  }
  const relative = path.relative(root, resolved);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${what} resolves outside the build context (${absolute}).`);
  }
  return relative.split(path.sep).join("/");
}

// Every crate directory, relative to the context root and sorted, that building rootCrate reads.
export function nativeCrateClosure(contextRoot, rootCrate = nativeHostRootCrate, { cargo = "cargo" } = {}) {
  const root = realpathSync(contextRoot);
  const crates = new Set();
  const described = new Map();
  const pending = [rootCrate];
  while (pending.length > 0) {
    const crate = pending.pop();
    if (crates.has(crate)) continue;
    // Cargo reads only a manifest that is really at the crate's own path inside the context.
    if (contextRelative(root, path.join(root, ...crate.split("/")), crate) !== crate) {
      throw new Error(`${crate} resolves to another directory; host crates must not be links.`);
    }
    const manifest = path.join(root, ...crate.split("/"), "Cargo.toml");
    const canonical = realpathSync(manifest);
    if (contextRelative(root, path.dirname(canonical), `${crate}/Cargo.toml`) !== crate) {
      throw new Error(`${crate}/Cargo.toml resolves to another directory; host manifests must not be links.`);
    }
    // cargo describes every crate of a workspace at once, so a shared workspace is asked only once.
    if (!described.has(canonical)) {
      for (const each of cargoMetadata(canonical, cargo).packages)
        described.set(realpathSync(each.manifest_path), each);
    }
    if (!described.has(canonical)) throw new Error(`cargo metadata did not describe ${crate}.`);
    crates.add(crate);
    for (const dependency of described.get(canonical).dependencies) {
      // cargo reports `path` only for path dependencies; registry and git dependencies never ship as source.
      if (dependency.path === undefined) continue;
      // Keep the path as written, so the check above sees a crate that is really a link to another one.
      const relative = path.relative(root, path.resolve(dependency.path));
      if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`${crate}'s path dependency ${dependency.name} resolves outside the build context.`);
      }
      pending.push(relative.split(path.sep).join("/"));
    }
  }
  return [...crates].sort();
}

function copyTree(source, destination) {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
    else throw new Error(`Refusing to project ${from}: only regular files and directories are host sources.`);
  }
}

// Copies each crate in the closure from contextRoot into outRoot at the same relative path.
export function projectNativeHostSources(contextRoot, outRoot, rootCrate = nativeHostRootCrate, options = {}) {
  const crates = nativeCrateClosure(contextRoot, rootCrate, options);
  for (const crate of crates) {
    copyTree(path.join(contextRoot, ...crate.split("/")), path.join(outRoot, ...crate.split("/")));
  }
  return crates;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [contextRoot, outRoot, rootCrate, ...rest] = process.argv.slice(2);
  if (!contextRoot || !outRoot || rest.length > 0) {
    console.error("Usage: node scripts/native-host-sources.mjs <build-context> <output-directory> [<root-crate>]");
    process.exit(2);
  }
  for (const crate of projectNativeHostSources(contextRoot, outRoot, rootCrate)) console.log(crate);
}
