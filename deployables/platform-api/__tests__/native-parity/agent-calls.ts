import { isDeepStrictEqual } from "node:util";
import {
  MCP_CLIENT_CAPABILITIES_HEADER,
  MCP_CLIENT_NAME_HEADER,
  MCP_CLIENT_VERSION_HEADER,
  MCP_META_PROTOCOL_VERSION_KEY,
  MCP_METHOD_HEADER,
  MCP_NAME_HEADER,
  MCP_PROTOCOL_VERSION_HEADER,
} from "@chase-sets/platform-runtime/mcp-protocol";
import {
  createMcpToolCallLimiterFromRealtime,
  type McpToolCallLease,
  type McpToolCallLimitRequest,
} from "@chase-sets/platform-runtime/mcp-tool-call-limiter";
import { createPostgresRealtimeStreamLimiter } from "@chase-sets/platform-runtime/realtime";
import { sameKept, throwAway } from "./agent-call-logs";
import { during, minted, throughMemberships } from "./agent-operators";
import type { Bench } from "./bench";
import { accounts, id, type Caller } from "./callers";
import { readable, type Answer, type Answers, type Ask, type AskOf, type Comparison } from "./compare";
import { sides, type Side } from "./databases";
import { items } from "./discovery-fixtures";
import { searched } from "./discovery-search-fixtures";
import { whenAsked } from "./discovery-shopping";
import { feeds as shopping } from "./discovery-shopping-fixtures";
import { agentsHost } from "./hosts";
import { taken, until } from "./streams";

type Headers = Readonly<Record<string, string>>;
type Arguments = Readonly<Record<string, unknown>>;
type Told = Readonly<{
  error?: Readonly<{ code: number; message: string }>;
  result?: Readonly<{
    isError?: boolean;
    content?: readonly Readonly<{ text: string }>[];
    structuredContent?: Page;
    contents?: readonly Readonly<{ text: string }>[];
  }>;
}>;
type Page = Readonly<{
  items?: readonly unknown[];
  products?: readonly unknown[];
  rows?: readonly unknown[];
  nextCursor?: string | null;
}>;

const search = "discovery.search-market";
const detail = "discovery.get-item-detail";
const feed = "discovery.get-chatgpt-product-feed";
const resource = (slug: string) => `chase-sets://discovery/items/${slug}`;
const cards = "ui://chase-sets/product-cards/v2.html";
/** For who may see orders. */
const cart = "ui://chase-sets/cart-review/v2.html";
const handoff = "ui://chase-sets/checkout-handoff/v2.html";
/** For who operates the platform. */
const syncJob = "discovery.get-google-shopping-sync-job";
const feedRows = "discovery.list-google-shopping-feed-rows";
const slugOf = (n: number) => `searched-${n}`;
const pikachu = slugOf(searched.pikachu);

/** Over TLS behind a proxy, as every deployed host is asked, and by one address. */
const secure: Headers = {
  "x-forwarded-proto": "https",
  "x-forwarded-host": agentsHost,
  "x-forwarded-for": "203.0.113.7, 10.0.0.1",
};
export const say = (method: string, params: unknown, headers: Headers = {}): Ask => ({
  path: "/mcp",
  headers: { ...secure, ...headers },
  body: { jsonrpc: "2.0", id: 1, method, params },
});
export const call = (name: string, given?: unknown, headers: Headers = {}) =>
  say("tools/call", { name, ...(given === undefined ? {} : { arguments: given }) }, headers);
export const read = (uri: string, headers: Headers = {}) => say("resources/read", { uri }, headers);
/** From an address of its own, since the place of a call outlives a host that dies by a while. */
export const from = (ask: Ask, n: number): Ask => ({
  ...ask,
  headers: { ...ask.headers, "x-forwarded-for": `198.51.${100 + (n >> 8)}.${n & 255}` },
});
const relay = { relayed: true };

/** What an answer says a second time as text is read too, since the order of its keys is as open as elsewhere. */
export function told({ text }: Pick<Answer, "text">) {
  if (!text.startsWith("{")) return readable(text);
  const { result, ...rest } = JSON.parse(text) as Told;
  const opened = (list: readonly Readonly<{ text: string }>[] | undefined) =>
    list?.map((one) => ({ ...one, text: one.text.startsWith("{") ? (JSON.parse(one.text) as unknown) : one.text }));
  const { content, contents, ...more } = result ?? {};
  const whole = { ...rest, ...more, content: opened(content), contents: opened(contents) };
  return readable(whenAsked(JSON.stringify(whole)));
}

