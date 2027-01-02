import {
  MCP_META_CLIENT_CAPABILITIES_KEY,
  MCP_META_PROTOCOL_VERSION_KEY,
  MCP_METHOD_HEADER,
  MCP_NAME_HEADER,
  MCP_PROTOCOL_VERSION_HEADER,
} from "@chase-sets/platform-runtime/mcp-protocol";
import { holder } from "./agent-calls";
import { profiles } from "./agent-commerce-subject";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import type { Answer, Answers, Ask } from "./compare";
import { sides } from "./databases";
import { searched } from "./discovery-search-fixtures";
import { taken, until } from "./streams";

type Headers = Readonly<Record<string, string>>;
type Row = Readonly<Record<string, unknown>>;
type Told = Readonly<{
  error?: Readonly<{ code: number; message: string; data?: Readonly<{ code?: string }> }>;
  result?: Readonly<{
    structuredContent?: Readonly<{
      ucp: Readonly<{ status: string }>;
      status?: string;
      messages?: readonly Readonly<{ code: string }>[];
    }>;
    content?: readonly Readonly<{ text: string }>[];
    tools?: readonly unknown[];
    resources?: readonly unknown[];
  }>;
}>;

const talk = "/ucp/mcp";
const [first, second, stateless] = ["2025-06-18", "2025-11-25", "2026-07-28"] as const;
const widgets = ["product-cards", "cart-review", "checkout-handoff"].map((name) => `ui://chase-sets/${name}/v2.html`);
const relay = { relayed: true };

/** Over TLS behind a proxy, as every deployed host is asked, and by one address. */
const secure: Headers = {
  "x-forwarded-proto": "https",
  "x-forwarded-host": "shop.example",
  "x-forwarded-for": "203.0.113.7, 10.0.0.1",
};
export const say = (method: string, params?: unknown, headers: Headers = {}, more: Row = {}): Ask => ({
  path: talk,
  headers: { ...secure, ...headers },
  body: { jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }), ...more },
});
export const call = (name: string, given?: unknown, headers: Headers = {}) =>
  say("tools/call", { name, ...(given === undefined ? {} : { arguments: given }) }, headers);
const from = (address: string): Headers => ({ "ucp-agent": `profile="${address}"` });
/** The same said among the arguments. */
const agent = (profile: unknown) => ({ meta: { "ucp-agent": { profile } } });
/** Each is counted for itself where a platform is asked for its profile. */
const caller = (n: number): Headers => ({ "x-forwarded-for": `192.0.2.${n}` });

/** What a tool said came of it, or what was wrong with the request. */
export function outcome(answer: Answer) {
  const { error, result } = answer.json<Told>();
  if (error) return `${error.code} ${error.data?.code ?? error.message}`;
  const { ucp, status, messages = [] } = result?.structuredContent ?? { ucp: { status: "no answer" } };
  return [ucp.status, status, ...messages.map(({ code }) => code)].filter(Boolean).join();
}
export function expected({ compare }: Pick<Bench, "compare">, name: string, answer: Answer, wanted: string) {
  const told = outcome(answer);
  compare.note(name, told === wanted ? null : `is ${told}, not ${wanted}`);
}
const native = ({ native }: Answers) => native;

const pikachu = id("cit", searched.pikachu);
const catalog = (asked: unknown) => ({ catalog: asked });
/** One question that each of them has an answer to. */
const simple = {
  search_catalog: catalog({ query: "pikachu" }),
  lookup_catalog: catalog({ ids: [pikachu] }),
  get_product: catalog({ id: pikachu }),
} as const;
type Tool = keyof typeof simple;
const every = Object.keys(simple) as readonly Tool[];

/** How a request speaks that names its version itself. */
const modern = (method: string, params: Row = {}, name?: string, headers: Headers = {}) =>
  say(
    method,
    {
      ...params,
      _meta: { [MCP_META_PROTOCOL_VERSION_KEY]: stateless, [MCP_META_CLIENT_CAPABILITIES_KEY]: {} },
    },
    {
      [MCP_PROTOCOL_VERSION_HEADER]: stateless,
      [MCP_METHOD_HEADER]: method,
      ...(name === undefined ? {} : { [MCP_NAME_HEADER]: name }),
      ...headers,
    },
  );

