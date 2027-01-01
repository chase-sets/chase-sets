import { refusal } from "./callers";
import type { CallerName } from "./callers";
import { atOnce, type Bench } from "./bench";
import { strike, type Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { ebaySettings, keyringOf, proof, signedByEbay, startEbay, type EbaySettings } from "./ebay-notices";
import * as fresh from "./freshness";

const notices = "/api/channels-webhooks/ebay/account-deletion";
const lookup = "/staff/ebay-account-deletion/lookup";
const count = "/staff/ebay-account-deletion/subject-data-count";
const table = "channels_ebay_account_deletion_receipts";
const names = "channels_ebay_notification_key_names";

type Fields = Readonly<Record<string, unknown>>;
type More = Readonly<{ metadata?: Fields; notification?: Fields; data?: Fields; outside?: Fields }>;

/** A notice as eBay writes it. */
const notice = (notificationId: unknown, { metadata, notification, data, outside }: More = {}) => ({
  metadata: { topic: "MARKETPLACE_ACCOUNT_DELETION", schemaVersion: "1.0", deprecated: false, ...metadata },
  notification: {
    notificationId,
    eventDate: "2026-12-30T11:00:00.123456Z",
    publishDate: "2026-12-30T11:00:01Z",
    publishAttemptCount: 1,
    data: { username: "parity-name-of-a-user", userId: "parity-user", eiasToken: "parity-eias", ...data },
    ...notification,
  },
  ...outside,
});

const sent = (value: unknown, kid?: string, header?: Fields): Ask => {
  const body = JSON.stringify(value);
  return {
    method: "POST",
    path: notices,
    headers: { "content-type": "application/json", "x-ebay-signature": signedByEbay(body, kid, header) },
    body,
  };
};
const without = (settings: EbaySettings, ...names: readonly string[]) =>
  Object.fromEntries(Object.entries(settings).filter(([name]) => !names.includes(name)));

/** eBay asks whether the address is ours. */
export async function challenges({ compare }: Bench) {
  for (const [query, status] of [
    ["?challenge_code=a71", 200],
    ["?challenge_code=%C3%A9+b%20%F0%9F%98%80", 200],
    ["?challenge_code=%zz", 200],
    ["?challenge_code=%ff", 200],
    ["?other=a&challenge_code=b", 200],
    ["", 400],
    ["?challenge_code=", 400],
    ["?challenge_code", 400],
    ["?challenge_code=a&challenge_code=a", 400],
    ["?Challenge_Code=a", 400],
  ] as const)
    await compare.same(`a challenge ${query}`, status, { path: `${notices}${query}` });
}

export async function kept({ compare }: Bench) {
  const cases: readonly (readonly [name: string, more?: More])[] = [
    ["as eBay documents it"],
    ["with the same user"],
    ["with another user", { data: { userId: "parity-user-2" } }],
    ["with a user of many languages", { data: { userId: "parity-\u00e9 \u732b \ud83d\ude00" } }],
    ["with a long user", { data: { userId: "\u00e9".repeat(512) } }],
    ["with a time in another zone", { notification: { eventDate: "2026-12-30T23:30:00.5-01:00" } }],
    ["with a time of nine digits", { notification: { eventDate: "2026-12-30T11:00:00.123456789z" } }],
    ["with zeros", { notification: { eventDate: "2026-12-30T11:00:00.100000Z" } }],
    ["with many attempts", { notification: { publishAttemptCount: 9_007_199_254_740_991 } }],
    ["that is deprecated", { metadata: { deprecated: true, schemaVersion: "v".repeat(256) } }],
  ];
  for (const [name, more] of cases) {
    const ask = sent(notice(`kept ${name}`, more));
    await compare.same(`a notice ${name}`, 200, ask);
    await compare.same(`the same ${name} again`, 200, ask);
    await compare.same(`the same ${name} at the other host`, 200, ask, { door: "back" });
    const later = notice(`kept ${name}`, { ...more, notification: { ...more?.notification, publishAttemptCount: 2 } });
    await compare.same(`the next attempt ${name}`, 200, sent(later));
  }
  const marked = { data: { userId: "\ufeffparity-marked" } };
  await compare.same("a user with a byte order mark", 200, sent(notice("marked", marked)));
  // What one runtime kept, the other opens.
  const first = sent(notice("kept by the other host"));
  await compare.same("a notice at the other host", 200, first, { door: "back" });
  await compare.same("the same here", 200, first);
  // The members may be in any order, and eBay signs them in that one. JavaScript puts some of them first.
  const { metadata, notification } = notice("kept in another order");
  await compare.same("a notice in another order", 200, sent({ notification, metadata }));
  const spaced = sent(notice("kept with spaces"));
  const body = JSON.stringify(JSON.parse(String(spaced.body)), null, 2);
  await compare.same("a notice with spaces", 200, { ...spaced, body });
  await compare.same("a notice after a byte order mark", 200, { ...spaced, body: `\ufeff${body}` });
  await compare.same("a notice of unsaid length", 200, { ...spaced, isUnsaid: true });
  const type = (kind: string) => ({ ...spaced, headers: { ...spaced.headers, "content-type": kind } });
  await compare.same("a notice with a charset", 200, type("Application/JSON ; charset=utf-8"));
}

export async function refused({ compare }: Bench) {
  const bad: readonly (readonly [name: string, more: More])[] = [
    ["another topic", { metadata: { topic: "OTHER" } }],
    ["no version", { metadata: { schemaVersion: "" } }],
    ["more about it", { metadata: { more: 1 } }],
    ["no id", { notification: { notificationId: "" } }],
    ["an id that is a number", { notification: { notificationId: 1 } }],
    ["an id that is too long", { notification: { notificationId: "\u00e9".repeat(513) } }],
    ["an id PostgreSQL cannot keep", { notification: { notificationId: "a\u0000b" } }],
    ["a day there is not", { notification: { eventDate: "2026-02-29T00:00:00Z" } }],
    ["a time without a zone", { notification: { publishDate: "2026-12-30T11:00:00" } }],
    ["the year 0", { notification: { eventDate: "0000-06-01T00:00:00Z" } }],
    ["no attempt", { notification: { publishAttemptCount: 0 } }],
    ["half an attempt", { notification: { publishAttemptCount: 1.5 } }],
    ["a user that is a list", { data: { userId: ["a"] } }],
    ["a name that is too long", { data: { username: "a".repeat(2_049) } }],
    ["more of the user", { data: { more: 1 } }],
    ["more beside it", { outside: { more: 1 } }],
  ];
  for (const [name, more] of bad) await compare.same(`a notice with ${name}`, 400, sent(notice("refused", more)));
  for (const value of [null, [], "a", 1]) await compare.same(`a notice that is ${String(value)}`, 400, sent(value));

  // Nobody else signs for eBay.
  const good = sent(notice("refused"));
  const signed = (header: string): Ask => ({ ...good, headers: { ...good.headers, "x-ebay-signature": header } });
  const text = String(good.body);
  for (const [name, ask] of [
    ["another notice", { ...good, body: JSON.stringify(notice("forged")) }],
    ["a key of another's", sent(notice("refused"), "of-another")],
    ["another digest than the key's", sent(notice("refused"), "own", { digest: "SHA256" })],
    ["a digest nobody knows", sent(notice("refused"), "own", { digest: "MD5" })],
    ["another algorithm", sent(notice("refused"), "own", { alg: "RSA" })],
    ["a name with a space", sent(notice("refused"), "a b")],
    ["a name that is a step up", sent(notice("refused"), "..")],
    ["more in it", sent(notice("refused"), "own", { more: 1 })],
    ["a signature that is no base64", sent(notice("refused"), "own", { signature: "*" })],
    ["a signature that is none", sent(notice("refused"), "own", { signature: "AAAA" })],
    ["no signature in it", sent(notice("refused"), "own", { signature: undefined })],
    ["words", signed("words")],
    ["base64 that is no JSON", signed("AAAA")],
    ["a list", signed(Buffer.from("[]").toString("base64"))],
    ["its padding missing", signed(signedByEbay(text).replace(/=*$/u, "") + "A")],
    ["too many bytes", signed("A".repeat(8_196))],
    ["nothing", signed("")],
  ] as const)
    await compare.same(`a signature with ${name}`, 412, ask);
  const { "x-ebay-signature": _, ...unsigned } = good.headers!;
  await compare.same("no signature", 412, { ...good, headers: unsigned });

  for (const kind of ["text/json", "application/jsonp", "application/json, a", ""])
    await compare.same(`a body that is ${kind}`, 415, { ...good, headers: { ...good.headers, "content-type": kind } });
  await compare.same("an empty body", 400, { ...good, body: "" });
  await compare.same("a body that is no text", 400, { ...good, body: Buffer.from([0x22, 0xff, 0x22]) });
  await compare.same("a body that is too large", 413, { ...good, body: " ".repeat(65_537) });
  await compare.same("one of unsaid length", 413, { ...good, body: " ".repeat(65_537), isUnsaid: true });
  // A notice under an id that had another.
  await compare.same("a notice", 200, sent(notice("twice")));
  await compare.same("another user under its id", 409, sent(notice("twice", { data: { userId: "parity-other" } })));
  const moved = { notification: { eventDate: "2026-12-30T11:00:00.123457Z" } };
  await compare.same("another time under its id", 409, sent(notice("twice", moved)));
}

/** What only JavaScript reads, and keys only it checks with, go to the TypeScript API as they came. */
export async function relayed({ compare, at }: Bench) {
  const relay = { relayed: true };
  const good = sent(notice("relayed"));
  await compare.same("half a character", 412, { ...good, body: '{"a":"\\ud800"}' }, relay);
  await compare.same("no JSON", 400, { ...good, body: '{"a":' }, relay);
  const text = JSON.stringify(notice("relayed by its key"));
  await compare.same("a key of another curve", 200, sent(JSON.parse(text), "longer"), relay);
  await compare.same("the same again", 200, sent(JSON.parse(text), "longer"), relay);
  for (const [method, status] of [
    ["HEAD", 405],
    ["PUT", 405],
    ["DELETE", 405],
    ["OPTIONS", 405],
  ] as const)
    await compare.same(`${method} of a notice`, status, { ...good, method }, relay);
  await compare.same("a path nobody knows", 404, { path: `${notices}/a` }, relay);
  const asks = (body: unknown): Ask => at(lookup, "platform admin", { method: "POST", body });
  await compare.same("a lookup that is no JSON", 400, asks('{"userId":'), relay);
  await compare.same("a lookup that is too large", 500, asks(`{"userId":"${"a".repeat(8_192)}"}`), relay);
  await compare.same("a lookup of unsaid length", 200, { ...asks({ userId: "a" }), isUnsaid: true }, relay);
  await compare.same("another way to ask", 403, at(lookup, "platform admin"), relay);
}

/** What eBay does not give is ours to ask for again, so its notice is to be sent again. */
export async function authority(bench: Bench) {
  const { compare, hear } = bench;
  const ebay = await startEbay();
  // A host asks for five new names in a minute, and one that has just started has asked for none.
  await hear();
  const askedFor = (kid: string) => ebay.asked.get(`/commerce/notification/v1/public_key/${kid}`) ?? 0;
  for (const kid of ["in-one-line", "bare", "sha256", "a%2Fb?c"]) {
    await compare.same(`the key ${kid}`, 200, sent(notice(`key ${kid}`), kid));
    await compare.same(`the key ${kid}, used again`, 200, sent(notice(`key ${kid} again`), kid));
    const times = askedFor(encodeURIComponent(kid));
    compare.note(`the key ${kid}`, times === 2 ? null : `was asked for ${times} times by two hosts`);
  }
  for (const pair of [
    ["broken", "moved"],
    ["not-modified", "words"],
    ["a-list", "null"],
    ["large", "rsa"],
    ["sha512", "no-key"],
    ["no-base64", "forbidden"],
  ]) {
    await hear();
    for (const kid of pair) {
      await compare.same(`the key ${kid}`, 503, sent(notice("no key"), kid));
      await compare.same(`the key ${kid} again`, 503, sent(notice("no key"), kid));
      compare.note(`the key ${kid}`, askedFor(kid) === 4 ? null : `was asked for ${askedFor(kid)} times`);
    }
  }
  // A name eBay does not have, or cannot read, is asked about once.
  await hear();
  for (const kid of ["missing", "unreadable"]) {
    for (let time = 1; time <= 6; time += 1)
      await compare.same(`the key ${kid}, ${time}`, 503, sent(notice("no key"), kid));
    compare.note(`the key ${kid}`, askedFor(kid) === 2 ? null : `was asked for ${askedFor(kid)} times`);
  }
  // These are new names three to five. One that failed counts as well, and the sixth question is not asked.
  await compare.same("a third name", 200, sent(notice("name 3"), "name-3"));
  for (const time of [1, 2]) await compare.same(`a broken one, ${time}`, 503, sent(notice("no key"), "broken"));
  for (const kid of ["name-6", "missing"]) await compare.same(`one too many, ${kid}`, 503, sent(notice("name 6"), kid));
  await compare.same("one that is known", 200, sent(notice("name 3 again"), "name-3"));
  compare.note("one too many", askedFor("name-6") === 0 ? null : "was asked for");
  await hear();
  await compare.same("the same after a restart", 200, sent(notice("name 6"), "name-6"));
  // Only the TypeScript API says what this is.
  await compare.same("a key that is none", 503, sent(notice("no key"), "no-spki"), { relayed: true });
  await compare.same("a key that takes too long", 503, sent(notice("no key"), "slow"));

  const token = (more: Fields) => ({ body: { access_token: "parity-access-token", expires_in: 7_200, ...more } });
  try {
    for (const [name, said] of [
      ["refused", { status: 401, body: {} }],
      ["broken", { status: 503, body: "later" }],
      ["elsewhere", { status: 302, body: "" }],
      ["no text", token({ access_token: 1 })],
      ["two words", token({ access_token: "a b" })],
      ["over at once", token({ expires_in: 0 })],
      ["for half a second", token({ expires_in: 0.5 })],
      ["for a time in words", token({ expires_in: "7200" })],
      ["another's", token({ access_token: "another" })],
    ] as const) {
      ebay.say(said);
      await hear();
      await compare.same(
        `a token that is ${name}`,
        503,
        sent(notice("no token"), `token-${name.replaceAll(" ", "-")}`),
      );
    }
    // One that ends within five minutes is used for what it was asked for, and not again.
    ebay.say(token({ expires_in: 200 }));
    await hear();
    const tokens = () => ebay.asked.get("/identity/v1/oauth2/token") ?? 0;
    const before = tokens();
    for (const n of [1, 2]) await compare.same(`a short token, ${n}`, 200, sent(notice(`short ${n}`), `short-${n}`));
    compare.note("a short token", tokens() - before === 4 ? null : `was asked for ${tokens() - before} times`);
  } finally {
    ebay.say(undefined);
    await hear();
  }
}

/** A host that has just started knows the names of the keys that signed the last notices. */
export async function named(bench: Bench) {
  const { compare, hear, databases } = bench;
  const ebay = await startEbay();
  // Of a user of their own, so that nobody else's lookup has too many.
  const told = (id: string) => notice(id, { data: { userId: "parity-of-names" } });
  const change = async (sql: string) => {
    for (const side of sides) await databases.on(side, "channels").query(sql);
  };
  const keeps = async (what: string, least: number) => {
    const rows = await compare.rows(
      `${what}, the names`,
      (side) => databases.on(side, "channels"),
      `SELECT concat_ws(' ', environment, key_name, last_verified_at > now() - interval '1 hour') AS row FROM ${names}
        ORDER BY last_verified_at DESC, key_name`,
    );
    compare.note(`${what}, the names`, rows === least ? null : `are ${rows}, not ${least}`);
  };
  /** How often two hosts asked eBay for this key since. */
  const counts = (kid: string) => {
    const asked = () => ebay.asked.get(`/commerce/notification/v1/public_key/${kid}`) ?? 0;
    const before = asked();
    return (what: string, times: number) =>
      compare.note(what, asked() - before === times ? null : `was asked for ${asked() - before} times`);
  };
  const broken = async (times: number) => {
    for (let time = 1; time <= times; time += 1)
      await compare.same(`a broken key, ${time}`, 503, sent(told("no key"), "broken"));
  };
  await change(`DELETE FROM ${names}`);
  await hear();
  await compare.same("a notice that eBay did not sign", 412, {
    ...sent(told("forged"), "kept-1"),
    body: JSON.stringify(told("forged otherwise")),
  });
  await keeps("a notice that eBay did not sign", 0);
  await compare.same("a first notice", 200, sent(told("named 1"), "kept-1"));
  await keeps("a first notice", 1);
  await compare.same("another under its id", 409, sent(notice("named 1", { data: { userId: "b" } }), "kept-2"));
  await keeps("another under its id", 1);
  await compare.same("the first notice again", 200, sent(told("named 1"), "kept-2"));
  await keeps("the first notice again", 2);

  // New names use up what is asked for them together, and the two names that were kept are not new.
  await hear();
  await broken(5);
  await compare.same("one too many after a restart", 503, sent(told("named 3"), "kept-3"));
  for (const kid of ["kept-1", "kept-2"])
    await compare.same(`${kid} after a restart`, 200, sent(told(`named after ${kid}`), kid));
  await keeps("after a restart", 2);

  // eBay cannot read one name for now and no longer has the other.
  await change(
    `INSERT INTO ${names} SELECT 'sandbox', unnest(ARRAY['unreadable', 'missing']), now() - interval '2 hours'`,
  );
  await change(`INSERT INTO ${names} VALUES ('production', 'kept-3', now() - interval '3 hours')`);
  await hear();
  for (const [kid, times] of [
    ["unreadable", 6],
    ["missing", 2],
  ] as const) {
    const asked = counts(kid);
    for (const time of [1, 2, 3]) await compare.same(`${kid}, which was kept, ${time}`, 503, sent(told("no key"), kid));
    asked(`${kid}, which was kept`, times);
  }
  await broken(5);
  await compare.same("a name of another eBay", 503, sent(told("named 3"), "kept-3"));
  await keeps("names eBay does not know", 5);

  // The oldest make room, those of another eBay stay.
  await change(
    `INSERT INTO ${names} SELECT 'sandbox', 'older-' || n, now() - interval '1 day' - n * interval '1 hour'
      FROM generate_series(1, 9) AS n`,
  );
  await hear();
  await compare.same("one more name", 200, sent(told("named 4"), "kept-4"));
  await keeps("one more name", 9);

  // A notice counts without its name, and the next one keeps that.
  await hear();
  await change(`ALTER TABLE ${names} RENAME TO away`);
  try {
    for (const time of [1, 2])
      await compare.same(`a notice without the names, ${time}`, 200, sent(told("named 5"), "kept-5"));
  } finally {
    await change(`ALTER TABLE away RENAME TO ${names}`);
  }
  await keeps("a notice without the names", 9);
  await compare.same("the same with them", 200, sent(told("named 5"), "kept-5"));
  await keeps("the same with them", 9);
  await broken(4);
  // The names are read with the first key that is not here, where they could not be read before.
  await compare.same("a name that is read late", 200, sent(told("named 6"), "kept-1"));
}

/** A host that lacks a setting says so in the place the TypeScript API does. */
export async function settings({ compare, hear, at }: Bench) {
  const good = sent(notice("settings"));
  const asks = at(lookup, "platform admin", { method: "POST", body: { userId: "parity-user" } });
  const address = ["EBAY_ACCOUNT_DELETION_ENDPOINT", "EBAY_ACCOUNT_DELETION_VERIFICATION_TOKEN"];
  const application = ["EBAY_APPLICATION_CLIENT_ID", "EBAY_APPLICATION_CLIENT_SECRET"];
  const keyring = "CHANNELS_CREDENTIAL_KEYRING_JSON";
  try {
    await hear(without(ebaySettings, ...address));
    await compare.same("a challenge without an address", 503, { path: `${notices}?challenge_code=a` });
    await compare.same("a notice without an address", 503, good);
    await compare.same("a lookup without an address", 200, asks);
    await hear(without(ebaySettings, ...application));
    await compare.same("a challenge without an application", 200, { path: `${notices}?challenge_code=a` });
    await compare.same("a notice without an application", 503, { ...good, headers: {} });
    await hear(without(ebaySettings, keyring));
    await compare.same("a notice without keys", 503, good);
    await compare.same("a lookup without keys", 503, asks);
    await hear({ ...ebaySettings, [keyring]: keyringOf("ebay-subject-root-v1") });
    await compare.same("a notice with the root key alone to seal with", 503, good);
    await compare.same("one that was kept, with the root key", 200, sent(notice("twice")));
    await compare.same("a lookup with the root key", 200, asks);
    await hear({ ...ebaySettings, [keyring]: keyringOf("old", ["old", "new"]) });
    await compare.same("a notice without the root key", 503, good);
    await compare.same("a lookup without the root key", 503, asks);
    await hear({ ...ebaySettings, [keyring]: keyringOf("new", ["ebay-subject-root-v1", "new"]) });
    await compare.same("a notice with a new key", 200, sent(notice("sealed anew")));
    await compare.same("one that was sealed with a key that is gone", 503, sent(notice("twice")));
    await hear({ ...ebaySettings, [keyring]: keyringOf("new") });
    await compare.same("the same with both keys", 200, sent(notice("twice")));
  } finally {
    await hear();
  }
}

/** What is not kept for certain is never acknowledged. */
export async function ours({ compare, databases, at }: Bench) {
  const asks = at(lookup, "platform admin", { method: "POST", body: { userId: "parity-user" } });
  const renamed = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "channels").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  const ask = sent(notice("later"));
  await renamed(table, "away");
  try {
    await compare.same("a notice while the database fails", 503, ask);
    await compare.same("a lookup while the database fails", 503, asks);
  } finally {
    await renamed("away", table);
  }
  await compare.same("the notice, sent again", 200, ask);
  await renamed("channels_connection_credentials", "away");
  try {
    await compare.same("a count while the database fails", 503, at(count, "platform admin"));
  } finally {
    await renamed("away", "channels_connection_credentials");
  }
  // A row that is not what it says is no receipt.
  for (const [name, change] of [
    ["another key's name", "subject_key_id = 'new'"],
    ["another tag", "subject_tag = decode(repeat('00', 16), 'hex')"],
    ["another fingerprint", "subject_fingerprint = 'v1:ebay-subject-root-v1:' || repeat('0', 64)"],
  ] as const) {
    const told = sent(notice(`damaged by ${name}`));
    await compare.same(`a notice before ${name}`, 200, told);
    for (const side of sides)
      await databases
        .on(side, "channels")
        .query(`UPDATE ${table} SET ${change} WHERE notification_id = $1`, [`damaged by ${name}`]);
    await compare.same(`the notice after ${name}`, 503, told);
    for (const side of sides)
      await databases
        .on(side, "channels")
        .query(`DELETE FROM ${table} WHERE notification_id = $1`, [`damaged by ${name}`]);
  }
}

