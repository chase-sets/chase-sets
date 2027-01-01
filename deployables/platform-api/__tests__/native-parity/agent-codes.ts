import { randomBytes } from "node:crypto";
import { minted } from "./agent-authorizations";
import { asking, callback } from "./agent-authorizations-subject";
import { at, challenge, form, given, hashed, json, masked, renew, verifier } from "./agent-oauth";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { strike, type Caught } from "./collections-failures";
import type { Answer, Ask } from "./compare";
import { sides } from "./databases";

const codes_ = "identity_ucp_oauth_authorization_codes";
const grants_ = "identity_linked_platform_authorizations";
const soon = () => new Date(Date.now() + 5 * 60_000).toISOString();

/** A code both sides have, as a decision leaves it. */
async function made({ databases }: Bench, own: Readonly<Record<string, unknown>> = {}) {
  const code = `ucp_code_${randomBytes(18).toString("hex")}`;
  minted.push(code);
  for (const side of sides)
    await insert(databases.on(side, "auth"), codes_, {
      code_id: `code-${minted.length}`,
      code_hash: hashed(code),
      client_id: asking.plain,
      platform_profile_url: "https://agent.example.test/profile",
      redirect_uri: callback,
      user_id: id("usr", 1),
      account_id: accounts.owner,
      scopes: ["offers:read", "catalog:read"],
      state: null,
      code_challenge: challenge,
      code_challenge_method: "S256",
      expires_at: soon(),
      ...own,
    });
  return code;
}

/** What is sent for a code. A field that is null is left out. */
const sent = (code: string, more: Readonly<Record<string, string | null>> = {}) => {
  const all = {
    grant_type: "authorization_code",
    code,
    client_id: asking.plain,
    redirect_uri: callback,
    code_verifier: verifier,
    ...more,
  };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== null)) as Record<string, string>;
};
const exchange = (bench: Bench, code: string, more: Readonly<Record<string, string | null>> = {}) =>
  at(bench, "/token", "nobody", form(sent(code, more)));

/** Once ends are recorded either host gives tokens for a code. */
export async function codes(bench: Bench) {
  const { compare, databases } = bench;
  const good = async (name: string, ask: Ask, door: "front" | "back" = "front") =>
    given(bench, await compare.same(name, 200, ask, { door, told: masked }));

  const plain = await made(bench);
  for (const [name, more] of [
    ["no code", { code: null }],
    ["an empty code", { code: " " }],
    ["no verifier", { code_verifier: null }],
    ["an empty verifier", { code_verifier: "" }],
    ["another code", { code: "none" }],
    ["another verifier", { code_verifier: challenge }],
    ["another client", { client_id: asking.nameless }],
    ["another address", { redirect_uri: `${callback}/` }],
  ] as const)
    await compare.same(`tokens for ${name}`, 400, exchange(bench, plain, more));
  await compare.same(
    "tokens for a code as a number",
    400,
    at(bench, "/token", "nobody", json({ ...sent(plain), code: 5 })),
  );
  await compare.same("an address with a zero in it", 500, exchange(bench, plain, { redirect_uri: "a\u0000b" }));
  const first = await good("tokens for a code", exchange(bench, plain));
  for (const door of ["front", "back"] as const)
    await compare.same(`the code again, ${door}`, 400, exchange(bench, plain), { door });
  given(bench, await compare.same("those tokens, renewed", 200, renew(first)(bench), { told: masked }));

  await good("tokens behind", exchange(bench, await made(bench)), "back");
  await good("tokens for one who says no client", exchange(bench, await made(bench), { client_id: null }));
  await good("tokens for one who says no address", exchange(bench, await made(bench), { redirect_uri: null }));
  await good("tokens for empty ones", exchange(bench, await made(bench), { redirect_uri: " ", client_id: "" }));
  const spaced = Object.fromEntries(Object.entries(sent(await made(bench))).map(([key, value]) => [key, ` ${value} `]));
  await good("tokens for JSON", at(bench, "/token", "owner", json(spaced)));

  for (const [name, own] of [
    ["that is over", { expires_at: new Date(Date.now() - 1_000).toISOString() }],
    ["that was used", { consumed_at: new Date().toISOString() }],
    ["of another method", { code_challenge_method: "plain", code_challenge: verifier }],
  ] as const)
    await compare.same(`tokens for a code ${name}`, 400, exchange(bench, await made(bench, own)));
  for (const [name, scopes] of [
    ["in another order", ["offers:read", "catalog:read", "offers:read", "account:read"]],
    ["nobody knows", ["orders:unknown", 7, "catalog:read"]],
    ["of none", []],
    ["in no list", { "catalog:read": true }],
    ["to operate", ["operations:write", "catalog:read"]],
  ] as const)
    await good(`tokens for scopes ${name}`, exchange(bench, await made(bench, { scopes })));

  // Of several with one code, one gets tokens.
  const raced = await made(bench);
  const winners = await Promise.all(
    sides.map(async (side) => {
      const doors = ["front", "back", "front", "back"] as const;
      const answers = await Promise.all(
        doors.map((door) => compare.alone("tokens at once", side, exchange(bench, raced), door)),
      );
      const ended = answers.map(({ status }) => status).sort();
      compare.note(`tokens at once, ${side}`, String(ended) === "200,400,400,400" ? null : `is ${ended}`);
      return answers.find(({ status }) => status === 200);
    }),
  );
  const [typescript, native] = winners;
  if (typescript && native) given(bench, { typescript, native });

  const granted = "authorization_id LIKE 'lpa%'";
  const grants = await compare.rows(
    "the grants of codes",
    (side) => databases.on(side, "identity"),
    `SELECT (to_jsonb(g) - 'created_at')::text AS row FROM ${grants_} g WHERE ${granted} ORDER BY granted_at`,
  );
  compare.note("the grants of codes", grants > 10 ? null : `are ${grants}`);
  await compare.rows(
    "the codes",
    (side) => databases.on(side, "auth"),
    `SELECT to_jsonb(c)::text AS row FROM ${codes_} c WHERE code_id LIKE 'code-%' ORDER BY code_id`,
  );
}

