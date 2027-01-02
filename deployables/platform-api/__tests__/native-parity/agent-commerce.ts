import type { Bench } from "./bench";
import { id } from "./callers";
import type { Answers, Ask } from "./compare";
import { profiles } from "./agent-commerce-subject";
import { items } from "./discovery-fixtures";
import { searched } from "./discovery-search-fixtures";
import { sides, type Side } from "./databases";
import { until } from "./streams";

const own = "/ucp/v1";
const routes = { search: `${own}/catalog/search`, lookup: `${own}/catalog/lookup`, product: `${own}/catalog/product` };
type Route = keyof typeof routes;
type Headers = Readonly<Record<string, string>>;
type Told = Readonly<{
  ucp: Readonly<{ status: string }>;
  messages?: readonly Readonly<{ code: string }>[];
  product?: Product;
  products?: readonly Product[];
  pagination?: Readonly<{ has_next_page: boolean; cursor?: string; total_count?: number }>;
}>;
type Product = Readonly<{
  id: string;
  url?: string;
  media?: readonly Readonly<{ url: string }>[];
  variants: readonly Readonly<{ id: string; price: Readonly<{ currency: string; amount: number }> }>[];
}>;

const item = (n: number) => id("cit", n);
const rich = item(items.rich);
const pikachu = item(searched.pikachu);
const priced = item(searched.charizard);
/** Over TLS behind a proxy, as every deployed host is asked. */
const secure: Headers = { "x-forwarded-proto": "https", "x-forwarded-host": "shop.example" };
const from = (address: string): Headers => ({ "ucp-agent": `profile="${address}"` });
/** Each is counted for itself where a platform is asked for its profile. */
const caller = (n: number): Headers => ({ "x-forwarded-for": `192.0.2.${n}` });
const ask = (route: Route, body: unknown, headers: Headers = {}): Ask => ({
  path: routes[route],
  method: "POST",
  body,
  headers: { ...secure, ...headers },
});
/** One question that each of them has an answer to. */
const simple = { search: { query: "pikachu" }, lookup: { ids: [pikachu] }, product: { id: pikachu } } as const;
const every = Object.keys(simple) as readonly Route[];

/** What was expected of an answer that is the same on both sides. */
function expected({ compare }: Bench, name: string, { native }: Answers, wanted: string, tell: (told: Told) => string) {
  const told = tell(native.json<Told>());
  compare.note(name, told === wanted ? null : `is ${told}, not ${wanted}`);
}
const codes = ({ ucp, messages = [] }: Told) => [ucp.status, ...messages.map(({ code }) => code)].join();
const count = (told: Told) => `${told.products?.length} ${codes(told)}`;
const variants = ({ product }: Told) =>
  (product?.variants ?? []).map(({ price }) => `${price.amount} ${price.currency}`).join();

export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [name, { headers }] of Object.entries(fixture.callers)) {
    const isAgent = name.includes("agent");
    await compare.same(`the profile for ${name}`, 200, { path: own, headers: { ...secure, ...headers } });
    for (const route of every) {
      const answers = await compare.same(`${route} for ${name}`, 200, ask(route, simple[route], headers));
      expected(bench, `${route} for ${name}`, answers, "success", ({ ucp }) => ucp.status);
      // Whoever is let in under one profile does not come with another.
      const others = ask(route, simple[route], { ...headers, ...from(profiles.other) });
      await compare.same(`${route} for ${name} from another platform`, isAgent ? 403 : 200, others);
      const its = ask(route, simple[route], { ...headers, ...from(profiles.granted) });
      await compare.same(`${route} for ${name} from its platform`, 200, its);
    }
  }
  await compare.same("HEAD of the profile", 200, { path: own, method: "HEAD", headers: secure });
}

