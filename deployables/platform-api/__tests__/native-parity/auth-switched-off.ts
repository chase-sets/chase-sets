import * as invitations from "./auth-accepting";
import * as codes from "./auth-codes";
import * as companies from "./auth-companies";
import * as guests from "./auth-guest-claims";
import * as links from "./auth-links";
import * as passkeys from "./auth-new-passkeys";
import { signed, type Passkey } from "./auth-passkey-holders";
import { has } from "./auth-passkey-removal";
import { asks, change, did, fails, fresh, somebody, type Somebody } from "./auth-password-change";
import { passkeys as list } from "./auth-reads";
import { post, refused, session } from "./auth-signing-in";
import type { Bench } from "./bench";
import { accounts } from "./callers";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { happened, off, on, system } from "./user-history";

const { person, recorded, letIn } = codes;
const doors = ["front", "back"] as const satisfies readonly Door[];
const code = (text: string) => `"code":"${text}"`;
const wrongPassword = "Invalid email or password.";
const wrongLink = "Magic link is invalid or has expired.";
const wrongCode = "Phone code is invalid or has expired.";
const noLink = "Claim link is invalid or expired.";
const over = "Account selection is invalid or has expired.";
const recent = code("recent_sign_in_required");
const unavailable = code("user_unavailable");
const plain = { address: true } as const;
const added = ["auth-method-enabled", "password-credential-attached"] as const;
const company = "social-login";

type Way = "password" | "passkey" | "sms-code" | "magic-link" | typeof company;
type Whose = Pick<Somebody, "user">;
/** They switch it off themselves, whether or not it was on, and on again. */
const without = (bench: Bench, { user }: Whose, way: Way) => happened(bench, user, [on(way), off(way)]);
const again = (bench: Bench, { user }: Whose, way: Way) => happened(bench, user, [on(way)]);

const byPassword = (bench: Bench, { email, password }: Somebody) =>
  post(bench, "/password-sign-in", { email, password });
let count = 0;
/** They sign in with a passkey that was made here. */
async function byPasskey(bench: Bench, name: string, { email, user }: Somebody, passkey: Passkey) {
  const asking = await passkeys.asked(bench, name, email, { purpose: "passkey-sign-in" });
  count += 1;
  const seen = count;
  return (side: Side): Ask => {
    const { challengeId, challenge } = asking(side);
    const webauthnResponse = signed(passkey, user, challenge, { count: seen });
    const externalCredentialId = passkey.external;
    return post(bench, "/passkeys/sign-in", { challengeId, challenge, externalCredentialId, webauthnResponse });
  };
}

