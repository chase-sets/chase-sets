import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { collectFiles } from "./lib/files.mjs";
import { normalizeRelative, repoRoot } from "./lib/repo.mjs";

const baselineRelativePath = "packages/design-system/CORTEN_PAINT_BUDGET.json";
const governedPrefix = "deployables/corten-pilot/";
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

export async function checkCortenPaintDrift({ rootDir = repoRoot } = {}) {
  const current = await collectCortenPaintCounts({ rootDir });
  const baseline = loadBaseline(rootDir);
  const violations = [...compareCortenPaintCounts(current, baseline), ...checkSemanticPaintFiles(current)].sort();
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
