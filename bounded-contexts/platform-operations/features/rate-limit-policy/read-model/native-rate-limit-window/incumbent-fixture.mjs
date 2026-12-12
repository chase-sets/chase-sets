import assert from "node:assert/strict";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

// An alternate installed checkout must match the owning sources and lockfile.
const [root] = process.argv.slice(2);
if (root !== undefined && !isAbsolute(root)) throw new Error("Expected an absolute incumbent checkout.");
const owner = (file) =>
  root
    ? pathToFileURL(join(root, "bounded-contexts/platform-operations", file))
    : new URL(`../../../../${file}`, import.meta.url);
const { rateLimitPolicy } = await import(owner("features/rate-limit-policy/domain/rate-limit-policy.ts").href);
const { createPlatformOperationsPublicPolicySources } = await import(
  owner("support/runtime-support/public-policy-sources.ts").href
);

const configured = {
  incidentMultiplier: " .5e0 ",
  surfaces: {
    " search ": { max: ["0x20"], windowMs: [["0b1111101000"]], disabled: false },
    checkout: { max: true, windowMs: "0o250630000", disabled: true },
  },
};
const limits = { incidentMultiplier: "10", surfaces: { jobs: { max: "1e6", windowMs: 86_400_000 } } };
const decode = (raw) => rateLimitPolicy.decodeValue(raw);
const cases = [
  ["compiled default", {}],
  ["null means omitted", { incidentMultiplier: null, surfaces: { search: { max: null, disabled: null } } }],
  ["null surfaces", { surfaces: null }],
  ["both endpoints and plain fields", limits],
  ["lower multiplier", { incidentMultiplier: ".1" }],
  ["JS coercion and trimmed keys", configured],
  ["true is one", { incidentMultiplier: true, surfaces: { search: { max: true } } }],
  ["Unicode JS whitespace", { incidentMultiplier: "\uFEFF1\u2029", surfaces: { "\u00a0search ": {} } }],
  ["unrelated keys dropped", { note: 8, surfaces: { search: { notes: { max: 2 } } } }],
  ["ordered alias collision", { surfaces: { " 1": { max: 7 }, 1: { max: 2 }, "1 ": { max: 3 } } }],
  ["index key wins enumeration even if inserted later", JSON.parse('{"surfaces":{" 1":{"max":7},"1":{"max":2}}}')],
  ["u32 max is not an index", JSON.parse('{"surfaces":{" 4294967295":{"max":7},"4294967295":{"max":2}}}')],
  ["prototype key is not serialized", { surfaces: { ["__proto__"]: { disabled: true }, constructor: {} } }],
  ["pathological but valid long radix literal", { surfaces: { search: { max: `0x${"0".repeat(40)}1` } } }],
  ["root is an array", [], "RateLimitPolicyDomainError"],
  ["root is null", null, "RateLimitPolicyDomainError"],
  ["multiplier lower bound", { incidentMultiplier: false }, "RateLimitPolicyDomainError"],
  ["multiplier upper bound", { incidentMultiplier: 10.01 }, "RateLimitPolicyDomainError"],
  ["multi-element array is not a number", { incidentMultiplier: [1, 2] }, "RateLimitPolicyDomainError"],
  ["coercion throws", { incidentMultiplier: { toString: "1" } }, "TypeError"],
  ["array evaluation must not skip invalid coercion", { incidentMultiplier: [1, { toString: null }] }, "TypeError"],
  ["surfaces must be a record", { surfaces: [] }, "RateLimitPolicyDomainError"],
  ["empty trimmed key", { surfaces: { " \uFEFF": {} } }, "RateLimitPolicyDomainError"],
  ["override must be an object", { surfaces: { search: null } }, "RateLimitPolicyDomainError"],
  ["invalid prototype override still refuses", { surfaces: { ["__proto__"]: false } }, "RateLimitPolicyDomainError"],
  ["window lower bound", { surfaces: { search: { windowMs: 999 } } }, "RateLimitPolicyDomainError"],
  ["window upper bound", { surfaces: { search: { windowMs: 86_400_001 } } }, "RateLimitPolicyDomainError"],
  ["max rejects fraction", { surfaces: { search: { max: "1.1" } } }, "RateLimitPolicyDomainError"],
  ["max upper bound", { surfaces: { search: { max: 1_000_001 } } }, "RateLimitPolicyDomainError"],
  ["signed radix rejected", { surfaces: { search: { max: "0x+f" } } }, "RateLimitPolicyDomainError"],
  ["disabled is not coerced", { surfaces: { search: { disabled: 0 } } }, "RateLimitPolicyDomainError"],
].map(([name, raw, errorName]) => {
  if (!errorName) return { name, raw, value: decode(raw) };
  let expected;
  assert.throws(
    () => decode(raw),
    (error) => {
      expected = error;
      return error.name === errorName;
    },
    name,
  );
  return { name, raw, error: { name: expected.name, message: expected.message } };
});

const key = rateLimitPolicy.policyKey;
const at = "2026-12-01T00:00:00.000Z";
const before = "2026-11-01T00:00:00.000Z";
const earlier = "2026-10-01T00:00:00.000Z";
const after = "2026-12-03T00:00:00.000Z";
const latest = "2026-12-04T00:00:00.000Z";
const row = (value, effective_from, effective_until = null) => ({ value, effective_from, effective_until });
const current = row(configured, at, after);
const expiredBad = row([], before, at);
const invalid = { incidentMultiplier: 11 };
const unavailable = new Error("synthetic owner read unavailable");
const windows = [];
let statement;
for (const [name, reads, failure] of [
  [
    "inclusive start, loses invalid older revision, second query is independent",
    [
      [row([], after), current, row([], earlier)],
      [row(limits, latest), row({}, after), expiredBad],
    ],
  ],
  ["exclusive end exposes the compiled fallback", [[expiredBad], []]],
  ["invalid current short-circuits the upcoming read", [[row(invalid, before)]], "current-decode"],
  ["invalid upcoming denies the entire response", [[current], [row(invalid, after)]], "upcoming-decode"],
  ["first owner error is not a fallback", [null], "current-read"],
  ["second owner error refuses the current value too", [[current], null], "upcoming-read"],
]) {
  let used = 0;
  const source = createPlatformOperationsPublicPolicySources({
    async query(sql, params) {
      assert.deepEqual(params, [key], name);
      statement ??= sql;
      assert.equal(sql, statement, name);
      assert.ok(used < reads.length, name);
      const rows = reads[used++];
      if (rows === null) throw unavailable;
      return { rows };
    },
  }).find((source) => source.policyKey === key);
  assert.ok(source);
  if (!failure) {
    windows.push({ name, reads, value: await source.read(at) });
  } else {
    await assert.rejects(
      () => source.read(at),
      failure.endsWith("-read")
        ? (error) => error === unavailable
        : { name: "RateLimitPolicyDomainError", message: /incident multiplier/ },
      name,
    );
    windows.push({ name, reads, failure });
  }
  assert.equal(used, reads.length, name);
}
process.stdout.write(
  JSON.stringify({ key, at, statement, defaultValue: rateLimitPolicy.defaultValue, cases, windows }),
);