export async function same(compare: Comparison, name: string, status: number, ask: AskOf, options: object = {}) {
  const answers = await compare.same(name, status, ask, { told, ...options });
  const { structuredContent, content } = answers.native.json<Told>().result ?? {};
  // An answer that was kept has its keys in the order of the database.
  if (structuredContent && !isDeepStrictEqual(structuredContent, JSON.parse(content?.[0]?.text ?? "null")))
    compare.note(name, "does not say the same as text");
  return answers;
}

/** What the answer says went wrong, or null for one that says something. */
export const wrong = ({ native }: Answers) => {
  const { error, result } = native.json<Told>();
  return error?.message ?? (result?.isError ? (result.content?.[0]?.text ?? "") : null);
};
export function expected({ compare }: Bench, name: string, answers: Answers, wanted: string | null) {
  const told = wrong(answers);
  compare.note(name, told === wanted ? null : `says ${told}, not ${wanted}`);
}
const page = (answers: Answers, side: Side = "native") => answers[side].json<Told>().result?.structuredContent ?? {};

export const nobody = "An authenticated actor is required.";
/** All that somebody is told who asks for what is the operators'. */
export const unavailable = "This MCP capability is not available to the authenticated actor.";

export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    for (const [what, ask] of [
      ["a search", call(search, { query: "pikachu" }, headers)],
      ["an item", call(detail, { itemSlug: pikachu }, headers)],
      ["a feed", call(feed, { query: "pikachu" }, headers)],
      ["an item's address", read(resource(pikachu), headers)],
      ["the cards", read(cards, headers)],
      ["arguments that do not fit", call(detail, {}, headers)],
    ] as const) {
      const answers = await same(compare, `${what} for ${name}`, 200, ask);
      if (what !== "arguments that do not fit") expected(bench, `${what} for ${name}`, answers, null);
    }
    // More scopes would let an agent in where the member it acts for may see orders. The platform admin may not.
    const seesOrders = may?.includes("orders.view") ?? false;
    const isOfAdmin = name.startsWith("platform admin's");
    const lacksScopes = !seesOrders && !isOfAdmin && headers.authorization?.startsWith("Bearer ucp_at_");
    for (const [what, uri] of [
      ["the cart", cart],
      ["the handoff", handoff],
    ] as const) {
      const its = `${what} for ${name}`;
      // What was not built is told to whoever signed in, before what they may do is looked at.
      const isBuilt = uri === cart;
      const refused = may === null || (isBuilt && lacksScopes);
      const answers = await same(compare, its, refused ? 401 : 200, read(uri, headers));
      const missing = lacksScopes
        ? "Missing required OAuth scope: dev.ucp.shopping.checkout:manage, dev.ucp.shopping.order:read."
        : "Missing required permission: orders.view.";
      const words = isBuilt ? (seesOrders ? null : missing) : "Checkout Handoff Widget resource not found.";
      expected(bench, its, answers, may === null ? nobody : words);
    }
    for (const [what, ask] of [
      ["a job", call(syncJob, { jobId: "job_queued" }, headers)],
      ["the rows", call(feedRows, {}, headers)],
      ["no job", call(syncJob, {}, headers)],
    ] as const) {
      const its = `${what} for ${name}`;
      const answers = await same(compare, its, may === null ? 401 : 200, ask);
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  }
  await sameKept(bench, "what was kept of every caller", 200);
}

