import { publicPolicyPublicationRecords as published } from "@chase-sets/public-docs";
import { accept, by, invite, lets as joins, password, went } from "./auth-accepting";
import * as codes from "./auth-codes";
import { away, backNew, google, lets as arrives, subject } from "./auth-companies";
import * as guests from "./auth-guest-claims";
import * as links from "./auth-links";
import { asked, begun, fresh, lose, makes } from "./auth-new-passkeys";
import { registers, signed, toAgree, type AgreedOf } from "./auth-registering";
import { given, keeping, refused } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import type { Ask, Door } from "./compare";
import { enforce, lift, texts } from "./identity-administration";
import { align } from "./identity-attempts";

const doors = ["front", "back"] as const satisfies readonly Door[];
const reason = (text: string) => `"reason":"${text}"`;
const code = (text: string) => `"code":"registration_consent_${text}"`;
const [ofService, privacy] = texts;
const asksFor = [ofService, privacy] as const;
let newcomers = 0;
/** An address nobody has yet. */
const nobodys = () => `agreeing-${(newcomers += 1)}@example.test`;
/** A number nobody has yet. */
const number = () => `${codes.ours}8${String((newcomers += 1)).padStart(3, "0")}`;

type Listed = Readonly<{ policyKey: string; version: string; href: string }>;
const listed: readonly Listed[] = asksFor.map((one) => {
  const { policyKey, version, href } = published[one];
  return { policyKey, version, href };
});
const [first, second] = listed as readonly [Listed, Listed];
const shown = (requirements: readonly Listed[] = listed) => signed({ requirements });
const yes = (requirements?: readonly Listed[]) => ({ resolution: shown(requirements), affirmed: true });

const inForce = async (bench: Bench) => {
  for (const one of asksFor) await enforce(bench, one, published[one].version);
};
const over = async (bench: Bench) => {
  for (const one of asksFor) await lift(bench, one);
};

/** What every way in but the page says of somebody who was not asked. */
const unsaid = `"code":"registration_consent_`;
/** What does not count while two texts are asked for, and why Identity says that it does not. */
const bad = (): readonly (readonly [name: string, registrationConsent: unknown, why: string])[] => [
  ["a no", { resolution: shown(), affirmed: false }, reason("unaffirmed")],
  ["what was shown before", yes([]), reason("superseded")],
  ["an older text", yes([{ ...first, version: "v1" }, second]), reason("superseded")],
  ["one of the two", yes([first]), reason("superseded")],
  ["the two in another order", yes([second, first]), reason("superseded")],
  ["one more", yes([...listed, { policyKey: "seller-agreement", version: "v2", href: "/x" }]), reason("superseded")],
];

/** Somebody registers by a page while texts are asked for. */
export async function onAPage(bench: Bench) {
  await bench.admit({ mode: "open" });
  await inForce(bench);
  // What either host gave counts at both.
  for (const [n, door] of doors.entries()) {
    const [email, name] = [nobodys(), `a yes to what the ${door} shows`];
    const each = await toAgree(bench, name, door);
    const agreed: AgreedOf = (side) => ({ ...(each(side) as object), affirmed: true });
    const own = password();
    await begun(bench, name, await registers(bench, email, { agreed, body: { password: own } }), doors[1 - n]);
    await codes.made(bench, name, email, 3);
    await codes.agreed(bench, name, email, 2);
    const again = await registers(bench, email, { agreed, body: { password: own } });
    await refused(bench, `${name}, again`, 409, `"code":"email_already_taken"`, again, door);
    await codes.agreed(bench, `${name}, again`, email, 2);
  }
  for (const [name, sent, why] of [
    ["nothing", undefined, reason("absent")],
    ["null", null, reason("absent")],
    ...bad(),
  ] as const) {
    const email = nobodys();
    for (const door of doors) {
      const ask = await registers(bench, email, { agreed: () => sent, body: { password: password() } });
      await refused(bench, `registering with ${name}, ${door}`, 400, why, ask, door);
    }
    await codes.made(bench, `registering with ${name}`, email, 0);
    await begun(bench, `after ${name}`, await registers(bench, email, { agreed: () => yes() }));
    await codes.agreed(bench, `after ${name}`, email, 2);
  }

  // One that is over by the time it is agreed to, and the other way round.
  const before = await toAgree(bench, "before one is over");
  const agreed: AgreedOf = (side) => ({ ...(before(side) as object), affirmed: true });
  await lift(bench, privacy);
  const late = nobodys();
  await refused(bench, "once one is over", 400, reason("superseded"), await registers(bench, late, { agreed }));
  await begun(bench, "the one that is left", await registers(bench, late, { agreed: () => yes([first]) }), "back");
  await codes.agreed(bench, "the one that is left", late, 1);
  // Nobody can tell what has to be agreed to while another version is in force than is published.
  await enforce(bench, privacy, "v1");
  for (const door of doors) {
    await bench.compare.same(`to agree to while nobody can tell, ${door}`, 500, unknown(bench), { door });
    const ask = await registers(bench, nobodys(), { agreed: () => yes() });
    await bench.compare.same(`registering while nobody can tell, ${door}`, 500, ask, { door });
  }
  await lift(bench, privacy);
  await enforce(bench, privacy, published[privacy].version);
}
const unknown = ({ at }: Bench) => at("/registration-consent", "nobody");

