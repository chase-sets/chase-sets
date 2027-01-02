import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import type { CallerName } from "./callers";
import { stream } from "./channels-manual";
import { named } from "./channels-words";
import { align, context, dies, doors } from "./channels-writes";
import { trap, until } from "./collections-failures";
import { nativeHeaders, type Answer, type Ask, type AskOf } from "./compare";
import { claims } from "./connector-claims";
import { brings } from "./connector-ingests";
import { reports } from "./connector-reports";
import * as fresh from "./freshness";
import * as held from "./connector-pairing";
import {
  alike,
  coded,
  connected,
  given,
  oauth,
  paired,
  post,
  refuses,
  registered,
  shows,
  wish,
} from "./connector-pairing";
import { sides, type Side } from "./databases";
import * as blocked from "./identity-attempts";
import { crowded, deaths } from "./writes";

const invalid = "invalid-request";

export async function callers(bench: Bench) {
  const { compare, at, fixture } = bench;
  await held.forgotten(bench);
  const client = await registered(bench);
  const connection = await connected(bench);
  for (const [name, { may }] of Object.entries(fixture.callers)) {
    const isSeller = may?.includes("channels.manage") ?? false;
    const refused = may === null ? 401 : 403;
    const caller = name as CallerName;
    const isOurs = isSeller && caller !== "stranger" && caller !== "recovery" && caller !== "platform admin";
    for (const [verb, more, body, done] of [
      ["GET", "", undefined, 200],
      ["HEAD", "", undefined, 200],
      ["POST", "/unpair", { pairingId: "p", revision: 1 }, 409],
      ["POST", "/unpair", {}, 400],
      ["POST", "/code", { more: 1 }, 400],
    ] as const) {
      const status = !isSeller ? refused : done === 400 || isOurs ? done : 404;
      await compare.same(
        `${verb} ${more} by ${name}`,
        status,
        at(held.of(connection, more), caller, { method: verb, body }),
      );
    }
    const { native } = await compare.same(`a browser of ${name}`, 302, held.asks(bench, client, caller));
    const why = held.saidBack(native, "error_description");
    const right = isSeller ? "pairing_code_missing" : "authorization_refused";
    compare.note(`a browser of ${name}`, why === right ? null : `says ${why}`);
  }
  await alike(bench, "after every caller");
}

const bytes = (text: string) => Buffer.from(text, "latin1");
/** Bodies that say nothing any of the routes takes. */
const bodies: readonly (readonly [name: string, body: unknown])[] = [
  ["nothing", undefined],
  ["no text", ""],
  ["half of JSON", "{"],
  ["a list", []],
  ["null", "null"],
  ["a number", "5"],
  ["a text", '"token"'],
  ["what is no UTF-8", bytes('{"token":"\xff"}')],
  ["a mark before it", "\ufeff[]"],
  ["what is too long", `{"token":"${"a".repeat(8_200)}"}`],
  ["just too much space", `{}${" ".repeat(8_191)}`],
  ["more than it takes", { more: 1 }],
  ["a prototype", '{"__proto__":{"token":"x"}}'],
];

