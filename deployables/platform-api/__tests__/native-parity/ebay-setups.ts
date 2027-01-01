import { atOnce, type Bench } from "./bench";
import { accounts } from "./callers";
import { trap, type Caught } from "./collections-failures";
import type { Ask, Commits } from "./compare";
import { sides, type Side } from "./databases";
import { eligibility } from "./ebay-new-listings-seed";
import { connectionNames, connectionOf, readable, type ConnectionName } from "./ebay-sellers-subject";
import { moves, shelves, unwell } from "./ebay-setups-seed";
import { askedOf, location, pageOf, policiesOf, policy, stock, type Shelf, type Told } from "./ebay-shelf";
import { deaths, writesIn } from "./writes";

const { align, dies, leaves, stored: events } = writesIn("channels");

export const setupOf = (name: ConnectionName) => `/ebay/connections/${connectionOf(name)}/setup`;
type Pair = readonly [place: string, key: string | null];
const { main, second, moved, bare, abroad, archived, foreign, unread } = shelves;
const kinds = ["fulfillment", "payment", "return"] as const;
/** What a seller sends who was shown this choice of theirs. */
export const choiceOf = (
  expectedSetupGeneration: unknown,
  pairs: readonly Pair[] = [[main, "warehouse-1"]],
  n: number | string = 1,
) => ({
  expectedSetupGeneration,
  policies: kinds.map((policyType) => ({ policyType, policyId: `${policyType}-${n}` })),
  locationPairs: pairs.map(([storageLocationId, merchantLocationKey]) => ({ storageLocationId, merchantLocationKey })),
});
const sends = (body: unknown): Omit<Ask, "path"> => ({
  method: "POST",
  body,
  headers: { "content-type": "application/json" },
});

/** Both sides have asked eBay for the same things, in the same order. */
function askedAlike({ compare }: Bench, name: string, least = 0) {
  const [one, other] = [askedOf("typescript"), askedOf("native")];
  const at = one.findIndex((ask, n) => ask !== other[n]);
  const isSame = at < 0 && one.length === other.length;
  const where = Math.max(at, 0);
  compare.note(
    `${name}, asked of eBay`,
    isSame ? null : `${one.length} and ${other.length}: ${one[where]} is ${other[where]}`,
  );
  compare.note(`${name}, asked of eBay`, one.length >= least ? null : `is only ${one.length}`);
}

const change = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "channels").query(sql, values);
};

/** Asks both sides, each of which finds this at eBay. */
const asker =
  (bench: Bench, name: ConnectionName) =>
  async (what: string, status: number, ask: Omit<Ask, "path">, shelf: Shelf = {}, ...parts: readonly string[]) => {
    stock(shelf);
    await align(bench);
    const { native } = await bench.compare.same(what, status, bench.at(setupOf(name), "owner", ask));
    askedAlike(bench, what);
    const missing = parts.filter((part) => !native.text.includes(part));
    const told = native.text.slice(0, 900);
    bench.compare.note(what, missing.length ? `does not say ${missing.join(", ")} but ${told}` : null);
  };

/** Those who can choose what they list with, besides those who can be asked about. */
const choosers: readonly ConnectionName[] = ["pending", "without-setup", "another-setup", "beginning", "located"];

type More = Readonly<Record<string, unknown>>;
/** Puts what the last check found beside the choice it was of. */
const found = (bench: Bench, problems: readonly object[] | null, more: More = {}) => {
  const shop = { connectionId: connectionOf("choosing"), accountId: accounts.owner };
  const row = {
    eligibility: problems && JSON.stringify(eligibility(shop, problems)),
    due_at: "2199-01-01Z",
    lease_id: null,
    lease_until: null,
    retired: false,
    attempt: 1,
    ...more,
  };
  const set = Object.keys(row).map((name, n) => `${name} = $${n + 2}`);
  return change(bench, `UPDATE channels_ebay_setup_cycles SET ${set.join()} WHERE connection_id = $1`, [
    shop.connectionId,
    ...Object.values(row),
  ]);
};
const missing = (item: string, key: string) => ({ item, key, reason: "missing" });
const noPayment = missing("payment", "payment-1");