export async function platforms(bench: Bench) {
  const { compare, fixture } = bench;
  const { granted, other } = profiles;
  const agent = fixture.callers["agent of the catalog only"].headers;
  for (const [n, [name, header, statuses, code]] of (
    [
      ["one that is kept", `profile="${other}"`, 200, null],
      ["one among other words", `agent/1; v=2, profile="${other}"; more`, 200, null],
      ["one with its port", `profile="${other.replace(".test", ".test:443")}"`, 200, null],
      ["one that only searches", `profile="${profiles.searching}"`, [200, 200, 200], "capabilities_incompatible"],
      ["one that only finds", `profile="${profiles.finding}"`, [200, 200, 200], null],
      ["one of an older version", `profile="${profiles.older}"`, 422, "version_unsupported"],
      ["one with newer capabilities", `profile="${profiles.newer}"`, 200, "capabilities_incompatible"],
      ["one without capabilities", `profile="${profiles.without}"`, 200, "capabilities_incompatible"],
      // Nobody has these names, so what is kept no longer, or was never well said, is looked for in vain.
      ["one that expired", `profile="${profiles.expired}"`, 400, "invalid_profile_url"],
      ["one that is misshapen", `profile="${profiles.misshapen}"`, 400, "invalid_profile_url"],
      ["one nobody knows", `profile="${profiles.unknown}"`, 400, "invalid_profile_url"],
      ["two", `profile="${granted}", profile="${other}"`, 400, "invalid_profile_url"],
      ["none", "agent/1", 400, "invalid_profile_url"],
      ["an empty one", 'profile=""', 400, "invalid_profile_url"],
      ["one without quotes", `profile=${other}`, 400, "invalid_profile_url"],
      ["one with a space", `profile="${other} "`, 400, "invalid_profile_url"],
      ["one that is not safe", `profile="${other.replace("https", "http")}"`, 400, "invalid_profile_url"],
      ["one with a user", `profile="${other.replace("//", "//me@")}"`, 400, "invalid_profile_url"],
      ["one with a part", `profile="${other}#here"`, 400, "invalid_profile_url"],
      ["one with an empty part", `profile="${other}#"`, 400, "invalid_profile_url"],
      ...[
        "https://127.0.0.1/agent",
        "https://10.0.0.8/agent",
        "https://172.16.0.1/agent",
        "https://192.168.1.1/agent",
        "https://169.254.169.254/latest",
        "https://100.64.0.1/agent",
        "https://0.0.0.0/agent",
        "https://2130706433/agent",
        "https://0x7f.1/agent",
        "https://[::1]/agent",
        "https://[::ffff:127.0.0.1]/agent",
        "https://[fd00::1]/agent",
        "https://[fe80::1]/agent",
        "https://localhost/agent",
        "https://agent.localhost/agent",
        "https://intranet/agent",
        "https://agent.example.test:8443/agent",
        "https://printer.local/agent",
      ].map((address) => [address, `profile="${address}"`, 400, "invalid_profile_url"] as const),
    ] as const
  ).entries())
    for (const [at, route] of every.entries()) {
      const status = typeof statuses === "number" ? statuses : statuses[at]!;
      const its = `${route} from ${name}`;
      const answers = await compare.same(its, status, ask(route, simple[route], { ...caller(n), "ucp-agent": header }));
      // One of the two kinds of question may be answered.
      const isMixed = name.includes("that only");
      if (isMixed) continue;
      if (code) expected(bench, its, answers, `error,${code}`, codes);
      else expected(bench, its, answers, "success", ({ ucp }) => ucp.status);
    }
  // The words have to be those of the grant, and not only of the same place.
  const same = ask("product", simple.product, { ...agent, ...from(granted.replace(".test", ".test:443")) });
  await compare.same("an agent that writes its platform otherwise", 403, same);
  const refused = ask("product", simple.product, { ...agent, ...from(profiles.older) });
  await compare.same("an agent from a platform that is too old", 422, refused);
}

/** One caller names ten platforms in a minute that nobody has kept. Another goes on, and so does whoever is kept. */
export async function often(bench: Bench) {
  const { compare } = bench;
  const named = (n: number, address: string) => ask("lookup", simple.lookup, { ...caller(n), ...from(address) });
  const unknown = (n: number) => `${profiles.unknown}-${n}`;
  for (let n = 0; n < 10; n++) await compare.same(`new platform ${n}`, 400, named(200, unknown(n)));
  const refused = await compare.same("one new platform too many", 429, named(200, unknown(10)));
  expected(bench, "one new platform too many", refused, "error,rate_limited", codes);
  await compare.same("one again that was asked for in vain", 429, named(200, unknown(0)));
  await compare.same("one that is kept, for the same caller", 200, named(200, profiles.other));
  await compare.same("a new platform for another caller", 400, named(201, unknown(10)));
}

