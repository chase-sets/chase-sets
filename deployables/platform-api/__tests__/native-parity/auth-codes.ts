import { createHash, randomInt } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { createIdentityOwnerEpochs } from "@chase-sets/identity/server";
import type { PlatformApiContextName } from "../../src/config";
import { store } from "./auth-fixtures";
import { begun, somebody, type How, type Somebody } from "./auth-password-change";
import { current, password as passwordOf } from "./auth-reads";
import { committing, elsewhere, given, inserted, keeping, post, refused, session } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import type { Answer, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { tell, type Told } from "./identity-fixtures";
import { ago, day, hour, minute } from "./times";

const path = "/phone-code/consume";
const doors = ["front", "back"] as const satisfies readonly Door[];
const wrong = "Phone code is invalid or has expired.";
const unavailable = `"code":"user_unavailable"`;
const uninvited = `"code":"registration_admission_required"`;
const failed = `"error"`;
const byWhom = `"surface":"auth.phone-code.consume.identifier"`;
const byPlace = `"surface":"auth.phone-code.consume.ip"`;
/** Everybody here is reached at a number that begins with this, and at none of them is anybody. */
export const ours = "+1555020";
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
const then = "2026-12-01T00:00:00.000Z";

type Way = "password" | "passkey" | "sms-code";
type Reached = How &
  Readonly<{
    /** Whether they have shown that their address, or this number, is theirs. */
    address?: true;
    /** Their address is the one they were registered with, which is named after them. */
    registered?: true;
    number?: true;
    /** Who else said so for them. The second is an operator who confirmed what is their own. */
    saidBy?: "an operator" | "themselves as an operator";
    /** Whether they sign in with codes already. */
    byCode?: true;
    /** How many agents act for them, and whether an extension and another site may. */
    agents?: number;
    linked?: true;
    status?: string;
  }>;
export type Person = Somebody &
  Readonly<{ address: string; phone: string; contact: string; agents: readonly string[] }>;

/** Who records what Auth tells Identity. */
const system = "usr_identity_system";
const operator = id("usr", 1);

let agents = 1_000;
/** Somebody with a number, whom both contexts know. */
export async function person(bench: Bench, how: Reached = {}): Promise<Person> {
  const who = await somebody(bench, { ...how, known: "not at all" });
  const n = Number(who.user.slice(-16));
  const phone = `${ours}${n}`;
  const contact = id("ctm", 10 * n + 9);
  const address = how.registered ? `${who.user}-primary-email` : id("ctm", 10 * n);
  const first = { contactMethodId: address, type: "email", value: who.email };
  const contacts = [
    { ...first, verifiedAt: how.address ? then : null },
    { contactMethodId: contact, type: "phone", value: phone, verifiedAt: how.number ? then : null },
  ] as const;
  const ways: Way[] = [];
  if (how.has !== "none") ways.push("password");
  if (who.passkeys.length > 0) ways.push("passkey");
  if (how.byCode) ways.push("sms-code");
  const theirs = Array.from({ length: how.agents ?? 0 }, () => id("upa", (agents += 1)));
  const profile = { displayName: `Changes ${n}`, givenName: "Changes", familyName: String(n) };
  const events: Told = [
    ["created", { userId: who.user, ...profile, primaryEmail: who.email, primaryContactMethod: contacts[0] }],
    ["contact-method-added", { contactMethodId: contact, contactMethodType: "phone", value: phone }],
    ...(how.number ? [["contact-method-verified", { contactMethodId: contact, verifiedAt: then }] as const] : []),
    ...ways.map((authMethod) => ["auth-method-enabled", { authMethod }] as const),
    ...who.passkeys.map((credentialId) => ["passkey-registered", { credentialId }] as const),
    ...(how.logins ?? []).map((login) => ["social-login-linked", login] as const),
  ];
  begun.set(who.user, events.length);
  const by = { "an operator": operator, "themselves as an operator": who.user, nobody: system }[
    how.saidBy ?? "nobody"
  ] as `usr_${string}`;
  for (const side of sides) {
    const [auth, identity] = [bench.databases.on(side, "auth"), bench.databases.on(side, "identity")];
    await auth.query(
      "UPDATE auth_identity_users SET contact_methods = $2, auth_methods = $3, status = $4 WHERE user_id = $1",
      [who.user, JSON.stringify(contacts), JSON.stringify(ways), how.status ?? "active"],
    );
    await insert(auth, "auth_identity_user_phones", {
      phone,
      user_id: who.user,
      contact_method_id: contact,
      is_verified: how.number ?? false,
    });
    if (how.linked) {
      const client = `parity-extension-${n}`;
      const redirect_uri = "https://extension.example.test/back";
      await insert(auth, "auth_connector_clients", { client_id: client, redirect_uri, created_at: ago(day) });
      for (const [m, revoked_at] of [null, ago(hour)].entries())
        await insert(auth, "auth_connector_grants", {
          grant_id: `grant-${n}-${m}`,
          connection_id: `connection-${n}-${m}`,
          account_id: accounts.owner,
          pairing_id: `pairing-${n}-${m}`,
          user_id: who.user,
          client_id: client,
          revision: 1,
          revoked_at,
          expires_at: ago(-day),
          code_hash: digest(`code-${n}-${m}`),
          code_challenge: "x",
          code_expires_at: ago(-hour),
          access_hash: digest(`access-${n}-${m}`),
          access_expires_at: ago(-hour),
          refresh_hash: digest(`refresh-${n}-${m}`),
          created_at: ago(day),
        });
      await insert(auth, "identity_ucp_oauth_authorization_codes", {
        code_id: id("cmd", 6_000 + n),
        code_hash: digest(`agent-${n}`),
        client_id: "parity-agent",
        platform_profile_url: "https://agent.example.test/profile",
        redirect_uri,
        user_id: who.user,
        account_id: accounts.owner,
        expires_at: ago(-hour),
        created_at: ago(minute),
      });
    }
    for (const [m, authorization_id] of theirs.entries())
      await insert(identity, "identity_linked_platform_authorizations", {
        authorization_id,
        platform_profile_url: "https://agent.example.test/profile",
        client_id: "parity-agent",
        user_id: who.user,
        account_id: m % 2 ? accounts.stranger : accounts.owner,
        scopes: ["account:read"],
        status: "active",
        access_token_hash: digest(`${authorization_id} lets it act`),
        access_token_expires_at: ago(-hour),
        granted_at: then,
      });
    await tell(identity, "user", who.user, events, by);
  }
  return { ...who, address, phone, contact, agents: theirs };
}
/** An operator confirms an address or a number of somebody now. Auth has yet to read of it. */
export async function confirmFor({ databases }: Bench, { user }: Person, contactMethodId: string) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: `identity.user-${user}`,
      expectedVersion: "any",
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: operator, forAccountId: accounts.owner },
      } as unknown as EventStoreContext,
      events: [
        {
          eventType: "identity.user.contact-method-verified",
          payload: { contactMethodId, verifiedAt: new Date().toISOString() },
        },
      ],
    });
}