/** Every kind of misfit, for a tool that must be told something and for ones that need nothing. */
export async function misfits(bench: Bench) {
  const { compare } = bench;
  const invalid = "Invalid MCP tool arguments.";
  for (const given of [undefined, null, [], ["a"], "a", 5, true, {}])
    for (const name of [search, detail, feed]) {
      const its = `${name} given ${JSON.stringify(given)}`;
      const answers = await same(compare, its, 200, call(name, given));
      const isRefused = name === detail || (given !== undefined && JSON.stringify(given) !== "{}");
      const isSo = wrong(answers)?.startsWith(invalid) ?? false;
      compare.note(its, isSo === isRefused ? null : `says ${wrong(answers)}`);
    }
  for (const [name, given] of [
    [detail, { itemSlug: 5 }],
    [detail, { itemSlug: null }],
    [detail, { itemSlug: pikachu, id: pikachu }],
    [detail, { id: pikachu }],
    [detail, { itemSlug: pikachu, more: { a: [1] }, "a.b": 1, "": null }],
    [search, { query: 5, limit: "3", offset: 1.5, category: [], sort: "oldest", marketActivity: "none" }],
    [search, { limit: 1.0000001 }],
    [search, { limit: true, offset: null }],
    [search, { sort: null, cursor: {} }],
    [search, { sort: "Newest" }],
    [search, { marketActivity: "" }],
    [search, { status: "draft" }],
    [search, { more: '\u2028"\\\n', query: "a" }],
    [feed, { products: 3 }],
    [feed, { limit: [] }],
    [feed, { marketActivity: "Any" }],
  ] as const) {
    const its = `${name} given ${JSON.stringify(given)}`;
    const answers = await same(compare, its, 200, call(name, given));
    compare.note(its, wrong(answers)?.startsWith(invalid) ? null : `says ${wrong(answers)}`);
  }
  for (const name of [search, feed])
    for (const [given, words] of [
      [{ limit: 0 }, "limit must be a positive integer."],
      [{ limit: -3 }, "limit must be a positive integer."],
      [{ offset: -1 }, "offset must be a non-negative integer."],
      [{ limit: 0, offset: -1 }, "limit must be a positive integer."],
    ] as const) {
      const its = `${name} given ${JSON.stringify(given)}`;
      expected(bench, its, await same(compare, its, 200, call(name, given)), words);
    }
  await same(compare, "an empty name", 200, call(detail, { itemSlug: "" }));
  expected(
    bench,
    "a name of spaces",
    await same(compare, "a name of spaces", 200, call(detail, { itemSlug: " \u00a0" })),
    "itemSlug is required.",
  );
  await sameKept(bench, "what was kept of misfits", 40);
}

const asked: readonly Arguments[] = [
  {},
  { query: "pikachu" },
  { search: "pikachu" },
  { query: " ", search: " pikachu " },
  { query: "charizard", search: "pikachu" },
  { query: "  PIKACHU " },
  { query: "many" },
  { query: "pikachoo" },
  { query: "lonely mint" },
  { query: "cel 020" },
  { query: "the of" },
  { query: "zzdown" },
  { query: "zzlate calls" },
  { query: "“Rúnir” \u{1f409}" },
  { query: "pikachu ".repeat(60) },
  { category: "pokemon" },
  { category: "Pokémon" },
  { category: "nothing" },
  { category: " " },
  { tag: "fire" },
  { tag: " mouse " },
  { language: "ja" },
  { blueprintId: "bpr_seed_pokemon_card_single" },
  ...["listings", "offers", "any"].map((marketActivity) => ({ marketActivity })),
  ...["relevance", "title_asc", "title_desc", "newest"].flatMap((sort) => [{ sort }, { sort, query: "pikachu" }]),
  { query: "pikachu", category: "pokemon", tag: "mouse", language: "en", marketActivity: "listings", sort: "newest" },
];

export async function searches(bench: Bench) {
  const { compare, voyage } = bench;
  for (const asker of ["typescript", "native", "behind"] as const) voyage.asked(asker);
  let most = 0;
  for (const given of asked) {
    const name = `a search for ${JSON.stringify(given).slice(0, 90)}`;
    const answers = await same(compare, name, 200, call(search, given));
    expected(bench, name, answers, null);
    most = Math.max(most, page(answers).items?.length ?? 0);
    const [one, other] = [voyage.asked("typescript").length, voyage.asked("native").length];
    compare.note(name, one === other ? null : `asked for a meaning ${one} and ${other} times`);
    compare.note(name, voyage.asked("behind").length === 0 ? null : "was asked of the host behind");
  }
  compare.note("the longest page", most === 10 ? null : `has ${most} items`);
  for (const limit of [1, 2, 24, 25, 100, 101, 5_000, 1e300])
    for (const offset of [undefined, 0, 1, 7, 100_000])
      await same(
        compare,
        `${limit} from ${offset}`,
        200,
        call(search, { category: "pokemon", limit, ...(offset === undefined ? {} : { offset }) }),
      );
  for (const given of [{ query: "a\u0000b" }, { category: "a\u0000b" }])
    expected(
      bench,
      `a zero in ${Object.keys(given)[0]}`,
      await same(compare, `a zero in ${Object.keys(given)[0]}`, 200, call(search, given)),
      "Internal server error.",
    );
  await sameKept(bench, "what was kept of searches", 60);
}

