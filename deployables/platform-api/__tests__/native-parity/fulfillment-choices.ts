import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type Caller, type CallerName } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { admin, memberships } from "./fulfillment-operated";
import { oddLists, savedPreferences, type Data } from "./fulfillment-histories";
import { channelPreferences, listHeader, setup } from "./fulfillment-settings";
import * as held from "./identity-attempts";

const context = "fulfillment";
const support = "/operations/seller-shipping-support";
const supportOf = (account: string) => `/operations/accounts/${account}/seller-shipping-support`;
const unshippedOf = (account: string) => `/operations/accounts/${account}/unshipped-orders`;
/** What only an operator reads. */
export const operatorReads = [supportOf(accounts.owner), unshippedOf(accounts.owner)];

const stored = (bench: Bench) => held.events(bench, "native", context);
export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};
const put = ({ at }: Bench, path: string, body: unknown, caller: CallerName = "owner", list?: string): Ask =>
  at(path, caller, { method: "PUT", body, ...(list === undefined ? {} : { headers: { [listHeader]: list } }) });
const by = (user: string, account: string) =>
  ({
    tenantId: "tnt_identity",
    audit: { performedByUserId: user, forAccountId: account },
  }) as unknown as EventStoreContext;

type Told = Readonly<Record<string, unknown>>;
type Refused = Readonly<{ error: Readonly<{ code: string; field?: string }> }>;

/** Compares an answer, and looks at the code the native side refuses with. */
export async function refused(bench: Bench, name: string, status: number, code: string, ask: Ask, field?: string) {
  const { native } = await bench.compare.same(name, status, ask);
  if (native.status !== status) return;
  const { error } = native.json<Refused>();
  const is = `${error.code} ${String(error.field)}`;
  bench.compare.note(name, is === `${code} ${String(field)}` ? null : `is ${is}`);
}

/** Everybody who may not change something, for whom nothing is stored. */
async function nobodyElse(bench: Bench, path: string, body: unknown, refuses: (caller: Caller) => number | null) {
  const before = await stored(bench);
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const status = refuses(caller);
    if (status !== null)
      await bench.compare.same(`${path} by ${name}`, status, put(bench, path, body, name as CallerName));
  }
  const now = await stored(bench);
  bench.compare.note(`${path} by who may not`, now === before ? null : `stored ${now - before}`);
}

/** What is no object, and what only one host reads as JSON: half of a surrogate pair, and a number no double holds. */
export const noObject = ["", "{", "null", "[]", '"x"', "7", "[1,]", '{"later":"\\ud800"}', '{"later":1e999}'];

