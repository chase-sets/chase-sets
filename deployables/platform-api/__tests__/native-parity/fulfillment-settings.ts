import type { Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import {
  attempts,
  guestLists,
  key,
  labelWork,
  notTheirs,
  oddLists,
  savedPreferences,
  unknownWork,
  unreadable,
  withHistory,
} from "./fulfillment-histories";
import { bySide, sent } from "./fulfillment-reads";
import { ago, day, hour } from "./times";

export const recovery = (shipment: number | string) => `${sent(shipment)}/mutation-recovery`;
export const channelPreferences = "/account/sales/channel-shipping-preferences";
export const setup = { account: "/account/seller-shipping-setup", guest: "/guest/seller-shipping-setup" } as const;
export const listHeader = "x-checkout-anonymous-sell-list-id";

type Told = Readonly<Record<string, unknown>>;
const generic = "Something went wrong on our side. Try again, and contact support if it keeps happening.";

/** What became of a change whose answer was lost, for every way it can have ended. */
export async function recoveries(bench: Bench) {
  const { compare, fixture, at } = bench;
  const asking = (shipment: number | string, n: number, caller: CallerName = "owner", method = "GET"): Ask =>
    at(recovery(shipment), caller, { method, headers: { "idempotency-key": key(n) } });
  const expected = async (name: string, ask: Ask, field: string, right: unknown) => {
    const { native } = await compare.same(name, 200, ask);
    const told = native.status === 200 ? native.json<Told>()[field] : right;
    compare.note(name, told === right ? null : `has ${field} ${String(told)}, not ${String(right)}`);
  };

  for (const [n, { name, status }] of attempts.entries()) await compare.same(name, status, asking(101, n + 1));
  for (const [n, status] of labelWork) await expected(`work ${n} on a label`, asking(101, n), "status", status);
  for (const [n, shipment] of unknownWork)
    await expected(`work ${n} on a label of a shipment of nobody`, asking(shipment, n), "status", "confirming");
  for (const shipment of withHistory)
    await expected(`a change of ${shipment} nobody knows`, asking(shipment, 999), "receiptKind", "absent");

  const refusals = new Set<string>();
  for (const [name, shipment] of Object.entries({ ...notTheirs, "no such shipment": 9_999, "a name": "🐉" })) {
    const { native } = await compare.same(`what is not theirs: ${name}`, 409, asking(shipment, 1));
    refusals.add(native.text);
  }
  for (const [name, shipment] of Object.entries(unreadable)) {
    // The attempt with the first key is of another shipment, which is said before the history is read.
    const { native: known } = await compare.same(`what is not read, after a change: ${name}`, 409, asking(shipment, 1));
    const unread = `what nobody can read: ${name}`;
    if (name === "another") {
      const { native } = await compare.same(unread, 409, asking(shipment, 999));
      for (const { text } of [known, native]) refusals.add(text);
      continue;
    }
    compare.note(unread, known.text.includes(generic) ? "is read first" : null);
    // The TypeScript API says of a shipment without lines that it must have one. The native host says it is on our side.
    if (name === "lines") await compare.alone(unread, "typescript", asking(shipment, 999), "front", 409);
    const answer =
      name === "lines"
        ? await compare.alone(unread, "native", asking(shipment, 999), "front", 409)
        : (await compare.same(unread, 409, asking(shipment, 999))).native;
    compare.note(unread, answer.text.includes(generic) ? null : answer.text);
  }
  compare.note("what is not theirs", refusals.size === 1 ? null : "is told in several ways");

  for (const bad of ["", "1", key(1).toUpperCase().replace("8000", "C000"), `${key(1)}, ${key(1)}`, ` ${key(1)}`]) {
    // Whitespace around a header is no part of it.
    const status = bad.trim() === key(1) ? 200 : 400;
    for (const caller of ["owner", "nobody"] as const) {
      const ask = at(recovery(101), caller, { headers: { "idempotency-key": bad } });
      await compare.same(
        `the key ${JSON.stringify(bad)} by ${caller}`,
        status === 200 && caller === "nobody" ? 401 : status,
        ask,
      );
    }
  }
  await compare.same("no key", 400, at(recovery(101), "owner"));
  for (const [name, caller] of Object.entries(fixture.callers)) {
    const isSeller = refusal(caller, "fulfillment.view") === null && !name.includes("platform");
    const status =
      refusal(caller, "fulfillment.view") ?? (isSeller && !["stranger", "recovery"].includes(name) ? 200 : 409);
    for (const method of ["GET", "HEAD"])
      await compare.same(`${method} a change by ${name}`, status, asking(101, 1, name as CallerName, method));
  }
}

export const policy = (n: number, change: Told = {}, own: Told = {}) => ({
  policy_id: `opp_${n}`,
  label: `Policy ${n}`,
  status: "active",
  policy_version: `v${n}`,
  effective_from: ago(day),
  effective_until: null,
  created_by_user_id: id("usr", 9),
  created_at: ago(2 * day),
  updated_at: ago(day),
  activated_at: ago(n * hour),
  payload: {
    maxLetterUnits: 10 + n,
    maxLetterWeightOunces: 3.2,
    maxLetterThicknessInches: 0.2,
    maxLetterDeclaredValueAmount: 19.99,
    letterEnvelopeWeightOunces: 0.55,
    parcelPackagingWeightOunces: 2.31,
    signatureRequiredDeclaredValueAmount: null,
    insuranceRequiredDeclaredValueAmount: 400.5,
    policyVersion: `v${n}`,
    ...own,
  },
  ...change,
});

/** How an account ships its channel orders: what it saved, held to the postage policy in force. */
export async function preferences(bench: Bench) {
  const { compare, databases, at } = bench;
  const everywhere = async (context: "ordering" | "fulfillment", sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, context).query(sql, [...values]);
  };
  const policies = async (...rows: readonly ReturnType<typeof policy>[]) => {
    await everywhere("ordering", "DELETE FROM ordering_postage_policy_pages");
    for (const row of rows)
      await everywhere(
        "ordering",
        "INSERT INTO ordering_postage_policy_pages SELECT * FROM jsonb_populate_record(NULL::ordering_postage_policy_pages, $1)",
        [JSON.stringify(row)],
      );
  };
  const both = async (name: string, status = 200) => {
    for (const caller of ["owner", "stranger"] as const)
      await compare.same(`${name}, for ${caller}`, status, at(channelPreferences, caller));
  };
  const { native } = await compare.same("what was saved last", 200, at(channelPreferences, "owner"));
  const is = JSON.stringify(native.json<Told>().preferences);
  compare.note("what was saved last", is === JSON.stringify(savedPreferences) ? null : `is ${is}`);
  await both("no policy");
  await compare.same("with a query", 200, at(`${channelPreferences}?limit=x`, "owner"));

  for (const [name, ...rows] of [
    ["one policy", policy(1)],
    ["the one activated last", policy(3), policy(1), policy(2)],
    ["one that was never activated", policy(3, { activated_at: null }), policy(4)],
    ["one that is over", policy(1, { effective_until: ago(hour) })],
    ["one that ends", policy(1, { effective_until: ago(-hour) })],
    ["one that is to come", policy(1, { effective_from: ago(-hour) })],
    ["one that is not active", policy(1, { status: "draft" })],
    [
      "one of whole numbers",
      policy(1, {}, { maxLetterUnits: 4.0, maxLetterDeclaredValueAmount: 60, maxLetterWeightOunces: 9 }),
    ],
    [
      "one that allows nothing",
      policy(1, {}, { maxLetterUnits: 0, maxLetterThicknessInches: 0, letterEnvelopeWeightOunces: 0 }),
    ],
  ] as const) {
    await policies(...rows);
    await both(name);
  }

  // The TypeScript API answers with what it can work out. The native host says the rules cannot be read.
  await policies(policy(1, {}, { maxLetterUnits: "8" }));
  await compare.alone("a policy of texts", "native", at(channelPreferences, "owner"), "front", 503);
  await everywhere("ordering", "ALTER TABLE ordering_postage_policy_pages RENAME TO parity_policies");
  await both("a policy nobody can read", 503);
  await everywhere("ordering", "ALTER TABLE parity_policies RENAME TO ordering_postage_policy_pages");
  await policies();

  const stream = `fulfillment.channel-shipping-preferences-${accounts.owner}`;
  const store = (column: string, value: string) =>
    everywhere(
      "fulfillment",
      `UPDATE event_store_events SET ${column} = $1 WHERE stream_id = $2 AND stream_version = 2`,
      [value, stream],
    );
  const saved = (change: Told) => JSON.stringify({ preferences: { ...savedPreferences, ...change } });
  for (const [column, value, right] of [
    ["payload", saved({ maxLetterCards: 1.5 }), saved({})],
    ["payload", saved({ envelopeWeightOunces: 0.75 }), saved({})],
    ["payload", saved({ expeditedService: "Express" }), saved({})],
    ["payload", "{}", saved({})],
    ["for_account_id", accounts.stranger, accounts.owner],
    ["event_type", "fulfillment.parity.noted", "fulfillment.channel-shipping-preferences.set"],
  ] as const) {
    await store(column, value);
    // They differ in one header: the 500 of the native host is that of every route.
    const name = `saved with the ${column} ${value}`;
    const [typescript, native] = await Promise.all(
      sides.map((side) => compare.alone(name, side, at(channelPreferences, "owner"), "front", 500)),
    );
    compare.note(name, typescript!.text === native!.text ? null : `${typescript!.text} is ${native!.text}`);
    const mayKeep = [typescript, native].map((answer) => answer!.headers["cache-control"]).join();
    compare.note(name, mayKeep === "private, no-store,private, no-cache" ? null : mayKeep);
    await store(column, right);
  }
  await both("saved again");
}

