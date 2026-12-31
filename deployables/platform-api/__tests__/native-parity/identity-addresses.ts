import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Script } from "./carrier";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { added as addedEvent, happened } from "./identity-accounts";
import {
  align,
  committing,
  conflict,
  events,
  inserted,
  invalid,
  isNew,
  isOld,
  keyOf,
  look,
  nothing,
  receipt,
  refusedFor,
  same,
  struck,
  unknown,
  type Told,
} from "./identity-attempts";
import * as commands from "./identity-commands";
import { managingAgent, platformAgent } from "./identity-fixtures";
import { places } from "./identity-reads";

const own = accounts.owner;
const bookStream = `identity.shipping-address-book-${own}`;
const isEnded = conflict("owner-state-conflict");
const another = conflict("attempt-hash-conflict");
const undecided = refusedFor("address-standardization-suggested");
const undeliverable = refusedFor("shipping-address-undeliverable");
const creating = "action=create";
const updating = (address: string) => `action=update&target=${address}`;

const home = {
  label: "Home",
  name: "Marlow Tidewell",
  company: " ",
  line1: " 12 Lantern St ",
  line2: "Unit 4",
  city: "Springfield",
  state: "il",
  postalCode: "62701",
  country: "us",
  phone: "5550100188",
  email: "Marlow@Example.TEST",
};
const suggest = { addressVerificationDecision: "accept-suggested" } as const;
const keep = { addressVerificationDecision: "keep-original" } as const;

type Who = Readonly<{ caller?: CallerName; account?: string }>;
const keyed = (key: string | null) => (key === null ? {} : { headers: { "Idempotency-Key": key } });
const add = ({ at }: Bench, key: string | null, body: unknown = home, { caller = "owner", account = own }: Who = {}) =>
  at(places(account), caller, { method: "POST", body, ...keyed(key) });
const change = (
  { at }: Bench,
  key: string | null,
  address: string,
  body: unknown = home,
  { caller = "owner", account = own }: Who = {},
) => at(`${places(account)}/${address}`, caller, { method: "PUT", body, ...keyed(key) });

const says = ({ carriers }: Bench, script: Script = {}) => {
  for (const side of sides) carriers![side].says(script);
};
/** What the carrier says of an address it was asked about. */
const delivery = (success: boolean, ...messages: string[]) => ({
  verifications: { delivery: { success, errors: messages.map((message) => ({ code: "E.ADDRESS", message })) } },
});
const corrected: Script = { address: { more: { zip: "62701-1234", street2: "APT 4", ...delivery(true) } } };

/** Holds that both sides asked the carrier the same, and so often. */
function asked({ carriers, compare }: Bench, name: string, times: number) {
  const [typescript, native] = sides.map((side) => carriers![side].asked());
  const is = JSON.stringify(native) === JSON.stringify(typescript);
  const count = native!.length;
  compare.note(`${name}: the carrier`, is && count === times ? null : `was asked ${typescript!.length} and ${count}`);
}

type Current = Readonly<{ id: string; version: number }>;
const currentOf = (told: Partial<Told>) => told.current as Current;

export async function added(bench: Bench) {
  const { compare } = bench;
  says(bench);
  const [first, choice, kept] = [keyOf("ad-1st"), keyOf("ad-chs"), keyOf("ad-kpt")];
  const made = currentOf(await same(bench, "an address", 200, add(bench, first), isNew));
  asked(bench, "an address", 1);
  for (const door of ["front", "back"] as const) {
    await same(bench, `an address, again, ${door}`, 200, add(bench, first), isOld, door);
    await same(
      bench,
      `the same key for another, ${door}`,
      409,
      add(bench, first, { ...home, city: "X" }),
      another,
      door,
    );
    await same(bench, `what came of it, ${door}`, 200, look(bench, first, creating), isOld, door);
    await same(bench, `what came of it by its id, ${door}`, 200, look(bench, first, updating(made.id)), nothing, door);
  }
  await same(
    bench,
    "another way to write the same",
    200,
    add(bench, first, { ...home, state: " IL", country: "US" }),
    isOld,
  );
  asked(bench, "an address that is there", 0);

  says(bench, corrected);
  await same(bench, "an address to be written another way", 400, add(bench, choice), undecided);
  await same(bench, "what came of it", 200, look(bench, choice, creating), nothing);
  const chosen = { ...home, label: null, makeDefault: true, ...suggest };
  const usual = await same(bench, "the way that is suggested", 200, add(bench, choice, chosen), isNew);
  compare.note(
    "the usual address",
    currentOf(usual).version === made.version + 1 ? null : JSON.stringify(usual.current),
  );
  await same(bench, "the way it was", 200, add(bench, kept, { ...home, label: "", ...keep }), isNew);
  asked(bench, "an address in two ways", 3);
  says(bench);
  await same(bench, "a decision nobody asked for", 200, add(bench, keyOf("ad-dec"), { ...home, ...suggest }), isNew);
  await same(
    bench,
    "a decision of nothing",
    200,
    add(bench, keyOf("ad-nul"), { ...home, addressVerificationDecision: null }),
    isNew,
  );
  await same(
    bench,
    "an address without what may be left out",
    200,
    add(bench, keyOf("ad-few"), {
      name: "Marlow Tidewell",
      line1: "12 Lantern St",
      city: "Springfield",
      state: "IL",
      postalCode: "62701",
      line2: null,
    }),
    isNew,
  );
  asked(bench, "three more", 3);
  await bench.sync();
  await compare.same("the addresses", 200, bench.at(places(own), "owner"));
}