export async function shownSetups(bench: Bench) {
  const { compare, at, databases } = bench;
  for (const name of connectionNames) {
    stock();
    const status = readable.includes(name) || choosers.includes(name) ? 200 : 409;
    await compare.same(`the setup of ${name}`, status, at(setupOf(name), "owner"));
    askedAlike(bench, `the setup of ${name}`, status === 200 ? 4 : 0);
  }
  await compare.same("the setup of nobody's", 409, at("/ebay/connections/nobody-knows/setup", "owner"));
  await compare.same("the setup of somebody else's", 409, at(setupOf("choosing"), "stranger"));
  await compare.same("the setup at the other host", 200, at(setupOf("open"), "owner"), { door: "back" });

  const shows = asker(bench, "choosing");
  const off = { item: "location", key: "warehouse-1", reason: "unusable" };
  const without: Shelf = { policies: { payment: { body: policiesOf("payment", []) } } };
  const disabled: Shelf = { locations: [location("warehouse-1", { merchantLocationStatus: "DISABLED" })] };
  const cars = policiesOf("return", [
    policy("return", 1, { categoryTypes: [{ name: "MOTORS_VEHICLES" }] }),
    policy("return", 2),
  ]);
  const [none, comes, comesNot] = ['"problems":[]', '"rechecking":true', '"rechecking":false'];
  const running = { lease_id: "00000000-0000-4000-8000-000000000001", lease_until: "2198-01-01Z" };
  const steps: readonly (readonly [
    name: string,
    problems: readonly object[] | null,
    shelf: Shelf,
    more: More,
    ...parts: string[],
  ])[] = [
    ["nothing recorded", null, {}, {}, none, comesNot],
    ["nothing wrong", [], {}, {}, none, comesNot],
    ["a policy that is gone", [noPayment], without, {}, '"payment-1"', comesNot],
    ["a policy that came back", [noPayment], {}, {}, none, comes],
    ["one that came back of two", [noPayment, missing("location", "warehouse-9")], {}, {}, comes],
    ["a location that is off", null, disabled, {}, '"unusable"'],
    ["a location that is off, recorded", [off], disabled, {}, '"unusable"', comesNot],
    ["one that was gone and is off", [missing("location", "warehouse-1")], disabled, {}, '"unusable"'],
    ["a policy for cars", null, { policies: { return: { body: cars } } }, {}, '"unusable"'],
    ["one of no list", [noPayment], { policies: { payment: { status: 500 } } }, {}, '"missing"', comesNot],
    ["one of something else", [missing("payment", "payment-7")], {}, {}],
    ["a check that is running", [noPayment], {}, running, comes],
    ["no check to come", [noPayment], {}, { due_at: null }, '"missing"', comesNot],
    ["a check that is due", [noPayment], {}, { due_at: "2026-12-30T12:00:00Z" }, comes],
    ["a check that is over", [noPayment], {}, { due_at: null, retired: true }, none, comesNot],
  ];
  for (const [name, problems, shelf, more, ...parts] of steps) {
    await found(bench, problems, more);
    await shows(name, 200, {}, shelf, ...parts);
    await compare.rows(
      `${name}, the check`,
      (side) => databases.on(side, "channels"),
      `SELECT to_jsonb(cycle)::text AS row FROM channels_ebay_setup_cycles AS cycle
        WHERE connection_id = '${connectionOf("choosing")}'`,
    );
  }
  for (const [name, value] of [
    ["what was found is none", { problems: [{ item: "another", key: "a", reason: "missing" }] }],
    ["what was found is of another kind", { schemaVersion: "another" }],
  ] as const) {
    await found(bench, [noPayment]);
    await change(
      bench,
      "UPDATE channels_ebay_setup_cycles SET eligibility = eligibility || $2::jsonb WHERE connection_id = $1",
      [connectionOf("choosing"), JSON.stringify(value)],
    );
    await shows(name, 409, {});
  }
  await found(bench, [noPayment]);
  const keep = (selection: string) =>
    change(bench, `UPDATE channels_ebay_seller_setup SET selection = ${selection} WHERE connection_id = $1`, [
      connectionOf("choosing"),
    ]);
  await keep(`selection || '{"more":1}'`);
  await shows("a choice with more", 409, {});
  await keep("selection - 'more'");
  await shows("the same choice as before", 200, {}, {}, comes);
}