export async function repeated(bench: Bench) {
  const { compare } = bench;
  const ebay = await startEbay();
  const ask = sent(notice("at once"), "at-once");
  const asks = Array.from({ length: 12 }, () => ask);
  await atOnce(bench, "one notice many times", [200], asks);
  const times = ebay.asked.get("/commerce/notification/v1/public_key/at-once");
  compare.note("one notice many times", times === 2 ? null : `had its key asked for ${times} times by two hosts`);
  await compare.alone("one notice", "typescript", ask, "front", 200);
  // Of two notices under one id one is kept, whichever it is.
  const other = sent(notice("at once", { data: { userId: "parity-other" } }), "at-once");
  const told = await Promise.all(
    [ask, other, ask, other].map((one) => compare.alone("one id", "native", one, "front")),
  );
  const statuses = told.map(({ status }) => status).join();
  compare.note("two notices under one id", statuses === "200,409,200,409" ? null : `are told ${statuses}`);
}

export async function struck(bench: Bench) {
  const { compare, databases } = bench;
  const writing: Caught = { table, on: `BEFORE INSERT ON ${table}`, when: "true" };
  const on = `AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED`;
  const committing: Caught = { table, on, when: "true", kind: "CONSTRAINT" };
  for (const isStored of [false, true]) {
    const name = `${isStored ? "after" : "before"} the write`;
    const ask = sent(notice(`struck ${name}`));
    await strike(bench, "channels", name, ask, isStored ? committing : writing, isStored);
    await compare.alone(`${name}, again`, "native", ask, "front", 200);
    await compare.alone(`${name}, TypeScript`, "typescript", ask, "front", 200);
    const { rows } = await databases
      .on("native", "channels")
      .query(`SELECT FROM ${table} WHERE notification_id = $1`, [`struck ${name}`]);
    compare.note(name, rows.length === 1 ? null : `left ${rows.length} rows`);
  }
}

