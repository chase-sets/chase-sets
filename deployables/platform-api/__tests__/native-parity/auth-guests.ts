import { createHash, randomBytes } from "node:crypto";
import { AUTH_GUEST_CHECKOUT_COOKIE_NAME } from "@chase-sets/auth-context";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { id, insert, type CallerName } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import { readable, type Ask, type Door } from "./compare";
import { ago, day } from "./times";

export const contact = "/guest-checkout/contact";
const exit = "/guest-checkout/exit";
const doors = ["front", "back"] as const satisfies readonly Door[];

/** What each gave of themselves. Nobody is called this and nothing is reached at it. */
const defined = {
  "with a contact": { contact_email: "guest-one@example.test", contact_name: "Guest Tamarind" },
  "written otherwise": { contact_email: "\u00a0Guest-Two@Example.TEST ", contact_name: "  Guest  Tamarind\u2028" },
  "without a name": { contact_email: "guest-three@example.test", contact_name: null },
  "with a blank name": { contact_email: "guest-four@example.test", contact_name: " \t" },
  "without an address": { contact_email: " ", contact_name: "Guest Tamarind" },
  "run out": { contact_email: "guest-five@example.test", contact_name: "Guest Tamarind", expires_at: ago(day) },
  "over already": { contact_email: "guest-six@example.test", contact_name: "Guest Tamarind", revoked_at: ago(day) },
  "asks often": { contact_email: "guest-seven@example.test", contact_name: "Guest Tamarind" },
  "taken along": { contact_email: null, contact_name: null },
  "ends elsewhere": { contact_email: null, contact_name: null },
  "crash before": { contact_email: null, contact_name: null },
  "crash after": { contact_email: null, contact_name: null },
  "race of ends": { contact_email: null, contact_name: null },
} as const;
type Name = keyof typeof defined;
const names = Object.keys(defined) as Name[];
const tokens = Object.fromEntries(names.map((name) => [name, `guest_${randomBytes(18).toString("hex")}`])) as Readonly<
  Record<Name, string>
>;
export const ofGuests = [...Object.values(tokens), "Tamarind", "guest-one", "guest-two", "guest-seven"];

export async function seedGuests(db: PgQueryable) {
  for (const [n, name] of names.entries())
    await insert(db, "identity_guest_checkout_tokens", {
      token_id: id("gct", 10 + n),
      account_id: id("acc", 200 + n),
      token_hash: createHash("sha256").update(tokens[name]).digest("hex"),
      expires_at: ago(-day),
      ...defined[name],
    });
}

const cookie = (name: Name) => `${AUTH_GUEST_CHECKOUT_COOKIE_NAME}=${tokens[name]}`;
let places = 0;
const elsewhere = () => ({ "x-forwarded-for": `2001:db8:4c::${(places += 1).toString(16)}` });
const read = ({ at }: Bench, name: Name, more: Readonly<Record<string, string>> = {}): Ask =>
  at(contact, "nobody", { headers: { cookie: cookie(name), ...elsewhere(), ...more } });
const leave = ({ at }: Bench, name: Name, more: Omit<Ask, "path"> = {}): Ask =>
  at(exit, "nobody", { method: "POST", ...more, headers: { cookie: cookie(name), ...more.headers } });
/** Somebody signed in whose browser still has the cookie of a guest. */
const beside = ({ at, fixture }: Bench, path: string, by: CallerName, name: Name, method: "GET" | "POST"): Ask => {
  const { cookie: own, ...headers } = fixture.callers[by].headers;
  const both = [own, cookie(name)].filter((one) => one !== undefined).join("; ");
  return at(path, "nobody", { method, headers: { ...headers, cookie: both, ...elsewhere() } });
};

