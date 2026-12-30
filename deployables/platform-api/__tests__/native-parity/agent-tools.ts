import { createHash, randomBytes } from "node:crypto";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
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
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, type Caller } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";

type Headers = Readonly<Record<string, string>>;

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

/** Agents of the platform admin, by what each was granted. */
const granted = {
  "agent that reads": ["operations:read"],
  "agent that writes": ["operations:write"],
  "agent that reads and writes": ["operations:read", "operations:write", "catalog:read"],
  "agent without operations": ["catalog:read", "account:read"],
} as const;
const minted: string[] = [];

export async function operators({ compare, databases, fixture }: Bench) {
  const agents: Record<string, Headers> = {};
  for (const [index, [name, scopes]] of Object.entries(granted).entries()) {
    const secret = `ucp_at_${randomBytes(24).toString("base64url")}`;
    minted.push(secret);
    agents[name] = { authorization: `Bearer ${secret}` };
    for (const side of sides)
      await insert(databases.on(side, "identity"), "identity_linked_platform_authorizations", {
        authorization_id: id("upa", 50 + index),
        platform_profile_url: "https://agent.example.test/profile",
        client_id: "parity-operator",
        user_id: id("usr", 9),
        account_id: accounts.platform,
        scopes,
        status: "active",
        access_token_hash: createHash("sha256").update(secret).digest("hex"),
        access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        granted_at: "2026-12-01T00:00:00.000Z",
      });
  }
  const append = async (member: number, eventType: string, payload: object) => {
    for (const side of sides)
      await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
        streamId: `identity.membership-${id("mbr", member)}`,
        expectedVersion: "any",
        context: {
          tenantId: "tnt_identity",
          audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
        } as never,
        events: [{ eventType: `identity.membership.${eventType}`, payload: payload as never }],
      });
  };
  const all = async (when: string, callers: Readonly<Record<string, Headers>>) => {
    const seen: Record<string, number> = {};
    for (const [name, headers] of Object.entries(callers)) {
      for (const path of lists) {
        const { native } = await compare.same(`${path} for the ${name} ${when}`, 200, { path, headers });
        if (path === lists[1]) seen[name] = told(native.text, "tools");
      }
      for (const method of ["tools/list", "resources/list"])
        await compare.same(`${method} for the ${name} ${when}`, 200, say(method, {}, headers));
    }
    return seen;
  };
  const headersOf = (caller: Caller) => caller.headers;
  const admin = { "platform admin": headersOf(fixture.callers["platform admin"]) };
  const nine = { ...admin, ...agents };

  const before = await all("before a membership's stream", nine);
  const grant = (member: number, more: object = {}) =>
    append(member, "granted", {
      membershipId: id("mbr", member),
      userId: id("usr", member),
      accountId: accounts.owner,
      roleKey: "platform-admin",
      ...more,
    });
  await grant(9, { accountId: accounts.platform });
  const during = await all("while it says so", nine);
  for (const name of ["platform admin", "agent that reads", "agent that writes", "agent that reads and writes"])
    compare.note(`the tools of the ${name}`, during[name]! > before[name]! ? null : "are no more than without");
  compare.note(
    "the tools of an agent that writes",
    during["agent that writes"]! > during["agent that reads"]! ? null : "are no more than of one that reads",
  );
  compare.note(
    "the tools of an agent without operations",
    during["agent without operations"] === before["agent without operations"] ? null : "are others than before",
  );
  for (const [event, payload, when] of [
    ["role-changed", { roleKey: "owner" }, "once the role is another"],
    ["role-changed", { roleKey: "platform-admin" }, "once it is the same again"],
    ["revoked", {}, "once it is revoked"],
    ["reinstated", {}, "once it is reinstated"],
  ] as const) {
    await append(9, event, payload);
    await all(when, nine);
  }

  // The stream alone decides, not the role a session was given.
  const of = (name: "owner" | "manager" | "fulfillment member" | "viewer") => ({
    [name]: headersOf(fixture.callers[name]),
  });
  await grant(1);
  await all("whom only the stream says to operate", of("owner"));
  await grant(7, { userId: id("usr", 1) });
  await all("whose membership is of another user", of("manager"));
  await grant(8, { accountId: accounts.platform });
  await all("whose membership is of another account", of("fulfillment member"));
  await grant(2, { membershipId: "" });
  await all("whose membership has no id", of("viewer"));
  await append(9, "archived", {});
  await all("whose stream says what nobody knows", admin);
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

export async function relayed({ compare, fixture }: Bench) {
  const relay = { relayed: true };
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
    ["half of a surrogate", 200, '{"id":"\\ud800","method":"tools/list"}'],
  ];
  for (const [name, status, body] of texts)
    for (const [who, its] of [
      ["nobody", {}],
      ["owner", headers],
    ] as const)
      await compare.same(`${name} by ${who}`, status, { path: talk, body, headers: its }, relay);
  for (const [method, params] of [
    ["tools/call", { name: "nothing", arguments: {} }],
    ["resources/read", { uri: "chase-sets://nothing" }],
    ["resources/read", { uri: "ui://chase-sets/product-cards/v2.html" }],
  ] as const)
    await compare.same(`${method} ${JSON.stringify(params)}`, 200, say(method, { params }), relay);

  const pages: readonly (readonly [origin: string, status: number])[] = [
    ["https://chasesets.com", 200],
    ["https://app.chasesets.com", 200],
    ["http://api.test", 200],
    ["https://elsewhere.example", 403],
    ["null", 403],
  ];
  for (const [origin, status] of pages) {
    for (const path of lists)
      await compare.same(`${path} from ${origin}`, status, { path, headers: { origin } }, relay);
    await compare.same(`a request from ${origin}`, status, say("tools/list", {}, { origin }), relay);
    await compare.same(
      `what ${origin} may`,
      status === 200 ? 204 : 403,
      { path: talk, method: "OPTIONS", headers: { origin } },
      relay,
    );
  }
  for (const site of ["same-origin", "cross-site"])
    await compare.same(`a request from a ${site} page`, 200, say("tools/list", {}, { "sec-fetch-site": site }), relay);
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