/** Who has a session is answered here. Anybody else may be a service, which only the TypeScript API tells apart. */
export async function callers({ compare, fixture, at }: Bench) {
  for (const [name, caller] of Object.entries(fixture.callers)) {
    const { authorization, cookie = "" } = caller.headers;
    const isHere = !authorization && cookie.split(";").some((one) => one.trim().startsWith("chase_sets_session="));
    for (const [what, ask] of [
      ["a lookup", { method: "POST", body: { userId: "parity-user" } }],
      ["a count", {}],
      ["HEAD of a count", { method: "HEAD" }],
    ] as const) {
      const path = what === "a lookup" ? lookup : count;
      const status = isHere ? (refusal(caller, "support.platform.manage") ?? 200) : 403;
      await compare.same(`${what} by ${name}`, status, at(path, name as CallerName, ask), { relayed: !isHere });
    }
  }
}

export async function lookups({ compare, databases, at }: Bench) {
  const asks = (body: unknown): Ask => at(lookup, "platform admin", { method: "POST", body });
  const told = async (name: string, user: string, least: number) => {
    const ends = ({ text }: Readonly<{ text: string }>) => {
      const { matches } = JSON.parse(text) as { matches: { notificationId: string; expiresAt: string }[] };
      compare.note(name, matches.length >= least ? null : `finds ${matches.length}`);
      // Each side kept it at a moment of its own.
      return JSON.stringify(
        matches.map((one) => ({ ...one, expiresAt: /^\d{4}-\d\d-\d\dT[\d:]{8}\.\d{3}Z$/u.test(one.expiresAt) })),
      );
    };
    await compare.same(name, 200, asks({ userId: user }), { told: ends });
  };
  await told("a user that was told of", "parity-user", 2);
  await told("another", "parity-\u00e9 \u732b \ud83d\ude00", 1);
  await told("one with a byte order mark", "\ufeffparity-marked", 1);
  await told("one nobody told of", "parity-nobody", 0);
  for (const [name, body] of [
    ["nothing", ""],
    ["a byte order mark", "\ufeff"],
    ["a list", []],
    ["null", "null"],
    ["no user", {}],
    ["more than a user", { userId: "a", more: 1 }],
    ["an empty user", { userId: "" }],
    ["a user that is a number", { userId: 1 }],
    ["a user that is too long", { userId: "a".repeat(1_025) }],
    ["a user PostgreSQL cannot keep", { userId: "a\u0000b" }],
  ] as const)
    await compare.same(`a lookup of ${name}`, 400, asks(body));
  await compare.same("a lookup that is no text", 503, asks(Buffer.from([0x22, 0xff, 0x22])));

  // More than are told at once, one that is over, and one that says nothing.
  const many = async (count: number, more: string, event = "2026-12-30T11:00:00.000Z") => {
    for (const side of sides)
      await databases.on(side, "channels").query(
        `INSERT INTO ${table} SELECT 'many ' || lpad(n::text, 3, '0') || $2, topic, $3, publish_date, 1, subject_key_id,
            subject_fingerprint, subject_iv, subject_ciphertext, subject_tag, '2026-12-01T00:00:00Z',
            '2199-01-01T00:00:00.5Z'::timestamptz + n * interval '1 day'
          FROM ${table}, generate_series(1, $1::int) n WHERE notification_id = 'many'`,
        [count, more, event],
      );
  };
  const gone = async () => {
    for (const side of sides)
      await databases.on(side, "channels").query(`DELETE FROM ${table} WHERE notification_id LIKE 'many%'`);
  };
  const first = async () => {
    await gone();
    await compare.same("a notice of many", 200, sent(notice("many", { data: { userId: "parity-of-many" } })));
    for (const side of sides)
      await databases
        .on(side, "channels")
        .query(
          `UPDATE ${table} SET received_at = '2026-01-01Z', expires_at = '2026-01-02Z' WHERE notification_id = 'many'`,
        );
  };
  const many_ = asks({ userId: "parity-of-many" });
  await first();
  await compare.same("a receipt that is over", 200, many_);
  await many(32, "");
  await compare.same("as many as are told", 200, many_);
  await first();
  await many(33, "");
  await compare.same("one too many", 413, many_);
  await first();
  await many(30, "\u20ac".repeat(330));
  await compare.same("long ids", 200, many_);
  await first();
  await many(24, "a".repeat(1_000));
  await compare.same("longer ids", 200, many_);
  await first();
  await many(32, "\u0001".repeat(600));
  await compare.same("more bytes than are told", 413, many_);
  await first();
  await many(1, "", "2026-12-30");
  await compare.same("a time that is none", 400, many_);
  await gone();
}

