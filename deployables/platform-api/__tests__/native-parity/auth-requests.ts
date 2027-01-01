import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { committing, elsewhere, keeping, post, refused } from "./auth-signing-in";
import { person, type Name } from "./auth-who-signs-in";
import { atOnce, type Admission, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import type { Door } from "./compare";
import { sides } from "./databases";
import { ago, day } from "./times";

const link = "/magic-link/request";
const code = "/phone-code/request";
const uninvited = `"code":"registration_admission_required"`;
const disposable = `"code":"disposable_email_domain"`;
const failed = `"error"`;
const full = {
  link: `"surface":"auth.magic-link.request.identifier"`,
  linkFrom: `"surface":"auth.magic-link.request.ip"`,
  code: `"surface":"auth.phone-code.request.identifier"`,
  codeFrom: `"surface":"auth.phone-code.request.ip"`,
} as const;

/**
 * Requests are counted in one place by the TypeScript API, whichever host they came through and for as long as the
 * tests run. The native host forgets when it starts anew. So nobody is asked for more than three times but on purpose,
 * and what is sent to the back counts twice there.
 */
/** The numbers of people Auth knows. Nobody is reached at any. */
const phones = {
  plain: "+15550100140",
  several: "+15550100141",
  suspended: "+15550100143",
  "without a row": "+15550100144",
  "set aside": "+15550100147",
  "tries often": "+15550100157",
  "crash event": "+15550100164",
  "crash commit": "+15550100165",
  "crash token": "+15550100166",
  "race of one": "+15550100168",
} as const satisfies Readonly<Partial<Record<Name, string>>>;
export const ofRequests = Object.values(phones);

const invited = "invited@example.test";
const invitedForAWhile = "invited-to-nowhere@yopmail.com";
const invitations = [
  [invited, "pending", ago(-day)],
  [invitedForAWhile, "pending", ago(-day)],
  ["invited-long-ago@example.test", "pending", ago(day)],
  ["invited-no-more@example.test", "revoked", ago(-day)],
] as const;
const signups = [
  ["Admitted@Example.TEST", 1, id("inv", 90)],
  ["waits@example.test", null, null],
  ["admitted-without-an-invitation@example.test", 2, null],
] as const;

export async function seedRequests(auth: PgQueryable, waitlist: PgQueryable) {
  for (const [name, phone] of Object.entries(phones))
    await insert(auth, "auth_identity_user_phones", {
      phone,
      user_id: person[name as Name].user,
      contact_method_id: id("ctm", 700 + Number(phone.slice(-2))),
      is_verified: true,
    });
  for (const [n, [email, status, expires_at]] of invitations.entries())
    await insert(auth, "auth_identity_invitations", {
      invitation_id: id("inv", 80 + n),
      account_id: accounts.owner,
      email,
      role_key: "viewer",
      status,
      expires_at,
    });
  for (const [n, [email, admitted_wave, beta_invitation_id]] of signups.entries())
    await insert(waitlist, "public_presence_waitlist_signups", {
      signup_id: id("wls", 80 + n),
      email,
      role: "buy",
      email_consent_accepted_at: ago(day),
      page_path: "/",
      submitted_at: ago(day),
      updated_at: ago(day),
      admitted_wave,
      beta_invitation_id,
    });
}

const toEmail = (bench: Bench, email: unknown, more: object = {}, headers = elsewhere(), by?: CallerName) =>
  post(bench, link, { email, ...more }, by, headers);
const toPhone = (bench: Bench, phone: unknown, headers = elsewhere(), by?: CallerName) =>
  post(bench, code, { phone }, by, headers);

/** Bodies that say nothing, which each route reads alike. */
const unread = [
  ["no JSON", "{"],
  ["an empty body", ""],
  ["null", "null"],
] as const;

export async function askingForALink(bench: Bench) {
  const { compare, fixture } = bench;
  const known = (name: Name, title: string, more: object = {}, door: Door = "front", headers = elsewhere()) =>
    compare.same(title, 200, toEmail(bench, person[name].email, more, headers), { door });
  await known("plain", "a link");
  await known("proven since, ending nothing", "a link, behind", {}, "back");
  const written = `  ${person.plain.email.toUpperCase()}\u00a0`;
  await compare.same("an address written otherwise", 200, toEmail(bench, written));
  // Whether they may sign in is looked at when they do.
  await known("suspended", "somebody suspended");
  for (const [name, title, more] of [
    ["several", "to pages of the site", { landingPath: "/sell?x=1#y", returnTo: "/orders" }],
    ["set aside", "to pages with space around", { landingPath: " /sell\u00a0", returnTo: "\t" }],
    ["staff", "to pages elsewhere", { landingPath: "//elsewhere.example.test", returnTo: "https://elsewhere" }],
    ["digest", "to pages that are none", { landingPath: 7, returnTo: ["/orders"] }],
    ["cheaper", "to pages with a backslash", { landingPath: "/\\elsewhere", returnTo: "/a\u007f" }],
    ["unreadable", "to pages in other letters", { landingPath: "/\u00e9 \u4e00", returnTo: "/%2F%2f?q=\"'" }],
    ["without a password", "with more than is asked for", { tokenId: "x", origin: "https://elsewhere", userId: "x" }],
  ] as const)
    await known(name, title, more);
  const proxied = { ...elsewhere(), "x-forwarded-host": "Shop.example.test, api.test", "x-forwarded-proto": "https" };
  await known("proven before", "behind a proxy nobody trusts", {}, "back", proxied);
  process.env.CHASE_SETS_TRUST_FORWARDED_HEADERS = "true";
  try {
    await known("proven since", "behind a proxy", {}, "front", { ...proxied, ...elsewhere() });
  } finally {
    delete process.env.CHASE_SETS_TRUST_FORWARDED_HEADERS;
  }
  // More than an event holds.
  const long = { landingPath: `/${"x".repeat(70_000)}` };
  await refused(bench, "to a page with too long a name", 500, failed, toEmail(bench, person.staff.email, long));

  // Who is asked in may ask for a link, and nobody else whom Auth does not know.
  await compare.same("somebody invited", 200, toEmail(bench, ` ${invited.toUpperCase()}`));
  await compare.same("somebody invited, for a while", 200, toEmail(bench, invitedForAWhile));
  await compare.same("somebody admitted", 200, toEmail(bench, "admitted@example.test"));
  for (const email of [
    "invited-long-ago@example.test",
    "invited-no-more@example.test",
    "waits@example.test",
    "admitted-without-an-invitation@example.test",
    "nobody-signs-in@example.test",
    "nobody@yopmail.com",
    "nobody",
    person["without a row"].email,
    7,
    { of: 1 },
    [person.plain.email, person.plain.email],
  ])
    await refused(bench, `a link for ${JSON.stringify(email)}`, 403, uninvited, toEmail(bench, email));
  for (const [n, name] of (Object.keys(fixture.callers) as CallerName[]).entries()) {
    const ask = toEmail(bench, `caller-${n}@example.test`, {}, elsewhere(), name);
    await refused(bench, `a link asked for by the ${name}`, 403, uninvited, ask);
  }
  for (const by of ["owner", "agent", "checkout guest"] as const) {
    const ask = toEmail(bench, person["in several roles"].email, {}, elsewhere(), by);
    await compare.same(`a link given to the ${by}`, 200, ask);
  }

  for (const [name, body] of unread) await refused(bench, `a link for ${name}`, 500, failed, post(bench, link, body));
  await refused(bench, "a link for what no table holds", 500, failed, toEmail(bench, "a\u0000b"));
  // Whoever gives no address is one and the same, and is asked for a third time where anybody may register.
  for (const [name, body] of [
    ["a list", []],
    ["a text", '"x"'],
  ] as const)
    await refused(bench, `a link for ${name}`, 403, uninvited, post(bench, link, body));
}

export async function askingForACode(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [phone, door] of [
    [phones.plain, "front"],
    ["(555) 010-0147", "back"],
    [15550100140, "front"],
    [" 555.010.0141\u00a0", "front"],
    [phones.suspended, "front"],
  ] as const)
    await compare.same(`a code for ${phone}`, 200, toPhone(bench, phone), { door });
  for (const by of ["owner", "agent"] as const)
    await compare.same(`a code given to the ${by}`, 200, toPhone(bench, phones.several, elsewhere(), by));
  for (const phone of [phones["without a row"], "+15550100199", "555 010", "call me", "+", "( )", { of: 1 }, [null, 1]])
    await refused(bench, `a code for ${JSON.stringify(phone)}`, 403, uninvited, toPhone(bench, phone));
  for (const [n, name] of (Object.keys(fixture.callers) as CallerName[]).entries()) {
    const ask = toPhone(bench, `+1555010${1000 + n}`, elsewhere(), name);
    await refused(bench, `a code asked for by the ${name}`, 403, uninvited, ask);
  }
  const needed = `"code":"phone_required"`;
  const near = { "x-forwarded-for": "2001:db8:4e::1" };
  // None of these is counted.
  for (let n = 0; n < 3; n += 1)
    for (const body of [{}, [], { phone: " \u3000" }, { phone: null }, '"x"', "7"])
      await refused(
        bench,
        `no number in ${JSON.stringify(body)}`,
        400,
        needed,
        post(bench, code, body, "nobody", near),
      );
  for (const [name, body] of unread) await refused(bench, `a code for ${name}`, 500, failed, post(bench, code, body));
  await refused(bench, "a code for what no table holds", 500, failed, toPhone(bench, "a\u0000b"));
}