/** Each way to sign in that somebody switched off is as one that is no good, until it is on again. */
export async function lettingNobodyIn(bench: Bench) {
  for (const door of doors) {
    const name = (what: string) => `${what}, ${door}`;
    const who = await person(bench, { ...plain, number: true, byCode: true });

    await without(bench, who, "password");
    await refused(bench, name("a password"), 401, wrongPassword, byPassword(bench, who), door);
    await again(bench, who, "password");
    await letIn(bench, name("a password that is on again"), byPassword(bench, who), false, door);

    await without(bench, who, "magic-link");
    const link = links.use(bench, await links.sent(bench, who.email));
    await refused(bench, name("a link"), 401, wrongLink, link, door);
    await again(bench, who, "magic-link");
    // It was used up all the same.
    await refused(bench, name("a link from before it was on again"), 401, wrongLink, link, door);
    const next = links.use(bench, await links.sent(bench, who.email));
    await letIn(bench, name("a link once they are on again"), next, false, door);

    await without(bench, who, "sms-code");
    const phoned = codes.use(bench, await codes.sent(bench, who.phone));
    await refused(bench, name("a code"), 401, wrongCode, phoned, door);
    await recorded(bench, name("a code"), who.user, []);
    await again(bench, who, "sms-code");
    const newer = codes.use(bench, await codes.sent(bench, who.phone));
    await letIn(bench, name("a code once they are on again"), newer, false, door);

    const passkey = passkeys.fresh();
    const adding = name("a passkey of theirs");
    await passkeys.added(bench, adding, await passkeys.anew(bench, adding, passkey, { by: who }), door);
    await without(bench, who, "passkey");
    const signing = await byPasskey(bench, name("a passkey"), who, passkey);
    await refused(bench, name("a passkey"), 401, code("passkey_refused"), signing, door);
    // Identity itself says that none is left, which switches nothing off.
    await happened(bench, who.user, [on("passkey"), off("passkey", system)]);
    const left = name("a passkey once Identity said that none is left");
    await session(bench, left, await byPasskey(bench, left, who, passkey), accounts.owner, door);

    const login = companies.subject();
    const linked = await companies.withLogin(bench, login);
    await without(bench, linked, company);
    const coming = await companies.backNew(bench, companies.google(login, linked.email));
    await companies.away(bench, name("a login"), "user_unavailable", coming, { door });
    // Nor does the address say who they are.
    const byAddress = await companies.backNew(bench, companies.google(companies.subject(), linked.email));
    await companies.away(bench, name("a new login"), "user_unavailable", byAddress, { door });
    await recorded(bench, name("a login"), linked.user, []);
    await again(bench, linked, company);
    const back = await companies.backNew(bench, companies.google(login, linked.email));
    await companies.lets(bench, name("a login once they are on again"), back, { ...companies.theirs(linked), door });

    // A choice that was open when the way was switched off may be looked at, and lets nobody in.
    const chooser = await somebody(bench, { chooses: true });
    await without(bench, chooser, "password");
    const choosing = (path: string) =>
      post(bench, `/account-selection/${path}`, { selectionToken: chooser.choice, accountId: accounts.owner });
    await bench.compare.same(name("a choice, looked at"), 200, choosing("resolve"), { door });
    await refused(bench, name("a choice"), 401, over, choosing("complete"), door);

    // A guest's link is one that was sent by email.
    const buyer = await person(bench, plain);
    await without(bench, buyer, "magic-link");
    const guest = await guests.guest(bench, { contact_email: buyer.email });
    const claim = await guests.sent(bench, guest, { email: buyer.email });
    await refused(bench, name("a guest's link"), 401, noLink, guests.follows(bench, claim), door);

    const invited = await invitations.known(bench, plain);
    // An acceptance takes no history in which a way that is on is switched on.
    await happened(bench, invited.user, [off("password")]);
    const accepting = invitations.by(await invitations.invite(bench, invited), invited.password);
    const accepted = invitations.accept(bench, accepting);
    await refused(bench, name("accepting with a password"), 403, unavailable, accepted, door);
    const keyed = await invitations.known(bench, plain);
    await without(bench, keyed, "passkey");
    const title = name("accepting with a passkey");
    const key = await invitations.byKey(bench, title, await invitations.invite(bench, keyed));
    await refused(bench, title, 403, unavailable, invitations.accept(bench, key), door);
    for (const one of [invited, keyed]) await recorded(bench, title, one.user, []);
  }

  // The right password is counted as a wrong one, so the count does not tell that it is right.
  const who = await person(bench, plain);
  await without(bench, who, "password");
  for (const n of [1, 2, 3, 4, 5])
    await refused(bench, `try ${n}`, 401, wrongPassword, byPassword(bench, who), doors[n % 2]);
  for (const door of doors)
    await refused(bench, `one too many, ${door}`, 429, code("rate_limited"), byPassword(bench, who), door);
}

/** Whoever is signed in by another way turns one on by adding it. The way itself does not. */
export async function addingOneAgain(bench: Bench) {
  const linking = { journey: "link", return_to: "/account/security" };
  for (const door of doors) {
    const name = (what: string) => `${what}, ${door}`;
    const [same, other] = [await somebody(bench, {}), await somebody(bench, { signedInBy: "magic-link" })];
    for (const who of [same, other]) await without(bench, who, "password");
    const weak = change(bench, same, "short");
    await bench.compare.same(name("a weak password"), 400, weak, { door });
    await refused(bench, name("a password"), 403, recent, change(bench, same, fresh()), door);
    await did(bench, name("a password"), same, [0, 0, 0]);
    const password = fresh();
    await bench.compare.same(name("a password by a link"), 200, change(bench, other, password), { door });
    await recorded(bench, name("a password by a link"), other.user, added);
    const now = post(bench, "/password-sign-in", { email: other.email, password });
    await session(bench, name("a password that was added"), now, accounts.owner, door);

    const [keyed, plainly] = [await somebody(bench, { signedInBy: "passkey" }), await person(bench, plain)];
    for (const who of [keyed, plainly]) await without(bench, who, "passkey");
    const title = name("a passkey");
    const own = await passkeys.anew(bench, title, passkeys.fresh(), { by: keyed });
    await refused(bench, title, 403, recent, own, door);
    await did(bench, title, keyed, [0, 0, 0]);
    await has(bench, title, keyed, 0);
    const [passkey, byAnother] = [passkeys.fresh(), name("a passkey by a password")];
    await passkeys.added(bench, byAnother, await passkeys.anew(bench, byAnother, passkey, { by: plainly }), door);
    await recorded(bench, byAnother, plainly.user, ["auth-method-enabled", "passkey-registered"]);
    const signing = await byPasskey(bench, byAnother, plainly, passkey);
    await session(bench, name("a passkey that was added"), signing, accounts.owner, door);

    // To Identity all companies are one way.
    const [byGoogle, byPage] = [await person(bench, { ...plain, signedInBy: "google" }), await person(bench, plain)];
    for (const who of [byGoogle, byPage]) await without(bench, who, company);
    const refusedLink = companies.google(companies.subject(), byGoogle.email);
    const shown = await companies.backNew(bench, refusedLink, linking, byGoogle.headers);
    await companies.away(bench, name("a login"), "authentication_required", shown, { door });
    await recorded(bench, name("a login"), byGoogle.user, []);
    const login = companies.google(companies.subject(), byPage.email);
    const link = await companies.backNew(bench, login, linking, byPage.headers);
    const to = { ...companies.theirs(byPage), door, to: linking.return_to };
    await companies.lets(bench, name("a login by a password"), link, to);
    await recorded(bench, name("a login by a password"), byPage.user, companies.linking);
    const then = await companies.backNew(bench, login);
    await companies.lets(bench, name("a login that was added"), then, { ...companies.theirs(byPage), door });
  }
}