/** What is read waits for what the caller just stored. */
export async function readAfter(bench: Bench) {
  const { compare, at } = bench;
  const position = await fresh.append(bench, "channels", "channels.parity-deletion", ["channels.parity.noted"]);
  const after = (path: string, caller: CallerName = "platform admin") =>
    fresh.after(bench, path, { channels: position }, caller);
  await compare.same("a count of what was just stored", 503, after(count));
  await compare.same("a lookup after it", 200, { ...after(lookup), method: "POST", body: { userId: "parity-nobody" } });
  const challenge = { ...at("", "nobody"), headers: after(count).headers!, path: `${notices}?challenge_code=a` };
  await compare.same("a challenge after it", 503, challenge);
  await fresh.applied(bench, "channels", "channels", position, [
    ["channel-connection-projection", 1],
    ["ebay-seller-setup-reconciliation", 1],
    ["platform-policy-document-projection", 1],
    ["channel-owned-publication-state", 1],
    ["tcgplayer-csv-projection", 1],
    ["channel-listing-desired-state-reaction", 1],
  ]);
  await compare.same("a count with one behind", 503, after(count));
  await fresh.applied(bench, "channels", "channels", position, [["channel-fulfillment-observation-retry", 1]]);
  await compare.same("a count of all", 200, after(count));
  await compare.same("a challenge after all", 200, challenge);
}