/** How an account's channel orders are to ship. */
export async function choices(bench: Bench) {
  const { compare, at } = bench;
  const save = (version: unknown, change: Data = {}, caller: CallerName = "owner") =>
    put(bench, channelPreferences, { version, preferences: { ...savedPreferences, ...change } }, caller);
  const read = async () => {
    const { native } = await compare.same("the preferences there are", 200, at(channelPreferences, "owner"));
    return native.json<Readonly<{ version: number; preferences: Data }>>();
  };
  const { version: seen, preferences: now } = await read();

  const invalid = "validation_failed";
  for (const body of noObject)
    await refused(bench, `preferences that are ${body}`, 400, invalid, put(bench, channelPreferences, body));
  const whole = { version: seen, preferences: { ...savedPreferences, maxLetterCards: 9 } };
  for (const [name, body] of [
    ["nothing", {}],
    ["no version", { preferences: whole.preferences }],
    ["no preferences", { version: seen }],
    ["something else besides", { ...whole, later: null }],
    ["preferences that are null", { ...whole, preferences: null }],
    ["preferences in a list", { ...whole, preferences: [whole.preferences] }],
    ["three of them", { ...whole, preferences: { ...whole.preferences, expeditedService: undefined } }],
    ...[-1, 1.5, "2", null, true, 1e300].map((version) => [`the version ${String(version)}`, { ...whole, version }]),
    ...[
      ["later", 1],
      ["maxLetterCards", 0],
      ["maxLetterCards", 1.5],
      ["maxLetterCards", "9"],
      ["maxLetterCards", 9_007_199_254_740_992],
      ["envelopeWeightOunces", 0],
      ["envelopeWeightOunces", -0.1],
      ["envelopeWeightOunces", 0.75],
      ["envelopeWeightOunces", 1e308],
      ["parcelPackingWeightOunces", null],
      ["parcelPackingWeightOunces", 0.05],
      ["expeditedService", "Express"],
      ["expeditedService", ["Priority"]],
    ].map(([field, value]) => [
      `${String(field)} ${JSON.stringify(value)}`,
      { ...whole, preferences: { ...whole.preferences, [String(field)]: value } },
    ]),
  ] as readonly (readonly [string, unknown])[])
    await refused(bench, `preferences with ${name}`, 400, invalid, put(bench, channelPreferences, body));

  for (const [field, most, more] of [
    ["maxLetterCards", 20, 21],
    ["envelopeWeightOunces", 3, 3.1],
    ["parcelPackingWeightOunces", 32, 32.1],
  ] as const) {
    // One that is allowed gets as far as the version it was made over.
    await refused(bench, `${field} of ${most}`, 409, "preferences_changed", save(seen + 7, { [field]: most }));
    await refused(bench, `${field} of ${more}`, 400, "over_limit", save(seen, { [field]: more }), field);
  }
  const all = { maxLetterCards: 99, envelopeWeightOunces: 99, parcelPackingWeightOunces: 99 };
  await refused(bench, "too much of everything", 400, "over_limit", save(seen, all), "maxLetterCards");
  await refused(bench, "an older version", 409, "preferences_changed", save(seen - 1, { maxLetterCards: 9 }));
  await refused(bench, "a later version", 409, "preferences_changed", save(seen + 1, { maxLetterCards: 9 }));
  for (const version of [seen, 0])
    await compare.same(
      `what is saved already, over ${version}`,
      200,
      put(bench, channelPreferences, { version, preferences: now }),
    );
  await nobodyElse(bench, channelPreferences, whole, (caller) => refusal(caller, "fulfillment.manage"));

  let version = seen;
  for (const [n, cards] of [9, 10, 11, 1].entries()) {
    const change = save(version, { maxLetterCards: cards, envelopeWeightOunces: [0.1, 0.2, 0.3, 1.1][n] });
    const [door, other] = n % 2 ? (["back", "front"] as const) : (["front", "back"] as const);
    const name = `${cards} cards, at the ${door}`;
    const { native } = await compare.same(name, 200, change, { door });
    version += 1;
    const is = native.json<Told>().version;
    compare.note(name, is === version ? null : `is version ${String(is)}`);
    for (const again of [door, other])
      await compare.same(`${name}, again at the ${again}`, 200, change, { door: again });
    const kept = (await read()).preferences.maxLetterCards;
    compare.note(name, kept === cards ? null : `kept ${String(kept)}`);
  }
  await compare.same("a first choice", 200, save(0, {}, "recovery"));
  await compare.same("a first choice, again", 200, save(0, {}, "recovery"));
  await refused(bench, "another first choice", 409, "preferences_changed", save(0, { maxLetterCards: 4 }, "recovery"));

  const rename = async (from: string, to: string) => {
    for (const side of sides) await bench.databases.on(side, "ordering").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await rename("ordering_postage_policy_pages", "parity_policies");
  const unread = save(version, { maxLetterCards: 7 });
  await refused(bench, "a choice while nobody can read the policy", 503, "sources_unavailable", unread);
  await rename("parity_policies", "ordering_postage_policy_pages");
  await compare.same("the same once it can be read", 200, unread);
}

const origin = {
  name: " A Seller ",
  line1: "2 Side St",
  line2: null,
  city: "Austin",
  state: "tx",
  postalCode: "78701",
  country: "us",
};
const prepaid = { origin, labelPreference: "prepaid-label" };
const later = { origin, labelPreference: "seller-label-later" };

type Setup = Readonly<{ setup: Data | null; supportStatus: string; revision: number }>;
const is = ({ supportStatus, revision }: Setup) => `${supportStatus} at ${revision}`;

/** Where a seller or a guest is to ship from, and what turns on by itself then. */
export async function places(bench: Bench) {
  const { compare } = bench;
  const from = (list: string) => (body: unknown) => put(bench, setup.guest, body, "nobody", list);
  const mine = (body: unknown) => put(bench, setup.account, body);
  for (const [who, way] of [
    ["an account", mine],
    ["a guest", from("anon_places")],
  ] as const) {
    for (const body of noObject) await refused(bench, `${who}'s ${body}`, 400, "invalid-input", way(body));
    for (const [name, body] of [
      ["nothing", {}],
      ["something else besides", { ...prepaid, later: null }],
      ["no label", { origin }],
      ["another label", { ...prepaid, labelPreference: "other" }],
      ["no place", { labelPreference: "prepaid-label" }],
      ["a place with more", { ...prepaid, origin: { ...origin, later: 1 } }],
    ] as const)
      await refused(bench, `${who}'s setup with ${name}`, 400, "invalid-input", way(body));
    // The rules of an address refuse some of these. Whichever they are, they are the same.
    for (const [field, value] of [
      ["name", " "],
      ["name", "x".repeat(201)],
      ["line1", 7],
      ["line2", 7],
      ["city", ""],
      ["state", "Texas"],
      ["postalCode", "x"],
      ["country", "CA"],
    ] as const) {
      const name = `${who}'s ${field} ${String(value).slice(0, 9)}`;
      const { typescript, native } = await compare.ask(way({ ...prepaid, origin: { ...origin, [field]: value } }));
      compare.note(name, typescript.status === native.status ? null : `is ${typescript.status} and ${native.status}`);
      compare.note(name, compare.twins.difference(typescript.text, native.text));
    }
  }
  for (const caller of ["owner", "nobody"] as const)
    await refused(
      bench,
      `a query, by ${caller}`,
      400,
      "invalid-input",
      put(bench, `${setup.account}?a=1`, "{", caller),
    );
  await refused(
    bench,
    "a guest's query",
    400,
    "invalid-input",
    put(bench, `${setup.guest}?a=1`, prepaid, "nobody", "anon_a"),
  );
  for (const list of ["", "anon_", "anon_a.b", accounts.owner, `anon_${"1".repeat(156)}`])
    await refused(bench, `the list ${list}`, 400, "invalid-input", from(list)(prepaid));
  await refused(bench, "no list", 400, "invalid-input", put(bench, setup.guest, prepaid, "nobody"));
  await nobodyElse(bench, setup.account, prepaid, ({ may }) =>
    may === null || may.includes("guest-checkout.manage") ? 403 : null,
  );

  // The same setup is no change. Another is a place of its own.
  for (const [list, statuses] of [
    ["anon_course", ["missing at 1", "missing at 1", "missing at 2", "missing at 3"]],
    // Somebody supported this one before it had a setup.
    ["anon_supported", ["enabled at 2", "enabled at 2", "enabled at 3", "enabled at 4"]],
  ] as const) {
    let place: unknown;
    const further = { ...later, origin: { ...origin, line2: " Unit 2 " } };
    for (const [n, body] of [prepaid, prepaid, later, further].entries()) {
      const [door, other] = n % 2 ? (["back", "front"] as const) : (["front", "back"] as const);
      const name = `${list}, step ${n}`;
      const { native } = await compare.same(name, 200, from(list)(body), { door });
      const told = native.json<Setup>();
      compare.note(name, is(told) === statuses[n] ? null : `is ${is(told)}, not ${String(statuses[n])}`);
      const now = told.setup?.shipFromLocationId;
      compare.note(name, (place === now) === (n === 1) ? null : `is at ${String(now)} after ${String(place)}`);
      place = now;
      await compare.same(`${name}, again`, 200, from(list)(body), { door: other });
    }
  }
  for (const [body, status] of [
    [prepaid, "enabled"],
    [later, "revoked"],
  ] as const) {
    const name = `a stranger with a ${body.labelPreference}`;
    const { native } = await compare.same(name, 200, put(bench, setup.account, body, "stranger"));
    const told = native.json<Setup>().supportStatus;
    compare.note(name, told === status ? null : `is ${told}`);
  }
  await refused(bench, "a guest who has an account now", 409, "invalidated", from("anon_left")(prepaid));
  for (const list of oddLists)
    await refused(bench, `the list ${list}`, 503, "source-unavailable", from(`anon_${list}`)(prepaid));

  await everywhere(bench, "ALTER TABLE event_store_streams RENAME TO parity_streams");
  await refused(bench, "a guest while nobody can read", 503, "source-unavailable", from("anon_course")(prepaid));
  await everywhere(bench, "ALTER TABLE parity_streams RENAME TO event_store_streams");
  await compare.same("the guest after that", 200, from("anon_course")(prepaid));
  await begins(bench);
}

/** An account's shipping turns on with its setup, in the same step, once Fulfillment knows it as active. */
async function begins(bench: Bench) {
  const { compare } = bench;
  // As if the owner had never saved one.
  const [stream, aside] = [`fulfillment.seller-shipping-account:${accounts.owner}`, "parity-aside"];
  await everywhere(
    bench,
    `INSERT INTO event_store_streams
     SELECT (jsonb_populate_record(streams, jsonb_build_object('stream_id', $2::text))).*
     FROM event_store_streams AS streams WHERE stream_id = $1`,
    [stream, aside],
  );
  await everywhere(bench, "UPDATE event_store_events SET stream_id = $2 WHERE stream_id = $1", [stream, aside]);
  await everywhere(bench, "DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
  await everywhere(
    bench,
    "UPDATE event_store_events SET event_id = 'aside_' || event_id WHERE stream_id = $1 AND event_type = $2",
    [aside, allowed],
  );
  const become = (status: string) =>
    everywhere(bench, "UPDATE fulfillment_account_pages SET status = $2 WHERE account_id = $1", [
      accounts.owner,
      status,
    ]);
  const saved = async (name: string, body: unknown, right: string) => {
    const { native } = await compare.same(name, 200, put(bench, setup.account, body));
    const told = is(native.json<Setup>());
    compare.note(name, told === right ? null : `is ${told}, not ${right}`);
  };
  await become("suspended");
  await saved("a suspended account", prepaid, "missing at 1");
  await everywhere(bench, "ALTER TABLE fulfillment_account_pages RENAME TO parity_accounts");
  const before = await stored(bench);
  const unknown = "an account nobody can look up";
  await refused(bench, unknown, 503, "source-unavailable", put(bench, setup.account, later));
  compare.note(unknown, (await stored(bench)) === before ? null : "is stored");
  await everywhere(bench, "ALTER TABLE parity_accounts RENAME TO fulfillment_account_pages");
  await held.align(bench, context);
  await become("active");
  await saved("the same setup, once active", prepaid, "enabled at 2");
  await saved("another setup", later, "enabled at 3");
}

const chosen = "fulfillment.channel-shipping-preferences.set";
const placed = "fulfillment.seller-shipping.setup-recorded.v1";
const allowed = "fulfillment.seller-shipping.support-recorded.v1";

const seller = (accountId: string) => ({ kind: "account", accountId });
const guest = (name: string) => ({ kind: "anonymous", anonymousSellListId: `anon_${name}` });
const operating = ({ at }: Bench, body: unknown, caller: CallerName = "platform admin") =>
  at(support, caller, { method: "POST", body });

/** What an operator lets a seller do. */
export async function supporting(bench: Bench) {
  const { compare, fixture, at } = bench;
  let operations = 0;
  const asked = (owner: unknown, action: string, labelPreference?: string | null, change: Data = {}): Data => ({
    owner,
    action,
    ...(labelPreference === undefined ? {} : { labelPreference }),
    reason: " They asked. ",
    operationId: `parity-${(operations += 1)}`,
    ...change,
  });
  const fresh = seller(id("acc", 800));
  const good = asked(fresh, "initialize");
  const before = await stored(bench);
  for (const body of noObject)
    await refused(bench, `support that is ${body}`, 400, "invalid-input", operating(bench, body));
  for (const [name, body] of [
    ["nothing", {}],
    ["something else besides", { ...good, later: null }],
    ["no owner", { ...good, owner: undefined }],
    ["an owner of another kind", { ...good, owner: { ...fresh, kind: "other" } }],
    ["an owner with more", { ...good, owner: { ...fresh, later: 1 } }],
    ["an owner nobody can be", { ...good, owner: seller("acc_") }],
    ["another action", { ...good, action: "stop" }],
    ["a label to begin with", { ...good, labelPreference: "prepaid-label" }],
    ["null for a label to begin with", { ...good, labelPreference: null }],
    ["no label to take back", asked(fresh, "revoke")],
    ["another label to take back", asked(fresh, "revoke", "other")],
    ["no reason", { ...good, reason: undefined }],
    ["an empty reason", { ...good, reason: " \u00a0" }],
    ["a long reason", { ...good, reason: "x".repeat(501) }],
    ["no operation", { ...good, operationId: undefined }],
    ["an operation with a space", { ...good, operationId: "a b" }],
    ["a long operation", { ...good, operationId: "1".repeat(161) }],
  ] as const)
    await refused(bench, `support with ${name}`, 400, "invalid-input", operating(bench, body));
  for (const [name, { may }] of Object.entries(fixture.callers)) {
    if (name === "platform admin") continue;
    const caller = name as CallerName;
    await refused(bench, `support by ${name}`, 403, "forbidden", operating(bench, good, caller));
    // Who is signed in is told of the body before anybody asks whether they may.
    const [status, code] = may === null ? ([403, "forbidden"] as const) : ([400, "invalid-input"] as const);
    await refused(bench, `support that is no JSON, by ${name}`, status, code, operating(bench, "{", caller));
    for (const method of ["GET", "HEAD"])
      await compare.same(`${method} support by ${name}`, 403, at(supportOf(accounts.owner), caller, { method }));
  }
  const early = asked(fresh, "revoke", "prepaid-label");
  await refused(bench, "taking back what never began", 409, "support-not-initialized", operating(bench, early));
  compare.note("support that was refused", (await stored(bench)) === before ? null : "was stored");

  for (const [w, [who, owner]] of (
    [
      ["an account", fresh],
      ["a guest", guest("operated")],
    ] as const
  ).entries()) {
    const long = { reason: "x".repeat(500), operationId: `${w}-${"1".repeat(158)}` };
    const steps = [
      asked(owner, "initialize"),
      asked(owner, "revoke", "prepaid-label"),
      asked(owner, "revoke", "prepaid-label"),
      asked(owner, "enable", "prepaid-label", long),
      asked(owner, "revoke", "seller-label-later"),
    ];
    // What was done is told again as it was then, by either host.
    for (const [round, doors] of [["", ["front", "back"]] as const, [" again", ["back", "front"]] as const])
      for (const [n, body] of steps.entries()) {
        const name = `step ${n} for ${who}${round}`;
        const { native } = await compare.same(name, 200, operating(bench, body), { door: doors[n % 2]! });
        const { revision } = native.json<Readonly<{ revision: number }>>();
        compare.note(name, revision === n + 1 ? null : `is revision ${revision}`);
      }
    for (const [name, change] of [
      ["another reason", { reason: "Another" }],
      ["another label", { labelPreference: "seller-label-later" }],
      ["another action", { action: "enable" }],
      ["another owner", { owner: seller(id("acc", 801)) }],
    ] as const) {
      const body = { ...steps[1], ...change };
      await refused(
        bench,
        `one operation with ${name}, for ${who}`,
        409,
        "conflicting-operation",
        operating(bench, body),
      );
    }
    const trimmed = { ...steps[0], reason: "They asked." };
    await compare.same(`the first without its spaces, for ${who}`, 200, operating(bench, trimmed));
    const twice = operating(bench, asked(owner, "initialize"));
    await refused(bench, `beginning twice, for ${who}`, 409, "conflicting-operation", twice);
  }
  const left = operating(bench, asked(guest("left"), "enable", "prepaid-label"));
  await refused(bench, "support of a guest who has an account now", 409, "invalidated", left);
  for (const name of oddLists) {
    const body = asked(guest(name), "initialize");
    await refused(bench, `support of ${name}`, 503, "source-unavailable", operating(bench, body));
  }

  for (const account of [accounts.owner, accounts.stranger, accounts.recovery, fresh.accountId, "acc_nobody"])
    for (const method of ["GET", "HEAD"])
      await compare.same(
        `${method} the support of ${account}`,
        200,
        at(supportOf(account), "platform admin", { method }),
      );
  for (const account of [
    "acc_",
    "usr_1",
    "acc_a.b",
    "acc_anonymous_sell_list",
    "%F0%9F%90%89",
    `acc_${"1".repeat(157)}`,
  ])
    await refused(bench, `the support of ${account}`, 400, "invalid-input", at(supportOf(account), "platform admin"));
}

/** Who is an operator: the role a session has is a copy, and what Identity says of the membership counts. */
export async function operators(bench: Bench) {
  const { compare, databases, at } = bench;
  const identity = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "identity").query(sql, [...values]);
  };
  let length = 1;
  const happens = async (kind: string, payload: Data = {}) => {
    for (const side of sides)
      await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
        streamId: memberships,
        expectedVersion: length,
        context: by(admin.userId, admin.accountId),
        events: [{ eventType: `identity.membership.${kind}`, payload: payload as never }],
      });
    length += 1;
  };
  const body = {
    owner: seller(id("acc", 805)),
    action: "initialize",
    reason: "They asked.",
    operationId: "parity-who",
  };
  const asks = [at(supportOf(accounts.owner), "platform admin"), operating(bench, body)];
  const may = async (name: string, status = 200, code = "") => {
    for (const ask of asks)
      if (code) await refused(bench, `${name}: ${ask.path}`, status, code, ask);
      else await compare.same(`${name}: ${ask.path}`, status, ask);
  };
  await may("an administrator");
  await happens("role-changed", { roleKey: "owner" });
  await may("one who was an administrator", 403, "forbidden");
  await happens("role-changed", { roleKey: "platform-admin" });
  await may("one who is one again");
  await happens("revoked");
  await may("one who left", 403, "forbidden");
  await happens("reinstated");
  await may("one who came back");
  const change = (sql: string) =>
    identity(`UPDATE event_store_events SET ${sql} WHERE stream_id = $1 AND stream_version = 1`, [memberships]);
  for (const field of ["membershipId", "userId", "accountId"]) {
    await change(`payload = payload || '{"${field}": "other"}'`);
    await may(`a membership with another ${field}`, 403, "forbidden");
    await change(`payload = '${JSON.stringify(admin)}'`);
  }
  await change("event_type = 'identity.membership.noted'");
  await may("a membership with an event nobody knows", 503, "authority-unavailable");
  await change("event_type = 'identity.membership.granted'");
  await identity("ALTER TABLE event_store_events RENAME TO parity_events");
  await may("a membership nobody can read", 503, "authority-unavailable");
  await identity("ALTER TABLE parity_events RENAME TO event_store_events");
  await may("an administrator after all");
}

