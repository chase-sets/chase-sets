import { randomUUID } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import {
  align,
  blocking,
  broken,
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
  waiting,
  type Told,
} from "./identity-attempts";
import { invented, managingAgent, platformAgent } from "./identity-fixtures";
import { one, places } from "./identity-reads";

/** What the account becomes here. None of it may be logged. */
export const shops = ["Tidewell Paper Trading", "Tidewell's Shelf", 'Holloway "Quoted" Cards'] as const;

const profile = (one: string) => `action=update-profile&target=${one}`;
const using = (one: string) => `action=default&target=${one}`;
const archiving = (one: string) => `action=archive&target=${one}`;
const own = accounts.owner;
const accountStream = `identity.account-${own}`;
const bookStream = `identity.shipping-address-book-${own}`;

const forbidden = refusedFor("authorization_forbidden");
const interrupted = refusedFor("interruption-safe-client-required");
const isEnded = conflict("owner-state-conflict");
const overtaken = conflict("owner-version-conflict");
const another = conflict("attempt-hash-conflict");

const named = (name: unknown, displayName?: unknown) => ({
  name,
  ...(displayName === undefined ? {} : { displayName }),
});

type Who = Readonly<{ caller?: CallerName; account?: string }>;
const keyed = (key: string | null) => (key === null ? {} : { headers: { "Idempotency-Key": key } });

const rename = ({ at }: Bench, key: string | null, body: unknown, { caller = "owner", account = own }: Who = {}) =>
  at(one(account), caller, { method: "PUT", body, ...keyed(key) });
const change =
  (what: "default" | "archive") =>
  (
    { at }: Bench,
    key: string | null,
    place: string,
    { caller = "owner", account = own }: Who = {},
    body: unknown = {},
  ) =>
    at(`${places(account)}/${place}/${what}`, caller, { method: "POST", body, ...keyed(key) });
const use = change("default");
const archive = change("archive");

type Current = Readonly<{ id: string; version: number; status: string }>;
const currentOf = (told: Partial<Told>) => told.current as Current;
const is = ({ compare }: Bench, name: string, told: Partial<Told>, version: number, status = "active") => {
  const found = currentOf(told);
  compare.note(name, found.version === version && found.status === status ? null : JSON.stringify(found));
};

const audited = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: own },
} as unknown as EventStoreContext;

/** How far a stream is, which has to be the same on both sides. */
async function versionOf({ compare, databases }: Bench, stream: string) {
  const versions = await Promise.all(
    sides.map(async (side) => {
      const sql = "SELECT current_version::text AS version FROM event_store_streams WHERE stream_id = $1";
      const { rows } = await databases.on(side, "identity").query<{ version: string }>(sql, [stream]);
      return Number(rows[0]?.version ?? 0);
    }),
  );
  compare.note(stream, versions[0] === versions[1] ? null : `is at ${versions.join(" and ")}`);
  return versions[0]!;
}

const appended = (events: readonly (readonly [string, JsonObject])[], stream: string, version: number) => ({
  streamId: stream,
  expectedVersion: version || ("no_stream" as const),
  context: audited,
  events: events.map(([type, payload]) => ({ eventType: `identity.${type}`, payload })),
});

/** Stores events on both sides that no change of these routes makes. */
async function happened(bench: Bench, stream: string, events: readonly (readonly [string, JsonObject])[]) {
  const version = await versionOf(bench, stream);
  for (const side of sides)
    await createPostgresEventStore({ pool: bench.databases.on(side, "identity") }).appendToStream(
      appended(events, stream, version),
    );
}

const place = (n: number) => id("adr", 60 + n);
const address = {
  name: invented.juniper,
  company: null,
  line1: invented.street,
  line2: null,
  city: "Nowhere",
  state: "ZZ",
  postalCode: "00000",
  country: "US",
  phone: invented.phone,
  email: null,
};
const written = (n: number, at: string, isDefault = false, account: string = own) =>
  ({ accountId: account, shippingAddressId: place(n), label: `Place ${n}`, address, isDefault, addedAt: at }) as const;
const added = (n: number, at: string, isDefault = false, account: string = own) =>
  ["shipping-address.added", written(n, at, isDefault, account)] as const;