/** What there is, with and without a session, and at every address of the shop. */
export async function lists(bench: Bench) {
  const { compare } = bench;
  for (const version of [first, second, stateless, "2024-11-05", 5, undefined])
    await compare.same(`a beginning with ${version}`, 200, say("initialize", { protocolVersion: version }));
  await compare.same("a beginning without params", 200, say("initialize"));
  for (const [method, status, code] of [
    ["server/discover", 200, null],
    ["tools/list", 200, null],
    ["resources/list", 200, null],
    ["prompts/list", 404, -32601],
    ["", 400, -32020],
  ] as const) {
    const plain = await compare.same(`${method}`, 200, say(method));
    const told = plain.native.json<Told>();
    const isKnown = method.endsWith("s/list") && method !== "prompts/list";
    compare.note(method, isKnown === !told.error ? null : `is answered ${told.error?.code}`);
    const its = await compare.same(`${method} without a session`, status, modern(method, {}));
    compare.note(
      `${method} without a session`,
      (its.native.json<Told>().error?.code ?? null) === code ? null : "is odd",
    );
  }
  const { native: tools } = await compare.same("the tools", 200, say("tools/list"));
  compare.note("the tools", tools.json<Told>().result?.tools?.length === 9 ? null : "are not nine");
  const { native: resources } = await compare.same("the resources", 200, say("resources/list"));
  // One was not built.
  compare.note("the resources", resources.json<Told>().result?.resources?.length === 2 ? null : "are not two");
  for (const uri of [...widgets, "ui://chase-sets/product-cards/v1.html", "", "a\u0000'b"]) {
    for (const headers of [{}, { "x-forwarded-host": "other.example" }, { "x-forwarded-proto": "http" }] as Headers[])
      await compare.same(`${uri} at ${JSON.stringify(headers)}`, 200, say("resources/read", { uri }, headers));
    const name = /^[\x20-\x7e]*$/u.test(uri) && uri ? uri : `=?base64?${Buffer.from(uri).toString("base64")}?=`;
    await compare.same(`${uri} without a session`, 200, modern("resources/read", { uri }, name));
  }
  for (const params of [undefined, null, {}, [], "a", { uri: 5 }, { uri: null }])
    await compare.same(`an address in ${JSON.stringify(params)}`, 200, say("resources/read", params));
}

/** The form of a request, before what it asks. */
export async function forms(bench: Bench) {
  const { compare } = bench;
  const raw = (body: unknown): Ask => ({ path: talk, headers: secure, body });
  const list = { jsonrpc: "2.0", method: "tools/list" };
  for (const [name, status, body] of [
    ["a batch", 400, [{ ...list, id: 1 }]],
    ["an empty batch", 400, []],
    ["null", 400, "null"],
    ["a text", 400, '"a"'],
    ["a number", 400, "5"],
    ["another version", 400, { ...list, jsonrpc: "1.0", id: 7 }],
    ["a version that is a number", 400, { ...list, jsonrpc: 2, id: 7 }],
    ["no version", 400, { method: "tools/list", id: 7 }],
    ["no id", 200, list],
    ...[null, true, "a", '\u2028"\u00e9', 0, -1, 2 ** 53 - 1].map(
      (its) => [`the id ${JSON.stringify(its)}`, 200, { ...list, id: its }] as const,
    ),
    ["no JSON", 400, "{"],
    ["no body", 400, ""],
    ["an id that is a list", 200, { ...list, id: [1] }],
    ["an id with a fraction", 200, { ...list, id: 1.5 }],
    ["no method", 200, { jsonrpc: "2.0", id: 1 }],
    ["a method that is a number", 200, { jsonrpc: "2.0", id: 1, method: 5 }],
    ["a method that is null", 200, { jsonrpc: "2.0", id: 1, method: null }],
    ["a method that is a list", 200, { jsonrpc: "2.0", id: 1, method: ["tools/list", 5] }],
    ["an id with members named by numbers", 200, `{"jsonrpc":"2.0","id":{"b":1,"2":3},"method":"tools/list"}`],
  ] as const)
    await compare.same(name, status, raw(body));
  const half = `{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"a":"\\ud800"}}`;
  await compare.same("half a letter", 200, raw(half), relay);
}