/** One that is off is no other way in beside the last passkey. */
export async function besideAPasskey(bench: Bench) {
  const remove = (who: Somebody) => asks(bench, `${list}/${who.passkeys[0]}/remove`, who, {});
  for (const [name, how, ways] of [
    ["a password", { isUnconfirmed: true, passkeys: 1 }, ["password"]],
    ["a link", { has: "none", passkeys: 1 }, ["magic-link"]],
    ["both", { passkeys: 1 }, ["password", "magic-link"]],
    ["another passkey", { has: "none", isUnconfirmed: true, passkeys: 2 }, ["passkey"]],
  ] as const satisfies readonly (readonly [string, Parameters<typeof somebody>[1], readonly Way[]])[])
    for (const door of doors) {
      const [title, who] = [`only ${name}, ${door}`, await somebody(bench, how)];
      for (const way of ways) await without(bench, who, way);
      await refused(bench, title, 409, code("last_sign_in_method"), remove(who), door);
      await has(bench, title, who, how.passkeys);
      await again(bench, who, ways[0]);
      await bench.compare.same(`${title}, on again`, 200, remove(who), { door });
      await has(bench, `${title}, on again`, who, how.passkeys - 1);
    }
}

/** Where Identity cannot be asked, nobody is signed in. */
export async function askedInVain(bench: Bench) {
  const { databases } = bench;
  const everywhere = (sql: string) => Promise.all(sides.map((side) => databases.on(side, "identity").query(sql)));
  const who = await person(bench, { ...plain, number: true, byCode: true });
  const passkey = passkeys.fresh();
  await passkeys.added(bench, "a passkey", await passkeys.anew(bench, "a passkey", passkey, { by: who }));
  const asked = {
    "a password": byPassword(bench, who),
    "a link": links.use(bench, await links.sent(bench, who.email)),
    "a code": codes.use(bench, await codes.sent(bench, who.phone)),
  };
  const signing = await byPasskey(bench, "one that signs", who, passkey);
  const login = await companies.backNew(bench, companies.google(companies.subject(), who.email));
  const chooser = await somebody(bench, { chooses: true });
  const choice = { selectionToken: chooser.choice, accountId: accounts.owner };
  const choosing = post(bench, "/account-selection/complete", choice);
  const guest = await guests.guest(bench, { contact_email: who.email });
  const claim = guests.follows(bench, await guests.sent(bench, guest, { email: who.email }));
  const invited = await invitations.known(bench, plain);
  const attempt = invitations.by(await invitations.invite(bench, invited), invited.password);
  // Whoever adds a way is signed in already.
  const [adder, keyed] = [await somebody(bench, {}), await somebody(bench, {})];
  const adding = change(bench, adder, fresh());
  const making = await passkeys.anew(bench, "one that is made", passkeys.fresh(), { by: keyed });
  const row = { journey: "link", return_to: "/account/security" };
  const linking = await companies.backNew(bench, companies.google(companies.subject(), who.email), row, who.headers);
  await everywhere("ALTER TABLE event_store_events RENAME TO events_away");
  try {
    for (const [name, ask] of Object.entries(asked)) await fails(bench, name, ask);
    await refused(bench, "a passkey, asked in vain", 500, `"error"`, signing);
    await companies.away(bench, "a login, asked in vain", "provider_failed", login);
    await fails(bench, "a choice", choosing);
    await refused(bench, "a guest's link, asked in vain", 500, `"error"`, claim);
    await refused(
      bench,
      "accepting, asked in vain",
      503,
      code("invitation_attempt_ambiguous"),
      invitations.accept(bench, attempt),
    );
    await fails(bench, "a password that is added", adding);
    await refused(bench, "a passkey that is added", 500, `"error"`, making);
    await companies.away(bench, "a login that is added", "provider_failed", linking);
  } finally {
    await everywhere("ALTER TABLE events_away RENAME TO event_store_events");
  }
  await letIn(bench, "a password, then", byPassword(bench, who));
  // Nothing had changed, and a choice is still open.
  await session(bench, "a choice, then", choosing, accounts.owner);
  await did(bench, "a password that was not added", adder, [0, 0, 0]);
  await did(bench, "a passkey that was not added", keyed, [0, 0, 0]);
  await has(bench, "a passkey that was not added", keyed, 0);
}