type Sent = Readonly<{ tokenId: string; phone: string; code: string }>;
let codes = 0;
/** A code as it was sent to a number. */
export async function sent(
  { databases }: Bench,
  phone: string,
  row: Readonly<Record<string, unknown>> = {},
): Promise<Sent> {
  const one = { tokenId: id("cmd", 5_000 + (codes += 1)), phone, code: String(randomInt(100_000, 1_000_000)) };
  for (const side of sides)
    await insert(databases.on(side, "auth"), "identity_phone_code_tokens", {
      token_id: one.tokenId,
      user_id: null,
      phone,
      code_hash: digest(`${phone}:${one.code}`),
      delivery_code: one.code,
      expires_at: ago(-hour / 6),
      created_at: ago(minute),
      ...row,
    });
  return one;
}
export const use = (bench: Bench, one: Sent, more: object = {}, headers = elsewhere(), by?: CallerName) =>
  post(bench, path, { ...one, ...more }, by, headers);
const useNew = async (bench: Bench, { phone }: Pick<Person, "phone">, more: object = {}) =>
  use(bench, await sent(bench, phone), more);
/** Another code than the right one. */
const next = ({ code }: Sent) => ({ code: String((Number(code) + 1) % 1_000_000) });

/** What became of a code: whether it is used up or worth nothing, and how many wrong ones were tried. */
export async function became({ compare, databases }: Bench, name: string, { tokenId }: Sent, wanted: string) {
  const sql = `SELECT concat_ws(' ', CASE WHEN consumed_at IS NOT NULL THEN 'used' WHEN invalidated_at IS NOT NULL
      THEN 'over' ELSE 'open' END, failed_attempt_count, delivery_code IS NULL) AS row
    FROM identity_phone_code_tokens WHERE token_id = $1`;
  const { rows } = await databases.on("native", "auth").query<{ row: string }>(sql, [tokenId]);
  compare.note(name, rows[0]?.row === wanted ? null : `is ${rows[0]?.row}, not ${wanted}`);
}

/** What Auth has recorded about somebody in Identity since they were set up, by the kinds of the events. */
export async function recorded({ compare, databases }: Bench, name: string, user: string, wanted: readonly string[]) {
  const sql = `SELECT event_type FROM event_store_events
    WHERE stream_id = $1 AND performed_by_user_id = $2 AND stream_version > $3 ORDER BY stream_version`;
  const db = databases.on("native", "identity");
  const since = [`identity.user-${user}`, system, begun.get(user) ?? 0];
  const { rows } = await db.query<{ event_type: string }>(sql, since);
  const found = rows.map(({ event_type }) => event_type.replace("identity.user.", "")).join();
  compare.note(name, found === wanted.join() ? null : `recorded ${found || "nothing"}`);
}
export const confirmed = "contact-method-verified";
const byCodes = "auth-method-enabled";
export const noPasskeys = "auth-method-disabled";

/** Signed in for the owner's account, and told whether that ended what was before. */
export async function letIn(bench: Bench, name: string, ask: Ask, isFirst = false, door: Door = "front") {
  const { native } = await session(bench, name, ask, accounts.owner, door);
  bench.compare.note(name, native.text.includes(`"firstProof":true`) === isFirst ? null : "tells it otherwise");
}

