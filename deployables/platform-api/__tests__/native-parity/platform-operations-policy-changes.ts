import type { JsonValue } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { align, stored } from "./platform-operations-feedback";
import { deadlinesValue, documents, keys, launchHours, limitsValue, theirWords } from "./platform-operations-fixtures";
import { operator, paths } from "./platform-operations-reads";
import { during, policyChanges, type Kind } from "./policy-changes";

const flow = (name: string, hours: unknown) => ({ flows: { ...launchHours, [name]: hours } });
const surface = (name: string, given: unknown) => ({ surfaces: { [name]: given } });
/** It has no text and no number. */
const odd = { toString: 1 };
const range = "Rate-limit incident multiplier must be between 0.1 and 10.";
const whole = (field: string, words: string, most: string) =>
  `Rate-limit policy '${field}' for surface 'a' must be a whole number ${words} ${most}.`;
const max = whole("max", "between 1 and", "1000000");
const wide = whole("windowMs", "of milliseconds between 1000 and", "86400000");
const none = (field: string) => `Policy value '${field}' must be a number.`;
const noText = "Cannot convert object to primitive value";
const noObject = "Support deadline policy value must be an object.";
const hours = (what: string) => `'${what} hours must be a whole number of hours between 4 and 336.`;
const rule = { max: 3, windowMs: 5_000, disabled: true };

const limits: Kind = {
  name: "limits",
  path: paths.limits,
  key: keys.limits,
  needs: "security.platform.manage",
  document: documents.limits,
  first: "surfaces",
  body: { incidentMultiplier: 2, surfaces: { "parity.one": rule } },
  value: { incidentMultiplier: 2, surfaces: { "parity.one": rule } },
  nothing: null,
  wrong: [
    [{ incidentMultiplier: 0 }, range],
    [{ incidentMultiplier: "" }, range],
    [{ incidentMultiplier: "10.01" }, range],
    [{ incidentMultiplier: [1, 2] }, none("incidentMultiplier")],
    [{ incidentMultiplier: "many", ...surface("a", { max: "ten" }) }, none("incidentMultiplier")],
    [{ incidentMultiplier: odd }, noText],
    [surface("a", { max: 0 }), max],
    [surface(" a ", { max: "1.5" }), max],
    [surface("a", { max: 1_000_001 }), max],
    [surface("a", { max: false }), max],
    [surface("a", { max: odd }), noText],
    [{ surfaces: { a: { max: "ten" }, b: { max: odd } } }, noText],
    [{ surfaces: { a: { max: 0 }, b: { windowMs: "x", max: "Infinity" } } }, none("max")],
    // JavaScript walks a name that is a place in a list before the others.
    [{ surfaces: { a: { max: "ten" }, "01": { max: "ten" }, "10": { windowMs: "ten" } } }, none("windowMs")],
    [surface("a", { windowMs: 999 }), wide],
    [surface("a", { windowMs: 86_400_001 }), wide],
    [surface("a", { windowMs: odd }), noText],
    [surface(" \t", rule), "Rate-limit policy surface keys must be non-empty."],
  ],
  values: [
    limitsValue,
    {
      incidentMultiplier: " 0.5 ",
      surfaces: { b: { max: "0x10", windowMs: [2_000], disabled: "no" }, "10": {}, "9": null },
    },
    { surfaces: { "parity.none": { windowMs: null, disabled: 0 }, "": undefined, text: "x", list: [1] } },
    { incidentMultiplier: "3", surfaces: [1], more: theirWords },
  ],
};

const deadlines: Kind = {
  name: "deadlines",
  path: paths.deadlines,
  key: keys.deadlines,
  needs: "support.platform.manage",
  document: documents.deadlines,
  first: "flows",
  body: { flows: launchHours },
  value: launchHours as JsonValue,
  nothing: noObject,
  wrong: [
    ...[undefined, null, [], "x", 7].map((flows) => [{ flows }, noObject] as const),
    [{ flows: {} }, "Support deadline policy value is missing an entry for 'product-not-received'."],
    [flow("refund-status", []), "Support deadline policy value is missing an entry for 'refund-status'."],
    [
      flow("product-damaged", { sellerResponseHours: null, supportReviewHours: 24 }),
      hours("product-damaged' seller response"),
    ],
    [flow("refund-status", { supportReviewHours: 3 }), hours("refund-status' support review")],
    [flow("refund-status", { supportReviewHours: "336.5" }), hours("refund-status' support review")],
    [flow("refund-status", { supportReviewHours: odd }), noText],
    [
      flow("refund-status", { sellerResponseHours: 8, supportReviewHours: 8 }),
      "'refund-status' has no seller-response phase; its seller response hours must stay null (a structural property of the flow, not a tunable dial).",
    ],
    [
      flow("refund-status", { supportReviewHours: 8, postDeliveryOpenWindowDays: 31 }),
      "'refund-status' post-delivery open window is compiled flow behavior.",
    ],
  ],
  values: [
    { flows: deadlinesValue },
    { flows: { ...launchHours, more: { b: [1, null, 1.5], a: theirWords } }, more: 1 },
    { flows: { "payment-problem": {}, ...launchHours, "10": 1, "9": "\u{1f409}" } },
  ],
};

const policies = policyChanges("platform-operations", operator, [limits, deadlines]);
export const { refusals, writers, histories, heldUp, failures, races } = policies;

/** One host sets, changes and ends what the other did, and what no event can hold is refused. */
export async function across(bench: Bench) {
  const { compare, at } = bench;
  await policies.across(bench);
  const post = (path: string, body: unknown) => at(path, operator, { method: "POST", body });
  // JavaScript takes this one for something else than a name.
  const proto = `{"surfaces":{"__proto__":{"max":"ten"},"a":{}},"status":"inactive","effectiveFrom":"2070-01-01"}`;
  await compare.same("a surface that is no name", 201, post(paths.limits, proto));
  // Nothing is put in force beside one that no page shows yet.
  await bench.sync();

  const before = await stored(bench);
  const full = (name: string) => ({ ...surface(name, rule), ...during(2_071) });
  await compare.same("a surface with a zero", 400, post(paths.limits, full("a\0")));
  const deep = { flows: { ...launchHours, more: "\0" }, ...during(2_071) };
  await compare.same("deadlines with a zero", 400, post(paths.deadlines, deep));
  compare.note("what cannot be stored", (await stored(bench)) === before ? null : "was stored");
  await align(bench);
  await policies.most(bench, limits, (length) => full("\u00e9".repeat(length)));
}
