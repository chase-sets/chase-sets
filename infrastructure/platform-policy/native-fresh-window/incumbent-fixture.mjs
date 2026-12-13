import assert from "node:assert/strict";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

// An optional installed checkout is useful for isolated Rust worktrees.
// When supplying it, verify the incumbent source and lock are exact first.
const root = process.argv[2];
if (root !== undefined && !isAbsolute(root)) throw new Error("Expected an absolute incumbent checkout.");
const moduleUrl = root
  ? pathToFileURL(join(root, "infrastructure/platform-policy/resolver.ts"))
  : new URL("../resolver.ts", import.meta.url);
const { createFreshPolicyWindowSource } = await import(moduleUrl.href);

const at = "2026-12-01T00:00:00.123Z";
const next = "2026-12-03T00:00:00.000Z";
const later = "2026-12-31T00:00:00.000Z";
const before = "2026-11-01T00:00:00.000Z";
const policyKey = "synthetic-clearance.window";
const row = (document_id, effective_from, effective_until, value) => ({
  document_id,
  effective_from,
  effective_until,
  value,
});
const bad = { hidden: true };
const good = (holdDays) => ({ holdDays });
const current = row("current", before, next, good(5));
const corpus = [
  [
    "uses first SQL tie and reads a different future snapshot",
    [
      [
        row("not-decoded-yet", next, null, bad),
        row("winning-tie", at, next, good(8)),
        row("losing-tie", at, next, bad),
      ],
      [row("later", later, null, good(11)), row("next", next, later, good(9)), row("ignored-current", at, next, bad)],
    ],
    "ok",
  ],
  [
    "end is exclusive and an equivalent offset start is inclusive",
    [[row("expired", at, at, bad), row("offset-start", "2026-11-30T19:00:00.1239-05:00", null, good(7))], []],
    "ok",
  ],
  [
    "fallback comes from its owner and second query can see upcoming rows",
    [[row("expired", before, at, bad)], [row("next", next, later, good(6))]],
    "ok",
  ],
  ["current read fails without fallback", [null], "currentRead"],
  ["upcoming read fails without leaking a partial answer", [[current], null], "upcomingRead"],
  ["only the winning current row is decoded", [[row("invalid-current", at, null, bad)]], "currentDecode"],
  [
    "unusable upcoming row fails the entire window",
    [[current], [row("invalid-upcoming", next, null, bad)]],
    "upcomingDecode",
  ],
];

let sql;
const cases = [];
for (const [name, reads, expected] of corpus) {
  let used = 0;
  const source = createFreshPolicyWindowSource(
    {
      async query(statement, parameters) {
        assert.deepEqual(parameters, [policyKey], name);
        assert.match(statement, /AND status = 'active'/, name);
        assert.match(statement, /ORDER BY effective_from DESC, updated_at DESC, document_id DESC/, name);
        sql ??= statement;
        assert.equal(statement, sql);
        assert.ok(used < reads.length, `${name}: unexpected third read or read after error`);
        const rows = reads[used++];
        if (rows === null) throw new Error("synthetic read failure");
        return { rows };
      },
    },
    {
      policyKey,
      defaultValue: good(2),
      decodeValue(raw) {
        if (!Number.isInteger(raw?.holdDays)) throw new Error("synthetic decode failure");
        return good(raw.holdDays);
      },
    },
  );
  let outcome;
  let window;
  try {
    window = await source.read(at);
    outcome = "ok";
  } catch (error) {
    const phase = used === 1 ? "current" : "upcoming";
    if (error.message === "synthetic read failure") outcome = phase + "Read";
    else if (error.message === "synthetic decode failure") outcome = phase + "Decode";
    else throw error;
  }
  assert.equal(outcome, expected, name);
  assert.equal(used, reads.length, name);
  cases.push({ name, reads, outcome, window });
}

process.stdout.write(JSON.stringify({ at, sql, cases }) + "\n");