export async function refusals(bench: Bench) {
  const { compare } = bench;
  const none = { typescript: "cc_none", native: "cc_none" };
  const token = held.byRefresh(none, none)("native").body as Readonly<Record<string, unknown>>;
  const code = held.byCode(none, none)("native").body as Readonly<Record<string, unknown>>;
  for (const door of doors) {
    for (const path of ["/register", "/token", "/revoke"])
      for (const [name, body] of bodies)
        await refuses(bench, `${path} with ${name}`, 400, invalid, { ...post(path), body }, door);
    for (const [name, more] of [
      ["another place", { redirect_uri: "https://elsewhere.example/ucp/oauth/callback" }],
      ["a place and more", { redirect_uri: `${held.homes[0]}?a=1` }],
      ["a place in a page", { redirect_uri: `${held.homes[0]}#` }],
      ["no place", { redirect_uri: null }],
      ["another scope", { scope: "channel-connector:claim" }],
      ["scopes in another order", { scope: wish.scope.split(" ").reverse().join(" ") }],
      ["a secret", { token_endpoint_auth_method: "client_secret_post" }],
      ["a name", { client_name: "Extension" }],
    ] as const)
      await refuses(bench, `an extension with ${name}`, 400, invalid, post("/register", { ...wish, ...more }), door);
    for (const [name, body] of [
      ["no kind", { ...token, grant_type: undefined }],
      ["another kind", { ...token, grant_type: "password" }],
      ["no client", { ...token, client_id: undefined }],
      ["a client in parts", { ...token, client_id: ["a"] }],
      ["a long client", { ...token, client_id: "c".repeat(3_000) }],
      ["an empty token", { ...token, refresh_token: "" }],
      ["a token and a code", { ...token, code: "c" }],
      ["a token and no code", { ...token, code: null }],
      ["a token and a place", { ...token, redirect_uri: held.homes[0] }],
      ["a scope", { ...token, scope: wish.scope }],
      ["a code and a token", { ...code, refresh_token: "t" }],
      ["no code", { ...code, code: undefined }],
      ["no proof", { ...code, code_verifier: undefined }],
      ["a short proof", { ...code, code_verifier: "v".repeat(42) }],
      ["a long proof", { ...code, code_verifier: "v".repeat(129) }],
      ["a proof of other letters", { ...code, code_verifier: `${"v".repeat(43)}+` }],
      ["no place", { ...code, redirect_uri: undefined }],
      ["a place that is none", { ...code, redirect_uri: "nowhere" }],
      ["a place without TLS", { ...code, redirect_uri: "http://elsewhere.example/" }],
    ] as const)
      await refuses(bench, `an exchange with ${name}`, 400, invalid, post("/token", body), door);
    for (const body of [{ token: 5 }, { token: "" }, { token: null }, { token: "a b" }, { token: "t", more: 1 }])
      await compare.same(`access that is ${JSON.stringify(body)}`, 400, post("/revoke", body), { door });
    // Said twice, the last counts.
    await compare.same(
      "access said twice",
      400,
      { ...post("/revoke"), body: '{"token":"a b","token":"cc_at_x"}' },
      { door },
    );
  }

  const client = await registered(bench);
  const whole = (side: Side) => held.query(client[side]);
  const sends =
    (text: (side: Side) => string): AskOf =>
    (side) => ({
      path: `${oauth}/authorize${text(side)}`,
      headers: bench.fixture.callers.owner.headers,
    });
  for (const door of doors) {
    await refuses(
      bench,
      "a browser that asks nothing",
      400,
      invalid,
      sends(() => ""),
      door,
    );
    for (const name of Object.keys(held.query("")))
      await refuses(
        bench,
        `a browser without ${name}`,
        400,
        invalid,
        sends((side) => {
          const said = new URLSearchParams(whole(side));
          said.delete(name);
          return `?${said}`;
        }),
        door,
      );
    for (const more of ["&state=2", "&scope=x", "&", "&=", "&a"]) {
      const ask = sends((side) => `?${new URLSearchParams(whole(side))}${more}`);
      const { typescript } = await compare.ask(ask, door);
      await compare.same(`a browser with ${more}`, typescript.status, ask, { door });
    }
    for (const more of <Record<string, string>[]>[
      { response_type: "token" },
      { client_id: "cc_client_none" },
      { client_id: "a b" },
      { redirect_uri: "https://elsewhere.example/" },
      { redirect_uri: `${held.homes[0]}/` },
      { code_challenge: "c".repeat(42) },
      { code_challenge: `${"c".repeat(42)}+` },
      { code_challenge_method: "plain" },
      { state: "s".repeat(5_000) },
      { state: "" },
      { state: "\u00e9\u0000" },
      { state: " " },
    ]) {
      const ask = held.asks(bench, client, "owner", more);
      const { typescript } = await compare.ask(ask, door);
      await compare.same(`a browser with ${JSON.stringify(more).slice(0, 60)}`, typescript.status, ask, { door });
    }
  }
  await alike(bench, "after every refusal");
}

