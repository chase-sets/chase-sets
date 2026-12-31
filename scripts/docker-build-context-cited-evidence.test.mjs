import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalClaimRegistry } from "../bounded-contexts/public-presence/features/policies/domain/canonical-claims.ts";
import { privacyProductTruthBindings } from "../bounded-contexts/public-presence/features/policies/domain/privacy-policy-product-truth.ts";
import { readCitedSourceSlice } from "../bounded-contexts/public-presence/features/policies/integrations/privacy-product-truth-inventory.mjs";
import { classifyChanges } from "./change-scope.mjs";
import { listWorkspacePackages } from "./lib/repo.mjs";
import { nativeCrateInputs, rustSourceInputs, testOnlyCrateFile } from "./lib/native-crate-test-scope.mjs";

// The platform image's build stage compiles the public policies, and that compile reads every
// source a Privacy fact or a settled canonical claim cites (the Privacy fingerprint hashes the
// cited lines). A cited file the build context leaves out fails the image build, which only the
// Compose Boot Smoke and release image jobs would otherwise find.

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dockerignore = readFileSync(path.join(repo, ".dockerignore"), "utf8");

/** A .dockerignore pattern as a regular expression, as BuildKit matches it: `*` and `?` stay
 *  inside one path segment, `**` spans any number of them, and a leading `/` is dropped. */
function patternRegExp(pattern) {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") {
      index += 1;
      if (pattern[index + 1] === "/") {
        index += 1;
        source += "(?:.*/)?";
      } else {
        source += ".*";
      }
    } else if (character === "*") {
      source += "[^/]*";
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += character.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/** The rules in a .dockerignore, in order: comments and blank lines dropped. */
function dockerignoreRules(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const exception = line.startsWith("!");
      const pattern = (exception ? line.slice(1) : line).trim().replace(/^\/+/, "").replace(/\/+$/, "");
      return { line, exception, regExp: patternRegExp(pattern) };
    });
}

/** Whether the build context leaves `file` out: the last rule that matches the file or one of
 *  its directories decides, so a later `!` rule brings a file back into an excluded directory. */
function excludedFromBuildContext(rules, file) {
  const segments = file.split("/");
  const candidates = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  let excluded = false;
  for (const rule of rules) {
    if (candidates.some((candidate) => rule.regExp.test(candidate))) excluded = !rule.exception;
  }
  return excluded;
}

const citedPath = (ref) => {
  const slice = readCitedSourceSlice(repo, ref);
  if (slice.error) throw new Error(`${ref}: ${slice.error}`);
  return slice.relativePath;
};

const citedPaths = [
  ...new Set(
    [
      ...privacyProductTruthBindings.flatMap((binding) => binding.evidenceRefs),
      ...Object.values(canonicalClaimRegistry).flatMap((claim) => claim.productTruthRefs),
    ].map(citedPath),
  ),
].sort();

/** A Rust source without the test modules, constants and imports it declares. A module that only its
 *  parent marks as a test counts as shipped, which can ask for an image build but never hide one. */