/** Lists that eBay does not tell whole are told as such, and the others all the same. */
export async function unreadLists(bench: Bench) {
  const shows = asker(bench, "open");
  const one = policiesOf("payment");
  const having = (more: More) => ({ body: policiesOf("payment", [policy("payment", 1, more)]) });
  const plenty = (length: number) => {
    const all = Array.from({ length }, (_, n) => ({ paymentPolicyId: `${n}`, name: "a", marketplaceId: "EBAY_US" }));
    return { body: policiesOf("payment", all) };
  };
  for (const [name, told, isWhole = false] of [
    ["nobody signed in", { status: 401, body: {} }],
    ["somebody who may not", { status: 403, body: { errors: [{ errorId: 1100 }] } }],
    ["nothing there", { status: 404 }],
    ["too much asked", { status: 429, body: {} }],
    ["trouble", { status: 500, body: "broken" }],
    ["another place", { status: 302, body: one }],
    ["no words", { status: 204 }],
    ["words", { body: "no json" }],
    ["a list", { body: [] }],
    ["null", { body: "null" }],
    ["an empty object", { body: {} }],
    ["none", { body: { total: 0 } }, true],
    ["none, in a list", { body: { total: 0, paymentPolicies: [] } }, true],
    ["no list", { body: { total: 1 } }],
    ["no count", { body: { ...one, total: undefined } }],
    ["another count", { body: { ...one, total: 3 } }],
    ["a count in words", { body: { ...one, total: "2" } }],
    ["half a count", { body: { ...one, total: 2.5 } }],
    ["one policy twice", { body: policiesOf("payment", [policy("payment", 1), policy("payment", 1)]) }],
    ["a policy without a name", having({ name: "" })],
    ["a policy of another market", having({ marketplaceId: "EBAY_GB" })],
    ["a policy with a wrong member", having({ immediatePay: "yes" })],
    ["a policy with a null", having({ paymentMethods: null })],
    ["a policy with more", having({ more: null, "": [[]] }), true],
    ["a name with a line break", having({ name: "a\nb" })],
    ["a thousand", plenty(1000), true],
    ["more than a thousand", plenty(1001)],
    ["more than can be read", having({ description: "a".repeat(1_048_576) })],
    ["a byte order mark", { body: `\ufeff${JSON.stringify(one)}` }, true],
  ] as const satisfies readonly (readonly [name: string, told: Told, isWhole?: boolean])[]) {
    const parts = isWhole ? [] : ['"payment":{"status":"incomplete","items":[]}'];
    await shows(`policies with ${name}`, 200, {}, { policies: { payment: told } }, ...parts);
  }
  const many = (length: number) => Array.from({ length }, (_, n) => location(`place-${n}`));
  const page = (body: object): Shelf => ({ page: () => ({ body }) });
  const all = many(150);
  const [first, few] = [pageOf(all, 0), pageOf(many(3), 0)];
  const later = (told: Told): Shelf => ({ locations: all, page: (offset) => (offset ? told : undefined) });
  for (const [name, shelf, isWhole = false] of [
    ["none", page({ locations: [] }), true],
    ["none, with its address", page({ locations: [], href: "a", limit: 100, offset: 0 }), true],
    ["none and a link", page({ locations: [], next: "a" })],
    ["none of another size", page({ locations: [], limit: 50 })],
    ["none by count", page({ total: 0 }), true],
    ["one page that is full", { locations: many(100) }, true],
    ["two pages", { locations: all }, true],
    ["a second page that does not come", later({ status: 500, body: {} })],
    ["a second page that is the first", later({ body: first })],
    ["a second page of another count", later({ body: { ...pageOf(all, 100), total: 151 } })],
    ["a page without a link to the next", page({ ...first, next: undefined })],
    ["a last page with a link", page({ ...few, next: "a" })],
    ["a short page", page({ ...first, locations: all.slice(0, 50) })],
    ["a page of too many", page({ ...first, locations: all })],
    ["another size", page({ ...few, limit: 99 })],
    ["no size and no place", page({ ...few, limit: undefined, offset: undefined }), true],
    ["one location twice", { locations: [location("a"), location("a")] }],
    ["a location without a key", { locations: [location("")] }],
    ["a location without an address", { locations: [location("a", { location: undefined })] }],
    ["a place in words", { locations: [location("a", { location: { geoCoordinates: { latitude: "1" } } })] }],
    ["a location with more", { locations: [location("a", { more: [{ a: null }], phone: "1" })] }, true],
    ["a location of strange words", { locations: [location("\u00e9 \ud83d\ude00/..?", { name: "" })] }, true],
  ] as const satisfies readonly (readonly [name: string, shelf: Shelf, isWhole?: boolean])[]) {
    const parts = isWhole ? [] : ['"locations":{"status":"incomplete","items":[]}'];
    await shows(`locations with ${name}`, 200, {}, shelf, ...parts);
  }
}

