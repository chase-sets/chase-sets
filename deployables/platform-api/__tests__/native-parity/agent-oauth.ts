import { createHash, randomBytes } from "node:crypto";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { minted } from "./agent-authorizations";
import { asking, callback, renewed, renewing, type Renewed } from "./agent-authorizations-subject";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { strike, type Caught } from "./collections-failures";
import { readable, type Answer, type Answers, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { relied, without } from "./identity-memberships";

const own = "/ucp/oauth";
const grants_ = "identity_linked_platform_authorizations";
const clients_ = "identity_ucp_oauth_clients";
const codes_ = "identity_ucp_oauth_authorization_codes";
const consents_ = "identity_ucp_oauth_consent_requests";
const site = "http://api.test";
export const hashed = (text: string) => createHash("sha256").update(text).digest("hex");
export const verifier = "v".repeat(20) + randomBytes(24).toString("hex");
export const challenge = createHash("sha256").update(verifier).digest("base64url");

let addresses = 0;
/** Each from an address of its own, unless it says which, because the limits count by address. */
export const at = ({ fixture }: Bench, path: string, caller: CallerName, more: Omit<Ask, "path"> = {}): Ask => ({
  ...more,
  path: `${own}${path}`,
  headers: { "x-forwarded-for": `parity-${(addresses += 1)}`, ...fixture.callers[caller].headers, ...more.headers },
});
export const form = (fields: Readonly<Record<string, string>>): Omit<Ask, "path"> => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});
export const json = (body: unknown): Omit<Ask, "path"> => ({ method: "POST", body });

/** What each side made by itself is the same thing on both, and is in no log. */
function twin({ compare }: Bench, both: Readonly<Record<Side, string>>) {
  compare.twins.pair(hashed(both.typescript), hashed(both.native));
  minted.push(both.typescript, both.native);
}
const each = <Told>(tell: (side: Side) => Told) =>
  Object.fromEntries(sides.map((side) => [side, tell(side)])) as Readonly<Record<Side, Told>>;

const rows = ({ compare, databases }: Bench, name: string, table: string, order: string, less = "") =>
  compare.rows(
    name,
    (side) => databases.on(side, table === grants_ ? "identity" : "auth"),
    `SELECT (to_jsonb(t)${less})::text AS row FROM ${table} t ORDER BY ${order}`,
  );
const everywhere = async ({ databases }: Bench, sql: string, ...values: unknown[]) => {
  for (const side of sides) await databases.on(side, "auth").query(sql, values);
};

const home = "https://register.example.test/callback";
const itself = (more: object = {}) => ({ client_name: "Agent", redirect_uris: [home], ...more });