export async function changed(bench: Bench) {
  const { compare } = bench;
  says(bench);
  const { id: address, version } = currentOf(
    await same(bench, "one to change", 200, add(bench, keyOf("up-one")), isNew),
  );
  const is = (name: string, told: Partial<Told>, expected: number) =>
    compare.note(name, currentOf(told).version === expected ? null : `is at ${currentOf(told).version}`);
  const ask = (word: string, body: unknown, to = address) => change(bench, keyOf(word), to, body);
  is("no change", await same(bench, "no change", 200, ask("up-non", home), isNew), version);
  is(
    "no change, not usual",
    await same(bench, "no change, not usual", 200, ask("up-not", { ...home, makeDefault: false }), isNew),
    version,
  );
  is(
    "another label",
    await same(bench, "another label", 200, ask("up-lbl", { ...home, label: " Shop " }), isNew),
    version + 1,
  );
  is(
    "the usual label",
    await same(bench, "the usual label", 200, ask("up-lbn", { ...home, label: " " }), isNew),
    version + 2,
  );
  is(
    "the usual label, written",
    await same(
      bench,
      "the usual label, written",
      200,
      ask("up-lbw", { ...home, label: "Marlow Tidewell - Springfield, IL" }),
      isNew,
    ),
    version + 2,
  );
  is(
    "the usual one",
    await same(bench, "the usual one", 200, ask("up-usl", { ...home, label: "", makeDefault: true }), isNew),
    version + 3,
  );
  is(
    "the usual one, again",
    await same(bench, "the usual one, again", 200, ask("up-us2", { ...home, label: "", makeDefault: true }), isNew),
    version + 3,
  );
  is(
    "another place",
    await same(bench, "another place", 200, ask("up-plc", { ...home, line1: "14 Lantern St" }), isNew),
    version + 4,
  );
  for (const door of ["front", "back"] as const) {
    await same(
      bench,
      `another place, again, ${door}`,
      200,
      ask("up-plc", { ...home, line1: "14 Lantern St" }),
      isOld,
      door,
    );
    await same(bench, `what came of it, ${door}`, 200, look(bench, keyOf("up-plc"), updating(address)), isOld, door);
    await same(bench, `the key of a change for a new one, ${door}`, 403, add(bench, keyOf("up-plc")), {}, door);
  }
  asked(bench, "changes", 9);
  says(bench, corrected);
  await same(bench, "another way to write it", 400, ask("up-chs", home), undecided);
  await same(bench, "the way that is suggested", 200, ask("up-chs", { ...home, ...suggest }), isNew);
  await same(bench, "the way that is suggested, once more", 200, ask("up-ch2", { ...home, ...suggest }), isNew);
  await same(bench, "the way it was", 200, ask("up-kpt", { ...home, ...keep }), isNew);
  await same(bench, "one nobody has, in two ways", 400, ask("up-nob", home, id("adr", 30)), undecided);
  says(bench);
  await same(bench, "one nobody has", 409, ask("up-nob", home, id("adr", 30)), isEnded);
  asked(bench, "more changes", 6);
  const archived = bench.at(`${places(own)}/${address}/archive`, "owner", {
    method: "POST",
    body: {},
    ...keyed(keyOf("up-end")),
  });
  await same(bench, "one that is given up", 200, archived, isNew);
  await same(bench, "one that was given up, changed", 409, ask("up-gon", home), isEnded);
  asked(bench, "one that was given up", 1);
}

