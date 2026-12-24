import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { collectFiles } from "./lib/files.mjs";
import { normalizeRelative, repoRoot } from "./lib/repo.mjs";

const baselineRelativePath = "packages/design-system/CORTEN_PAINT_BUDGET.json";
const governedPrefix = "deployables/corten-pilot/";
const surfaceRolePath = "deployables/corten-pilot/platform/src/surface.rs";
const colorLiteralPattern = /#[0-9a-fA-F]{3,8}|\b(?:rgb|rgba|hsl|hsla)\(/g;
const semanticPaintFiles = [
  "deployables/corten-pilot/marketplace/src/views/batch_documents_page.css",
  "deployables/corten-pilot/marketplace/src/views/channels_page.css",
  "deployables/corten-pilot/marketplace/src/views/imports_page.css",
  "deployables/corten-pilot/marketplace/src/views/packing_slips_page.css",
  "deployables/corten-pilot/marketplace/src/views/pricing_health_page.css",
  "deployables/corten-pilot/marketplace/src/views/search_page.css",
];

function isGoverned(relativePath) {
  return (
    relativePath.startsWith(governedPrefix) &&
    relativePath.endsWith(".css") &&
    !relativePath.includes("/static/") &&
    !relativePath.includes("/fake-cdn/") &&
    !relativePath.includes("/scripts/fixtures/")
  );
}

export function countPaintLiterals(source) {
  return source.match(colorLiteralPattern)?.length ?? 0;
}

export async function collectCortenPaintCounts({ rootDir = repoRoot } = {}) {
  const files = await collectFiles(path.join(rootDir, "deployables", "corten-pilot"), {
    extensions: new Set([".css"]),
  });
  return Object.fromEntries(
    files
      .map((filePath) => normalizeRelative(filePath, rootDir))
      .filter(isGoverned)
      .map((relativePath) => [relativePath, countPaintLiterals(readFileSync(path.join(rootDir, relativePath), "utf8"))])
      .filter(([, count]) => count > 0)
      .sort(([left], [right]) => left.localeCompare(right, "en")),
  );
}

function loadBaseline(rootDir) {
  const absolutePath = path.join(rootDir, baselineRelativePath);
  if (!existsSync(absolutePath)) return {};
  const parsed = JSON.parse(readFileSync(absolutePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || !parsed.files || typeof parsed.files !== "object") {
    throw new Error(`${baselineRelativePath} must contain a files object`);
  }
  return parsed.files;
}

export function compareCortenPaintCounts(current, baseline) {
  const violations = [];
  for (const [file, count] of Object.entries(current)) {
    const allowed = baseline[file];
    if (allowed === undefined) {
      violations.push(`${file}: introduces ${count} raw paint literal${count === 1 ? "" : "s"}; use semantic tokens.`);
    } else if (count > allowed) {
      violations.push(`${file}: raw paint literals increased from ${allowed} to ${count}; use semantic tokens.`);
    }
  }
  return violations.sort((left, right) => left.localeCompare(right, "en"));
}

export function checkSemanticPaintFiles(current) {
  return semanticPaintFiles
    .filter((file) => (current[file] ?? 0) > 0)
    .map((file) => `${file}: must use semantic design tokens; raw paint literals are not allowed.`);
}

/**
 * A spotlight is dark in both color modes. Without `data-theme="dark"` on the same tag, the cards,
 * inputs and banners inside it keep the light palette's backgrounds under the spotlight's light text.
 */
export function checkSpotlightTheme(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    for (const match of source.matchAll(/Elevation::Spotlight\b/g)) {
      const start = source.lastIndexOf("<", match.index);
      const end = source.slice(match.index).search(/(?<![-=])>/);
      const tag = source.slice(start, end < 0 ? undefined : match.index + end);
      if (!/\sdata-theme="dark"/.test(tag)) {
        const line = source.slice(0, match.index).split("\n").length;
        violations.push(`${file}:${line}: a Spotlight surface needs data-theme="dark" on the same element.`);
      }
    }
  }
  return violations;
}

/**
 * An app's own stylesheet reaches every button there is. A hover fill in it outweighs the quieter
 * kinds' own and leaves their text on the wrong color, so a hover there may only tint.
 */