export async function registrations(bench: Bench) {
  const { compare } = bench;
  // The second a client is registered in and its secret are each side's own.
  const told = ({ text }: Answer) =>
    readable(text)
      .replace(/"client_id_issued_at":"number \d+"/u, "ISSUED")
      .replace(/whsec_[\w\u2026-]+/gu, "SECRET");
  const hook = "https://register.example.test/orders";
  let named = 0;
  for (const more of [
    {},
    { client_uri: "https://register.example.test/about" },
    { platform_profile_url: "https://register.example.test/profile", client_uri: "http://localhost:3000/" },
    { redirect_uris: [` ${home} `, "http://127.0.0.1:9000/b", home, 5, "", "http://agent.localhost/\u00e9"] },
    { redirect_uris: ["https://b.example.test/", "HTTPS://A.example.test:443/x"] },
    { redirect_uris: [`${home}#`] },
    { grant_types: ["refresh_token", "authorization_code", "refresh_token"], response_types: [" code "] },
    { grant_types: ["authorization_code"] },
    { grant_types: "implicit", response_types: null },
    { scope: " offers:read\u00a0operations:read  catalog:read offers:read " },
    { scope: "" },
    { scope: 5 },
    { token_endpoint_auth_method: "none", client_secret: " ", jwks_uri: 7, jwks: [] },
    { client_name: "n".repeat(117) },
    { webhook_callback_url: hook },
    { webhook: { callback_url: hook } },
    { webhook: { callback_url: null, url: ` ${hook} ` } },
    { webhook: hook },
    { more: { of: "it" } },
  ]) {
    named += 1;
    const body = { ...itself(more), client_name: `${"client_name" in more ? more.client_name : "Agent "}${named}` };
    const answers = await compare.same(`client ${named}`, 201, at(bench, "/register", "nobody", json(body)), { told });
    for (const side of sides) {
      const { client_id_issued_at: issued, webhook } = answers[side].json<{
        client_id_issued_at: number;
        webhook?: { signing_secret: string };
      }>();
      if (webhook) minted.push(webhook.signing_secret);
      const isNow = Number.isInteger(issued) && Math.abs(Date.now() / 1_000 - issued) < 20;
      compare.note(`when client ${named} was registered, ${side}`, isNow ? null : `is ${issued}`);
    }
  }
  await compare.same("a client without a name", 201, at(bench, "/register", "owner", json({ redirect_uris: [home] })), {
    told,
  });
  await compare.same("one named by a number", 201, at(bench, "/register", "agent", json(itself({ client_name: 5 }))), {
    told,
  });
  const count = await rows(
    bench,
    "the clients",
    clients_,
    "client_name NULLS LAST, created_at",
    " - 'webhook_signing_secret'",
  );
  compare.note("the clients", count > 20 ? null : `are ${count}`);

  const long = `https://register.example.test/${"a".repeat(2_048)}`;
  for (const [name, body] of [
    ["nothing", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["nothing in it", {}],
    ["a secret", itself({ client_secret: "x" })],
    ["keys", itself({ jwks: {} })],
    ["an address of keys", itself({ jwks_uri: home })],
    ["a method", itself({ token_endpoint_auth_method: "client_secret_basic" })],
    ["another grant", itself({ grant_types: ["authorization_code", "implicit"] })],
    ["no code", itself({ grant_types: ["refresh_token"] })],
    ["no grants", itself({ grant_types: [] })],
    ["another answer", itself({ response_types: ["token"] })],
    ["two answers", itself({ response_types: ["code", "token"] })],
    ["no list to go back to", itself({ redirect_uris: home })],
    ["nowhere to go back to", itself({ redirect_uris: [" ", 5] })],
    ["too many places", itself({ redirect_uris: Array.from({ length: 11 }, (_, n) => `${home}/${n}`) })],
    ["a long place", itself({ redirect_uris: [long] })],
    ["a place without TLS", itself({ redirect_uris: ["http://register.example.test/"] })],
    ["a place of a program", itself({ redirect_uris: ["agent:/callback"] })],
    ["a place in a page", itself({ redirect_uris: [`${home}#a`] })],
    ["a scope nobody knows", itself({ scope: "catalog:read all" })],
    ["a long name", itself({ client_name: "n".repeat(121) })],
    ["an empty profile", itself({ platform_profile_url: "" })],
    ["an empty address", itself({ client_uri: null })],
    ["a long profile", itself({ platform_profile_url: long })],
    ["another scheme", itself({ platform_profile_url: home, client_uri: "ftp://register.example.test/" })],
    ["an address of orders without TLS", itself({ webhook_callback_url: "http://register.example.test/" })],
    ["an address of orders inside", itself({ webhook: { url: "https://10.0.0.1/" } })],
  ] as const)
    await compare.same(`a client with ${name}`, 400, at(bench, "/register", "nobody", json(body)));
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "application/JSON"])
    await compare.same(
      `a client as ${type}`,
      400,
      at(bench, "/register", "nobody", { ...json(itself()), headers: { "content-type": type } }),
    );
  const after = await rows(
    bench,
    "the clients at last",
    clients_,
    "client_name NULLS LAST, created_at",
    " - 'webhook_signing_secret'",
  );
  compare.note("a refused client", after === count ? null : "was stored");
}

