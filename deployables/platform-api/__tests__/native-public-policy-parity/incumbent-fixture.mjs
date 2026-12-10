import assert from "node:assert/strict";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

// The optional installed checkout must match the source closure and lockfile.
const [root] = process.argv.slice(2);
if (root !== undefined && !isAbsolute(root)) throw new Error("Expected an absolute incumbent checkout.");
const load = (file) =>
  import((root ? pathToFileURL(join(root, file)) : new URL(`../../../../${file}`, import.meta.url)).href);
const commercial = "bounded-contexts/commercial-terms";
const settlement = "bounded-contexts/settlement";
const operations = "bounded-contexts/platform-operations";
const [
  { createCommercialTermsPublicPolicySources },
  { createSettlementPublicPolicySources },
  { createPlatformOperationsPublicPolicySources },
  { marketplaceSalesFeeSchedulePolicy: marketplace },
  { checkoutProcessingFeePolicy: checkout },
  { settlementClearancePolicy: clearance },
  { settlementPayoutBoundsPolicy: bounds, settlementPayoutFeePolicy: fee },
  { rateLimitPolicy: limits },
  { supportDeadlinePublicPolicy: deadlines },
  { createPublicPolicyValuesRuntime, createPublicPolicyValuesRoutes },
  { errorHandler },
] = await Promise.all([
  ...[commercial, settlement, operations].map((owner) =>
    load(`${owner}/support/runtime-support/public-policy-sources.ts`),
  ),
  load(`${commercial}/features/marketplace-sales-fee/domain/policy.ts`),
  load(`${commercial}/features/checkout-processing-fee/domain/policy.ts`),
  load(`${settlement}/features/wallets/domain/clearance-policy.ts`),
  load(`${settlement}/features/payouts/domain/payout-policy.ts`),
  load(`${operations}/features/rate-limit-policy/domain/rate-limit-policy.ts`),
  load(`${operations}/features/support-requests/domain/support-deadline-policy.ts`),
  load("bounded-contexts/public-presence/features/help/api/public-policy-values.ts"),
  load("infrastructure/platform-runtime/error-handler.ts"),
]);
const at = "2026-12-01T00:00:00.000Z";
const before = "2026-11-01T00:00:00.000Z";
const after = "2026-12-03T00:00:00.000Z";
const latest = "2026-12-04T00:00:00.000Z";
const path = "/api/public-presence/policy-values?asOf=1999-01-01&policyKey=internal";
const owners = {
  commercial: { bind: createCommercialTermsPublicPolicySources, policies: [marketplace, checkout] },
  settlement: { bind: createSettlementPublicPolicySources, policies: [clearance, bounds, fee] },
  operations: { bind: createPlatformOperationsPublicPolicySources, policies: [limits, deadlines] },
};
const definitions = Object.values(owners).flatMap(({ policies }) => policies);
const home = Object.fromEntries(
  Object.entries(owners).flatMap(([owner, { policies }]) => policies.map(({ policyKey }) => [policyKey, owner])),
);
const row = (value, effective_from, effective_until = null) => ({ value, effective_from, effective_until });
const launch = Object.fromEntries(definitions.map(({ policyKey }) => [policyKey, [[], []]]));
const configure = (definition, changes) => ({ ...definition.defaultValue, ...changes });
const privateText = "fixture-private-not-for-public-wire";
const current = {
  [marketplace.policyKey]: configure(marketplace, { label: privateText, marketplaceSalesFeePercentageBps: "0x23c" }),
  [checkout.policyKey]: configure(checkout, { base: { percentageBps: "325", fixedAmount: "0.45" } }),
  [clearance.policyKey]: configure(clearance, { baseClearanceDays: ["3"], extendedClearanceDays: 10 }),
  [bounds.policyKey]: configure(bounds, { minimumAmount: 8.1, maximumAmount: "20000" }),
  [fee.policyKey]: configure(fee, { label: privateText, percentageBps: 123, fixedAmount: "0.05" }),
  [limits.policyKey]: {
    incidentMultiplier: "2",
    surfaces: {
      "public-presence.waitlist.submit": { max: 5, windowMs: 123000 },
      [privateText]: { max: 23 },
    },
  },
  [deadlines.policyKey]: configure(deadlines, {
    "product-not-received": { ...deadlines.defaultValue["product-not-received"], sellerResponseHours: [["40"]] },
  }),
};
const configured = Object.fromEntries(
  definitions.map(({ policyKey, defaultValue }) => [
    policyKey,
    [
      [row([], after), row(current[policyKey], at, after), row([], before, at)],
      [row(defaultValue, latest), row(current[policyKey], after), row([], before, at)],
    ],
  ]),
);
const override = (definition, reads) => ({ ...configured, [definition.policyKey]: reads });
const badCurrent = (definition, value, status = 400) => [
  override(definition, [[row(value, before)]]),
  status,
  definition.policyKey,
  1,
];
const badFuture = (definition, value) => [
  override(definition, [[row(current[definition.policyKey], before)], [row(value, after)]]),
  400,
  definition.policyKey,
  2,
];
const corpus = [
  ["compiled defaults across all seven owner keys", launch, 200],
  ["effective owner revisions, two futures and private fields", configured, 200],
  ["Commercial Terms current codec refusal", ...badCurrent(marketplace, { label: " " })],
  [
    "Settlement clearance current codec refusal",
    ...badCurrent(clearance, configure(clearance, { baseClearanceDays: 20 })),
  ],
  ["Settlement payout fee current codec refusal", ...badCurrent(fee, configure(fee, { fixedAmount: "5.01" }))],
  ["Platform Operations deadline current codec refusal", ...badCurrent(deadlines, {})],
  ["Platform Operations rate limit future refusal", ...badFuture(limits, { incidentMultiplier: 0 })],
  [
    "Clearance coercion is an internal error",
    ...badCurrent(clearance, configure(clearance, { baseClearanceDays: [1, { toString: null }] }), 500),
  ],
  [
    "Support hours coercion is an internal error",
    ...badCurrent(
      deadlines,
      configure(deadlines, {
        "product-not-received": {
          ...deadlines.defaultValue["product-not-received"],
          sellerResponseHours: { toString: null },
        },
      }),
      500,
    ),
  ],
  [
    "valid owner value but incomplete public projection",
    override(checkout, [[row(configure(checkout, { methodAdjustments: [] }), at)], []]),
    500,
    checkout.policyKey,
    2,
  ],
  ["first owner read refused", override(bounds, [null]), 500, bounds.policyKey, 1],
  ["second owner read refused", override(fee, [[row(current[fee.policyKey], at)], null]), 500, fee.policyKey, 2],
];
const cases = [];
let statement;
for (const [name, rows, status, failureKey, failureReads] of corpus) {
  let expected;
  for (const method of ["GET", "HEAD"]) {
    const calls = new Map();
    const sources = Object.entries(owners).flatMap(([owner, { bind }]) =>
      bind({
        async query(sql, bindings) {
          const [key] = bindings;
          assert.deepEqual(bindings, [key], `${name}: expected one exact owner key`);
          assert.equal(home[key], owner, `${name}: wrong owner`);
          statement ??= sql;
          assert.equal(sql, statement);
          const index = calls.get(key) ?? 0;
          assert.ok(index < rows[key].length, `${name}: unexpected owner query`);
          calls.set(key, index + 1);
          const read = rows[key][index];
          if (read === null) throw unavailable;
          return { rows: read };
        },
      }),
    );
    const runtime = createPublicPolicyValuesRuntime(sources);
    const routes = createPublicPolicyValuesRoutes({ read: () => runtime.read(at) });
    const app = new routes.constructor().route("/api/public-presence", routes);
    app.onError(errorHandler);
    const log = console.error;
    let diagnostics = 0;
    console.error = () => diagnostics++;
    let response;
    try {
      response = await app.request(path, { method });
    } finally {
      console.error = log;
    }
    assert.equal(response.status, status, name);
    assert.equal(diagnostics, status === 500 ? 1 : 0, name);
    if (status === 200) assert.deepEqual([...calls].sort(), definitions.map(({ policyKey }) => [policyKey, 2]).sort());
    if (failureKey) assert.equal(calls.get(failureKey), failureReads, name);
    const contentType = response.headers.get("Content-Type");
    const cacheControl = response.headers.get("Cache-Control");
    if (method === "GET") {
      const body = await response.json();
      if (status === 200) {
        assert.equal(body.resolvedAt, at);
        assert.equal(Object.keys(body.values).length, 29);
        assert.ok(!JSON.stringify(body).includes(privateText));
        assert.equal(cacheControl, "no-store");
      } else if (status === 500) {
        assert.deepEqual(body, { error: { code: "internal_error", message: "Internal server error." } });
      }
      expected = { status, contentType, cacheControl, body };
    } else {
      assert.equal(await response.text(), "", name);
      assert.equal(contentType, expected.contentType, name);
      assert.equal(cacheControl, expected.cacheControl, name);
    }
  }
  cases.push({ name, rows, failureKey, failureReads, ...expected });
}
process.stdout.write(JSON.stringify({ at, path, home, statement, cases }));