/** Three are the last of an address or a number, and ten of a place, for an hour. Those refused count as well. */
export async function askingOften(bench: Bench) {
  const { compare } = bench;
  const often = "tries often";
  for (const [name, ask, own, from, place] of [
    ["links", (who: string, at = elsewhere()) => toEmail(bench, who, {}, at), full.link, full.linkFrom, "4f"],
    ["codes", (who: string, at = elsewhere()) => toPhone(bench, who, at), full.code, full.codeFrom, "50"],
  ] as const) {
    const [known, nobody] =
      name === "links"
        ? [person[often].email, (n: number) => `nobody-${n}@example.test`]
        : [phones[often], (n: number) => `+1555010${2000 + n}`];
    for (let n = 0; n < 3; n += 1) await compare.same(`${name}, the ${n} of three`, 200, ask(known));
    for (let n = 0; n < 2; n += 1) await refused(bench, `${name}, one more`, 429, own, ask(known));
    const near = { "x-forwarded-for": `2001:db8:${place}::1, 10.0.0.1` };
    await refused(bench, `${name}, one more of a place`, 429, own, ask(known, near));
    for (let n = 1; n < 10; n += 1)
      await refused(bench, `${name}, the ${n} of a place`, 403, uninvited, ask(nobody(n), near));
    await refused(bench, `${name}, the eleventh of a place`, 429, from, ask(nobody(10), near));
    await refused(bench, `${name}, both are full`, 429, own, ask(known, near));
    await refused(bench, `${name}, elsewhere`, 403, uninvited, ask(nobody(10)));
  }
}