export async function profiled(bench: Bench) {
  const { compare, at } = bench;
  const before = await events(bench);
  const key = keyOf("p-none");
  const good = named(shops[0], shops[1]);
  const unsafe = (code: string) => ({ error: { code } }) as unknown as Partial<Told>;
  for (const [name, status, ask, expected] of [
    ["a body that is no JSON", 500, rename(bench, key, "{"), {}],
    ["no body", 500, rename(bench, key, ""), {}],
    ["no JSON for no account", 500, rename(bench, "", "{", { account: id("usr", 1) }), {}],
    ["the id of a user", 400, rename(bench, "", "[]", { account: id("usr", 1) }), {}],
    ["an empty key", 400, rename(bench, "", "[]"), interrupted],
    ["a key of another kind", 400, rename(bench, id("att", 1), good), interrupted],
    ["null", 400, rename(bench, key, "null"), invalid],
    ["a list", 400, rename(bench, key, []), invalid],
    ["a number for a name", 400, rename(bench, key, named(7)), invalid],
    ["a field nobody knows", 400, rename(bench, key, { ...good, status: "active" }), invalid],
    ["a name that is too long", 400, rename(bench, key, named("x".repeat(1_001))), invalid],
    ["an id that is too long", 400, rename(bench, key, good, { account: `acc_${"1".repeat(97)}` }), invalid],
    ["no name", 400, rename(bench, key, {}), {}],
    ["a name that is null", 400, rename(bench, key, named(null, shops[1])), {}],
    ["a name of spaces", 400, rename(bench, key, named(" \t\u00a0\ufeff", shops[1])), {}],
    ["no name to be shown", 400, rename(bench, key, named(shops[0], " ")), {}],
    ["a shown name that is null", 400, rename(bench, key, named(shops[0], null)), {}],
    ["neither name", 400, rename(bench, key, named("", "")), {}],
    ["somebody else's account", 403, rename(bench, key, good, { account: accounts.stranger }), forbidden],
    ["an account nobody has", 403, rename(bench, key, good, { account: id("acc", 99) }), forbidden],
    ["another's, by an administrator", 403, rename(bench, key, good, { caller: "platform admin" }), forbidden],
    // Its account has no history.
    [
      "an administrator's own",
      409,
      rename(bench, key, good, { caller: "platform admin", account: accounts.platform }),
      isEnded,
    ],
  ] as const)
    await same(bench, `a profile of ${name}`, status, ask, expected);
  for (const [code, name] of [
    ["text_control_character", "a\u0007b"],
    ["text_direction_override", "a\u202eb"],
    ["text_unsafe_link", "see java\u00adscript:x"],
    ["text_unsafe_link", "http://a.example.test"],
    ["text_duplicate_link", "https://a.example.test/x https://A.example.test/x/."],
  ] as const) {
    for (const body of [named(shops[0], name), named(name)]) {
      const told = await same(bench, `a name with ${code}`, 400, rename(bench, key, body));
      compare.note(
        `a name with ${code}`,
        JSON.stringify(told) === JSON.stringify(unsafe(code)) ? null : JSON.stringify(told),
      );
    }
  }
  await same(bench, "what came of no profile", 200, look(bench, key, profile(own)), nothing);
  const after = await events(bench);
  compare.note("profiles that are refused", after === before ? null : `stored ${after - before}`);

  const version = await versionOf(bench, accountStream);
  const [first, quiet, bare, odd] = ["p-1st", "p-same", "p-bare", "p-odd"].map(keyOf) as [
    string,
    string,
    string,
    string,
  ];
  const start = rename(bench, first, named(` ${shops[0]}\u00a0`, shops[1]));
  is(bench, "a first profile", await same(bench, "a first profile", 200, start, isNew), version + 1);
  for (const door of ["front", "back"] as const) {
    await same(bench, `the first profile again, ${door}`, 200, start, isOld, door);
    const turned = rename(bench, first.toUpperCase(), { displayName: shops[1], name: shops[0] });
    await same(bench, `the first profile the other way round, ${door}`, 200, turned, isOld, door);
    for (const body of [named(shops[0]), named(shops[0], shops[2]), named("", ""), named(shops[0], "data:x")])
      await same(bench, `the first key for another profile, ${door}`, 409, rename(bench, first, body), another, door);
    await same(bench, `the first key to use an address, ${door}`, 403, use(bench, first, place(1)), forbidden, door);
    for (const [who, expected] of [
      ["owner", isOld],
      [managingAgent as CallerName, isOld],
      ["manager", nothing],
      ["stranger", nothing],
    ] as const)
      await same(
        bench,
        `what came of it, to ${who}, ${door}`,
        200,
        look(bench, first, profile(own), who),
        expected,
        door,
      );
    for (const query of [profile(accounts.stranger), using(place(1)), "action=update-profile"])
      await same(bench, `what came of ${query}, ${door}`, 200, look(bench, first, query), nothing, door);
  }
  const stored = await events(bench);
  const unchanged = await same(bench, "the names it has", 200, rename(bench, quiet, named(shops[0], shops[1])), isNew);
  is(bench, "the names it has", unchanged, version + 1);
  compare.note("the names it has", (await events(bench)) === stored + 1 ? null : "is more than a receipt");
  await same(bench, "the names it has, again", 200, rename(bench, quiet, named(shops[0], shops[1])), isOld, "back");
  // Without a name to be shown it is shown under the only one there is.
  const alone = rename(bench, bare, named(shops[2]));
  is(bench, "one name alone", await same(bench, "one name alone", 200, alone, isNew, "back"), version + 2);
  await same(bench, "one name alone, again", 200, alone, isOld);
  await same(bench, "one name alone, said twice", 409, rename(bench, bare, named(shops[2], shops[2])), another);
  const queer = rename(bench, odd, named("\u00e9\u{1f0a1}\u2028<&>'", "\\ %25 \r\n\t https://a.example.test/data:x"));
  await same(bench, "odd names", 200, queer, isNew);
  await same(bench, "odd names, again", 200, queer, isOld, "back");

  // What is shown already may stay, whatever it is.
  await happened(bench, accountStream, [
    ["account.profile-updated", { name: shops[0], displayName: "http://old.example.test" }],
  ]);
  const kept = rename(bench, keyOf("p-kept"), named(shops[2], "http://old.example.test"));
  await same(bench, "a shown name that was there before", 200, kept, isNew);
  const zero = keyOf("p-zero");
  await same(
    bench,
    "a name that cannot be stored",
    503,
    rename(bench, zero, '{"name":"a\\u0000b","displayName":"x"}'),
    unknown,
  );
  await same(bench, "what came of a name that cannot be stored", 200, look(bench, zero, profile(own)), nothing);

  const theirs = { caller: "stranger", account: accounts.stranger } as const;
  const suspended = await same(
    bench,
    "a suspended account",
    200,
    rename(bench, first, named(shops[0], shops[1]), theirs),
    isNew,
  );
  compare.note(
    "a suspended account",
    currentOf(suspended).status === "suspended" ? null : JSON.stringify(suspended.current),
  );
  await compare.same("a profile without a key", 200, rename(bench, null, named(shops[0], shops[1])), { relayed: true });
  await bench.sync();
  const { native } = await compare.same("the account after all", 200, at(one(own), "owner"));
  compare.note("the account after all", native.text.includes(shops[1]) ? null : "is as it was");
}

