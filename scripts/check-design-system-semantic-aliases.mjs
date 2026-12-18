import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { collectFiles } from "./lib/files.mjs";
import { normalizeRelative, repoRoot } from "./lib/repo.mjs";

export const semanticAliasLedgerPath = path.join(repoRoot, "packages", "design-system", "SEMANTIC_ALIASES.json");

const governedRoots = ["packages/design-system/src", "bounded-contexts", "deployables"];
const sourceExtensions = new Set([".css", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const aliasPattern = /(?:^|[^A-Za-z0-9_-])(?:trust|deal|rating)(?:-soft|Soft)?(?:$|[^A-Za-z0-9_-])/g;

async function sourceFiles(rootDir) {
  const files = [];
  for (const root of governedRoots) files.push(...(await collectFiles(path.join(rootDir, root))));
  return files
    .filter((filePath) => sourceExtensions.has(path.extname(filePath)))
    .filter((filePath) => !filePath.includes(`${path.sep}node_modules${path.sep}`))
    .filter((filePath) => !/(?:\.test|\.spec)\.[^.]+$/i.test(filePath));
}

export async function collectSemanticAliasUsage(options = {}) {
  const rootDir = path.resolve(options.repoRoot ?? repoRoot);
  const readFile = options.readFile ?? ((filePath) => readFileSync(filePath, "utf8"));
  const usage = {};
  for (const filePath of await sourceFiles(rootDir)) {
    const content = readFile(filePath);
    const count = content.match(aliasPattern)?.length ?? 0;
    if (count > 0) usage[normalizeRelative(filePath, rootDir)] = count;
  }
  return usage;
}

function readLedger(ledgerPath = semanticAliasLedgerPath) {
  return JSON.parse(readFileSync(ledgerPath, "utf8"));
}

export async function checkSemanticAliasUsage(options = {}) {
  const ledger = options.ledger ?? readLedger(options.ledgerPath);
  const usage = await collectSemanticAliasUsage(options);
  const violations = [];
  for (const [file, count] of Object.entries(usage)) {
    const baseline = ledger.files?.[file];
    if (baseline === undefined) {
      violations.push(`${file} introduces legacy semantic aliases; use status or marketplace intent tokens instead.`);
    } else if (count > baseline) {
      violations.push(`${file} increased legacy semantic alias usage from ${baseline} to ${count}.`);
    }
  }
  for (const file of Object.keys(ledger.files ?? {})) {
    if (!(file in usage)) violations.push(`${file} is stale in the semantic alias ledger; regenerate it.`);
  }
  return { passed: violations.length === 0, usage, violations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const write = process.argv.includes("--write");
  const usage = await collectSemanticAliasUsage();
  if (write) {
    writeFileSync(
      semanticAliasLedgerPath,
      `${JSON.stringify({ version: 1, policy: { trust: "compatibility alias for verified buyer protection", deal: "compatibility alias for offer or savings intent", rating: "compatibility alias for review or reputation intent", rule: "Do not add new usage. Migrate existing files when their semantic intent is touched." }, files: usage }, null, 2)}\n`,
    );
    console.log(`Wrote ${path.relative(repoRoot, semanticAliasLedgerPath)} with ${Object.keys(usage).length} files.`);
    process.exit(0);
  }
  const result = await checkSemanticAliasUsage();
  if (!result.passed) {
    console.error("Design-system semantic-alias check failed:");
    for (const violation of result.violations) console.error(`- ${violation}`);
    process.exit(1);
  }
  console.log(`Design-system semantic-alias check passed for ${Object.keys(result.usage).length} files.`);
}