export async function usingACode(bench: Bench) {
  const { compare, databases } = bench;
  const plain = { address: true, number: true, byCode: true } as const;
  for (const door of doors) {
    const who = await person(bench, { ...plain, others: 1, agents: 1, passkeys: 1, linked: true });
    const code = await sent(bench, who.phone);
    await letIn(bench, `a code, ${door}`, use(bench, code), false, door);
    await became(bench, `a code, ${door}`, code, "used 0 t");
    for (const at of doors) await refused(bench, `a code again, ${door}, ${at}`, 401, wrong, use(bench, code), at);
    await recorded(bench, `a code, ${door}`, who.user, []);
    // Nothing of theirs ends.
    const other = { headers: who.others[0]! };
    await compare.same(`a code, ${door}, others`, 200, bench.at(passwordOf, "nobody", other));
  }
  const who = await person(bench, plain);
  const written = (one: Sent) => ({
    phone: `(555) 020-${one.phone.slice(-4)}`,
    code: ` ${one.code.slice(0, 3)}-${one.code.slice(3)}\u00a0`,
  });
  for (const [name, more] of [
    ["a number and a code written otherwise", written],
    [
      "a number and a code that are numbers",
      ({ phone, code }: Sent) => ({ phone: Number(phone.slice(1)), code: Number(code) }),
    ],
    ["with space around its name", ({ tokenId }: Sent) => ({ tokenId: `\u3000${tokenId} ` })],
    ["for an account that is a number", () => ({ accountId: 7 })],
  ] as const) {
    const code = await sent(bench, who.phone);
    await letIn(bench, name, use(bench, code, more(code)));
  }
  for (const by of ["owner", "agent", "checkout guest", "expired session"] as const) {
    const code = await sent(bench, (await person(bench, plain)).phone);
    await letIn(bench, `a code used by the ${by}`, use(bench, code, {}, elsewhere(), by));
  }
  const named = await person(bench, plain);
  await letIn(bench, "for their account", await useNew(bench, named, { accountId: accounts.owner }));
  await refused(
    bench,
    "for another account",
    500,
    failed,
    await useNew(bench, named, { accountId: accounts.stranger }),
  );
  const unnamed = await useNew(bench, named, { accountId: "" });
  await given(bench, "for an account without a name", "account-selection-required", unnamed);

  // A code that was asked for at one host is used at the other.
  for (const [n, door] of doors.entries()) {
    const { phone } = await person(bench, plain);
    const asking = post(bench, "/phone-code/request", { phone });
    const asked = await compare.same(`asking, ${door}`, 200, asking, { door });
    const found = await Promise.all(
      sides.map(async (side) => {
        const { tokenId } = asked[side].json<{ tokenId: string }>();
        const sql = "SELECT delivery_code FROM identity_phone_code_tokens WHERE token_id = $1";
        const { rows } = await databases.on(side, "auth").query<{ delivery_code: string }>(sql, [tokenId]);
        return { tokenId, phone, code: rows[0]!.delivery_code };
      }),
    );
    const from = elsewhere();
    const own = (side: Side) => use(bench, found[sides.indexOf(side)]!, {}, from);
    await session(bench, `one asked for at the ${door}`, own, accounts.owner, doors[1 - n]!);
  }

  // What Identity is still to be told: that the number is theirs, and that codes let them in.
  for (const [name, how, wanted] of [
    ["who signs in with codes for the first time", { address: true, number: true }, [byCodes]],
    ["whose number is new", { address: true, byCode: true }, [confirmed]],
    ["whose number is new, for the first time", { address: true }, [confirmed, byCodes]],
  ] as const satisfies readonly (readonly [string, Reached, readonly string[]])[])
    for (const door of doors) {
      const who = await person(bench, { ...how, others: 1 });
      await letIn(bench, `${name}, ${door}`, await useNew(bench, who), false, door);
      await recorded(bench, `${name}, ${door}`, who.user, wanted);
      // Auth's copy may be behind, and nothing is told twice.
      await letIn(bench, `${name}, ${door}, again`, await useNew(bench, who), false, door);
      await recorded(bench, `${name}, ${door}, again`, who.user, wanted);
      const other = { headers: who.others[0]! };
      await compare.same(`${name}, ${door}, others`, 200, bench.at(passwordOf, "nobody", other));
    }
}
export async function refusedCodes(bench: Bench) {
  const { compare, databases } = bench;
  const plain = { address: true, number: true, byCode: true } as const;
  const needed = `"code":"phone_required"`;
  const who = await person(bench, plain);
  const near = { "x-forwarded-for": "2001:db8:53::1" };
  // None of these is counted.
  for (let n = 0; n < 3; n += 1)
    for (const [body, words] of [
      [{}, needed],
      [[], needed],
      ['"x"', needed],
      ["7", needed],
      [{ phone: " \u3000", code: "1" }, needed],
      [{ phone: who.phone }, "Phone and code are required."],
      [{ phone: who.phone, code: " - " }, "Phone and code are required."],
    ] as const)
      await refused(bench, `nothing in ${JSON.stringify(body)}`, 400, words, post(bench, path, body, "nobody", near));
  for (const [name, body] of [
    ["no JSON", "{"],
    ["an empty body", ""],
    ["null", "null"],
  ] as const)
    await refused(bench, name, 500, failed, post(bench, path, body));
  for (const [name, more, isTried] of [
    ["another code", next, true],
    ["half a code", ({ code }: Sent) => ({ code: code.slice(1) }), true],
    ["no name of one", () => ({ tokenId: undefined }), false],
    ["a name nobody has", () => ({ tokenId: id("cmd", 4_999) }), false],
    ["another number", () => ({ phone: `${ours}0999` }), false],
  ] as const) {
    const code = await sent(bench, (await person(bench, plain)).phone);
    for (const door of doors) await refused(bench, `${name}, ${door}`, 401, wrong, use(bench, code, more(code)), door);
    await became(bench, name, code, `open ${isTried ? 2 : 0} f`);
    await letIn(bench, `${name}, and then the right one`, use(bench, code));
  }
  for (const [name, row] of [
    ["one that is over", { expires_at: ago(minute) }],
    ["one that was used", { consumed_at: ago(minute) }],
    ["one that is worth nothing", { invalidated_at: ago(minute), failed_attempt_count: 5 }],
  ] as const) {
    const code = await sent(bench, (await person(bench, plain)).phone, row);
    for (const door of doors) await refused(bench, `${name}, ${door}`, 401, wrong, use(bench, code), door);
  }
  const odd = await sent(bench, who.phone);
  await refused(bench, "one no table holds", 500, failed, use(bench, odd, { tokenId: "a\u0000b" }));

  // The fifth wrong one is the last of a code, and of a number for a while.
  const often = await person(bench, plain);
  const code = await sent(bench, often.phone);
  for (let n = 0; n < 4; n += 1)
    await refused(bench, `wrong code ${n}`, 401, wrong, use(bench, code, next(code)), doors[n % 2]!);
  await became(bench, "after four", code, "open 4 f");
  await refused(bench, "wrong code 4", 401, wrong, use(bench, code, next(code)));
  await became(bench, "after five", code, "over 5 t");
  for (const door of doors) await refused(bench, `a sixth, ${door}`, 429, byWhom, use(bench, code), door);
  const forget = "DELETE FROM auth_attempt_counts WHERE limit_key LIKE 'auth.phone-code.consume.%'";
  for (const side of sides) await databases.on(side, "auth").query(forget);
  await refused(bench, "the right one after five", 401, wrong, use(bench, code));
  // Those that let somebody in count too.
  for (let n = 0; n < 4; n += 1) await letIn(bench, `use ${n}`, await useNew(bench, often));
  await refused(bench, "one use more", 429, byWhom, await useNew(bench, often));
  const from = { "x-forwarded-for": "2001:db8:54::1, 10.0.0.1" };
  for (let n = 0; n < 10; n += 1)
    await refused(bench, `${n} of a place`, 401, wrong, use(bench, { ...odd, phone: `${ours}020${n}` }, {}, from));
  const late = await sent(bench, (await person(bench, plain)).phone);
  await refused(bench, "one more of a place", 429, byPlace, use(bench, late, {}, from));
  await became(bench, "one more of a place", late, "open 0 f");
  await letIn(bench, "the same one elsewhere", use(bench, late));

  // The right code is used up, whatever else is wrong.
  for (const status of ["suspended", "closed"]) {
    const { phone, user } = await person(bench, { ...plain, status });
    const code = await sent(bench, phone);
    await refused(bench, `somebody ${status}`, 403, unavailable, use(bench, code));
    await became(bench, `somebody ${status}`, code, "used 0 t");
    await recorded(bench, `somebody ${status}`, user, []);
  }
  // A code may have been sent for somebody whom Auth no longer knows, or knows by another number.
  const gone = await sent(bench, `${ours}0300`, { user_id: id("usr", 9_998) });
  await refused(bench, "for somebody who is gone", 403, uninvited, use(bench, gone));
  const moved = await person(bench, plain);
  const before = await sent(bench, `${ours}0301`, { user_id: moved.user });
  await letIn(bench, "for somebody by another number", use(bench, before));
  await became(bench, "for somebody by another number", before, "used 0 t");
  // More than any page sends, which the TypeScript reads to its end.
  const large = use(bench, odd, { displayName: "x".repeat(65_536) });
  await compare.alone("a code, too large", "native", large, "front", 413);
}