const wish = (more: Readonly<Record<string, string | null>> = {}) => {
  const fields = {
    response_type: "code",
    client_id: asking.plain,
    redirect_uri: callback,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...more,
  };
  return `/authorize?${new URLSearchParams(Object.entries(fields).filter((one): one is [string, string] => one[1] !== null))}`;
};
const token = /consent_token=(ucp_consent_[0-9a-f]{36})$/u;
const code = /([?&]code=)(ucp_code_[0-9a-f]{36})$/u;
/** Where an answer sends to, but for what that side alone made. */
const place = (to: string) => to.replace(token, "TOKEN").replace(code, "$1CODE");

/** Asks for a consent as this caller, and gives the token each side made for it. */
async function asked(bench: Bench, name: string, path = wish(), caller: CallerName = "owner") {
  const answers = await bench.compare.same(name, 302, at(bench, path, caller), { place });
  const made = each((side) => token.exec(answers[side].headers.location ?? "")?.[1] ?? "");
  bench.compare.note(name, made.typescript && made.native ? null : "has no token");
  twin(bench, made);
  return made;
}

export async function wishes(bench: Bench) {
  const { compare, databases } = bench;
  for (const [name, more] of [
    ["no kind", { response_type: null }],
    ["another kind", { response_type: "token" }],
    ["no client", { client_id: " " }],
    ["a client nobody knows", { client_id: "ocl_none" }],
    ["a client with a secret", { client_id: asking.secretive }],
    ["a document without TLS", { client_id: "http://agent.example.test/agent.json" }],
    ["a document on this machine", { client_id: "https://127.0.0.1:1/agent.json" }],
    ["a document inside", { client_id: "https://10.0.0.1/agent.json" }],
    ["a document nobody has", { client_id: "https://agent.invalid/agent.json" }],
    ["a client that takes no codes", { client_id: asking.renewing }],
    ["no way back", { redirect_uri: null }],
    ["a way back without TLS", { redirect_uri: "http://agent.example.test/callback" }],
    ["a way back it does not have", { redirect_uri: `${callback}/` }],
    ["no challenge", { code_challenge: null }],
    ["a short challenge", { code_challenge: "a".repeat(42) }],
    ["a challenge of other letters", { code_challenge: `${"a".repeat(43)}+` }],
    ["a plain challenge", { code_challenge_method: "plain" }],
    ["a scope nobody knows", { scope: "catalog:read all" }],
    ["a scope it does not have", { scope: "payouts:read" }],
  ] as const)
    for (const caller of ["owner", "nobody"] as const)
      await compare.same(`${name}, by ${caller}`, 400, at(bench, wish(more), caller));

  for (const caller of Object.keys(bench.fixture.callers) as CallerName[])
    await compare.same(`a wish by ${caller}`, 302, at(bench, wish({ state: "a b&c=\u00e9'" }), caller), {
      place: (to) => {
        const made = token.exec(to)?.[1];
        if (made) minted.push(made);
        return place(to);
      },
    });
  // The way it usually is: a page of the platform sends the browser here.
  const sent = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  for (const caller of ["owner", "nobody"] as const) {
    const plain = at(bench, wish(), caller);
    const ask = { ...plain, headers: { ...plain.headers, ...sent } };
    await compare.same(`a wish from the platform's page, by ${caller}`, 302, ask, { place });
  }
  await everywhere(bench, `DELETE FROM ${consents_}`);
  await compare.same("a wish and more", 302, at(bench, `${wish()}&a=%zz&a='&&b`, "nobody"));

  await asked(bench, "a plain wish");
  await asked(bench, "a wish with a state", wish({ state: "  s&t=\u00e9 " }));
  await asked(bench, "a wish with an empty state", wish({ state: " " }));
  await asked(bench, "a wish for scopes", wish({ scope: "offers:read catalog:read offers:read" }));
  await asked(bench, "a wish between spaces", wish({ client_id: ` ${asking.plain} `, redirect_uri: ` ${callback}\n` }));
  await asked(bench, "a wish asked twice", `${wish({ state: "first" })}&state=second&client_id=none`);
  await asked(bench, "a wish to this machine", wish({ redirect_uri: "http://localhost:3000/back" }));
  await asked(bench, "a wish of a viewer", wish(), "viewer");
  for (const [index, side] of sides.entries()) {
    const { rows: held } = await databases
      .on(side, "auth")
      .query<{ count: number }>(`SELECT count(*)::int AS count FROM ${consents_}`);
    compare.note("the consents that were asked for", held[0]!.count === 8 ? null : `${index}: ${held[0]!.count}`);
  }
  await rows(bench, "the consents that were asked for", consents_, "expires_at");
}

