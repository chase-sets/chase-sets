import assert from "node:assert/strict";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

// An alternate installed checkout must match the owning sources and lockfile.
const [root] = process.argv.slice(2);
if (root !== undefined && !isAbsolute(root)) throw new Error("Expected an absolute incumbent checkout.");
const owner = (file) =>
  root
    ? pathToFileURL(join(root, "bounded-contexts/settlement", file))
    : new URL(`../../../../${file}`, import.meta.url);
const { settlementPayoutBoundsPolicy, settlementPayoutFeePolicy } = await import(
  owner("features/payouts/domain/payout-policy.ts").href
);
const { createSettlementPublicPolicySources } = await import(
  owner("support/runtime-support/public-policy-sources.ts").href
);

const at = "2026-12-01T00:00:00.000Z";
const before = "2026-11-01T00:00:00.000Z";
const after = "2026-12-03T00:00:00.000Z";
const latest = "2026-12-04T00:00:00.000Z";
const row = (value, effective_from, effective_until = null) => ({ value, effective_from, effective_until });
const unavailable = new Error("synthetic Settlement owner read unavailable");
const domain = "SettlementDomainError";
const bounds = { currencyCode: " USD ", minimumAmount: 0, maximumAmount: "00020.1" };
const fee = {
  label: "\uFEFFPayout cost ",
  percentageBps: 1_000,
  fixedAmount: "05",
  firstPayoutOfMonthFixedAmount: "0.0",
};
let statement;
const policies = [];
for (const [definition, active, revision, cases] of [
  [
    settlementPayoutBoundsPolicy,
    bounds,
    { minimumAmount: [["00001.23"]], maximumAmount: 9999999999.99 },
    [
      ["null defaults to USD only", { ...bounds, currencyCode: null }],
      ["exact equal endpoints", { currencyCode: ["usd"], minimumAmount: 0.29, maximumAmount: "0.29" }],
      ["ignore unknown fields", { ...bounds, privateNote: "owner only" }],
      ["long zero prefix", { ...bounds, maximumAmount: `${"0".repeat(40)}1.9` }],
      ["require record", [], domain],
      ["require USD", { ...bounds, currencyCode: "eur" }, domain],
      ["missing minimum", { maximumAmount: "20" }, domain],
      ["zero maximum", { ...bounds, maximumAmount: 0 }, domain],
      ["inverted limits", { ...bounds, minimumAmount: "20.11" }, domain],
      ["maximum above contract", { ...bounds, maximumAmount: "10000000000.00" }, domain],
      ["refuse excess precision", { ...bounds, maximumAmount: 20.001 }, domain],
      ["refuse sign", { ...bounds, minimumAmount: "-0.00" }, domain],
      ["refuse exponent syntax in string", { ...bounds, maximumAmount: "1e2" }, domain],
      ["coercion error", { ...bounds, maximumAmount: [1, { toString: false }] }, "TypeError"],
    ],
  ],
  [
    settlementPayoutFeePolicy,
    fee,
    { ...fee, percentageBps: 0, firstPayoutOfMonthFixedAmount: "5.00" },
    [
      ["fixed money retains decimal cents", { ...fee, fixedAmount: "0.29" }],
      [
        "exact accepted owner keys are independent of order",
        {
          firstPayoutOfMonthFixedAmount: "4.9",
          fixedAmount: "0",
          percentageBps: 12,
          label: " Fee ",
        },
      ],
      ["require record", null, domain],
      ["require the first monthly amount", { label: "Fee", percentageBps: 5, fixedAmount: "0" }, domain],
      ["refuse unknown keys", { ...fee, privateNote: "owner only" }, domain],
      ["strict label type", { ...fee, label: 1 }, domain],
      ["strict bps type", { ...fee, percentageBps: "5" }, domain],
      ["whole bps only", { ...fee, percentageBps: 1.5 }, domain],
      ["bps upper bound", { ...fee, percentageBps: 1_001 }, domain],
      ["strict money type", { ...fee, fixedAmount: 1 }, domain],
      ["strict monthly type", { ...fee, firstPayoutOfMonthFixedAmount: 1 }, domain],
      ["fixed above cap", { ...fee, fixedAmount: "5.01" }, domain],
      ["monthly above cap", { ...fee, firstPayoutOfMonthFixedAmount: "5.01" }, domain],
      ["money requires leading digit", { ...fee, fixedAmount: ".25" }, domain],
      ["empty label after JS trim", { ...fee, label: "\uFEFF \u00a0" }, domain],
    ],
  ],
]) {
  const key = definition.policyKey;
  const decode = definition.decodeValue;
  const checks = [["launch", definition.defaultValue], ["revision", revision], ["active", active], ...cases].map(
    ([name, raw, refusal]) => {
      if (!refusal) return { name, raw, value: decode(raw) };
      let failure;
      assert.throws(
        () => decode(raw),
        (error) => {
          failure = error;
          return error.name === refusal;
        },
        name,
      );
      return { name, raw, error: { name: failure.name, message: failure.message } };
    },
  );
  const current = row(active, at, after);
  const expired = row([], before, at);
  const windows = [];
  for (const [name, reads, phase] of [
    ["inclusive start and independent upcoming query", [[row([], latest), current, expired], [row(revision, after)]]],
    ["exclusive end and compiled fallback", [[expired], []]],
    ["invalid current", [[row([], before)]], "current-decode"],
    ["invalid upcoming", [[current], [row([], after)]], "upcoming-decode"],
    ["first read refused", [null], "current-read"],
    ["second read refused", [[current], null], "upcoming-read"],
  ]) {
    let used = 0;
    const source = createSettlementPublicPolicySources({
      async query(sql, params) {
        assert.deepEqual(params, [key]);
        statement ??= sql;
        assert.equal(sql, statement);
        assert.ok(used < reads.length, name);
        const rows = reads[used++];
        if (rows === null) throw unavailable;
        return { rows };
      },
    }).find((source) => source.policyKey === key);
    assert.ok(source);
    if (phase) {
      await assert.rejects(
        () => source.read(at),
        phase.endsWith("-read") ? (error) => error === unavailable : { name: domain, message: /must be an object/ },
        name,
      );
      windows.push({ name, reads, phase });
    } else {
      windows.push({ name, reads, value: await source.read(at) });
    }
    assert.equal(used, reads.length, name);
  }
  policies.push({ key, defaultValue: definition.defaultValue, checks, windows });
}
process.stdout.write(JSON.stringify({ at, statement, policies }));
