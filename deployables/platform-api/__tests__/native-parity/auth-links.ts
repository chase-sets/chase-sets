import { createHash, randomBytes } from "node:crypto";
import {
  confirmed,
  confirmFor,
  identityEvent,
  letIn,
  lose,
  made,
  noPasskeys,
  person,
  proofs,
  recorded,
  sent as sentCode,
  unproven,
  updating,
  use as useCode,
  type Loss,
} from "./auth-codes";
import { current } from "./auth-reads";
import { committing, elsewhere, given, inserted, keeping, post, refused, session } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Answer, Door } from "./compare";
import { sides, type Side } from "./databases";
import { ago, day, hour, minute } from "./times";

const path = "/magic-link/consume";
const doors = ["front", "back"] as const satisfies readonly Door[];
const wrong = "Magic link is invalid or has expired.";
const unavailable = `"code":"user_unavailable"`;
const uninvited = `"code":"registration_admission_required"`;
const byLink = `"surface":"auth.magic-link.consume.token"`;
const byPlace = `"surface":"auth.magic-link.consume.ip"`;
const failed = `"error"`;
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
const plain = { address: true } as const;

type Sent = Readonly<{ tokenId: string; token: string }>;
let sentSoFar = 0;
/** A link as it was sent to an address. */
export async function sent(
  { databases }: Bench,
  email: string,
  row: Readonly<Record<string, unknown>> = {},
): Promise<Sent> {
  const one = { tokenId: id("cmd", 7_000 + (sentSoFar += 1)), token: `magic_${randomBytes(18).toString("hex")}` };
  const [created_at, expires_at] = [ago(minute), ago(-hour / 6)];
  for (const side of sides)
    await insert(databases.on(side, "auth"), "identity_magic_link_tokens", {
      token_id: one.tokenId,
      user_id: null,
      email,
      token_hash: digest(one.token),
      delivery_token: one.token,
      expires_at,
      created_at,
      ...row,
    });
  return one;
}
export const use = (
  bench: Bench,
  { token }: Pick<Sent, "token">,
  more: object = {},
  headers = elsewhere(),
  by?: CallerName,
) => post(bench, path, { token, ...more }, by, headers);
const useNew = async (bench: Bench, { email }: Readonly<{ email: string }>, more: object = {}) =>
  use(bench, await sent(bench, email), more);

/** Whether a link is used up. */
export async function became({ compare, databases }: Bench, name: string, { tokenId }: Sent, wanted: "used" | "open") {
  const sql = `SELECT CASE WHEN consumed_at IS NULL THEN 'open' ELSE 'used' END AS row
    FROM identity_magic_link_tokens WHERE token_id = $1`;
  const { rows } = await databases.on("native", "auth").query<{ row: string }>(sql, [tokenId]);
  compare.note(name, rows[0]?.row === wanted ? null : `is ${rows[0]?.row}, not ${wanted}`);
}

