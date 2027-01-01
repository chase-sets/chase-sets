import { accept, by, invite, lets as joins, password, went } from "./auth-accepting";
import * as codes from "./auth-codes";
import { away, backNew, goes, google, lets as arrives, subject } from "./auth-companies";
import * as links from "./auth-links";
import { asked, begun, fresh, makes } from "./auth-new-passkeys";
import { signed } from "./auth-registering";
import { given, refused } from "./auth-signing-in";
import type { Bench } from "./bench";
import type { Door } from "./compare";
import { ago, day, minute } from "./times";

const cookieName = "chase_sets_registration_consent";
const doors = ["front", "back"] as const satisfies readonly Door[];
const reason = (text: string) => `"reason":"${text}"`;
const terms = { policyKey: "terms-of-service", version: "v2", href: "/terms" };
let newcomers = 0;
/** What another key signed, which Identity refuses wherever it is asked. */
const forged = () => ({ resolution: signed({}, "another"), affirmed: true });
/** A time so long before now. */
const before = (milliseconds: number) => new Date(Date.now() - milliseconds).toISOString();
const agreedAt = (resolvedAt: unknown) => ({
  resolution: signed({ resolvedAt: resolvedAt as string }),
  affirmed: true,
});
/** An address nobody has yet. */
const nobodys = () => `consenting-${(newcomers += 1)}@example.test`;
/** A number nobody has yet. */
const number = () => `${codes.ours}9${String((newcomers += 1)).padStart(3, "0")}`;

type Brought = readonly [name: string, registrationConsent: unknown];
/** What the page may bring while nothing has to be agreed to. */
const good = (): readonly Brought[] => [
  ["what was shown", { resolution: signed(), affirmed: false }],
  ["a yes to nothing", { resolution: signed(), affirmed: true }],
  ["null", null],
];
/** What counts for nobody, and why. */
const bad = (): readonly (readonly [...Brought, reason: string])[] => [
  ["a word", "yes", reason("malformed")],
  ["no", false, reason("malformed")],
  ["an answer alone", { affirmed: true }, reason("malformed")],
  ["another key's", { resolution: signed({}, "another"), affirmed: true }, reason("signature-invalid")],
  ["one from long ago", { resolution: signed({ resolvedAt: ago(2 * day) }), affirmed: true }, reason("stale")],
  ["a no to a text", { resolution: signed({ requirements: [terms] }), affirmed: false }, reason("unaffirmed")],
  ["a yes to a text", { resolution: signed({ requirements: [terms] }), affirmed: true }, reason("superseded")],
];

/** What whoever is new agreed to is asked for by every way in, and what lets them in stays good until they have. */
export async function elsewhereAgreeing(bench: Bench) {
  await bench.admit({ mode: "open" });
  for (const [n, [name, registrationConsent]] of good().entries()) {
    const [door, more] = [doors[n % 2]!, { registrationConsent }];
    const [email, phone] = [nobodys(), number()];
    const link = links.use(bench, await links.sent(bench, email), more);
    await given(bench, `${name} with a link`, "session-started", link, door);
    await codes.made(bench, `${name} with a link`, email, 3);
    const code = codes.use(bench, await codes.sent(bench, phone), more);
    await given(bench, `${name} with a code`, "session-started", code, door);
    await codes.made(bench, `${name} with a code`, phone, 3);
  }
  for (const [name, registrationConsent, why] of bad()) {
    const [email, phone, more] = [nobodys(), number(), { registrationConsent }];
    const [link, code] = [await links.sent(bench, email), await codes.sent(bench, phone)];
    for (const door of doors) {
      await refused(bench, `${name} with a link, ${door}`, 400, why, links.use(bench, link, more), door);
      await links.became(bench, `${name} with a link, ${door}`, link, "open");
      await refused(bench, `${name} with a code, ${door}`, 400, why, codes.use(bench, code, more), door);
      await codes.became(bench, `${name} with a code, ${door}`, code, "open 0 t");
    }
    await codes.made(bench, `${name} with a link`, email, 0);
    await codes.made(bench, `${name} with a code`, phone, 0);
    await given(bench, `after ${name}, with the link`, "session-started", links.use(bench, link));
    await given(bench, `after ${name}, with the code`, "session-started", codes.use(bench, code));
  }
  // What the browser kept counts for the link it was given for alone.
  for (const [n, [name, own, registrationConsent, why]] of (
    [
      ["a yes for this link", true, { resolution: signed(), affirmed: true }, null],
      ["another key's for this link", true, forged(), reason("signature-invalid")],
      ["another key's for another link", "cmd_another", forged(), null],
      ["another key's for no link", null, forged(), null],
    ] as const
  ).entries()) {
    const email = nobodys();
    const link = await links.sent(bench, email);
    const registrationConsentTokenId = own === true ? link.tokenId : own;
    const ask = links.use(bench, link, { registrationConsent, registrationConsentTokenId });
    const door = doors[n % 2]!;
    if (why === null) await given(bench, name, "session-started", ask, door);
    else await refused(bench, name, 400, why, ask, door);
    await links.became(bench, name, link, why === null ? "used" : "open");
    await codes.made(bench, name, email, why === null ? 3 : 0);
  }
  // Whoever is there already is asked nothing.
  const more = { registrationConsent: "yes" };
  const who = await codes.person(bench, { address: true, number: true, byCode: true });
  const link = links.use(bench, await links.sent(bench, who.email), more);
  await codes.letIn(bench, "somebody who is there, with a link", link);
  const code = codes.use(bench, await codes.sent(bench, who.phone), more);
  await codes.letIn(bench, "somebody who is there, with a code", code);

  for (const [n, [name, registrationConsent]] of good().entries()) {
    const email = nobodys();
    const title = `${name} with a passkey`;
    const body = { registrationConsent };
    await begun(bench, title, makes(bench, fresh(), await asked(bench, title, email), { body }), doors[n % 2]);
    await codes.made(bench, title, email, 3);
  }
  for (const [n, [name, registrationConsent, why]] of bad().entries()) {
    const email = nobodys();
    const title = `${name} with a passkey`;
    const ask = makes(bench, fresh(), await asked(bench, title, email), { body: { registrationConsent } });
    await refused(bench, title, 400, why, ask, doors[n % 2]);
    // What the browser signed counts once.
    await refused(bench, `${title}, again`, 401, `"code":"passkey_challenge_expired"`, ask);
    await codes.made(bench, title, email, 0);
  }
  await bench.admit();
}