export function checkSharedHoverFill(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/([^{}]*\bbutton\b[^{}]*:hover[^{}]*)\{([^{}]*)\}/g)) {
      if (!/(?:^|[;\s])background(?:-color)?\s*:/.test(rule[2])) continue;
      const line = rules.slice(0, rule.index + rule[1].search(/\S/)).split("\n").length;
      violations.push(`${file}:${line}: a shared button hover must tint with background-image, not set a fill.`);
    }
  }
  return violations;
}

/** The count on a navigation entry sits over its icon, so it is not one of the page's badges. */
const ownBadgeFiles = new Set([`${governedPrefix}marketplace/src/views/market_nav.css`]);

/**
 * A status or a tag is the kit's Badge. A page's own copy loses its outline when forced colors
 * replace its fill, and its tones drift from the other pages'.
 */
export function checkLocalBadges(sources) {
  const violations = [];
  for (const [file, source] of Object.entries(sources)) {
    if (!file.startsWith(`${governedPrefix}marketplace/`) || ownBadgeFiles.has(file)) continue;
    const rules = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
    for (const rule of rules.matchAll(/\.(badge|pill|tag)(?![\w-])/g)) {
      const line = rules.slice(0, rule.index).split("\n").length;
      violations.push(
        `${file}:${line}: draw .${rule[1]} with platform::ui::badge::Badge instead of a page's own rule.`,
      );
    }
  }
  return violations;
}

async function readCortenStyles(rootDir) {
  const files = await collectFiles(path.join(rootDir, "deployables", "corten-pilot"), {
    extensions: new Set([".css"]),
  });
  return Object.fromEntries(
    files
      .map((filePath) => normalizeRelative(filePath, rootDir))
      .filter(isGoverned)
      .map((file) => [file, readFileSync(path.join(rootDir, file), "utf8")]),
  );
}

function readAppStyles(rootDir) {
  return Object.fromEntries(
    ["admin", "marketplace", "public"]
      .map((app) => `${governedPrefix}${app}/static/style.css`)
      .filter((file) => existsSync(path.join(rootDir, file)))
      .map((file) => [file, readFileSync(path.join(rootDir, file), "utf8")]),
  );
}

async function collectCortenViews(rootDir) {
  const files = await collectFiles(path.join(rootDir, "deployables", "corten-pilot"), { extensions: new Set([".rs"]) });
  return Object.fromEntries(
    files
      .map((filePath) => normalizeRelative(filePath, rootDir))
      .filter((file) => file.startsWith(governedPrefix) && file !== surfaceRolePath)
      .map((file) => [file, readFileSync(path.join(rootDir, file), "utf8")]),
  );
}

export async function checkCortenPaintDrift({ rootDir = repoRoot } = {}) {
  const current = await collectCortenPaintCounts({ rootDir });
  const baseline = loadBaseline(rootDir);
  const violations = [
    ...compareCortenPaintCounts(current, baseline),
    ...checkSemanticPaintFiles(current),
    ...checkSpotlightTheme(await collectCortenViews(rootDir)),
    ...checkSharedHoverFill(readAppStyles(rootDir)),
    ...checkLocalBadges(await readCortenStyles(rootDir)),
  ].sort();
  return {
    passed: violations.length === 0,
    current,
    baseline,
    violations,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootDir = repoRoot;
  const current = await collectCortenPaintCounts({ rootDir });
  if (process.argv.includes("--write")) {
    writeFileSync(
      path.join(rootDir, baselineRelativePath),
      `${JSON.stringify({ version: 1, description: "Ratcheted raw paint literal counts for governed Corten CSS. Migrate a file to semantic tokens before lowering its count.", files: current }, null, 2)}\n`,
      "utf8",
    );
    console.log(`Wrote ${baselineRelativePath} (${Object.keys(current).length} files).`);
    process.exit(0);
  }
  const result = await checkCortenPaintDrift({ rootDir });
  if (!result.passed) {
    console.error("Corten paint drift guard failed:");
    for (const violation of result.violations) console.error(`- ${violation}`);
    process.exit(1);
  }
  console.log(`Corten paint drift guard passed (${Object.keys(result.current).length} ratcheted files).`);
}