const usd = { currency: "USD" };

export async function searches(bench: Bench) {
  const { compare, voyage } = bench;
  const omitted = "listings_omitted_currency";
  for (const [body, wanted] of [
    [{}, `success,${omitted}`],
    [{ query: "pikachu" }, `success,${omitted},${omitted}`],
    [{ query: "  PIKACHU " }, `success,${omitted},${omitted}`],
    [{ query: 5 }, `success,${omitted}`],
    [{ query: "many" }, "success"],
    [{ query: "pikachu", context: usd }, `success,${omitted},${omitted}`],
    [{ query: "charizard", context: { currency: " jpy " } }, null],
    [{ query: "charizard", context: { currency: "KWD" } }, null],
    [{ query: "charizard", context: { currency: "EUR" } }, null],
    [{ query: "charizard", context: { currency: "ZZZ" } }, null],
    [{ query: "charizard", context: { currency: 5 } }, null],
    [{ query: "charizard", context: [usd] }, null],
    [{ filters: { categories: ["pokemon"] } }, null],
    [{ filters: { categories: ["pokemon", "sealed", 5, null] } }, null],
    [{ filters: { categories: ["Pokémon", "Cards"] } }, null],
    [{ filters: { categories: ["nothing"] } }, "success"],
    [{ filters: { categories: [""] } }, null],
    [{ filters: { categories: "pokemon" } }, null],
    [{ filters: { tag: "fire" } }, null],
    [{ filters: { tag: " mouse " } }, null],
    [{ filters: { language: "ja" } }, null],
    [{ filters: { blueprintId: "bpr_seed_pokemon_card_single" } }, null],
    [{ filters: { price: { min: 100 } } }, null],
    [{ filters: { price: { min: 100 } }, context: usd }, null],
    [{ filters: { price: { max: 999 } }, context: usd }, null],
    [{ filters: { price: { min: 1_000, max: 1_300 } }, context: usd }, null],
    [{ filters: { price: { min: 1_300, max: 1_000 } }, context: usd }, null],
    [{ filters: { price: { min: 0, max: 100_000 } }, context: { currency: "CAD" } }, null],
    [{ filters: { price: { max: 5_000 } }, context: { currency: "JPY" } }, null],
    [{ filters: { price: { max: 5_000 } }, context: { currency: "KWD" } }, null],
    [{ filters: { price: { max: 5_000 } }, context: { currency: "none" } }, null],
    [{ filters: { price: { min: -1, max: 1.5 } }, context: usd }, null],
    [{ filters: { price: { min: "100" } }, context: usd }, null],
    [{ filters: { price: { max: 9_007_199_254_740_992 } }, context: usd }, null],
    [{ filters: { price: [100] }, context: usd }, null],
    [{ filters: "tag" }, null],
    [{ query: "pikachoo" }, null],
    [{ query: "lonely mint" }, null],
    [{ query: "cel 020" }, null],
    [{ query: "the of" }, null],
    [{ query: "zzdown" }, null],
    [{ query: "zzlate agents" }, null],
    [{ query: "pikachu ".repeat(60) }, null],
    [{ query: "“Rúnir” \u{1f409}" }, null],
    ...[1, 2, 0, -3, 1.9, 20, 21, 99, "2", " 3 ", "0x2", "", "ten", null, [2], 1e300].map(
      (limit) => [{ query: "pikachu", pagination: { limit } }, null] as const,
    ),
  ] as const) {
    const name = `a search for ${JSON.stringify(body).slice(0, 90)}`;
    const answers = await compare.same(name, 200, ask("search", body));
    if (wanted) expected(bench, name, answers, wanted, codes);
    compare.note(name, sameAsked(voyage.asked("typescript"), voyage.asked("native")));
    compare.note(name, voyage.asked("behind").length === 0 ? null : "was asked of the host behind");
  }
  const elsewhere = "one that is sold in other currencies";
  const priced = await compare.same(
    elsewhere,
    200,
    ask("search", { query: "charizard", context: { currency: "EUR" } }),
  );
  expected(bench, elsewhere, priced, "true", (told) => String(codes(told).includes("currency_mismatch")));
  const { native } = await compare.same("both that have a price", 200, ask("search", { query: "pikachu" }));
  const found = native.json<Told>().products?.map((product) => product.id) ?? [];
  const isFound = [searched.pikachu, searched.reversed].every((n) => found.includes(item(n)));
  compare.note("both that have a price", isFound ? null : "are not both told");
  await compare.same("a search with a zero", 500, ask("search", { query: "a\u0000b" }));
  await compare.same("a category with a zero", 500, ask("search", { filters: { categories: ["a\u0000b"] } }));
}

