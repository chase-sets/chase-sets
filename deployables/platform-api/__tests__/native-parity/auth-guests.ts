import { createHash, randomBytes } from "node:crypto";
import { AUTH_GUEST_CHECKOUT_COOKIE_NAME } from "@chase-sets/auth-context";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { id, insert, type CallerName } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import type { Ask, Door } from "./compare";
import { ago, day } from "./times";

const exit = "/guest-checkout/exit";
const doors = ["front", "back"] as const satisfies readonly Door[];

/** A cookie each. Some are over already. */
const defined = {
  "leaves here": {},
  "leaves elsewhere": {},
  "taken along": {},
  "beside another": {},
  "run out": { expires_at: ago(day) },
  "over already": { revoked_at: ago(day) },
  "crash before": {},
  "crash after": {},
  "race of ends": {},
} as const;
type Name = keyof typeof defined;
const names = Object.keys(defined) as Name[];
const tokens = Object.fromEntries(names.map((name) => [name, `guest_${randomBytes(18).toString("hex")}`])) as Readonly<
  Record<Name, string>
>;
export const ofGuests = Object.values(tokens);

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
const leave = ({ at }: Bench, name: Name, more: Omit<Ask, "path"> = {}): Ask =>
  at(exit, "nobody", { method: "POST", ...more, headers: { cookie: cookie(name), ...more.headers } });
/** Somebody signed in whose browser still has the cookie of a guest. */
const beside = ({ at, fixture }: Bench, by: CallerName, name: Name): Ask => {
  const { cookie: own, ...headers } = fixture.callers[by].headers;
  const both = [own, cookie(name)].filter((one) => one !== undefined).join("; ");
  return at(exit, "nobody", { method: "POST", headers: { ...headers, cookie: both } });
};

/** Leaving takes no body and tells nobody whether there was anything to leave. */
export async function guests(bench: Bench) {
  const { compare, at, fixture } = bench;
  for (const [name, { may }] of Object.entries(fixture.callers)) {
    const by = name as CallerName;
    // A guest would be one no longer.
    if (by === "checkout guest") continue;
    await compare.same(`leaving by ${name}`, may === null ? 401 : 200, at(exit, by, { method: "POST" }));
  }
  for (const [name, door] of [
    ["leaves here", "front"],
    ["leaves elsewhere", "back"],
  ] as const satisfies readonly (readonly [Name, Door])[]) {
    await compare.same(name, 200, leave(bench, name, { body: "{" }), { door });
    for (const other of doors)
      await compare.same(`${name}, again at the ${other}`, 401, leave(bench, name), { door: other });
  }
  for (const name of ["run out", "over already"] as const)
    await compare.same(`one ${name} leaves`, 401, leave(bench, name));
  for (const name of ["taken along", "taken along", "run out", "over already"] as const)
    await compare.same(`the owner leaves one ${name}`, 200, beside(bench, "owner", name));
  await compare.same("one that was taken along", 401, leave(bench, "taken along"));
  // The last of two cookies is the one that counts.
  const last = { cookie: `${AUTH_GUEST_CHECKOUT_COOKIE_NAME}=x; ${cookie("beside another")}` };
  await compare.same("the last of two cookies", 200, leave(bench, "beside another", { headers: last }));
  await compare.same("the last of two cookies, again", 401, leave(bench, "beside another"));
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
  await compare.same("who has left", 401, leave(bench, "crash before"));

  await compare.alone("leaving for good, on the other side", "typescript", leave(bench, "crash after"), "front", 200);
  const committing: Caught = {
    ...ending,
    kind: "CONSTRAINT",
    on: "AFTER UPDATE ON identity_guest_checkout_tokens DEFERRABLE INITIALLY DEFERRED",
  };
  await strike(bench, "auth", "leaving for good", leave(bench, "crash after"), committing, true);
  await compare.same("who has left for good", 401, leave(bench, "crash after"));
}

export async function rushOfGuests(bench: Bench) {
  const asks = Array.from({ length: 12 }, () => beside(bench, "owner", "race of ends"));
  await atOnce(bench, "many who leave", [200], asks);
  await bench.compare.alone("who left among many", "native", leave(bench, "race of ends"), "front", 401);
}