/** Which pages of other sites may ask, and what their browsers are told. */
export async function pages({ compare }: Bench) {
  const asked = call("get_product", simple.get_product);
  for (const [origin, isAllowed] of [
    ["https://shop.example", true],
    ["https://chasesets.com", true],
    ["http://shop.example", false],
    ["https://elsewhere.example", false],
    ["null", false],
  ] as const) {
    const asking: Headers[] = [{ origin }, { origin, "sec-fetch-site": "cross-site" }];
    for (const page of asking) {
      const headers = { ...secure, ...page };
      const its = JSON.stringify(page);
      await compare.same(`a call with ${its}`, isAllowed ? 200 : 403, { ...asked, headers });
      await compare.same(`nonsense with ${its}`, isAllowed ? 400 : 403, { path: talk, headers, body: "{" });
      const may = { path: talk, method: "OPTIONS", headers };
      await compare.same(`what one may with ${its}`, isAllowed ? 204 : 403, may);
    }
  }
  const headers = { ...secure, "sec-fetch-site": "same-origin" };
  await compare.same("a call of a browser", 200, { ...asked, headers });
  await compare.same("what somebody may who names no page", 204, { path: talk, method: "OPTIONS", headers: secure });
}

export async function versions({ compare }: Bench) {
  const meta = (version: unknown, more: Row = {}) => ({ _meta: { [MCP_META_PROTOCOL_VERSION_KEY]: version, ...more } });
  const can = { [MCP_META_CLIENT_CAPABILITIES_KEY]: {} };
  const speaks = (version: string): Headers => ({ [MCP_PROTOCOL_VERSION_HEADER]: version });
  for (const [method, target, params] of [
    ["tools/list", null, {}],
    ["initialize", null, { protocolVersion: second }],
    ["tools/call", "get_product", { name: "get_product", arguments: simple.get_product }],
    ["resources/read", widgets[1]!, { uri: widgets[1] }],
  ] as const) {
    const does: Headers = { [MCP_METHOD_HEADER]: method, ...(target && { [MCP_NAME_HEADER]: target }) };
    const whole = { ...params, ...meta(stateless, can) };
    // A request that begins is never one without a session.
    const begins = method === "initialize";
    const wrong = begins ? 200 : 400;
    for (const [name, status, more, headers] of [
      [`header ${first}`, 200, params, speaks(first)],
      [`header ${second}`, 200, params, speaks(` ${second} `)],
      ["an empty header", 200, params, speaks(" ")],
      ["a header nobody speaks", 400, params, speaks("2024-11-05")],
      ["a header without a session", 400, params, { ...speaks(stateless), ...does }],
      ["another method in a header", 200, params, { [MCP_METHOD_HEADER]: "prompts/list" }],
      ["without a session", begins ? 400 : 200, whole, { ...speaks(stateless), ...does }],
      ["a meta alone", wrong, whole, does],
      ["a meta of old", 200, { ...params, ...meta(second, can) }, { ...speaks(second), ...does }],
      ["two versions", wrong, whole, { ...speaks(second), ...does }],
      ["a meta nobody speaks", wrong, { ...params, ...meta("2024-11-05", can) }, does],
      ["an empty meta", wrong, { ...params, ...meta(" ", can) }, does],
      ["a meta that is a number", wrong, { ...params, ...meta(5, can) }, does],
      ["a meta that is null", wrong, { ...params, ...meta(null, can) }, does],
      ["no abilities", wrong, { ...params, ...meta(second) }, { ...speaks(second), ...does }],
      [
        "abilities that are a list",
        wrong,
        { ...params, ...meta(second, { [MCP_META_CLIENT_CAPABILITIES_KEY]: [] }) },
        { ...speaks(second), ...does },
      ],
      ["no method", wrong, { ...params, ...meta(second, can) }, speaks(second)],
      [
        "another method",
        wrong,
        { ...params, ...meta(second, can) },
        { ...speaks(second), ...does, [MCP_METHOD_HEADER]: "a" },
      ],
    ] as const)
      await compare.same(`${method} with ${name}`, status, say(method, more, headers));
    if (!target) continue;
    const said = { ...params, ...meta(second, can) };
    const coded = `=?base64?${Buffer.from(target).toString("base64")}?=`;
    for (const [name, status, its] of [
      ["in Base64", 200, coded],
      ["in Base64 that does not end", 400, coded.slice(0, -2)],
      ["that is another", 400, "another"],
      ["that is empty", 400, " "],
    ] as const) {
      const headers = { ...speaks(second), ...does, [MCP_NAME_HEADER]: its };
      await compare.same(`${method} with a name ${name}`, status, say(method, said, headers));
    }
  }
}