/** A database that is not there is never told as access that is no good. */
export async function unanswered(bench: Bench) {
  const { compare, databases } = bench;
  const away = (name: typeof context | "auth", table: string, during: () => Promise<void>) =>
    held.away(bench, name, table, during);
  await held.forgotten(bench);
  for (const door of doors) {
    const { connection, client, pairing, access, refresh } = await paired(bench, door);
    const waits = await connected(bench);
    await coded(bench, waits);
    const fails = (name: string, ask: AskOf) => refuses(bench, name, 503, "unavailable", ask, door);
    const asked = (more: string, body?: unknown): Ask =>
      bench.at(held.of(connection, more), "owner", body === undefined ? {} : { method: "POST", body });
    const unpair = held.unpairing(bench, connection, pairing, 2);
    await away("auth", "auth_connector_grants", async () => {
      await fails("a look without Auth", asked(""));
      await fails("a code without Auth", asked("/code", {}));
      await fails("an end without Auth", unpair);
      await fails("a browser without Auth", held.asks(bench, client));
      await fails("a refresh without Auth", held.byRefresh(client, refresh));
      await fails("access given up without Auth", held.revoking(access));
    });
    await away("auth", "auth_connector_clients", async () => {
      await fails("an extension without Auth", post("/register", wish));
      await fails("a browser without the clients", held.asks(bench, client));
    });
    await shows(bench, connection, "paired", door);
    await away(context, "channel_connector_pairings", async () => {
      await fails("a look without Channels", asked(""));
      await fails("a browser without Channels", held.asks(bench, client));
      await fails("access given up without Channels", held.revoking(access));
    });
    await shows(bench, connection, "paired", door);
    // Its note cannot be stored, so nobody is told that it was done.
    const undo = await Promise.all(
      sides.map((side) =>
        trap(databases.on(side, context), true, {
          table: "channel_connector_audit",
          on: "BEFORE INSERT ON channel_connector_audit",
          when: "true",
        }),
      ),
    );
    for (const side of sides) {
      await compare.alone("a look without a note", side, asked(""), door, 500);
      await compare.alone("an extension without a note", side, post("/register", wish), door, 500);
    }
    for (const drop of undo) await drop();
    await given(bench, held.byCode(client, await held.authorized(bench, client, door)), door);

    // In the TypeScript Auth has given the tokens by then, and nobody is told of them.
    await away(context, "channel_connector_pairings", () =>
      fails("a refresh without Channels", held.byRefresh(client, refresh)),
    );
    await held.spared(bench, "a refresh without Channels", connection, door);
    await refuses(bench, "that refresh again", 400, "invalid-credential", held.byRefresh(client, refresh), door);
    await refuses(bench, "the access before it", 400, "invalid-credential", held.revoking(access), door);
    await shows(bench, connection, "paired", door);
  }
  await align(bench);
  await alike(bench, "after every database that did not answer");
}

const holding = (connection: number) => (client: PgPoolClient) =>
  client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream(connection)]);
/** Whoever has to wait gets an answer once the other is done, and no wrong one if that takes long. */
export async function heldUp(bench: Bench) {
  const { compare } = bench;
  await held.forgotten(bench);
  for (const by of ["a refresh", "access given up"] as const) {
    const { connection, client, access, refresh } = await paired(bench);
    const ask = by === "a refresh" ? held.byRefresh(client, refresh) : held.revoking(access);
    await blocked.blocking(
      bench,
      holding(connection),
      async (release) => {
        const answered =
          by === "a refresh" ? given(bench, ask) : compare.same(`${by} that waits`, 200, ask).then(() => undefined);
        await blocked.waiting(bench, context);
        await release();
        await answered;
      },
      context,
    );
  }

  const { connection, access } = await paired(bench);
  await blocked.blocking(
    bench,
    holding(connection),
    async () => {
      const { text } = await compare.alone(
        "access nobody could give up",
        "native",
        held.revoking(access)("native"),
        "front",
        503,
      );
      compare.note("access nobody could give up", text === '{"error":"unavailable"}' ? null : text);
    },
    context,
  );
  await compare.alone("the same on the other side", "typescript", post("/revoke", { token: 5 }), "front", 400);
  await compare.same("access that is given up after it", 200, held.revoking(access));
}