export async function refused(bench: Bench) {
  const { compare } = bench;
  says(bench);
  const before = await events(bench);
  const long = "x".repeat(1_000);
  for (const [word, ask] of [
    ["added", (key: string, body: unknown, who?: Who) => add(bench, key, body, who)],
    ["changed", (key: string, body: unknown, who?: Who) => change(bench, key, id("adr", 30), body, who)],
  ] as const) {
    const key = keyOf("ad-non");
    for (const [name, status, request, expected] of [
      ["no JSON", 500, ask(key, "{"), {}],
      ["no body", 500, ask(key, ""), {}],
      ["null", 400, ask(key, "null"), invalid],
      ["a list", 400, ask(key, []), invalid],
      ["an empty key", 400, ask("", home), refusedFor("interruption-safe-client-required")],
      ["a field nobody knows", 400, ask(key, { ...home, postal_code: "1" }), invalid],
      ["a number", 400, ask(key, { ...home, postalCode: 62701 }), invalid],
      ["a name that is too long", 400, ask(key, { ...home, name: `${long}x` }), invalid],
      ["a wish in words", 400, ask(key, { ...home, makeDefault: "true" }), invalid],
      ["a wish of nothing", 400, ask(key, { ...home, makeDefault: null }), invalid],
      ["another decision", 400, ask(key, { ...home, addressVerificationDecision: "neither" }), invalid],
      ["an empty decision", 400, ask(key, { ...home, addressVerificationDecision: "" }), invalid],
      ["nothing", 400, ask(key, {}), {}],
      ["no recipient", 400, ask(key, { ...home, name: "\ufeff " }), {}],
      ["no street", 400, ask(key, { ...home, line1: null, city: "" }), {}],
      ["no city", 400, ask(key, { ...home, city: undefined, state: "" }), {}],
      ["no state", 400, ask(key, { ...home, state: "" }), {}],
      ["no code", 400, ask(key, { ...home, postalCode: " " }), {}],
      ["another account's", 403, ask(key, "{", { account: accounts.stranger }), {}],
      ["another account's, by an administrator", 403, ask(key, home, { caller: "platform admin" }), {}],
      ["an address of no account", 400, ask(key, home, { account: id("usr", 1) }), {}],
    ] as const)
      await same(bench, `${word}: ${name}`, status, request, expected);
  }
  asked(bench, "what says no address", 0);
  for (const target of [id("usr", 1), `adr_${"1".repeat(97)}`])
    await same(bench, `changed: ${target.slice(0, 8)}`, 400, change(bench, keyOf("ad-non"), target), invalid);
  // What no history may hold: a label made of three long texts.
  const endless = { ...home, label: "", name: long, city: long, state: long };
  await same(bench, "a label that is too long", 503, add(bench, keyOf("ad-lng"), endless), unknown);
  for (const query of [creating, updating(id("adr", 30)), `${creating}&target=${id("adr", 30)}`, "action=update"])
    await same(bench, `what came of nothing: ${query}`, 200, look(bench, keyOf("ad-non"), query), nothing);
  says(bench);
  bench.carriers!.typescript.asked();
  bench.carriers!.native.asked();
  const after = await events(bench);
  compare.note("what is refused", after === before ? null : `stored ${after - before}`);
}

export async function doubted(bench: Bench) {
  const cases: readonly (readonly [string, Script, 200 | 400, Partial<Told>])[] = [
    ["d-500", { address: { status: 500, body: "{" } }, 200, isNew],
    ["d-422", { address: { status: 422, body: { error: { message: "No." } } } }, 200, isNew],
    ["d-hang", { address: { hangsUp: true } }, 200, isNew],
    ["d-text", { address: { body: "nothing" } }, 200, isNew],
    ["d-null", { address: { body: null } }, 200, isNew],
    ["d-zip", { address: { more: { zip: 62_701 } } }, 200, isNew],
    ["d-none", { address: { body: {} } }, 200, isNew],
    ["d-slow", { address: { more: delivery(false, "Try later", " ") } }, 200, isNew],
    ["d-two", { address: { more: { zip: "62702", ...delivery(false, "Try later") } } }, 200, isNew],
    ["d-bad", { address: { more: delivery(false, "Address is invalid") } }, 400, undeliverable],
    ["d-gone", { address: { more: delivery(false, "Undeliverable") } }, 400, undeliverable],
  ];
  for (const [word, script, status, expected] of cases) {
    says(bench, script);
    await same(bench, `an address, ${word}`, status, add(bench, keyOf(word)), expected);
    await same(bench, `an address without a key, ${word}`, status === 200 ? 201 : 400, add(bench, null));
  }
  for (const [word, decision] of [
    ["d-sugg", suggest],
    ["d-keep", keep],
  ] as const) {
    says(bench, { address: { more: { zip: "62702", ...delivery(false) } } });
    await same(bench, `one nobody is sure of, ${word}`, 200, add(bench, keyOf(word), { ...home, ...decision }), isNew);
  }
  asked(bench, "whatever it says", cases.length * 2 + 2);
}

