import { administers, credential, invented, manages, more, others, owned, session } from "./auth-fixtures";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { sides } from "./databases";
import { happened, off, on, system, type Step } from "./user-history";

export const all = "/sessions";
export const current = "/session";
export const currentStaff = "/admin/session";
export const passkeys = "/passkeys";
export const password = "/password";
export const providers = "/social/providers";
export const of = (sessionId: string) => `${all}/${sessionId}`;

type Row = Readonly<Record<string, unknown>>;
type Page = Readonly<{ items: readonly Row[]; total: number; count: number }>;

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** What a page holds: its total and how many are on it. */
function holds({ compare }: Bench, title: string, told: Page, total: number, count: number) {
  const is = [told.total, told.count, told.items.length];
  compare.note(title, same(is, [total, count, count]) ? null : `are ${is}`);
}

export async function own(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, total, count] of [
    ["", owned, owned],
    ["?limit=2", owned, 2],
    ["?limit=2&offset=5", owned, 1],
    ["?status=active", 2, 2],
    ["?status=expired", 2, 2],
    ["?status=revoked", 1, 1],
    ["?status=", owned, owned],
    ["?status=Active", 0, 0],
    // Whatever they search for or name, it is their own.
    ["?search=nobody", owned, owned],
    ["?search=phone_code&status=expired", 2, 2],
    [`?userId=${id("usr", 3)}&user_id=${id("usr", 3)}&accountId=${accounts.stranger}`, owned, owned],
  ] as const)
    for (const caller of ["owner", "owner by bearer"] as const) {
      const title = `sign-ins${query} of the ${caller}`;
      const { native } = await compare.same(title, 200, at(`${all}${query}`, caller));
      const told = native.json<Page>();
      holds(bench, title, told, total, count);
      compare.note(title, told.items.every(({ user_id }) => user_id === id("usr", 1)) ? null : "are another's");
    }
  const title = "sign-ins of an agent that manages the account";
  const { native } = await compare.same(title, 200, at(all, "nobody", { headers: manages }));
  holds(bench, title, native.json<Page>(), owned, owned);
  const [newest] = native.json<Page>().items;
  const shown = [newest?.session_id, newest?.user_display_name, newest?.account_display_name, newest?.account_name];
  const wanted = [session.current, invented.juniper, invented.cards, invented.legal];
  compare.note(title, same(shown, wanted) ? null : `begin with ${JSON.stringify(shown)}`);
  compare.note(title, native.text.includes("generation") ? "tell the generation" : null);
  await compare.same("sign-ins of a stranger", 200, at(all, "stranger"));
}

/** An agent acts for the member that linked it, whatever the member's role is. */
export async function agentOfAnAdministrator(bench: Bench) {
  const { compare, at } = bench;
  const theirs = session["of the platform admin"];
  for (const query of ["", "?search=Juniper", `?user_id=${id("usr", 1)}`, "?status=active&limit=500"]) {
    const title = `sign-ins${query} of a platform admin's agent`;
    const { native } = await compare.same(title, 200, at(`${all}${query}`, "nobody", { headers: administers }));
    const told = native.json<Page>();
    holds(bench, title, told, 1, 1);
    compare.note(title, told.items[0]?.session_id === theirs ? null : "are another's");
  }
  for (const [name, sessionId] of Object.entries(session)) {
    const status = sessionId === theirs ? 200 : 404;
    const ask = at(of(sessionId), "nobody", { headers: administers });
    await compare.same(`a sign-in ${name}, to a platform admin's agent`, status, ask);
  }
}

export async function everybody(bench: Bench) {
  const { compare, at } = bench;
  const every = owned + others + more;
  const page = async (query: string, total: number, count: number) => {
    const title = `everybody's sign-ins${query}`;
    const { native } = await compare.same(title, 200, at(`${all}${query}`, "platform admin"));
    holds(bench, title, native.json<Page>(), total, count);
  };
  for (const [query, total, count] of [
    ["", every, 50],
    ["?limit=500", every, every],
    ["?limit=501", every, every],
    ["?limit=3&offset=3", every, 3],
    ["?limit=2.9&offset=1.9", every, 2],
    ["?limit=0", every, 50],
    ["?limit=-1", every, 1],
    ["?limit=ten&offset=ten", every, 50],
    ["?limit=0x10", every, 16],
    ["?limit=%201e1%20", every, 10],
    ["?limit=Infinity", every, 50],
    ["?limit=5&limit=6", every, 5],
    ["?offset=50", every, every - 50],
    ["?offset=-5&limit=2", every, 2],
    ["?offset=99999", every, 0],
    ["?status=revoked", 7, 7],
    ["?status=expired&limit=500", 8, 8],
    ["?search=", every, 50],
    ["?search=Juniper", owned, owned],
    [`?search=${encodeURIComponent(invented.email.toUpperCase())}`, owned, owned],
    ["?search=nobody+trading&status=expired", 8, 8],
    [`?search=${accounts.platform}`, 1, 1],
    [`?search=${session["of a user without a row"].toLowerCase()}`, 1, 1],
    [`?search=${id("usr", 99)}`, 1, 1],
    ["?search=phone_code&limit=1", more / 2, 1],
    ["?search=50%25", 1, 1],
    ["?search=under_s", 1, 1],
    ["?search=%5C", 1, 1],
    ["?search=%C3%A9clair", 1, 1],
    ["?search=%27%3B--", 0, 0],
    ["?search=%zz", 0, 0],
    ["?se%61rch=Juniper&search=nobody", owned, owned],
    ["?user_id=x&accountId=y", every, 50],
  ] as const)
    await page(query, total, count);
}

