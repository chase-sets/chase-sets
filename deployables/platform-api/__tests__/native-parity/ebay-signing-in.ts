import { createHash } from "node:crypto";
import { atOnce, type Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import { trap, type Caught } from "./collections-failures";
import type { Answer, Ask } from "./compare";
import { sides, type Side } from "./databases";
import { grant, grantsAsked, meanwhile, tokensOf } from "./ebay-grants";
import { ebaySettings, keyringOf } from "./ebay-notices";
import { connectionOf, type ConnectionName } from "./ebay-sellers-subject";
import { setupOf } from "./ebay-setups";
import { deaths, writesIn } from "./writes";

const { align, dies, leaves, stored: events } = writesIn("channels");

type Both = Readonly<Record<Side, string>>;
/** The states that were given out here. None of them may be logged. */
export const givenStates: string[] = [];

const post = (body: unknown): Omit<Ask, "path"> => ({
  method: "POST",
  body,
  headers: { "content-type": "application/json" },
});
const given = /(?<=[?&]state=)[\w-]{43}(?=")/u;
const stateIn = ({ text }: Answer) => given.exec(text)?.[0] ?? null;
const hashed = (state: string) => createHash("sha256").update(state).digest("hex");

type Start = Readonly<{
  connectionId?: string | null;
  publication?: boolean;
  by?: CallerName;
  door?: "front" | "back";
}>;
/** Begins a sign-in on both sides. Each gives out a state of its own. */
async function starts({ compare, at }: Bench, name: string, status = 200, start: Start = {}): Promise<Both> {
  const { connectionId = null, publication = true, by = "owner", door = "front" } = start;
  const { typescript, native } = await compare.same(
    name,
    status,
    at("/ebay/start", by, post({ publication, connectionId })),
    {
      door,
      hashOf: (answer) => {
        const state = stateIn(answer);
        return state && hashed(state);
      },
      told: ({ text }) => text.replace(given, "its own"),
    },
  );
  const states = { typescript: stateIn(typescript) ?? "", native: stateIn(native) ?? "" };
  if (status === 200) givenStates.push(...Object.values(states));
  return states;
}

/** A seller who comes back with what eBay gave them. Whose it is follows the `~`. */
const back =
  ({ at }: Bench, states: Both, code: string, by: CallerName = "owner") =>
  (side: Side) =>
    at("/ebay/callback", by, post({ state: states[side], code }));

let last = 0;
/** A code nobody had before. */
const codeOf = (seller: string) => `parity-code-${(last += 1)}~${seller}`;
const connected = ({ text }: Answer) => /"connectionId":"([^"]+)"/u.exec(text)?.[1] ?? "nobody";

/** Signs a seller in from beginning to end, and looks at the connection it comes to. */
async function signsIn(
  bench: Bench,
  name: string,
  seller: string,
  { status = 200, code = codeOf(seller), ...start }: Start & Readonly<{ status?: number; code?: string }> = {},
): Promise<Both> {
  const { compare, at } = bench;
  const { by = "owner", door = "front" } = start;
  await align(bench);
  const states = await starts(bench, `${name} begins`, 200, { ...start, door: "front" });
  await align(bench);
  const answers = await compare.same(name, status, back(bench, states, code, by), { door });
  const ids = { typescript: connected(answers.typescript), native: connected(answers.native) };
  if (status === 200)
    await compare.same(`the connection of ${name}`, 200, (side) => at(`/ebay/connections/${ids[side]}`, by));
  return ids;
}

/** Both sides have asked eBay for the same things, in the same order. */
function askedAlike({ compare }: Bench, name: string, least: number) {
  const [one, other] = [grantsAsked("typescript"), grantsAsked("native")];
  const at = Math.max(
    one.findIndex((ask, n) => ask !== other[n]),
    0,
  );
  const isSame = one.join() === other.join();
  compare.note(
    `${name}, asked of eBay`,
    isSame ? null : `${one.length} and ${other.length}: ${one[at]} is ${other[at]}`,
  );
  compare.note(`${name}, asked of eBay`, one.length >= least ? null : `is only ${one.length}`);
}

const change = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "channels").query(sql, values);
};
/** What belongs to the seller at eBay who has this connection. */
const ofSeller = (name: ConnectionName) => [connectionOf(name)];

