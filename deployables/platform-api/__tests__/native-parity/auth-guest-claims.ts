import { createHash, randomBytes } from "node:crypto";
import { AUTH_GUEST_CHECKOUT_COOKIE_NAME } from "@chase-sets/auth-context";
import { PLATFORM_INTERNAL_AUTH_HEADER, resolvePlatformInternalAuthSecret } from "@chase-sets/platform-runtime/http";
import {
  confirmed,
  identityEvent,
  lose,
  noPasskeys,
  person,
  recorded,
  unproven,
  updating,
  type Loss,
} from "./auth-codes";
import { lose as loseEach } from "./auth-new-passkeys";
import { born, newPasskey, type Making } from "./auth-passkey-holders";
import { of, told, type AskedOf } from "./auth-passkeys";
import { committing, elsewhere, given, inserted, keeping, lettingIn, post, refused } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import { id, insert, type CallerName } from "./callers";
import type { Caught } from "./collections-failures";
import type { Answer, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import { tell } from "./identity-fixtures";
import { ago, day, hour, minute } from "./times";

const begin = "/guest-checkout/start";
const contact = "/guest-checkout/contact";
const look = "/guest-checkout/claim-context";
const link = "/guest-checkout/claim-link/request";
const byToken = "/guest-checkout/claim-with-magic-link";
const byLink = "/guest-checkout/claim-with-continuation";
const byPasskey = "/guest-checkout/claim-with-passkey";
const doors = ["front", "back"] as const satisfies readonly Door[];
/** Our own servers ask for all of it but the first step, and say so. */
const ours = { [PLATFORM_INTERNAL_AUTH_HEADER]: resolvePlatformInternalAuthSecret() };

const code = (text: string) => `"code":"${text}"`;
const noGuest = "Guest checkout token required.";
const unknown = code("authentication_required");
const unnamed = code("guest_contact_required");
const locked = code("guest_contact_locked");
const signInFirst = code("account_sign_in_required");
const noLink = "Claim link is invalid or expired.";
const over = "Passkey challenge is invalid or expired.";
const unavailable = code("user_unavailable");
const failed = `"error"`;
const surface = (name: string) => `"surface":"auth.guest-checkout.${name}"`;
const steps = surface("claim.account");

const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
/** Everybody here is at an address that begins with this, and is called by a name that begins with that. */
const mailbox = "claims-";
const called = "Parity Visitor";
const plain = { address: true } as const;

type Row = Readonly<Record<string, unknown>>;
type Guest = Readonly<{ account: string; token: string; email: string; name: string }>;
/** Whoever began at a host is somebody else on each side. */
type GuestOf = Guest | ((side: Side) => Pick<Guest, "account" | "token">);
const on = (who: GuestOf, side: Side) => (typeof who === "function" ? who(side) : who);

/** Auth reads of the account of a guest. */
const read = ({ databases }: Pick<Bench, "databases">, side: Side, account_id: string) =>
  insert(databases.on(side, "auth"), "auth_identity_accounts", {
    account_id,
    name: "",
    display_name: "Guest",
    account_type: "personal",
    status: "active",
  });
let visitors = 0;
/** A guest, the same on both sides, who has said who they are unless a row says otherwise. */
export async function guest({ databases }: Bench, row: Row = {}): Promise<Guest> {
  const n = 500 + (visitors += 1);
  const one = {
    account: id("acc", n),
    token: `guest_${randomBytes(18).toString("hex")}`,
    email: `${mailbox}${n}@example.test`,
    name: `${called} ${n}`,
  };
  for (const side of sides) {
    await insert(databases.on(side, "auth"), "identity_guest_checkout_tokens", {
      token_id: id("gct", n),
      account_id: one.account,
      contact_email: one.email,
      contact_name: one.name,
      token_hash: digest(one.token),
      expires_at: ago(-day),
      ...row,
    });
    await read({ databases }, side, one.account);
    const opened = { accountId: one.account, name: "", accountType: "personal", displayName: "Guest" };
    await tell(databases.on(side, "identity"), "account", one.account, [["created", opened]]);
  }
  return one;
}
const nameless = { contact_email: null, contact_name: null } as const;

type More = Readonly<{ by?: CallerName; from?: Readonly<Record<string, string>>; method?: "GET" | "POST" }>;
/** What one of our servers asks for a guest, from an address of its own. */
function asks(bench: Bench, path: string, who: GuestOf | null, body: unknown = {}, more: More = {}) {
  const { by = "nobody", from = elsewhere(), method = "POST" } = more;
  const own = bench.fixture.callers[by].headers.cookie;
  return (side: Side): Ask => {
    const theirs = who && `${AUTH_GUEST_CHECKOUT_COOKIE_NAME}=${on(who, side).token}`;
    const cookie = [own, theirs].filter(Boolean).join("; ");
    const headers = { ...from, ...ours, ...(cookie ? { cookie } : {}) };
    return bench.at(path, by, { method, headers, ...(method === "POST" ? { body } : {}) });
  };
}
const reads = (bench: Bench, who: GuestOf | null, more: Omit<More, "method"> = {}) =>
  asks(bench, contact, who, undefined, { ...more, method: "GET" });
const says = (bench: Bench, who: GuestOf, { email, name }: Pick<Guest, "email" | "name">) =>
  asks(bench, contact, who, { email, displayName: name });

type Sent = Readonly<{ tokenId: string; payment: string; token: string; continuation: string }>;
let links = 0;
/** What a guest was given for a payment, and what their link holds. */
export async function sent({ databases }: Bench, who: Guest, row: Row = {}): Promise<Sent> {
  const n = (links += 1);
  const one = {
    tokenId: id("cmd", 8_000 + n),
    payment: `pay_claims_${n}`,
    token: `claim_${randomBytes(18).toString("hex")}`,
    continuation: `claim-continuation_${randomBytes(18).toString("hex")}`,
  };
  for (const side of sides)
    await insert(databases.on(side, "auth"), "identity_guest_checkout_claim_tokens", {
      token_id: one.tokenId,
      account_id: who.account,
      payment_id: one.payment,
      email: who.email,
      display_name: who.name,
      token_hash: digest(one.token),
      continuation_hash: digest(one.continuation),
      expires_at: ago(-hour / 6),
      created_at: ago(minute),
      ...row,
    });
  return one;
}
export const uses = (bench: Bench, who: GuestOf, { token, payment }: Sent, body: object = {}, more: More = {}) =>
  asks(bench, byToken, who, { token, paymentId: payment, ...body }, more);
export const follows = (bench: Bench, { continuation, payment }: Sent, body: object = {}, more: More = {}) =>
  asks(bench, byLink, null, { continuation, paymentId: payment, ...body }, more);

/** Whether what a guest was given is used up. */
async function became({ compare, databases }: Bench, name: string, { tokenId }: Sent, wanted: "used" | "open") {
  const sql = `SELECT CASE WHEN consumed_at IS NULL THEN 'open' ELSE 'used' END AS row
    FROM identity_guest_checkout_claim_tokens WHERE token_id = $1`;
  const { rows } = await databases.on("native", "auth").query<{ row: string }>(sql, [tokenId]);
  compare.note(name, rows[0]?.row === wanted ? null : `is ${rows[0]?.row}, not ${wanted}`);
}
type Made = readonly [people: number, owners: number];
/** How many people Identity has made for an address, and how often it has given the account of a guest. */
export async function gave({ compare, databases }: Bench, name: string, who: Guest, wanted: Made) {
  const sql = `SELECT concat_ws(',',
      count(*) FILTER (WHERE event_type = 'identity.user.created' AND payload->>'primaryEmail' = $1),
      count(*) FILTER (WHERE event_type = 'identity.membership.granted' AND payload->>'accountId' = $2
        AND payload->>'roleKey' = 'owner')) AS row
    FROM event_store_events`;
  const { rows } = await databases.on("native", "identity").query<{ row: string }>(sql, [who.email, who.account]);
  compare.note(name, rows[0]!.row === wanted.join() ? null : `made ${rows[0]!.row}, not ${wanted.join()}`);
}

type Claim = Readonly<{ door?: Door; isFirst?: boolean }>;
/** Somebody is signed in for the account of the guest, who is none from then on. */
export async function claims(
  bench: Bench,
  name: string,
  who: GuestOf,
  ask: (side: Side) => Ask,
  { door = "front", isFirst = false }: Claim = {},
) {
  const { compare } = bench;
  const answers = await given(bench, name, "session-started", ask, door);
  for (const side of sides) {
    const { text } = answers[side];
    const isTheirs = text.includes(`"account_id":"${on(who, side).account}"`);
    compare.note(name, isTheirs ? null : `is for another account on ${side}`);
    compare.note(name, text.includes(`"firstProof":true`) === isFirst ? null : `tells ${side} otherwise`);
  }
  for (const at of doors) await compare.same(`${name}, after it, ${at}`, 401, reads(bench, who), { door: at });
}

/** Somebody begins to check out. Auth reads of their account right away. */
async function begins(bench: Bench, name: string, door: Door, by: CallerName = "nobody") {
  const ask = bench.at(begin, by, { method: "POST", headers: elsewhere() });
  const answers = await bench.compare.same(name, 201, ask, { door, ...lettingIn });
  const begun = (side: Side) => {
    const { accountId, guestToken } = answers[side].json<{ accountId: string; guestToken: string }>();
    return { account: accountId, token: guestToken };
  };
  for (const side of sides) {
    const { account, token } = begun(side);
    bench.compare.note(name, /^guest_[0-9a-f]{36}$/u.test(token) ? null : `gives something else on ${side}`);
    await read(bench, side, account);
  }
  return begun;
}

/** From an empty cart to an account of one's own, each step at the other host than the one before it. */
export async function becomingSomebody(bench: Bench) {
  const { compare, databases } = bench;
  for (const by of ["owner", "agent", "checkout guest", "expired session"] as const)
    await begins(bench, `beginning as the ${by}`, "front", by);
  for (const [n, door] of doors.entries())
    for (const way of ["here", "by email"] as const) {
      const [other, name] = [doors[1 - n]!, `${way}, from the ${door}`];
      const who = await begins(bench, name, door);
      const email = `${mailbox}${way.slice(0, 2)}-${n}@example.test`;
      await compare.same(`${name}, nobody yet`, 200, reads(bench, who), { door: other });
      const said = says(bench, who, { email: ` ${email.toUpperCase()}`, name: `${called} ${way} ${n} ` });
      await compare.same(`${name}, saying who`, 200, said, { door: other });
      const shown = await compare.same(`${name}, who they are`, 200, reads(bench, who), { door });
      compare.note(name, shown.native.text.includes(email) ? null : "is somebody else");
      await compare.same(`${name}, the page`, 200, asks(bench, look, who, { paymentId: "pay_1" }), { door: other });
      const payment = `pay 1/${n}`;
      const asked = asks(bench, link, who, { paymentId: ` ${payment} `, origin: "https://shop.example.test/a?b#c" });
      const answers = await compare.same(`${name}, the link`, 200, asked, { door, ...lettingIn });
      const found = await Promise.all(
        sides.map(async (side): Promise<Sent> => {
          const { tokenId, token } = answers[side].json<{ tokenId: string; token: string }>();
          const sql = `SELECT message_json::jsonb->'templateData'->>'claimLink' AS leads
            FROM notification_outbox WHERE source_event_id = $1`;
          const { rows } = await databases.on(side, "auth").query<{ leads: string }>(sql, [tokenId]);
          const leads = new URL(rows[0]!.leads);
          const isRight = leads.origin === "https://shop.example.test" && leads.pathname.endsWith(`/pay%201%2F${n}`);
          compare.note(name, isRight ? null : `leads elsewhere on ${side}`);
          return { tokenId, token, payment, continuation: leads.searchParams.get("claimContinuation")! };
        }),
      );
      const from = elsewhere();
      const own = (side: Side) => found[sides.indexOf(side)]!;
      const followed = (side: Side) => follows(bench, own(side), {}, { from })(side);
      const used = (side: Side) => uses(bench, who, own(side), {}, { from })(side);
      await claims(bench, name, who, way === "here" ? used : followed, { door: other });
      await refused(bench, `${name}, the link again`, 401, noLink, followed, door);
    }
}

/** Who a guest is, which they say once. */
export async function sayingWho(bench: Bench) {
  const { compare } = bench;
  for (const door of doors) {
    const who = await guest(bench, nameless);
    const name = `saying it, ${door}`;
    await compare.same(name, 200, says(bench, who, who), { door });
    for (const [how, change, status] of [
      ["again", {}, 200],
      ["written otherwise", { email: `\u00a0${who.email.toUpperCase()} `, name: ` ${who.name}` }, 200],
      ["with another name", { name: called }, 409],
      ["with another address", { email: `other-${who.email}` }, 409],
    ] as const) {
      const ask = says(bench, who, { ...who, ...change });
      if (status === 200) await compare.same(`${name}, ${how}`, status, ask, { door });
      else await refused(bench, `${name}, ${how}`, status, locked, ask, door);
    }
    // Those were five of this step.
    for (const at of doors) await refused(bench, `${name}, a sixth, ${at}`, 429, steps, says(bench, who, who), at);
    await compare.same(`${name}, read`, 200, reads(bench, who), { door });
  }
  for (const [name, body, status, words] of [
    ["nothing", {}, 400, unnamed],
    ["a list", [], 400, unnamed],
    ["a text", '"x"', 400, unnamed],
    ["a number", "7", 400, unnamed],
    ["no name", { email: "claims-x@example.test" }, 400, unnamed],
    ["no address", { displayName: called }, 400, unnamed],
    ["blanks", { email: " ", displayName: "\u3000" }, 400, unnamed],
    ["no JSON", "{", 500, failed],
    ["an empty body", "", 500, failed],
    ["null", "null", 500, failed],
    ["what no table holds", { email: "claims-y@example.test", displayName: "a\u0000" }, 500, failed],
  ] as const) {
    const who = await guest(bench, nameless);
    await refused(bench, `${name} is said`, status, words, asks(bench, contact, who, body));
    await compare.same(`${name} is said, and then the rest`, 200, says(bench, who, who));
  }
  const odd = await guest(bench, nameless);
  await compare.same("numbers are said", 200, asks(bench, contact, odd, { email: 7, displayName: 8 }));
  const half = await guest(bench, { contact_name: null });
  await compare.same("half of it, read", 200, reads(bench, half));
  await refused(bench, "half of it", 409, locked, says(bench, half, half));

  // Whoever has an account by the address signs in. The guest may name another one.
  const { email } = await person(bench, plain);
  const who = await guest(bench, nameless);
  for (const door of doors)
    await refused(bench, `of somebody, ${door}`, 409, signInFirst, says(bench, who, { ...who, email }), door);
  await compare.same("of nobody after it", 200, says(bench, who, who));
}

/** Whoever is no guest, or one no longer, and what is counted before that. */
export async function noGuests(bench: Bench) {
  const { compare, databases } = bench;
  const who = await guest(bench);
  const gone = [
    ["run out", await guest(bench, { expires_at: ago(minute) })],
    ["over", await guest(bench, { revoked_at: ago(minute) })],
    ["nobody's", { ...who, token: `guest_${"0".repeat(36)}` }],
  ] as const;
  const ended = { by: "expired session" } as const;
  for (const [path, words] of [
    [contact, unknown],
    [look, unknown],
    [link, noGuest],
    [byToken, noGuest],
    [byPasskey, noGuest],
  ] as const) {
    await refused(bench, `${path} by nobody`, 401, words, asks(bench, path, null));
    await refused(bench, `${path} by an ended sign-in`, 401, words, asks(bench, path, null, {}, ended));
    for (const [name, one] of gone) await refused(bench, `${path} by one ${name}`, 401, words, asks(bench, path, one));
    // Whoever is somebody is no guest, whatever else comes along.
    for (const by of ["owner", "agent"] as const)
      for (const one of [null, who]) {
        const name = `${path} by the ${by}${one ? " with a guest's cookie" : ""}`;
        await refused(bench, name, 401, noGuest, asks(bench, path, one, {}, { by }));
      }
  }
  await compare.same("a read by nobody", 401, reads(bench, null));
  await compare.same("a read by the owner", 401, reads(bench, who, { by: "owner" }));
  for (const [name, one] of gone) await compare.same(`a read by one ${name}`, 401, reads(bench, one));
  // The body is looked at before who it is, but not where a guest says who they are.
  for (const path of [link, byToken, byPasskey, byLink])
    for (const body of ["{", ""])
      await refused(bench, `${body || "nothing"} to ${path}`, 500, failed, asks(bench, path, null, body));
  await refused(bench, "no JSON by nobody", 401, unknown, asks(bench, contact, null, "{"));
  const large = asks(bench, byToken, who, { token: "x".repeat(65_536) });
  await compare.alone("too much is sent", "native", large("native"), "front", 413);

  // Thirty in five minutes begin at one place, and twenty in an hour go on from one.
  const from = { "x-forwarded-for": "2001:db8:5e::1" };
  const count = async (name: string, attempts: number) => {
    const sql = "UPDATE auth_attempt_counts SET attempts = $2 WHERE limit_key LIKE $1 || ':%'";
    for (const side of sides) await databases.on(side, "auth").query(sql, [`auth.guest-checkout.${name}`, attempts]);
  };
  const starting = bench.at(begin, "nobody", { method: "POST", headers: from });
  for (let n = 0; n < 30; n += 1)
    await compare.same(`beginning ${n} at one place`, 201, starting, { door: doors[n % 2], ...lettingIn });
  for (const door of doors) await refused(bench, `one more, ${door}`, 429, surface("start.ip"), starting, door);
  for (let n = 0; n < 20; n += 1)
    await refused(bench, `step ${n} at one place`, 401, noGuest, asks(bench, link, null, {}, { from }), doors[n % 2]);
  for (const path of [contact, look, link, byToken, byLink, byPasskey])
    await refused(bench, `one more of ${path}`, 429, surface("claim.ip"), asks(bench, path, who, {}, { from }));
  // What a page reads is counted for itself.
  await compare.same("a read there", 200, reads(bench, who, { from }));
  await count("contact-read.session", 59);
  await compare.same("the last read of a guest", 200, reads(bench, who));
  const ofOne = surface("contact-read.session");
  for (const door of doors) await refused(bench, `one more read, ${door}`, 429, ofOne, reads(bench, who), door);
  const another = await guest(bench);
  await compare.same("a read there by another", 200, reads(bench, another, { from }));
  await count("contact-read.ip", 299);
  await compare.same("the last read there", 200, reads(bench, another, { from }));
  const there = surface("contact-read.ip");
  for (const door of doors)
    await refused(bench, `one more there, ${door}`, 429, there, reads(bench, another, { from }), door);
}

/** A checkout that has just written something reads after it. */
export async function readingBehind(bench: Bench) {
  const who = await guest(bench);
  const after = (sources: Readonly<Record<string, number>>) => {
    const { headers } = fresh.after(bench, contact, sources, "nobody");
    const ask = reads(bench, who);
    return (side: Side) => ({ ...ask(side), headers: { ...headers, ...ask(side).headers } });
  };
  await bench.compare.same("behind what Auth does not follow", 200, after({ catalog: 99 }));
  await bench.compare.same("behind what is not there yet", 503, after({ identity: 1_000_000 }));
}

/** What a page shows, and the link that is sent. */
export async function askingForALink(bench: Bench) {
  const { compare } = bench;
  for (const [name, row] of [
    ["somebody", {}],
    ["nobody yet", nameless],
    ["half of somebody", { contact_name: null }],
  ] as const) {
    const who = await guest(bench, row);
    for (const [n, body] of [{ paymentId: " pay_1 " }, "{", "", { paymentId: 7 }].entries())
      await compare.same(`the page of ${name}, ${n}`, 200, asks(bench, look, who, body), { door: doors[n % 2] });
    await refused(bench, `the page of ${name}, null`, 500, failed, asks(bench, look, who, "null"));
    await refused(bench, `the page of ${name}, once more`, 429, steps, asks(bench, look, who));
    if (name !== "somebody") await refused(bench, `a link for ${name}`, 400, unnamed, asks(bench, link, who));
  }
  for (const [n, [name, body]] of (
    [
      ["nothing", {}],
      ["a list", []],
      ["a site", { paymentId: "pay_1", origin: " https://shop.example.test:8443/x " }],
      ["a site without TLS", { paymentId: "pay_1", origin: "http://localhost:5173" }],
      ["no site", { paymentId: "pay_1", origin: "javascript:alert(1)" }],
      ["half a site", { paymentId: "pay_1", origin: "shop.example.test" }],
      ["a number", { paymentId: 7, origin: 7 }],
      ["a way out", { paymentId: "../../x?y=1#z", origin: null }],
      ["two dots", { paymentId: "..", origin: "" }],
      ["other letters", { paymentId: "\u00e9 \u{1f0cf}'()*" }],
    ] as const
  ).entries()) {
    const ask = asks(bench, link, await guest(bench), body);
    await compare.same(`a link for ${name}`, 200, ask, { door: doors[n % 2], ...lettingIn });
  }
  await refused(bench, "a link for null", 500, failed, asks(bench, link, await guest(bench), "null"));
  // Each is worth something until it is used.
  const often = await guest(bench);
  for (let n = 0; n < 5; n += 1)
    await compare.same(`link ${n} of a guest`, 200, asks(bench, link, often), { door: doors[n % 2], ...lettingIn });
  await refused(bench, "one more link of a guest", 429, steps, asks(bench, link, often));
}

/** With what the page was given that the guest is on. */
export async function claimingHere(bench: Bench) {
  const { databases } = bench;
  for (const [name, body, door] of [
    ["with a name", { displayName: `  ${called} Here\u00a0` }, "front"],
    ["with a name, behind", { displayName: `${called} There` }, "back"],
    ["without a name", {}, "front"],
    ["with a blank name", { displayName: " " }, "front"],
    ["with a number for a name", { displayName: 7 }, "back"],
    ["with a mark in the name", { displayName: `${called}\u0007` }, "front"],
  ] as const) {
    const who = await guest(bench);
    const [one, other] = [await sent(bench, who), await sent(bench, who)];
    const ask = uses(bench, who, one, { paymentId: ` ${one.payment} `, ...body });
    await claims(bench, name, who, ask, { door });
    await became(bench, name, one, "used");
    await became(bench, name, other, "open");
    await gave(bench, name, who, [1, 1]);
  }

  const [who, other] = [await guest(bench), await guest(bench)];
  const [own, theirs] = [await sent(bench, who), await sent(bench, other)];
  for (const [name, ask] of [
    ["what another guest was given", uses(bench, who, theirs)],
    ["what is for another payment", uses(bench, who, own, { paymentId: theirs.payment })],
    ["what is for the link", uses(bench, who, own, { token: own.continuation })],
    ["nothing", asks(bench, byToken, who)],
  ] as const)
    await refused(bench, name, 401, noLink, ask);
  for (const one of [own, theirs]) await became(bench, "what was refused", one, "open");
  await claims(bench, "what was refused, put right", who, uses(bench, who, own));
  for (const [name, row] of [
    ["one that ran out", { expires_at: ago(minute) }],
    ["one that was used", { consumed_at: ago(minute) }],
    ["one for another address", { email: "claims-other@example.test" }],
  ] as const) {
    const who = await guest(bench);
    const one = await sent(bench, who, row);
    for (const door of doors) await refused(bench, `${name}, ${door}`, 401, noLink, uses(bench, who, one), door);
    await gave(bench, name, who, [0, 0]);
  }
  const unsaid = await guest(bench, nameless);
  await refused(bench, "before it is said who", 400, unnamed, uses(bench, unsaid, await sent(bench, unsaid)));

  // Only the link that is sent there lets somebody in who has an account by the address.
  const { email, user } = await person(bench, plain);
  const late = await guest(bench, { contact_email: email });
  const waits = await sent(bench, late, { email });
  for (const door of doors)
    await refused(bench, `of somebody by now, ${door}`, 409, signInFirst, uses(bench, late, waits), door);
  await became(bench, "of somebody by now", waits, "open");
  const often = await guest(bench);
  for (let n = 0; n < 5; n += 1) await refused(bench, `try ${n}`, 401, noLink, uses(bench, often, own), doors[n % 2]);
  await refused(bench, "one more try", 429, steps, uses(bench, often, await sent(bench, often)));

  // Somebody comes by the address after it was looked at the first time.
  const taken = await guest(bench);
  const between = await sent(bench, taken);
  const table = "identity_guest_checkout_claim_tokens";
  const row = `'${taken.email}', '${user}', '${id("ctm", 9_999)}', true`;
  for (const side of sides)
    await databases.on(side, "auth").query(`
      CREATE FUNCTION parity_between() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        INSERT INTO auth_identity_user_emails (email, user_id, contact_method_id, is_verified) VALUES (${row});
        RETURN NULL;
      END $$;
      CREATE TRIGGER parity_between AFTER UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION parity_between()`);
  await refused(bench, "of somebody a moment ago", 409, signInFirst, uses(bench, taken, between));
  const undo = `DROP TRIGGER parity_between ON ${table}; DROP FUNCTION parity_between()`;
  for (const side of sides) await databases.on(side, "auth").query(undo);
  await became(bench, "of somebody a moment ago", between, "used");
  await gave(bench, "of somebody a moment ago", taken, [0, 0]);
}

/** With the link that was sent, which shows whose the address is. */
export async function claimingByLink(bench: Bench) {
  const { compare } = bench;
  for (const [name, row, more, door] of [
    ["nobody in this browser", {}, {}, "front"],
    ["nobody in this browser, behind", {}, {}, "back"],
    ["the owner", {}, { by: "owner" }, "front"],
    ["an agent", {}, { by: "agent" }, "back"],
    ["another guest", {}, { by: "checkout guest" }, "front"],
    ["somebody who gave no name", { display_name: null }, {}, "front"],
  ] as const satisfies readonly (readonly [string, Row, More, Door])[]) {
    const title = `followed by ${name}`;
    const who = await guest(bench);
    const one = await sent(bench, who, row);
    const ask = follows(bench, one, { continuation: ` ${one.continuation} `, paymentId: ` ${one.payment}` }, more);
    await claims(bench, title, who, ask, { door });
    await gave(bench, title, who, [1, 1]);
    for (const at of doors) await refused(bench, `${title}, again, ${at}`, 401, noLink, follows(bench, one), at);
  }

  // Whoever has the address already has this account too from then on.
  for (const [name, how, isFirst, wanted] of [
    ["somebody there", { ...plain, others: 1, agents: 1, passkeys: 1, linked: true }, false, []],
    ["somebody whose address is new", { number: true, others: 1 }, false, [confirmed]],
    ["somebody who has shown nothing yet", unproven, true, [noPasskeys, confirmed]],
    [
      "somebody whom an operator vouched for",
      { ...unproven, address: true, saidBy: "an operator" },
      true,
      [noPasskeys],
    ],
  ] as const)
    for (const door of doors) {
      const title = `${name}, ${door}`;
      const { email, password, user } = await person(bench, how);
      const who = await guest(bench, { contact_email: email });
      const one = await sent(bench, who, { email });
      await claims(bench, title, who, follows(bench, one), { door, isFirst });
      await recorded(bench, title, user, wanted);
      const { native, typescript } = await compare.ask(post(bench, "/password-sign-in", { email, password }));
      const isRight = [native, typescript].every(({ status }) => status === (isFirst ? 403 : 200));
      compare.note(`${title}, the password`, isRight ? null : `is ${typescript.status} and ${native.status}`);
    }
  for (const status of ["suspended", "closed"]) {
    const name = `of somebody ${status}`;
    const { email, user } = await person(bench, { ...plain, status });
    const who = await guest(bench, { contact_email: email });
    const one = await sent(bench, who, { email });
    await refused(bench, name, 403, unavailable, follows(bench, one));
    await became(bench, name, one, "used");
    await recorded(bench, name, user, []);
    await compare.same(`${name}, the guest`, 200, reads(bench, who));
  }

  const who = await guest(bench);
  const one = await sent(bench, who);
  for (const [name, ask] of [
    ["another payment", follows(bench, one, { paymentId: "pay_other" })],
    ["what the page was given", follows(bench, one, { continuation: one.token })],
    ["nothing", asks(bench, byLink, null)],
    ["one that ran out", follows(bench, await sent(bench, who, { expires_at: ago(minute) }))],
    ["one without a link", follows(bench, await sent(bench, who, { continuation_hash: null }))],
  ] as const)
    for (const door of doors) await refused(bench, `${name} is followed, ${door}`, 401, noLink, ask, door);
  await refused(bench, "null is followed", 500, failed, asks(bench, byLink, null, "null"));
  await became(bench, "what was not followed", one, "open");
  await claims(bench, "followed after all that", who, follows(bench, one));
  // Five times in an hour, wherever from.
  for (let n = 0; n < 4; n += 1) await refused(bench, `again ${n}`, 401, noLink, follows(bench, one), doors[n % 2]);
  for (const door of doors) await refused(bench, `one more, ${door}`, 429, steps, follows(bench, one), door);
}

let turn = 0;
/** What a browser is to sign that makes a passkey. */
async function asked(bench: Bench, name: string, email?: string, purpose = "passkey-register"): Promise<AskedOf> {
  const door = doors[(turn += 1) % 2];
  const body = post(bench, "/passkeys/challenge", { purpose, email });
  return of(await bench.compare.same(`asking for ${name}`, 200, body, { door, told }));
}
/** None of it may be logged. */
const keys: string[] = [];
type Browser = Readonly<{ body?: object; making?: Making; isRsa?: boolean }>;
function makes(bench: Bench, who: GuestOf, asked: AskedOf, { body, making, isRsa = false }: Browser = {}) {
  const passkey = newPasskey(isRsa);
  keys.push(passkey.external, passkey.key);
  const from = elsewhere();
  return (side: Side) => {
    const { challengeId, challenge } = asked(side);
    const webauthnResponse = born(passkey, challenge, making);
    const whole = { challengeId, challenge, externalCredentialId: passkey.external, webauthnResponse, ...body };
    return asks(bench, byPasskey, who, whole, { from })(side);
  };
}

/** With a passkey that the browser made for the address of the guest. */
export async function claimingByPasskey(bench: Bench) {
  const { compare, databases } = bench;
  for (const [name, more, door] of [
    ["a passkey", {}, "front"],
    ["a passkey, behind", {}, "back"],
    ["one with RSA", { isRsa: true }, "front"],
    ["one with a name and a label", { body: { displayName: ` ${called} Key`, label: "Parity key" } }, "front"],
    ["one with numbers", { body: { displayName: 7, label: 7, externalCredentialId: 7 } }, "back"],
    ["one for a user they name", { body: { userId: id("usr", 1), accountId: id("acc", 1) } }, "front"],
  ] as const satisfies readonly (readonly [string, Browser, Door])[]) {
    const who = await guest(bench);
    const ask = makes(bench, who, await asked(bench, name, ` ${who.email.toUpperCase()}`), more);
    await claims(bench, name, who, ask, { door });
    await gave(bench, name, who, [1, 1]);
  }

  const who = await guest(bench);
  const off = await asked(bench, "another site", who.email);
  const elsewhereMade = { making: { client: { origin: "http://elsewhere.example.test" } } };
  for (const [n, [name, asking, more]] of (
    [
      ["one for no address", await asked(bench, "no address"), {}],
      ["one for another address", await asked(bench, "another address", "claims-other@example.test"), {}],
      ["one to sign in", await asked(bench, "a sign-in", who.email, "passkey-sign-in"), {}],
      ["one from another site", off, elsewhereMade],
      ["one from another site, put right", off, {}],
    ] as const satisfies readonly (readonly [string, AskedOf, Browser])[]
  ).entries())
    await refused(bench, name, 401, over, makes(bench, who, asking, more), doors[n % 2]);
  await gave(bench, "what was not made for it", who, [0, 0]);
  await refused(bench, "one more of it", 429, steps, asks(bench, byPasskey, who));

  const one = await guest(bench);
  for (const body of [{}, [], { challengeId: 7, challenge: 7 }])
    await refused(bench, "nothing that was asked for", 401, over, asks(bench, byPasskey, one, body));
  await refused(bench, "null for a passkey", 500, failed, asks(bench, byPasskey, one, "null"));
  await claims(bench, "a passkey after that", one, makes(bench, one, await asked(bench, "after that", one.email)));

  // Somebody had the address when it was asked for.
  const had = await guest(bench);
  const asking = await asked(bench, "somebody's", had.email);
  const belongs = "UPDATE identity_auth_challenges SET user_id = $2 WHERE challenge_id = $1";
  for (const side of sides) await databases.on(side, "auth").query(belongs, [asking(side).challengeId, id("usr", 1)]);
  const other = "Passkey challenge does not match this email.";
  await refused(bench, "one for somebody", 401, other, makes(bench, had, asking));
  await gave(bench, "one for somebody", had, [1, 0]);
  await compare.same("one for somebody, still a guest", 200, reads(bench, had));

  const { email } = await person(bench, plain);
  const late = await guest(bench, { contact_email: email });
  const theirs = makes(bench, late, await asked(bench, "somebody there", email));
  await refused(bench, "one of somebody by now", 409, signInFirst, theirs);
  const unsaid = await guest(bench, nameless);
  await refused(bench, "one before it is said who", 400, unnamed, asks(bench, byPasskey, unsaid));
}

const tokens = "identity_guest_checkout_tokens";
const claimTokens = "identity_guest_checkout_claim_tokens";
const usedUp = updating(claimTokens, "NEW.consumed_at IS NOT NULL");
const ending = updating(tokens, "NEW.revoked_at IS NOT NULL");
const ended: Caught = {
  ...ending,
  kind: "CONSTRAINT",
  on: `AFTER UPDATE ON ${tokens} DEFERRABLE INITIALLY DEFERRED`,
};
const opened = identityEvent("account.created");
const created = identityEvent("user.created");
const granted = identityEvent("membership.granted");
const verified = identityEvent(`user.${confirmed}`);
/** The host dies before what fails on the other side. */
const before = (what: string, context: Loss[1], caught: Caught): Loss => [
  `before ${what}`,
  context,
  caught,
  false,
  caught,
];

/** The host dies at each step, and another link goes on from there. */
export async function lostClaims(bench: Bench) {
  const { compare } = bench;
  const beginnings: readonly Loss[] = [
    before("the account of a guest is there", "identity", opened),
    before("their token is kept", "auth", keeping(tokens)),
    ["before they are told of it", "auth", committing(keeping(tokens)), true, null],
  ];
  for (const [n, loss] of beginnings.entries()) {
    const headers = elsewhere();
    await loseEach(bench, loss, () => bench.at(begin, "nobody", { method: "POST", headers }));
    await begins(bench, `${loss[0]}, again`, doors[n % 2]!);
  }
  const unsaid = await guest(bench, nameless);
  const bound = before("it is kept who a guest is", "auth", updating(tokens, "NEW.contact_email IS NOT NULL"));
  await lose(bench, bound, says(bench, unsaid, unsaid)("native"));
  await compare.same(`${bound[0]}, again`, 200, says(bench, unsaid, unsaid));
  for (const loss of [
    before("a claim is kept", "auth", keeping(claimTokens)),
    before("the email with it is kept", "auth", keeping("notification_outbox")),
  ]) {
    const who = await guest(bench);
    await lose(bench, loss, asks(bench, link, who)("native"));
    await compare.same(`${loss[0]}, again`, 200, asks(bench, link, who), lettingIn);
  }

  const last: Loss = ["before the answer to a claim", "auth", ended, true, null];
  const here: readonly (readonly [Loss, Made])[] = [
    [before("it is used up", "auth", usedUp), [0, 0]],
    [before("they are made", "identity", created), [0, 0]],
    [before("the account is theirs", "identity", granted), [1, 0]],
    [before("they are signed in for it", "auth", inserted), [1, 1]],
    [before("the guest is none", "auth", ending), [1, 1]],
    [last, [1, 1]],
  ];
  const address: readonly [Loss, Made] = [before("their address counts", "identity", verified), [1, 0]];
  for (const way of ["here", "by email"] as const)
    for (const [loss, left] of way === "here" ? here : [...here, address]) {
      const [title, ...rest] = loss;
      const name = `${title}, ${way}`;
      const who = await guest(bench);
      const use = (one: Sent) => (way === "here" ? uses(bench, who, one) : follows(bench, one));
      const one = await sent(bench, who);
      await lose(bench, [name, ...rest], use(one)("native"));
      await gave(bench, name, who, left);
      const isOpen = loss[2] === usedUp;
      await became(bench, name, one, isOpen ? "open" : "used");
      if (isOpen) {
        await claims(bench, `${name}, again`, who, use(one));
        continue;
      }
      const next = use(await sent(bench, who));
      if (loss === last && way === "here") {
        await refused(bench, `${name}, the next one`, 401, noGuest, next);
        continue;
      }
      await refused(bench, `${name}, again`, 401, noLink, use(one));
      // Auth has not read of whoever was made, so the next one makes them once more.
      await claims(bench, `${name}, the next one`, who, next);
      await gave(bench, `${name}, the next one`, who, [left[0] + 1, left[1] + 1]);
    }
  for (const loss of [
    before("Identity knows of the passkey of a guest", "identity", identityEvent("user.passkey-registered")),
    before("the passkey of a guest is stored", "auth", keeping("identity_passkey_credentials")),
  ]) {
    const [name] = loss;
    const who = await guest(bench);
    const ask = makes(bench, who, await asked(bench, name, who.email));
    await loseEach(bench, loss, ask);
    await gave(bench, name, who, [1, 0]);
    await refused(bench, `${name}, again`, 401, over, ask);
    const next = makes(bench, who, await asked(bench, `${name}, the next one`, who.email));
    await claims(bench, `${name}, the next one`, who, next);
  }
}

/** What both stored of all that, and that none of it is in what the native host tells others. */
export async function storedClaims({ compare, databases, hosts }: Bench) {
  const kept = `SELECT to_jsonb(row)::text AS row FROM ${claimTokens} row ORDER BY created_at, token_id`;
  const secret = "claim-continuation_[0-9a-f]{36}";
  const mail = `SELECT regexp_replace(
        regexp_replace((to_jsonb(row) - 'outbox_id' - 'delivery_id')::text, '${secret}', 'a token', 'g'),
        '(correlationId[^0-9a-f]+)' || correlation_id, '\\1its own'
      ) || ' ' || (delivery_id LIKE '%' || source_event_id || '%') AS row
    FROM notification_outbox row WHERE projection_name = 'auth-guest-checkout-claim-link-notification-intent'
    ORDER BY outbox_id`;
  for (const [name, sql, least] of [
    ["claims", kept, 50],
    ["emails about claims", mail, 15],
  ] as const) {
    const rows = await compare.rows(name, (side) => databases.on(side, "auth"), sql);
    compare.note(name, rows >= least ? null : `are ${rows}`);
  }
  const accounts = await Promise.all(
    sides.map(async (side) => {
      const sql = `SELECT string_agg(quote_literal(account_id), ',') AS all FROM ${tokens}`;
      return (await databases.on(side, "auth").query<{ all: string }>(sql)).rows[0]!.all;
    }),
  );
  const events = `SELECT (to_jsonb(row) - 'event_id' - 'span_id' - 'parent_span_id')::text AS row
    FROM event_store_events row
    WHERE payload->>'accountId' IN (${accounts.join()})
      OR stream_id IN (SELECT stream_id FROM event_store_events
        WHERE event_type = 'identity.user.created' AND payload->>'primaryEmail' LIKE '${mailbox}%')
    ORDER BY global_position`;
  const rows = await compare.rows("what became of guests", (side) => databases.on(side, "identity"), events);
  compare.note("what became of guests", rows > 100 ? null : `are ${rows}`);
  const personal = [mailbox, called, "claim_", "claim-continuation", "claimContinuation", "Save your", "pay_claims"];
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...keys, ...personal])
      compare.note(name, text.includes(secret) ? "hold something of a guest" : null);
}