type Asked = readonly Readonly<{ body: string }>[];
const sameAsked = (one: Asked, other: Asked) => {
  const texts = (asked: Asked) =>
    JSON.stringify(asked.map(({ body }) => (JSON.parse(body) as Readonly<{ input: unknown }>).input));
  return texts(one) === texts(other) ? null : `asked ${one.length} and ${other.length} times what is not the same`;
};

/** Pages, each after the one before it, by turns with the cursor that the other host gave. */
export async function pages(bench: Bench) {
  const { compare } = bench;
  for (const [body, least] of [
    // What was found by its meaning has no page after it.
    [{ query: "pikachu", pagination: { limit: 1 } }, 1],
    [{ query: "many", pagination: { limit: 20 } }, 2],
    [{ filters: { categories: ["pokemon", "sealed"] }, pagination: { limit: 2 } }, 3],
    [{ filters: { tag: "many" }, pagination: { limit: 20 } }, 8],
    [{ filters: { price: { max: 100_000 } }, context: usd, pagination: { limit: 1 } }, 1],
  ] as const) {
    const name = `the pages of ${JSON.stringify(body)}`;
    let cursors: Readonly<Record<Side, string | undefined>> | null = null;
    let page = 0;
    for (; page < 8; page += 1) {
      const last: Readonly<Record<Side, string | undefined>> | null = cursors;
      const { typescript, native } = await compare.same(`page ${page} of ${name}`, 200, (side) => {
        const giver = page % 2 ? side : sides.find((other) => other !== side)!;
        return ask("search", { ...body, pagination: { ...body.pagination, ...(last && { cursor: last[giver] }) } });
      });
      const next = {
        typescript: typescript.json<Told>().pagination?.cursor,
        native: native.json<Told>().pagination?.cursor,
      };
      if (!next.typescript || !next.native) break;
      cursors = next;
    }
    compare.note(name, Math.min(page + 1, 8) >= least ? null : `are ${page + 1}`);
    if (!cursors) continue;
    const { native } = cursors;
    const moved = ask("search", { query: "charizard", pagination: { limit: 1, cursor: native } });
    await compare.same(`a cursor of ${name} for another search`, 200, moved);
  }
  for (const cursor of ["x", "e30", " ", "WzFd", 5])
    await compare.same(
      `a cursor that is ${JSON.stringify(cursor)}`,
      200,
      ask("search", { query: "pikachu", pagination: { cursor } }),
    );
}

