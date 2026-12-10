import { readFileSync, writeFileSync } from "node:fs";
import { publicPolicyValueWhitelist } from "../../domain/public-policy-value-whitelist.mjs";

const keys = new Set();
const rows = publicPolicyValueWhitelist.map(({ key, policyKey, type, currency, selector }) => {
  if (keys.has(key)) throw new Error("Duplicate public policy permission.");
  keys.add(key);
  return JSON.stringify({ key, policyKey, type, currency, selector });
});
const target = new URL("./permissions.generated.jsonl", import.meta.url);
const expected = rows.join("\n") + "\n";
if (process.argv.slice(2).join(" ") === "--check") {
  if (readFileSync(target, "utf8").replaceAll("\r\n", "\n") !== expected) {
    throw new Error("Native public-policy permissions are out of date.");
  }
  process.stdout.write(`${rows.length} native permissions match the canonical whitelist.\n`);
} else if (process.argv.length === 2) {
  writeFileSync(target, expected);
} else {
  throw new Error("Usage: node generate-permissions.mjs [--check]");
}
