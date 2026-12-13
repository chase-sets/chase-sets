import assert from "node:assert/strict";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

// If using a separate installed checkout, verify its incumbent source and lock first.
const root = process.argv[2];
if (root !== undefined && !isAbsolute(root)) throw new Error("Expected an absolute incumbent checkout.");
const fromSettlement = (path) =>
  root
    ? pathToFileURL(join(root, "bounded-contexts/settlement", path))
    : new URL(`../../../../${path}`, import.meta.url);
const { createSettlementPublicPolicySources } = await import(
  fromSettlement("support/runtime-support/public-policy-sources.ts").href
);
const { settlementClearancePolicy } = await import(fromSettlement("features/wallets/domain/clearance-policy.ts").href);

const value = (baseClearanceDays, extendedClearanceDays, highValueThresholdAmount = "250.00") => ({
  baseClearanceDays,
  extendedClearanceDays,
  highValueThresholdAmount,
});
const defaultValue = settlementClearancePolicy.defaultValue;
const decodeInputs = [
  defaultValue,
  value(0, 0, "000000.0"),
  value(30, 30, "9999999999.99"),
  value("  0X2 ", "0o7", 250.5),
  value(true, "0b111", ["0008.30"]),
  value(null, [null], 0),
  value([], [[[2]]], "\uFEFF0050.7\u00A0"),
  value("\uFEFF", "+3.e0", "0000000000000000000009999999999.99"),
  value(".0", "7E+0", [17]),
  value(2, 7, -0.0),
  value("29.999999999999999", 30, 9999999999.99),
  value("0x0000000000000000000000000000000000000002", 7),
  { ...value(2, 7), unknown: "ignored" },
  value(2, 7, "10000000000.00"),
  value(2, 7, 0.000001),
  value(2, 7, null),
  value(2, 7, true),
  value(2, 7, [null]),
  value(2, 7, [250, 0]),
  value(2, 7, "-0.00"),
  value(2, 7, "+1"),
  value(2, 7, "1."),
  value(2, 7, ".01"),
  value(2, 7, "1e1"),
  value(2, 7, "1.001"),
  value(2, 7, "٢.٠٠"),
  value(2, 7, "\u0085250.00"),
  value(2, 7, "250.00\u0085"),
  value(-1, 7),
  value(1.5, 7),
  value(2, 31),
  value(8, 7),
  value(1, 0),
  value({}, 7),
  value([true], 7),
  value([1, 2], 7),
  value("0x+2", 7),
  value("+0b10", 7),
  value("0o8", 7),
  value("0x", 7),
  value("Infinity", 7),
  value("\u0085", 7),
  { extendedClearanceDays: 7, highValueThresholdAmount: "250" },
  { baseClearanceDays: 2, highValueThresholdAmount: "250" },
  { baseClearanceDays: 2, extendedClearanceDays: 7 },
  null,
  [],
];

const reason = (error) => {
  assert.equal(error.name, "SettlementDomainError");
  if (error.message.startsWith("Settlement clearance policy value")) return "Object";
  if (error.message.startsWith("Base clearance days")) return "BaseDays";
  if (error.message.startsWith("Extended clearance days must be at least")) return "ExtendedBeforeBase";
  if (error.message.startsWith("Extended clearance days")) return "ExtendedDays";
  if (error.message.startsWith("High-value threshold amount")) return "Threshold";
  throw error;
};
const decodeCases = decodeInputs.map((raw) => {
  try {
    return { raw, decoded: settlementClearancePolicy.decodeValue(raw) };
  } catch (error) {
    return { raw, error: reason(error) };
  }
});

const at = "2026-12-01T00:00:00.000Z";
const before = "2026-11-30T00:00:00.000Z";
const after = "2026-12-02T00:00:00.000Z";
const document = (value, effective_from, effective_until = null) => ({ value, effective_from, effective_until });
const active = document(value("0x3", [9], "0300.5"), before, after);
const future = document(value(4, 10, "350"), after);
const bad = document(value(4, 2), after);
const corpus = [
  ["owner-default-and-upcoming", [[document(value(1, 1), before, at)], [future]], "ok"],
  ["owner-current-and-upcoming", [[active], [future]], "ok"],
  ["current-read-refused", [null], "currentRead"],
  ["two-reads-without-partial-response", [[active], null], "upcomingRead"],
  ["invalid-owner-current", [[document(value(4, 2), before)]], "currentDecode:ExtendedBeforeBase"],
  ["invalid-owner-upcoming", [[active], [bad]], "upcomingDecode:ExtendedBeforeBase"],
];

let sql;
const policyKey = settlementClearancePolicy.policyKey;
const windowCases = [];
for (const [name, reads, expected] of corpus) {
  let used = 0;
  const source = createSettlementPublicPolicySources({
    async query(statement, parameters) {
      assert.deepEqual(parameters, [policyKey], name);
      assert.ok(used < reads.length, `${name}: too many reads`);
      sql ??= statement;
      assert.equal(statement, sql, name);
      const rows = reads[used++];
      if (rows === null) throw new Error("synthetic read failure");
      return { rows };
    },
  }).find((candidate) => candidate.policyKey === policyKey);
  assert.ok(source, "clearance must be exposed by the incumbent owner");
  let window;
  let outcome;
  try {
    window = await source.read(at);
    outcome = "ok";
  } catch (error) {
    const phase = used === 1 ? "current" : "upcoming";
    outcome = error.message === "synthetic read failure" ? `${phase}Read` : `${phase}Decode:${reason(error)}`;
  }
  assert.equal(outcome, expected, name);
  assert.equal(used, reads.length, name);
  windowCases.push({ name, reads, outcome, window });
}

process.stdout.write(JSON.stringify({ at, sql, policyKey, defaultValue, decodeCases, windowCases }) + "\n");
