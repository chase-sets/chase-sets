import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GIT_LISTING_MAX_BUFFER } from "../lib/git-listing.mjs";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const prefix = "packages/design-system/";
const layout = `${prefix}src/primitives/layout.tsx`;
const primitive = `${prefix}src/__tests__/primitive-gaps.test.tsx`;
const index = `${prefix}COMPONENT_INDEX.md`;
const tags = ["stripe-connect-account-management", "stripe-connect-account-onboarding"];
const read = (path) => readFileSync(join(root, path), "utf8");

function designSystemSources() {
  const paths = execFileSync("git", ["ls-files", "-z", "--", prefix], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split("\0")
    .filter((path) => path && existsSync(join(root, path)));
  return Object.fromEntries(paths.map((path) => [path, read(path)]));
}

/**
 * The design system stays free of any payment provider. EmbeddedProviderSurface may size the provider's two elements,
 * its test may render them, and the component index may name a consumer's file.
 */
function providerLeaks(sources) {
  const leaks = [];
  for (const [path, source] of Object.entries(sources)) {
    if (/stripe/i.test(path)) leaks.push(`${path}: provider in a file name`);
    source.split(/\r?\n/).forEach((line, offset) => {
      if (/stripe/i.test(withoutAllowedUse(path, line))) leaks.push(`${path}:${offset + 1}: provider name`);
    });
  }
  return leaks;
}

function withoutAllowedUse(path, line) {
  if (path === layout) return tags.reduce((rest, tag) => rest.replaceAll(`[&>${tag}]`, ""), line);
  if (path === primitive) return tags.reduce((rest, tag) => rest.replaceAll(`<${tag}`, "").replaceAll(tag, ""), line);
  // The last column of a component's row holds the path of a file that uses it.
  if (path === index) return line.replace(/\|[^|]*\|\s*$/, "");
  return line;
}

function selectorFailures(source) {
  const problems = [];
  for (const match of source.matchAll(/\[&>(stripe-connect-[\w-]+)\]/g)) {
    if (!tags.includes(match[1])) problems.push(`unexpected tag: ${match[1]}`);
  }
  for (const tag of tags) {
    for (const [size, base, responsive] of [
      ["md", 36, 44],
      ["lg", 44, 52],
    ]) {
      const block = source.match(new RegExp(`\\b${size}: cx\\(([\\s\\S]*?)\\n  \\),`))?.[1] ?? "";
      if (!block.includes(`[&>${tag}]:min-h-[${base}rem]`) || !block.includes(`md:[&>${tag}]:min-h-[${responsive}rem]`))
        problems.push(`${tag}/${size}`);
    }
    if (!source.includes(`[&>${tag}]:block`)) problems.push(`${tag}/block`);
  }
  return problems;
}

describe("payment provider names in the design system", () => {
  const sources = designSystemSources();

  it("appear only in the embedded surface's selectors, its test and a consumer's path", () => {
    expect(providerLeaks(sources)).toEqual([]);
    expect(sources[layout]).toMatch(/\[&>stripe-/);
  });

  it.each([
    ["a new identifier", `${prefix}src/index.ts`, (source) => `${source}\nconst stripeLeak = 1;`],
    ["a use outside a selector", layout, (source) => `${source}\nconst surface = "stripe-connect-account-management";`],
    ["a component name in the index", index, (source) => source.replace("| Module |", "| stripeLeak Module |")],
    ["a new file", `${prefix}src/stripe-leak.ts`, () => "export {};"],
  ])("rejects %s and names its file", (_, path, change) => {
    const leaks = providerLeaks({ ...sources, [path]: change(sources[path] ?? "") });
    expect(leaks).toEqual([expect.stringContaining(path)]);
  });

  it("accepts another consumer whose path names the provider", () => {
    const row = "| `Surface` | `surface` | `layout.tsx` | `bounded-contexts/payments/ui/stripe-refund-panel.tsx` |";
    expect(providerLeaks({ ...sources, [index]: `${sources[index]}\n${row}\n` })).toEqual([]);
  });

  it("preserves the EmbeddedProviderSurface provider-tag selectors", () => {
    const source = read(layout);
    expect(selectorFailures(source)).toEqual([]);
    for (const tag of tags) {
      for (const fragment of [
        `[&>${tag}]:min-h-[36rem]`,
        `md:[&>${tag}]:min-h-[44rem]`,
        `[&>${tag}]:min-h-[44rem]`,
        `md:[&>${tag}]:min-h-[52rem]`,
        `[&>${tag}]:block`,
      ])
        expect(selectorFailures(source.replace(fragment, "removed"))).not.toEqual([]);
    }
    expect(selectorFailures(`${source}\n[&>stripe-connect-third]:block`)).not.toEqual([]);
    for (const mutation of [
      source.replace(
        "[&>stripe-connect-account-management]:min-h-[36rem]",
        "[&>Stripe-connect-account-management]:min-h-[36rem]",
      ),
      source.replace(
        "[&>stripe-connect-account-management]:min-h-[36rem]",
        "[&>stripe-connect-account-management]:min-h-[35rem]",
      ),
      source.replace("[&>stripe-connect-account-onboarding]:block", "[&>stripe-connect-account-onboarding]:hidden"),
    ])
      expect(selectorFailures(mutation)).not.toEqual([]);
  });
});
