import { flag, passkey, used, usual, type Holder, type Members, type Said } from "./auth-passkey-holders";
import {
  committing,
  counted,
  elsewhere,
  given,
  inserted,
  keeping,
  meanwhile,
  post,
  refused,
  session,
} from "./auth-signing-in";
import { person, type Name } from "./auth-who-signs-in";
import { bothWait } from "./auth-sessions";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { strike, trap } from "./collections-failures";
import { readable, type Answers, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { proxiedHost, publicHost } from "./hosts";

const ask = "/passkeys/challenge";
const signIn = "/passkeys/sign-in";
const purpose = "passkey-sign-in";
const over = `"code":"passkey_challenge_expired"`;
const unknown = `"code":"passkey_unknown"`;
const unfit = `"code":"passkey_refused"`;
const failed = `"error"`;
const doors = ["front", "back"] as const;

export type Asked = Readonly<{ challengeId: string; challenge: string }>;
export type AskedOf = (side: Side) => Asked;
/** What is to be signed is another on each side. */
export const told = ({ text }: Readonly<{ text: string }>) =>
  readable(text.replace(/(?<="challenge":")[\w-]{32}(?=")/u, "32 characters"));
export const of = (answers: Answers) => (side: Side) => answers[side].json<Asked>();

/** Asks at either host in turn, so that each uses what the other one gave. */
let turn = 0;
async function asked(bench: Bench, name: string, who: Name | null, more: object = {}): Promise<AskedOf> {
  const email = who ? person[who].email : "nobody-signs-in@example.test";
  const door = doors[(turn += 1) % 2]!;
  const body = post(bench, ask, { purpose, email, ...more });
  return of(await bench.compare.same(`asking for ${name}`, 200, body, { door, told }));
}

type Sent = ReturnType<typeof used>;
/** How a request differs from what the page sends. */
type More = Readonly<{ sent?: (sent: Sent) => unknown; body?: object; headers?: Readonly<Record<string, string>> }>;
/** What the page sends once the passkey has signed. */
const signing =
  (bench: Bench, holder: Holder, asked: AskedOf, said: Said, { sent = (as) => as, body, headers }: More = {}) =>
  (side: Side): Ask => {
    const { challengeId, challenge } = asked(side);
    const webauthnResponse = sent(used(holder, challenge, said));
    const externalCredentialId = passkey[holder].external;
    const whole = { challengeId, challenge, externalCredentialId, webauthnResponse, ...body };
    return post(bench, signIn, whole, "nobody", { ...elsewhere(), ...headers });
  };

/** Asked for and signed, with a count nobody has seen. */
let count = 100;
async function anew(bench: Bench, name: string, holder: Holder, said: Partial<Said> = {}, more: More = {}) {
  return signing(bench, holder, await asked(bench, name, holder), { count: (count += 1), ...said }, more);
}

const row = `SELECT concat_ws(' ', credential_id, sign_count, credential_device_type, credential_backed_up) AS row
  FROM identity_passkey_credentials`;
const kept = ({ compare, databases }: Bench, name: string, holder: Holder) => {
  const sql = `${row} WHERE user_id = '${person[holder].user}'`;
  return compare.rows(`${name}, as it is kept`, (side) => databases.on(side, "auth"), sql);
};
const change = ({ databases }: Bench, sql: string, values: readonly unknown[]) =>
  Promise.all(sides.map((side) => databases.on(side, "auth").query(sql, [...values])));

/**
 * From a page the native host itself refuses, before anything is used up. What is behind it refuses it as the
 * other side does.
 */
async function fromElsewhere(bench: Bench, name: string, ask: (side: Side) => Ask) {
  const { compare } = bench;
  const own = await compare.alone(name, "native", ask("native"), "front", 403);
  compare.note(name, own.text.includes(`"code":"forbidden"`) ? null : `is ${own.text.slice(0, 200)}`);
  await refused(bench, name, 401, unfit, ask, "back");
}

/** What anybody may ask for, whoever they say they are. */
export async function toSign(bench: Bench) {
  const { compare } = bench;
  const { email } = person["with a passkey"];
  for (const [name, body] of [
    ["an address written otherwise", { purpose, email: `  ${email.toUpperCase()}\u00a0` }],
    ["an address nobody has", { purpose, email: "nobody-signs-in@example.test" }],
    ["no address", { purpose }],
    ["an empty address", { purpose, email: " " }],
    ["an address that is a number", { purpose, email: 7 }],
    ["an address that is a list", { purpose, email: [email] }],
    ["another purpose", { purpose: "passkey-register", email }],
    ["the longest address", { purpose, email: "\u{1f600}".repeat(160) }],
  ] as const) {
    const answers = await compare.same(`asking with ${name}`, 200, post(bench, ask, body), { told });
    const [one, other] = sides.map((side) => of(answers)(side).challenge);
    compare.note(`asking with ${name}`, one?.length === 32 && one !== other ? null : "is told what is known");
  }
  for (const [name, body] of [
    ["no JSON", "{"],
    ["an empty body", ""],
    ["null", "null"],
    ["an address no table holds", { purpose, email: "a\u0000b" }],
  ] as const)
    await refused(bench, `asking with ${name}`, 500, failed, post(bench, ask, body));
  for (const [name, body] of [
    ["a purpose nobody knows", { purpose: "\u00e9" }],
    ["a purpose no table holds", { purpose: "a\u0000" }],
    ["a purpose written otherwise", { purpose: " passkey-sign-in" }],
    ["a number", { purpose: 7 }],
    ["an object", { purpose: { of: 1 } }],
    ["a list", { purpose: [purpose] }],
    ["no purpose", { purpose: null }],
    ["nothing", {}],
    ["a body that is a list", []],
    ["a body that is a text", '"x"'],
    ["a body that is a number", "7"],
    ["an address that is too long", { purpose, email: "x".repeat(321) }],
    ["blanks that are too long", { purpose, email: " ".repeat(321) }],
    ["an address too long by half a character", { purpose, email: `${"\u{1f600}".repeat(160)}x` }],
  ] as const)
    await refused(bench, `asking with ${name}`, 400, `"code":"validation_failed"`, post(bench, ask, body));
  for (const by of ["owner", "stranger", "agent", "checkout guest", "expired session"] as const)
    await compare.same(`the ${by} asks`, 200, post(bench, ask, { purpose, email }, by), { told });
  const kept =
    "SELECT purpose || ' ' || count(*) AS row FROM identity_auth_challenges GROUP BY purpose ORDER BY purpose";
  await compare.rows("what was asked for", (side) => bench.databases.on(side, "auth"), kept);
}

/** Thirty times are the last of a place for a while, whoever asks there and at whichever host. */
export async function askingTooOften(bench: Bench) {
  const { compare } = bench;
  const from = { "x-forwarded-for": "2001:db8:4d::1, 10.0.0.1" };
  const full = `"surface":"auth.passkey.challenge.ip"`;
  const asks = (body: unknown, by: "nobody" | "owner" = "nobody") => post(bench, ask, body, by, from);
  for (let n = 0; n < 30; n += 1) {
    const door = doors[n % 2]!;
    // One that is refused, or that cannot be read, counts too.
    if (n % 10 === 3) await refused(bench, "asking for nothing", 400, "validation_failed", asks({}), door);
    else if (n % 10 === 7) await refused(bench, "asking without JSON", 500, failed, asks("{"), door);
    else await compare.same("asking time and again", 200, asks({ purpose }), { door, told });
  }
  for (const door of doors) {
    await refused(bench, `asking once more at the ${door}`, 429, full, asks({ purpose }), door);
    await refused(bench, `asking without JSON at the ${door}`, 429, full, asks("{"), door);
    await refused(bench, `the owner asks at the ${door}`, 429, full, asks({ purpose }, "owner"), door);
  }
  await compare.same("asking elsewhere", 200, post(bench, ask, { purpose }), { told });
}

/** Signs in, and finds at either host that what was signed is used up. */
async function letIn(bench: Bench, name: string, holder: Holder, said: Partial<Said> = {}, more: More = {}) {
  const ask = await anew(bench, name, holder, said, more);
  await session(bench, name, ask, accounts.owner, doors[turn % 2]);
  await kept(bench, name, holder);
  for (const door of doors) await refused(bench, `${name}, again at the ${door}`, 401, over, ask, door);
}

export async function byPasskey(bench: Bench) {
  const { compare } = bench;
  const { owner, stranger, platform } = accounts;
  const one = "with a passkey";
  await letIn(bench, "a passkey", one, { count: 8 });
  await letIn(bench, "one that counts on", one, { count: 9 });
  await letIn(bench, "an answer as text", one, {}, { sent: (sent) => JSON.stringify(sent) });
  for (const [name, externalCredentialId] of [
    ["by nothing", undefined],
    ["by an empty text", ""],
    ["by a number", 7],
  ] as const)
    await letIn(bench, `one that is named ${name}`, one, {}, { body: { externalCredentialId } });
  await letIn(bench, "one that is synced", one, { flags: usual | flag.synced });
  await letIn(bench, "one that is backed up", one, { flags: usual | flag.synced | flag.backedUp });
  await letIn(bench, "one that is neither", one, { flags: usual });
  // {"a": true}
  await letIn(bench, "one with more to say", one, { flags: usual | flag.extensions, rest: "a16161f5" });
  await letIn(bench, "a page that says its site", one, {}, { headers: { origin: "http://api.test" } });
  for (const [name, client] of [
    ["one that says how it was reached", { tokenBinding: { status: "supported" } }],
    ["one that says nothing of a page within another", { crossOrigin: undefined }],
  ] as const)
    await letIn(bench, name, one, { client });
  await letIn(bench, "one that does not say whose it is", one, {}, { sent: changed({ userHandle: null }) });

  const plain = "with one that does not count";
  await letIn(bench, "one that does not count", plain, { count: 0 });
  await letIn(bench, "one that does not count, once more", plain, { count: 0 });
  await letIn(bench, "one that begins to count", plain, { count: 1 });

  // As a browser reaches it, behind a proxy that says for which site.
  const proxied = { "x-forwarded-host": `${proxiedHost.replace("s", "S")}, api.test`, "x-forwarded-proto": "https" };
  const shop = { host: proxiedHost, client: { origin: `https://${proxiedHost}` } };
  process.env.CHASE_SETS_TRUST_FORWARDED_HEADERS = "true";
  try {
    await letIn(bench, "behind a proxy", one, shop, { headers: proxied });
    const from = { ...proxied, origin: "https://shop.example.test" };
    // The native host knows only the name it was asked by, and refuses the page the proxy names.
    const page = await anew(bench, "behind a proxy, from its page", one, shop, { headers: from });
    await compare.alone("behind a proxy, from its page", "native", page("native"), "front", 403);
    await session(bench, "behind a proxy, from its page", page, owner, "back");
    for (const [name, said, headers] of [
      ["from another page", shop, { ...proxied, origin: "https://api.test" }],
      ["for this host", {}, proxied],
    ] as const) {
      const title = `behind a proxy, ${name}`;
      await refused(bench, title, 401, unfit, await anew(bench, title, one, said, { headers }));
    }
    const plainly = { headers: { ...proxied, origin: "http://shop.example.test" } };
    const title = "behind a proxy, from a page without TLS";
    await fromElsewhere(bench, title, await anew(bench, title, one, shop, plainly));
  } finally {
    delete process.env.CHASE_SETS_TRUST_FORWARDED_HEADERS;
  }

  // An account is named, or chosen with what was given for it.
  const many = "with a passkey, in several";
  const named = (name: string, accountId: unknown) => anew(bench, name, many, {}, { body: { accountId } });
  await session(bench, "the first of two", await named("the first of two", stranger), stranger);
  await session(bench, "the second of two", await named("the second of two", owner), owner);
  await refused(bench, "one that is not theirs", 500, failed, await named("one that is not theirs", platform));
  const choice = await given(bench, "either", "account-selection-required", await named("either", 7));
  const choose = (side: Side) => {
    const { selectionToken } = choice[side].json<Readonly<{ selectionToken: string }>>();
    return post(bench, "/account-selection/complete", { selectionToken, accountId: owner });
  };
  await session(bench, "chosen after a passkey", choose, owner);
  await counted(bench, "one of two", many, [3, 0, 3]);
  await compare.same("the passkeys of somebody else", 200, bench.at("/passkeys", "owner"));
}

type Copy = readonly [name: string, said?: Partial<Said>, sent?: (sent: Sent) => unknown];
const changed = (change: Members) => (sent: Sent) => ({ ...sent, response: { ...sent.response, ...change } });
const text = (value: string) => Buffer.from(value).toString("base64url");
/** For each check some that are wrong in what it looks at and in nothing else. */
const copies: readonly Copy[] = [
  ["no answer", {}, () => undefined],
  ["null", {}, () => null],
  ["a list", {}, (sent) => [sent]],
  ["a number", {}, () => 7],
  ["a text that is no JSON", {}, () => "{"],
  ["the text of a list", {}, () => "[]"],
  ["another id", {}, (sent) => ({ ...sent, id: text("another") })],
  ["no id", {}, (sent) => ({ ...sent, id: undefined })],
  ["another raw id", {}, (sent) => ({ ...sent, rawId: text("another") })],
  ["no raw id", {}, (sent) => ({ ...sent, rawId: undefined })],
  ["another kind", {}, (sent) => ({ ...sent, type: "password" })],
  ["no kind", {}, (sent) => ({ ...sent, type: undefined })],
  ["nothing signed", {}, (sent) => ({ ...sent, response: undefined })],
  ["null signed", {}, (sent) => ({ ...sent, response: null })],
  ["no client", {}, changed({ clientDataJSON: undefined })],
  ["a client that is a number", {}, changed({ clientDataJSON: 7 })],
  ["a client that is no JSON", {}, changed({ clientDataJSON: text("{") })],
  ["a client that is null", {}, changed({ clientDataJSON: text("null") })],
  ["another ceremony", { client: { type: "webauthn.create" } }],
  ["no ceremony", { client: { type: undefined } }],
  ["another challenge", { client: { challenge: text("another") } }],
  ["no challenge", { client: { challenge: undefined } }],
  ["another site", { client: { origin: "http://api.test.example.test" } }],
  ["a site with TLS", { client: { origin: "https://api.test" } }],
  ["a site with a slash", { client: { origin: "http://api.test/" } }],
  ["no site", { client: { origin: undefined } }],
  ["a page within another", { client: { crossOrigin: true } }],
  [
    "a page within another that says which",
    { client: { crossOrigin: false, topOrigin: "https://other.example.test" } },
  ],
  ["a page within one of ours", { client: { topOrigin: `http://${publicHost}` } }],
  ["a page within none", { client: { topOrigin: null } }],
  ["a page that may be within another", { client: { crossOrigin: null } }],
  ["a page that says so in words", { client: { crossOrigin: "false" } }],
  ["a mark before what the browser says", { before: "\u{feff}" }],
  ["a binding that is a text", { client: { tokenBinding: "present" } }],
  ["a binding nobody knows", { client: { tokenBinding: { status: "any" } } }],
  ["no authenticator", {}, changed({ authenticatorData: undefined })],
  ["an authenticator that says too little", {}, changed({ authenticatorData: text("too little") })],
  ["more than it says it has", { rest: "a16161f5" }],
  ["less than it says it has", { flags: usual | flag.extensions }],
  ["half of what it says it has", { flags: usual | flag.extensions, rest: "a16161" }],
  ["another host", { host: "test" }],
  ["nobody there", { flags: flag.verified }],
  ["nobody verified", { flags: usual - flag.verified }],
  ["one that is backed up and cannot be", { flags: usual | flag.backedUp }],
  ["the count there is", { count: 9 }],
  ["a lower count", { count: 8 }],
  ["no count any more", { count: 0 }],
  ["no signature", {}, changed({ signature: undefined })],
  ["a signature that is none", {}, changed({ signature: text("none") })],
  ["the signature of another key", { by: "with a passkey, in several" }],
  ["the signature of another kind", { by: "with one that does not count" }],
  ["a user that is a number", {}, changed({ userHandle: 7 })],
  // Signed as it was asked, and changed on its way.
  [
    "one that was changed",
    {},
    (sent) => {
      const client = Buffer.from(sent.response.clientDataJSON, "base64url").toString();
      return changed({ clientDataJSON: text(client.replace(`"crossOrigin":false`, `"crossOrigin":true`)) })(sent);
    },
  ],
];

/** Each is refused in the same words, and has used up what it was asked to sign. */
export async function unfitPasskeys(bench: Bench) {
  const { compare, databases } = bench;
  const holder = "with a passkey";
  const { user } = person[holder];
  const events = async () => {
    const sql = "SELECT count(*) FROM event_store_events WHERE payload->>'userId' = $1";
    return (await databases.on("native", "auth").query<{ count: string }>(sql, [user])).rows[0]!.count;
  };
  const before = await events();
  await change(bench, "UPDATE identity_passkey_credentials SET sign_count = 9 WHERE user_id = $1", [user]);
  // The native host judges each of them. What is behind it judges a few, which shows that it is asked the same.
  for (const [n, [name, said, sent]] of copies.entries())
    for (const door of n % 8 === 0 ? doors : (["front"] as const)) {
      const asking = await asked(bench, name, holder);
      const ask = signing(bench, holder, asking, { count: 10, ...said }, { sent });
      await refused(bench, `${name}, ${door}`, 401, unfit, ask, door);
      await refused(bench, `${name}, put right`, 401, over, signing(bench, holder, asking, { count: 10 }));
    }
  const tls = await anew(bench, "from the site with TLS", holder, {}, { headers: { origin: "https://api.test" } });
  await refused(bench, "from the site with TLS", 401, unfit, tls);
  for (const [name, origin] of [
    ["from another site", "https://elsewhere.example.test"],
    ["from another port", "http://api.test:81"],
    ["from no site", "null"],
  ] as const)
    await fromElsewhere(bench, name, await anew(bench, name, holder, {}, { headers: { origin } }));
  const stored = "UPDATE identity_passkey_credentials SET public_key = $2 WHERE user_id = $1";
  const { key } = passkey[holder];
  for (const [name, broken] of [
    ["a key that is none", text("none")],
    ["an empty key", ""],
    ["half a key", key.slice(0, 60)],
    ["the key of another", passkey["with a passkey, in several"].key],
  ] as const) {
    await change(bench, stored, [user, broken]);
    await refused(bench, name, 401, unfit, await anew(bench, name, holder));
  }
  await change(bench, stored, [user, key]);
  compare.note("what is refused", (await events()) === before ? null : "stores something");
  await kept(bench, "what is refused", holder);
  await letIn(bench, "right after all that", holder, { count: 10 });
}

/** Another sign-in stores a higher count after this one looked at it. The higher one stays. */
async function countedMeanwhile(bench: Bench, holder: Holder) {
  const { compare, databases } = bench;
  const name = "one that counted further meanwhile";
  const { user } = person[holder];
  const higher = (count += 50);
  const ask = signing(bench, holder, await asked(bench, name, holder), { count: higher - 20 });
  const clients = await Promise.all(sides.map((side) => databases.on(side, "auth").connect()));
  try {
    for (const client of clients) {
      await client.query("BEGIN");
      await client.query("UPDATE identity_passkey_credentials SET sign_count = $2 WHERE user_id = $1", [user, higher]);
    }
    const letIn = session(bench, name, ask, accounts.owner);
    await bothWait(clients);
    for (const client of clients) await client.query("COMMIT");
    await letIn;
  } finally {
    for (const client of clients) {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  await kept(bench, name, holder);
  const { rows } = await databases
    .on("native", "auth")
    .query<{ sign_count: number }>("SELECT sign_count FROM identity_passkey_credentials WHERE user_id = $1", [user]);
  compare.note(name, rows[0]!.sign_count === higher ? null : "counts back");
}

/** What is refused before the passkey is looked at, or after it. */
export async function refusedPasskeys(bench: Bench) {
  const { compare, databases } = bench;
  const holder = "with a passkey";
  const { owner } = accounts;
  for (const [name, body] of [
    ["nothing", {}],
    ["a list", []],
    ["a text", '"x"'],
    ["a number", "7"],
    ["numbers", { challengeId: 7, challenge: 7 }],
  ] as const)
    await refused(bench, `${name} is sent`, 401, over, post(bench, signIn, body));
  for (const [name, body] of [
    ["no JSON", "{"],
    ["an empty body", ""],
    ["null", "null"],
    ["what no table holds", { challenge: "a\u0000" }],
  ] as const)
    await refused(bench, `${name} is sent`, 500, failed, post(bench, signIn, body));

  // More than any page sends is not read here.
  for (const path of [ask, signIn, "/password-sign-in", "/account-selection/resolve", "/account-selection/complete"]) {
    const long = post(bench, path, { purpose, more: "x".repeat(65_536) });
    const { text } = await compare.alone(`too much for ${path}`, "native", long, "front", 413);
    compare.note(`too much for ${path}`, text.includes(`"code":"payload_too_large"`) ? null : "says otherwise");
  }

  // Whoever does not name what was asked uses nothing up.
  const asking = await asked(bench, "one that waits", holder);
  const waits = (body: object) => signing(bench, holder, asking, { count: (count += 1) }, { body });
  for (const [name, body] of [
    ["another challenge", { challenge: text("another") }],
    ["another id", { challengeId: id("cmd", 999) }],
    ["no id", { challengeId: null }],
  ] as const)
    await refused(bench, `${name} is named`, 401, over, waits(body));
  await session(bench, "the one that waited", waits({}), owner);

  const register = await asked(bench, "one to register", holder, { purpose: "passkey-register" });
  await refused(bench, "one to register", 401, over, signing(bench, holder, register, { count: (count += 1) }));
  const late = await asked(bench, "one that ran out", holder);
  const past = "UPDATE identity_auth_challenges SET expires_at = '2026-12-01' WHERE challenge_id = ANY($1::text[])";
  await change(bench, past, [sides.map((side) => late(side).challengeId)]);
  await refused(bench, "one that ran out", 401, over, signing(bench, holder, late, { count: (count += 1) }));

  const unnamed = { externalCredentialId: null };
  for (const [name, body, sent] of [
    ["a passkey nobody has", { externalCredentialId: text("nobody's") }, undefined],
    ["a passkey that is not named", unnamed, () => ({})],
    ["a passkey named by a number", unnamed, () => ({ id: 7 })],
    ["a passkey without an answer", unnamed, () => null],
  ] as const)
    await refused(bench, name, 401, unknown, await anew(bench, name, holder, {}, { body, sent }));
  for (const [name, who, more] of [
    ["asked for by an address nobody has", null, {}],
    ["asked for without an address", null, { email: undefined }],
    ["asked for by another", "with a passkey, in several", {}],
    ["asked for by somebody without a passkey", "plain", {}],
  ] as const) {
    const others = await asked(bench, name, who, more);
    await refused(bench, name, 401, unfit, signing(bench, holder, others, { count: (count += 1) }));
  }

  for (const [name, status, code, left] of [
    ["with a passkey, suspended", 403, "user_unavailable", [0, 0, 0]],
    ["with a passkey, proven since", 401, "sign_in_ended", [1, 1, 0]],
  ] as const) {
    await refused(bench, name, status, `"code":"${code}"`, await anew(bench, name, name));
    await kept(bench, name, name);
    await counted(bench, name, name, left);
  }

  // More than its column holds.
  const most = await anew(bench, "the highest count", holder, { count: 2 ** 32 - 1 });
  await refused(bench, "the highest count", 500, failed, most);
  await refused(bench, "the highest count, again", 401, over, most);
  await kept(bench, "the highest count", holder);

  await countedMeanwhile(bench, holder);

  // One that is made anew, or removed, while it signs somebody in.
  const loses = "loses the passkey";
  const its = `WHERE user_id = '${person[loses].user}'`;
  for (const [name, statement, left] of [
    ["made anew", `UPDATE identity_passkey_credentials SET credential_id = '${id("crd", 499)}' ${its}`, 1],
    ["removed", `DELETE FROM identity_passkey_credentials ${its}`, 2],
  ] as const) {
    const ask = await anew(bench, name, loses);
    await meanwhile(bench, "identity_session_tokens", statement, () => refused(bench, name, 401, unknown, ask));
    await counted(bench, name, loses, [left, left, left]);
  }
  const several = "loses the passkey, with several";
  const { user } = person[several];
  const removed = `DELETE FROM identity_passkey_credentials WHERE user_id = '${user}'`;
  const lost = await anew(bench, several, several);
  await meanwhile(bench, "identity_account_selection_tokens", removed, () =>
    refused(bench, several, 401, unknown, lost),
  );
  const left = "SELECT count(*) FROM identity_account_selection_tokens WHERE user_id = $1 AND consumed_at IS NULL";
  const { rows } = await databases.on("native", "auth").query<{ count: string }>(left, [user]);
  compare.note(several, rows[0]!.count === "0" ? null : "leaves something to choose with");
}

/** The host dies while a passkey signs somebody in. What was signed is used up, and so is its count. */
export async function lostPasskeys(bench: Bench) {
  const { compare, databases } = bench;
  const tokens = committing(keeping("identity_session_tokens"));
  for (const [name, dies, isStored, left] of [
    ["crash passkey event", inserted, false, [0, 0, 0]],
    ["crash passkey token", tokens, true, [1, 0, 1]],
  ] as const) {
    const lost = signing(bench, name, await asked(bench, name, name), { count: 5 });
    const undo = isStored ? null : await trap(databases.on("typescript", "auth"), true, dies);
    await compare.alone(`${name} on the other side`, "typescript", lost("typescript"), "front", isStored ? 200 : 500);
    await undo?.();
    await strike(bench, "auth", name, lost("native"), dies, isStored);
    await counted(bench, `${name}, lost`, name, left);
    await kept(bench, `${name}, lost`, name);
    await refused(bench, `${name}, again`, 401, over, lost);
    const same = signing(bench, name, await asked(bench, `${name}, the same count`, name), { count: 5 });
    await refused(bench, `${name}, the same count`, 401, unfit, same);
    const next = signing(bench, name, await asked(bench, `${name}, the next count`, name), { count: 6 });
    await session(bench, `${name}, the next count`, next, accounts.owner);
  }
}

/** One signature that is sent many times, half of them to either host. */
export async function rushOfPasskeys(bench: Bench) {
  const { compare } = bench;
  const holder = "race of passkeys";
  const ask = (await anew(bench, "one signature, many times", holder))("native");
  const answers = await atOnce(bench, "one signature, many times", [200, 401], Array<Ask>(12).fill(ask));
  const letIn = answers.filter(({ status }) => status === 200).length;
  compare.note("one signature, many times", letIn === 1 ? null : `lets in ${letIn}`);
  await counted(bench, "one signature, many times", holder, [1, 0, 1]);
}