/** Whatever is lost on the way, the next look or the next code finds its way out. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  await held.forgotten(bench);
  for (const death of deaths("channels.connector-pairing.paired")) {
    const client = await registered(bench);
    const connection = await connected(bench);
    await coded(bench, connection);
    await dies(bench, death, held.asks(bench, client), 503, 302);
    await shows(bench, connection, death[2] ? "paired" : "code");
    await coded(bench, connection, "back");
    await given(bench, held.byCode(client, await held.authorized(bench, client)));
    await align(bench);
  }
  for (const death of deaths("channels.connector-pairing.closed")) {
    const { connection, access } = await paired(bench);
    await dies(bench, death, held.revoking(access), 503);
    for (const door of doors) {
      await refuses(bench, "the access after that", 400, "invalid-credential", held.revoking(access), door);
      await shows(bench, connection, "unpaired", door);
    }
    await align(bench);
  }

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  const { client, connection, refresh } = await paired(bench);
  const next = await given(bench, held.byRefresh(client, refresh));
  await compare.same("access given up with one connection", 200, held.revoking(next.access));
  await shows(bench, connection, "unpaired");
  await bench.restart();

  await bench.restart({ UCP_OAUTH_ACCESS_TOKEN_TTL_MS: "1" });
  const waits = await connected(bench);
  await coded(bench, waits);
  const ask = held.asks(bench, client)("native");
  await compare.alone("a browser where a setting is out of bounds", "native", ask, "front", 503);
  await bench.restart();
  await held.forgotten(bench);
}

/** Of many who do the same at once, half at either host, one is told that it was done. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const many = (ask: Ask) => Array.from({ length: crowded }, () => ask);
  const once = async (name: string, asks: readonly Ask[], others: number) => {
    const answers = await atOnce(bench, name, [200, others], asks);
    const done = answers.filter(({ status }) => status === 200);
    compare.note(name, done.length === 1 ? null : `was done ${done.length} times`);
    return done[0];
  };
  for (let round = 0; round < 3; round += 1) {
    const client = await registered(bench);
    const connection = await connected(bench);
    const codes = await atOnce(
      bench,
      "many codes",
      [200],
      many(bench.at(held.of(connection, "/code"), "owner", { method: "POST", body: {} })),
    );
    held.minted.push(...codes.map((answer) => answer.json<{ code: string }>().code));

    const browsers = await atOnce(bench, "many browsers", [302], many(held.asks(bench, client)("native")));
    const given = browsers.flatMap((answer) => held.saidBack(answer, "code") ?? []);
    compare.note("many browsers", given.length === 1 ? null : `have ${given.length} codes`);
    held.minted.push(...given);
    const code = { typescript: given[0]!, native: given[0]! };
    type Told = Readonly<{ access_token: string; refresh_token: string }>;
    const first = (await once("many exchanges", many(held.byCode(client, code)("native")), 400))!.json<Told>();
    const refresh = { typescript: first.refresh_token, native: first.refresh_token };
    const next = (await once("many refreshes", many(held.byRefresh(client, refresh)("native")), 400))!.json<Told>();
    for (const one of [first, next]) held.minted.push(one.access_token, one.refresh_token);

    // Whoever gives the access up wins over a refresh, or the next one does.
    const access = { typescript: next.access_token, native: next.access_token };
    const last = { typescript: next.refresh_token, native: next.refresh_token };
    const mixed = Array.from({ length: crowded }, (_, n) =>
      n % 2 ? held.revoking(access)("native") : held.byRefresh(client, last)("native"),
    );
    const ends = await atOnce(bench, "refreshes and ends", [200, 400], mixed);
    for (const { text } of ends) held.minted.push(...(text.match(/cc_[ar]t_[0-9a-f]{36}/gu) ?? []));
    const { rows } = await bench.databases.on("native", context).query<{ state: string; live: string | null }>(
      `SELECT state, live_pairing_id AS live FROM channel_connector_pairings
        JOIN channel_connector_liveness_authority USING (connection_id)
        WHERE pairing_id = (SELECT pairing_id FROM channel_connector_pairings WHERE state <> 'code' AND connection_id =
          (SELECT max(connection_id) FROM channel_connector_pairings) ORDER BY created_sequence DESC LIMIT 1)`,
    );
    const [row] = rows;
    compare.note(
      "the pairing after it",
      row && (row.state === "paired") === (row.live !== null) ? null : JSON.stringify(row),
    );
  }
  const { rows } = await bench.databases.on("native", context).query<{ count: string }>(
    `SELECT count(*) FROM channel_connector_pairings p WHERE revision <>
        (SELECT count(*) FROM event_store_events WHERE stream_id = 'channels.connector-pairing-' || p.pairing_id)
        AND NOT (state = 'closed' AND closed_at = created_at)
        -- The uploads' cases name their pairings again, so that both sides have one name for each.
        AND pairing_id NOT LIKE 'pair!_________-0000-4000-8000-000000000000' ESCAPE '!'`,
  );
  compare.note("pairings whose events say something else", rows[0]!.count === "0" ? null : rows[0]!.count);
}

/** The extension's work, and what no route is, stay where they were. */
export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relayed = { relayed: true };
  const client = await registered(bench);
  await compare.same(
    "a browser that only looks",
    405,
    (side) => ({ ...held.asks(bench, client)(side), method: "HEAD" }),
    relayed,
  );
  for (const path of [`${oauth}/register`, `${oauth}/token`, `${oauth}/none`])
    await compare.same(`GET ${path}`, 404, { path }, relayed);
  const connection = await connected(bench);
  await compare.same("a connection", 200, at(`/connections/${named(connection)}`, "owner"), relayed);
}