const ask =
  (made: Readonly<Record<Side, string>>) =>
  (bench: Bench, caller: CallerName = "owner") => {
    const one = at(bench, "/consent", caller);
    return (side: Side): Ask => ({ ...one, path: `${one.path}?consent_token=${made[side]}` });
  };
const from = (more: Readonly<Record<string, string>> = {}) => ({ origin: site, ...more });
const decide =
  (made: Readonly<Record<Side, string>>, decision: string) =>
  (bench: Bench, caller: CallerName = "owner", more: Readonly<Record<string, string>> = from()) => {
    const one = at(bench, "/authorize", caller);
    return (side: Side): Ask => {
      const sent = form({ decision, consent_token: made[side] });
      return { ...one, ...sent, headers: { ...one.headers, ...sent.headers, ...more } };
    };
  };

export async function consents(bench: Bench) {
  const { compare } = bench;
  const made = await asked(bench, "a wish to be shown", wish({ state: "s t", scope: "offers:read" }));
  await compare.same("the consent", 200, ask(made)(bench));
  await compare.same("the consent, again", 200, ask(made)(bench));
  await compare.same("the consent, by its head", 200, (side) => ({ ...ask(made)(bench)(side), method: "HEAD" }));
  for (const caller of ["owner by bearer", "manager", "stranger"] as const)
    await compare.same(`the consent, by ${caller}`, caller === "owner by bearer" ? 200 : 400, ask(made)(bench, caller));
  for (const caller of ["nobody", "agent", "checkout guest", "expired session"] as const)
    await compare.same(`the consent, by ${caller}`, 401, ask(made)(bench, caller));
  for (const query of ["", "?consent_token=", "?consent_token=none", "?consent_token=%00"])
    await compare.same(`a consent of ${query}`, 400, at(bench, `/consent${query}`, "owner"));
  const nameless = await asked(bench, "a wish of a client without a name", wish({ client_id: asking.nameless }));
  await compare.same("the consent for a client without a name", 200, ask(nameless)(bench));

  // The client is looked at once more.
  const change = (sql: string) => everywhere(bench, `UPDATE ${clients_} SET ${sql} WHERE client_id = $1`, asking.plain);
  for (const [name, sql, back] of [
    [
      "fewer scopes",
      `scopes = '["catalog:read"]'`,
      `scopes = '["catalog:read","offers:read","dev.ucp.shopping.order:read"]'`,
    ],
    ["no codes", `grant_types = '["refresh_token"]'`, `grant_types = '["authorization_code","refresh_token"]'`],
    ["a secret", "token_endpoint_auth_method = 'client_secret_basic'", "token_endpoint_auth_method = 'none'"],
  ] as const) {
    await change(sql);
    await compare.same(`the consent for a client with ${name}`, 400, ask(made)(bench));
    await compare.same(`a yes to a client with ${name}`, 400, decide(made, "approve")(bench));
    await change(back);
  }
  await compare.same("the consent, at last", 200, ask(made)(bench));
  await everywhere(bench, `UPDATE ${consents_} SET expires_at = now() - interval '1 second' WHERE state = 's t'`);
  await compare.same("a consent that is over", 400, ask(made)(bench));
  await compare.same("a yes that is late", 400, decide(made, "approve")(bench));
}