export async function plain(bench: Bench) {
  const { compare } = bench;
  says(bench);
  const isAdded = { stored: 1 };
  const does = (name: string, status: number, ask: Ask, expected = {}, door?: "front" | "back") =>
    commands.same(bench, name, status, ask, expected, door);
  await does("an address without a key", 201, add(bench, null), isAdded);
  await does(
    "an address without a key, by an administrator",
    201,
    add(bench, null, home, { caller: "platform admin" }),
    isAdded,
    "back",
  );
  await does(
    "an address in other words",
    201,
    add(bench, null, {
      recipientName: " Marlow Tidewell ",
      name: null,
      line1: 12,
      city: ["Spring", "field"],
      state: "il",
      postal_code: 62_701,
      country: "",
      phone: false,
      label: 7,
      makeDefault: "true",
      addressVerificationDecision: "neither",
      note: "nobody reads this",
    }),
    isAdded,
  );
  asked(bench, "addresses without a key", 3);
  const [typescript, native] = await Promise.all(
    sides.map(async (side) => {
      const sql =
        "SELECT payload->>'shippingAddressId' AS id FROM event_store_events WHERE stream_id = $1 AND event_type = 'identity.shipping-address.added' ORDER BY stream_version DESC LIMIT 1";
      return (await bench.databases.on(side, "identity").query<{ id: string }>(sql, [bookStream])).rows[0]!.id;
    }),
  );
  const last =
    (body: unknown = home, who?: Who) =>
    (side: "typescript" | "native") =>
      change(bench, null, side === "native" ? native! : typescript!, body, who);
  await compare.same("one changed without a key", 200, last());
  await compare.same("one changed without a key, again", 200, last(), { door: "back" });
  says(bench, corrected);
  await compare.same("one in two ways", 409, last());
  await compare.same("one in the way that is suggested", 200, last({ ...home, ...suggest }));
  await compare.same("one in the way it was", 200, last({ ...home, ...keep, makeDefault: true }));
  await does("a new one in two ways", 409, add(bench, null));
  says(bench);
  asked(bench, "changes without a key", 6);
  const nobody = id("adr", 30);
  for (const [name, status, ask] of [
    ["no JSON", 500, add(bench, null, "{")],
    ["null", 500, add(bench, null, "null")],
    ["a list", 400, add(bench, null, [])],
    ["nothing", 400, add(bench, null, {})],
    ["no state", 400, add(bench, null, { ...home, state: "\u00a0" })],
    ["a country of spaces", 409, add(bench, null, { ...home, country: " " })],
    ["another account's", 403, add(bench, null, "{", { account: accounts.stranger })],
    ["an address of no account", 400, add(bench, null, "{", { account: id("usr", 1) })],
    ["one nobody has", 400, change(bench, null, nobody)],
    ["one nobody has, without a street", 400, change(bench, null, nobody, { ...home, line1: "" })],
    ["the id of a user", 400, change(bench, null, id("usr", 1))],
    ["the id of a user, and no JSON", 500, change(bench, null, id("usr", 1), "{")],
  ] as const)
    await does(`without a key: ${name}`, status, ask);
  for (const side of sides) bench.carriers![side].asked();
  await bench.sync();
  await compare.same("the addresses after changes without a key", 200, bench.at(places(own), "owner"));
}

export async function callers(bench: Bench) {
  says(bench);
  const elsewhere = ["stranger", "recovery", "platform admin", managingAgent, platformAgent];
  const others = [...elsewhere, "platform admin's agent of the catalog only"];
  for (const [n, [name, caller]] of Object.entries(bench.fixture.callers).entries()) {
    const who = { caller: name as CallerName };
    const status = refusal(caller, "accounts.manage");
    const isTheirs = !others.includes(name) || name === managingAgent;
    await same(
      bench,
      `an address by ${name}`,
      status ?? (isTheirs ? 200 : 403),
      add(bench, keyOf(`ad-w${n}`), home, who),
    );
    const missing = change(bench, keyOf(`ad-m${n}`), id("adr", 30), home, who);
    await same(bench, `a change by ${name}`, status ?? (isTheirs ? 409 : 403), missing);
    const isLet = isTheirs || name === "platform admin";
    const unkeyed = change(bench, null, id("adr", 30), home, who);
    await bench.compare.same(`a change without a key by ${name}`, status ?? (isLet ? 400 : 403), unkeyed);
  }
  for (const side of sides) bench.carriers![side].asked();
}