export async function placed(bench: Bench) {
  const { compare, at, databases } = bench;
  const none = keyOf("a-none");
  // The one there is was added through the TypeScript API, so each side has an id of its own for it.
  const there = await Promise.all(
    sides.map(async (side) => {
      const sql = "SELECT payload->>'shippingAddressId' AS id FROM event_store_events WHERE stream_id = $1";
      return (await databases.on(side, "identity").query<{ id: string }>(sql, [bookStream])).rows.map(({ id }) => id);
    }),
  );
  if (there[0]!.length > 0) {
    const alone = await promoted(bench, () =>
      same(
        bench,
        "the only one given up",
        200,
        (side) => archive(bench, keyOf("a-only"), there[sides.indexOf(side)]![0]!),
        isNew,
      ),
    );
    compare.note("the only one given up", alone.rows.every((next) => next === null) ? null : alone.rows.join(" and "));
  }
  await happened(bench, bookStream, [
    added(1, "2026-11-01T00:00:00.000Z", true),
    added(2, "2026-11-03T00:00:00.000Z"),
    added(3, "2026-11-05T00:00:00Z"),
    added(4, "2026-11-05T00:00:00.500Z"),
    added(5, "2026-11-04T00:00:00.000Z"),
  ]);
  const version = await versionOf(bench, bookStream);
  const before = await events(bench);
  const nobody = place(30);
  for (const [word, ask] of [
    ["used", use],
    ["given up", archive],
  ] as const)
    for (const [name, status, asked, expected] of [
      ["an address of no account", 400, ask(bench, "", "x", { account: id("usr", 1) }), {}],
      ["another account's", 403, ask(bench, "", "x", { account: accounts.stranger }), {}],
      ["another account's, by an administrator", 403, ask(bench, none, place(1), { caller: "platform admin" }), {}],
      ["one with an empty key", 400, ask(bench, "", "x"), interrupted],
      ["one with a key of another kind", 400, ask(bench, id("att", 1), place(1)), interrupted],
      ["the id of a user", 400, ask(bench, none, id("usr", 1)), invalid],
      ["an id that is too long", 400, ask(bench, none, `adr_${"1".repeat(97)}`), invalid],
      ["one nobody has", 409, ask(bench, none, nobody), isEnded],
      [
        "one of an account without any",
        409,
        ask(bench, none, place(1), { caller: "stranger", account: accounts.stranger }),
        isEnded,
      ],
    ] as const)
      await same(bench, `${name}, ${word}`, status, asked, expected);
  for (const query of [using(place(1)), archiving(place(1)), using(nobody), using(own)])
    await same(bench, `what came of nothing: ${query}`, 200, look(bench, none, query), nothing);
  const after = await events(bench);
  compare.note("addresses that are refused", after === before ? null : `stored ${after - before}`);

  const [first, quiet, gone, late, twice] = ["a-1st", "a-same", "a-gone", "a-late", "a-twic"].map(keyOf) as [
    string,
    string,
    string,
    string,
    string,
  ];
  const unread = use(bench, first, place(2), {}, "{");
  is(bench, "another one used", await same(bench, "another one used", 200, unread, isNew), version + 1);
  for (const door of ["front", "back"] as const) {
    await same(bench, `another one used, again, ${door}`, 200, use(bench, first, place(2)), isOld, door);
    await same(bench, `the same key for a third, ${door}`, 403, use(bench, first, place(3)), forbidden, door);
    await same(bench, `the same key to give it up, ${door}`, 403, archive(bench, first, place(2)), forbidden, door);
    await same(bench, `what came of using it, ${door}`, 200, look(bench, first, using(place(2))), isOld, door);
    for (const query of [using(place(3)), archiving(place(2)), "action=default", profile(own)])
      await same(bench, `what came of ${query}, ${door}`, 200, look(bench, first, query), nothing, door);
    await same(
      bench,
      `what came of it, to the manager, ${door}`,
      200,
      look(bench, first, using(place(2)), "manager"),
      nothing,
      door,
    );
  }
  const stored = await events(bench);
  is(
    bench,
    "the usual one used",
    await same(bench, "the usual one used", 200, use(bench, quiet, place(2)), isNew),
    version + 1,
  );
  compare.note("the usual one used", (await events(bench)) === stored + 1 ? null : "is more than a receipt");
  await same(bench, "the usual one used, again", 200, use(bench, quiet, place(2)), isOld, "back");

  // The newest of the others follows it: the times are in the order of a dictionary, not of a clock.
  const { rows } = await promoted(bench, () =>
    same(bench, "the usual one given up", 200, archive(bench, gone, place(2)), isNew),
  );
  compare.note(
    "the usual one given up",
    rows.every((next) => next === rows[0] && next !== null) ? null : rows.join(" and "),
  );
  await same(bench, "the usual one given up, again", 200, archive(bench, gone, place(2)), isOld, "back");
  await same(bench, "one that was given up, used", 409, use(bench, none, place(2)), isEnded);
  const again = await events(bench);
  is(
    bench,
    "given up twice",
    await same(bench, "given up twice", 200, archive(bench, twice, place(2)), isNew, "back"),
    version + 2,
  );
  compare.note("given up twice", (await events(bench)) === again + 1 ? null : "is more than a receipt");
  await same(bench, "given up twice, again", 200, archive(bench, twice, place(2)), isOld);
  const other = await promoted(bench, () =>
    same(bench, "one that is not used given up", 200, archive(bench, late, place(1)), isNew),
  );
  compare.note(
    "one that is not used given up",
    other.rows.every((next) => next === null) ? null : other.rows.join(" and "),
  );
  await same(bench, "what came of the first after all", 200, look(bench, first, using(place(2))), isOld);

  await happened(bench, `identity.shipping-address-book-${accounts.stranger}`, [
    added(40, "2026-11-01T00:00:00.000Z", true, accounts.stranger),
  ]);
  const theirs = { caller: "stranger", account: accounts.stranger } as const;
  const last = await promoted(bench, () =>
    same(bench, "the only one of a stranger given up", 200, archive(bench, first, place(40), theirs), isNew),
  );
  compare.note("the only one given up", last.rows.every((next) => next === null) ? null : last.rows.join(" and "));

  const relay = { relayed: true };
  await compare.same("one used without a key", 200, use(bench, null, place(3)), relay);
  await compare.same("one given up without a key", 200, archive(bench, null, place(3)), relay);
  await bench.sync();
  const asked = at(`${places(own)}?includeArchived=true`, "owner");
  await compare.same("the addresses after all", 200, asked);
}

