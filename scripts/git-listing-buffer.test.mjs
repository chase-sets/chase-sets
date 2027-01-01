import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GIT_LISTING_MAX_BUFFER, gitListingOptions, readGitText } from "./lib/git-listing.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const self = "scripts/git-listing-buffer.test.mjs";

// Files that name a listing command without stating a limit where the rule looks for one.
const exceptions = {
  "scripts/check-structure/db-duration-baseline.test.mjs": "answers for Git with a stand-in",
  "scripts/lib/repository-read-guard.mjs": "recognizes the command in a test's own call, and lists nothing",
  "scripts/typecheck-scope.mjs": "lists one path, with options declared above the call",
};

const listingCommand = /["'`]ls-(?:files|tree)["'`]/g;

/** Whether the text states an output limit that holds a complete listing of this repository. */
function statesLimit(text) {
  if (/\bgitListingOptions\(|\breadGitText\(|\bmaxBuffer: GIT_LISTING_MAX_BUFFER\b/.test(text)) return true;
  return [...text.matchAll(/\bmaxBuffer: (\d[\d_]*(?: (?:\*|<<) \d[\d_]*)*)(?=\s*[,}])/g)].some(([, limit]) => {
    const [first, ...rest] = limit.replaceAll("_", "").split(/ (?=\*|<<)/);
    const bytes = rest.reduce((total, step) => {
      const [operator, operand] = step.split(" ");
      return operator === "*" ? total * Number(operand) : total * 2 ** Number(operand);
    }, Number(first));
    return bytes >= GIT_LISTING_MAX_BUFFER;
  });
}

/**
 * Lines that list the repository without a stated limit. A call that passes the command straight to Git states it in
 * the same statement; a call through a helper needs one somewhere in the file, where the helper starts Git.
 */
function listingsWithoutLimit(source) {
  const commands = [...source.matchAll(listingCommand)];
  return commands
    .filter((command, index) => {
      const direct = /["']git["'],\s*\[[^\]]*$/.test(source.slice(0, command.index));
      if (!direct) return !statesLimit(source);
      const end = source.indexOf(";", command.index);
      const next = commands[index + 1]?.index ?? source.length;
      return !statesLimit(source.slice(command.index, Math.min(end < 0 ? source.length : end, next)));
    })
    .map((command) => source.slice(0, command.index).split("\n").length);
}

function listingSources() {
  const patterns = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].map((extension) => `*.${extension}`);
  return execFileSync(
    "git",
    ["-C", repoRoot, "grep", "-lzE", "[\"'`]ls-(files|tree)[\"'`]", "--", ...patterns],
    gitListingOptions({ encoding: "utf8" }),
  )
    .split("\0")
    .filter((file) => file && file !== self);
}

describe("Git listing buffer contract", () => {
  it("states a limit for every listing of the repository", () => {
    const sources = listingSources();
    // One of each kind of file, so a search that stops finding scripts, workspace tests or components fails here.
    expect(sources).toContain("scripts/check-structure/run.mjs");
    expect(sources).toContain("bounded-contexts/channels/features/publication-port/tests/source-evidence.ts");
    expect(sources).toContain("packages/design-system/src/__tests__/surface-hierarchy.test.tsx");

    const unlimited = sources.flatMap((file) =>
      listingsWithoutLimit(readFileSync(path.join(repoRoot, file), "utf8")).map((line) => ({ file, line })),
    );
    expect(
      unlimited.filter(({ file }) => !Object.hasOwn(exceptions, file)),
      "Pass gitListingOptions() from scripts/lib/git-listing.mjs, or maxBuffer: 8 * 1024 * 1024 outside scripts. " +
        "If the file only answers for Git, add it to the exceptions with the reason.",
    ).toEqual([]);
    expect(
      Object.keys(exceptions).filter((file) => !unlimited.some((listing) => listing.file === file)),
      "These exceptions are no longer needed.",
    ).toEqual([]);
  });

  it.each([
    ["no options", 'execFileSync("git", ["ls-files", "-z"]);'],
    ["options without a limit", 'execFileSync("git", ["ls-tree", "-r", "HEAD"], { encoding: "utf8" });'],
    ["a limit that is too small", 'execFileSync("git", ["ls-files"], { maxBuffer: 1024 * 1024 });'],
    ["a limit divided afterwards", 'execFileSync("git", ["ls-files"], { maxBuffer: 8 * 1024 * 1024 / 16 });'],
    ["a limit the rule cannot read", 'execFileSync("git", ["ls-files"], { maxBuffer: capacity });'],
    ["a caller's own limit first", 'spawnSync("git", ["ls-files"], { maxBuffer: own ?? GIT_LISTING_MAX_BUFFER });'],
    ["a helper without a limit", 'const git = (args) => execFileSync("git", args);\ngit(["ls-files"]);', 2],
    [
      "a limit on another call only",
      'execFileSync("git", ["ls-files"]);\nexecFileSync("git", ["show"], gitListingOptions({}));',
    ],
    [
      "a limit on the next listing only",
      'join(execFileSync("git", ["ls-files"]), execFileSync("git", ["ls-tree"], gitListingOptions({})));',
    ],
  ])("reports %s", (_name, source, line = 1) => {
    expect(listingsWithoutLimit(source)).toEqual([line]);
  });

  it.each([
    ["the shared options", 'execFileSync("git", ["-C", root, "ls-files"], gitListingOptions({ cwd: root }));'],
    ["the shared limit", 'execFileSync("git", ["ls-files"], {\n  maxBuffer: GIT_LISTING_MAX_BUFFER,\n});'],
    ["the same limit in numbers", 'execFileSync("git", ["ls-files"], { maxBuffer: 8 * 1024 * 1024 });'],
    ["a larger limit as a shift", 'execFileSync("git", ["ls-files"], { maxBuffer: 1 << 28 });'],
    [
      "a helper with a limit",
      'const git = (args) => execFileSync("git", args, gitListingOptions({}));\ngit(["ls-files"]);',
    ],
  ])("accepts %s", (_name, source) => {
    expect(listingsWithoutLimit(source)).toEqual([]);
  });

  it("preserves exact complete output above Node's default buffer", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "cs-git-listing-"));
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      const names = Array.from(
        { length: 12_000 },
        (_, index) => `tracked-${String(index).padStart(5, "0")}-${"x".repeat(80)}.txt`,
      );
      const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "x\n" }).toString().trim();
      const indexInfo = names.map((name) => `100644 ${blob}\t${name}`).join("\n") + "\n";
      execFileSync("git", ["update-index", "--index-info"], { cwd: root, input: indexInfo });
      const listing = execFileSync("git", ["ls-files", "-z"], gitListingOptions({ cwd: root }));
      expect(listing.length).toBeGreaterThan(1024 * 1024);
      expect(listing.toString("utf8").split("\0").filter(Boolean)).toEqual(names);
      expect(readGitText({ cwd: root, args: ["ls-files", "-z"] })).toBe(listing.toString("utf8"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