export async function startedSignIns(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, start, status] of [
    ["a sign-in", {}, 200],
    ["one only to read", { publication: false }, 200],
    ["one of no connection", { connectionId: "" }, 200],
    ["one of somebody without any", { by: "stranger" }, 200],
    ["one for a connection", { connectionId: connectionOf("open") }, 200],
    ["one for it only to read", { connectionId: connectionOf("open"), publication: false }, 200],
    ["one for a paused connection", { connectionId: connectionOf("paused") }, 200],
    ["one for a connection nobody activated", { connectionId: connectionOf("pending") }, 200],
    ["one for a credential nobody can read", { connectionId: connectionOf("damaged") }, 200],
    ["one for a stream nobody can read", { connectionId: connectionOf("torn") }, 200],
    ["one for a connection of the other eBay", { connectionId: connectionOf("elsewhere") }, 200],
    ["one for a connection that ended", { connectionId: connectionOf("disconnected") }, 409],
    ["one without a credential", { connectionId: connectionOf("without-credential") }, 409],
    ["one for somebody else's", { connectionId: connectionOf("foreign") }, 409],
    ["one for nobody's", { connectionId: "nobody-knows" }, 409],
    ["one for a long name", { connectionId: "\u00e9".repeat(3_000) }, 409],
  ] as const)
    await starts(bench, name, status, start);
  await starts(bench, "a sign-in at the other host", 200, { door: "back" });
  const good = { publication: true, connectionId: null };
  for (const [name, body] of [
    ["nothing", {}],
    ["no connection", { publication: true }],
    ["no wish", { connectionId: null }],
    ["a wish that is a word", { ...good, publication: "true" }],
    ["a wish that is null", { ...good, publication: null }],
    ["a connection that is a number", { ...good, connectionId: 1 }],
    ["a connection in a list", { ...good, connectionId: [connectionOf("open")] }],
    ["more", { ...good, more: 1 }],
    ["a list", [good]],
    ["null", "null"],
    ["a word", '"a"'],
    ["a name PostgreSQL cannot keep", { ...good, connectionId: "a\u0000b" }],
  ] as const)
    await compare.same(`a sign-in with ${name}`, 409, at("/ebay/start", "owner", post(body)));
  for (const body of ["", "{", "no json"])
    await compare.same(`a sign-in that is ${JSON.stringify(body)}`, 409, at("/ebay/start", "owner", post(body)), {
      relayed: true,
    });

  await change(bench, "INSERT INTO channels_ebay_closed_accounts (account_id) VALUES ($1)", [accounts.stranger]);
  await starts(bench, "a sign-in of a closed account", 409, { by: "stranger" });
  await change(bench, "DELETE FROM channels_ebay_closed_accounts");
}

export async function signedIn(bench: Bench) {
  const { compare, at } = bench;
  grant();
  const first = await signsIn(bench, "a new seller", "anew");
  const again = await signsIn(bench, "the same once more", "anew", { publication: false });
  for (const side of sides) compare.note(`the same for ${side}`, again[side] === first[side] ? null : "is another");
  await signsIn(bench, "one only to read", "reader", { publication: false });
  await signsIn(bench, "one with signs in the name", "a b+&=%2B/?");
  await signsIn(bench, "a seller of somebody else here", "theirs", { by: "stranger" });
  for (const name of ["paused", "pending", "damaged", "another-setup", "without-setup", "stopped"] as const) {
    const ids = await signsIn(bench, `the seller of ${name}`, name, { connectionId: connectionOf(name) });
    compare.note(`the seller of ${name}`, ids.native === connectionOf(name) ? null : `has ${ids.native}`);
  }
  await signsIn(bench, "a seller who did not say which", "paused");
  await signsIn(bench, "one whose connection ended", "disconnected");
  await signsIn(bench, "one of the other eBay", "elsewhere");
  askedAlike(bench, "sellers who sign in", 20);

  // What either host keeps the other can read.
  await compare.same("their setup", 200, (side) => at(`/ebay/connections/${first[side]}/setup`, "owner"));
  await compare.same(
    "their setup at the other host",
    200,
    (side) => at(`/ebay/connections/${first[side]}/setup`, "owner"),
    {
      door: "back",
    },
  );
  const there = await signsIn(bench, "a seller at the other host", "behind", { door: "back" });
  await compare.same("the setup of who came there", 200, (side) =>
    at(`/ebay/connections/${there[side]}/setup`, "owner"),
  );
  await compare.same("the setup of a paused one", 409, at(setupOf("paused"), "owner"));
}