/** A proof that comes while a code is used ends the grant before anybody has its tokens. */
export async function proofs(bench: Bench) {
  const { compare, databases } = bench;
  const user = id("usr", 1);
  const everywhere = async (sql: string, ...values: unknown[]) => {
    for (const side of sides) await databases.on(side, "auth").query(sql, values);
  };
  for (const [name, when, ended, status] of [
    ["after", "1 hour", true, 400],
    ["before", "-1 day", true, 200],
    ["that ended nothing", "1 hour", false, 200],
  ] as const) {
    const insert_ =
      "INSERT INTO auth_first_contact_proofs (user_id, proven_at, ended_earlier) VALUES ($1, now() + $2::interval, $3)";
    await everywhere(insert_, user, when, ended);
    const ask = exchange(bench, await made(bench));
    const answers = await compare.same(`tokens with a proof ${name}`, status, ask, { told: masked });
    if (status === 200) given(bench, answers);
    await everywhere("DELETE FROM auth_first_contact_proofs WHERE user_id = $1", user);
    // Nobody was told of the tokens, so their hashes have no twin.
    await compare.rows(
      `the grant with a proof ${name}`,
      (side) => databases.on(side, "identity"),
      `SELECT concat_ws(' ', g.authorization_id, status, revocation_reason, revoked_at, (
            SELECT string_agg(event_type || ' ' || performed_by_user_id, ', ' ORDER BY global_position)
            FROM event_store_events WHERE payload->>'grantId' = g.authorization_id)) AS row
          FROM ${grants_} g WHERE authorization_id LIKE 'lpa%' ORDER BY granted_at DESC LIMIT 1`,
    );
  }
  const { rows } = await databases.on("native", "identity").query<{
    ended: string;
  }>(`SELECT count(*) AS ended FROM ${grants_} WHERE authorization_id LIKE 'lpa%' AND status = 'revoked'`);
  compare.note("grants a proof ended", Number(rows[0]!.ended) === 1 ? null : `are ${rows[0]!.ended}`);
}

/** The host dies as it uses a code and as it makes the grant. A code that was used is good for nothing. */
export async function codesLost(bench: Bench) {
  const { compare, databases } = bench;
  const native = (name: string, ask: Ask, status: number) => compare.alone(name, "native", ask, "front", status);
  const using = { table: codes_, how: "UPDATE", when: "NEW.consumed_at IS NOT NULL" };
  const making = { table: grants_, how: "INSERT", when: "true" };
  for (const [name, context, { table, how, when }, isStored, status] of [
    ["a code that is not used", "auth", using, false, 200],
    ["a code that is used", "auth", using, true, 400],
    ["a grant that is not stored", "identity", making, false, 400],
    ["a grant that is stored", "identity", making, true, 400],
  ] as const) {
    const code = await made(bench);
    const write: Caught = isStored
      ? { table, kind: "CONSTRAINT", on: `AFTER ${how} ON ${table} DEFERRABLE INITIALLY DEFERRED`, when }
      : { table, on: `BEFORE ${how} ON ${table}`, when };
    await strike(bench, context, name, exchange(bench, code), write, isStored);
    const answer: Answer = await native(`${name}, again`, exchange(bench, code), status);
    if (answer.status === 200) {
      const { access_token, refresh_token } = answer.json<{ access_token: string; refresh_token: string }>();
      minted.push(access_token, refresh_token);
    }
  }
  // The other side was not asked, so what is left of these is compared no more.
  for (const side of sides)
    await databases.on(side, "identity").query(`DELETE FROM ${grants_} WHERE authorization_id LIKE 'lpa%'`);
  // Whoever has a code is counted with who renews.
  const from = { "x-forwarded-for": "limited later codes" };
  const none = at(bench, "/token", "nobody", { ...json({ grant_type: "authorization_code" }), headers: from });
  for (const door of ["front", "back", "front"] as const)
    await compare.same(`a code by one address, ${door}`, 400, none, { door });
  for (const door of ["front", "back"] as const)
    await compare.same(`a code too many by one address, ${door}`, 429, none, { door });
}