export async function usingALink(bench: Bench) {
  const { compare, databases } = bench;
  for (const door of doors) {
    const who = await person(bench, { ...plain, others: 1, agents: 1, passkeys: 1, linked: true });
    const link = await sent(bench, who.email);
    await letIn(bench, `a link, ${door}`, use(bench, link), false, door);
    await became(bench, `a link, ${door}`, link, "used");
    for (const at of doors) await refused(bench, `a link again, ${door}, ${at}`, 401, wrong, use(bench, link), at);
    await recorded(bench, `a link, ${door}`, who.user, []);
    // Nothing of theirs ends.
    const other = { headers: who.others[0]! };
    await compare.same(`a link, ${door}, others`, 200, bench.at(current, "nobody", other));
  }
  // It is for whoever had the address when it was sent.
  const [had, has] = [await person(bench, plain), await person(bench, plain)];
  await letIn(bench, "a link to somebody", use(bench, await sent(bench, had.email, { user_id: had.user })));
  const moved = await sent(bench, has.email, { user_id: had.user });
  await letIn(bench, "a link to somebody who has another address now", use(bench, moved));
  await recorded(bench, "a link to somebody who has another address now", had.user, []);
  for (const by of ["owner", "agent", "checkout guest", "expired session"] as const) {
    const link = await sent(bench, (await person(bench, plain)).email);
    await letIn(bench, `a link used by the ${by}`, use(bench, link, {}, elsewhere(), by));
  }
  const named = await person(bench, plain);
  await letIn(bench, "for their account", await useNew(bench, named, { accountId: accounts.owner }));
  await letIn(bench, "for an account that is a number", await useNew(bench, named, { accountId: 7 }));
  await refused(
    bench,
    "for another account",
    500,
    failed,
    await useNew(bench, named, { accountId: accounts.stranger }),
  );
  const unnamed = await useNew(bench, named, { accountId: "" });
  await given(bench, "for an account without a name", "account-selection-required", unnamed);

  // A link that was asked for at one host is used at the other.
  for (const [n, door] of doors.entries()) {
    const { email } = await person(bench, plain);
    const asked = await compare.same(`asking, ${door}`, 200, post(bench, "/magic-link/request", { email }), { door });
    const found = await Promise.all(
      sides.map(async (side) => {
        const { tokenId } = asked[side].json<{ tokenId: string }>();
        const sql = "SELECT delivery_token FROM identity_magic_link_tokens WHERE token_id = $1";
        const { rows } = await databases.on(side, "auth").query<{ delivery_token: string }>(sql, [tokenId]);
        return { token: rows[0]!.delivery_token };
      }),
    );
    const from = elsewhere();
    const own = (side: Side) => use(bench, found[sides.indexOf(side)]!, {}, from);
    await session(bench, `one asked for at the ${door}`, own, accounts.owner, doors[1 - n]!);
  }

  // Identity is told that the address is theirs once.
  for (const door of doors) {
    const who = await person(bench, { number: true, others: 1 });
    await letIn(bench, `whose address is new, ${door}`, await useNew(bench, who), false, door);
    await recorded(bench, `whose address is new, ${door}`, who.user, [confirmed]);
    await letIn(bench, `whose address is new, ${door}, again`, await useNew(bench, who), false, door);
    await recorded(bench, `whose address is new, ${door}, again`, who.user, [confirmed]);
  }
}

export async function refusedLinks(bench: Bench) {
  const { compare, databases } = bench;
  for (const [name, body] of [
    ["nothing", {}],
    ["a list", []],
    ["a text", '"x"'],
    ["a number", { token: 7 }],
    ["one nobody was sent", { token: "magic_0" }],
  ] as const)
    await refused(bench, `${name} for a link`, 401, wrong, post(bench, path, body));
  for (const [name, body] of [
    ["no JSON", "{"],
    ["an empty body", ""],
    ["null", "null"],
  ] as const)
    await refused(bench, `${name} for a link`, 500, failed, post(bench, path, body));
  const written = await sent(bench, (await person(bench, plain)).email);
  for (const token of [` ${written.token}`, written.token.toUpperCase()])
    await refused(bench, "one that is written otherwise", 401, wrong, use(bench, { token }));
  await became(bench, "one that is written otherwise", written, "open");
  await letIn(bench, "and then the right one", use(bench, written));
  for (const [name, row] of [
    ["one that is over", { expires_at: ago(minute) }],
    ["one that was used", { consumed_at: ago(minute) }],
  ] as const) {
    const link = await sent(bench, (await person(bench, plain)).email, row);
    for (const door of doors) await refused(bench, `${name}, ${door}`, 401, wrong, use(bench, link), door);
  }
  // Nothing makes one that holds the details of a registration. The native host leaves it to the TypeScript.
  const pending = await sent(bench, (await person(bench, plain)).email, { pending_registration: "{}" });
  const later = await compare.alone("one with a registration", "native", use(bench, pending), "front", 503);
  compare.note("one with a registration", later.text.includes("Try again in a few seconds.") ? null : "says otherwise");
  await became(bench, "one with a registration", pending, "open");
  for (const side of sides)
    await databases
      .on(side, "auth")
      .query("DELETE FROM identity_magic_link_tokens WHERE token_id = $1", [pending.tokenId]);

  // Five tries are the last of a link, and ten those of a place.
  const often = await sent(bench, (await person(bench, plain)).email);
  await letIn(bench, "the first of many", use(bench, often));
  for (let n = 1; n < 5; n += 1) await refused(bench, `${n} of a link`, 401, wrong, use(bench, often), doors[n % 2]!);
  for (const door of doors) await refused(bench, `one more of a link, ${door}`, 429, byLink, use(bench, often), door);
  const from = { "x-forwarded-for": "2001:db8:55::1, 10.0.0.1" };
  for (let n = 0; n < 10; n += 1)
    await refused(bench, `${n} links of a place`, 401, wrong, use(bench, { token: `magic_${n}` }, {}, from));
  const late = await sent(bench, (await person(bench, plain)).email);
  await refused(bench, "one more link of a place", 429, byPlace, use(bench, late, {}, from));
  await became(bench, "one more link of a place", late, "open");
  await letIn(bench, "the same link elsewhere", use(bench, late));

  // It is used up, whatever else is wrong.
  for (const status of ["suspended", "closed"]) {
    const { email, user } = await person(bench, { ...plain, status });
    const link = await sent(bench, email);
    await refused(bench, `a link to somebody ${status}`, 403, unavailable, use(bench, link));
    await became(bench, `a link to somebody ${status}`, link, "used");
    await recorded(bench, `a link to somebody ${status}`, user, []);
  }
  const large = use(bench, late, { accountId: "x".repeat(65_536) });
  await compare.alone("a link, too large", "native", large, "front", 413);
}