/** Pages, each after the one before it, by turns with the cursor that the other host gave. */
export async function pages(bench: Bench) {
  const { compare } = bench;
  for (const tool of [search, feed])
    for (const [given, least] of [
      [{ query: "many", limit: 20 }, 2],
      [{ tag: "many", limit: 20, sort: "newest" }, 5],
      [{ category: "pokemon", limit: 2, sort: "title_desc" }, 2],
    ] as const) {
      const name = `the pages of ${tool} for ${JSON.stringify(given)}`;
      let cursors: Readonly<Record<Side, string>> | null = null;
      let at = 0;
      for (; at < 6; at += 1) {
        const last: Readonly<Record<Side, string>> | null = cursors;
        const answers = await same(compare, `page ${at} of ${name}`, 200, (side) => {
          const giver = at % 2 ? side : sides.find((other) => other !== side)!;
          return call(tool, { ...given, ...(last && { cursor: last[giver] }) });
        });
        const [typescript, native] = [page(answers, "typescript").nextCursor, page(answers).nextCursor];
        if (!typescript || !native) break;
        cursors = { typescript, native };
      }
      compare.note(name, Math.min(at + 1, 6) >= least ? null : `are ${at + 1}`);
    }
  for (const cursor of ["x", "e30", " ", "WzFd"])
    await same(compare, `a cursor that is ${JSON.stringify(cursor)}`, 200, call(search, { query: "pikachu", cursor }));
  await sameKept(bench, "what was kept of pages", 20);
}

const known: readonly (readonly [name: string, slug: string, isThere: boolean | null])[] = [
  ["one that sells", pikachu, true],
  ["one with other currencies", slugOf(searched.charizard), true],
  ["one that nobody sells", slugOf(searched.box), true],
  ["one by its id", id("cit", searched.pikachu), null],
  ["one by a name it had", "old-charizard", null],
  ["one with very many listings", "named-1", null],
  ["one with much to say", id("cit", items.rich), null],
  ["one that is odd", id("cit", items.odd), null],
  ["one that is a draft", id("cit", items.retired), null],
  ["one without a page", id("cit", searched.native), false],
  ["one nobody knows", "nothing", false],
];

export async function itemsRead(bench: Bench) {
  const { compare } = bench;
  for (const [what, slug, isThere] of known) {
    for (const [name, ask] of [
      [`${what}, called`, call(detail, { itemSlug: slug })],
      [`${what}, called with spaces`, call(detail, { itemSlug: ` ${slug}\u00a0` })],
      [`${what}, read`, read(resource(slug))],
    ] as const) {
      const answers = await same(compare, name, 200, ask);
      if (isThere !== null) expected(bench, name, answers, isThere ? null : "Item not found.");
    }
  }
  for (const [name, slug] of [
    ["encoded", encodeURIComponent(pikachu).replaceAll("s", "%73")],
    ["with a slash that is encoded", "a%2Fb"],
    ["with spaces", ` ${pikachu} `],
    ["with a query", `${pikachu}?a=b`],
    ["with an end that is one", `${pikachu}#a`],
    ["with letters of ours", "r\u00fanir"],
    ["with a zero", "a%00b"],
    ["that is empty", ""],
  ] as const)
    await same(compare, `an address ${name}`, 200, read(resource(slug)));
  await same(compare, "a name with a zero", 200, call(detail, { itemSlug: "a\u0000b" }));
  await sameKept(bench, "what was kept of items", 40);
}

export async function feeds(bench: Bench) {
  const { compare } = bench;
  let most = 0;
  for (const given of [
    ...asked,
    { limit: 25 },
    { limit: 100 },
    { query: "charizard", limit: 1 },
    { category: "sealed" },
  ]) {
    const name = `a feed for ${JSON.stringify(given).slice(0, 90)}`;
    const answers = await same(compare, name, 200, call(feed, given));
    most = Math.max(most, page(answers).products?.length ?? 0);
  }
  compare.note("the longest feed", most > 1 ? null : `has ${most} products`);
  // The address the caller used is the one its links have.
  for (const [name, headers, host] of [
    ["at another host", { "x-forwarded-host": "other.example" }, "https://other.example/items/"],
    ["at another port", { "x-forwarded-host": "shop.example:8443" }, "https://shop.example:8443/items/"],
    ["at its usual port", { "x-forwarded-host": "shop.example:443" }, "https://shop.example/items/"],
    ["without TLS", { "x-forwarded-proto": "http" }, null],
  ] as const) {
    const answers = await same(compare, `a feed ${name}`, 200, call(feed, { query: "pikachu" }, headers));
    compare.note(`a feed ${name}`, !host || answers.native.text.includes(host) ? null : `does not lead to ${host}`);
  }
  await sameKept(bench, "what was kept of feeds", 30);
}

