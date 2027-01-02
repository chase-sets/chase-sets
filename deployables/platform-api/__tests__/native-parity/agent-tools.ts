import {
  MCP_CLIENT_CAPABILITIES_HEADER,
  MCP_CLIENT_NAME_HEADER,
  MCP_CLIENT_VERSION_HEADER,
  MCP_META_CLIENT_CAPABILITIES_KEY,
  MCP_META_CLIENT_INFO_KEY,
  MCP_META_PROTOCOL_VERSION_KEY,
  MCP_METHOD_HEADER,
  MCP_NAME_HEADER,
  MCP_PROTOCOL_VERSION_HEADER,
} from "@chase-sets/platform-runtime/mcp-protocol";
import { before, during, minted, throughMemberships, type Headers } from "./agent-operators";
import { atOnce, type Bench } from "./bench";
import type { Ask } from "./compare";

const talk = "/mcp";
const lists = ["/mcp/services", "/mcp/tools", "/mcp/resources"];
const methods = ["server/discover", "initialize", "tools/list", "resources/list"];
const [first, second, stateless] = ["2025-06-18", "2025-11-25", "2026-07-28"] as const;

const say = (method: string, more: object = {}, headers: Headers = {}): Ask => ({
  path: talk,
  headers,
  body: { jsonrpc: "2.0", id: 1, method, ...more },
});

/** How many of a list a caller is told of. */
const told = (text: string, what: "services" | "tools" | "resources") =>
  (JSON.parse(text) as Record<string, readonly unknown[]>)[what]!.length;

export async function everybody({ compare, fixture }: Bench) {
  const seen = new Map<string, number>();
  for (const [name, { headers }] of Object.entries(fixture.callers)) {
    for (const path of lists) {
      const { native } = await compare.same(`${path} for ${name}`, 200, { path, headers });
      const what = path.split("/").at(-1) as "services" | "tools" | "resources";
      seen.set(`${name} ${what}`, told(native.text, what));
    }
    await compare.same(`HEAD for ${name}`, 200, { path: lists[1]!, headers, method: "HEAD" });
    for (const method of methods) await compare.same(`${method} for ${name}`, 200, say(method, {}, headers));
  }
  // Without this, two lists that are both empty would pass for the same.
  for (const [more, less] of [
    ["owner tools", "agent tools"],
    ["agent that sells tools", "agent tools"],
    ["agent tools", "agent of the catalog only tools"],
    ["nobody tools", null],
    ["nobody resources", null],
  ] as const)
    compare.note(
      `what there is: ${more}`,
      (seen.get(more) ?? 0) > (less ? (seen.get(less) ?? 0) : 0) ? null : `no more than ${less ?? "nothing"}`,
    );
  await compare.same("with a query", 200, { path: `${lists[1]!}?serviceId=auth&a=%zz` });
}