/** Where a seller ships from: an account's by who asks, a guest's by the list it names. */
export async function setups(bench: Bench) {
  const { compare, fixture, at } = bench;
  const asking = (list: string, caller: CallerName = "nobody", method = "GET") =>
    at(setup.guest, caller, { method, headers: { [listHeader]: list } });
  for (const [list, status] of Object.entries(guestLists)) {
    const { native } = await compare.same(`the list ${list}`, 200, asking(`anon_${list}`));
    const is = native.json<Told>().supportStatus;
    compare.note(`the list ${list}`, is === status ? null : `is ${String(is)}`);
    await compare.same(`HEAD of the list ${list}`, 200, asking(`anon_${list}`, "nobody", "HEAD"));
  }
  for (const list of oddLists) await compare.same(`the list ${list}`, 503, asking(`anon_${list}`));
  for (const [list, status] of [
    ["", 400],
    ["anon_", 400],
    ["anon_a.b", 400],
    ["anon_é", 400],
    [accounts.owner, 400],
    ["anon_saved, anon_saved", 400],
    [`anon_${"1".repeat(155)}`, 200],
    [`anon_${"1".repeat(156)}`, 400],
  ] as const)
    await compare.same(`the list ${JSON.stringify(list)}`, status, asking(list));
  await compare.same("no list", 400, at(setup.guest, "nobody"));

  for (const [name, { may }] of Object.entries(fixture.callers)) {
    const status = may === null || may.includes("guest-checkout.manage") ? 403 : 200;
    for (const method of ["GET", "HEAD"]) {
      await compare.same(`${method} the setup of ${name}`, status, at(setup.account, name as CallerName, { method }));
      await compare.same(`${method} a guest's by ${name}`, 200, asking("anon_enabled", name as CallerName, method));
    }
  }
  const { native } = await compare.same("one's own", 200, at(setup.account, "stranger"));
  compare.note("one's own", native.json<Told>().setup === null ? "is not there" : null);
  for (const [query, isEmpty] of [
    ["?", true],
    ["?&", true],
    ["?a=1", false],
    ["?a", false],
    ["?=", true],
    ["?limit=", false],
  ] as const) {
    await compare.same(`a setup with ${query}`, isEmpty ? 200 : 400, at(`${setup.account}${query}`, "stranger"));
    const ask = at(`${setup.guest}${query}`, "nobody", { headers: { [listHeader]: "anon_enabled" } });
    await compare.same(`a guest's setup with ${query}`, isEmpty ? 200 : 400, ask);
  }
  await compare.same("a query before who asks", 400, at(`${setup.account}?a=1`, "nobody"));
}