export async function refusedSignIns(bench: Bench) {
  const { compare, at, databases } = bench;
  grant();
  const states = await starts(bench, "one that is used twice");
  for (const [name, more] of [
    ["no code", { code: "" }],
    ["a code that is too long", { code: "a".repeat(8_193) }],
    ["a code of too many halves", { code: `${"\ud83d\ude00".repeat(4_096)}a` }],
    ["a code that is a number", { code: 1 }],
    ["a code that is null", { code: null }],
    ["more", { code: "a", more: 1 }],
    ["another state", { state: "a", code: "a" }],
    ["a state nobody gave out", { state: "A".repeat(43), code: "a" }],
  ] as const)
    await compare.same(`one who comes back with ${name}`, 409, (side) =>
      at("/ebay/callback", "owner", post({ state: states[side], ...more })),
    );
  for (const body of ["null", "[]", "{}", '"a"', '{"code":"a"}', '{"state":"a"}'])
    await compare.same(`one who comes back with ${body}`, 409, at("/ebay/callback", "owner", post(body)));
  await compare.same("one who comes back with no JSON", 409, at("/ebay/callback", "owner", post("{")), {
    relayed: true,
  });
  await compare.same("somebody else with it", 409, back(bench, states, codeOf("anew"), "stranger"));
  const long = `${"a".repeat(8_187)}~twice`;
  await compare.same("the seller with the longest code", 200, back(bench, states, `${long.slice(-8_192)}`));
  await compare.same("the same again", 409, back(bench, states, codeOf("twice")));
  askedAlike(bench, "those who come back badly", 2);

  // Whose they are at eBay decides.
  await signsIn(bench, "a seller who is somebody else's", "foreign", { status: 409 });
  const open = { connectionId: connectionOf("choosing"), status: 409 };
  await signsIn(bench, "another seller for a connection", "nobody-yet", open);
  await signsIn(bench, "the seller of another connection for it", "paused", open);
  await signsIn(bench, "a seller without a credential", "without-credential", { status: 409 });
  await signsIn(bench, "a seller whose stream nobody can read", "torn", { status: 409 });
  const renews = { connectionId: connectionOf("located") };
  const [one, other] = [await starts(bench, "a renewal", 200, renews), await starts(bench, "another", 200, renews)];
  await compare.same("the second of two", 200, back(bench, other, codeOf("located")));
  await compare.same("the first of two", 409, back(bench, one, codeOf("located")));

  const binding = "(SELECT binding_id FROM channels_ebay_seller_bindings WHERE current_connection_id = $1)";
  const beginning = ofSeller("beginning");
  await change(
    bench,
    `INSERT INTO channels_ebay_account_deletion_leases (lease_key, holder_id, expires_at)
      SELECT 'ebay-revocation:' || ${binding}, 'parity', now() + interval '1 hour'`,
    beginning,
  );
  await signsIn(bench, "a seller who is being ended", "beginning", { status: 409 });
  await change(bench, "UPDATE channels_ebay_account_deletion_leases SET expires_at = now()");
  await signsIn(bench, "a seller who was being ended", "beginning");
  await change(bench, "DELETE FROM channels_ebay_account_deletion_leases");
  const ended = async (when: string) => {
    await change(
      bench,
      `INSERT INTO channels_ebay_disconnect_records
          (connection_id, binding_id, account_id, remote_revocation, seller_instruction, disconnected_at)
        SELECT 'of-before', ${binding}, $2, 'unconfirmed', 'remove-chase-sets-access', ${when}
        ON CONFLICT (connection_id) DO UPDATE SET disconnected_at = EXCLUDED.disconnected_at`,
      [...beginning, accounts.owner],
    );
  };
  await ended("now() + interval '1 hour'");
  await signsIn(bench, "a seller who ended it since", "beginning", { status: 409 });
  await ended("now() - interval '1 second'");
  await signsIn(bench, "a seller who ended it before", "beginning");
  await change(bench, "DELETE FROM channels_ebay_disconnect_records WHERE connection_id = 'of-before'");

  const key = (to: string) =>
    change(
      bench,
      `UPDATE channels_ebay_seller_bindings SET subject_key_id = '${to}' WHERE current_connection_id = $1`,
      beginning,
    );
  const { rows } = await databases.on("native", "channels").query<{
    key: string;
  }>("SELECT subject_key_id AS key FROM channels_ebay_seller_bindings WHERE current_connection_id = $1", beginning);
  await key("gone");
  await signsIn(bench, "a seller under a key that is gone", "beginning", { status: 409 });
  await key(rows[0]!.key);

  // What happens while eBay is asked.
  const late = async (name: string, sql: (side: Side) => string, undo?: string) => {
    const begun = await starts(bench, `${name} begins`);
    meanwhile((side) => databases.on(side, "channels").query(sql(side)));
    await compare.same(name, 409, back(bench, begun, codeOf("anew")));
    meanwhile();
    if (undo) await change(bench, undo);
  };
  const attempts =
    "channels_ebay_oauth_attempts WHERE created_at = (SELECT max(created_at) FROM channels_ebay_oauth_attempts)";
  await late(
    "one whose account is closed meanwhile",
    () => `INSERT INTO channels_ebay_closed_accounts (account_id) VALUES ('${accounts.owner}')`,
    "DELETE FROM channels_ebay_closed_accounts",
  );
  await late("one whose sign-in is gone meanwhile", () => `DELETE FROM ${attempts}`);
  await late(
    "one whose time is over meanwhile",
    () => `UPDATE ${attempts.replace(" WHERE", " SET expires_at = now() WHERE")}`,
  );
}