/** What a seller still has to ship, for an operator about to close the account. */
export async function unshipped(bench: Bench) {
  const { compare, databases, fixture, at } = bench;
  const mine = unshippedOf(accounts.owner);
  for (const [account, right] of [
    [accounts.owner, { ebay: 3, tcgplayer: 3 }],
    [accounts.stranger, { ebay: 1 }],
    [accounts.suspended, {}],
    ["nobody", {}],
  ] as const) {
    const name = `what ${account} has to ship`;
    const { native } = await compare.same(name, 200, at(unshippedOf(account), "platform admin"));
    const { channels } = native.json<{ channels: readonly Readonly<{ providerKey: string; orders: number }>[] }>();
    const told = JSON.stringify(Object.fromEntries(channels.map(({ providerKey, orders }) => [providerKey, orders])));
    compare.note(name, told === JSON.stringify(right) ? null : `is ${told}`);
    await compare.same(`HEAD ${name}`, 200, at(unshippedOf(account), "platform admin", { method: "HEAD" }));
  }
  for (const [name, { may }] of Object.entries(fixture.callers))
    if (name !== "platform admin")
      await compare.same(`what is to ship, by ${name}`, may === null ? 401 : 403, at(mine, name as CallerName));
  for (const [source, table] of [
    ["channels", "channel_fulfillment_orders"],
    ["fulfillment", "fulfillment_shipment_pages"],
  ] as const) {
    const rename = async (from: string, to: string) => {
      for (const side of sides) await databases.on(side, source).query(`ALTER TABLE ${from} RENAME TO ${to}`);
    };
    await rename(table, "parity_hidden");
    // They differ in one header: the 500 of the native host is that of every route.
    const name = `what is to ship without ${table}`;
    const [typescript, native] = await Promise.all(
      sides.map((side) => compare.alone(name, side, at(mine, "platform admin"), "front", 500)),
    );
    compare.note(name, typescript!.text === native!.text ? null : `${typescript!.text} is ${native!.text}`);
    await rename("parity_hidden", table);
  }
}