export const proofs = "auth_first_contact_proofs";
/** Somebody of whom nobody has confirmed anything, with everything that may be set up for them. */
export const unproven = {
  others: 2,
  passkeys: 2,
  agents: 3,
  linked: true,
  chooses: true,
  isUnconfirmed: true,
} as const;

/** The first time somebody proves that they are reached at a number, what was set up before it ends. */
export async function firstProofs(bench: Bench) {
  const { compare, databases } = bench;
  const signIn = (who: Person) => post(bench, "/password-sign-in", { email: who.email, password: who.password });
  const acting = async (name: string, who: Person, wanted: number) => {
    const sql = "SELECT count(*) FROM identity_linked_platform_authorizations WHERE user_id = $1 AND status = 'active'";
    const { rows } = await databases.on("native", "identity").query<{ count: string }>(sql, [who.user]);
    compare.note(name, Number(rows[0]!.count) === wanted ? null : `leaves ${rows[0]!.count} agents`);
  };
  const ended = async (name: string, who: Person) => {
    for (const headers of [who.headers, ...who.others])
      for (const door of doors)
        await compare.same(`${name}, what was before, ${door}`, 401, bench.at(current, "nobody", { headers }), {
          door,
        });
    await refused(bench, `${name}, the password`, 403, `"code":"password_needs_confirmation"`, signIn(who));
    const over = "Account selection is invalid or has expired.";
    const choose = post(bench, "/account-selection/resolve", { selectionToken: who.choice });
    await refused(bench, `${name}, a choice`, 401, over, choose);
    await acting(name, who, 0);
    await recorded(bench, name, who.user, [noPasskeys, confirmed, byCodes]);
  };
  for (const door of doors) {
    const who = await person(bench, unproven);
    await letIn(bench, `a first proof, ${door}`, await useNew(bench, who), true, door);
    await ended(`a first proof, ${door}`, who);
    await letIn(bench, `a second one, ${door}`, await useNew(bench, who), false, door);
    await ended(`a second one, ${door}`, who);
  }
  const relied = await person(bench, unproven);
  for (const side of sides) {
    const consumer = store("marketplace");
    const routes = [{ identity: consumer, pool: databases.on(side, "marketplace") }];
    const source = await createIdentityOwnerEpochs(databases.on(side, "identity"), routes).source();
    await source.registerConsumer(`delegation/${relied.agents[0]}`, consumer);
  }
  await letIn(bench, "where others rely on an agent", await useNew(bench, relied), true);
  await ended("where others rely on an agent", relied);

  // Where they are signed in, it is themselves who set it all up.
  const own = await person(bench, unproven);
  const inside = use(bench, await sent(bench, own.phone), {}, { ...elsewhere(), ...own.headers });
  await letIn(bench, "a first proof from inside", inside);
  await session(bench, "a first proof from inside, the password", signIn(own), accounts.owner);
  await acting("a first proof from inside", own, 3);
  await recorded(bench, "a first proof from inside", own.user, [confirmed, byCodes]);
  const others = await person(bench, unproven);
  const beside = use(bench, await sent(bench, others.phone), {}, { ...elsewhere(), ...own.headers });
  await letIn(bench, "a first proof from inside somebody else's", beside, true);
  await ended("a first proof from inside somebody else's", others);

  // What is there of an earlier one decides.
  const earlier = async (who: Person, row: Readonly<Record<string, unknown>>) => {
    for (const side of sides) await insert(databases.on(side, "auth"), proofs, { user_id: who.user, ...row });
  };
  for (const [name, how, row, isFirst] of [
    ["one that stopped part way", {}, {}, true],
    ["one that stopped part way, of a number that is theirs", { number: true }, {}, true],
    ["one that named another", {}, { unconfirmed_contact_ids: ["ctm_other"] }, true],
    ["one that named what nobody can read", {}, { unconfirmed_contact_ids: { of: 1 } }, true],
    ["one that is done", {}, { settled_at: ago(minute) }, false],
    ["one from inside", {}, { ended_earlier: false, settled_at: ago(minute) }, false],
  ] as const satisfies readonly (readonly [string, Reached, object, boolean])[]) {
    const who = await person(bench, { others: 1, agents: 1, ...how });
    await earlier(who, { proven_at: ago(0), ...row });
    await letIn(bench, name, await useNew(bench, who), isFirst);
    await acting(name, who, isFirst ? 0 : 1);
  }
  const ahead = await person(bench, { others: 1, agents: 1 });
  await earlier(ahead, { proven_at: ago(-day) });
  await refused(bench, "one from later on", 401, `"code":"sign_in_ended"`, await useNew(bench, ahead));
  for (const [name, more] of [
    ["a number from before it", { settled_at: ago(day) }],
    ["a number from before one that stopped part way", {}],
  ] as const) {
    const who = await person(bench, { others: 1, agents: 1 });
    await earlier(who, { proven_at: ago(day), unconfirmed_contact_ids: [who.contact], ...more });
    for (const door of doors)
      await refused(bench, `${name}, ${door}`, 403, unavailable, await useNew(bench, who), door);
    await recorded(bench, name, who.user, []);
    await acting(name, who, 1);
  }
  const since = await person(bench, { number: true, byCode: true });
  await earlier(since, { proven_at: ago(day), settled_at: ago(day), unconfirmed_contact_ids: [since.contact] });
  await letIn(bench, "a number from before it that was confirmed since", await useNew(bench, since));

  // What an operator confirmed is verified, and they have yet to prove it.
  for (const saidBy of ["an operator", "themselves as an operator"] as const)
    for (const door of doors) {
      const who = await person(bench, { ...unproven, number: true, saidBy });
      const name = `a number confirmed by ${saidBy}, ${door}`;
      await letIn(bench, name, await useNew(bench, who), true, door);
      await acting(name, who, 0);
      await letIn(bench, `${name}, again`, await useNew(bench, who), false, door);
      await recorded(bench, name, who.user, [noPasskeys, byCodes]);
    }
  // It has to be confirmed after the first proof, by the millisecond.
  for (const [name, after, isIn] of [
    ["a number confirmed in the millisecond of it", "999 microseconds", false],
    ["a number confirmed in the next one", "-1 microseconds", true],
  ] as const) {
    const who = await person(bench, { number: true, byCode: true, saidBy: "an operator" });
    for (const side of sides) {
      const sql = `SELECT (date_trunc('milliseconds', max(recorded_at)) + $2::interval)::text AS at
        FROM event_store_events WHERE stream_id = $1 AND event_type = 'identity.user.contact-method-verified'`;
      const identity = databases.on(side, "identity");
      const { rows } = await identity.query<{ at: string }>(sql, [`identity.user-${who.user}`, after]);
      const { at } = rows[0]!;
      const row = { proven_at: at, settled_at: at, unconfirmed_contact_ids: [who.contact] };
      await insert(databases.on(side, "auth"), proofs, { user_id: who.user, ...row });
    }
    const code = await useNew(bench, who);
    await (isIn ? letIn(bench, name, code) : refused(bench, name, 403, unavailable, code));
  }
}