/** What a host that is set up otherwise asks of whoever it does not know. */
export async function whoMayRegister(bench: Bench) {
  const { compare } = bench;
  const throwaway = "Throwaway.example";
  const more = { disposableEmailDomains: [throwaway] };
  const blank = " ";
  const asks = async (title: string, admission: Admission, wanted: readonly (readonly [string, string | null])[]) => {
    await bench.admit(admission);
    for (const [who, word] of wanted) {
      const name = `${title}, ${who}`;
      const ask = who.includes("@") || who === blank ? toEmail(bench, who) : toPhone(bench, who);
      if (word) await refused(bench, name, 403, word, ask);
      else await compare.same(name, 200, ask);
    }
  };
  await asks("open", { mode: "open" }, [
    ["anybody@example.test", null],
    ["anybody@yopmail.com", null],
    [blank, null],
    [person.plain.email, null],
    ["+15550103000", null],
    ["call me", null],
  ]);
  await asks("open, but for a while", { mode: "open", disposableEmailMode: "enforce", ...more }, [
    ["anybody-else@example.test", null],
    ["anybody@YOPMAIL.com ", disposable],
    ["anybody@throwaway.example", disposable],
    ["any@body@throwaway.example", disposable],
    ["anybody@mail.yopmail.com", null],
    ["anybody@", null],
    ["+15550103001", null],
  ]);
  await asks("invited, but for a while", { mode: "invitation", disposableEmailMode: "enforce", ...more }, [
    [invitedForAWhile, disposable],
    ["nobody@example.test", uninvited],
    [invited, null],
    [person["in a later generation"].email, null],
    ["+15550103002", uninvited],
    [phones.plain, null],
  ]);
  await bench.admit();
}

const requested: Caught = {
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: "NEW.event_type = 'auth.magic-link.requested'",
};
const told = keeping("notification_outbox");