/** The first time somebody proves that an address is theirs, what was set up before it ends. */
export async function firstProofs(bench: Bench) {
  const { compare } = bench;
  for (const door of doors) {
    const who = await person(bench, unproven);
    await letIn(bench, `a first link, ${door}`, await useNew(bench, who), true, door);
    for (const headers of [who.headers, ...who.others])
      await compare.same(`a first link, ${door}, before`, 401, bench.at(current, "nobody", { headers }));
    const known = { email: who.email, password: who.password };
    const set = `"code":"password_needs_confirmation"`;
    await refused(bench, `a first link, ${door}, password`, 403, set, post(bench, "/password-sign-in", known));
    await recorded(bench, `a first link, ${door}`, who.user, [noPasskeys, confirmed]);
    await letIn(bench, `a second link, ${door}`, await useNew(bench, who), false, door);
    await recorded(bench, `a second link, ${door}`, who.user, [noPasskeys, confirmed]);
  }
  const own = await person(bench, unproven);
  const inside = use(bench, await sent(bench, own.email), {}, { ...elsewhere(), ...own.headers });
  await letIn(bench, "a first link from inside", inside);
  await recorded(bench, "a first link from inside", own.user, [confirmed]);

  // What an operator confirmed is verified, and they have yet to prove it.
  for (const door of doors) {
    const said = { ...unproven, address: true, saidBy: "an operator" } as const;
    const [first, who] = [await person(bench, { ...said, registered: true }), await person(bench, said)];
    const name = `an address an operator confirmed, ${door}`;
    await letIn(bench, name, await useNew(bench, first), true, door);
    await recorded(bench, name, first.user, [noPasskeys]);
    await letIn(bench, `${name}, again`, await useNew(bench, first), false, door);
    // Where another one is proved first, it lets nobody in until it is confirmed again.
    await letIn(bench, `${name}, a code first`, useCode(bench, await sentCode(bench, who.phone)), true, door);
    await refused(bench, `${name}, after a code`, 403, unavailable, await useNew(bench, who), door);
    await confirmFor(bench, who, who.address);
    await letIn(bench, `${name}, confirmed again`, await useNew(bench, who), false, door);
  }
  // Proved where they are signed in, it ends nothing, and their number lets them in as before.
  const kept = await person(bench, { ...unproven, address: true, saidBy: "an operator" });
  const name = "an address an operator confirmed, from inside";
  await letIn(bench, name, use(bench, await sent(bench, kept.email), {}, { ...elsewhere(), ...kept.headers }));
  await recorded(bench, name, kept.user, []);
  for (const headers of kept.others)
    await compare.same(`${name}, elsewhere`, 200, bench.at(current, "nobody", { headers }));
  await letIn(bench, `${name}, then a code`, useCode(bench, await sentCode(bench, kept.phone)));
}

let newcomers = 0;
/** An address nobody has yet. */
const nobodys = () => `linked-${(newcomers += 1)}@example.test`;
const register = async (bench: Bench, name: string, email: string, more: object = {}, door: Door = "front") =>
  given(bench, name, "session-started", use(bench, await sent(bench, email), more), door);

