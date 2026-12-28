import assert from "node:assert/strict";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

// An alternate installed checkout must match the owning sources and lockfile.
const [root] = process.argv.slice(2);
if (root !== undefined && !isAbsolute(root)) throw new Error("Expected an absolute incumbent checkout.");
const owner = (file) =>
  root
    ? pathToFileURL(join(root, "bounded-contexts/commercial-terms", file))
    : new URL(`../../../${file}`, import.meta.url);
const { marketplaceSalesFeeSchedulePolicy } = await import(
  owner("features/marketplace-sales-fee/domain/policy.ts").href
);
const { checkoutProcessingFeePolicy } = await import(owner("features/checkout-processing-fee/domain/policy.ts").href);
const { authenticityFeePolicy } = await import(owner("features/authenticity-fee/domain/policy.ts").href);
const { createCommercialTermsPublicPolicySources } = await import(
  owner("support/runtime-support/public-policy-sources.ts").href
);

const market = marketplaceSalesFeeSchedulePolicy.defaultValue;
const checkout = checkoutProcessingFeePolicy.defaultValue;
const authenticity = authenticityFeePolicy.defaultValue;
const marketEdit = {
  ...market,
  label: "\uFEFF Seller terms ",
  marketplaceSalesFeePercentageBps: [[" 0x1f4 "]],
  marketplaceSalesFeeFixedAmount: 0.29,
  marketplaceSalesFeeCapAmount: "00042.5",
  shippingAllowancePercentageBps: null,
};
const checkoutEdit = {
  ...checkout,
  enabledJurisdictions: [" us ", "ß", "Us", "ca"],
  base: { percentageBps: "0b101", fixedAmount: [" 2.50 "] },
  methodAdjustments: [
    { paymentMethodCategory: "platform-credit", percentageBpsDelta: -10000, fixedAmountDelta: "-9999999999.99" },
    { paymentMethodCategory: "card", percentageBpsDelta: 10000, fixedAmountDelta: "-000.0" },
  ],
};
const editBase = (changes) => ({ ...checkout, base: { ...checkout.base, ...changes } });
const editMethod = (changes) => ({
  ...checkout,
  methodAdjustments: [{ ...checkout.methodAdjustments[0], ...changes }],
});
const domain = "CommercialTermsDomainError";
const at = "2026-12-01T00:00:00.000Z";
const before = "2026-11-01T00:00:00.000Z";
const after = "2026-12-03T00:00:00.000Z";
const row = (value, effective_from, effective_until = null) => ({ value, effective_from, effective_until });
const unavailable = new Error("synthetic Commercial Terms owner read unavailable");
let statement;
const policies = [];
const check =
  (definition) =>
  ([name, raw, refusal]) => {
    if (!refusal) return { name, raw, value: definition.decodeValue(raw) };
    let failure;
    assert.throws(
      () => definition.decodeValue(raw),
      (error) => {
        failure = error;
        return error.name === refusal;
      },
      name,
    );
    return { name, raw, error: { name: failure.name, message: failure.message } };
  };