/** Whoever operates the platform, for as long as Identity says so, and what they are told of what they ask. */
export async function operators(bench: Bench) {
  const { compare } = bench;
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers)) {
      const words = operates && name !== "agent without operations" ? null : unavailable;
      for (const [what, ask] of [
        ["a job", call(syncJob, { jobId: "job_running" }, headers)],
        ["the rows", call(feedRows, { limit: 2 }, headers)],
      ] as const) {
        const its = `${what} for the ${name} ${when}`;
        expected(bench, its, await same(compare, its, 200, ask), words);
      }
    }
    if (when === during) await askedByOperators(bench, callers["platform admin"]!);
    await sameKept(bench, `what was kept of operators ${when}`, 2);
  });
}

async function askedByOperators(bench: Bench, headers: Headers) {
  const { compare } = bench;
  const missing = "Google Shopping sync job not found.";
  for (const [jobId, words] of [
    ...["queued", "running", "completed", "failed", "text", "null"].map((name) => [`job_${name}`, null] as const),
    [" job_queued\u00a0", null],
    ["job_Queued", missing],
    ["\u{1f409}", missing],
    ["", "jobId is required."],
    [" ", "jobId is required."],
    ["a\u0000b", "Internal server error."],
  ] as const) {
    const its = `the job ${JSON.stringify(jobId)}`;
    expected(bench, its, await same(compare, its, 200, call(syncJob, { jobId }, headers)), words);
  }
  const { total, eligible, excluded, failed, disapproved, pendingDelete, stale, nearingRefresh } = shopping;
  for (const [given, count] of [
    [undefined, total],
    [{ filter: "all" }, total],
    [{ filter: "eligible" }, eligible],
    [{ filter: "excluded" }, excluded],
    [{ filter: "failed" }, failed],
    [{ filter: "disapproved" }, disapproved],
    [{ filter: "pending-delete" }, pendingDelete],
    [{ filter: "nearing-refresh" }, nearingRefresh],
    [{ filter: "nearing-refresh", refreshWindowDays: 5 }, 2],
    [{ filter: "stale" }, stale],
    [{ filter: "pending-diagnostics" }, shopping.pendingDiagnostics],
    [{ search: "parity" }, total],
    [{ search: " PARITY-SELLER\ufeff" }, 15],
    [{ search: " " }, total],
    [{ search: "%" }, 15],
    [{ search: "\u{1f409}" }, 0],
    [{ search: "parity-seller", filter: "excluded" }, 3],
    [{ limit: 1 }, 1],
    [{ limit: 9_999 }, total],
    [{ limit: 1e300 }, total],
    [{ refreshWindowDays: 1 }, total],
    [{ refreshWindowDays: 36_500 }, total],
  ] as const) {
    const its = `the rows given ${JSON.stringify(given)}`;
    const answers = await same(compare, its, 200, call(feedRows, given, headers));
    const found = page(answers).rows?.length;
    compare.note(its, found === count ? null : `are ${found}, not ${count}`);
  }
  for (const [name, given, words] of [
    [feedRows, { limit: 0 }, "limit must be a positive integer."],
    [feedRows, { limit: -1, refreshWindowDays: 0 }, "limit must be a positive integer."],
    [feedRows, { refreshWindowDays: 0 }, "refreshWindowDays must be a positive integer."],
    [feedRows, { refreshWindowDays: 36_501 }, "refreshWindowDays must be at most 36500."],
    [feedRows, { search: "a\u0000b" }, "Internal server error."],
    [feedRows, { filter: "Stale" }, null],
    [feedRows, { filter: "" }, null],
    [feedRows, { filter: null, limit: 1.5 }, null],
    [feedRows, { rows: 5 }, null],
    [syncJob, {}, null],
    [syncJob, { jobId: 5 }, null],
  ] as const) {
    const its = `${name} given ${JSON.stringify(given)}`;
    const answers = await same(compare, its, 200, call(name, given, headers));
    if (words) expected(bench, its, answers, words);
    else compare.note(its, wrong(answers)?.startsWith("Invalid MCP tool arguments.") ? null : "is taken as it is");
  }
}