/** And by every other way in. */
export async function otherwise(bench: Bench) {
  const { compare } = bench;
  for (const [n, door] of doors.entries()) {
    const registrationConsent = yes();
    const [email, phone, by] = [nobodys(), number(), nobodys()];
    const link = links.use(bench, await links.sent(bench, email), { registrationConsent });
    await given(bench, `a yes with a link, ${door}`, "session-started", link, door);
    await codes.agreed(bench, `a yes with a link, ${door}`, email, 2);
    const one = codes.use(bench, await codes.sent(bench, phone), { registrationConsent });
    await given(bench, `a yes with a code, ${door}`, "session-started", one, door);
    await codes.agreed(bench, `a yes with a code, ${door}`, phone, 2);
    const title = `a yes with a passkey, ${door}`;
    const ask = makes(bench, fresh(), await asked(bench, title, by), { body: { registrationConsent } });
    await begun(bench, title, ask, door);
    await codes.agreed(bench, title, by, 2);

    const invited = await invite(bench);
    await joins(bench, `a yes, invited, ${door}`, attempts(invited, registrationConsent), door);
    await codes.agreed(bench, `a yes, invited, ${door}`, invited.email, 2);

    const back = nobodys();
    const headers = (attempt: string) => kept({ for: "google", attempt, submission: registrationConsent });
    const coming = await backNew(bench, google(subject(), back), { journey: "registration" }, headers);
    await arrives(bench, `a yes, back from a company, ${door}`, coming, { door: doors[1 - n]!, isNew: true });
    await codes.agreed(bench, `a yes, back from a company, ${door}`, back, 2);
  }

  for (const [n, [name, registrationConsent, why]] of (
    [["nothing", undefined, unsaid], ["null", null, unsaid], ...bad()] as const
  ).entries()) {
    const door = doors[n % 2]!;
    const [email, phone, by, back] = [nobodys(), number(), nobodys(), nobodys()];
    const [link, one] = [await links.sent(bench, email), await codes.sent(bench, phone)];
    const more = { registrationConsent };
    await refused(bench, `${name} with a link`, 400, why, links.use(bench, link, more), door);
    await links.became(bench, `${name} with a link`, link, "open");
    await refused(bench, `${name} with a code`, 400, why, codes.use(bench, one, more), door);
    await codes.became(bench, `${name} with a code`, one, "open 0 t");
    const title = `${name} with a passkey`;
    const ask = makes(bench, fresh(), await asked(bench, title, by), { body: more });
    await refused(bench, title, 400, why, ask, door);
    for (const contact of [email, phone, by]) await codes.made(bench, `${name}, otherwise`, contact, 0);
    const right = { registrationConsent: yes() };
    await given(bench, `after ${name}, with the link`, "session-started", links.use(bench, link, right));
    await given(bench, `after ${name}, with the code`, "session-started", codes.use(bench, one, right));

    const invited = await invite(bench);
    const attempt = attempts(invited, registrationConsent);
    const wanted = code(name.startsWith("n") || name === "a no" ? "affirmation_required" : "expired");
    await refused(bench, `${name}, invited`, 400, wanted, accept(bench, attempt), door);
    await went(bench, `${name}, invited`, attempt, 0);
    await joins(bench, `after ${name}, invited`, {
      ...attempt,
      body: () => ({ ...attempt.body("native"), registrationConsent: yes() }),
    });
    await codes.agreed(bench, `after ${name}, invited`, invited.email, 2);

    const headers = (attempt: string) =>
      registrationConsent === undefined ? {} : kept({ for: "google", attempt, submission: registrationConsent });
    const coming = await backNew(bench, google(subject(), back), { journey: "registration" }, headers);
    const clears = registrationConsent === undefined ? {} : { clears: cookieName };
    const unavailable = "registration_consent_unavailable";
    await away(bench, `${name}, back`, unavailable, coming, { door, at: "/register", to: page, ...clears });
    await codes.made(bench, `${name}, back`, back, 0);
  }
  // The address counts for whoever is invited, and Identity alone does not look at it.
  const elsewhere = yes([{ ...first, href: "/terms-of-service" }, second]);
  const moved = await invite(bench);
  await refused(bench, "another address, invited", 400, code("expired"), accept(bench, attempts(moved, elsewhere)));
  const email = nobodys();
  await begun(bench, "another address", await registers(bench, email, { agreed: () => elsewhere }));
  await codes.agreed(bench, "another address", email, 2);

  // Whoever did not come to register is sent to the page that asks them.
  for (const door of doors) {
    const back = nobodys();
    const coming = await backNew(bench, google(subject(), back), { journey: "sign-in" });
    const unavailable = "registration_consent_unavailable";
    await away(bench, `new without registering, ${door}`, unavailable, coming, { door, at: "/register", to: page });
    await codes.made(bench, `new without registering, ${door}`, back, 0);
  }
  // Whoever is there already is asked nothing.
  const who = await codes.person(bench, { address: true, number: true, byCode: true });
  await codes.letIn(bench, "somebody there, with a link", links.use(bench, await links.sent(bench, who.email)));
  await codes.letIn(bench, "somebody there, with a code", codes.use(bench, await codes.sent(bench, who.phone)));
  await arrives(bench, "somebody there, back", await backNew(bench, google(subject(), who.email)));
  // A guest who keeps what they bought is asked as little as before.
  const guest = await guests.guest(bench);
  await guests.claims(bench, "a guest", guest, guests.uses(bench, guest, await guests.sent(bench, guest)));
  await guests.gave(bench, "a guest", guest, [1, 1]);

  // Identity is asked in a span of its own by the TypeScript, and in the request's by the native host.
  const rows = await compare.rows(
    "what was agreed to",
    (side) => bench.databases.on(side, "identity"),
    `SELECT (to_jsonb(row) - 'global_position' - 'span_id' - 'parent_span_id')::text AS row FROM event_store_events row
      WHERE event_type = 'identity.consent.recorded' ORDER BY global_position`,
  );
  compare.note("what was agreed to", rows > 20 ? null : `are ${rows}`);
}
const attempts = (one: Parameters<typeof by>[0], registrationConsent: unknown) =>
  by(one, password(), registrationConsent === undefined ? {} : { registrationConsent });