/** Whether somebody is a founder, once and for 60 days. */
export async function founders({ compare, databases }: Bench, name: string, email: string, wanted: number) {
  const sql = `SELECT founded.payload->>'recipientEmail' = $1
      AND (founded.payload->>'foundersWindowEndsAt')::timestamptz
        = (founded.payload->>'betaAccessStartedAt')::timestamptz + interval '1440 hours' AS is_right
    FROM event_store_events claims JOIN event_store_events founded
      ON founded.stream_id = 'identity.account-' || (claims.payload->>'accountId')
    WHERE founded.event_type = 'identity.account.founders-window-opened'
      AND claims.payload->>'operationKeyDigest' = $2`;
  const key = digest(`identity.registration-operation:v1:email:${email}`);
  const { rows } = await databases.on("native", "identity").query<{ is_right: boolean }>(sql, [email, key]);
  compare.note(name, rows.length === wanted ? null : `is a founder ${rows.length} times`);
  compare.note(name, rows.every((row) => row.is_right) ? null : "is one for another time");
}

/** A wave of the waitlist lets somebody in. */
export async function admitted({ databases }: Bench, email: string, n: number) {
  for (const side of sides)
    await insert(databases.on(side, "public-presence"), "public_presence_waitlist_signups", {
      signup_id: id("wls", n),
      email: email.toUpperCase(),
      role: "buy",
      email_consent_accepted_at: ago(day),
      page_path: "/",
      submitted_at: ago(day),
      updated_at: ago(day),
      admitted_wave: 1,
      beta_invitation_id: id("inv", n),
    });
}

/** Whoever has no sign-in yet is registered by their first link, where they may be. */
export async function registering(bench: Bench) {
  const { compare, databases } = bench;
  const alone = nobodys();
  const unasked = await sent(bench, alone);
  await refused(bench, "a link to somebody who was not asked in", 403, uninvited, use(bench, unasked));
  await became(bench, "a link to somebody who was not asked in", unasked, "used");
  await made(bench, "a link to somebody who was not asked in", alone, 0);
  for (const [n, door] of doors.entries()) {
    const [invited, waited] = [nobodys(), nobodys()];
    await admitted(bench, waited, 97 + n);
    for (const side of sides)
      await insert(databases.on(side, "auth"), "auth_identity_invitations", {
        invitation_id: id("inv", 95 + n),
        account_id: accounts.owner,
        email: invited,
        role_key: "viewer",
        status: "pending",
        expires_at: ago(-day),
      });
    for (const [name, email, wanted] of [
      ["somebody invited", invited, 0],
      ["somebody the waitlist let in", waited, 1],
    ] as const) {
      await register(bench, `${name}, ${door}`, email, {}, door);
      await made(bench, `${name}, ${door}`, email, 3);
      await founders(bench, `${name}, ${door}`, email, wanted);
      // Auth has not read of them yet, so a second link finds them by what they registered with.
      await register(bench, `${name}, ${door}, again`, email, {}, doors[1 - n]!);
      await made(bench, `${name}, ${door}, again`, email, 3);
      await founders(bench, `${name}, ${door}, again`, email, wanted);
    }
  }
  await bench.admit({ mode: "open" });
  const accountOf = ({ text }: Answer) => /"account_id":"(acc_[0-9A-Z]+)"/u.exec(text)?.[1];
  for (const [name, more, door] of [
    ["somebody new with a link", {}, "front"],
    ["somebody new with a link, behind", {}, "back"],
    ["with a link and a name", { displayName: "Parity Unheard" }, "front"],
    ["with a link and an account", { accountId: accounts.owner }, "front"],
  ] as const) {
    const email = nobodys();
    const first = await register(bench, name, email, more, door);
    await made(bench, name, email, 3);
    await founders(bench, name, email, 0);
    const again = await register(bench, `${name}, again`, email, {}, door === "front" ? "back" : "front");
    await made(bench, `${name}, again`, email, 3);
    const isSame = accountOf(first.native) !== undefined && accountOf(first.native) === accountOf(again.native);
    compare.note(name, isSame ? null : "is somebody else the second time");
    // Whoever is at another domain cannot be called the same.
    const other = email.replace("example.test", "elsewhere.example.test");
    const taken = `"code":"display_name_already_taken"`;
    await refused(bench, `${name}, called the same`, 409, taken, await useNew(bench, { email: other }), door);
    await made(bench, `${name}, called the same`, other, 0);
  }
  await bench.admit();
}