export async function refusedSetups(bench: Bench) {
  const { compare, at } = bench;
  const before = await events(bench);
  const first = choiceOf(0);
  const [one] = first.locationPairs;
  const chooses = asker(bench, "beginning");
  const policies = (type: unknown, policyId: unknown = "a") => ({
    ...first,
    policies: [{ policyType: type, policyId }, ...first.policies.slice(1)],
  });
  const places = Array.from({ length: 201 }, (_, n) => [`loc_${n}`, null] as const);
  for (const [name, body] of [
    ["nothing", {}],
    ["a list", []],
    ["null", "null"],
    ["a number", 1],
    ["more", { ...first, more: 1 }],
    ["no generation", choiceOf(null)],
    ["a generation in words", choiceOf("0")],
    ["a generation below none", choiceOf(-1)],
    ["half a generation", choiceOf(0.5)],
    ["the last generation there is", choiceOf(Number.MAX_SAFE_INTEGER)],
    ["a generation that nobody has", choiceOf(Number.MAX_SAFE_INTEGER - 1)],
    ["two policies", { ...first, policies: first.policies.slice(1) }],
    ["policies that are none", { ...first, policies: "a" }],
    ["one policy twice", policies("payment")],
    ["a policy nobody knows", policies("another")],
    ["a policy of a list", policies(["fulfillment"])],
    ["a policy without an id", policies("fulfillment", "")],
    ["a policy whose id is a number", policies("fulfillment", 1)],
    ["a policy whose id is too long", policies("fulfillment", "a".repeat(257))],
    ["no place", choiceOf(0, [])],
    ["too many places", choiceOf(0, places)],
    ["one pair twice", { ...first, locationPairs: [one, one] }],
    ["a place with more", { ...first, locationPairs: [{ ...one, more: 1 }] }],
    ["a place without a key", { ...first, locationPairs: [{ storageLocationId: main }] }],
    ["a place with an empty key", choiceOf(0, [[main, ""]])],
    ["a place with a control character", choiceOf(0, [[`${main}\u0001`, null]])],
    ["a policy eBay does not have", choiceOf(0, undefined, 7)],
    ["a location eBay does not have", choiceOf(0, [[main, "warehouse-7"]])],
    [
      "such a location and one to make",
      choiceOf(0, [
        [main, "warehouse-7"],
        [second, null],
      ]),
    ],
    ["such a policy and a location to make", choiceOf(0, [[main, null]], 7)],
    ["another generation", choiceOf(1)],
    ["another generation and a location to make", choiceOf(1, [[main, null]])],
    ["a place nobody has", choiceOf(0, [["loc_nobody", "warehouse-1"]])],
    ["a place that is archived", choiceOf(0, [[archived, "warehouse-1"]])],
    ["somebody else's place", choiceOf(0, [[foreign, "warehouse-1"]])],
    ["a place nobody can read", choiceOf(0, [[unread, "warehouse-1"]])],
    [
      "a second place nobody has",
      choiceOf(0, [
        [main, "warehouse-1"],
        ["loc_nobody", "warehouse-3"],
      ]),
    ],
    ["a location for a place nobody has", choiceOf(0, [["loc_nobody", null]])],
    ["a location for a place nobody can read", choiceOf(0, [[unread, null]])],
    ["a location for a place without an address", choiceOf(0, [[bare, null]])],
    [
      "a location for a place eBay cannot know",
      choiceOf(0, [
        [main, null],
        [abroad, null],
      ]),
    ],
  ] as const)
    await chooses(`a choice with ${name}`, 409, sends(body));
  const failing: Shelf = { policies: { payment: { status: 500, body: {} } } };
  await chooses("a choice without a list", 409, sends(first), failing);
  await chooses("a choice without locations", 409, sends(first), { page: () => ({ status: 429, body: {} }) });
  await chooses("a location to make without a list", 409, sends(choiceOf(0, [[main, null]])), failing);
  stock();
  await compare.same("a choice that is no JSON", 409, at(setupOf("beginning"), "owner", sends("{")), { relayed: true });
  // They were shown another choice, where they can choose at all.
  for (const name of connectionNames)
    for (const key of ["warehouse-1", null])
      await asker(bench, name)(`a choice of ${key} for ${name}`, 409, sends(choiceOf(8, [[main, key]])));
  await compare.same("a choice for nobody's", 409, at("/ebay/connections/nobody-knows/setup", "owner", sends(first)));
  await compare.same("a choice for somebody else's", 409, at(setupOf("beginning"), "stranger", sends(first)));
  compare.note("what was refused", (await events(bench)) === before ? null : "was stored");
}