/** Until ends are recorded a platform gets its tokens from the TypeScript API, whoever made the code. */
const exchange = (given: Readonly<Record<Side, string>>, more: Readonly<Record<string, string>> = {}) => {
  const fields = { client_id: asking.plain, redirect_uri: callback, code_verifier: verifier, ...more };
  return (bench: Bench) => {
    const one = at(bench, "/token", "nobody");
    return (side: Side): Ask => {
      const sent = form({ grant_type: "authorization_code", code: given[side], ...fields });
      return { ...one, ...sent, headers: { ...one.headers, ...sent.headers } };
    };
  };
};
type Tokens = Readonly<{ access_token: string; refresh_token: string; expires_in: number }>;
export const masked = ({ text }: Answer) =>
  readable(text)
    .replace(/ucp_[ar]t_[0-9a-f]{36}/gu, "TOKEN")
    .replace(/"expires_in":"number \d+"/u, "ENDS");
export function given(bench: Bench, answers: Answers) {
  const tokens = each((side) => answers[side].json<Tokens>());
  for (const kind of ["access_token", "refresh_token"] as const)
    twin(
      bench,
      each((side) => tokens[side][kind]),
    );
  const [one, other] = [tokens.typescript.expires_in, tokens.native.expires_in];
  bench.compare.note("how long a token lasts", Math.abs(one - other) <= 1 ? null : `${one} is ${other}`);
  return each((side) => tokens[side].refresh_token);
}