export async function operators(bench: Bench) {
  const { compare } = bench;
  const seen = new Map<string, number>();
  await throughMemberships(bench, async (when, callers) => {
    for (const [name, headers] of Object.entries(callers)) {
      for (const path of lists) {
        const { native } = await compare.same(`${path} for the ${name} ${when}`, 200, { path, headers });
        if (path === lists[1]) seen.set(`${name} ${when}`, told(native.text, "tools"));
      }
      for (const method of ["tools/list", "resources/list"])
        await compare.same(`${method} for the ${name} ${when}`, 200, say(method, {}, headers));
    }
  });
  const count = (name: string, when: string) => seen.get(`${name} ${when}`) ?? 0;
  for (const name of ["platform admin", "agent that reads", "agent that writes", "agent that reads and writes"])
    compare.note(
      `the tools of the ${name}`,
      count(name, during) > count(name, before) ? null : "are no more than without",
    );
  compare.note(
    "the tools of an agent that writes",
    count("agent that writes", during) > count("agent that reads", during)
      ? null
      : "are no more than of one that reads",
  );
  const without = "agent without operations";
  compare.note(
    "the tools of an agent without operations",
    count(without, during) === count(without, before) ? null : "are others than before",
  );
}
export async function versions({ compare }: Bench) {
  const meta = (version: unknown, more: object = {}) => ({
    params: { _meta: { [MCP_META_PROTOCOL_VERSION_KEY]: version, ...more } },
  });
  const client = { [MCP_META_CLIENT_INFO_KEY]: { name: "parity", version: "1" } };
  const can = { [MCP_META_CLIENT_CAPABILITIES_KEY]: {} };
  const speaks = (version: string): Headers => ({ [MCP_PROTOCOL_VERSION_HEADER]: version });
  const does = (method: string): Headers => ({ [MCP_METHOD_HEADER]: method });
  const named: Headers = { [MCP_CLIENT_NAME_HEADER]: "parity", [MCP_CLIENT_VERSION_HEADER]: "1" };
  const able = (text: string): Headers => ({ [MCP_CLIENT_CAPABILITIES_HEADER]: text });
  const whole = meta(stateless, { ...client, ...can });
  for (const method of methods) {
    const cases: readonly (readonly [name: string, status: number, more: object, headers: Headers])[] = [
      ...[first, second].flatMap(
        (version) =>
          [
            [`header ${version}`, 200, {}, speaks(version)],
            [`meta ${version}`, 200, meta(version), {}],
            [`both ${version}`, 200, meta(version), speaks(version)],
          ] as const,
      ),
      ["an empty header", 200, {}, speaks(" ")],
      ["a header with spaces", 200, {}, speaks(` ${second} `)],
      ["meta with spaces", 200, meta(` ${second}\u00a0`), {}],
      ["an empty meta", 200, meta(""), {}],
      ["a meta that is a number", 200, meta(20250618), {}],
      ["params that are a list", 200, { params: [1] }, {}],
      ["params that are a text", 200, { params: "a" }, {}],
      ["params that are null", 200, { params: null }, {}],
      ["a meta that is a list", 200, { params: { _meta: [1] } }, {}],
      ["a header nobody speaks", 400, {}, speaks("2024-11-05")],
      ["a meta nobody speaks", 400, meta("2024-11-05"), {}],
      ["a header nobody speaks beside a meta", 400, meta(first), speaks("2024-11-05")],
      ["two versions", 400, meta(second), speaks(first)],
      ["stateless by meta alone", 400, whole, does(method)],
      ["stateless by header alone", 400, {}, { ...speaks(stateless), ...does(method) }],
      ["stateless without a client", 400, meta(stateless, can), { ...speaks(stateless), ...does(method) }],
      [
        "stateless with half a client",
        400,
        meta(stateless, { ...can, [MCP_META_CLIENT_INFO_KEY]: { name: "parity" } }),
        { ...speaks(stateless), ...does(method) },
      ],
      [
        "stateless with half a client by header",
        400,
        meta(stateless, can),
        { ...speaks(stateless), ...does(method), [MCP_CLIENT_NAME_HEADER]: "parity" },
      ],
      ["stateless without abilities", 400, meta(stateless, client), { ...speaks(stateless), ...does(method) }],
      [
        "stateless with abilities that are a list",
        400,
        meta(stateless, client),
        { ...speaks(stateless), ...does(method), ...able("[]") },
      ],
      ["stateless without its method", 400, whole, speaks(stateless)],
      ["stateless with another method", 400, whole, { ...speaks(stateless), ...does("tools/call") }],
      ["another method", 400, {}, does("tools/call")],
      ["the same method", 200, {}, does(method)],
      ["a name without a method", 400, {}, { [MCP_NAME_HEADER]: "a" }],
      ["a name with its method", 200, {}, { [MCP_NAME_HEADER]: "a", ...does(method) }],
      ["stateless", 200, whole, { ...speaks(stateless), ...does(method) }],
      [
        "stateless by headers",
        200,
        meta(stateless),
        { ...speaks(stateless), ...does(method), ...named, ...able('{"a":{"b":1}}') },
      ],
      ["stateless with a name", 200, whole, { ...speaks(stateless), ...does(method), [MCP_NAME_HEADER]: "a" }],
    ];
    for (const [name, status, more, headers] of cases)
      await compare.same(`${method} with ${name}`, status, say(method, more, headers));
  }
  for (const given of [undefined, null, true, false, "", "a", '\u2028"é', 0, -1, 1, 2 ** 53 - 1])
    for (const [method, headers, status] of [
      ["tools/list", {}, 200],
      ["resources/list", speaks("2024-11-05"), 400],
    ] as const)
      await compare.same(`${method} with the id ${JSON.stringify(given)}`, status, say(method, { id: given }, headers));
}