/** Whoever is invited says it with the attempt, and learns before it begins that what they were shown is out of date. */
export async function invitedAgreeing(bench: Bench) {
  const edges = [
    ["almost a day old", () => agreedAt(before(day - 2 * minute))],
    ["almost 5 minutes ahead", () => agreedAt(before(-5 * minute + 1_000))],
  ] as const;
  const fine = [...good().map(([name, said]) => [name, () => said] as const), ...edges];
  for (const [n, [name, said]] of fine.entries()) {
    const one = await invite(bench);
    const registrationConsent = said();
    await joins(bench, `${name}, invited`, by(one, password(), { registrationConsent }), doors[n % 2]);
    await codes.made(bench, `${name}, invited`, one.email, 3);
  }
  const old = `"code":"registration_consent_expired"`;
  for (const [name, said] of [
    ["a word", () => "yes"],
    ["a list", () => []],
    ["an answer alone", () => ({ affirmed: true })],
    ["one from long ago", () => agreedAt(ago(2 * day))],
    ["one a day old", () => agreedAt(before(day + 1_000))],
    ["one too far ahead", () => agreedAt(before(-7 * minute))],
    ["one without a time", () => agreedAt(undefined)],
    ["one of no time", () => agreedAt("soon")],
    ["no list of texts", () => ({ resolution: { ...signed(), requirements: {} }, affirmed: true })],
    ["a no to a text", () => ({ resolution: signed({ requirements: [terms] }), affirmed: false })],
    ["a yes to a text", () => ({ resolution: signed({ requirements: [terms] }), affirmed: true })],
  ] as const satisfies readonly (readonly [name: string, said: () => unknown])[]) {
    const one = await invite(bench);
    const registrationConsent = said();
    const attempt = by(one, password(), { registrationConsent });
    for (const door of doors) await refused(bench, `${name}, invited, ${door}`, 400, old, accept(bench, attempt), door);
    await went(bench, `${name}, invited`, attempt, 0);
    await codes.made(bench, `${name}, invited`, one.email, 0);
    const again = { ...attempt, body: () => ({ ...attempt.body("native"), registrationConsent: undefined }) };
    await joins(bench, `after ${name}, invited`, again);
  }
  // What only Identity can tell comes after the attempt began, and the same one goes on once it is right.
  for (const [name, registrationConsent, why] of [
    ["no", false, reason("malformed")],
    ["another key's", forged(), reason("signature-invalid")],
  ] as const satisfies readonly (readonly [...Brought, string])[]) {
    const one = await invite(bench);
    const attempt = by(one, password(), { registrationConsent });
    for (const door of doors) await refused(bench, `${name}, invited, ${door}`, 400, why, accept(bench, attempt), door);
    await went(bench, `${name}, invited`, attempt, 2);
    await codes.made(bench, `${name}, invited`, one.email, 0);
    const right = { resolution: signed(), affirmed: true };
    const again = { ...attempt, body: () => ({ ...attempt.body("native"), registrationConsent: right }) };
    await joins(bench, `after ${name}, invited`, again);
  }
}