/** Says on both sides why a connection is not well. */
const health = (bench: Bench, reasons: readonly object[], name: ConnectionName = "choosing") =>
  change(
    bench,
    `INSERT INTO channel_connection_health
        (connection_id, account_id, policy_revision, evaluation_generation, state, reasons, observed_at)
      VALUES ($1, $2, repeat('e', 64), 5, 'failing', $3, '2026-12-30T11:00:00.000Z')
      ON CONFLICT (connection_id) DO UPDATE SET reasons = EXCLUDED.reasons, state = EXCLUDED.state`,
    [connectionOf(name), accounts.owner, JSON.stringify(reasons)],
  );
/** Has this policy of health in force on both sides, or none. */
async function judged(bench: Bench, value: object | null) {
  const key = "channels.connection-health";
  await change(bench, "DELETE FROM platform_policy_documents WHERE document_id = $1", [key]);
  if (value)
    await change(
      bench,
      `INSERT INTO platform_policy_documents (document_id, policy_key, context_name, schema_summary, status, value,
          effective_from, created_at, updated_at)
        VALUES ($1, $1, 'channels', '', 'active', $2::jsonb, '2026-11-01Z', '2026-11-01Z', '2026-11-01Z')`,
      [key, JSON.stringify(value)],
    );
}

export async function chosenSetups(bench: Bench) {
  const { compare, at, databases } = bench;
  const begins = asker(bench, "beginning");
  const three = sends(
    choiceOf(0, [
      [main, "warehouse-1"],
      [second, "warehouse-3"],
      [main, "warehouse-4"],
    ]),
  );
  await begins("a first choice", 200, three, {}, '"setupGeneration":1', '"status":"active"');
  await begins("the same again", 409, three);
  await begins("what was chosen", 200, {}, {}, '"setupGeneration":1');
  const other = choiceOf(1, [[moved, "warehouse-1"]], 2);
  const turned = sends({ ...other, policies: [...other.policies].reverse() });
  await begins("another choice, turned round", 200, turned, {}, '"setupGeneration":2');
  stock();
  await align(bench);
  const back = at(setupOf("beginning"), "owner", sends(choiceOf(2)));
  await compare.same("a choice at the other host", 200, back, { door: "back" });
  await begins("one more here", 200, sends(choiceOf(3)), {}, '"setupGeneration":4');

  // What the seller was asked to put right is over with a choice that works.
  const chooses = asker(bench, "choosing");
  await health(bench, [unwell("seller-setup")]);
  const off: Shelf = { locations: [location("warehouse-1", { merchantLocationStatus: "DISABLED" })] };
  await chooses("a choice of what is off", 200, sends(choiceOf(1)), off);
  let generation = 2;
  const begun = { state: "degraded", consecutiveFailures: 1 };
  const strict = { windowSeconds: 900, consecutiveFailureThreshold: 1, failureBudgetCount: 5 };
  for (const [name, policy, reasons] of [
    ["no policy", null, [unwell("seller-setup"), unwell("drift", begun)]],
    ["nothing wrong", null, null],
    ["a stricter policy", strict, [unwell("seller-setup", { generation: 3 })]],
    ["a policy nobody can read", {}, [unwell("seller-setup")]],
    ["something else wrong", null, [unwell("credential")]],
    ["what was put right before", null, [unwell("seller-setup", { state: "closed" })]],
    ["what only began to fail", null, [unwell("seller-setup", begun)]],
  ] as const) {
    await judged(bench, policy);
    if (reasons) await health(bench, reasons);
    await chooses(`a choice with ${name}`, 200, sends(choiceOf(generation)));
    generation += 1;
  }
  await judged(bench, null);

  // A new choice has the listings looked at anew where the seller had asked for that before.
  const check = (set: string) =>
    change(bench, `UPDATE channels_ebay_listing_checks SET ${set} WHERE connection_id = $1`, [
      connectionOf("choosing"),
    ]);
  const ended = (state: string) =>
    `state = '${state}', result = '{"state":"${state}"}', request = NULL, lease_id = NULL`;
  for (const [name, set] of [
    ["a check that is done", ended("complete")],
    ["a check that failed", ended("failed")],
    ["a check that goes on", "checked = 7"],
    ["a check of something else", `${ended("complete")}, fence = 'another'`],
  ] as const) {
    await change(
      bench,
      `DELETE FROM channels_ebay_listing_census_reservations WHERE binding_id =
        (SELECT binding_id FROM channels_ebay_seller_bindings WHERE current_connection_id = $1)`,
      [connectionOf("choosing")],
    );
    await check(set);
    await chooses(`a choice after ${name}`, 200, sends(choiceOf(generation)));
    await compare.rows(
      `a choice after ${name}, the check`,
      (side) => databases.on(side, "channels"),
      `SELECT (to_jsonb(told) - 'census_reservation')::text AS row FROM channels_ebay_listing_checks AS told
        WHERE connection_id = '${connectionOf("choosing")}'`,
    );
    generation += 1;
  }
  await check(ended("complete"));
  await chooses("a choice soon after a check", 200, sends(choiceOf(generation)));
  generation += 1;

  // One of several at once is kept.
  stock();
  await align(bench);
  const raced = at(setupOf("choosing"), "owner", sends(choiceOf(generation)));
  const told = await atOnce(bench, "one choice at once", [200, 409], [raced, raced, raced, raced]);
  const kept = told.filter(({ status }) => status === 200).length;
  compare.note("one choice at once", kept === 1 ? null : `is kept ${kept} times`);
  await compare.alone("the same for the TypeScript API", "typescript", raced, "front", 200);
  await chooses("what was chosen after them", 200, {}, {}, `"setupGeneration":${generation + 1}`);
}