/** Everybody finds what the catalog has, and nobody without signing in finds anything else. */
export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [name, { headers }] of Object.entries(fixture.callers)) {
    const isAgent = name.includes("agent");
    for (const tool of every) {
      const its = `${tool} for ${name}`;
      const answers = await compare.same(its, 200, call(tool, simple[tool], headers));
      compare.note(its, outcome(native(answers)).startsWith("success") ? null : `is ${outcome(native(answers))}`);
      const granted = call(tool, { ...simple[tool], ...agent(profiles.granted) }, headers);
      await compare.same(`${its} from its platform`, 200, granted);
      const other = await compare.same(
        `${its} from another platform`,
        200,
        call(tool, simple[tool], { ...headers, ...from(profiles.other) }),
      );
      if (isAgent) expected(bench, `${its} from another platform`, native(other), "-32000 profile_mismatch");
    }
  }
  const tools = ["create_checkout", "get_checkout", "update_checkout", "complete_checkout", "cancel_checkout"];
  for (const tool of [...tools, "get_order"]) {
    const refused = await compare.same(`${tool} for whoever is not signed in`, 200, call(tool, { id: "a" }));
    expected(bench, `${tool} for whoever is not signed in`, native(refused), "error,authentication_required");
    const { text } = refused.native;
    compare.note(tool, text.includes("mcp/www_authenticate") ? null : "does not say how to sign in");
    await compare.same(`${tool} for nobody, without a session`, 200, modern("tools/call", { name: tool }, tool));
  }
  for (const [name, params] of [
    ["a tool nobody knows", { name: "nothing", arguments: {} }],
    ["no name", { arguments: {} }],
    ["a name that is a number", { name: 5 }],
    ["a name in capitals", { name: "GET_ORDER" }],
    ["params that are null", null],
    ["params that are a list", []],
  ] as const)
    await compare.same(name, 200, say("tools/call", params));
}

/** For which platform an agent asks: said in a header, among the arguments, or in both. */
export async function platforms(bench: Bench) {
  const { compare } = bench;
  const { granted, other } = profiles;
  const wrong = "-32001 invalid_profile_url";
  for (const [n, [name, meta, header, wanted]] of (
    [
      ["one in the arguments", agent(other), null, null],
      ["the same in both", agent(other), other, null],
      ["another in each", agent(other), granted, wrong],
      ["one that is no address", agent("agent"), null, wrong],
      ["one that is no address, beside one that is", agent("agent"), other, wrong],
      ["one that is, beside one that is no address", agent(other), "agent", wrong],
      ["one that is a number", agent(5), null, wrong],
      ["one with a space", agent(`${other} `), null, wrong],
      ["one that is not safe", agent(other.replace("https", "http")), null, wrong],
      ["an agent that is null", { meta: { "ucp-agent": null } }, null, wrong],
      ["an agent that is a text", { meta: { "ucp-agent": other } }, null, wrong],
      ["an empty agent", { meta: { "ucp-agent": {} } }, null, wrong],
      ["a meta without an agent", { meta: { more: 1 } }, null, null],
      ["a meta without an agent, beside a header", { meta: {} }, other, null],
      ["a meta that is null", { meta: null }, null, wrong],
      ["a meta that is null, beside a header", { meta: null }, other, wrong],
      ["a meta that is a list", { meta: [] }, null, wrong],
      ["one of an older version", agent(profiles.older), null, "-32001 version_unsupported"],
      ["one with newer capabilities", agent(profiles.newer), null, "error,capabilities_incompatible"],
      ["one without capabilities", agent(profiles.without), null, "error,capabilities_incompatible"],
      ["one nobody knows", agent(profiles.unknown), null, wrong],
      ["one of this machine", agent("https://127.0.0.1/agent"), null, wrong],
    ] as const
  ).entries())
    for (const tool of ["lookup_catalog", "get_order"] as const) {
      const its = `${tool} from ${name}`;
      const given = { ...(tool === "get_order" ? { id: "a" } : simple[tool]), ...meta };
      const headers = { ...caller(n), ...(header === null ? {} : from(header)) };
      const answers = await compare.same(its, 200, call(tool, given, headers));
      if (wanted) expected(bench, its, native(answers), wanted);
      else if (tool === "get_order") expected(bench, its, native(answers), "error,authentication_required");
    }
  // Two keys are looked at last.
  const keys = (meta: Row, headers: Headers) =>
    call("get_order", { id: "a", meta: { "idempotency-key": "one", ...meta } }, headers);
  for (const [name, ask, wanted] of [
    ["two keys", keys({}, { "idempotency-key": "two" }), "-32001 idempotency_key_mismatch"],
    ["the same key twice", keys({}, { "idempotency-key": " one " }), "error,authentication_required"],
    [
      "two keys from an old platform",
      keys({ "ucp-agent": { profile: profiles.older } }, { "idempotency-key": "two" }),
      "-32001 version_unsupported",
    ],
    [
      "two keys from a platform",
      keys({ "ucp-agent": { profile: other } }, { "idempotency-key": "two" }),
      "-32001 idempotency_key_mismatch",
    ],
  ] as const)
    expected(bench, name, native(await compare.same(name, 200, ask)), wanted);
}