export async function decisions(bench: Bench) {
  const { compare, databases, fixture } = bench;
  const made = await asked(bench, "a wish that is granted", wish({ state: "x y", scope: "catalog:read offers:read" }));
  await compare.same("a yes from nowhere", 403, decide(made, "approve")(bench, "owner", {}));
  // The native host turns these away before any route sees them, in words of its own.
  for (const [name, more] of [
    ["another site", { origin: "https://elsewhere.example.test" }],
    ["another site's page", from({ "sec-fetch-site": "cross-site" })],
  ] as const)
    for (const side of sides) {
      const answer = await compare.alone(
        `a yes from ${name}`,
        side,
        decide(made, "approve")(bench, "owner", more)(side),
      );
      compare.note(`a yes from ${name}, ${side}`, answer.status === 403 ? null : `is ${answer.status}`);
    }
  for (const caller of ["nobody", "agent"] as const)
    await compare.same(`a yes by ${caller}`, 401, decide(made, "approve")(bench, caller));
  await compare.same("a yes by another", 400, decide(made, "approve")(bench, "manager"));
  await compare.same("neither yes nor no", 400, decide(made, "perhaps")(bench));
  await compare.same(
    "a yes to nothing",
    400,
    at(bench, "/authorize", "owner", { ...form({ decision: "approve" }), headers: { ...form({}).headers, ...from() } }),
  );
  await compare.same("a yes in no JSON", 400, at(bench, "/authorize", "owner", { ...json("{"), headers: from() }));

  const decided = async (name: string, to: Readonly<Record<Side, string>>, how = decide(to, "approve")(bench)) => {
    const answers = await compare.same(name, 302, how, { place });
    const codes = each((side) => code.exec(answers[side].headers.location ?? "")?.[2] ?? "");
    compare.note(name, codes.typescript && codes.native ? null : "has no code");
    twin(bench, codes);
    return codes;
  };
  const first = await decided("a yes", made);
  await compare.same("a second yes", 400, decide(made, "approve")(bench));
  await compare.same("a no after a yes", 400, decide(made, "deny")(bench));
  await compare.same("a consent that was given", 400, ask(made)(bench));

  const inJson = await asked(
    bench,
    "a wish that is granted in JSON",
    wish({ redirect_uri: `${callback}?state=1&code=2&a=%20b` }),
  );
  await decided("a yes in JSON", inJson, (side) =>
    at(bench, "/authorize", "owner", {
      ...json({ decision: " approve ", consent_token: ` ${inJson[side]} ` }),
      headers: from({ "sec-fetch-site": "same-origin" }),
    }),
  );
  const no = await asked(
    bench,
    "a wish that is not",
    wish({ redirect_uri: `${callback}?state=1&code=2&a=%20b`, state: "n" }),
  );
  await compare.same("a no", 302, decide(no, "deny")(bench));
  await compare.same("a yes after a no", 400, decide(no, "approve")(bench));

  // Of two at once, one decides.
  const both = await asked(bench, "a wish that is granted twice at once", wish({ state: "race" }));
  for (const side of sides) {
    const doors = ["front", "back", "front", "back"] as const;
    const answers = await Promise.all(
      doors.map((door) => compare.alone("a yes at once", side, decide(both, "approve")(bench)(side), door)),
    );
    const ended = answers.map(({ status }) => status).sort();
    compare.note(`a yes at once, ${side}`, String(ended) === "302,400,400,400" ? null : `is ${ended}`);
    for (const { headers } of answers) minted.push(code.exec(headers.location ?? "")?.[2] ?? "none given");
  }

  // Whoever proved who they are since then has to sign in again, and the code is good for nothing.
  const proven = await asked(bench, "a wish before a proof", wish({ state: "proof" }));
  const proof =
    "INSERT INTO auth_first_contact_proofs (user_id, proven_at, ended_earlier) VALUES ($1, now() + $2::interval, $3)";
  for (const [name, when, ended, status] of [
    ["later", "1 hour", true, 401],
    ["earlier", "-1 day", true, 302],
    ["that ended nothing", "1 hour", false, 302],
  ] as const) {
    await everywhere(bench, proof, id("usr", 1), when, ended);
    const one = name === "later" ? proven : await asked(bench, `a wish before a proof ${name}`, wish({ state: name }));
    if (status === 401) await compare.same(`a yes before a proof ${name}`, 401, decide(one, "approve")(bench));
    else await decided(`a yes before a proof ${name}`, one);
    await everywhere(bench, "DELETE FROM auth_first_contact_proofs WHERE user_id = $1", id("usr", 1));
  }
  // Codes nobody was told of have no twin.
  await everywhere(bench, `DELETE FROM ${codes_} WHERE state IN ('race', 'proof')`);
  await rows(bench, "the codes", codes_, "created_at");
  await rows(bench, "the consents", consents_, "expires_at");

  await compare.same("a code with another verifier", 400, exchange(first, { code_verifier: challenge })(bench), {
    relayed: true,
  });
  // A code that is tried for another client stays good.
  await compare.same("a code for another client", 400, exchange(first, { client_id: asking.nameless })(bench), {
    relayed: true,
  });
  const answers = await compare.same("a code", 200, exchange(first)(bench), { relayed: true, told: masked });
  const renewable = given(bench, answers);
  const again = await compare.same("what came of the code, renewed", 200, renew(renewable)(bench), { told: masked });
  given(bench, again);
  await compare.same("the code, again", 400, exchange(first)(bench), { relayed: true });

  // An operator's agent may operate the platform for a week.
  await compare.same("a wish to operate by an owner", 400, at(bench, wish({ scope: "operations:read" }), "owner"));
  await compare.same("a wish to operate by nobody", 302, at(bench, wish({ scope: "operations:read" }), "nobody"));
  const member = 9;
  const isOperator = (eventType: string, payload: object) =>
    Promise.all(
      sides.map((side) =>
        createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
          streamId: `identity.membership-${id("mbr", member)}`,
          expectedVersion: "any",
          context: {
            tenantId: "tnt_identity",
            audit: { performedByUserId: id("usr", member), forAccountId: accounts.platform },
          } as never,
          events: [{ eventType: `identity.membership.${eventType}`, payload: payload as never }],
        }),
      ),
    );
  const admin = "platform admin";
  await compare.same("a wish to operate without a history", 400, at(bench, wish({ scope: "operations:read" }), admin));
  await isOperator("granted", {
    membershipId: id("mbr", member),
    userId: id("usr", member),
    accountId: accounts.platform,
    roleKey: "platform-admin",
  });
  const operating = await asked(bench, "a wish to operate", wish({ scope: "operations:write catalog:read" }), admin);
  await compare.same("the consent to operate", 200, ask(operating)(bench, admin));
  await decided("a yes to operate", operating, decide(operating, "approve")(bench, admin));
  const refused = await asked(bench, "a wish to operate, once more", wish({ scope: "operations:read" }), admin);
  await isOperator("revoked", {});
  await compare.same("the consent of one who operates no more", 400, ask(refused)(bench, admin));
  await compare.same("a yes of one who operates no more", 400, decide(refused, "approve")(bench, admin));
  compare.note("the callers", fixture.callers[admin].may?.length ? null : "have no operator");
}