export async function widgets(bench: Bench) {
  const { compare, fixture } = bench;
  const ways: readonly Headers[] = [{}, { "x-forwarded-host": "other.example" }, { "x-forwarded-proto": "http" }];
  for (const headers of ways) {
    const name = `the cards at ${JSON.stringify(headers)}`;
    const answers = await same(compare, name, 200, read(cards, headers));
    expected(bench, name, answers, null);
    const { text = "" } = answers.native.json<Told>().result?.contents?.[0] ?? {};
    compare.note(name, text.includes('content="%5B%22http') ? null : "are not told where links may lead");
    for (const uri of [cart, handoff]) {
      const its = `${uri} at ${JSON.stringify(headers)}`;
      await same(compare, its, 200, read(uri, { ...fixture.callers.owner.headers, ...headers }));
      // Where the caller signs in is at the address they asked.
      await same(compare, `${its} for nobody`, 401, read(uri, headers));
    }
  }
  // One that was not built is told of before anything is kept.
  await sameKept(bench, "what was kept of widgets", 6);
}

export async function named(bench: Bench) {
  const { compare } = bench;
  const stateless = "2026-07-28";
  for (const [method, target, params] of [
    ["tools/call", detail, { name: detail, arguments: { itemSlug: pikachu } }],
    ["resources/read", resource(pikachu), { uri: resource(pikachu) }],
    ["resources/read", cards, { uri: cards }],
  ] as const) {
    const does: Headers = { [MCP_METHOD_HEADER]: method };
    const its: Headers = { [MCP_NAME_HEADER]: target };
    const speaks: Headers = {
      [MCP_PROTOCOL_VERSION_HEADER]: stateless,
      [MCP_CLIENT_NAME_HEADER]: "parity",
      [MCP_CLIENT_VERSION_HEADER]: "1",
      [MCP_CLIENT_CAPABILITIES_HEADER]: "{}",
      ...does,
    };
    const meta = { ...params, _meta: { [MCP_META_PROTOCOL_VERSION_KEY]: stateless } };
    for (const [name, status, more, headers] of [
      ["without any header", 200, params, {}],
      ["with its method", 400, params, does],
      ["with its method and name", 200, params, { ...does, ...its }],
      ["with another name", 400, params, { ...does, [MCP_NAME_HEADER]: "another" }],
      ["with a name alone", 400, params, its],
      ["with another method", 400, params, { [MCP_METHOD_HEADER]: "tools/list" }],
      ["with a version of old", 200, params, { [MCP_PROTOCOL_VERSION_HEADER]: "2025-11-25" }],
      ["with a version nobody speaks", 400, params, { [MCP_PROTOCOL_VERSION_HEADER]: "2024-11-05" }],
      ["stateless", 200, meta, { ...speaks, ...its }],
      ["stateless without its name", 400, meta, speaks],
      ["stateless with another name", 400, meta, { ...speaks, [MCP_NAME_HEADER]: "another" }],
    ] as const)
      await same(compare, `${method} of ${target} ${name}`, status, say(method, more, headers));
  }
  for (const given of [null, true, "a", '\u2028"é', 0, -1, 2 ** 53 - 1])
    await same(compare, `a call with the id ${JSON.stringify(given)}`, 200, {
      ...call(detail, { itemSlug: pikachu }),
      body: { id: given, method: "tools/call", params: { name: detail, arguments: { itemSlug: pikachu } } },
    });
  await sameKept(bench, "what was kept of those with names", 15);
}

export const busy = "Too many MCP tool calls are already running for this principal.";
const full = "Too many MCP tool calls are already running. Retry shortly.";

/** Takes places as the TypeScript API's own limiter does, and gives back all but as many as it is told. */
export function holder({ databases }: Pick<Bench, "databases">) {
  const streams = createPostgresRealtimeStreamLimiter({
    pool: databases.control(),
    leaseTtlMs: 30_000,
    renewIntervalMs: 10_000,
  });
  const limiter = createMcpToolCallLimiterFromRealtime(streams);
  return async (count: number, whom: Partial<McpToolCallLimitRequest>) => {
    const held: McpToolCallLease[] = [];
    for (let n = 0; n < count; n += 1) {
      const place = await limiter.acquire({ transport: "native-mcp", toolName: search, limitKind: "read", ...whom });
      if (!place.allowed) throw new Error(`no place ${n} of ${count}`);
      held.push(place.lease);
    }
    return async (left = 0) => {
      while (held.length > left) await held.pop()!.release();
    };
  };
}