export async function beginnings({ compare }: Bench) {
  for (const header of [undefined, " ", first, second])
    for (const wanted of [undefined, null, 1, "", first, second, ` ${second}`, stateless, "2024-11-05"])
      await compare.same(`a session of ${JSON.stringify(wanted)} beside the header ${header}`, 200, {
        ...say(
          "initialize",
          { params: { protocolVersion: wanted, clientInfo: { name: "parity", version: "1" }, capabilities: {} } },
          header === undefined ? {} : { [MCP_PROTOCOL_VERSION_HEADER]: header },
        ),
      });
}

/** What is asked in another way than agents do. */
export async function oddities({ compare, fixture }: Bench) {
  const { headers } = fixture.callers.owner;
  const texts: readonly (readonly [name: string, status: number, body: string])[] = [
    ["nothing", 400, ""],
    ["half of it", 400, '{"id":1,"method":'],
    ["null", 400, "null"],
    ["a text", 400, '"tools/list"'],
    ["a batch", 400, '[{"id":1,"method":"tools/list"}]'],
    ["no method", 200, '{"id":1}'],
    ["a method that is a number", 200, '{"id":1,"method":1}'],
    ["a method nobody knows", 200, '{"id":1,"method":"nothing"}'],
    ["a method in capitals", 200, '{"id":1,"method":"Tools/List"}'],
    ["an id with a fraction", 200, '{"id":1.0,"method":"tools/list"}'],
    ["an id too large", 200, '{"id":9007199254740993,"method":"tools/list"}'],
    ["an id that is a list", 200, '{"id":[1.0],"method":"tools/list"}'],
    ["an id that is an object", 200, '{"id":{"b":1,"a":2},"method":"tools/list"}'],
    ["an id with members named by numbers", 200, '{"id":{"b":1,"10":[{"a":1,"0":2}],"2":3},"method":"tools/list"}'],
    ["an id with much after its point", 200, '{"id":0.1000000000000000055,"method":"initialize"}'],
    ["something after it", 400, '{"id":1,"method":"tools/list"}}'],
    ["a method that is a list", 200, '{"id":1,"method":["tools/list",null,[5]]}'],
    ["a method that is an object", 200, '{"id":1,"method":{}}'],
    ["a method that is null", 200, '{"id":1,"method":null}'],
    ["a prompt", 200, '{"id":1,"method":"prompts/get","params":{"name":"a"}}'],
  ];
  for (const [name, status, body] of texts)
    for (const [who, its] of [
      ["nobody", {}],
      ["owner", headers],
    ] as const)
      await compare.same(`${name} by ${who}`, status, { path: talk, body, headers: its });
  for (const [name, status, method, given] of [
    ["a method that is a number beside its header", 400, 1, { [MCP_METHOD_HEADER]: "1" }],
    ["a prompt without its name in the header", 400, "prompts/get", { [MCP_METHOD_HEADER]: "prompts/get" }],
    ["a tool nobody knows without its name in the header", 400, "tools/call", { [MCP_METHOD_HEADER]: "tools/call" }],
  ] as const) {
    const body = { id: 1, method, params: { name: "nothing" } };
    await compare.same(name, status, { path: talk, body, headers: given });
  }
  for (const [method, params] of [
    ["tools/call", { name: "nothing", arguments: {} }],
    ["tools/call", { name: "" }],
    ["tools/call", { name: 5 }],
    ["tools/call", null],
    ["resources/read", { uri: "chase-sets://nothing" }],
    ["resources/read", { uri: ["ui://chase-sets/product-cards/v2.html"] }],
  ] as const)
    await compare.same(`${method} ${JSON.stringify(params)}`, 200, say(method, { params }));
}