export async function guests(bench: Bench) {
  const { compare, at, fixture } = bench;
  const required = "Guest checkout token required.";
  const unknown = "Authentication required.";
  const refused = async (name: string, word: string, ask: Ask, door: Door = "front") => {
    const { native } = await compare.same(name, 401, ask, { door });
    compare.note(name, native.text.includes(word) ? null : `is ${native.text.slice(0, 200)}`);
  };
  for (const [name, { may }] of Object.entries(fixture.callers)) {
    const by = name as CallerName;
    for (const method of ["GET", "HEAD"]) {
      const status = by === "checkout guest" ? 200 : 401;
      await compare.same(`${method} the contact by ${name}`, status, at(contact, by, { method, headers: elsewhere() }));
    }
    // A guest would be one no longer.
    if (by === "checkout guest") continue;
    const ask = at(exit, by, { method: "POST" });
    await compare.same(`leaving by ${name}`, may === null ? 401 : 200, ask);
  }

  const none = '{"contactEmail":null,"contactName":null}';
  for (const [name, wanted] of [
    ["with a contact", '{"contactEmail":"guest-one@example.test","contactName":"Guest Tamarind"}'],
    ["written otherwise", '{"contactEmail":"guest-two@example.test","contactName":"Guest  Tamarind"}'],
    ["without a name", none],
    ["with a blank name", none],
    ["without an address", none],
  ] as const)
    for (const door of doors) {
      const { native } = await compare.same(`a guest ${name}, ${door}`, 200, read(bench, name), { door });
      compare.note(`a guest ${name}, ${door}`, native.text === wanted ? null : "is told something else");
    }
  await refused("a guest whose time ran out", unknown, read(bench, "run out"));
  await refused("a guest who left", unknown, read(bench, "over already"));
  // Whoever is signed in is no guest, and an agent is none either.
  for (const by of ["owner", "owner by bearer", "agent that sells"] as const)
    await refused(`the ${by} beside a guest`, required, beside(bench, contact, by, "with a contact", "GET"));
  await compare.same(
    "an old sign-in beside a guest",
    200,
    beside(bench, contact, "expired session", "with a contact", "GET"),
  );
  const last = { cookie: `${AUTH_GUEST_CHECKOUT_COOKIE_NAME}=x; ${cookie("with a contact")}` };
  await compare.same("the last of two cookies", 200, read(bench, "with a contact", last));

  // Leaving takes no body and tells nobody whether there was anything to leave.
  for (const door of doors) {
    const name = door === "front" ? "without a name" : "ends elsewhere";
    await compare.same(`leaving, ${door}`, 200, leave(bench, name, { body: "{" }), { door });
    for (const other of doors) {
      await compare.same(`leaving again, ${other}`, 401, leave(bench, name), { door: other });
      await refused(`the contact of who left, ${other}`, unknown, read(bench, name), other);
    }
  }
  for (const name of ["taken along", "taken along", "run out", "over already"] as const)
    await compare.same(`the owner leaves one ${name}`, 200, beside(bench, exit, "owner", name, "POST"));
  await compare.same("one that was taken along", 401, read(bench, "taken along"));

  const soon = { told: ({ text }: { text: string }) => readable(text.replace(/(?<="retryAfterSeconds":)\d+/u, "0")) };
  const full = async (name: string, surface: string, ask: Ask) => {
    const { native } = await compare.same(name, 429, ask, soon);
    compare.note(
      name,
      native.text.includes(`"surface":"auth.guest-checkout.contact-read.${surface}"`) ? null : "is another",
    );
  };
  for (let n = 0; n < 60; n += 1) await compare.same(`read ${n} of one`, 200, read(bench, "asks often"));
  await full("one read more of one", "session", read(bench, "asks often"));
  await compare.same("a read of another", 200, read(bench, "with a contact"));
  const near = { "x-forwarded-for": "2001:db8:4d::1" };
  for (let n = 0; n < 300; n += 25)
    await Promise.all(
      Array.from({ length: 25 }, () => compare.same("a read of a place", 401, at(contact, "owner", { headers: near }))),
    );
  await full("one read more of a place", "ip", read(bench, "with a contact", near));
  await compare.same("nobody at a full place", 401, at(contact, "nobody", { headers: near }));
}

const ending: Caught = {
  table: "identity_guest_checkout_tokens",
  on: "BEFORE UPDATE ON identity_guest_checkout_tokens",
  when: "NEW.revoked_at IS NOT NULL",
};

/** The host dies while somebody leaves, who then is gone or can leave again. */
export async function lostGuests(bench: Bench) {
  const { compare, databases } = bench;
  const undo = await trap(databases.on("typescript", "auth"), true, ending);
  await compare.alone("leaving, on the other side", "typescript", leave(bench, "crash before"), "front", 500);
  await undo();
  await strike(bench, "auth", "leaving", leave(bench, "crash before"), ending, false);
  await compare.same("leaving again", 200, leave(bench, "crash before"));
  await compare.same("who has left", 401, read(bench, "crash before"));

  await compare.alone("leaving for good, on the other side", "typescript", leave(bench, "crash after"), "front", 200);
  const committing: Caught = {
    ...ending,
    kind: "CONSTRAINT",
    on: "AFTER UPDATE ON identity_guest_checkout_tokens DEFERRABLE INITIALLY DEFERRED",
  };
  await strike(bench, "auth", "leaving for good", leave(bench, "crash after"), committing, true);
  await compare.same("who has left for good", 401, read(bench, "crash after"));
}

export async function rushOfGuests(bench: Bench) {
  const asks = Array.from({ length: 12 }, () => beside(bench, exit, "owner", "race of ends", "POST"));
  await atOnce(bench, "many who leave", [200], asks);
  await bench.compare.alone("who left among many", "native", read(bench, "race of ends"), "front", 401);
}