/** Many at once, half of them at either host. */
export async function rushOfClaims(bench: Bench) {
  const { compare } = bench;
  const well = (answers: readonly Answer[]) => answers.filter(({ status }) => status < 300).length;
  const many = (count: number, ask: (n: number) => Ask) => Array.from({ length: count }, (_, n) => ask(n));
  const unsaid = await guest(bench, nameless);
  const saying = many(8, (n) => says(bench, unsaid, { ...unsaid, name: `${called} ${n}` })("native"));
  const said = well(await atOnce(bench, "many who say who a guest is", [200, 409, 429], saying));
  compare.note("many who say who a guest is", said === 1 ? null : `are ${said}`);
  for (const way of ["here", "by email"] as const) {
    const name = `one claim many times, ${way}`;
    const who = await guest(bench);
    const one = await sent(bench, who);
    const claiming = many(8, () => (way === "here" ? uses(bench, who, one) : follows(bench, one))("native"));
    const won = well(await atOnce(bench, name, [200, 401, 429], claiming));
    compare.note(name, won === 1 ? null : `lets in ${won}`);
    await gave(bench, name, who, [1, 1]);
  }
  const headers = elsewhere();
  const starting = many(40, () => bench.at(begin, "nobody", { method: "POST", headers }));
  const begun = well(await atOnce(bench, "many who begin", [201, 429], starting));
  compare.note("many who begin", begun === 30 ? null : `are ${begun}`);
}
