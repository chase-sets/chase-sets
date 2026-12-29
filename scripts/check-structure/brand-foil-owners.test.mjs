import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { findBrandFoilUses, validateBrandFoilOwners } from "./brand-foil-owners.mjs";

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function checkout(files) {
  const root = mkdtempSync(path.join(tmpdir(), "brand-foil-owners-"));
  roots.push(root);
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe", windowsHide: true });
  git("init", "-q");
  for (const [file, source] of Object.entries(files)) writeFileSync(path.join(root, file), source);
  git("add", ".");
  return root;
}

it.each([
  ["a light value", "color: #806127;", "#806127"],
  ["a dark value in capitals", "color: #EDD28D;", "#EDD28D"],
  ["a value with transparency", "color: #d4a94e80;", "#d4a94e80"],
  ["a token", "color: var(--chase-logo-mid);", "--chase-logo-"],
  ["a dark token", "color: var(--dark-chase-logo-end);", "--dark-chase-logo-"],
  ["a token name built from parts", "`--chase-logo-${stop}`", "--chase-logo-"],
  ["a theme key", "theme.colors.chaseLogoStart", "chaseLogoStart"],
])("finds %s", (_name, source, value) => {
  expect(findBrandFoilUses({ repoRoot: checkout({ "a file.txt": `first line\n${source}\n` }) })).toEqual([
    { file: "a file.txt", line: 2, value },
  ]);
});

it.each(["#8061270", "#806127abc", "#806128", "chase-logo-nav", "chaseLogoSize"])("ignores %s", (source) => {
  expect(findBrandFoilUses({ repoRoot: checkout({ "file.css": `${source}\n` }) })).toEqual([]);
});

it("names a file outside the owners and an owner that stopped using the gold", () => {
  const repoRoot = checkout({ "owner.css": "#806127\n", "stale.css": "none\n", "page.css": "\n#a38132\n" });
  const owners = { "owner.css": "defines it", "stale.css": "used to define it" };
  const { violations } = validateBrandFoilOwners({ repoRoot, owners });
  expect(violations).toHaveLength(2);
  expect(violations[0]).toMatch(/^page\.css:2: spells the brand foil \(#a38132\)/);
  expect(violations[1]).toMatch(/^stale\.css: no longer spells the brand foil/);
});

it("fails when the files cannot be read", () => {
  const repoRoot = checkout({});
  rmSync(path.join(repoRoot, ".git"), { recursive: true, force: true });
  expect(() => findBrandFoilUses({ repoRoot })).toThrow("git grep failed");
});
