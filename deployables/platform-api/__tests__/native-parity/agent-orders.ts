import type { Bench } from "./bench";
import { id } from "./callers";
import type { Answers, Ask } from "./compare";
import { profiles } from "./agent-commerce-subject";
import { sides } from "./databases";
import { guestOrder, purchases, reviews } from "./ordering-fixtures";
import { until } from "./streams";

type Headers = Readonly<Record<string, string>>;
type Told = Readonly<{
  ucp: Readonly<{ status: string }>;
  messages?: readonly Readonly<{ code: string }>[];
  permalink_url?: string;
  line_items?: readonly Readonly<{ status: string }>[];
  extensions?: Readonly<{ chase_sets: Readonly<Record<string, unknown>> }>;
}>;

const path = (order: string) => `/ucp/v1/orders/${order}`;
/** Over TLS behind a proxy, as every deployed host is asked. */
const secure: Headers = { "x-forwarded-proto": "https", "x-forwarded-host": "shop.example" };
const from = (address: string): Headers => ({ "ucp-agent": `profile="${address}"` });
const its = from(profiles.granted);
const ask = (order: number | string, headers: Headers): Ask => ({
  path: path(typeof order === "number" ? id("ord", order) : order),
  headers: { ...secure, ...its, ...headers },
});
const codes = ({ ucp, messages = [] }: Told) => [ucp.status, ...messages.map(({ code }) => code)].join();

/** What was expected of an answer that is the same on both sides. */
function expected({ compare }: Bench, name: string, { native }: Answers, wanted: string, tell = codes) {
  const told = tell(native.json<Told>());
  compare.note(name, told === wanted ? null : `is ${told}, not ${wanted}`);
}

/** The owner's purchase, one they sold, one of both kinds and a guest's, for whoever asks. */
export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers))
    for (const order of [purchases.waiting, reviews.open, purchases.own, guestOrder]) {
      const answers = await compare.same(`order ${order} for ${name}`, 200, ask(order, headers));
      const told = codes(answers.native.json<Told>());
      const refused = !may
        ? "error,authentication_required"
        : may.includes("orders.view")
          ? null
          : "error,authorization_forbidden";
      const is = refused ? told === refused : ["success", "error,not_found"].includes(told);
      compare.note(`order ${order} for ${name}`, is ? null : `is ${told}`);
      // Whoever is let in under one profile does not come with another.
      const others = ask(order, { ...headers, ...from(profiles.other) });
      await compare.same(`order ${order} for ${name} elsewhere`, name.includes("agent") ? 403 : 200, others);
    }
  const { headers } = fixture.callers.owner;
  await compare.same("HEAD of an order", 200, { ...ask(purchases.waiting, headers), method: "HEAD" });
}

const side = (told: Told) => String(told.extensions?.chase_sets.perspective);
const earns = (told: Told) => String("seller_net_amount" in (told.extensions?.chase_sets ?? {}));

export async function kinds(bench: Bench) {
  const { compare, fixture } = bench;
  const { owner, stranger } = fixture.callers;
  for (const [name, order] of Object.entries(purchases)) {
    const bought = await compare.same(`a purchase: ${name}`, 200, ask(order, owner.headers));
    // Of one's own, what was bought is told.
    expected(bench, `a purchase: ${name}`, bought, "purchase", side);
    expected(bench, `what ${name} earns`, bought, "false", earns);
    if (order === purchases.unnamed || order === purchases.unknown || order === purchases.own) continue;
    const sold = await compare.same(`a sale: ${name}`, 200, ask(order, stranger.headers));
    expected(bench, `a sale: ${name}`, sold, "sale", side);
    expected(bench, `what the sale of ${name} earns`, sold, "true", earns);
  }
  for (const [name, order] of [
    ["one with holds", 101],
    ["a draft", 102],
    ["one without lines", 110],
    ["one to review", reviews.open],
  ] as const)
    expected(bench, name, await compare.same(name, 200, ask(order, owner.headers)), "sale", side);
  const cancelled = await compare.same("a cancelled one", 200, ask(purchases.cancelled, owner.headers));
  const lines = ({ line_items = [] }: Told) => line_items.map(({ status }) => status).join();
  expected(bench, "a cancelled one", cancelled, "removed", lines);
  await compare.same("the guest's as its seller sees it", 200, ask(guestOrder, stranger.headers));
}