let newcomers = 400;
/** A number nobody has yet. */
const nobodys = () => `${ours}0${(newcomers += 1)}`;
const operation = (contact: string) =>
  digest(`identity.registration-operation:v1:${contact.includes("@") ? "email" : "phone"}:${contact}`);
/** How many people, accounts and memberships a number or an address has made. */
export async function made({ compare, databases }: Bench, name: string, contact: string, wanted: number) {
  const sql = `SELECT count(*) FROM event_store_events claims JOIN event_store_events made ON made.stream_version = 1
        AND made.stream_id IN ('identity.user-' || (claims.payload->>'userId'),
          'identity.account-' || (claims.payload->>'accountId'),
          'identity.membership-' || (claims.payload->>'membershipId'))
      WHERE claims.event_type = 'identity.registration-operation.claimed'
        AND claims.payload->>'operationKeyDigest' = $1`;
  const { rows } = await databases.on("native", "identity").query<{ count: string }>(sql, [operation(contact)]);
  compare.note(name, Number(rows[0]!.count) === wanted ? null : `made ${rows[0]!.count}, not ${wanted}`);
}
/** How many texts whoever registered with a number or an address has agreed to. */
export async function agreed({ compare, databases }: Bench, name: string, contact: string, wanted: number) {
  const sql = `SELECT count(*) FROM event_store_events claims JOIN event_store_events given
        ON given.event_type = 'identity.consent.recorded' AND given.payload->>'userId' = claims.payload->>'userId'
      WHERE claims.event_type = 'identity.registration-operation.claimed'
        AND claims.payload->>'operationKeyDigest' = $1`;
  const { rows } = await databases.on("native", "identity").query<{ count: string }>(sql, [operation(contact)]);
  compare.note(name, Number(rows[0]!.count) === wanted ? null : `agreed to ${rows[0]!.count}, not ${wanted}`);
}
const register = async (bench: Bench, name: string, phone: string, more: object = {}, door: Door = "front") =>
  given(bench, name, "session-started", use(bench, await sent(bench, phone), more), door);