const cookieName = "chase_sets_registration_consent";
const page = "/sell?x=1";
const kept = (value: object) => ({ cookie: `${cookieName}=${encodeURIComponent(JSON.stringify(value))}` });

/** What they agreed to is stored with them or not at all, and by one of many. At the end nothing is asked for. */
export async function lost(bench: Bench) {
  const consent = codes.identityEvent("consent.recorded");
  const mirrored = keeping("auth_identity_accounts");
  for (const [loss, isStored] of [
    [["before what they agreed to is stored", "identity", consent, false, consent], false],
    [["once what they agreed to is stored", "auth", mirrored, false, mirrored], true],
  ] as const) {
    const [name] = loss;
    await bench.admit({ mode: "open" });
    const [email, own] = [nobodys(), password()];
    const ask = async () => registers(bench, email, { agreed: () => yes(), body: { password: own } });
    await lose(bench, loss, await ask());
    await codes.made(bench, name, email, isStored ? 3 : 0);
    await codes.agreed(bench, name, email, isStored ? 2 : 0);
    await bench.admit({ mode: "open" });
    await begun(bench, `${name}, the next one`, await ask());
    await codes.agreed(bench, `${name}, the next one`, email, 2);
  }
  // What was taken back on one side took other positions there.
  await align(bench);
  await over(bench);
  await bench.admit();
}

export async function many(bench: Bench) {
  await bench.admit({ mode: "open" });
  await inForce(bench);
  const [email, own, asks] = [nobodys(), password(), [] as Ask[]];
  for (let n = 0; n < 6; n += 1) {
    const ask = await registers(bench, email, { agreed: () => yes(), body: { password: own } });
    asks.push(ask("native"));
  }
  const answers = await atOnce(bench, "many who agree", [201, 409, 500], asks);
  const isIn = answers.some(({ status }) => status === 201);
  bench.compare.note("many who agree", isIn ? null : "register nobody");
  await codes.made(bench, "many who agree", email, 3);
  await codes.agreed(bench, "many who agree", email, 2);
  await over(bench);
  await bench.admit();
}