for (const [definition, active, revision, cases] of [
  [
    marketplaceSalesFeeSchedulePolicy,
    marketEdit,
    { ...market, shippingAllowancePercentageBps: "10000" },
    [
      [
        "Number(null) and boolean allowance",
        { ...market, marketplaceSalesFeePercentageBps: null, shippingAllowancePercentageBps: true },
      ],
      ["JavaScript label string", { ...market, label: [1e21, [null, true], 1e-7, {}] }],
      ["cap contract maximum", { ...market, marketplaceSalesFeeCapAmount: 9999999999.99, extra: "private" }],
      ["large zero prefix in radix text", { ...market, marketplaceSalesFeePercentageBps: `0x${"0".repeat(40)}f` }],
      ["root required", null, domain],
      ["blank label", { ...market, label: "\uFEFF\u3000" }, domain],
      ["missing percentage is not zero", { ...market, marketplaceSalesFeePercentageBps: undefined }, domain],
      ["percentage fractional", { ...market, marketplaceSalesFeePercentageBps: 2.5 }, domain],
      ["percentage too low", { ...market, marketplaceSalesFeePercentageBps: -1 }, domain],
      [
        "finite huge radix percentage",
        { ...market, marketplaceSalesFeePercentageBps: `0x7${"f".repeat(255)}` },
        domain,
      ],
      ["radix percentage overflows", { ...market, marketplaceSalesFeePercentageBps: `0x${"f".repeat(256)}` }, domain],
      ["signed radix is not a number", { ...market, marketplaceSalesFeePercentageBps: "-0x8" }, domain],
      ["invalid late coercion", { ...market, marketplaceSalesFeePercentageBps: [1, { toString: 5 }] }, "TypeError"],
      ["fixed amount cannot be a radix literal", { ...market, marketplaceSalesFeeFixedAmount: "0x8" }, domain],
      ["cap must be positive", { ...market, marketplaceSalesFeeCapAmount: 0 }, domain],
      ["last validation is shipping allowance", { ...market, shippingAllowancePercentageBps: "10001" }, domain],
    ],
  ],
  [
    checkoutProcessingFeePolicy,
    checkoutEdit,
    { ...checkout, methodAdjustments: [] },
    [
      ["base null bps and exact decimal", editBase({ percentageBps: null, fixedAmount: 0.29 })],
      ["coerce base percentage only", editBase({ percentageBps: [["0o10"]] })],
      ["root required", [], domain],
      ["jurisdictions cannot be empty", { ...checkout, enabledJurisdictions: [] }, domain],
      ["jurisdictions require strings", { ...checkout, enabledJurisdictions: [8] }, domain],
      ["jurisdictions require two ASCII letters", { ...checkout, enabledJurisdictions: ["USA"] }, domain],
      ["base required", { ...checkout, base: null }, domain],
      ["array base reaches percentage refusal", { ...checkout, base: [] }, domain],
      ["method list required", { ...checkout, methodAdjustments: null }, domain],
      ["each method must be an object", { ...checkout, methodAdjustments: [null] }, domain],
      ["array adjustment reaches category refusal", { ...checkout, methodAdjustments: [[]] }, domain],
      ["unknown category", editMethod({ paymentMethodCategory: "Card" }), domain],
      ["delta bps is not a coercion", editMethod({ percentageBpsDelta: "1" }), domain],
      ["delta bps range", editMethod({ percentageBpsDelta: -10001 }), domain],
      ["delta money is a string", editMethod({ fixedAmountDelta: -2 }), domain],
      ["delta money does not allow plus", editMethod({ fixedAmountDelta: "+2.00" }), domain],
      [
        "repeated category",
        { ...checkout, methodAdjustments: [checkout.methodAdjustments[0], checkout.methodAdjustments[0]] },
        domain,
      ],
      [
        "validate all methods before duplicate check",
        {
          ...checkout,
          methodAdjustments: [
            checkout.methodAdjustments[0],
            checkout.methodAdjustments[0],
            { ...checkout.methodAdjustments[2], fixedAmountDelta: "2.000" },
          ],
        },
        domain,
      ],
    ],
  ],
]) {
  const key = definition.policyKey;
  const checks = [["launch", definition.defaultValue], ["active", active], ["revision", revision], ...cases].map(
    check(definition),
  );
  const current = row(active, at, after);
  const expired = row([], before, at);
  const windows = [];
  for (const [name, reads, phase] of [
    ["inclusive start and independent upcoming read", [[row([], after), current, expired], [row(revision, after)]]],
    ["exclusive end and compiled fallback", [[expired], []]],
    ["invalid current", [[row([], before)]], "current-decode"],
    ["invalid upcoming", [[current], [row([], after)]], "upcoming-decode"],
    ["first read refused", [null], "current-read"],
    ["second read refused", [[current], null], "upcoming-read"],
  ]) {
    let used = 0;
    const source = createCommercialTermsPublicPolicySources({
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
const band = authenticity.bands[0];
const bands = (...changes) => ({ ...authenticity, bands: changes.map((change) => ({ ...band, ...change })) });
policies.push({
  key: authenticityFeePolicy.policyKey,
  defaultValue: authenticity,
  checks: [
    ["launch", authenticity],
    [
      "coerced amounts and percentage",
      {
        optInThresholdAmount: [" 0042.5 "],
        bands: [
          {
            minOrderValueAmount: 0,
            category: "any",
            flatAmount: ["8"],
            percentageBps: "0x64",
            capAmount: 1e3,
            extra: 1,
          },
        ],
      },
    ],
    ["retired bands go", bands({ category: "raw" }, {}, { category: "graded" })],
    ["nothing but retired bands", bands({ category: "raw" })],
    ["two bands", bands({}, { minOrderValueAmount: "500" })],
    ["root required", [], domain],
    ["threshold required", { bands: [band] }, domain],
    ["threshold comes before the bands", { optInThresholdAmount: "1.234", bands: [] }, domain],
    ["threshold cannot be read", { ...authenticity, optInThresholdAmount: { toString: 1 } }, "TypeError"],
    ["bands must be a list", { ...authenticity, bands: { 0: band } }, domain],
    ["bands cannot be empty", { ...authenticity, bands: [] }, domain],
    ["a band is an object", { ...authenticity, bands: [band, "any"] }, domain],
    ["a list is a band without fields", { ...authenticity, bands: [[]] }, domain],
    ["minimum missing", bands({ minOrderValueAmount: null }), domain],
    ["minimum below zero", bands({ minOrderValueAmount: "-1.00" }), domain],
    ["minimum comes before the category", bands({ minOrderValueAmount: "", category: "sealed" }), domain],
    ["category unknown", bands({ category: "sealed", flatAmount: "" }), domain],
    ["category is not coerced", bands({ category: ["any"] }), domain],
    ["flat amount invalid", bands({ flatAmount: "8,00" }), domain],
    ["percentage missing", bands({ percentageBps: undefined }), domain],
    ["percentage too high", bands({ percentageBps: 10001 }), domain],
    ["cap must be positive", bands({ capAmount: "0.00" }), domain],
    ["a retired band is checked as well", bands({}, { category: "raw", capAmount: "" }), domain],
    ["minimum repeated once read", bands({ minOrderValueAmount: "5" }, { minOrderValueAmount: "5.00" }), domain],
    ["retired bands cannot repeat either", bands({}, { category: "raw" }, { category: "raw" }), domain],
  ].map(check(authenticityFeePolicy)),
  windows: [],
});
// The TypeScript also asks for the version of each document, which a window has no use for.
statement = statement.replace(", stream_version::text", "");
process.stdout.write(JSON.stringify({ at, statement, policies }));