/** What each side made the usual address in the change that `during` asks for. */
async function promoted({ databases }: Bench, during: () => Promise<unknown>) {
  await during();
  const rows = await Promise.all(
    sides.map(async (side) => {
      const sql =
        "SELECT payload->>'promotedDefaultShippingAddressId' AS next FROM event_store_events ORDER BY global_position DESC LIMIT 1";
      return (await databases.on(side, "identity").query<{ next: string | null }>(sql)).rows[0]!.next;
    }),
  );
  return { rows };
}

export async function managers(bench: Bench) {
  const { fixture } = bench;
  const agents = [platformAgent, "platform admin's agent of the catalog only"];
  const elsewhere = ["stranger", "recovery", "platform admin", ...agents];
  for (const [n, [name, caller]] of Object.entries(fixture.callers).entries()) {
    const who = { caller: name as CallerName };
    const status = refusal(caller, "accounts.manage") ?? (elsewhere.includes(name) ? 403 : 200);
    const [profiles, usual] = [keyOf(`p-w${n}`), keyOf(`a-w${n}`)];
    await same(bench, `a profile by ${name}`, status, rename(bench, profiles, named(shops[0], `Shelf ${n}`), who));
    await same(bench, `an address used by ${name}`, status, use(bench, usual, place(n % 2 ? 4 : 5), who));
    const missing = archive(bench, keyOf(`a-m${n}`), place(30), who);
    await same(bench, `an address given up by ${name}`, status === 200 ? 409 : status, missing);
    const expected = status === 200 ? isOld : caller.may === null ? {} : nothing;
    for (const [key, query] of [
      [profiles, profile(own)],
      [usual, using(place(n % 2 ? 4 : 5))],
    ] as const) {
      const asked = look(bench, key, query, who.caller);
      await same(bench, `what came of ${query}, to ${name}`, caller.may === null ? 401 : 200, asked, expected);
    }
  }
}