export async function one({ compare, at }: Bench) {
  for (const [name, sessionId] of Object.entries(session)) {
    const isTheirs = sessionId < session["of a stranger"];
    const missing = name === "nobodys";
    const title = `a sign-in ${name}`;
    const path = of(sessionId);
    const { native } = await compare.same(title, missing ? 404 : 200, at(path, "platform admin"));
    if (!missing) {
      const { status } = native.json<Row>();
      const wanted = { "past its end": "expired", "past its end and revoked": "revoked" }[name] ?? status;
      compare.note(title, status === wanted ? null : `is ${String(status)}`);
    }
    const status = !missing && isTheirs ? 200 : 404;
    await compare.same(`${title}, to user 1`, status, at(path, "owner"));
    await compare.same(`${title}, to their agent`, status, at(path, "nobody", { headers: manages }));
    const strangers = name === "of a stranger" ? 200 : 404;
    const told = await compare.same(`${title}, to a stranger`, strangers, at(path, "stranger"));
    if (strangers === 404) {
      const same = told.native.text === `{"error":{"code":"not_found","message":"Session not found."}}`;
      compare.note(`${title}, to a stranger`, same ? null : "is answered as one there is");
    }
  }
  for (const [name, sessionId] of [
    ["a word", "nothing"],
    ["in small letters", session.current.toLowerCase()],
    ["with a space before it", `%20${session.current}`],
    ["an escaped slash", "a%2Fb"],
    ["a user", id("usr", 1)],
    ["a long text", "s".repeat(4_000)],
  ] as const)
    for (const caller of ["owner", "platform admin"] as const)
      await compare.same(`a sign-in that is ${name}, to ${caller}`, 404, at(of(sessionId), caller));
}