export async function stored({ compare, databases }: Bench) {
  // Each side seals with a nonce of its own, at a moment of its own.
  const rows = await compare.rows(
    table,
    (side) => databases.on(side, "channels"),
    `SELECT (to_jsonb(told) - ARRAY['subject_iv', 'subject_ciphertext', 'subject_tag', 'received_at', 'expires_at']
        || jsonb_build_object('lasts', expires_at - received_at, 'size', octet_length(subject_ciphertext)))::text AS row
      FROM ${table} AS told ORDER BY notification_id COLLATE "C"`,
  );
  compare.note(table, rows > 20 ? null : `has only ${rows} rows`);
  const { rows: nonces } = await databases.on("native", "channels").query<{
    all: number;
    each: number;
  }>(`SELECT count(*)::int AS all, count(DISTINCT subject_iv)::int AS each FROM ${table}`);
  compare.note("the nonces", nonces[0]!.all === nonces[0]!.each ? null : "are used more than once");
}

export async function logs({ compare, fixture, hosts }: Bench) {
  const said = hosts.logs() + hosts.exported();
  for (const [name, text] of [
    ["a user", "parity-user"],
    ["a user's name", "parity-name-of-a-user"],
    ["what eBay adds to it", "parity-eias"],
    ["what proves the address", proof],
    ["the application's secret", ebaySettings.EBAY_APPLICATION_CLIENT_SECRET],
    ["eBay's token", "parity-access-token"],
    ["a key", "AQEBAQEB"],
    ...fixture.secrets.map((secret) => ["a caller's token", secret] as const),
  ] as const)
    compare.note("the logs", said.includes(text) ? `hold ${name}` : null);
  for (const word of [
    "signature-mismatch",
    "digest-mismatch",
    "header-missing",
    "inbox-conflict",
    "refused",
    "limited",
  ])
    compare.note("the logs", said.includes(word) ? null : `do not say ${word}`);
}