export async function garbled(bench: Bench) {
  const key = keyOf("p-brk");
  const body = named(shops[1], shops[0]);
  await same(bench, "a profile before the damage", 200, rename(bench, key, body), isNew);
  const both = async (name: string, ask: Ask, query: string, key: string, status: number, expected: Partial<Told>) => {
    for (const door of ["front", "back"] as const) {
      await same(bench, `${name}, ${door}`, status, ask, expected, door);
      await same(bench, `what came of it: ${name}, ${door}`, 200, look(bench, key, query), expected, door);
    }
  };
  const profiles = (name: string, status: number, expected: Partial<Told>) =>
    both(`a profile with ${name}`, rename(bench, key, body), profile(own), key, status, expected);
  for (const [name, what, column, value] of [
    [
      "a receipt of another account",
      "receipt",
      "payload",
      `jsonb_set(payload, '{result,id}', '"${accounts.stranger}"')`,
    ],
    ["a receipt of another category", "receipt", "payload", "jsonb_set(payload, '{category}', '\"user\"')"],
    ["names that are not those proven", "name", "payload", 'payload || \'{"name": "Other"}\''],
    ["an event of another kind", "name", "event_type", "'identity.shipping-address.default-set'"],
    ["an event nobody knows", "name", "event_type", "'identity.account.renamed'"],
  ] as const)
    await broken(bench, what, column, value, () => profiles(name, 503, unknown));
  await profiles("nothing broken", 200, isOld);

  await happened(bench, bookStream, [added(11, "2026-11-06T00:00:00.000Z"), added(12, "2026-11-07T00:00:00.000Z")]);
  const usual = keyOf("a-brk");
  await same(bench, "an address before the damage", 200, use(bench, usual, place(11)), isNew);
  const uses = (name: string, status: number, expected: Partial<Told>) =>
    both(`an address with ${name}`, use(bench, usual, place(11)), using(place(11)), usual, status, expected);
  for (const [name, value] of [
    ["the account of another", `payload || '{"accountId": "${accounts.stranger}"}'`],
    ["the id of one nobody has", `payload || '{"shippingAddressId": "${place(30)}"}'`],
    ["the id of one that was given up", `payload || '{"shippingAddressId": "${place(2)}"}'`],
    ["a time that is none", 'payload || \'{"setAt": "soon"}\''],
    ["more than it says", "payload || '{\"more\": 1}'"],
  ] as const)
    await broken(bench, "name", "payload", value, () => uses(name, 503, unknown));
  await uses("nothing broken", 200, isOld);
  const up = keyOf("a-bk2");
  await same(bench, "one given up before the damage", 200, archive(bench, up, place(11)), isNew);
  for (const [name, value] of [
    ["another that follows it", `payload || '{"promotedDefaultShippingAddressId": "${place(4)}"}'`],
    ["none that follows it", "payload || '{\"promotedDefaultShippingAddressId\": null}'"],
  ] as const)
    await broken(bench, "name", "payload", value, async () => {
      await both(`one given up with ${name}`, archive(bench, up, place(11)), archiving(place(11)), up, 503, unknown);
      // Nothing new is done to addresses nobody can read.
      await same(bench, `a new change with ${name}`, 503, use(bench, keyOf("a-new"), place(12)), unknown);
    });
  await both("one given up with nothing broken", archive(bench, up, place(11)), archiving(place(11)), up, 200, isOld);
}