/** The ways the owner can sign in, one after another, and so whether a passkey may go. */
export async function ownPasskeys(bench: Bench) {
  const { compare, at, databases } = bench;
  const user = id("usr", 1);
  type Listed = Readonly<{
    items: readonly Readonly<Record<"id" | "addedAt" | "lastUsedAt", string | null>>[];
    otherWays: readonly string[];
    canRemove: boolean;
  }>;
  const everywhere = async (sql: string, values: readonly unknown[] = [user]) => {
    for (const side of sides) await databases.on(side, "auth").query(sql, [...values]);
  };
  const add = async (n: number, change: Row = {}) => {
    for (const side of sides)
      await insert(databases.on(side, "auth"), "identity_passkey_credentials", {
        credential_id: id("pky", n),
        user_id: user,
        external_credential_id: `${credential.external}${n}`,
        label: "Passkey",
        public_key: credential.key,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
        ...change,
      });
  };
  const listed = async (title: string, otherWays: readonly string[], numbers: readonly number[] = [1]) => {
    const { native } = await compare.same(title, 200, at(passkeys, "owner"));
    const told = native.json<Listed>();
    const is = [told.canRemove, ...told.otherWays, ...told.items.map((item) => item.id)];
    const wanted = [otherWays.length > 0, ...otherWays, ...numbers.map((n) => id("pky", n))];
    compare.note(title, same(is, wanted) ? null : `is ${is.join(", ")}`);
    return told.items;
  };
  const fails = async (title: string) => {
    for (const side of sides) await compare.alone(title, side, at(passkeys, "owner"), "front", 500);
  };
  const has = async (status: "active" | "needs-confirmation" | "none") => {
    const { native } = await compare.same(`whether they have a password: ${status}`, 200, at(password, "owner"));
    compare.note(
      `whether they have a password: ${status}`,
      native.text === `{"status":"${status}"}` ? null : native.text,
    );
  };
  const links = (value: unknown) =>
    everywhere("UPDATE auth_identity_users SET social_login_links = $2::jsonb WHERE user_id = $1", [
      user,
      JSON.stringify(value),
    ]);
  const link = (providerName: string, linkedAt = "2026-12-01T00:00:00.000Z", providerSubject = "subject-1") => ({
    providerName,
    providerSubject,
    linkedAt,
  });
  const confirm = (is: boolean) =>
    everywhere("UPDATE auth_identity_user_emails SET is_verified = $2 WHERE user_id = $1", [user, is]);

  /** What Identity says of them at once, and what Auth keeps of it only later. */
  const says = async (title: string, step: Step, otherWays: readonly string[], numbers?: readonly number[]) => {
    await happened(bench, user, [step]);
    await listed(title, otherWays, numbers);
  };
  const another = id("usr", 9);

  await links([link("google")]);
  await listed("no passkey, though a login is linked", [], []);
  await links([]);
  await add(1);
  await add(90, { user_id: id("usr", 3) });
  await listed("a passkey and no other way", []);
  await has("none");
  await everywhere(
    "INSERT INTO identity_password_credentials (credential_id, user_id, secret_hash) VALUES ('pwd_1', $1, $2)",
    [user, credential.password],
  );
  await listed("a password without an address to give it with", []);
  await has("active");
  await everywhere(
    `INSERT INTO auth_identity_user_emails (email, user_id, contact_method_id, is_verified)
      VALUES ($2, $1, 'cnt_1', false)`,
    [user, invented.email],
  );
  await listed("a password and an address nobody confirmed", ["password"]);
  await confirm(true);
  await listed("a password and an address they confirmed", ["password", "magic-link"]);
  await says("a password somebody switched off", off("password", another), ["magic-link"]);
  await says("links by mail they switched off too", off("magic-link"), []);
  await says("a password that is on again", on("password"), ["password"]);
  await says("links by mail that are on again", on("magic-link"), ["password", "magic-link"]);
  const setAside = (at: string | null) =>
    everywhere("UPDATE identity_password_credentials SET set_aside_at = $2 WHERE user_id = $1", [user, at]);
  await setAside("2026-12-01T00:00:00Z");
  await listed("a password that was set aside", ["magic-link"]);
  await has("needs-confirmation");
  await setAside(null);
  await confirm(false);
  await everywhere("DELETE FROM identity_password_credentials WHERE user_id = $1");
  await listed("an address nobody confirmed", []);
  await confirm(true);
  await listed("an address they confirmed", ["magic-link"]);
  await confirm(false);

  for (const [name, value, otherWays] of [
    ["with Google", [link("google")], ["google"]],
    ["with a company that is off", [link("facebook")], []],
    ["with both", [link("facebook"), link("google")], ["google"]],
    ["with Google twice", [link("google"), link("google")], ["google"]],
    ["with one of another spelling", [link("Google")], []],
    ["that is none", [{}, "google", 1, ["google"]], []],
    ["and no list of them", null, []],
    ["and a word for a list", "google", []],
  ] as const) {
    await links(value);
    await listed(`a login linked ${name}`, otherWays);
  }
  for (const [name, value] of [
    ["nothing among them", [link("google"), null]],
    ["one that is not in a list", link("google")],
    ["a number for a list", 1],
  ] as const) {
    await links(value);
    await fails(`linked logins with ${name}`);
    await confirm(true);
    await fails(`linked logins with ${name}, and an address`);
    await confirm(false);
  }

  const [before, after] = ["2026-12-02T00:00:00.123Z", "2026-12-02T00:00:00.124Z"];
  const proven = (at: string, endedEarlier: boolean) =>
    everywhere(
      `INSERT INTO auth_first_contact_proofs (user_id, proven_at, ended_earlier) VALUES ($1, $2, $3)
        ON CONFLICT (user_id) DO UPDATE SET proven_at = $2, ended_earlier = $3`,
      [user, at, endedEarlier],
    );
  for (const [name, value, otherWays] of [
    ["before it", [link("google", before)], []],
    ["after it", [link("google", after)], ["google"]],
    ["before it, and again after it", [link("google", before), link("google", after)], []],
    ["after it, and again before it", [link("google", after), link("google", before)], ["google"]],
    ["before it, and another after it", [link("google", before), link("google", after, "subject-2")], ["google"]],
    ["at no time", [{ providerName: "google", providerSubject: "subject-1" }], []],
    ["at a time that is empty", [link("google", "")], []],
  ] as const) {
    await links(value);
    // An answer tells no more than the millisecond, and neither does what is compared.
    await proven("2026-12-02T00:00:00.123999Z", true);
    await listed(`a first proof and a login linked ${name}`, otherWays);
    await proven("2026-12-02T00:00:00.123999Z", false);
    await listed(`a first proof that ended nothing and a login linked ${name}`, ["google"]);
  }
  await everywhere("DELETE FROM auth_first_contact_proofs WHERE user_id = $1");
  await links([link("google")]);

  await add(2, { created_at: "2026-12-03T00:00:00.123456Z", updated_at: "2026-12-03T00:00:00.123999Z" });
  await add(3, { updated_at: "2026-12-04T05:06:07.891Z" });
  await add(4, { created_at: "2026-12-02T00:00:00Z", updated_at: "2026-11-01T00:00:00Z" });
  await add(5, { created_at: "1969-12-31T23:59:59.9995Z", updated_at: "infinity" });
  const order = [2, 4, 1, 3, 5];
  const used = (await listed("several passkeys", ["passkey", "google"], order)).map(({ lastUsedAt }) => lastUsedAt);
  const once = [null, null, null, "2026-12-04T05:06:07.891Z", null];
  compare.note("several passkeys", same(used, once) ? null : `were used ${used.join(", ")}`);
  await says("passkeys, after the last one was removed", off("passkey", system), ["passkey", "google"], order);
  await says("passkeys somebody switched off", off("passkey", another), ["google"], order);
  await says("logins somebody switched off too", off("social-login", another), [], order);
  await says("passkeys that are on again", on("passkey"), ["passkey"], order);
  await says("logins that are on again", on("social-login"), ["passkey", "google"], order);
  await links([]);
  await everywhere("DELETE FROM auth_identity_user_emails WHERE user_id = $1");
  await listed("several passkeys without an address", [], order);
  for (const time of ["infinity", "-infinity"]) {
    await everywhere("UPDATE identity_passkey_credentials SET created_at = $2 WHERE credential_id = $1", [
      id("pky", 5),
      time,
    ]);
    await fails(`a passkey added at ${time}`);
  }
  await everywhere("DELETE FROM identity_passkey_credentials WHERE credential_id = $1", [id("pky", 5)]);
  await compare.same("a stranger's passkey", 200, at(passkeys, "stranger"));
  const asked = at(`${passkeys}?user_id=${id("usr", 3)}`, "owner");
  const { native } = await compare.same("passkeys, whoever they name", 200, asked);
  const isTold = Object.values(credential).some((kept) => native.text.includes(kept));
  compare.note("passkeys, whoever they name", isTold ? "hold what is kept" : null);
}

