import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const HOST = resolve(import.meta.dirname, "../native");
const ROOT = resolve(HOST, "../../..");

/** The groups that have an entry of their own in the host, and the crate of each. */
const APART = {
  category: "chase-sets-discovery-category-runner",
  search: "chase-sets-discovery-search-runner",
  picker: "chase-sets-discovery-saved-list-picker-runner",
} as const;

export type Runner = Readonly<{
  crate: string;
  /** Its own source and that of the crates it is built from, without comments and tests. */
  files: ReadonlyMap<string, string>;
}>;

/** Every runtime dependency of a crate that is a crate of this repository, by name. */
function localCrates(manifest: string): ReadonlyMap<string, string> {
  const text = readFileSync(manifest, "utf8");
  const crates = new Map<string, string>();
  for (const section of text.split(/^(?=\[)/mu)) {
    if (!/^\[dependencies(\]|\.)/u.test(section)) continue;
    for (const [, name, path] of section.matchAll(/^([\w-]+)\s*=\s*\{[^}]*?\bpath\s*=\s*"([^"]+)"/gmu))
      crates.set(name!, resolve(dirname(manifest), path!));
  }
  return crates;
}

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { recursive: true, encoding: "utf8" })
    .map((file) => join(directory, file))
    .filter((file) => /\.(rs|sql)$/u.test(file) && !/(^|[\\/_])tests?([\\/]|\.rs$)/u.test(relative(directory, file)));
}

const withoutTests = (source: string) =>
  source
    .replace(/^#\[cfg\(test\)\]\s*(#\[[^\]]*\]\s*)*mod \w+ \{[\s\S]*?^\}/gmu, "")
    .replace(/^\s*\/\/.*$/gmu, "");

/** What each native group runs, by the name the host has it under. */
export function nativeRunners(): ReadonlyMap<string, Runner> {
  const registry = readFileSync(join(HOST, "src/projections/shared.rs"), "utf8");
  const crates = new Map<string, string>(Object.entries(APART));
  for (const [, name, crate] of registry.matchAll(/^ {4}"([a-z0-9-]+)" => (\w+),/gmu))
    crates.set(name!, crate!.replaceAll("_", "-"));
  const hosted = localCrates(join(HOST, "Cargo.toml"));
  // Many groups share a crate.
  const read = new Map<string, readonly (readonly [string, string])[]>();
  const sourcesOf = (directory: string) => {
    const known = read.get(directory);
    if (known) return known;
    const files = sourceFiles(join(directory, "src")).map(
      (file) => [relative(ROOT, file).replaceAll("\\", "/"), withoutTests(readFileSync(file, "utf8"))] as const,
    );
    read.set(directory, files);
    return files;
  };
  const runners = new Map<string, Runner>();
  for (const [name, crate] of crates) {
    const directory = hosted.get(crate);
    if (!directory) throw new Error(`the host is not built from ${crate}`);
    const files = new Map<string, string>();
    const left = [directory];
    const seen = new Set(left);
    for (let at = left.pop(); at !== undefined; at = left.pop()) {
      for (const [file, source] of sourcesOf(at)) files.set(file, source);
      for (const next of localCrates(join(at, "Cargo.toml")).values())
        // The shared runtime knows no table of a context.
        if (!seen.has(next) && !relative(ROOT, next).startsWith("infrastructure")) {
          seen.add(next);
          left.push(next);
        }
    }
    runners.set(name, { crate, files });
  }
  return runners;
}
