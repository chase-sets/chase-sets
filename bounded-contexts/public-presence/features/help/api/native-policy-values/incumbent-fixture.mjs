import assert from "node:assert/strict";
import { createPublicPolicyValuesRoutes, createPublicPolicyValuesRuntime } from "../public-policy-values.ts";

const at = "2026-12-01T00:00:00.000Z";
const effectiveFrom = "2026-11-01T00:00:00.000Z";
const feeSchedule = {
  marketplaceSalesFeePercentageBps: 523,
  marketplaceSalesFeeFixedAmount: "0.00",
  marketplaceSalesFeeCapAmount: "25.00",
  shippingAllowancePercentageBps: 490,
  privateField: "not-public-fixture-data",
};
const sources = {
  "commercial-terms.marketplace-sales-fee-schedule": {
    current: { value: feeSchedule, effectiveFrom },
    upcoming: [
      {
        value: { ...feeSchedule, marketplaceSalesFeePercentageBps: 540 },
        effectiveFrom: "2026-12-09T00:00:00.000Z",
        effectiveUntil: null,
      },
      {
        value: { ...feeSchedule, marketplaceSalesFeePercentageBps: 530 },
        effectiveFrom: "2026-12-03T00:00:00.000Z",
        effectiveUntil: "2026-12-09T00:00:00.000Z",
      },
    ],
  },
  "commercial-terms.checkout-processing-fee": {
    current: {
      value: {
        base: { percentageBps: 290, fixedAmount: "0.30" },
        methodAdjustments: [
          { paymentMethodCategory: "card", percentageBpsDelta: 0, fixedAmountDelta: "0.00" },
          { paymentMethodCategory: "bank-account", percentageBpsDelta: -240, fixedAmountDelta: "-0.30" },
          { paymentMethodCategory: "platform-credit", percentageBpsDelta: -290, fixedAmountDelta: "-0.30" },
        ],
      },
      effectiveFrom: null,
    },
    upcoming: [],
  },
  "settlement.clearance-window": {
    current: {
      value: { baseClearanceDays: 2, extendedClearanceDays: 7, highValueThresholdAmount: "250.00" },
      effectiveFrom,
    },
    upcoming: [],
  },
  "settlement.payout-bounds": {
    current: { value: { minimumAmount: "5.00", maximumAmount: "10000.00" }, effectiveFrom },
    upcoming: [],
  },
  "settlement.payout-fee": {
    current: {
      value: { percentageBps: 22, fixedAmount: "0.25", firstPayoutOfMonthFixedAmount: "0.00" },
      effectiveFrom,
    },
    upcoming: [],
  },
  "platform-operations.rate-limits": {
    current: { value: { incidentMultiplier: 1, surfaces: { "internal.admin": { disabled: true } } }, effectiveFrom },
    upcoming: [],
  },
  "platform-operations.support-deadlines": {
    current: {
      value: {
        "product-not-received": { sellerResponseHours: 48, supportReviewHours: 24, postDeliveryOpenWindowDays: 30 },
        "product-not-as-described": { sellerResponseHours: 48 },
        "product-damaged": { sellerResponseHours: 48 },
        "wrong-product-received": { sellerResponseHours: 48 },
        "missing-products": { sellerResponseHours: 48 },
        "return-request": { sellerResponseHours: 48 },
        "buyer-cancel-request": { sellerResponseHours: 24 },
      },
      effectiveFrom,
    },
    upcoming: [],
  },
};

const overrides = structuredClone(sources);
overrides["platform-operations.rate-limits"].current.value = {
  incidentMultiplier: 2,
  surfaces: { "public-presence.waitlist.submit": { max: 5, windowMs: 123000, privateNote: "not-public-fixture-data" } },
};
const missing = structuredClone(sources);
delete missing["settlement.payout-fee"];
const malformed = structuredClone(sources);
delete malformed["commercial-terms.checkout-processing-fee"].current.value.base.fixedAmount;
const invalidFuture = structuredClone(sources);
invalidFuture["commercial-terms.marketplace-sales-fee-schedule"].upcoming[1].value.marketplaceSalesFeeFixedAmount = {};
const corpus = [
  ["defaults, future ordering, signed fee deltas and null starts", sources, 200],
  ["rate override and rounding", overrides, 200],
  ["missing policy owner", missing, 500],
  ["missing derived charge", malformed, 500],
  ["unusable future value", invalidFuture, 500],
];

const cases = [];
for (const [name, snapshots, status] of corpus) {
  const reads = [];
  const runtime = createPublicPolicyValuesRuntime(
    Object.entries(snapshots).map(([policyKey, snapshot]) => ({
      policyKey,
      async read(asOf) {
        reads.push([policyKey, asOf]);
        return snapshot;
      },
    })),
  );
  // Exercise the real route; replace only the server clock for a reproducible fixture.
  const app = createPublicPolicyValuesRoutes({ read: () => runtime.read(at) });
  app.onError((_error, c) => c.text("unavailable", 500));
  const response = await app.request("http://localhost/policy-values");
  assert.equal(response.status, status, name);
  if (status === 200) {
    assert.deepEqual(
      reads.sort(),
      Object.keys(snapshots)
        .sort()
        .map((key) => [key, at]),
    );
    const body = await response.json();
    assert.equal(Object.keys(body.values).length, 29);
    assert.ok(!JSON.stringify(body).includes("not-public-fixture-data"));
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    cases.push({ name, snapshots, status, body, cacheControl: response.headers.get("Cache-Control") });
  } else {
    cases.push({ name, snapshots, status });
  }
}
process.stdout.write(JSON.stringify({ at, cases }) + "\n");