/** Which companies' logins are taken, by the settings alone. */
export async function whichProviders(bench: Bench) {
  const { compare, at } = bench;
  for (const caller of ["nobody", "owner", "unknown session"] as const)
    await compare.same(`the providers, to ${caller}`, 200, at(providers, caller));
  for (const [google, facebook, names] of [
    ["", "", []],
    [" ", "2", ["facebook"]],
    ["1", "2", ["google", "facebook"]],
  ] as const) {
    await bench.restart({ GOOGLE_SOCIAL_LOGIN_CLIENT_ID: google, FACEBOOK_SOCIAL_LOGIN_CLIENT_ID: facebook });
    const title = `${names.length} providers`;
    const { text } = await compare.alone(title, "native", at(providers, "nobody"), "front", 200);
    const wanted = JSON.stringify({ providers: names.map((providerName) => ({ providerName })) });
    compare.note(title, text === wanted ? null : `are ${text}`);
  }
  await bench.restart();
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "security.manage", [
    ["GET", `${all}?limit=2`, 200],
    ["GET", of("nothing"), 404],
    ["GET", of(session.nobodys), 404],
    ["GET", providers, 200, { needs: "nothing" }],
  ]);
  const { compare, at, fixture } = bench;
  // For a session of one's own alone, whatever its role may do.
  for (const path of [passkeys, password]) {
    for (const [name, { may }] of Object.entries(fixture.callers))
      for (const method of ["GET", "HEAD"]) {
        const isOwn = !name.includes("agent") && name !== "checkout guest";
        const status = may === null ? 401 : isOwn ? 200 : 403;
        await compare.same(`${method} ${path} by ${name}`, status, at(path, name as CallerName, { method }));
      }
    await compare.same(`${path}, to an agent that manages`, 403, at(path, "nobody", { headers: manages }));
  }
  const refused = async (caller: CallerName, path: string) => {
    const { native } = await compare.same(`${path} refused to the ${caller}`, 403, at(path, caller));
    compare.note(`${path} refused to the ${caller}`, native.text === '{"error":"Forbidden."}' ? null : native.text);
  };
  for (const path of [all, of(session.current)])
    for (const caller of ["agent", "checkout guest"] as const) await refused(caller, path);
}