/** The name that the first place has at eBay, as the TypeScript API asks for it. */
async function keyOfMain({ compare, at }: Bench) {
  stock({ makes: { keeps: false } });
  const ask = at(setupOf("located"), "owner", sends(choiceOf(0, [[main, null]])));
  await compare.alone("the name of a location", "typescript", ask, "front", 409);
  const names = askedOf("typescript").map((ask) => /\/location\/(cs-[0-9a-f]{32}) /u.exec(ask)?.[1]);
  const key = names.find((name) => name !== undefined);
  compare.note("the name of a location", key ? null : "was not asked for");
  return key ?? "none";
}

export async function madeLocations(bench: Bench) {
  const { databases } = bench;
  const makes = asker(bench, "located");
  const one = sends(choiceOf(0, [[main, null]]));
  const both = sends(
    choiceOf(0, [
      [main, null],
      [second, null],
      [main, "warehouse-3"],
    ]),
  );
  // Nothing of these is kept here.
  for (const [name, told, code] of [
    ["at an address eBay does not take", { status: 400, body: {} }, "location-address"],
    ["they may not make", { status: 403, body: {} }, "location-permission"],
    ["that meets trouble", { status: 500 }, "location-unconfirmed"],
    ["of nobody signed in", { status: 401, body: {} }, "location-unconfirmed"],
    ["that is elsewhere", { status: 302, body: {} }, "location-unconfirmed"],
    ["that is not listed", { keeps: false }, "location-unconfirmed"],
    ["that is there and off", { as: "DISABLED" }, "location-unconfirmed"],
  ] as const) {
    await makes(`a location ${name}`, 409, one, { makes: told }, code);
    await makes(`two locations, each ${name}`, 409, both, { makes: told }, code);
  }
  const key = await keyOfMain(bench);
  const off = [location(key, { merchantLocationStatus: "DISABLED" })];
  for (const [name, told, code] of [
    ["they may not turn on", { status: 403, body: {} }, "location-permission"],
    ["eBay does not turn on", { status: 400, body: {} }, "location-unconfirmed"],
    ["that stays off", { as: "DISABLED" }, "location-unconfirmed"],
  ] as const)
    await makes(`a location ${name}`, 409, one, { locations: off, makes: told }, code);
  const twice = choiceOf(0, [
    [main, null],
    [main, key],
  ]);
  await makes("a location by its name and made", 409, sends(twice), { locations: [location(key)] });
  await makes("a place that moved meanwhile", 409, sends(choiceOf(0, [[moved, null]])), {
    during: (side) => moves(databases.on(side, "inventory"), moved),
  });
  const own = (side: Side, sql: string) => databases.on(side, "channels").query(sql, [connectionOf("located")]);
  await makes("a choice that was made meanwhile", 409, one, {
    during: (side) =>
      own(
        side,
        `INSERT INTO channels_ebay_seller_setup (connection_id, account_id, setup_generation, selection, selected_at)
          SELECT $1, account_id, 1, jsonb_set(selection, '{connectionId}', to_jsonb($1::text)), now()
          FROM channels_ebay_seller_setup WHERE setup_generation = 1 LIMIT 1 ON CONFLICT DO NOTHING`,
      ),
  });
  for (const side of sides) await own(side, "DELETE FROM channels_ebay_seller_setup WHERE connection_id = $1");
  const reads = asker(bench, "read-only");
  const forThem = sends(choiceOf(1, [[main, null]]));
  await reads("a location for who only lets us read", 409, forThem, {}, "location-permission");

  await makes("two locations", 200, both, {}, '"setupGeneration":1', key);
  await makes("a location that was off", 200, sends(choiceOf(1, [[main, null]])), { locations: off }, key);
  const there: Shelf = { locations: [location(key)] };
  await makes("a location that was there", 200, sends(choiceOf(2, [[main, null]])), there, key);
  await makes("a location at the new address", 200, sends(choiceOf(3, [[moved, null]])), {}, '"setupGeneration":4');
}