export async function detained(bench: Bench) {
  const { databases } = bench;
  const row = (stream: string) => (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream]);
  /** What everybody holds who changes something that depends on the account. */
  const scope = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7168))", [
      JSON.stringify(["identity", "tnt_identity", "account", own]),
    ]);
  const naming = rename(bench, keyOf("p-long"), named(shops[0], "Held"));
  const usual = use(bench, keyOf("a-long"), place(5));
  await same(bench, "an address before the wait", 200, use(bench, keyOf("a-bfor"), place(4)), isNew);
  await blocking(bench, row(accountStream), () =>
    same(bench, "a profile while the account is held for long", 409, naming, overtaken),
  );
  await align(bench);
  await blocking(bench, row(bookStream), () =>
    same(bench, "an address while the addresses are held for long", 409, usual, overtaken),
  );
  await align(bench);
  for (const [key, query] of [
    ["p-long", profile(own)],
    ["a-long", using(place(5))],
  ] as const)
    await same(bench, `what came of ${query} that was held`, 200, look(bench, keyOf(key), query), nothing);

  await blocking(bench, scope, async () => {
    await same(bench, "a profile while the account is locked for long", 503, naming, unknown);
    await same(bench, "an address while the account is locked", 200, usual, isNew);
  });
  await align(bench);
  await blocking(bench, scope, async (release) => {
    const asked = same(bench, "a profile while the account is locked for a moment", 200, naming, isNew);
    await waiting(bench);
    await release();
    await asked;
  });

  /** What somebody else stores first. */
  const first = async (stream: string, event: readonly [string, JsonObject]) => {
    const version = await versionOf(bench, stream);
    return (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStreamsInTransaction(client, [
        appended([event], stream, version),
      ]);
  };
  for (const [name, stream, event, ask] of [
    [
      "a profile",
      accountStream,
      ["account.profile-updated", { name: shops[1], displayName: shops[1] }],
      rename(bench, keyOf("p-late"), named(shops[0], "Late")),
    ],
    ["an address", bookStream, added(13, "2026-11-08T00:00:00.000Z"), use(bench, keyOf("a-lat2"), place(4))],
  ] as const) {
    await blocking(bench, await first(stream, event), async (release) => {
      const asked = same(bench, `${name} that somebody else changes first`, 409, ask, overtaken);
      await waiting(bench);
      await release();
      await asked;
    });
    await align(bench);
    await same(bench, `${name} that somebody else changed first, again`, 200, ask, isNew);
  }
}