export const renew =
  (old: Readonly<Record<Side, string>> | string, more: Readonly<Record<string, string>> = {}) =>
  (bench: Bench) => {
    const one = at(bench, "/token", "nobody");
    return (side: Side): Ask => {
      const sent = form({
        grant_type: "refresh_token",
        refresh_token: typeof old === "string" ? old : old[side],
        ...more,
      });
      return { ...one, ...sent, headers: { ...one.headers, ...sent.headers } };
    };
  };

export async function renewals(bench: Bench) {
  const { compare, databases } = bench;
  const good = async (name: string, how: ReturnType<ReturnType<typeof renew>>) =>
    given(bench, await compare.same(name, 200, how, { told: masked }));
  const least = ["plain", "limited", "relied"] as const satisfies readonly Renewed[];
  const stored = (name: string) =>
    compare.rows(
      name,
      (side) => databases.on(side, "identity"),
      `SELECT (to_jsonb(g) - 'created_at')::text AS row FROM ${grants_} g
        WHERE authorization_id IN (${least.map((one) => `'${renewed[one]}'`).join(", ")}) ORDER BY authorization_id`,
    );

  for (const body of ["", "{", "null", "[]", {}, { grant_type: "password" }, { grant_type: 5 }])
    await compare.same(`a token for ${JSON.stringify(body)}`, 400, at(bench, "/token", "nobody", json(body)));
  for (const body of [{ grant_type: "refresh_token" }, { grant_type: "refresh_token", refresh_token: " " }])
    await compare.same(`a token for ${JSON.stringify(body)}`, 400, at(bench, "/token", "nobody", json(body)));
  for (const name of ["late", "ended"] as const)
    await compare.same(`a token for one that is ${name}`, 400, renew(renewing[name])(bench));
  await compare.same("a token for one nobody has", 400, renew("none")(bench));
  for (const body of [{ grant_type: "authorization_code" }, { grant_type: " authorization_code ", code: "none" }])
    await compare.same(`a code of ${JSON.stringify(body)}`, 400, at(bench, "/token", "nobody", json(body)), {
      relayed: true,
    });

  const second = await good("a renewal", renew(renewing.plain)(bench));
  await compare.same("a renewal with the token before", 400, renew(renewing.plain)(bench));
  const third = await good("a renewal of that", renew(second, { more: "x" })(bench));
  await good("a renewal in JSON, by an owner", (side) =>
    at(bench, "/token", "owner", json({ grant_type: " refresh_token ", refresh_token: ` ${third[side]} ` })),
  );
  await good("a renewal of a grant that ends soon", renew(renewing.limited)(bench));
  await compare.same("a renewal of a grant without scopes", 400, renew(renewing.scopeless)(bench));
  await stored("the grants, renewed");

  // Marketplace is asked to stop first, and nothing is renewed while it cannot be.
  await relied(bench, `delegation/${renewed.relied}`);
  await without(bench, "event_configuration_guard_history", async () => {
    for (const door of ["front", "back"] as const)
      await compare.same(`a renewal Marketplace cannot confirm, ${door}`, 409, renew(renewing.relied)(bench), { door });
  });
  const after = await good("a renewal Marketplace confirms", renew(renewing.relied)(bench));
  await good("a renewal of that one", renew(after)(bench));
  await stored("the grants after Marketplace was asked");

  // Of several with one token, one renews.
  for (const side of sides) {
    const doors = ["front", "back", "front", "back"] as const;
    const answers = await Promise.all(
      doors.map((door) => compare.alone("a renewal at once", side, renew(renewing.raced)(bench)(side), door)),
    );
    const ended = answers.map(({ status }) => status).sort();
    compare.note(`a renewal at once, ${side}`, String(ended) === "200,400,400,400" ? null : `is ${ended}`);
    const tokens = answers.find(({ status }) => status === 200)?.json<Tokens>();
    if (tokens) minted.push(tokens.access_token, tokens.refresh_token);
  }

  const renewing_ = {
    table: grants_,
    on: `BEFORE UPDATE ON ${grants_}`,
    when: "NEW.refresh_token_hash IS DISTINCT FROM OLD.refresh_token_hash",
  };
  const struck = renew(renewing.struck)(bench)("native");
  await strike(bench, "identity", "a renewal that is not stored", struck, renewing_, false);
  const committing: Caught = {
    ...renewing_,
    kind: "CONSTRAINT",
    on: `AFTER UPDATE ON ${grants_} DEFERRABLE INITIALLY DEFERRED`,
  };
  await strike(bench, "identity", "a renewal that is stored", struck, committing, true);
  const lost = await compare.alone("a renewal", "typescript", struck, "front", 200);
  const { access_token, refresh_token } = lost.json<Tokens>();
  minted.push(access_token, refresh_token);
  await compare.same("a renewal whose answer was lost, again", 400, renew(renewing.struck)(bench));
}