/** What the TypeScript API writes behind the native host is what that host reads. */
export async function afterChanges(bench: Bench) {
  const { compare, at } = bench;
  const relay = { door: "back" } as const;
  const headers = { "idempotency-key": key(900) };
  const packing = at(`${bySide.sold}/${id("shp", 101)}/packing/start`, "owner", { method: "POST", headers, body: {} });
  const ask = at(recovery(101), "owner", { headers });
  await compare.same("before packing", 200, ask);
  await compare.same("packing", 200, packing, relay);
  const { native } = await compare.same("after packing", 200, ask);
  const { status, shipmentStatus } = native.json<Told>();
  compare.note("after packing", status === "succeeded" && shipmentStatus === "packing" ? null : `is ${String(status)}`);

  const chosen = { ...savedPreferences, maxLetterCards: 5, expeditedService: "Priority" };
  for (const [caller, version] of [
    ["owner", 2],
    ["stranger", 0],
  ] as const) {
    const put = { method: "PUT", body: { version, preferences: chosen } };
    await compare.same(`${caller} chooses`, 200, at(channelPreferences, caller, put), relay);
    const { native } = await compare.same(`what ${caller} chose`, 200, at(channelPreferences, caller));
    const is = native.json<Told>().version;
    compare.note(`what ${caller} chose`, is === version + 1 ? null : `is version ${String(is)}`);
  }

  const origin = {
    name: " A Seller ",
    line1: "2 Side St",
    line2: null,
    city: "Austin",
    state: "tx",
    postalCode: "78701",
    country: "us",
  };
  const body = { origin, labelPreference: "prepaid-label" };
  const list = { [listHeader]: "anon_new" };
  for (const [name, ask] of [
    ["a new setup", at(setup.account, "owner")],
    ["another setup", at(setup.account, "stranger")],
    ["a guest's setup", at(setup.guest, "nobody", { headers: list })],
  ] as const) {
    await compare.same(`${name} is saved`, 200, { ...ask, method: "PUT", body }, relay);
    const { native } = await compare.same(name, 200, ask);
    compare.note(name, native.json<Told>().setup ? null : "is not there");
  }
  await turnedOn(bench);
}