const used = updating("identity_magic_link_tokens", "NEW.consumed_at IS NOT NULL");
const revoked = updating("identity_linked_platform_authorizations", "NEW.status = 'revoked'");
const verified = identityEvent(`user.${confirmed}`);
const claimed = identityEvent("registration-operation.claimed");
const mirrored = keeping("auth_identity_accounts");

/** The host dies at each step, and the next link finishes what the last one began. */
export async function lostLinks(bench: Bench) {
  const unused: Loss = ["before the link is used up", "auth", used, false, used];
  const who = await person(bench, plain);
  const link = await sent(bench, who.email);
  await lose(bench, unused, use(bench, link));
  await became(bench, unused[0], link, "open");
  await letIn(bench, `${unused[0]}, again`, use(bench, link));
  for (const loss of [
    ["before the proof by a link is stored", "auth", keeping(proofs), false, keeping(proofs)],
    ["before their agents end by a link", "identity", revoked, false, revoked],
    ["before their address is confirmed", "identity", verified, false, verified],
    ["before they are signed in by a link", "auth", inserted, false, inserted],
  ] as const satisfies readonly Loss[]) {
    const [name] = loss;
    const who = await person(bench, unproven);
    const link = await sent(bench, who.email);
    await lose(bench, loss, use(bench, link));
    await became(bench, name, link, "used");
    await refused(bench, `${name}, the same link`, 401, wrong, use(bench, link));
    await letIn(bench, `${name}, the next one`, await useNew(bench, who), true);
    await recorded(bench, `${name}, the next one`, who.user, [noPasskeys, confirmed]);
  }
  const last: Loss = [
    "before the answer to a link",
    "auth",
    committing(keeping("identity_session_tokens")),
    true,
    null,
  ];
  const untold = await person(bench, unproven);
  await lose(bench, last, await useNew(bench, untold));
  await letIn(bench, `${last[0]}, the next one`, await useNew(bench, untold));

  for (const [loss, left] of [
    [["before somebody new with a link is stored", "identity", claimed, false, claimed], 0],
    [["before their new address is confirmed", "identity", verified, false, verified], 3],
    [["before Auth knows of them by a link", "auth", mirrored, false, mirrored], 3],
    [["before they are signed in the first time by a link", "auth", inserted, false, inserted], 3],
  ] as const satisfies readonly (readonly [Loss, number])[]) {
    // A host that died starts as it was set up at first.
    await bench.admit({ mode: "open" });
    const [name] = loss;
    const email = nobodys();
    await lose(bench, loss, await useNew(bench, { email }));
    await made(bench, name, email, left);
    await bench.admit({ mode: "open" });
    await register(bench, `${name}, the next one`, email);
    await made(bench, `${name}, the next one`, email, 3);
  }
  await bench.admit();
}

/** Many at once, half of them at either host. */
export async function rushOfLinks(bench: Bench) {
  const { compare } = bench;
  const letInBy = (answers: readonly Answer[]) => answers.filter(({ status }) => status === 200).length;
  const link = await sent(bench, (await person(bench, plain)).email);
  const once = Array.from({ length: 8 }, () => use(bench, link));
  const taken = letInBy(await atOnce(bench, "one link, many times", [200, 401, 429], once));
  compare.note("one link, many times", taken === 1 ? null : `lets in ${taken}`);
  await bench.admit({ mode: "open" });
  const email = nobodys();
  const joining = await Promise.all(Array.from({ length: 4 }, () => useNew(bench, { email })));
  const joined = await atOnce(bench, "one registration by links", [200, 409, 500], joining);
  compare.note("one registration by links", letInBy(joined) > 0 ? null : "lets nobody in");
  await compare.alone("one registration by links, once more", "native", await useNew(bench, { email }), "front", 200);
  await made(bench, "one registration by links", email, 3);
  await bench.admit();
}