/** The host dies before what was asked for is kept, before it is told to whoever sends it, and after that. */
export async function lostRequests(bench: Bench) {
  const { compare, databases } = bench;
  const typescript = databases.on("typescript", "auth");
  const kept = async (title: string, table: string, name: keyof typeof phones, wanted: number) => {
    const sql = `SELECT count(*) FROM ${table} WHERE user_id = $1`;
    const { rows } = await databases.on("native", "auth").query<{ count: string }>(sql, [person[name].user]);
    compare.note(title, Number(rows[0]!.count) === wanted ? null : `kept ${rows[0]!.count}`);
  };
  for (const [name, isStored, keeps] of [
    ["crash token", false, 0],
    ["crash event", false, 1],
    ["crash commit", true, 1],
  ] as const) {
    for (const [what, table, ask, tells] of [
      ["link", "identity_magic_link_tokens", toEmail(bench, person[name].email), requested],
      ["code", "identity_phone_code_tokens", toPhone(bench, phones[name]), told],
    ] as const) {
      const title = `${name} of a ${what}`;
      const dies = keeps === 0 ? keeping(table) : isStored ? committing(tells) : tells;
      const undo = isStored ? null : await trap(typescript, true, dies);
      await compare.alone(`${title} on the other side`, "typescript", ask, "front", isStored ? 200 : 500);
      await undo?.();
      await strike(bench, "auth", title, ask, dies, isStored);
      await kept(title, table, name, keeps);
      const again = what === "link" ? toEmail(bench, person[name].email) : toPhone(bench, phones[name]);
      await compare.same(`${title}, again`, 200, again);
      await kept(`${title}, again`, table, name, keeps + 1);
    }
  }
}

const links = `SELECT (to_jsonb(row) - 'token_hash' - 'delivery_token')::text || ' ' ||
    (encode(sha256(delivery_token::bytea), 'hex') = token_hash) || ' ' || (delivery_token ~ '^magic_[0-9a-f]{36}$') AS row
  FROM identity_magic_link_tokens row ORDER BY created_at, token_id`;
/** One that was used is told no more. */
const unused = "delivery_code IS NOT NULL AND created_at > now() - interval '1 hour' AND phone NOT LIKE '+1555020%'";
const codes = `SELECT (to_jsonb(row) - 'code_hash' - 'delivery_code')::text || ' ' ||
    (encode(sha256((phone || ':' || delivery_code)::bytea), 'hex') = code_hash) || ' ' ||
    (delivery_code ~ '^[1-9][0-9]{5}$') AS row
  FROM identity_phone_code_tokens row WHERE ${unused} ORDER BY created_at, token_id`;
/** Of a message everything but the code, which is the one that was kept, and the trace, which is the row's own. */
const messages = `SELECT regexp_replace(
      replace((to_jsonb(row) - 'outbox_id' - 'delivery_id')::text, tokens.delivery_code, 'the code'),
      '(correlationId[^0-9a-f]+)' || row.correlation_id, '\\1its own'
    ) || ' ' ||
    (delivery_id = 'notification-delivery:v1:auth%3Aphone-code%3A' || source_event_id || ':sms:1') AS row
  FROM notification_outbox row
  JOIN (SELECT * FROM identity_phone_code_tokens WHERE ${unused}) tokens ON tokens.token_id = source_event_id
  ORDER BY tokens.created_at, tokens.token_id`;

/** What both kept of all that, and that none of it is in what the native host tells others. */
export async function storedRequests({ compare, databases, hosts }: Bench) {
  for (const [name, sql] of [
    ["links", links],
    ["codes", codes],
    ["messages", messages],
  ] as const) {
    const rows = await compare.rows(name, (side) => databases.on(side, "auth"), sql);
    compare.note(name, rows > 3 ? null : "are too few");
    for (const side of sides) {
      const { rows } = await databases.on(side, "auth").query<{ row: string }>(sql);
      const odd = rows.filter(({ row }) => !/\}(?: true){1,2}$/u.test(row));
      compare.note(name, odd.length === 0 ? null : `${odd.length} on ${side} do not fit what they were made of`);
    }
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const) {
    compare.note(name, /\bmagic_[0-9a-f]/u.test(text) ? "hold what lets somebody in" : null);
    for (const secret of ["Your Chase Sets", "yopmail", "%2B1555", "+1555", "elsewhere", "/sell"])
      compare.note(name, text.includes(secret) ? `hold ${secret}` : null);
  }
}

/** Many ask for the same person at once, half of them at either host, which count together. */
export async function rushOfRequests(bench: Bench) {
  const { compare, databases } = bench;
  const name = "race of one";
  const { email, user } = person[name];
  for (const [what, table, ask] of [
    ["links", "identity_magic_link_tokens", () => toEmail(bench, email)],
    ["codes", "identity_phone_code_tokens", () => toPhone(bench, phones[name])],
  ] as const) {
    const answers = await atOnce(bench, `many ${what}`, [200, 429], Array.from({ length: 12 }, ask));
    const given = answers.filter(({ status }) => status === 200).length;
    compare.note(`many ${what}`, given === 3 ? null : `gives ${given}`);
    const sql = `SELECT count(*) FROM ${table} WHERE user_id = $1`;
    const { rows } = await databases.on("native", "auth").query<{ count: string }>(sql, [user]);
    compare.note(`many ${what}`, Number(rows[0]!.count) === given ? null : `keeps ${rows[0]!.count}`);
  }
}