export async function lookups(bench: Bench) {
  const { compare } = bench;
  const many = (length: number) => Array.from({ length }, (_, n) => `named-${n + 2}`);
  for (const [name, body, wanted] of [
    ["one", { ids: [pikachu] }, "1 success"],
    ["one by its name", { ids: ["searched-401"] }, "1 success"],
    ["one by its id alone", { id: ` ${pikachu} ` }, "1 success"],
    ["one by every name", { ids: ["searched-401", pikachu, "searched-401", pikachu] }, "1 success"],
    ["one by a name it had", { ids: ["old-charizard", rich] }, "1 success,listings_omitted_currency"],
    ["several", { ids: [rich, pikachu, priced, item(searched.reversed)] }, null],
    ["several, others between", { ids: ["none", rich, 5, null, " ", item(items.boxed), pikachu] }, null],
    ["one that has nothing to be sold at", { ids: [item(searched.box)] }, "0 success"],
    ["none", { ids: [] }, "0 success"],
    ["none beside an id", { ids: [], id: pikachu }, "0 success"],
    ["nothing", {}, "0 success"],
    ["no list", { ids: pikachu }, "0 success"],
    ["no list beside an id", { ids: pikachu, id: pikachu }, "1 success"],
    ["with spaces around it", { ids: [` ${pikachu} `] }, null],
    ["more than are told", { ids: [...many(20), pikachu] }, "0 success"],
    ["as many as are told", { ids: [...many(19), pikachu] }, "1 success"],
    ["many of the same", { ids: Array.from({ length: 30 }, () => pikachu) }, "1 success"],
  ] as const) {
    const answers = await compare.same(`items: ${name}`, 200, ask("lookup", body));
    if (wanted) expected(bench, `items: ${name}`, answers, wanted, count);
    await compare.same(`items: ${name}, in dollars`, 200, ask("lookup", { ...body, context: usd }));
    const bounded = { ...body, context: { currency: "CAD" }, filters: { price: { min: 500 } } };
    await compare.same(`items: ${name}, with a bound`, 200, ask("lookup", bounded));
  }
  await compare.same("items: a zero", 500, ask("lookup", { ids: ["a\u0000b"] }));
}

export async function products(bench: Bench) {
  const { compare } = bench;
  const missing = "error,product_not_found";
  for (const [name, body, wanted] of [
    ["by its id", { id: pikachu }, "success"],
    ["by its name", { id: " searched-401 " }, "success"],
    ["by a list", { ids: [pikachu, rich] }, "success"],
    ["by an id beside a list", { id: pikachu, ids: [rich] }, "success"],
    ["by an empty id beside a list", { id: " ", ids: [" ", pikachu] }, "success"],
    ["with listings in two currencies", { id: rich }, "success,listings_omitted_currency"],
    ["by a name it had", { id: "old-charizard" }, null],
    ["without a page of its own", { id: item(searched.native) }, missing],
    ["that has nothing to be sold at", { id: item(searched.box) }, missing],
    ["that is unnamed", { id: item(items.unnamed) }, null],
    ["that is odd", { id: item(items.odd) }, null],
    ["that is a draft", { id: item(items.retired) }, null],
    ["of nobody", { id: "nothing" }, missing],
    ["that is a number", { id: 5 }, missing],
    ["that is not named", {}, missing],
    ["with very many listings", { id: "named-1" }, null],
  ] as const) {
    const answers = await compare.same(`an item ${name}`, 200, ask("product", body));
    if (wanted) expected(bench, `an item ${name}`, answers, wanted, codes);
  }
  await compare.same("an item with a zero", 500, ask("product", { id: "a\u0000b" }));
}

export async function prices(bench: Bench) {
  const { compare } = bench;
  for (const n of [rich, pikachu, priced, item(searched.reversed), item(items.plain)])
    for (const currency of ["USD", "usd", "\u00a0CAD ", "JPY", "KWD", "EUR", "XQQ", "ZZZ", "US", "", null, 7])
      for (const price of [
        undefined,
        {},
        { min: 0 },
        { min: 1_050 },
        { max: 1_250 },
        { min: 1_050, max: 1_250 },
        { min: 1_300, max: 1_200 },
        { min: 1_234, max: 1_234 },
        { max: 0 },
        { min: 99_999_999 },
        { min: "1050" },
        { min: 10.5 },
        { min: -1, max: 1_250 },
        { min: null, max: true },
        [1],
      ]) {
        const body = { context: { currency }, filters: { price } };
        const name = `${n} in ${JSON.stringify(currency)} within ${JSON.stringify(price)}`;
        await compare.same(name, 200, ask("product", { id: n, ...body }));
        await compare.same(`${name}, among others`, 200, ask("lookup", { ids: [n, "none"], ...body }));
      }
  // Without these, two answers without a listing would pass for the same.
  for (const [n, currency, wanted] of [
    [priced, "JPY", "1200 JPY,1200 JPY"],
    [priced, "KWD", "1234 KWD"],
    [priced, "USD", "999 USD"],
    [pikachu, "USD", "999 USD,1250 USD"],
  ] as const) {
    const name = `${n} priced in ${currency}`;
    const answers = await compare.same(name, 200, ask("product", { id: n, context: { currency } }));
    expected(bench, name, answers, wanted, (told) => variants(told).split(",").sort().reverse().join());
  }
}