const kept = (value: string) => ({ cookie: `theme=dark; ${cookieName}=${value}` });
/** What the page sets, for the way to the company that somebody is sent on, or for what `of` says instead. */
const said =
  (submission: unknown, of: object = {}) =>
  (attempt: string) =>
    kept(encodeURIComponent(JSON.stringify({ for: "google", attempt, submission, ...of })));
type Kept = Readonly<Record<string, string>> | ((state: string) => Readonly<Record<string, string>>);

/** A browser keeps what was agreed to while its owner is at the company, and forgets it once it was used. */
export async function returningAgreed(bench: Bench) {
  await bench.admit({ mode: "open" });
  const isCleared = (cookies = "") => cookies.includes(`${cookieName}=;`);
  for (const [n, [name, headers]] of (
    [
      ...good().map(([name, submission]) => [name, said(submission)] as const),
      // As if nothing had been kept.
      ["one for another company", said(forged(), { for: "facebook" })],
      ["one for nobody", said(forged(), { for: undefined })],
      ["one for another try", said(forged(), { attempt: "social_another" })],
      ["one for no try", said(forged(), { attempt: undefined })],
      ["one for a try that is null", said(forged(), { attempt: null })],
      ["no JSON", kept("%7B")],
      ["a word", kept("agreed")],
      ["an empty one", kept("")],
      ["one that is null", kept("null")],
      [
        "the last of two",
        (state: string) => ({ cookie: `${said(forged())(state).cookie}; ${said(null)(state).cookie}` }),
      ],
    ] as const satisfies readonly (readonly [string, Kept])[]
  ).entries()) {
    const [door, email, title] = [doors[n % 2]!, nobodys(), `back with ${name}`];
    const ask = await backNew(bench, google(subject(), email), { journey: "registration" }, headers);
    const { native } = await arrives(bench, title, ask, { door, isNew: true });
    bench.compare.note(title, isCleared(native.headers["set-cookie"]) ? null : "keeps what was used");
    await codes.made(bench, title, email, 3);
  }
  const torn = await backNew(bench, google(subject(), nobodys()), {}, kept("%"));
  const { native } = await arrives(bench, "back with one that cannot be read", torn, { isNew: true });
  const isLeft = !isCleared(native.headers["set-cookie"]);
  bench.compare.note("back with one that cannot be read", isLeft ? null : "takes what nobody can read for one");

  const page = "/sell?x=1";
  for (const [name, submission] of bad())
    for (const door of doors) {
      const [email, title] = [nobodys(), `back with ${name}, ${door}`];
      const ask = await backNew(bench, google(subject(), email), { journey: "registration" }, said(submission));
      const code = "registration_consent_unavailable";
      await away(bench, title, code, ask, { door, at: "/register", to: page, clears: cookieName });
      await codes.made(bench, title, email, 0);
    }
  // Only whoever came to register is asked what they agreed to.
  for (const door of doors) {
    const [email, title] = [nobodys(), `new without registering, ${door}`];
    const ask = await backNew(bench, google(subject(), email), { journey: "sign-in" }, said(forged()));
    const { native } = await arrives(bench, title, ask, { door, isNew: true });
    bench.compare.note(title, isCleared(native.headers["set-cookie"]) ? null : "keeps it");
    await codes.made(bench, title, email, 3);
  }
  // Whoever is sent to a company begins anew.
  const start = "/social/google/start?journey=registration";
  for (const door of doors)
    for (const [name, headers, clears] of [
      ["with one", said(forged())("social_before"), true],
      ["with an empty one", kept(""), true],
      ["with one that cannot be read", kept("%"), false],
      ["without one", {}, false],
    ] as const) {
      const title = `leaving ${name}, ${door}`;
      const { native } = await goes(bench, title, bench.at(start, "nobody", { headers }), door);
      const has = isCleared(native.headers["set-cookie"]);
      bench.compare.note(title, has === clears ? null : has ? "clears what was not there" : "keeps what was there");
    }
  // Whoever is there already is asked nothing, and it is forgotten all the same.
  const who = await codes.person(bench, { address: true });
  const ask = await backNew(bench, google(subject(), who.email), {}, said(forged()));
  const there = await arrives(bench, "somebody who is there, back with one", ask);
  const cookies = there.native.headers["set-cookie"];
  bench.compare.note("somebody who is there, back with one", isCleared(cookies) ? null : "keeps it");
  await bench.admit();
}