/** Shipping turns on by the first read of an active account's setup, which the native host leaves to the TypeScript API. */
async function turnedOn({ compare, databases, at }: Bench) {
  const everywhere = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "fulfillment").query(sql, [...values]);
  };
  for (const [caller, account, method] of [
    ["recovery", accounts.recovery, "GET"],
    ["platform admin", accounts.platform, "HEAD"],
  ] as const) {
    const ask = at(setup.account, caller);
    const is = async (name: string, right: string) => {
      const { native } = await compare.same(`${caller} ${name}`, 200, ask);
      const { supportStatus, revision } = native.json<Told>();
      const told = `${String(supportStatus)} at ${String(revision)}`;
      compare.note(`${caller} ${name}`, told === right ? null : `is ${told}, not ${right}`);
    };
    const become = (status: string) =>
      everywhere(
        `INSERT INTO fulfillment_account_pages (account_id, display_name, status, updated_at) VALUES ($1, 'Shop', $2, $3)
         ON CONFLICT (account_id) DO UPDATE SET status = EXCLUDED.status`,
        [account, status, ago(day)],
      );
    await is("nobody knows yet", "missing at 1");
    await become("suspended");
    await is("suspended", "missing at 1");
    await become("active");
    await everywhere("ALTER TABLE fulfillment_account_pages RENAME TO parity_accounts");
    await compare.same(`${caller} whose status nobody can read`, 503, ask);
    await everywhere("ALTER TABLE parity_accounts RENAME TO fulfillment_account_pages");
    await compare.same(`${caller} is active`, 200, at(setup.account, caller, { method }), { relayed: true });
    await is("after that", "enabled at 2");
    await become("suspended");
    await is("suspended later", "enabled at 2");
  }
}