/** Whoever has no sign-in yet is registered by their first code, where anybody may. */
export async function registering(bench: Bench) {
  const { compare } = bench;
  const alone = nobodys();
  const unasked = await sent(bench, alone);
  await refused(bench, "somebody new who was not asked in", 403, uninvited, use(bench, unasked));
  await became(bench, "somebody new who was not asked in", unasked, "used 0 t");
  await made(bench, "somebody new who was not asked in", alone, 0);
  await bench.admit({ mode: "open" });
  const accountOf = ({ text }: Answer) => /"account_id":"(acc_[0-9A-Z]+)"/u.exec(text)?.[1];
  for (const [name, more, door] of [
    ["somebody new", {}, "front"],
    ["somebody new, behind", {}, "back"],
    ["with a name", { displayName: "  Parity Newcomer\u00a0" }, "front"],
    ["with a name, behind", { displayName: "Parity Second" }, "back"],
    ["with an empty name", { displayName: " " }, "front"],
    ["with a name that is a number", { displayName: 7 }, "front"],
    ["who names an account", { accountId: accounts.owner, displayName: "Parity Named" }, "front"],
  ] as const) {
    const phone = nobodys();
    const first = await register(bench, name, phone, more, door);
    await made(bench, name, phone, 3);
    // Auth has not read of them yet, so a second code finds them by what they registered with.
    const again = await register(bench, `${name}, again`, phone, {}, door === "front" ? "back" : "front");
    await made(bench, `${name}, again`, phone, 3);
    const isSame = accountOf(first.native) !== undefined && accountOf(first.native) === accountOf(again.native);
    compare.note(name, isSame ? null : "is somebody else the second time");
  }
  for (const [name, displayName, code] of [
    ["with a control character", "Parity\u0007Bell", "text_control_character"],
    ["with an override", "Parity \u202egnirts", "text_direction_override"],
    ["with a link", "Parity http://elsewhere.example.test", "text_unsafe_link"],
  ] as const)
    for (const door of doors) {
      const phone = nobodys();
      const one = await sent(bench, phone);
      await refused(bench, `a name ${name}, ${door}`, 400, `"code":"${code}"`, use(bench, one, { displayName }), door);
      await became(bench, `a name ${name}, ${door}`, one, "used 0 t");
      await made(bench, `a name ${name}, ${door}`, phone, 0);
    }
  const taken = `"code":"display_name_already_taken"`;
  for (const [n, displayName] of ["Parity Newcomer", " parity\u3000 NEWCOMER "].entries()) {
    const phone = nobodys();
    await refused(
      bench,
      `a name somebody has, ${n}`,
      409,
      taken,
      await useNew(bench, { phone }, { displayName }),
      doors[n]!,
    );
    await made(bench, `a name somebody has, ${n}`, phone, 0);
    await register(bench, `another name after it, ${n}`, phone, { displayName: `Parity Another ${n}` });
  }
  await bench.admit();
}
export const identityEvent = (type: string): Caught => ({
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.event_type = 'identity.${type}'`,
});
export const updating = (table: string, when: string): Caught => ({ table, on: `BEFORE UPDATE ON ${table}`, when });
const used = updating("identity_phone_code_tokens", "NEW.consumed_at IS NOT NULL");
const revoked = updating("identity_linked_platform_authorizations", "NEW.status = 'revoked'");
const voided = updating("identity_account_selection_tokens", "true");
const mirrored = keeping("auth_identity_accounts");
const claimed = identityEvent("registration-operation.claimed");
const [told, verified, enabled] = [noPasskeys, confirmed, byCodes].map((type) => identityEvent(`user.${type}`)) as [
  Caught,
  Caught,
  Caught,
];

/** Where the native host dies, whether that is stored, and the write that fails to leave as much on the other side. */
export type Loss = readonly [
  name: string,
  context: PlatformApiContextName,
  dies: Caught,
  isStored: boolean,
  fails: Caught | null,
];
export async function lose(bench: Bench, [name, context, dies, isStored, fails]: Loss, ask: Ask) {
  const undo = fails && (await trap(bench.databases.on("typescript", context), true, fails));
  await bench.compare.alone(`${name}, on the other side`, "typescript", ask, "front", fails ? 500 : 200);
  await undo?.();
  await strike(bench, context, name, ask, dies, isStored);
}

/** The host dies at each step, and the next code finishes what the last one began. */
export async function lostCodes(bench: Bench) {
  const unused: Loss = ["before the code is used up", "auth", used, false, used];
  const who = await person(bench, { address: true, number: true, byCode: true });
  const code = await sent(bench, who.phone);
  await lose(bench, unused, use(bench, code));
  await became(bench, unused[0], code, "open 0 f");
  await letIn(bench, `${unused[0]}, again`, use(bench, code));

  for (const loss of [
    ["before the proof is stored", "auth", keeping(proofs), false, keeping(proofs)],
    ["once the proof is stored", "auth", committing(keeping(proofs)), true, voided],
    ["before their agents end", "identity", revoked, false, revoked],
    ["before their passkeys are told", "identity", told, false, told],
    ["before their number is confirmed", "identity", verified, false, verified],
    ["before codes let them in", "identity", enabled, false, enabled],
    ["before they are signed in", "auth", inserted, false, inserted],
  ] as const satisfies readonly Loss[]) {
    const [name] = loss;
    const who = await person(bench, unproven);
    const code = await sent(bench, who.phone);
    await lose(bench, loss, use(bench, code));
    await became(bench, name, code, "used 0 t");
    await refused(bench, `${name}, the same code`, 401, wrong, use(bench, code));
    await letIn(bench, `${name}, the next one`, await useNew(bench, who), true);
    await recorded(bench, `${name}, the next one`, who.user, [noPasskeys, confirmed, byCodes]);
    await letIn(bench, `${name}, and one more`, await useNew(bench, who));
  }
  const last: Loss = ["before the answer", "auth", committing(keeping("identity_session_tokens")), true, null];
  const untold = await person(bench, unproven);
  await lose(bench, last, await useNew(bench, untold));
  await letIn(bench, `${last[0]}, the next one`, await useNew(bench, untold));

  // Whoever is new is stored in one transaction, and it goes on from there.
  for (const [loss, left] of [
    [["before somebody new is stored", "identity", claimed, false, claimed], 0],
    [["before Auth knows of them", "auth", mirrored, false, mirrored], 3],
    [["before they are signed in the first time", "auth", inserted, false, inserted], 3],
  ] as const satisfies readonly (readonly [Loss, number])[]) {
    // A host that died starts as it was set up at first.
    await bench.admit({ mode: "open" });
    const [name] = loss;
    const phone = nobodys();
    const more = { displayName: `Parity ${name}` };
    await lose(bench, loss, await useNew(bench, { phone }, more));
    await made(bench, name, phone, left);
    await bench.admit({ mode: "open" });
    await register(bench, `${name}, the next one`, phone, more);
    await made(bench, `${name}, the next one`, phone, 3);
  }
  await bench.admit();
}

/** Once revocations are recorded by themselves, the end of an agent's grant is a stream of its own. */
export async function recordedEnds(bench: Bench) {
  const { compare, databases } = bench;
  const replica = (role: "platform-api" | "platform-worker") => ({
    id: `parity-${role}`,
    uid: `${role}-uid`,
    role,
    commit: "a".repeat(40),
    digest: `sha256:${"b".repeat(64)}`,
    supportVersion: 1,
  });
  const replicas = [replica("platform-api"), replica("platform-worker")];
  const proof = {
    environment: "staging",
    namespace: "parity",
    releaseCommit: "a".repeat(40),
    imageDigest: `sha256:${"b".repeat(64)}`,
    evidenceId: "parity-run",
    fenceId: "parity-fence",
    capturedAt: then,
    expectedReplicas: replicas.map((one) => one.id),
    replicas,
  };
  const keys = [...Object.keys(proof), ...Object.keys(replicas[0]!)].sort();
  const release = {
    supportVersion: 1,
    proof,
    proofDigest: digest(JSON.stringify(proof, keys)),
    reconciledDormantRequests: 0,
  };
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: "identity.agent-grant-revocation-release-v1",
      expectedVersion: "no_stream",
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: "usr_identity_deployment", forAccountId: "acc_identity_deployment" },
      } as unknown as EventStoreContext,
      events: [{ eventType: "identity.agent-grant-revocation-release.activated", payload: release }],
    });
  /** Of each agent: whether it still acts, and how many events and how many requests there are of its end. */
  const ends = async (name: string, who: Person, wanted: string) => {
    const sql = `SELECT string_agg(concat_ws(':', status, events, attempts), ' ' ORDER BY authorization_id) AS row
      FROM identity_linked_platform_authorizations grants
      CROSS JOIN LATERAL (SELECT count(*) AS events, min(stream_id) AS stream FROM event_store_events
        WHERE event_type LIKE 'identity.agent-grant-revocation.%'
          AND payload->>'grantId' = grants.authorization_id) of_it
      CROSS JOIN LATERAL (SELECT count(*) AS attempts FROM event_store_events
        WHERE event_type = 'identity.agent-grant-revocation-attempt.admitted'
          AND payload->>'ownerStream' = of_it.stream) of_them
      WHERE user_id = $1`;
    const { rows } = await databases.on("native", "identity").query<{ row: string }>(sql, [who.user]);
    compare.note(name, rows[0]?.row === wanted ? null : `left ${rows[0]?.row}, not ${wanted}`);
  };
  for (const door of doors) {
    const who = await person(bench, { ...unproven, agents: 2 });
    const name = `agents that end by themselves, ${door}`;
    await letIn(bench, name, await useNew(bench, who), true, door);
    await ends(name, who, "revoked:2:1 revoked:2:1");
  }
  const attempted = identityEvent("agent-grant-revocation-attempt.admitted");
  for (const [loss, left, later] of [
    [["before the end is recorded", "identity", attempted, false, attempted], "active:0:0", "revoked:2:1"],
    [["once the end is recorded", "identity", committing(attempted), true, revoked], "active:1:1", "revoked:2:2"],
    [["before the grant ends", "identity", revoked, false, revoked], "active:1:1", "revoked:2:2"],
  ] as const satisfies readonly (readonly [Loss, string, string])[]) {
    const [name] = loss;
    const who = await person(bench, { ...unproven, agents: 1 });
    await lose(bench, loss, await useNew(bench, who));
    await ends(name, who, left);
    await letIn(bench, `${name}, the next one`, await useNew(bench, who), true);
    await ends(`${name}, the next one`, who, later);
  }
}

/** What both stored of all that, and that none of it is in what the native host tells others. */
export async function storedCodes({ compare, databases, hosts }: Bench) {
  const all = (table: string, order: string, but = "") =>
    `SELECT (to_jsonb(row)${but})::text AS row FROM ${table} row ORDER BY ${order}`;
  const sentHere = `(SELECT * FROM identity_phone_code_tokens WHERE phone LIKE '${ours}%')`;
  // What names a request is made of a random id, which a test of the crate looks at. A category has it without its end.
  const uuid = "[0-9a-f]{8}(-[0-9a-f]{4}){3}(-[0-9a-f]{12})?";
  const events = `SELECT regexp_replace(((to_jsonb(row) - 'event_id' - 'span_id' - 'parent_span_id')
      #- '{payload,bindingDigest}')::text, '${uuid}', 'a random name', 'g') AS row
    FROM event_store_events row
    WHERE event_type LIKE 'identity.registration%' OR event_type LIKE 'identity.agent-grant-revocation%'
      OR stream_id IN (SELECT kind || (payload->>name) FROM event_store_events claims,
          (VALUES ('identity.user-', 'userId'), ('identity.account-', 'accountId'),
            ('identity.membership-', 'membershipId')) AS of_them(kind, name)
        WHERE claims.event_type = 'identity.registration-operation.claimed')
    ORDER BY global_position`;
  for (const [name, context, sql, least] of [
    ["codes", "auth", all(sentHere, "created_at, token_id", " - 'code_hash' - 'delivery_code'"), 50],
    ["extensions", "auth", all("auth_connector_grants", "grant_id"), 10],
    ["what agents may ask for", "auth", all("identity_ucp_oauth_authorization_codes", "code_id"), 2],
    ["ends and registrations", "identity", events, 50],
    ["names that are held", "identity", all("identity_account_display_name_reservations", "operation_key"), 10],
    ["agents", "identity", all("identity_linked_platform_authorizations", "authorization_id"), 20],
    ["ends to finish", "identity", all("identity_agent_grant_revocation_work", "position"), 5],
    ["requests that are under way", "identity", all("identity_agent_grant_dormant_requests", "request_id"), 0],
    ["closed grants", "identity", all("event_configuration_guard_history", "role, key, sequence"), 10],
    ["heads", "identity", all("event_configuration_journal_heads", "role, key"), 5],
    ["stores", "identity", all("event_configuration_store_identity", "store_id"), 1],
  ] as const) {
    const rows = await compare.rows(name, (side) => databases.on(side, context), sql);
    compare.note(name, rows >= least ? null : `are ${rows}`);
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [ours, ours.slice(1), "Parity ", "phone:"])
      compare.note(name, text.includes(secret) ? `hold ${secret}` : null);
}

/** Many at once, half of them at either host. */
export async function rushOfCodes(bench: Bench) {
  const { compare, databases } = bench;
  const plain = { address: true, number: true, byCode: true } as const;
  const letInBy = (answers: readonly Answer[]) => answers.filter(({ status }) => status === 200).length;
  const code = await sent(bench, (await person(bench, plain)).phone);
  const once = Array.from({ length: 8 }, () => use(bench, code));
  const taken = letInBy(await atOnce(bench, "one code, many times", [200, 401, 429], once));
  compare.note("one code, many times", taken === 1 ? null : `lets in ${taken}`);

  // Wrong ones are counted one after the other, whoever tries.
  const guessed = await sent(bench, (await person(bench, plain)).phone);
  const guesses = Array.from({ length: 8 }, () => use(bench, guessed, next(guessed)));
  await atOnce(bench, "many wrong codes", [401, 429], guesses);
  await became(bench, "many wrong codes", guessed, "over 5 t");

  // Several first proofs of one person are one. Whoever comes too late is told so.
  const first = await person(bench, unproven);
  const proving = await Promise.all(Array.from({ length: 4 }, () => useNew(bench, first)));
  await atOnce(bench, "many first proofs", [200, 401, 409, 500], proving);
  await compare.alone("many first proofs, once more", "native", await useNew(bench, first), "front", 200);
  const sql = `SELECT count(*) || ' ' || count(settled_at) AS row FROM ${proofs} WHERE user_id = $1`;
  const { rows } = await databases.on("native", "auth").query<{ row: string }>(sql, [first.user]);
  compare.note("many first proofs", rows[0]?.row === "1 1" ? null : `leave ${rows[0]?.row}`);
  for (const headers of [first.headers, ...first.others]) {
    const ask = bench.at(current, "nobody", { headers });
    await compare.alone("many first proofs, from before", "native", ask, "front", 401);
  }

  await bench.admit({ mode: "open" });
  const phone = nobodys();
  const joining = await Promise.all(Array.from({ length: 4 }, () => useNew(bench, { phone })));
  const joined = await atOnce(bench, "one registration, many times", [200, 409, 500], joining);
  compare.note("one registration, many times", letInBy(joined) > 0 ? null : "lets nobody in");
  await compare.alone("one registration, once more", "native", await useNew(bench, { phone }), "front", 200);
  await made(bench, "one registration, many times", phone, 3);
  await bench.admit();
}