/** One caller names ten platforms in a minute that nobody has kept. */
export async function often(bench: Bench) {
  const { compare } = bench;
  const named = (n: number, address: string, headers = caller(200)) =>
    compare.same(
      `new platform ${n} at ${headers["x-forwarded-for"]}`,
      n < 10 ? 200 : 429,
      call("get_order", agent(address), headers),
    );
  const unknown = (n: number) => `${profiles.unknown}-shop-${n}`;
  for (let n = 0; n < 10; n += 1) await named(n, unknown(n));
  expected(bench, "one new platform too many", native(await named(10, unknown(10))), "-32001 rate_limited");
  const kept = await compare.same("one that is kept", 200, call("get_order", agent(profiles.other), caller(200)));
  expected(bench, "one that is kept", native(kept), "error,authentication_required");
}

/** What a tool is asked with. */
export async function questions(bench: Bench) {
  const { compare } = bench;
  const wrong = "error,invalid_request";
  for (const tool of every) {
    for (const [name, given] of [
      ["nothing", undefined],
      ["no arguments", {}],
      ["arguments that are null", null],
      ["arguments that are a list", [simple[tool]]],
      ["another name", { query: "pikachu" }],
      ["more beside it", { ...simple[tool], more: 1 }],
      ["a catalog that is null", catalog(null)],
      ["a catalog that is a list", catalog([])],
      ["a catalog that is a text", catalog("pikachu")],
    ] as const) {
      const answers = await compare.same(`${tool} given ${name}`, 200, call(tool, given));
      expected(bench, `${tool} given ${name}`, native(answers), wrong);
    }
    await compare.same(`${tool} given an empty catalog`, 200, call(tool, catalog({})));
    await compare.same(
      `${tool} given a meta too`,
      200,
      call(tool, { ...simple[tool], meta: { "idempotency-key": 5 } }),
    );
  }
  const usd = { context: { currency: "USD" } };
  for (const [tool, asked] of [
    ["search_catalog", { query: "nothing at all" }],
    ["search_catalog", { query: "pikachu", ...usd }],
    ["search_catalog", { query: "charizard", pagination: { limit: 1 } }],
    ["search_catalog", { query: "many", pagination: { limit: 20 } }],
    ["search_catalog", { filters: { categories: ["pokemon", "sealed"] } }],
    ["lookup_catalog", { ids: [] }],
    ["lookup_catalog", { ids: [pikachu, id("cit", searched.reversed), id("cit", searched.charizard), "none"] }],
    ["get_product", { id: "none" }],
    ["get_product", { id: id("cit", searched.charizard), ...usd }],
    ["get_product", { id: id("cit", searched.box) }],
  ] as const) {
    const its = `${tool} given ${JSON.stringify(asked).slice(0, 90)}`;
    const { native: answer } = await compare.same(its, 200, call(tool, catalog(asked)));
    const words = answer.json<Told>().result?.content?.[0]?.text;
    compare.note(its, words ? null : "is not summed up");
    await compare.same(
      `${its}, without a session`,
      200,
      modern("tools/call", { name: tool, arguments: catalog(asked) }, tool),
    );
  }
  await compare.same("a search with a zero", 500, call("search_catalog", catalog({ query: "a\u0000b" })));
}