export async function unreadGrants(bench: Bench) {
  const code = "parity-code-read~read";
  const good = tokensOf(code);
  const tokens: readonly (readonly [name: string, token: Record<string, unknown>, status?: number])[] = [
    ["a life as it may be written", { expires_in: 7_200 }, 200],
    ["a short life", { expires_in: 2_250 }, 200],
    ["a life just long enough", { expires_in: 2_251 }, 200],
    ["the longest life", { refresh_token_expires_in: 315_360_000 }, 200],
    ["a longer life", { refresh_token_expires_in: 315_360_001 }],
    ["no life", { expires_in: 0 }],
    ["half a life", { expires_in: 7_200.5 }],
    ["a life in words", { expires_in: "7200" }],
    ["a life that is null", { expires_in: null }],
    ["another type", { token_type: "Application Access Token" }],
    ["no access", { access_token: "" }],
    ["access that is a number", { access_token: 1 }],
    ["access of two lines", { access_token: "a\nb" }],
    ["access that is too long", { access_token: "a".repeat(16_385) }],
    ["access of too many bytes", { access_token: "\u00e9".repeat(8_193) }],
    ["access of half a character", { access_token: "\ud800" }],
    ["no refresh", { refresh_token: null }],
    ["refresh of two lines", { refresh_token: "a\u001fb" }],
    ["the longest refresh", { refresh_token: "a".repeat(16_384) }, 200],
    ["more", { scope: "a" }],
  ];
  for (const [name, more, status = 409] of tokens) {
    grant({ [code]: { tokens: more } });
    await signsIn(bench, `a token with ${name}`, "read", { code, status });
  }
  const text = JSON.stringify(good);
  const answers: readonly (readonly [name: string, token: object, status?: number])[] = [
    ["a refusal", { status: 400, body: { error: "invalid_grant" } }],
    ["a failure", { status: 500, body: good }],
    ["another address", { status: 302, body: good }],
    ["nothing", { status: 204 }],
    ["an empty answer", { body: "" }],
    ["no JSON", { body: "{" }],
    ["a list", { body: [good] }],
    ["null", { body: "null" }],
    ["one less", { body: { ...good, refresh_token_expires_in: undefined } }],
    ["a mark before it", { body: `\ufeff${text}` }],
    ["a life with an exponent", { body: text.replace("7200", "7.2e3") }, 200],
    ["a life with a fraction of nothing", { body: text.replace("7200", "7200.0") }, 200],
    ["a member twice", { body: text.replace("{", '{"expires_in":1,') }, 200],
    ["too much", { body: text + " ".repeat(65_536) }],
    ["as much as is read", { body: text + " ".repeat(65_536 - Buffer.byteLength(text)) }, 200],
    ["an answer that takes long", { body: good, after: 21_000 }],
  ];
  for (const [name, token, status = 409] of answers) {
    grant({ [code]: { token } });
    await signsIn(bench, `a token that is ${name}`, "read", { code, status });
  }
  const users: readonly (readonly [name: string, user: object, status?: number])[] = [
    ["a refusal", { status: 401, body: {} }],
    ["a failure", { status: 503, body: { userId: "parity-seller-read" } }],
    ["nothing", { status: 204 }],
    ["no JSON", { body: "no json" }],
    ["a list", { body: [{ userId: "parity-seller-read" }] }],
    ["null", { body: "null" }],
    ["nobody", { body: { username: "read" } }],
    ["a number", { body: { userId: 1 } }],
    ["no name", { body: { userId: "" } }],
    ["two lines", { body: { userId: "a\nb" } }],
    ["half a character", { body: { userId: "\ud800" } }],
    ["a name that is too long", { body: { userId: "\u00e9".repeat(513) } }],
    ["the longest name", { body: { userId: "\u00e9".repeat(512) } }, 200],
    ["a name given twice", { body: '{"userId":1,"userId":"parity-seller-read"}' }, 200],
    ["a name that says it all", { body: { more: [{ a: 1 }], userId: "parity-seller-read", userId2: null } }, 200],
  ];
  for (const [name, user, status = 409] of users) {
    grant({ [code]: { user } });
    await signsIn(bench, `a user who is ${name}`, "read", { code, status });
  }
  grant();
  // At the end they let us do what is done for everybody.
  await signsIn(bench, "the same seller as ever", "read");
}

