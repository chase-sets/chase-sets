import { randomBytes } from "node:crypto";
import { signCanonicalPayload } from "@chase-sets/platform-runtime/signed-payload";
import { identityEvent, made, recorded, type Loss } from "./auth-codes";
import { admitted, founders } from "./auth-links";
import { begun, lose } from "./auth-new-passkeys";
import { somebody } from "./auth-password-change";
import { committing, elsewhere, inserted, isIssued, keeping, post, refused } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import type { CallerName } from "./callers";
import { readable, type Answer, type Ask, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { consentKeys } from "./hosts";
import { ago, day, minute } from "./times";
import { happened, off, on } from "./user-history";

const path = "/register";
const consent = "/registration-consent";
const doors = ["front", "back"] as const satisfies readonly Door[];
const code = (text: string) => `"code":"${text}"`;
const reason = (text: string) => `"reason":"${text}"`;
const uninvited = code("registration_admission_required");
const taken = code("email_already_taken");
const failed = `"error"`;
/** Everybody here is at an address that begins with this. */
const ours = "enrolled-";
const attached = "password-credential-attached";
const enabled = "auth-method-enabled";

/** None of these may be logged. */
const passwords: string[] = [];
const password = () => {
  const one = `Parity-${randomBytes(9).toString("hex")}`;
  passwords.push(one);
  return one;
};
let newcomers = 0;
/** An address nobody has yet. */
const nobodys = () => `${ours}${(newcomers += 1)}@example.test`;

type Requirement = Readonly<{ policyKey: string; version: string; href: string }>;
type Resolution = Readonly<{
  bundleKey: string;
  requirements: readonly Requirement[];
  resolvedAt: string;
  signature?: unknown;
}>;
export type AgreedOf = (side: Side) => unknown;

/** What each side says has to be agreed to. It is of another moment on each. */
export async function toAgree(bench: Bench, name: string, door: Door = "front", by: CallerName = "nobody") {
  const answers = await bench.compare.same(name, 200, bench.at(consent, by), {
    door,
    told: ({ text }: Answer) => readable(text).replace(/(?<="signature":")[A-Za-z0-9_-]{43}(?=")/u, "signed"),
  });
  const agreed: AgreedOf = (side) => ({ resolution: answers[side].json<Resolution>(), affirmed: false });
  return agreed;
}

/** One that we signed, of another time or with something to agree to. */
export function signed(change: Partial<Resolution> = {}, key: string = consentKeys.current): Resolution {
  const { bundleKey, requirements, resolvedAt }: Resolution = {
    bundleKey: "registration",
    requirements: [],
    resolvedAt: new Date().toISOString(),
    ...change,
  };
  const listed = requirements.map(({ href, policyKey, version }) => ({ href, policyKey, version }));
  const signature = signCanonicalPayload(JSON.stringify({ bundleKey, requirements: listed, resolvedAt }), key);
  return { bundleKey, requirements, resolvedAt, signature };
}

let turn = 0;
type More = Readonly<{ by?: CallerName; body?: object; agreed?: AgreedOf; headers?: Readonly<Record<string, string>> }>;
/** What the page sends, with what one host gave to agree to. The hosts give it in turn. */
export async function registers(bench: Bench, email: unknown, more: More = {}): Promise<(side: Side) => Ask> {
  const { by = "nobody", body, headers = elsewhere() } = more;
  const agreed = more.agreed ?? (await toAgree(bench, "what is agreed to", doors[(turn += 1) % 2]));
  return (side) => post(bench, path, { email, registrationConsent: agreed(side), ...body }, by, headers);
}

/** What Auth knows of whoever has an address, before its projections have read of them. */
async function mirrored({ compare, databases }: Bench, name: string, email: string, wanted: string) {
  const sql = `SELECT concat_ws(' ',
      (SELECT count(*) FROM auth_identity_users WHERE primary_email = $1 AND status = 'active'),
      (SELECT count(*) FROM auth_identity_user_emails WHERE email = $1 AND NOT is_verified),
      (SELECT count(*) FROM auth_identity_user_memberships memberships JOIN auth_identity_users users USING (user_id)
        WHERE users.primary_email = $1 AND memberships.role_key = 'owner'),
      (SELECT count(*) FROM identity_password_credentials credentials
        JOIN auth_identity_users users ON users.user_id = credentials.user_id
          AND users.password_credential_id = credentials.credential_id
        WHERE users.primary_email = $1)) AS row`;
  const { rows } = await databases.on("native", "auth").query<{ row: string }>(sql, [email]);
  compare.note(name, rows[0]?.row === wanted ? null : `is known as ${rows[0]?.row}, not ${wanted}`);
}
const whole = "1 1 1 1";
/** Takes from both sides what Auth knows of an address, as if it had not read of it. */
async function unread({ databases }: Bench, email: string) {
  for (const side of sides)
    await databases.on(side, "auth").query("DELETE FROM auth_identity_user_emails WHERE email = $1", [email]);
}
/** Whoever registered with an address, on each side. */
async function registered({ databases }: Bench, email: string) {
  const sql = "SELECT user_id FROM auth_identity_users WHERE primary_email = $1";
  const found = await Promise.all(
    sides.map((side) => databases.on(side, "auth").query<{ user_id: string }>(sql, [email])),
  );
  return (side: Side) => found[sides.indexOf(side)]?.rows[0]?.user_id ?? "";
}
/** What was recorded in Identity about whoever registered with an address. */
async function told(bench: Bench, name: string, email: string, wanted: readonly string[]) {
  const sql = "SELECT user_id FROM auth_identity_users WHERE primary_email = $1";
  const { rows } = await bench.databases.on("native", "auth").query<{ user_id: string }>(sql, [email]);
  await recorded(bench, name, rows[0]?.user_id ?? "", wanted);
}

export async function agreeing(bench: Bench) {
  for (const by of ["nobody", "owner", "agent", "checkout guest", "expired session"] as const)
    for (const door of doors) await toAgree(bench, `what to agree to, ${by}, ${door}`, door, by);
  await bench.admit({ mode: "open" });
  // What one host gave is taken by the other.
  for (const [n, door] of doors.entries()) {
    const email = nobodys();
    const agreed = await toAgree(bench, `to agree to from the ${door}`, door);
    const ask = await registers(bench, email, { agreed, body: { password: password() } });
    await begun(bench, `agreed to from the ${door}`, ask, doors[1 - n]!);
    await made(bench, `agreed to from the ${door}`, email, 3);
  }
  const old: Requirement = { policyKey: "terms-of-service", version: "1.0", href: "/terms" };
  for (const [name, resolution] of [
    ["signed with the key from before", signed({}, consentKeys.previous)],
    ["signed almost a day ago", signed({ resolvedAt: ago(day - 10 * minute) })],
    ["signed a little ahead", signed({ resolvedAt: new Date(Date.now() + 4 * minute).toISOString() })],
    ["signed at another offset", signed({ resolvedAt: new Date().toISOString().replace("Z", "+00:00") })],
  ] as const) {
    const email = nobodys();
    const agreed = () => ({ resolution, affirmed: true });
    await begun(bench, name, await registers(bench, email, { agreed }), doors[(turn += 1) % 2]);
    await made(bench, name, email, 3);
  }

  const now = signed();
  const other = "registration_consent_not_server_minted";
  const over = "registration_consent_expired";
  for (const [name, sent, status, words] of [
    ["nothing", undefined, 400, reason("absent")],
    ["null", null, 400, reason("absent")],
    ["a word", "yes", 400, reason("malformed")],
    ["a list", [], 400, reason("malformed")],
    ["an answer alone", { affirmed: true }, 400, reason("malformed")],
    ["no answer", { resolution: now }, 400, reason("malformed")],
    ["an answer in words", { resolution: now, affirmed: "true" }, 400, reason("malformed")],
    ["more than is known", { resolution: now, affirmed: true, more: 1 }, 400, reason("malformed")],
    ["more within it", { resolution: { ...now, more: 1 }, affirmed: true }, 400, reason("malformed")],
    ["another bundle", { resolution: { ...now, bundleKey: "checkout" }, affirmed: true }, 400, reason("malformed")],
    ["no list", { resolution: { ...now, requirements: {} }, affirmed: true }, 400, reason("malformed")],
    [
      "one that is not whole",
      { resolution: { ...now, requirements: [{ ...old, href: " " }] }, affirmed: true },
      400,
      reason("malformed"),
    ],
    ["no time", { resolution: { ...now, resolvedAt: "soon" }, affirmed: true }, 400, reason("malformed")],
    ["a day", { resolution: { ...now, resolvedAt: "2026-12-01" }, affirmed: true }, 400, reason("malformed")],
    [
      "a time of no zone",
      { resolution: { ...now, resolvedAt: "2026-12-01T00:00:00" }, affirmed: true },
      400,
      reason("malformed"),
    ],
    ["a number for a signature", { resolution: { ...now, signature: 7 }, affirmed: true }, 400, reason("malformed")],
    ["no signature", { resolution: { ...now, signature: undefined }, affirmed: true }, 400, reason("unsigned")],
    ["an empty signature", { resolution: { ...now, signature: "" }, affirmed: true }, 400, reason("unsigned")],
    [
      "another signature",
      { resolution: { ...now, signature: "x".repeat(43) }, affirmed: true },
      400,
      reason("signature-invalid"),
    ],
    ["another key", { resolution: signed({}, "another"), affirmed: true }, 400, reason("signature-invalid")],
    [
      "another time than was signed",
      { resolution: { ...now, resolvedAt: "2026-12-01T00:00:00.000Z" }, affirmed: true },
      400,
      reason("signature-invalid"),
    ],
    [
      "a text that was not signed",
      { resolution: { ...now, requirements: [old] }, affirmed: true },
      400,
      reason("signature-invalid"),
    ],
    [
      "one that is too old",
      { resolution: signed({ resolvedAt: new Date(Date.now() - day - minute).toISOString() }), affirmed: true },
      400,
      reason("stale"),
    ],
    [
      "one from later on",
      { resolution: signed({ resolvedAt: new Date(Date.now() + 6 * minute).toISOString() }), affirmed: true },
      400,
      reason("not-yet-valid"),
    ],
    [
      "a text that is not agreed to",
      { resolution: signed({ requirements: [old] }), affirmed: false },
      400,
      reason("unaffirmed"),
    ],
    [
      "a text that nobody asks for",
      { resolution: signed({ requirements: [old] }), affirmed: true },
      400,
      reason("superseded"),
    ],
  ] as const satisfies readonly (readonly [string, unknown, number, string])[]) {
    const email = nobodys();
    const secret = password();
    for (const door of doors) {
      const ask = await registers(bench, email, { agreed: () => sent, body: { password: secret } });
      await refused(bench, `agreeing to ${name}, ${door}`, status, words, ask, door);
    }
    await made(bench, `agreeing to ${name}`, email, 0);
    await mirrored(bench, `agreeing to ${name}`, email, "0 0 0 0");
  }
  const absent = await registers(bench, nobodys(), { agreed: () => undefined });
  await refused(bench, "what it is refused as", 400, code(other), absent);
  const stale = signed({ resolvedAt: new Date(Date.now() - 2 * day).toISOString() });
  const agreed = () => ({ resolution: stale, affirmed: true });
  await refused(bench, "what an old one is refused as", 400, code(over), await registers(bench, nobodys(), { agreed }));

  // Whoever registered agreed to nothing, so they cannot register again with something.
  const email = nobodys();
  await begun(bench, "somebody who agreed to nothing", await registers(bench, email));
  await unread(bench, email);
  const something = () => ({ resolution: signed({ requirements: [old] }), affirmed: true });
  const again = await registers(bench, email, { agreed: something });
  const disagrees = code("registration_operation_consent_disagreement");
  await refused(bench, "somebody who agrees to something else", 409, disagrees, again);
  await bench.admit();
}

export async function registering(bench: Bench) {
  const { compare } = bench;
  const alone = nobodys();
  const chosen = { password: password() };
  for (const door of doors)
    await refused(
      bench,
      `not asked in, ${door}`,
      403,
      uninvited,
      await registers(bench, alone, { body: chosen }),
      door,
    );
  await refused(bench, "not asked in, without an address", 403, uninvited, await registers(bench, undefined));
  await made(bench, "not asked in", alone, 0);
  const waited = nobodys();
  await admitted(bench, waited, 89);
  await begun(bench, "let in by the waitlist", await registers(bench, waited, { body: chosen }));
  await made(bench, "let in by the waitlist", waited, 3);
  await founders(bench, "let in by the waitlist", waited, 1);

  const throwaway = "throwaway.example";
  await bench.admit({ mode: "open", disposableEmailMode: "enforce", disposableEmailDomains: [throwaway] });
  const passing = await registers(bench, `anybody@${throwaway}`, { body: chosen });
  await refused(bench, "at an address for a while", 403, code("disposable_email_domain"), passing);

  await bench.admit({ mode: "open" });
  for (const [name, more, door] of [
    ["with a password", { body: { password: password() } }, "front"],
    ["with a password, behind", { body: { password: password() } }, "back"],
    ["without a password", {}, "front"],
    ["without a password, behind", {}, "back"],
    ["with an empty password", { body: { password: "" } }, "front"],
    ["with a password that is a number", { body: { password: 8_146_209_753_318_642 } }, "front"],
    [
      "with every name",
      { body: { password: password(), displayName: "  Parity Enrolled\u00a0", givenName: " Pari ", familyName: "Ty" } },
      "front",
    ],
    ["with names that are numbers", { body: { displayName: 7_001, givenName: 1, familyName: 0 } }, "back"],
    ["with empty names", { body: { displayName: " ", givenName: "", familyName: null } }, "front"],
    ["with more than is asked", { body: { accountId: "acc_other", userId: "usr_other", role: "platform" } }, "front"],
    // Whoever is signed in gets nothing by it.
    ["by the owner", { by: "owner", body: { password: password() } }, "front"],
    ["by a guest", { by: "checkout guest" }, "back"],
    ["by an agent", { by: "agent" }, "front"],
  ] as const satisfies readonly (readonly [string, More, Door])[]) {
    const email = nobodys();
    const body: Readonly<Record<string, unknown>> = "body" in more ? more.body : {};
    const hasOne = Boolean(body.password);
    await begun(bench, name, await registers(bench, ` ${email.toUpperCase()}\u3000`, more), door);
    await made(bench, name, email, 3);
    await founders(bench, name, email, 0);
    await mirrored(bench, name, email, hasOne ? whole : "1 1 1 0");
    await told(bench, name, email, ["created", ...(hasOne ? [enabled, attached] : [])]);
    for (const at of doors)
      await refused(bench, `${name}, again, ${at}`, 409, taken, await registers(bench, email, more), at);
    if (hasOne) {
      const signIn = post(bench, "/password-sign-in", { email, password: body.password });
      const { native, typescript } = await compare.ask(signIn, door === "front" ? "back" : "front");
      const isIn = [native, typescript].every(({ status, text }) => status === 200 && isIssued(text));
      compare.note(name, isIn ? null : "is not let in by what they chose");
    }
  }

  const long = await registers(bench, nobodys(), { body: { more: "x".repeat(65_536) } });
  const { text } = await compare.alone("too much is sent", "native", long("native"), "front", 413);
  compare.note("too much is sent", text.includes(code("payload_too_large")) ? null : "says otherwise");
  await bench.admit();
}

export async function refusedRegistering(bench: Bench) {
  await bench.admit({ mode: "open" });
  // Three in an hour from one place. What is too weak is not one of them.
  const near = { "x-forwarded-for": "2001:db8:5c::1" };
  const email = nobodys();
  for (const [name, weak, words] of [
    ["short", "Parity-1", code("password_too_short")],
    ["common", "P a s s w o r d !!!", code("password_too_common")],
  ] as const)
    for (let n = 0; n < 4; n += 1) {
      const ask = await registers(bench, email, { headers: near, body: { password: weak } });
      await refused(bench, `a password that is ${name}, ${n}`, 400, words, ask, doors[n % 2]);
    }
  for (let n = 0; n < 3; n += 1) {
    const ask = await registers(bench, nobodys(), { headers: near, agreed: () => undefined });
    await refused(bench, `one of three, ${n}`, 400, reason("absent"), ask, doors[n % 2]);
  }
  const full = `"surface":"auth.register.ip"`;
  const right = await registers(bench, email, { headers: near, body: { password: password() } });
  for (const door of doors) await refused(bench, `a fourth, ${door}`, 429, full, right, door);
  await made(bench, "a fourth", email, 0);
  await begun(bench, "the same elsewhere", await registers(bench, email));

  for (const [name, body] of [
    ["nothing", {}],
    ["a list", []],
    ["a text", '"x"'],
    ["a number", "7"],
  ] as const)
    await refused(bench, `${name} is sent`, 400, reason("absent"), post(bench, path, body));
  for (const [name, body] of [
    ["no JSON", "{"],
    ["an empty body", ""],
    ["null", "null"],
  ] as const)
    await refused(bench, `${name} is sent`, 500, failed, post(bench, path, body));
  for (const [name, address] of [
    ["no address", undefined],
    ["an empty address", " \u3000"],
  ] as const) {
    const ask = await registers(bench, address, { body: { password: password() } });
    await refused(bench, name, 500, failed, ask);
  }

  await begun(bench, "a name", await registers(bench, nobodys(), { body: { displayName: "Parity Signpost" } }));
  for (const [name, displayName, status, words] of [
    ["with a control character", "Parity\u0007Sign", 400, code("text_control_character")],
    ["with an override", "Parity \u202engis", 400, code("text_direction_override")],
    ["with a link", "Parity http://elsewhere.example.test", 400, code("text_unsafe_link")],
    ["that somebody has", " parity\u3000 SIGNPOST ", 409, code("display_name_already_taken")],
  ] as const)
    for (const door of doors) {
      const email = nobodys();
      const ask = await registers(bench, email, { body: { displayName, password: password() } });
      await refused(bench, `a name ${name}, ${door}`, status, words, ask, door);
      await made(bench, `a name ${name}, ${door}`, email, 0);
      await mirrored(bench, `a name ${name}, ${door}`, email, "0 0 0 0");
      await begun(bench, `another name after it, ${name}, ${door}`, await registers(bench, email), door);
    }

  // Whoever has the address signs in.
  const known = await somebody(bench, {});
  for (const door of doors) {
    const ask = await registers(bench, known.email.toUpperCase(), { body: { password: password() } });
    await refused(bench, `somebody Auth knows, ${door}`, 409, taken, ask, door);
  }

  // Auth has not read of somebody who has just registered. What they chose shows that it is them.
  for (const door of doors) {
    const [email, own] = [nobodys(), password()];
    const name = `registered a moment ago, ${door}`;
    await begun(bench, name, await registers(bench, email, { body: { password: own, displayName: `Parity ${door}` } }));
    await unread(bench, email);
    for (const [how, body] of [
      ["with another password", { password: password() }],
      ["without a password", {}],
    ] as const)
      await refused(bench, `${name}, ${how}`, 409, taken, await registers(bench, email, { body }), door);
    await begun(bench, `${name}, once more`, await registers(bench, email, { body: { password: own } }), door);
    await made(bench, `${name}, once more`, email, 3);
    await mirrored(bench, `${name}, once more`, email, whole);
    await told(bench, `${name}, once more`, email, ["created", enabled, attached]);
    await unread(bench, email);
    const users = await registered(bench, email);
    await happened(bench, users, [off("password")]);
    const withOneThatIsOff = await registers(bench, email, { body: { password: own } });
    await refused(bench, `${name}, switched off since`, 409, taken, withOneThatIsOff, door);
    await happened(bench, users, [on("password")]);
    const aside = `UPDATE identity_password_credentials SET set_aside_at = '2026-12-01'
      WHERE user_id = (SELECT user_id FROM auth_identity_users WHERE primary_email = $1)`;
    for (const side of sides) await bench.databases.on(side, "auth").query(aside, [email]);
    const setAside = await registers(bench, email, { body: { password: own } });
    await refused(bench, `${name}, set aside since`, 409, taken, setAside, door);
  }
  const bare = nobodys();
  await begun(bench, "without a password a moment ago", await registers(bench, bare));
  await unread(bench, bare);
  for (const body of [{}, { password: password() }])
    await refused(bench, "without a password a moment ago, again", 409, taken, await registers(bench, bare, { body }));
  await bench.admit();
}

const claimed = identityEvent("registration-operation.claimed");
const stored = identityEvent(`user.${attached}`);
const tokens = keeping("identity_session_tokens");

/** The host dies at each step. What they chose lets them go on where Auth has not read of them yet. */
export async function lostRegistering(bench: Bench) {
  const before = (what: string, table: string): Loss => [
    `before ${what}`,
    "auth",
    keeping(table),
    false,
    keeping(table),
  ];
  for (const [loss, left, goesOn] of [
    [["before somebody new with a password is stored", "identity", claimed, false, claimed], 0, true],
    [["before Identity knows that they have a password", "identity", stored, false, stored], 3, false],
    [before("the password they chose is stored", "identity_password_credentials"), 3, false],
    [before("Auth knows of their account", "auth_identity_accounts"), 3, true],
    [before("Auth knows of them by a password", "auth_identity_users"), 3, true],
    [before("Auth knows of their address", "auth_identity_user_emails"), 3, true],
    [before("Auth knows that the account is theirs", "auth_identity_user_memberships"), 3, false],
    [["before they are signed in by registering", "auth", inserted, false, inserted], 3, false],
    [["before it is said that they registered", "auth", committing(tokens), true, null], 3, false],
  ] as const satisfies readonly (readonly [Loss, number, boolean])[]) {
    // A host that died starts as it was set up at first.
    await bench.admit({ mode: "open" });
    const [name] = loss;
    const [email, own] = [nobodys(), password()];
    await lose(bench, loss, await registers(bench, email, { body: { password: own } }));
    await made(bench, name, email, left);
    await bench.admit({ mode: "open" });
    const next = await registers(bench, email, { body: { password: own } });
    if (goesOn) {
      await begun(bench, `${name}, the next one`, next);
      await mirrored(bench, `${name}, the next one`, email, whole);
    }
    // They are somebody already, and get in by a link.
    else await refused(bench, `${name}, the next one`, 409, taken, next);
    await made(bench, `${name}, the next one`, email, 3);
  }
  await bench.admit();
}

/** Without a key of its own each host makes the same one, but never of a secret everybody can read. */
export async function withoutAKey(bench: Bench) {
  const { compare, databases, restart } = bench;
  const unset = { REGISTRATION_ADMISSION_MODE: "open", REGISTRATION_CONSENT_SIGNING_SECRET: " " };
  const setting = "REGISTRATION_CONSENT_SIGNING_SECRET";
  process.env[setting] = unset[setting];
  try {
    await bench.admit({ mode: "open" });
    await restart(unset);
    for (const [n, door] of doors.entries()) {
      const name = `to agree to with a key that is made, ${door}`;
      const email = nobodys();
      const agreed = await toAgree(bench, name, door);
      const ask = await registers(bench, email, { agreed, body: { password: password() } });
      await begun(bench, name, ask, doors[1 - n]!);
      await made(bench, name, email, 3);
    }
    const before = nobodys();
    const old = () => ({ resolution: signed({}, consentKeys.previous), affirmed: false });
    await begun(bench, "signed before a key is made", await registers(bench, before, { agreed: old }));
    await made(bench, "signed before a key is made", before, 3);
    const another = () => ({ resolution: signed(), affirmed: false });
    const nobody = await registers(bench, nobodys(), { agreed: another });
    await refused(bench, "signed with a key that is not set", 400, reason("signature-invalid"), nobody);
  } finally {
    process.env[setting] = consentKeys.current;
  }

  const known = { PLATFORM_INTERNAL_AUTH_SECRET: "dev-platform-internal-auth-secret" };
  await restart({ ...unset, ...known, DEPLOYMENT_ENVIRONMENT: "staging" });
  await compare.alone("to agree to without a key", "native", bench.at(consent, "nobody"), "front", 500);
  const agreed = () => ({ resolution: signed(), affirmed: false });
  const email = nobodys();
  const tries = "SELECT count(*) || ' ' || coalesce(sum(attempts), 0) AS row FROM auth_attempt_counts";
  const counted = async () => (await databases.on("native", "auth").query<{ row: string }>(tries)).rows[0]!.row;
  const before = await counted();
  const ask = await registers(bench, email, { agreed, body: { password: password() } });
  await compare.alone("without a key", "native", ask("native"), "front", 500);
  compare.note("without a key", (await counted()) === before ? null : "is counted");
  await made(bench, "without a key", email, 0);

  await restart({ CHASE_SETS_RUNTIME_PROFILE: "landing", REGISTRATION_ADMISSION_MODE: "open" });
  const closed = await compare.alone("before the launch", "native", ask("native"), "front", 403);
  compare.note("before the launch", closed.text.includes(code("registration_disabled")) ? null : "says otherwise");
  await bench.admit();
}

/** What both know of whoever registered, and that none of it is in what the native host tells others. */
export async function storedRegistering({ compare, databases, hosts }: Bench) {
  const people = `(SELECT user_id FROM auth_identity_users WHERE primary_email LIKE '${ours}%')`;
  const all = (table: string, order: string, but = "", where = `user_id IN ${people}`) =>
    `SELECT (to_jsonb(row)${but})::text AS row FROM ${table} row WHERE ${where} ORDER BY ${order}`;
  const named = `(SELECT primary_email FROM auth_identity_users users WHERE users.user_id = row.user_id)`;
  const accounts = `account_id IN (SELECT account_id FROM auth_identity_user_memberships WHERE user_id IN ${people})`;
  for (const [name, sql, least] of [
    ["people", all("auth_identity_users", "primary_email"), 30],
    ["addresses", all("auth_identity_user_emails", "email"), 30],
    ["memberships", all("auth_identity_user_memberships", named), 30],
    ["accounts", all("auth_identity_accounts", "display_name, account_id", "", accounts), 30],
    ["passwords", all("identity_password_credentials", named, " - 'secret_hash'"), 15],
  ] as const) {
    const rows = await compare.rows(`who registered: ${name}`, (side) => databases.on(side, "auth"), sql);
    compare.note(`who registered: ${name}`, rows >= least ? null : `are ${rows}`);
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...passwords, ...Object.values(consentKeys), ours, "Enrolled", "Signpost"])
      compare.note(name, text.includes(secret) ? "hold something of a registration" : null);
}

/** Many at once, half of them at either host. */
export async function rushOfRegistering(bench: Bench) {
  const { compare } = bench;
  await bench.admit({ mode: "open" });
  const letIn = (answers: readonly Answer[]) => answers.filter(({ status }) => status === 201).length;
  const asks = async (email: string, choose: () => string) => {
    const each: Ask[] = [];
    for (let n = 0; n < 6; n += 1)
      each.push((await registers(bench, email, { body: { password: choose() } }))("native"));
    return each;
  };
  const [one, own] = [nobodys(), password()];
  const same = await atOnce(bench, "one person, many times", [201, 409, 500], await asks(one, () => own));
  compare.note("one person, many times", letIn(same) > 0 ? null : "registers nobody");
  await made(bench, "one person, many times", one, 3);

  const other = nobodys();
  const many = await atOnce(bench, "one address, many people", [201, 409, 500], await asks(other, password));
  compare.note("one address, many people", letIn(many) === 1 ? null : `lets in ${letIn(many)}`);
  await made(bench, "one address, many people", other, 3);
  await mirrored(bench, "one address, many people", other, whole);
  await bench.admit();
}