export async function bodies({ compare }: Bench) {
  for (const route of every) {
    for (const body of ["null", "[]", '["ids"]', "5", '"text"', "\ufeff{}", "", " ", "{", "{}{}", '{"ids": ["'])
      await compare.same(`${route} with ${JSON.stringify(body)}`, 200, ask(route, body));
    // What this host cannot read may say something to the other.
    const surrogate = JSON.stringify(simple[route]).replace(/\}$/, ',"more":"\\ud800"}');
    const deep = `${"[".repeat(200)}${"]".repeat(200)}`;
    for (const body of [surrogate, '{"more":1e999}', `{"more":${deep}}`])
      await compare.same(`${route} with ${JSON.stringify(body).slice(0, 60)}`, 200, ask(route, body), {
        relayed: true,
      });
    const said = JSON.stringify(simple[route]);
    for (const type of ["text/plain", "", "application/json; charset=latin1"])
      await compare.same(`${route} with ${type}`, 200, ask(route, said, { "content-type": type }));
    await compare.same(`${route} said twice`, 200, ask(route, `{"id":"none","ids":["none"],${said.slice(1)}`));
    // Room for as much as an agent may ask here.
    const long = JSON.stringify({ ...simple[route], more: "x".repeat(60_000) });
    await compare.same(`${route} with much more`, 200, ask(route, long));
    await compare.same(`${route} with a query`, 200, { ...ask(route, said), path: `${routes[route]}?a=1&a=%zz` });
  }
}

/** Where an answer points to is a site of ours. */
export async function addresses(bench: Bench) {
  const { compare } = bench;
  // An address that is told is never one without TLS, unless it is this machine's.
  for (const [name, headers, isTold] of [
    ["over TLS", secure, true],
    ["over TLS with a port", { ...secure, "x-forwarded-host": "Shop.Example:8443" }, true],
    ["without TLS", { "x-forwarded-proto": "http", "x-forwarded-host": "shop.example" }, true],
    ["as this machine", { "x-forwarded-host": "localhost:6182" }, false],
    ["without a proxy", { "x-forwarded-host": "", "x-forwarded-proto": "" }, false],
  ] as const)
    for (const route of every)
      for (const body of [simple[route], { ...simple[route], ids: [rich, item(searched.reversed)], id: rich }]) {
        const its = `${route} ${name} for ${JSON.stringify(body).slice(0, 60)}`;
        const { native } = await compare.same(its, 200, { ...ask(route, body), headers });
        const told = native.json<Told>();
        for (const product of [...(told.products ?? []), ...(told.product ? [told.product] : [])]) {
          compare.note(its, (product.url !== undefined) === isTold ? null : `tells ${product.url}`);
          const odd = product.media?.filter(({ url }) => url.includes("else.example") || !url.startsWith("https://"));
          compare.note(its, odd?.length ? "shows a picture of another site" : null);
        }
      }
}