const writes = (table: string, verb = "INSERT OR UPDATE"): Caught => ({
  table,
  on: `BEFORE ${verb} ON ${table}`,
  when: "true",
});

export async function failingSignIns(bench: Bench) {
  const { compare, databases } = bench;
  grant({ "parity-code-short~fails": { tokens: { expires_in: 1_000 } } });
  const failing = async (name: string, write: Caught, run: () => Promise<unknown>) => {
    const before = await events(bench);
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "channels"), true, write)));
    try {
      await run();
    } finally {
      for (const one of undo) await one();
    }
    compare.note(name, (await events(bench)) === before ? null : "was stored");
  };
  const [connection] = deaths("channels.connection.connected");
  const attempts = "channels_ebay_oauth_attempts";
  await failing("a start", writes(attempts), () => starts(bench, "a start that cannot be kept", 409));
  const kept = await starts(bench, "one whose state stays good");
  await failing("its end", writes(attempts, "UPDATE"), () =>
    compare.same("a state that cannot be ended", 409, back(bench, kept, codeOf("fails"))),
  );
  const tables: readonly (readonly [name: string, write: Caught, code?: string])[] = [
    ["who they are", writes("channels_ebay_seller_bindings", "INSERT")],
    ["which connection they have", writes("channels_ebay_seller_bindings", "UPDATE")],
    ["what they let us do", writes("channels_connection_credentials")],
    ["when it is renewed", writes("channels_ebay_credential_refresh")],
    ["that it is not renewed", writes("channels_ebay_credential_refresh_outcomes"), "parity-code-short~fails"],
    ["the connection's event", connection[1]],
  ];
  for (const [name, write, code] of tables)
    await failing(name, write, () =>
      signsIn(bench, `a sign-in without ${name}`, "fails", { status: 409, ...(code && { code }) }),
    );
  await compare.same("the state that stayed good", 200, back(bench, kept, codeOf("fails")));
  for (const [name, write] of [tables[1]!, tables[2]!, tables[3]!])
    await failing(name, write, () => signsIn(bench, `a renewal without ${name}`, "fails", { status: 409 }));
  await signsIn(bench, "a renewal after them", "fails");

  for (const [n, death] of deaths("channels.connection.connected").entries()) {
    const seller = `dies-${n}`;
    const begun = await starts(bench, `one who meets the end of a host ${n}`);
    await align(bench);
    const ask = back(bench, begun, codeOf(seller));
    await dies(bench, death, ask, 409);
    await compare.same(`the same after ${death[0]}`, 409, ask);
    await signsIn(bench, `a new sign-in after ${death[0]}`, seller);
  }
  const begun = await starts(bench, "one who leaves");
  await align(bench);
  await leaves(bench, connection[1], back(bench, begun, codeOf("leaves")), 1);
  await signsIn(bench, "the same who comes back", "leaves");
}