/** Which pages of other sites may ask, and what their browsers are told. */
export async function pages({ compare, fixture }: Bench) {
  const pages: readonly (readonly [origin: string, status: number])[] = [
    ["https://chasesets.com", 200],
    ["https://app.chasesets.com", 200],
    ["https://chasesets.com.", 200],
    ["https://Admin.ChaseSets.Test:6181", 200],
    ["http://api.test", 200],
    ["http://api.test:80/", 200],
    ["https://api.test", 403],
    ["http://chasesets.com", 403],
    ["https://chasesets.com/cards", 403],
    ["https://notchasesets.com", 403],
    ["http://localhost:3000", 403],
    ["https://elsewhere.example", 403],
    ["null", 403],
  ];
  for (const [origin, status] of pages) {
    for (const path of lists) await compare.same(`${path} from ${origin}`, status, { path, headers: { origin } });
    await compare.same(`a request from ${origin}`, status, say("tools/list", {}, { origin }));
    await compare.same(`nonsense from ${origin}`, status === 200 ? 400 : 403, {
      path: talk,
      body: "{",
      headers: { origin },
    });
    for (const path of [talk, ...lists])
      await compare.same(`what ${origin} may at ${path}`, status === 200 ? 204 : 403, {
        path,
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST" },
      });
  }
  await compare.same("what somebody may who names no page", 204, { path: talk, method: "OPTIONS" });
  const { headers } = fixture.callers.owner;
  const origin = "https://chasesets.com";
  await compare.same("a page for the owner", 200, say("tools/list", {}, { ...headers, origin }));
  for (const site of ["same-origin", "same-site", "cross-site", "none"]) {
    await compare.same(`a request from a ${site} page`, 200, say("tools/list", {}, { "sec-fetch-site": site }));
    await compare.same(
      `one of ours from a ${site} page`,
      200,
      say("tools/list", {}, { "sec-fetch-site": site, origin }),
    );
  }
}

export async function relayed({ compare }: Bench) {
  const relay = { relayed: true };
  const cards = say("resources/read", { params: { uri: "ui://chase-sets/product-cards/v2.html" } });
  await compare.same("a widget", 200, cards, relay);
  await compare.same("a widget for a page", 200, { ...cards, headers: { origin: "https://chasesets.com" } }, relay);
  const half = { path: talk, body: '{"id":"\\ud800","method":"tools/list"}' };
  await compare.same("half of a surrogate", 200, half, relay);
  for (const [method, path] of [
    ["GET", talk],
    ["GET", `${talk}/`],
    ["GET", `${talk}/nothing`],
    ["GET", `${lists[1]!}/`],
    ["DELETE", talk],
    ["POST", lists[1]!],
  ] as const)
    await compare.same(`${method} ${path}`, 404, { method, path }, relay);
}

/** Every one is answered, whatever they hold together. */
export async function many(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const asks = Array.from({ length: 48 }, (_, n): Ask => {
    const path = [...lists, talk][n % 4]!;
    return path === talk ? say("tools/list", {}, headers) : { path, headers };
  });
  const [alone] = await atOnce(bench, "one", [200], [asks[0]!]);
  const answers = await atOnce(bench, "many at once", [200], asks);
  const other = answers.filter((answer, n) => n % 4 === 0 && answer.text !== alone!.text);
  bench.compare.note("many at once", other.length === 0 ? null : `${other.length} differ from one alone`);
}

export async function logs({ compare, fixture, hosts }: Bench) {
  const said = hosts.logs() + hosts.exported();
  const secrets = [...fixture.secrets, ...minted];
  compare.note("the logs", secrets.some((secret) => said.includes(secret)) ? "hold a token" : null);
}