export async function perished(bench: Bench) {
  for (const [word, write, isStored] of [
    ["p-x1", inserted(receipt), false],
    ["p-x2", committing("identity.account.profile-updated"), true],
  ] as const) {
    const key = keyOf(word);
    const ask = rename(bench, key, named(shops[2], `Crash ${word}`));
    await struck(bench, word, write, isStored, { key, ask, query: profile(own) });
  }
  for (const [word, one, write, isStored] of [
    ["a-x1", 5, inserted("identity.shipping-address.default-set"), false],
    ["a-x2", 4, committing("identity.shipping-address.default-set"), true],
  ] as const) {
    const key = keyOf(word);
    await struck(bench, word, write, isStored, { key, ask: use(bench, key, place(one)), query: using(place(one)) });
  }
  const key = keyOf("a-x3");
  await struck(bench, "a-x3", committing("identity.shipping-address.archived"), true, {
    key,
    ask: archive(bench, key, place(4)),
    query: archiving(place(4)),
  });
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function throngs(bench: Bench) {
  const { compare, databases } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const crowd = async (name: string, asks: readonly Ask[]) => {
    const before = await events(bench);
    const answers = await atOnce(bench, name, [200, 409, 503], asks);
    const lost = answers.filter(({ status }, n) => status === 503 && n % 2 === 0).length;
    must(`${name}: unknown to the native host`, lost, 0);
    const told = answers.filter(({ status }) => status === 200).map((answer) => answer.json<Told & Made>());
    const newly = told.filter(({ newlyCommitted }) => newlyCommitted);
    const stored = newly.reduce((sum, { receipt }) => sum + 1 + receipt.events.length, 0);
    must(`${name}: events`, (await events(bench)) - before, stored);
    return newly.length;
  };
  type Made = Readonly<{ receipt: Readonly<{ events: readonly unknown[] }> }>;
  const [profileOnce, useOnce] = [randomUUID(), randomUUID()];
  const once = (ask: Ask) => Array.from({ length: crowded }, () => ask);
  must(
    "one profile many times",
    await crowd("one profile many times", once(rename(bench, profileOnce, named(shops[0], "Once")))),
    1,
  );
  must("one address many times", await crowd("one address many times", once(use(bench, useOnce, place(12)))), 1);
  const many = Array.from({ length: crowded }, (_, n) =>
    n % 4 < 2
      ? rename(bench, randomUUID(), named(shops[0], `At once ${n}`))
      : n < 8
        ? use(bench, randomUUID(), place(n % 2 ? 5 : 12))
        : archive(bench, randomUUID(), place(12)),
  );
  await crowd("many changes of one account", many);
  for (const ask of many) await compare.alone("many changes, after all", "native", ask, "front");
  const usual = await databases.on("native", "identity").query<{
    count: string;
  }>("SELECT count(*) AS count FROM event_store_events WHERE event_type = 'identity.shipping-address.archived' AND payload->>'shippingAddressId' = $1", [place(12)]);
  must("one address given up many times", Number(usual.rows[0]!.count), 1);
  const asked = await compare.alone(
    "the addresses can still be read",
    "native",
    use(bench, randomUUID(), place(5)),
    "front",
    200,
  );
  compare.note("the addresses can still be read", asked.json<Told>().outcome === "committed" ? null : asked.text);
}