/** Whom a caller is counted as. */
export async function places(bench: Bench) {
  const { compare, fixture } = bench;
  const hold = holder(bench);
  const ask = ({ headers }: Pick<Caller, "headers">, more: Headers = {}) =>
    call(detail, { itemSlug: pikachu }, { ...headers, ...more });
  const anyone = { headers: {} };
  const { owner } = fixture.callers;
  const alone = async (name: string, asks: Ask, wanted: string | null) => {
    // One after the other, since both sides are counted together.
    for (const side of sides) {
      const { text } = await compare.alone(name, side, asks, "front", 200);
      const told = (JSON.parse(text) as Told).result;
      const said = told?.isError ? told.content?.[0]?.text : null;
      compare.note(name, said === wanted ? null : `${side} says ${said}`);
    }
  };
  const its = { accountId: accounts.owner, actorId: id("usr", 1) };
  const clientAddress = "203.0.113.7";
  for (const [name, caller, whom] of [
    ["nobody", anyone, { clientAddress }],
    ["the owner", owner, { ...its, clientAddress }],
  ] as const) {
    const free = await hold(8, whom);
    const answers = await same(compare, `${name} with every place taken`, 200, ask(caller));
    expected(bench, `${name} with every place taken`, answers, busy);
    await same(compare, `${name}, who only reads an address`, 200, read(resource(pikachu), caller.headers));
    await alone(`${name} from another address`, ask(caller, { "x-forwarded-for": "203.0.113.8" }), null);
    await alone(
      `${name} with a call that does not fit`,
      call(detail, { itemSlug: 5 }, caller.headers),
      "Invalid MCP tool arguments. itemSlug: Expected string. Expected string. Actual number.",
    );
    await free(7);
    await alone(`${name} with one place left`, ask(caller), null);
    await free();
  }
  // Those of others leave some for this one, until there is none for anybody.
  const others: (() => Promise<void>)[] = [];
  for (let n = 0; n < 12; n += 1) others.push(await hold(8, { clientAddress: `198.51.100.${n}` }));
  others.push(await hold(3, { clientAddress: "198.51.100.99" }));
  await alone("the last place of all", ask(anyone), null);
  others.push(await hold(1, { clientAddress: "198.51.100.98" }));
  const answers = await same(compare, "no place for anybody", 200, ask(owner));
  expected(bench, "no place for anybody", answers, full);
  for (const free of others) await free();
  const isEmpty = await until(async () => (await taken(bench)) === 0);
  compare.note("the places", isEmpty ? null : `are still ${await taken(bench)} taken`);
  await sameKept(bench, "what was kept of refusals", 10);
}

