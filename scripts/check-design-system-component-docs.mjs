import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { collectDesignSystemPublicSurface } from "./check-design-system-dead-exports.mjs";
import { repoRoot } from "./lib/repo.mjs";

const baselineRelativePath = "packages/design-system/COMPONENT_DOCS_BASELINE.json";

function readBaseline(rootDir, readFile) {
  const filePath = path.join(rootDir, baselineRelativePath);
  if (!existsSync(filePath)) throw new Error(`${baselineRelativePath} is missing`);
  let value;
  try {
    value = JSON.parse(readFile(filePath));
  } catch (error) {
    throw new Error(`${baselineRelativePath} is not valid JSON: ${error.message}`);
  }
  if (!value || value.version !== 1 || !Array.isArray(value.exports) || !Array.isArray(value.undocumentedPurpose)) {
    throw new Error(`${baselineRelativePath} must contain version 1 exports and undocumentedPurpose arrays`);
  }
  return value;
}

function duplicateValues(values) {
  const seen = new Set();
  const duplicates = new Set();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates].sort((left, right) => left.localeCompare(right, "en"));
}

export function checkDesignSystemComponentDocs(options = {}) {
  const rootDir = path.resolve(options.repoRoot ?? repoRoot);
  const readFile = options.readFile ?? ((filePath) => readFileSync(filePath, "utf8"));
  const baseline = options.baseline ?? readBaseline(rootDir, readFile);
  const surface = options.publicSurface ?? collectDesignSystemPublicSurface({ repoRoot: rootDir, readFile });
  const currentBySymbol = new Map(surface.map((record) => [record.symbol, record]));
  const baselineExports = new Set(baseline.exports);
  const baselineLegacy = new Set(baseline.undocumentedPurpose);
  const violations = [];

  for (const duplicate of duplicateValues(baseline.exports)) {
    violations.push(`${baselineRelativePath}: duplicate export ${duplicate}`);
  }
  for (const duplicate of duplicateValues(baseline.undocumentedPurpose)) {
    violations.push(`${baselineRelativePath}: duplicate legacy purpose entry ${duplicate}`);
  }
  for (const symbol of baseline.exports) {
    if (!currentBySymbol.has(symbol)) {
      violations.push(
        `${baselineRelativePath}: baseline export ${symbol} is no longer public; remove it or update the baseline.`,
      );
    }
  }
  for (const record of surface) {
    if (baselineExports.has(record.symbol)) {
      if (!baselineLegacy.has(record.symbol) && !record.purpose) {
        violations.push(`${record.sourceRelativePath}: ${record.symbol} has no purpose comment.`);
      }
      continue;
    }
    violations.push(
      `${record.sourceRelativePath}: ${record.symbol} is a new public export; add it to ${baselineRelativePath} with a purpose comment in the same change.`,
    );
  }
  for (const symbol of baselineLegacy) {
    if (!baselineExports.has(symbol))
      violations.push(`${baselineRelativePath}: legacy purpose entry ${symbol} is not an export.`);
  }
  return {
    passed: violations.length === 0,
    baseline,
    currentExports: surface.map((record) => record.symbol),
    violations,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkDesignSystemComponentDocs();
  if (!result.passed) {
    console.error("Design-system component documentation check failed:");
    for (const violation of result.violations) console.error(`- ${violation}`);
    process.exitCode = 1;
  } else {
    console.log(
      `Design-system component documentation is current (${result.currentExports.length} exports; ${result.baseline.undocumentedPurpose.length} legacy entries under review).`,
    );
  }
}