/** Somebody else changes the book in the moment the carrier takes to answer. */
export async function overtaken(bench: Bench) {
  let reached = 0;
  let release = () => {};
  const both = new Promise<void>((resolve) => (release = resolve));
  const first = async () => {
    reached += 1;
    if (reached === sides.length) {
      await happened(bench, bookStream, [addedEvent(20, "2026-11-06T00:00:00.000Z")]);
      release();
    }
    await both;
  };
  says(bench, { address: { first } });
  const late = add(bench, keyOf("ad-lat"));
  await same(bench, "an address that comes too late", 409, late, conflict("owner-version-conflict"));
  // The TypeScript gives up what it had already stored.
  await align(bench);
  says(bench);
  await same(bench, "the same address after that", 200, late, isNew);
  asked(bench, "an address that comes too late", 2);
}

export async function died(bench: Bench) {
  says(bench);
  const [placed, replaced] = ["identity.shipping-address.added", "identity.shipping-address.updated"];
  for (const [word, write, isStored] of [
    ["ad-x1", inserted(receipt), false],
    ["ad-x2", inserted(placed), false],
    ["ad-x3", committing(placed), true],
  ] as const) {
    const key = keyOf(word);
    await struck(bench, word, write, isStored, {
      key,
      ask: add(bench, key, { ...home, label: word }),
      query: creating,
    });
  }
  const { id: address } = currentOf(await same(bench, "one to lose", 200, add(bench, keyOf("ad-x4")), isNew));
  const key = keyOf("ad-x5");
  await struck(bench, "ad-x5", committing(replaced), true, {
    key,
    ask: change(bench, key, address, { ...home, label: "Lost" }),
    query: updating(address),
  });
  for (const side of sides) bench.carriers![side].asked();
}

/** Without an account at the carrier the TypeScript API answers, which has one here. */
export async function relayed(bench: Bench) {
  says(bench, corrected);
  await bench.restart({ EASYPOST_API_KEY: "" });
  const key = keyOf("ad-rel");
  const goes = (name: string, status: number, body: unknown, expected: Partial<Told>) =>
    same(bench, name, status, add(bench, key, body), expected, "front", true);
  await goes("an address elsewhere", 400, home, undecided);
  await goes("an address elsewhere, chosen", 200, { ...home, ...suggest }, isNew);
  await same(bench, "what came of it here", 200, look(bench, key, creating), isOld);
  await bench.compare.same("an address elsewhere without a key", 409, add(bench, null), { relayed: true });
  asked(bench, "an address elsewhere", 3);
  await bench.restart();
  await same(bench, "an address elsewhere, again here", 200, add(bench, key, { ...home, ...suggest }), isOld);
  asked(bench, "an address that is there already", 0);
  says(bench);
}

export async function stored(bench: Bench) {
  const { compare, databases, carriers } = bench;
  await bench.sync();
  for (const [table, order] of [
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
    ["identity_shipping_addresses", "created_at, shipping_address_id"],
  ] as const) {
    const sql = `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`;
    const rows = await compare.rows(table, (side) => databases.on(side, "identity"), sql);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const side of sides) {
    const strangers = carriers![side].strangers;
    compare.note(
      `the carrier of ${side}`,
      strangers.length === 0 ? null : `was asked without its key: ${strangers.join()}`,
    );
  }
}

export async function crowds(bench: Bench) {
  const { compare } = bench;
  says(bench);
  const crowd = 12;
  const before = await events(bench);
  const once = add(bench, keyOf("ad-all"));
  const same = await atOnce(
    bench,
    "one address many times",
    [200, 409, 503],
    Array.from({ length: crowd }, () => once),
  );
  const newly = same.filter(({ status, json }) => status === 200 && json<Told>().newlyCommitted).length;
  const more = (await events(bench)) - before;
  compare.note(
    "one address many times",
    newly === 1 && more === 2 ? null : `${newly} were first and ${more} events stored`,
  );
  await compare.alone("one address many times, after all", "native", once, "front", 200);
}
