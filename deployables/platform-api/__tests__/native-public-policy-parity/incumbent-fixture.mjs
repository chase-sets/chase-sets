import assert from "node:assert/strict";
import { loadIncumbent } from "./incumbent-route.mjs";
import { path } from "./pipe.mjs";

const [root] = process.argv.slice(2);
const { marketplace, checkout, clearance, bounds, fee, limits, deadlines, owners, definitions, home, mount } =
  await loadIncumbent(root);
const at = "2026-12-01T00:00:00.000Z";
const before = "2026-11-01T00:00:00.000Z";
const after = "2026-12-03T00:00:00.000Z";
const latest = "2026-12-04T00:00:00.000Z";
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
    const app = mount(sources, at);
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