export async function signInsAtOnce(bench: Bench) {
  const { compare, databases } = bench;
  grant();
  await align(bench);
  const [one, other] = [await starts(bench, "one of two at once"), await starts(bench, "the other of two")];
  const [first, second] = [codeOf("crowded"), codeOf("crowded")];
  const asks = [back(bench, one, first), back(bench, other, second)] as const;
  await atOnce(
    bench,
    "two sign-ins of one seller at once",
    [200],
    asks.map((ask) => ask("native")),
  );
  const { rows } = await databases.on("native", "channels").query<{ is_first: boolean }>(
    `SELECT EXISTS (SELECT FROM channels_ebay_oauth_attempts AS attempt JOIN channels_ebay_seller_bindings AS binding
        ON binding.current_connection_id = attempt.candidate_connection_id WHERE state_hash = $1) AS is_first`,
    [hashed(one.native)],
  );
  // The other side has them one after the other, as they came to be stored here.
  const inTurn = rows[0]!.is_first ? asks : [asks[1], asks[0]];
  for (const ask of inTurn)
    await compare.alone("the same for the other side", "typescript", ask("typescript"), "front", 200);
  await signsIn(bench, "the seller of both", "crowded");

  const once = await starts(bench, "one that comes back many times");
  const ask = back(bench, once, codeOf("crowded"));
  const told = await atOnce(
    bench,
    "one state at once",
    [200, 409],
    [0, 1, 2, 3].map(() => ask("native")),
  );
  const taken = told.filter(({ status }) => status === 200).length;
  compare.note("one state at once", taken === 1 ? null : `is taken ${taken} times`);
  await compare.alone("the same state for the other side", "typescript", ask("typescript"), "front", 200);
  await signsIn(bench, "the seller after it", "crowded");
}

export async function signInSettings(bench: Bench) {
  const { hear } = bench;
  grant();
  const { EBAY_OAUTH_RUNAME, CHANNELS_CREDENTIAL_KEYRING_JSON, ...rest } = ebaySettings;
  await hear({ ...rest, EBAY_OAUTH_RUNAME, CHANNELS_CREDENTIAL_KEYRING_JSON: keyringOf("new") });
  await signsIn(bench, "a seller under another key", "anew");
  await signsIn(bench, "a new one under it", "under-new");
  const begun = await starts(bench, "one before the keys are gone");
  await hear({ ...rest, EBAY_OAUTH_RUNAME });
  await starts(bench, "a sign-in without keys");
  await bench.compare.same("one who comes back without them", 409, back(bench, begun, codeOf("anew")));
  const later = await starts(bench, "one before the name is gone");
  await hear({ ...rest, CHANNELS_CREDENTIAL_KEYRING_JSON });
  await starts(bench, "a sign-in without a name to come back to", 409);
  await bench.compare.same("one who comes back without it", 409, back(bench, later, codeOf("anew")));
  await hear({ ...ebaySettings, EBAY_OAUTH_RUNAME: "another-name" });
  await starts(bench, "a sign-in under another name");
  await bench.compare.same("one who comes back under it", 409, back(bench, later, codeOf("anew")));
  await hear();
  await bench.compare.same("the same under its own", 200, back(bench, later, codeOf("anew")));
}

export async function storedSignIns({ compare, databases }: Bench) {
  const sealed = "ARRAY['iv', 'ciphertext', 'tag'] || jsonb_build_object('length', octet_length(ciphertext))";
  for (const [table, order, least, row] of [
    ["channels_ebay_seller_bindings", "environment, subject_fingerprint", 35, sealed],
    ["channels_connection_credentials", "connection_id", 33, sealed],
    ["channels_ebay_credential_refresh", "connection_id", 33, "ARRAY[]::text[]"],
    ["channels_ebay_credential_refresh_outcomes", "connection_id, token_generation", 1, "ARRAY[]::text[]"],
    ["channels_ebay_disconnect_records", "connection_id", 1, "ARRAY[]::text[]"],
  ] as const) {
    const rows = await compare.rows(
      table,
      (side) => databases.on(side, "channels"),
      `SELECT replace((to_jsonb(told) - ${row})::text, '"credential-', '"credential ') AS row FROM ${table} AS told ORDER BY ${order}`,
    );
    compare.note(table, rows >= least ? null : `has only ${rows} rows`);
  }
}