const ownPreferences = `fulfillment.channel-shipping-preferences-${accounts.owner}`;
const choose = (bench: Bench, version: number, change: Data) =>
  put(bench, channelPreferences, { version, preferences: { ...savedPreferences, ...change } });
const chosenLast = async ({ compare, at }: Bench) => {
  const { native } = await compare.same("the version now", 200, at(channelPreferences, "owner"));
  return native.json<Readonly<{ version: number }>>().version;
};

/** Somebody else has what a choice needs for a moment, or is first. */
export async function choicesHeldUp(bench: Bench) {
  const { compare, databases } = bench;
  const version = await chosenLast(bench);
  const beside = (maxLetterCards: number, over: number) => (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
      {
        streamId: ownPreferences,
        expectedVersion: over,
        context: by(id("usr", 1), accounts.owner),
        events: [{ eventType: chosen, payload: { preferences: { ...savedPreferences, maxLetterCards } } }],
      },
    ]);
  const lock = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      "fulfillment.seller-shipping-anonymous:anon_held",
    ]);
  const place = put(bench, setup.guest, prepaid, "nobody", "anon_held");
  for (const [name, hold, ask, status] of [
    ["a choice somebody else makes first", beside(17, version), choose(bench, version, { maxLetterCards: 17 }), 200],
    ["a choice another goes before", beside(18, version + 1), choose(bench, version + 1, { maxLetterCards: 19 }), 409],
    ["a place that is held for a moment", lock, place, 200],
  ] as const) {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = compare.same(name, status, ask);
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await held.align(bench, context);
    await compare.same(`${name}, again`, status, ask);
  }
}