const writes = (table: string): Caught => ({ table, on: `BEFORE INSERT OR UPDATE ON ${table}`, when: "true" });
const event = (kind: string): Caught => ({
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.event_type = '${kind}'`,
});

/** A choice is kept with its events and everything that follows from it, or nothing is. */
export async function failingSetups(bench: Bench) {
  const { compare, at, databases } = bench;
  const asks = (generation: number) => at(setupOf("dying"), "owner", sends(choiceOf(generation)));
  const failing = async (name: string, write: Caught, ask: Ask = asks(1), commits?: Commits) => {
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "channels"), true, write)));
    try {
      await compare.same(`${name}, while it cannot be stored`, 409, ask, { commits });
    } finally {
      for (const one of undo) await one();
    }
  };
  stock();
  const before = await events(bench);
  await health(bench, [unwell("seller-setup")], "dying");
  await change(
    bench,
    `UPDATE channels_ebay_listing_checks SET state = 'complete', result = '{}', request = NULL, lease_id = NULL
      WHERE connection_id = $1`,
    [connectionOf("dying")],
  );
  await failing("a choice", writes("channels_ebay_seller_setup"));
  await failing("its event", event("channels.ebay-seller-setup.selected"));
  await failing("the connection's event", event("channels.connection.activated"));
  await failing("what was put right", writes("channel_connection_health"), asks(1), "undone");
  await failing("the new check", writes("channels_ebay_listing_checks"), asks(1), "undone");
  await found(bench, [noPayment]);
  await change(
    bench,
    `UPDATE channels_ebay_setup_cycles AS cycle SET setup_generation = setup.setup_generation,
        eligibility = eligibility || jsonb_build_object('setupGeneration', setup.setup_generation)
      FROM channels_ebay_seller_setup AS setup
      WHERE setup.connection_id = cycle.connection_id AND cycle.connection_id = $1`,
    [connectionOf("choosing")],
  );
  const shown = at(setupOf("choosing"), "owner");
  await failing("a check that is asked for", writes("channels_ebay_setup_cycles"), shown);
  compare.note("what could not be stored", (await events(bench)) === before ? null : "was stored");

  let generation = 1;
  for (const death of deaths("channels.connection.activated")) {
    await dies(bench, death, asks(generation), 409);
    const [name, , isStored] = death;
    await compare.same(`the choice after ${name}`, isStored ? 409 : 200, asks(generation));
    generation += 1;
  }
  const [activated] = deaths("channels.connection.activated");
  await leaves(bench, activated[1], asks(generation), 2);
  await align(bench);
  await compare.same("the choice of who left", 409, asks(generation));
  await compare.same("what was chosen in the end", 200, at(setupOf("dying"), "owner"));
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await align(bench);
  await compare.same("a choice with one connection", 200, asks(generation + 1));
  await bench.restart();
}

export async function storedSetups({ compare, databases }: Bench) {
  const own = "WHERE stream_id LIKE 'channels.connection-%' OR stream_id LIKE 'channels.ebay-seller-setup-%'";
  for (const [table, order, least, where = ""] of [
    ["channels_ebay_seller_setup", "connection_id", 18],
    ["channels_ebay_setup_cycles", "connection_id, setup_generation", 2],
    ["channel_connection_health", "connection_id", 2],
    ["channel_health_observations", "connection_id, occurred_at, source_work_id", 2],
    ["channel_connection_attention", "connection_id, reason_code, reason_generation", 0],
    ["event_store_events", "stream_id, stream_version", 60, own],
  ] as const) {
    const rows = await compare.rows(
      table,
      (side) => databases.on(side, "channels"),
      `SELECT (to_jsonb(told) - ARRAY['global_position', 'stream_category'])::text AS row FROM ${table} AS told ${where}
        ORDER BY ${order}`,
    );
    compare.note(table, rows >= least ? null : `has only ${rows} rows`);
  }
}