/**
 * The extension deletes its access when a claim, a report or what it brings is answered with 401, and when the end of
 * its access is refused as `invalid-credential`. So nothing that is wrong with a host may be told in that way: a
 * database that takes no connection, a pool that has none free, and a TypeScript API that is gone.
 */
export async function troubled(bench: Bench) {
  const { compare, databases, hosts } = bench;
  await held.forgotten(bench);
  const { connection, client, access, refresh } = await paired(bench);
  const of = (ask: AskOf) => (typeof ask === "function" ? ask("native") : ask);
  const pulls = claims(
    access,
    connection,
    { capabilities: ["tcgplayer-order-pull"] },
    { "x-channel-dispatch-protocol": "1" },
  );
  const order = {
    inboundKind: "order",
    externalReference: "orders:t",
    payload: { version: 1, records: [{ orderId: "1" }] },
  };
  const asks: readonly (readonly [name: string, ask: AskOf])[] = [
    ["a claim", claims(access, connection)],
    ["a claim for work", claims(access, connection, { maxOperations: 5 }, { "x-channel-dispatch-protocol": "1" })],
    ["an order", brings(access, connection, order)],
    ["a report", reports(access, connection, { reservationId: "r" })],
    ["a refresh", held.byRefresh(client, refresh)],
    ["access given up", held.revoking(access)],
  ];
  const kept = (name: string, { status, text }: Answer) => {
    const deletes = status === 401 || /invalid-credential|"revoked"/u.test(text);
    compare.note(name, status >= 500 && !deletes ? null : `is ${status} ${text.slice(0, 200)}`);
  };
  const all = async (when: string, chosen = asks) => {
    for (const [name, ask] of chosen) kept(`${name} ${when}`, await compare.alone(name, "native", of(ask)));
  };

  const other = databases.on("native", "identity");
  for (const name of ["auth", context] as const) {
    const { rows } = await databases.on("native", name).query<{ name: string }>("SELECT current_database() AS name");
    const allows = (is: boolean) => other.query(`ALTER DATABASE "${rows[0]!.name}" WITH ALLOW_CONNECTIONS ${is}`);
    await allows(false);
    try {
      hosts.cut();
      await all(`while the database of ${name} takes no connection`);
    } finally {
      await allows(true);
    }
  }

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "500" });
  const holds = (table: string) => (one: PgPoolClient) => one.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
  await blocked.blocking(
    bench,
    holds("auth_connector_grants"),
    async (release) => {
      const first = compare.alone("the claim that has the connection", "native", of(claims(access, connection)));
      await until("the wait for the lock", async () => {
        const { rows } = await databases.on("native", "auth").query<{
          waits: boolean;
        }>("SELECT EXISTS (SELECT FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND NOT l.granted) AS waits");
        return rows[0]!.waits;
      });
      await all("while no connection is free");
      await release();
      await first;
    },
    "auth",
  );

  const gone = createServer((request, response) =>
    request.url?.startsWith("/health") ? response.end("{}") : request.socket.destroy(),
  );
  await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = gone.address() as AddressInfo;
    await bench.restart({ PLATFORM_API_UPSTREAM: `http://127.0.0.1:${port}` });
    await all("while the TypeScript API is gone", [
      ["a claim that pulls orders", pulls],
      ["a large order", brings(access, connection, { ...order, more: "a".repeat(1_048_576) })],
    ]);
  } finally {
    await bench.restart();
    gone.closeAllConnections();
    gone.close();
  }
  await blocked.blocking(
    bench,
    holding(connection),
    () => all("while its connection is locked", [["a refresh", held.byRefresh(client, refresh)]]),
    context,
  );
  // None of the refreshes that failed has used up the token, or ended the access.
  await compare.same("a claim after all that", 200, claims(access, connection));
  // Only now both have seen the extension.
  await shows(bench, connection, "paired");
  await given(bench, held.byRefresh(client, refresh));
}