/** A page is answered like anybody, whatever its site. */
export async function ofPages({ compare }: Bench) {
  const pages: Headers[] = [
    { origin: "https://shop.example" },
    { origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" },
    { origin: "null" },
    { "sec-fetch-site": "same-origin" },
    { "sec-fetch-site": "cross-site" },
  ];
  for (const page of pages) {
    const its = JSON.stringify(page);
    for (const route of every) await compare.same(`${route} with ${its}`, 200, ask(route, simple[route], page));
    await compare.same(`the profile with ${its}`, 200, { path: own, headers: { ...secure, ...page } });
  }
}

export async function relayed({ compare, fixture }: Bench) {
  const relay = { relayed: true };
  const { headers } = fixture.callers.nobody;
  for (const route of every) {
    const asked = ask(route, simple[route], headers);
    const long = JSON.stringify({ ...simple[route], more: "x".repeat(70_000) });
    await compare.same(`${route} with too much`, 200, ask(route, long), relay);
    await compare.same(`${route} read`, 404, { path: routes[route], headers: secure }, relay);
    await compare.same(`${route} with a slash`, 404, { ...asked, path: `${routes[route]}/` }, relay);
    const odd = { ...asked, headers: { ...asked.headers, "x-forwarded-host": "caller@shop.example" } };
    await compare.same(`${route} at a host that is none`, 200, odd, relay);
  }
  for (const [method, path, status] of [
    ["GET", `${own}/checkout-sessions`, 404],
    ["GET", `${own}/orders`, 404],
    ["GET", `${own}/orders/`, 404],
    ["GET", `${own}/none`, 404],
    ["DELETE", routes.search, 404],
  ] as const)
    await compare.same(`${method} ${path}`, status, { method, path, headers: secure }, relay);
}

/** What the host needs for it. */
export async function settings(bench: Bench) {
  const { compare, native, restart } = bench;
  const relay = { relayed: true };
  for (const [name, setting] of [
    ["without a key", { VOYAGE_API_KEY: "" }],
    ["with a limit nobody can read", { DISCOVERY_QUERY_EMBEDDING_TIMEOUT_MS: "soon" }],
  ] as const) {
    await restart(setting);
    await compare.same(`a search ${name}`, 200, ask("search", simple.search), relay);
    for (const route of ["lookup", "product"] as const)
      await compare.same(`${route} ${name}`, 200, ask(route, simple[route]));
    const isTold = native().log().includes("platform-api.native.handed-back");
    compare.note(`the log ${name}`, isTold ? null : "says nothing of it");
  }
  await restart({ UCP_BUSINESS_SIGNING_PUBLIC_JWKS: " " });
  await compare.same("the profile without keys", 200, { path: own, headers: secure }, relay);
  await compare.same("a search without keys", 200, ask("search", simple.search));
  await restart();
  await compare.same("the profile with keys", 200, { path: own, headers: secure });
  for (const asker of ["typescript", "native", "behind"] as const) bench.voyage.asked(asker);
}

export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const everywhere = async (database: "discovery" | "control", sql: string) => {
    for (const side of sides) await databases.on(side, database).query(sql);
  };
  const move = (database: "discovery" | "control", table: string, [name, back] = [table, `${table}_away`]) => ({
    away: () => everywhere(database, `ALTER TABLE ${name} RENAME TO ${back}`),
    back: () => everywhere(database, `ALTER TABLE ${back} RENAME TO ${name}`),
  });
  const kept = move("control", "platform_ucp_agent_profiles");
  await kept.away();
  for (const route of every) {
    const answers = await compare.same(
      `${route} when no profile can be read`,
      424,
      ask(route, simple[route], from(profiles.other)),
    );
    expected(bench, `${route} when no profile can be read`, answers, "error,profile_unreachable", codes);
    await compare.same(`${route} without one`, 200, ask(route, simple[route]));
  }
  await kept.back();
  const pagesOf = move("discovery", "discovery_item_detail_pages");
  await pagesOf.away();
  for (const route of every) await compare.same(`${route} when no page can be read`, 500, ask(route, simple[route]));
  await pagesOf.back();
  for (const route of every)
    await compare.same(`${route} once they can`, 200, ask(route, simple[route], from(profiles.other)));
  // Nothing is stored of a caller, and no platform was asked for anything.
  for (const side of sides) {
    const { rows } = await databases.on(side, "control").query<{
      count: string;
    }>("SELECT count(*) FROM platform_ucp_agent_profiles WHERE fetched_at > now() - interval '1 day'");
    compare.note(`profiles read anew on the ${side} side`, rows[0]?.count === "0" ? null : `are ${rows[0]?.count}`);
  }
}

/** Refusals are counted and noted. No log holds a token, nor what somebody looked for. */
export async function logs({ compare, fixture, hosts }: Bench) {
  await until(() => hosts.exported().includes("/ucp/v1/catalog/search"));
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "ucp.negotiation.rejected"],
    ["what was exported", hosts.exported(), "/ucp/v1/catalog/search"],
    ["what was counted", hosts.exported(), "chase_sets_ucp_operations_total"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `does not hold ${told}`);
    for (const one of [...fixture.secrets, "zzlate agents"])
      compare.note(name, text.includes(one) ? "holds a secret" : null);
  }
}