/** What names nothing there is, and what a page calls. */
export async function unnamed(bench: Bench) {
  const { compare, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const sent = (ask: Ask, more: Headers): Ask => ({ ...ask, headers: { ...ask.headers, ...more } });
  const item = call(detail, { itemSlug: pikachu });
  const asked: readonly (readonly [name: string, ask: Ask, status?: number])[] = [
    ["a tool nobody knows", call("nothing", {})],
    ["a tool nobody knows for its owner", call("nothing", {}, headers)],
    ["no name", say("tools/call", { arguments: {} })],
    ["a name that is a number", say("tools/call", { name: 5 })],
    ["no params", say("tools/call", undefined)],
    ["an address nobody knows", read("chase-sets://nothing")],
    ["an address with more", read(`${resource(pikachu)}/more`)],
    ["an address nobody can decode", read(resource("%zz"))],
    ["an address in capitals", read(resource(pikachu).toUpperCase())],
    ["no address", say("resources/read", {})],
    ["a page's call", sent(item, { "sec-fetch-site": "same-origin" })],
    ["a call of a page of ours", sent(item, { "sec-fetch-site": "cross-site", origin: "https://chasesets.com" })],
    ["a call of a page of this host", sent(item, { origin: `https://${agentsHost}` })],
    ["a call of another page", sent(item, { origin: "https://elsewhere.example" }), 403],
    ["an address read by a page", sent(read(resource(pikachu)), { origin: "https://chasesets.com" })],
  ];
  for (const [name, ask, status = 200] of asked) await same(compare, name, status, ask);
  await sameKept(bench, "what was kept of them", 3);
}

export async function relayed(bench: Bench) {
  const { compare, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const left: readonly (readonly [name: string, ask: Ask, status?: number])[] = [
    ["a tool of one's own", call("identity.get-account", {}), 401],
    ["a tool of one's own for its owner", call("identity.get-account", {}, headers)],
    ["a change of operators", call("identity.suspend-account", {}), 401],
    ["a change of operators for an owner", call("identity.suspend-account", {}, headers)],
    ["a change without a key", call("checkout.add-cart-line", {}, headers)],
    ["a resource of one's own", read(`chase-sets://identity/${accounts.owner}/account`, headers)],
    ["a call at a host that is none", call(detail, { itemSlug: pikachu }, { "x-forwarded-host": "a@shop.example" })],
    ["a long call", call(detail, { itemSlug: "x".repeat(70_000) })],
  ];
  for (const [name, ask, status = 200] of left) await same(compare, name, status, ask, relay);
  await sameKept(bench, "what was kept of what was left", 3);
}

/** What the host needs for it. */
export async function settings(bench: Bench) {
  const { compare, restart } = bench;
  const calls = [
    ["a search", call(search, { query: "pikachu" })],
    ["an item", call(detail, { itemSlug: pikachu })],
    ["a feed", call(feed, { query: "pikachu" })],
    ["an address", read(resource(pikachu))],
    ["the cards", read(cards)],
  ] as const;
  const searching = new Set(["a search", "a feed"]);
  for (const [name, setting, isLeft] of [
    ["without Discovery", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, (what: string) => what !== "the cards"],
    ["without a key for meanings", { VOYAGE_API_KEY: "" }, (what: string) => searching.has(what)],
    [
      "with the item left",
      { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/items/{id}" },
      (what: string) => ["an item", "an address", "a feed"].includes(what),
    ],
  ] as const) {
    await restart(setting);
    for (const [what, ask] of calls) await same(compare, `${what} ${name}`, 200, ask, isLeft(what) ? relay : {});
  }
  await sameKept(bench, "what was kept under every setting", 10);
  // Both sides are counted together, so with one place they cannot be asked at once.
  await restart({ MCP_MAX_CONCURRENT_TOOL_CALLS: "1" });
  for (const [what, ask] of calls) {
    const { text } = await compare.alone(`${what} with one place`, "native", ask, "front", 200);
    compare.note(`${what} with one place`, text.includes(full) ? "is refused" : null);
  }
  await throwAway(bench);
  await restart();
  await same(compare, "a search again", 200, calls[0][1]);
  for (const asker of ["typescript", "native", "behind"] as const) bench.voyage.asked(asker);
  await sameKept(bench, "what was kept under the usual ones");
}

export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const internal = "Internal server error.";
  const table = "discovery_item_detail_pages";
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "discovery").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  const calls = [
    ["an item", call(detail, { itemSlug: pikachu }), internal],
    ["a feed", call(feed, { query: "pikachu" }), internal],
    ["an address", read(resource(pikachu)), internal],
    ["the cards", read(cards), null],
  ] as const;
  await move(table, `${table}_away`);
  for (const [what, ask, words] of calls)
    expected(bench, `${what} that fails`, await same(compare, `${what} that fails`, 200, ask), words);
  await move(`${table}_away`, table);
  await sameKept(bench, "what was kept of failures", 4);

  // Without a count there is no call.
  const count = "platform_realtime_stream_leases";
  const control = databases.control();
  await control.query(`ALTER TABLE ${count} RENAME TO ${count}_away`);
  const uncounted = await same(compare, "a call nobody can count", 200, call(detail, { itemSlug: pikachu }));
  expected(bench, "a call nobody can count", uncounted, "MCP tool call limiter is unavailable.");
  expected(bench, "an address", await same(compare, "an address", 200, read(resource(pikachu))), null);
  await control.query(`ALTER TABLE ${count}_away RENAME TO ${count}`);
  await sameKept(bench, "what was kept uncounted", 2);

  // Nobody waits for what cannot be kept.
  const log = "platform_mcp_audit_log";
  await control.query(`ALTER TABLE ${log} RENAME TO ${log}_away`);
  await same(compare, "a call nobody can keep", 200, call(detail, { itemSlug: pikachu }));
  await until(() => bench.native().log().includes("mcp.audit.persist_failed"));
  await control.query(`ALTER TABLE ${log}_away RENAME TO ${log}`);
  await same(compare, "a call after it", 200, call(detail, { itemSlug: pikachu }));
}

/** Every call is counted and noted. No log holds a token, nor what somebody looked for or read. */
export async function logs({ compare, fixture, hosts }: Bench) {
  await until(() => hosts.exported().includes("chase_sets_mcp_audit_records_total"));
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "mcp.audit.record"],
    ["the logs", hosts.logs(), "mcp.audit.persist_failed"],
    ["what was exported", hosts.exported(), "chase_sets_mcp_audit_records_total"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `does not hold ${told}`);
    for (const one of [...fixture.secrets, ...minted, "zzlate calls", resource(pikachu)])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
  }
}