/** The host dies before or while a choice is stored. */
export async function choicesCut(bench: Bench) {
  const place = (list: string) => put(bench, setup.guest, prepaid, "nobody", list);
  const begin = (n: number) =>
    operating(bench, {
      owner: seller(id("acc", 810 + n)),
      action: "initialize",
      reason: "They asked.",
      operationId: `parity-cut-${n}`,
    });
  const choice = choose(bench, await chosenLast(bench), { maxLetterCards: 13 });
  for (const [name, request, write, other] of [
    ["a choice", choice, held.inserted(chosen), 500],
    ["a place", place("anon_cut"), held.inserted(placed), 503],
    ["a support", begin(1), held.inserted(allowed), 503],
    ["the commit of a place", place("anon_commit"), held.committing(placed), 200],
    ["the commit of a support", begin(2), held.committing(allowed), 200],
  ] as const)
    await cut(bench, name, request, write, other);
}

/** The native host dies at a write. The other side answers `other` to the same: 200 if both store it. */
export async function cut(bench: Bench, name: string, request: Ask, write: Caught, other: number) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  const isStored = other === 200;
  const undo = [await trap(native, !isStored, write)];
  if (!isStored) undo.push(await trap(databases.on("typescript", context), true, write));
  await compare.alone(`the other side at ${name}`, "typescript", request, "front", other);
  await holding(native, async (caught) => {
    const answer = send(bench.native().port, request).then(
      ({ status }) => `answered ${status}`,
      () => null,
    );
    await caught();
    await bench.native().stop("SIGKILL");
    compare.note(`the caller of the host that died at ${name}`, await answer);
  });
  await until("the end of the write", async () => {
    const busy = await native.query<{ busy: boolean }>(
      "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
    );
    return busy.rows[0]?.busy === false;
  });
  for (const drop of undo) await drop();
  await bench.restart();
  await held.align(bench, context);
  for (const door of ["front", "back"] as const) await compare.same(`${name} again, ${door}`, 200, request, { door });
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function choicesAtOnce(bench: Bench) {
  const { compare, databases, at } = bench;
  const native = databases.on("native", context);
  const length = async (stream: string) => {
    const sql = "SELECT count(*) FROM event_store_events WHERE stream_id = $1";
    return Number((await native.query<{ count: string }>(sql, [stream])).rows[0]!.count);
  };
  const must = (name: string, found: number, right: number) =>
    compare.note(name, found === right ? null : `${found}, not ${right}`);
  const crowd = (name: string, ask: (n: number) => Ask, allowed: readonly number[] = [200]) =>
    atOnce(
      bench,
      name,
      allowed,
      Array.from({ length: crowded }, (_, n) => ask(n)),
    );
  for (let round = 0; round < 3; round += 1) {
    const list = `anon_round-${round}`;
    const from = (line1: string) =>
      put(bench, setup.guest, { ...prepaid, origin: { ...origin, line1 } }, "nobody", list);
    const place = `fulfillment.seller-shipping-anonymous:${list}`;
    await crowd("one place many times", () => from("Side St"));
    must("one place many times", await length(place), 1);
    await crowd("many places", (n) => from(`${n} Side St`));
    must("many places", await length(place), 1 + crowded);

    const accountId = id("acc", 820 + round);
    const operation = {
      owner: seller(accountId),
      action: "initialize",
      reason: "They asked.",
      operationId: `parity-once-${round}`,
    };
    await crowd("one operation many times", () => operating(bench, operation));
    must("one operation many times", await length(`fulfillment.seller-shipping-account:${accountId}`), 1);

    const read = await compare.alone("the version", "native", at(channelPreferences, "owner"), "front", 200);
    const { version } = read.json<Readonly<{ version: number }>>();
    await crowd("one choice many times", () => choose(bench, version, { maxLetterCards: 4 + round }));
    must("one choice many times", await length(ownPreferences), version + 1);
    const many = await crowd(
      "many choices",
      (n) => choose(bench, version + 1, { maxLetterCards: n + 1, parcelPackingWeightOunces: 5 + round }),
      [200, 409],
    );
    must("many choices", many.filter(({ status }) => status === 200).length, 1);
    must("many choices", await length(ownPreferences), version + 2);
  }
}