/** Both hosts count in one place. The spec sets how many there may be of an address. */
export async function limits(bench: Bench) {
  const { compare } = bench;
  const plain = { redirect_uri: null };
  for (const [name, path, more, status] of [
    ["a registration", "/register", json("{"), 400],
    ["a wish", wish(plain), {}, 400],
    ["a token", "/token", json("{"), 400],
  ] as const) {
    const of = (address: string): Ask =>
      at(bench, path, "nobody", { ...more, headers: { "x-forwarded-for": address } });
    for (const [n, door] of (["front", "back", "front"] as const).entries())
      await compare.same(`${name}, ${n}`, status, of(`limited ${name}`), { door });
    for (const door of ["front", "back"] as const)
      await compare.same(`${name} too many, ${door}`, 429, of(`limited ${name}, another`), { door });
    await compare.same(`${name} from elsewhere`, status, of(`other ${name}`));
  }
  // Who has a code is counted with who renews, and once.
  const byCode = (address: string) =>
    at(bench, "/token", "nobody", {
      ...json({ grant_type: "authorization_code" }),
      headers: { "x-forwarded-for": address },
    });
  for (let n = 0; n < 3; n += 1) await compare.same(`a code, ${n}`, 400, byCode("limited codes"), { relayed: true });
  await compare.same("a code too many", 429, byCode("limited codes"), { relayed: true });
  await compare.same(
    "a renewal after the codes",
    429,
    at(bench, "/token", "nobody", { ...json("{"), headers: { "x-forwarded-for": "limited codes" } }),
  );
  // A decision is counted with the wishes, before anything is read of it.
  await compare.same(
    "a decision too many",
    429,
    at(bench, "/authorize", "nobody", {
      ...form({}),
      headers: { ...form({}).headers, "x-forwarded-for": "limited a wish" },
    }),
  );
  for (let n = 0; n < 30; n += 1)
    await compare.same(`a consent of a viewer, ${n}`, 400, at(bench, "/consent", "viewer"));
  await compare.same("a consent too many", 429, at(bench, "/consent", "viewer"));
  await compare.same("a consent of another", 400, at(bench, "/consent", "manager"));
}