const shippedRust = (text) =>
  text
    .replace(/#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:mod|const|static|use)\b[^;{]*;/gu, "")
    .replace(/#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*mod\s+\w+\s*\{[\s\S]*?\n\}(?:\n|$)/gu, "");

/** The files of the modules a source declares for its tests alone. */
const testModules = (file, text) => {
  const name = path.posix.basename(file, ".rs");
  const folder = path.posix.dirname(file);
  const within = ["lib", "main", "mod"].includes(name) ? folder : `${folder}/${name}`;
  const declared = /#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gu;
  return [...text.matchAll(declared)].map(([, module]) => `${within}/${module}`);
};

// Included only with the feature native-postgres of its crate, which neither host turns on.
const optionalInclude = {
  file: "bounded-contexts/discovery/features/search/domain/query-vocabulary-default.json",
  crate: "chase-sets-discovery-suggestions",
  feature: "native-postgres",
};

const pilotPrefix = "deployables/corten-pilot/";

describe("the platform image's build context", () => {
  const rules = dockerignoreRules(dockerignore);

  it("carries every source the public policy compile reads", () => {
    expect(citedPaths.length).toBeGreaterThan(0);
    expect(citedPaths.filter((file) => excludedFromBuildContext(rules, file))).toEqual([]);
  });

  it("brings back only the Corten pilot files a policy cites", () => {
    const reincluded = rules
      .filter((rule) => rule.exception && rule.line.slice(1).startsWith(pilotPrefix))
      .map((rule) => rule.line.slice(1));
    expect(reincluded).toEqual(citedPaths.filter((file) => file.startsWith(pilotPrefix)));
    expect(excludedFromBuildContext(rules, `${pilotPrefix}marketplace/src/api.rs`)).toBe(true);
    expect(excludedFromBuildContext(rules, `${pilotPrefix}Cargo.toml`)).toBe(true);
  });

  it.each(["bounded-contexts", "infrastructure"])(
    "keeps Rust sources and leaves out Rust build output under %s",
    (root) => {
      for (const file of ["target/debug/output.json", "target/debug/build/out.rs", "fuzz/target/Cargo.toml"]) {
        expect(excludedFromBuildContext(rules, `${root}/example/native/${file}`), file).toBe(true);
      }
      for (const file of ["src/lib.rs", "Cargo.toml", "Cargo.lock", "targeting/file.ts", "shared.json", "shared.sql"]) {
        expect(excludedFromBuildContext(rules, `${root}/example/native/${file}`), file).toBe(false);
      }
    },
  );

  it.each(["platform-api", "platform-worker"])(
    "keeps the native %s host's sources and leaves out its output",
    (host) => {
      expect(excludedFromBuildContext(rules, `deployables/${host}/native/src/main.rs`)).toBe(false);
      expect(excludedFromBuildContext(rules, `deployables/${host}/native/target/release/build.rs`)).toBe(true);
      expect(excludedFromBuildContext(rules, `deployables/${host}/src/main.ts`)).toBe(false);
    },
  );

  // The image compiles the native hosts, and their crates compile in SQL, JSON and TypeScript text
  // from anywhere in the repository. A file the context leaves out fails that build, and one that
  // change scope does not know would change a host without an image build.
  it("carries every file the native hosts compile in, and an edit to one they ship builds the image", async () => {
    const hosts = (await nativeCrateInputs(repo)).filter(({ crate }) =>
      /^deployables\/platform-(?:api|worker)\//u.test(crate),
    );
    expect(hosts).toHaveLength(2);
    const crates = [...new Set(hosts.flatMap(({ crate, dependencies }) => [crate, ...dependencies]))];
    const tracked = execFileSync("git", ["ls-files", "-z"], {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
      .split("\0")
      .filter((file) => file !== "" && existsSync(path.join(repo, file)));
    const sources = crates.flatMap((crate) =>
      tracked
        .filter((file) => file.startsWith(`${crate}/`) && /(?:\.rs|\/Cargo\.(?:toml|lock))$/u.test(file))
        .map((file) => ({ file, test: testOnlyCrateFile(file.slice(crate.length + 1)) })),
    );
    // A source folder may not be named `target`, except for tests: the image build compiles none.
    expect(sources.filter(({ file, test }) => !test && excludedFromBuildContext(rules, file))).toEqual([]);

    // A path a macro builds has `*` for the part it is given; only tests have those today, and
    // this does not read them.
    const included = (file, text) =>
      rustSourceInputs(text)
        .filter((input) => !input.includes("*"))
        .map((input) => path.posix.join(path.posix.dirname(file), input));
    const compiledIn = new Set();
    const outside = new Set();
    const isProjected = (file) => crates.some((crate) => file.startsWith(`${crate}/`));
    const rust = sources
      .filter(({ file }) => file.endsWith(".rs"))
      .map((source) => ({ ...source, text: readFileSync(path.join(repo, source.file), "utf8") }));
    const forTests = rust.flatMap(({ file, text }) => testModules(file, text));
    // A crate within a crate of theirs is another one, which the hosts may not use at all.
    const manifests = tracked.filter((file) => file.endsWith("/Cargo.toml")).map((file) => path.posix.dirname(file));
    const isOfAnother = (file) => {
      const owners = manifests.filter((crate) => file.startsWith(`${crate}/`));
      return !crates.includes(owners.reduce((inner, crate) => (crate.length > inner.length ? crate : inner), ""));
    };
    const isForTests = (file) =>
      isOfAnother(file) || forTests.some((module) => file === `${module}.rs` || file.startsWith(`${module}/`));
    const shipped = new Set(crates.flatMap((crate) => [`${crate}/Cargo.toml`, `${crate}/src/lib.rs`]));
    for (const { file, test, text } of rust) {
      for (const input of included(file, text)) compiledIn.add(input);
      if (test) continue;
      for (const input of included(file, shippedRust(text))) {
        shipped.add(input);
        if (!isProjected(input) && !isForTests(file)) outside.add(input);
      }
    }
    // The build copies whole crates and nothing beside them (scripts/native-host-sources.mjs), so what a
    // host ships has to lie in a crate. A copy there, held equal to the original by a test, will do.
    expect([...outside]).toEqual([optionalInclude.file]);
    const turnedOn = crates.filter((crate) => {
      const manifest = readFileSync(path.join(repo, crate, "Cargo.toml"), "utf8").split("\n");
      const { crate: name, feature } = optionalInclude;
      return manifest.some((line) => line.includes(name) && line.includes(feature));
    });
    expect(turnedOn).toEqual([]);
    expect(compiledIn.size).toBeGreaterThan(1_000);
    const tests = new Set(sources.filter(({ test }) => test).map(({ file }) => file));
    expect([...compiledIn].filter((file) => !tests.has(file) && excludedFromBuildContext(rules, file))).toEqual([]);

    const workspaces = listWorkspacePackages();
    const unselected = [...shipped].filter(
      (file) => !classifyChanges({ changedFiles: [file], workspaces }).dockerImageRequired,
    );
    expect(unselected).toEqual([]);
  }, 180_000);

  it("keeps the Rust sources and shared vocabulary in the standalone Corten Discovery image context", () => {
    const standaloneRules = dockerignoreRules(
      readFileSync(path.join(repo, "Dockerfile.corten-discovery-api.dockerignore"), "utf8"),
    );
    for (const file of [
      "bounded-contexts/discovery/features/search/read-model/suggestion-backend/src/lib.rs",
      "bounded-contexts/discovery/features/search/read-model/suggestion-backend/Cargo.toml",
      "infrastructure/event-core-postgres/native/src/lib.rs",
      "infrastructure/event-core-postgres/native/Cargo.toml",
      "infrastructure/observability/native/src/lib.rs",
      "infrastructure/observability/native/Cargo.toml",
      "bounded-contexts/discovery/features/search/domain/query-vocabulary-default.json",
    ]) {
      expect(excludedFromBuildContext(standaloneRules, file), file).toBe(false);
    }
  });

  it("fails when a cited file's exception is dropped", () => {
    const [cited] = citedPaths.filter((file) => file.startsWith(pilotPrefix));
    const without = dockerignore.replace(`!${cited}\n`, "");
    expect(without).not.toBe(dockerignore);
    expect(citedPaths.filter((file) => excludedFromBuildContext(dockerignoreRules(without), file))).toEqual([cited]);
  });

  it("matches as BuildKit does", () => {
    const sample = dockerignoreRules("**/node_modules\n/artifacts\n*.log\ndocs\n!docs/keep.md\nsrc/*.tmp\n");
    expect(excludedFromBuildContext(sample, "packages/a/node_modules/x/index.js")).toBe(true);
    expect(excludedFromBuildContext(sample, "node_modules/x/index.js")).toBe(true);
    expect(excludedFromBuildContext(sample, "artifacts/report.json")).toBe(true);
    expect(excludedFromBuildContext(sample, "build.log")).toBe(true);
    expect(excludedFromBuildContext(sample, "logs/build.log")).toBe(false);
    expect(excludedFromBuildContext(sample, "docs/guide.md")).toBe(true);
    expect(excludedFromBuildContext(sample, "docs/keep.md")).toBe(false);
    expect(excludedFromBuildContext(sample, "src/a.tmp")).toBe(true);
    expect(excludedFromBuildContext(sample, "src/deep/a.tmp")).toBe(false);
    expect(excludedFromBuildContext(sample, "bounded-contexts/a.ts")).toBe(false);
  });
});