/** Whom a call is counted as. They have places of their own here, and share those there are with `/mcp`. */
export async function places(bench: Bench) {
  const { compare, fixture } = bench;
  const hold = holder(bench);
  const { owner } = fixture.callers;
  const clientAddress = "203.0.113.7";
  const its = { accountId: accounts.owner, actorId: id("usr", 1) };
  const alone = async (name: string, ask: Ask, wanted: string) => {
    // One after the other, since both sides are counted together.
    for (const side of sides) expected(bench, name, await compare.alone(name, side, ask, "front", 200), wanted);
  };
  const [limited, found] = ["error,tool_call_limited", "success"];
  const ask = (headers: Headers = {}) => call("get_product", simple.get_product, headers);
  for (const [name, headers, whom] of [
    ["nobody", {}, { clientAddress }],
    ["the owner", owner.headers, { ...its, clientAddress }],
    ["an agent", from(profiles.other), { agentProfileUrl: profiles.other, clientAddress }],
  ] as const) {
    const free = await hold(8, { transport: "ucp-mcp", ...whom });
    const answers = await compare.same(`${name} with every place taken`, 200, ask(headers));
    expected(bench, `${name} with every place taken`, native(answers), limited);
    // Only a call takes one, and one that is refused before does not.
    await compare.same(`${name}, who reads a list`, 200, say("tools/list", {}, headers));
    const signed = await compare.same(`${name}, who has to sign`, 200, call("complete_checkout", { id: "a" }, headers));
    compare.note(`${name}, who has to sign`, outcome(native(signed)) === limited ? "takes a place" : null);
    await alone(`${name} from another address`, ask({ ...headers, "x-forwarded-for": "203.0.113.8" }), found);
    const wrong = call("get_product", {}, headers);
    expected(
      bench,
      `${name}, who asks nothing`,
      native(await compare.same(`${name}, who asks nothing`, 200, wrong)),
      limited,
    );
    await free(7);
    await alone(`${name} with one place left`, ask(headers), found);
    await free();
  }
  // Whoever calls at `/mcp` has others.
  const free = await hold(8, { clientAddress });
  await alone("nobody, with every place at the other endpoint taken", ask(), found);
  const more: (() => Promise<void>)[] = [free];
  for (let n = 0; n < 11; n += 1) more.push(await hold(8, { clientAddress: `198.51.100.${n}` }));
  more.push(await hold(4, { clientAddress: "198.51.100.99" }));
  const full = await compare.same("no place for anybody", 200, ask(owner.headers));
  expected(bench, "no place for anybody", native(full), limited);
  for (const free of more) await free();
  const isEmpty = await until(async () => (await taken(bench)) === 0);
  compare.note("the places", isEmpty ? null : `are still ${await taken(bench)} taken`);
}

/** What the host leaves to the TypeScript API. */
export async function relayed(bench: Bench) {
  const { compare } = bench;
  const ask = call("get_product", simple.get_product);
  const { headers = {} } = ask;
  for (const [name, status, its] of [
    ["at a host that is none", 200, { ...ask, headers: { ...headers, "x-forwarded-host": "a@shop.example" } }],
    ["that is long", 200, call("get_product", catalog({ id: "x".repeat(70_000) }))],
    ["with a slash", 404, { ...ask, path: `${talk}/` }],
    ["that is read", 404, { path: talk, headers: secure }],
  ] as const)
    await compare.same(`a call ${name}`, status, its, relay);
}

/** While what it reads is away. */
export async function failures(bench: Bench) {
  const { compare, databases, hosts } = bench;
  const table = "discovery_item_detail_pages";
  const everywhere = async (sql: string) => {
    for (const side of sides) await databases.on(side, "discovery").query(sql);
  };
  await everywhere(`ALTER TABLE ${table} RENAME TO ${table}_away`);
  await compare.same("a product without its page", 500, call("get_product", simple.get_product));
  await everywhere(`ALTER TABLE ${table}_away RENAME TO ${table}`);
  await compare.same("a product with it again", 200, call("get_product", simple.get_product));
  const isEmpty = await until(async () => (await taken(bench)) === 0);
  compare.note("the places after a failure", isEmpty ? null : "are still taken");
  compare.note("the log of what failed", hosts.logs().includes("platform-api.native.failed") ? null : "says nothing");
}

export async function logs({ compare, fixture, hosts, restart }: Bench) {
  const counted = "chase_sets_ucp_operations_total";
  // A host that stops exports what it has counted.
  await restart();
  await until(() => hosts.exported().includes(counted));
  compare.note("what was exported", hosts.exported().includes(counted) ? null : `does not hold ${counted}`);
  for (const word of ["ucp.mcp.tool_call.limited", "ucp.negotiation.rejected"])
    compare.note("the logs", hosts.logs().includes(word) ? null : `do not hold ${word}`);
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...fixture.secrets, "pikachu"])
      compare.note(name, text.includes(secret) ? `holds ${secret.slice(0, 6)}` : null);
}
