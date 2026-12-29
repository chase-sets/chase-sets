import { spawnSync } from "node:child_process";
import path from "node:path";
import { gitListingOptions } from "../lib/git-listing.mjs";
import { readJson, repoRoot as thisRepository } from "../lib/repo.mjs";

const tokenValues = "packages/design-system/src/theme/__fixtures__/ink-foil-candidate-tokens.json";

// The gold of the Chase Sets mark and the names that carry it. Everything else uses the design system's logo,
// the `ds-brand-foil-text` recipe or an export, so a change of the gold reaches it.
const { light, dark } = readJson(path.join(thisRepository, tokenValues));
const goldValues = [light, dark].flatMap((mode) =>
  ["start", "mid", "end"].map((stop) => mode[`--chase-logo-${stop}`].candidate),
);
const pattern = `(${goldValues.join("|")})[0-9a-f]*|--(dark-)?chase-logo-|chaseLogo(Start|Mid|End)`;

/** The only files that may spell the gold or its token names, and why each one does. */
export const brandFoilOwners = Object.freeze({
  "bounded-contexts/public-presence/features/waitlist/ui/assets/generate-og-images.mjs":
    "draws the social cards, which cannot read CSS",
  "packages/design-system/README.md": "documents the tokens",
  "packages/design-system/src/__tests__/brand-foil-text.test.ts": "tests the text recipe",
  "packages/design-system/src/__tests__/design-system-components.test.tsx": "tests the logo",
  "packages/design-system/src/brand/chase-sets-logo.svg": "the logo, readable without the stylesheet",
  "packages/design-system/src/brand/chase-sets-logo.tsx": "the logo in React and as a string",
  "packages/design-system/src/styles/styles.css": "defines the tokens and the text recipe",
  [tokenValues]: "the reviewed token values",
  "packages/design-system/src/theme/tokens.ts": "exposes the tokens to themes",
  "scripts/check-structure/brand-foil-owners.mjs": "this rule",
  "scripts/check-structure/brand-foil-owners.test.mjs": "tests this rule",
  "scripts/check-structure/brand-mark-representations.test.mjs": "compares the images with the token values",
  "scripts/generate-brand-icons.mjs": "draws the app icons from the token values",
});

/** Every spelling of the gold in the tracked files of a checkout. */
export function findBrandFoilUses({ repoRoot }) {
  const result = spawnSync(
    "git",
    ["grep", "--no-color", "--no-column", "-z", "-n", "-o", "-i", "--text", "--full-name", "-E", "-e", pattern],
    gitListingOptions({ cwd: repoRoot, encoding: "utf8", windowsHide: true }),
  );
  if (result.error) throw result.error;
  // Git answers 1 when nothing matches.
  if (result.status !== 0 && result.status !== 1) throw new Error(`git grep failed: ${result.stderr}`);
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map((row) => {
      const [file, line, value] = row.split("\0");
      return { file, line: Number(line), value };
    })
    .filter(({ value }) => !value.startsWith("#") || value.length === 7 || value.length === 9);
}

export function validateBrandFoilOwners({ repoRoot, owners = brandFoilOwners }) {
  const uses = findBrandFoilUses({ repoRoot });
  const used = new Set(uses.map(({ file }) => file));
  return {
    violations: [
      ...uses
        .filter(({ file }) => !Object.hasOwn(owners, file))
        .map(
          ({ file, line, value }) =>
            `${file}:${line}: spells the brand foil (${value}). Use the design system's logo or ds-brand-foil-text, or add the file with its reason to scripts/check-structure/brand-foil-owners.mjs.`,
        ),
      ...Object.keys(owners)
        .filter((file) => !used.has(file))
        .map(
          (file) =>
            `${file}: no longer spells the brand foil; remove it from scripts/check-structure/brand-foil-owners.mjs.`,
        ),
    ],
  };
}