/** Neither the logs nor what is exported hold a code or a token. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), `${oauth}/token`],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `do not hold ${told}`);
    for (const one of [...fixture.secrets, ...held.minted])
      compare.note(name, text.includes(one) ? "hold a secret" : null);
  }
  compare.note("the secrets that were made", held.minted.length > 200 ? null : `${held.minted.length}`);
}

/**
 * A look that names a change waits in Channels' database for what Channels makes of it. Only the TypeScript API notes
 * one that waited in vain in the audit, so nothing stored is compared after this.
 */
export async function readAfter(bench: Bench) {
  const { compare } = bench;
  const connection = await connected(bench);
  const looks = (position: number, caller: CallerName = "owner") =>
    fresh.after(bench, held.of(connection), { fulfillment: position }, caller);
  const followed = (position: number) =>
    fresh.applied(bench, context, "fulfillment", position, [["channel-tracking-writeback", 1]]);
  // Each says in its own way that it may not be kept.
  const behind = async (name: string) => {
    const { typescript, native } = await compare.ask(looks(5));
    for (const [side, answer, kept] of [
      ["typescript", typescript, "no-store"],
      ["native", native, nativeHeaders["cache-control"]],
    ] as const) {
      const said = `${answer.status}, ${answer.headers["cache-control"]}`;
      compare.note(`${name}, ${side}`, said === `503, ${kept}` ? null : said);
    }
    compare.note(name, typescript.text === native.text ? null : `${typescript.text} | ${native.text}`);
    for (const header of ["content-type", "retry-after"]) {
      const [left, right] = [typescript.headers[header], native.headers[header]];
      compare.note(name, left === right ? null : `header ${header}: ${left} is ${right}`);
    }
  };
  await behind("a change nothing was made of");
  await followed(4);
  await behind("one that is behind");
  await compare.same("the change before it", 200, looks(4));
  await followed(5);
  await compare.same("one that is reached", 200, looks(5));
  await compare.same(
    "a change of Payments, which Channels does not follow",
    200,
    fresh.after(bench, held.of(connection), { payments: 1_000_000 }),
  );
}