export async function platforms(bench: Bench) {
  const { compare, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const { other, searching, older, newer, without, expired, misshapen, unknown } = profiles;
  for (const [name, header, status, code] of [
    ["one that is kept", `profile="${other}"`, 200, null],
    ["one that only searches", `profile="${searching}"`, 200, "capabilities_incompatible"],
    ["one of an older version", `profile="${older}"`, 422, "version_unsupported"],
    ["one with newer capabilities", `profile="${newer}"`, 200, "capabilities_incompatible"],
    ["one without capabilities", `profile="${without}"`, 200, "capabilities_incompatible"],
    ["one that expired", `profile="${expired}"`, 400, "invalid_profile_url"],
    ["one that is misshapen", `profile="${misshapen}"`, 400, "invalid_profile_url"],
    ["one nobody knows", `profile="${unknown}"`, 400, "invalid_profile_url"],
    ["none by name", "agent/1", 400, "invalid_profile_url"],
    ["one of this machine", 'profile="https://127.0.0.1/agent"', 400, "invalid_profile_url"],
  ] as const) {
    const answers = await compare.same(name, status, ask(purchases.waiting, { ...headers, "ucp-agent": header }));
    expected(bench, name, answers, code ? `error,${code}` : "success");
  }
  // Unlike the catalog, an order is not told to an agent that says nothing of whose it is.
  for (const [name, { headers }] of Object.entries(fixture.callers)) {
    const silent = { path: path(id("ord", purchases.waiting)), headers: { ...secure, ...headers } };
    const answers = await compare.same(`${name} without a platform`, 400, silent);
    expected(bench, `${name} without a platform`, answers, "error,invalid_profile_url");
  }
}

export async function missing(bench: Bench) {
  const { compare, fixture } = bench;
  const { headers } = fixture.callers.owner;
  for (const [name, order] of [
    ["one of others", guestOrder],
    ["one nobody made", 9_999],
    ["a name", "nothing"],
    ["an odd name", "%F0%9F%90%89"],
    ["a reference", "CS-201"],
    ["a space", "%20"],
    ["more than a name", "ord%2F1"],
  ] as const)
    expected(bench, name, await compare.same(name, 200, ask(order, headers)), "error,not_found");
  await compare.same("a name with a zero in it", 500, ask("ord%00", headers), { relayed: true });
}

export async function addresses(bench: Bench) {
  const { compare, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const page = (origin: string) => `${origin}/account/purchases/${id("ord", purchases.waiting)}`;
  for (const [name, more, origin] of [
    ["at the shop", {}, "https://shop.example"],
    ["at a port", { "x-forwarded-host": "shop.example:8443" }, "https://shop.example:8443"],
    ["at the usual port", { "x-forwarded-host": "shop.example:443" }, "https://shop.example"],
    ["in capitals", { "x-forwarded-host": "SHOP.example" }, "https://shop.example"],
    ["at this machine", { "x-forwarded-host": "localhost:6182", "x-forwarded-proto": "http" }, "http://localhost:6182"],
  ] as const) {
    const answers = await compare.same(name, 200, ask(purchases.waiting, { ...headers, ...more }));
    expected(bench, name, answers, page(origin), ({ permalink_url = "" }) => permalink_url);
  }
}

/** An order whose place cannot be read is refused by both, and told again once it can. */
export async function unread(bench: Bench) {
  const { compare, fixture, databases } = bench;
  const { headers } = fixture.callers.owner;
  const everywhere = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "ordering").query(sql, [...values]);
  };
  const ship = (to: unknown) =>
    everywhere("UPDATE ordering_order_pages SET shipping_destination_snapshot = $1 WHERE order_id = $2", [
      JSON.stringify(to),
      id("ord", purchases.waiting),
    ]);
  await ship(null);
  await compare.same("one that goes nowhere", 500, ask(purchases.waiting, headers));
  for (const [name, to] of [
    [
      "a whole place",
      { name: "A", line1: "1 Road", line2: "Flat 2", city: "B", state: "CO", country: "US", postalCode: "1" },
    ],
    ["a place with gaps", { name: null, line1: "", line2: "Flat 2", city: "", state: null }],
    ["a place without anything", {}],
    ["a list", []],
  ] as const) {
    await ship(to);
    await compare.same(name, 200, ask(purchases.waiting, headers));
  }
  await everywhere("ALTER TABLE ordering_order_line_pages RENAME TO ordering_order_line_pages_away");
  await compare.same("one whose lines cannot be read", 500, ask(purchases.waiting, headers));
  await everywhere("ALTER TABLE ordering_order_line_pages_away RENAME TO ordering_order_line_pages");
  await compare.same("one whose lines can be read again", 200, ask(purchases.waiting, headers));
}

export async function relayed({ compare, fixture }: Bench) {
  const { headers } = fixture.callers.owner;
  const relay = { relayed: true };
  const page = { ...headers, origin: "https://shop.example" };
  await compare.same("an order for a page", 200, ask(purchases.waiting, page), relay);
  await compare.same(
    "an order for a page of ours",
    200,
    ask(purchases.waiting, { ...headers, "sec-fetch-site": "same-origin" }),
  );
  const odd = { ...headers, "x-forwarded-host": "caller@shop.example" };
  await compare.same("an order at a host that is none", 200, ask(purchases.waiting, odd), relay);
  const whole = ask(purchases.waiting, headers);
  await compare.same("an order with a slash", 404, { ...whole, path: `${whole.path}/` }, relay);
  await compare.same("a change of an order", 404, { ...whole, method: "POST", body: {} }, relay);
}

/** No log holds a token, nor what an order says of its two sides. */
export async function logs({ compare, fixture, hosts }: Bench) {
  await until(() => hosts.exported().includes("/ucp/v1/orders/{id}"));
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "ucp.negotiation.rejected"],
    ["what was exported", hosts.exported(), "/ucp/v1/orders/{id}"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `does not hold ${told}`);
    for (const secret of fixture.secrets) compare.note(name, text.includes(secret) ? "holds a secret" : null);
  }
}
