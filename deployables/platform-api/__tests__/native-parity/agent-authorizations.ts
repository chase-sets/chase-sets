import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createAgentGrantRevocations,
  type RevocationActivationProof,
  type RevocationBinding,
} from "@chase-sets/identity/server";
import { address, client, grant, secret, token } from "./agent-authorizations-subject";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { holding, strike, trap, until, type Caught } from "./collections-failures";
import { readable, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";

const own = "/ucp/oauth";
const mandates_ = "platform_agent_grant_spending_mandates";
const grants_ = "identity_linked_platform_authorizations";
const clients_ = "identity_ucp_oauth_clients";
/** Tokens and secrets that were made as the spec ran. */
export const minted: string[] = [];

const at = ({ fixture }: Bench, path: string, caller: CallerName = "owner", more: Omit<Ask, "path"> = {}): Ask => ({
  ...more,
  path: `${own}${path}`,
  headers: { ...fixture.callers[caller].headers, ...more.headers },
});
const of = (which: string, rest = "") => `/authorizations/${encodeURIComponent(which)}${rest}`;
const put = (body: unknown): Omit<Ask, "path"> => ({ method: "PUT", body });
const mandate = (more: object = {}) => ({
  max_per_order_cents: 100,
  daily_cap_cents: 200,
  monthly_cap_cents: 300,
  human_present_required: true,
  allowed_rails: ["stored-pm"],
  ...more,
});

/** Neither an agent nor a guest is signed in, whatever else they may do. */
const isPerson = ({ fixture }: Bench, name: CallerName) =>
  fixture.callers[name].may !== null && !/agent|guest/u.test(name);

export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  for (const name of Object.keys(fixture.callers) as CallerName[]) {
    const may = isPerson(bench, name);
    await compare.same(`the grants, by ${name}`, may ? 200 : 401, at(bench, "/authorizations", name));
    await compare.same(
      `the head of them, by ${name}`,
      may ? 200 : 401,
      at(bench, "/authorizations", name, { method: "HEAD" }),
    );
    for (const rest of ["", "/activity", "/webhook", "/webhook-deliveries", `/revocation/${id("evt", 1)}`])
      await compare.same(`one there is not${rest}, by ${name}`, may ? 404 : 401, at(bench, of("none", rest), name));
    for (const rest of ["/mandate", "/webhook"])
      // Who is refused is refused whatever they send.
      await compare.same(
        `the change of one there is not${rest}, by ${name}`,
        may ? 404 : 401,
        at(bench, of("none", rest), name, put("no object")),
      );
    await compare.same(`a token by ${name}`, 200, at(bench, "/introspect", name, { method: "POST", body: {} }));
  }
}

/** A grant is its account's, whoever of the account gave it. */
export async function owners(bench: Bench) {
  const { compare } = bench;
  for (const name of ["owner", "viewer", "stranger"] as const)
    for (const [which, one] of Object.entries(grant)) {
      const status = (which === "foreign") === (name === "stranger") ? 200 : 404;
      for (const rest of ["", "/activity", "/webhook", "/webhook-deliveries"]) {
        // The client of these is not registered, and nothing was sent to it.
        const isGone = rest === "/webhook" && which === "ended";
        await compare.same(`${which}${rest}, by ${name}`, isGone ? 404 : status, at(bench, of(one, rest), name));
      }
    }
  const { native } = await compare.same("every grant", 200, at(bench, "/authorizations"));
  const { authorizations } = native.json<{ authorizations: readonly { id: string }[] }>();
  const mine = authorizations.map((one) => one.id).filter((one) => (Object.values(grant) as string[]).includes(one));
  compare.note("the order of them", mine.length === 6 && mine[0] === grant.ended ? null : `is ${mine}`);
  for (const [name, path] of [
    ["a grant in small letters", of(grant.whole.toLowerCase())],
    ["a grant and more", of(`${grant.whole} `)],
    ["a grant in capitals of the address", `/authorizations/%${"u".charCodeAt(0).toString(16)}${grant.whole.slice(1)}`],
  ] as const)
    await compare.same(name, name.endsWith("address") ? 200 : 404, at(bench, path), {
      relayed: name.endsWith("address"),
    });
  await compare.same("a grant no text can name", 404, at(bench, "/authorizations/%00"), { relayed: true });
}

export async function activity(bench: Bench) {
  const { compare } = bench;
  for (const query of [
    "",
    "?limit=1",
    "?limit=0",
    "?limit=-3",
    "?limit=",
    "?limit=x",
    "?limit=7.9",
    "?limit=+4",
    "?limit=%204x",
    "?limit=0x10",
    "?limit=1e2",
    "?limit=9999",
    "?limit=3&limit=5",
    "?limit=99999999999999999999999",
    "?limit=3&offset=2",
    "?offset=-1",
    "?offset=abc",
    "?limit=200&offset=100",
    "?limit=200&offset=250",
    "?offset=100000",
    "?offset=9007199254740993",
  ])
    await compare.same(`calls${query}`, 200, at(bench, of(grant.whole, `/activity${query}`)));
  await compare.same("calls past every row", 500, at(bench, of(grant.whole, "/activity?offset=99999999999999999999")));
  await compare.same("calls of another grant", 200, at(bench, of(grant.second, "/activity")));
  await compare.same("no calls", 200, at(bench, of(grant.odd, "/activity")));
}

const mandateRows = ({ compare, databases }: Bench, name: string) =>
  compare.rows(
    name,
    (side) => databases.on(side, "platform-operations"),
    `SELECT (to_jsonb(m) - 'updated_at' - 'created_at')::text AS row FROM ${mandates_} m ORDER BY grant_id`,
  );

export async function mandates(bench: Bench) {
  const { compare } = bench;
  const set = (which: string, body: unknown, more: Omit<Ask, "path"> = {}) =>
    at(bench, of(which, "/mandate"), "owner", { ...put(body), ...more });
  for (const [name, body] of [
    ["the first one", mandate()],
    ["another", mandate({ max_per_order_cents: 0, daily_cap_cents: null, monthly_cap_cents: 2_147_483_647 })],
    ["one without caps", { allowed_rails: ["handoff-only"] }],
    ["one with a rail twice", mandate({ allowed_rails: ["stored-pm", "handoff-only", "stored-pm"] })],
    ["one that needs nobody", mandate({ human_present_required: false })],
    ["one that says so otherwise", mandate({ human_present_required: 0 })],
    ["one with more in it", mandate({ account_id: accounts.stranger, grant_id: grant.foreign })],
    ["a cap written otherwise", '{"max_per_order_cents":1.0,"daily_cap_cents":2e2,"allowed_rails":["stored-pm"]}'],
    ["a cap of less than nothing", '{"max_per_order_cents":-0,"allowed_rails":["stored-pm"]}'],
  ] as const) {
    await compare.same(`a mandate, ${name}`, 200, set(grant.leaving, body));
    await compare.same(`the grant with ${name}`, 200, at(bench, of(grant.leaving)));
    await mandateRows(bench, `mandates after ${name}`);
  }
  for (const [name, body] of [
    ["nothing", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["a text", '"text"'],
    ["nothing in it", {}],
    ["a cap below zero", mandate({ daily_cap_cents: -1 })],
    ["a cap in parts of a cent", mandate({ daily_cap_cents: 1.5 })],
    ["a cap as a text", mandate({ monthly_cap_cents: "1" })],
    ["a cap that is a truth", mandate({ max_per_order_cents: true })],
    ["no rails", mandate({ allowed_rails: undefined })],
    ["an empty list of rails", mandate({ allowed_rails: [] })],
    ["a rail there is not", mandate({ allowed_rails: ["stored-pm", "wire"] })],
    ["a rail in a text", mandate({ allowed_rails: "stored-pm" })],
    ["a rail that is none", mandate({ allowed_rails: [null] })],
  ] as const)
    await compare.same(`a mandate of ${name}`, 400, set(grant.leaving, body));
  for (const cap of [2_147_483_648, 1e21])
    await compare.same(
      `a mandate over what is kept, ${cap}`,
      500,
      set(grant.leaving, mandate({ daily_cap_cents: cap })),
    );
  await compare.same("a mandate of an ended grant", 409, set(grant.ended, mandate()));
  // What was sent is looked at first.
  await compare.same(
    "a mandate over what is kept, of an ended grant",
    409,
    set(grant.ended, mandate({ daily_cap_cents: 1e21 })),
  );
  await compare.same("no mandate of an ended grant", 400, set(grant.ended, {}));
  await compare.same("a mandate of another's grant", 404, set(grant.foreign, mandate()));
  await mandateRows(bench, "mandates after refusals");
  const many = [1, 2, 3, 4, 5, 6].map((cents) => mandate({ max_per_order_cents: cents }));
  await Promise.all(
    many.map((body) => compare.alone("mandates at once", "native", set(grant.odd, body), "front", 200)),
  );
  await compare.same("a mandate after many", 200, set(grant.odd, mandate()));
  await mandateRows(bench, "mandates after many");
}

/** Each side makes a secret of its own. What is told of it is its last four letters. */
const masked = ({ text }: Answer) =>
  readable(text)
    .replace(/"signing_secret":"whsec_[\w-]{43}"/u, '"signing_secret":"one that is told once"')
    .replace(/(whsec_\u2026)[\w-]{4}"/u, '$1four"');

export async function webhooks(bench: Bench) {
  const { compare, databases } = bench;
  const set = (which: string, body: unknown) => at(bench, of(which, "/webhook"), "owner", put(body));
  const stored = async (name: string, address: string | null, answers?: Readonly<Record<Side, Answer>>) => {
    for (const side of sides) {
      const { rows } = await databases
        .on(side, "auth")
        .query<{ url: string | null; secret: string | null; at: Date | null }>(
          `SELECT webhook_callback_url AS url, webhook_signing_secret AS secret,
             webhook_signing_secret_created_at AS at FROM ${clients_} WHERE client_id = $1`,
          [client.plain],
        );
      const row = rows[0]!;
      const told = answers?.[side].json<{ webhook: { signing_secret: string } | null }>().webhook?.signing_secret;
      if (told) minted.push(told);
      const isIt = row.url === address && row.secret === (told ?? null) && (row.at === null) === (address === null);
      compare.note(`${name}, ${side}`, isIt ? null : "is not what is stored");
    }
  };
  await compare.same("no webhook", 200, at(bench, of(grant.whole, "/webhook")));
  for (const [name, url, kept] of [
    ["one", "https://agent.example.test/hook", "https://agent.example.test/hook"],
    ["another", "HTTPS://Agent.Example.Test:8443/Hook?a=b", "HTTPS://Agent.Example.Test:8443/Hook?a=b"],
    ["one between spaces", " \u00a0https://agent.example.test/hook\n", "https://agent.example.test/hook"],
    ["one with an empty fragment", "https://agent.example.test/#", "https://agent.example.test/#"],
    ["one of a public address", "https://1.1.1.1/", "https://1.1.1.1/"],
    [
      "one of the longest",
      `https://agent.example.test/${"a".repeat(2_021)}`,
      `https://agent.example.test/${"a".repeat(2_021)}`,
    ],
  ] as const) {
    const answers = await compare.same(`a webhook, ${name}`, 200, set(grant.whole, { callback_url: url }), {
      told: masked,
    });
    await stored(`a webhook, ${name}`, kept, answers);
    await compare.same(`what is told of ${name}`, 200, at(bench, of(grant.whole, "/webhook")), { told: masked });
  }
  const before = await databases.on("native", "auth").query(`SELECT * FROM ${clients_} ORDER BY client_id`);
  for (const [name, body] of [
    ["nothing", ""],
    ["no object", "[]"],
    ["another name", { webhook_callback_url: "https://agent.example.test/" }],
    ["an empty address", { callback_url: " " }],
    ["a number", { callback_url: 5 }],
    ["an address inside", { callback_url: { url: "https://agent.example.test/" } }],
    ["no address", { callback_url: "agent.example.test" }],
    ["one without TLS", { callback_url: "http://agent.example.test/" }],
    ["one with a name in it", { callback_url: "https://user@agent.example.test/" }],
    ["one with a password in it", { callback_url: "https://user:word@agent.example.test/" }],
    ["one with a fragment", { callback_url: "https://agent.example.test/#here" }],
    ["one inside", { callback_url: "https://10.0.0.1/" }],
    ["one inside, as a number", { callback_url: "https://167772161/" }],
    ["one inside, of the sixth kind", { callback_url: "https://[fd00::1]/" }],
    ["one of the machine's cloud", { callback_url: "https://169.254.169.254/" }],
    ["another scheme", { callback_url: "ftp://agent.example.test/" }],
    ["one that is too long", { callback_url: `https://agent.example.test/${"a".repeat(2_022)}` }],
  ] as const)
    await compare.same(`a webhook of ${name}`, 400, set(grant.whole, body));
  await compare.same("a webhook of an ended grant", 409, set(grant.ended, { callback_url: null }));
  await compare.same("a webhook of another's grant", 404, set(grant.foreign, { callback_url: null }));
  const after = await databases.on("native", "auth").query(`SELECT * FROM ${clients_} ORDER BY client_id`);
  compare.note("a refused webhook", JSON.stringify(before.rows) === JSON.stringify(after.rows) ? null : "was stored");
  await compare.same("a webhook that is turned off", 200, set(grant.whole, { callback_url: null }));
  await stored("a webhook that is turned off", null);
  await compare.same("no webhook any more", 200, at(bench, of(grant.whole, "/webhook")));
  for (const side of sides)
    await databases
      .on(side, "identity")
      .query(`UPDATE ${grants_} SET client_id = 'parity-gone' WHERE authorization_id = $1`, [grant.leaving]);
  await compare.same("a webhook of a client that is gone", 404, set(grant.leaving, { callback_url: null }));
}

export async function deliveries(bench: Bench) {
  const { compare, databases } = bench;
  for (const query of [
    "",
    "?limit=3",
    "?limit=0",
    "?limit=-5",
    "?limit=",
    "?limit=x",
    "?limit=101",
    "?limit=99999999999999999999999",
    "?status=dead-letter",
    "?status=dead-letter&limit=2",
    "?status=failed",
    "?status=Dead-Letter",
  ])
    await compare.same(`deliveries${query}`, 200, at(bench, of(grant.second, `/webhook-deliveries${query}`)));
  await compare.same(
    "deliveries to another account",
    200,
    at(bench, of(grant.foreign, "/webhook-deliveries"), "stranger"),
  );
  await compare.same("no deliveries", 200, at(bench, of(grant.whole, "/webhook-deliveries")));

  // What is wrong with the address is what the newest delivery with a result says.
  const told = (name: string) => compare.same(`the webhook ${name}`, 200, at(bench, of(grant.second, "/webhook")));
  const change = async (sql: string, ...values: unknown[]) => {
    for (const side of sides)
      await databases.on(side, "auth").query(`UPDATE identity_agent_webhook_deliveries SET ${sql}`, values);
  };
  await told("as it is");
  const newest = "WHERE delivery_id = 'delivery-5'";
  for (const [error, response] of [
    ["callback_destination_refused", null],
    ["delivery_transport_unavailable", null],
    ["delivery_outcome_unknown", 200],
    ["another", null],
    ["another", 301],
    ["another", 302],
    ["another", 303],
    ["another", 304],
    ["another", 307],
    ["another", 308],
    ["another", 404],
  ] as const) {
    await change(`last_error = $1, last_response_status = $2 ${newest}`, error, response);
    await told(`after ${error}, ${response}`);
  }
  await change(`status = 'sent', last_error = 'another' ${newest}`);
  await told("after one that arrived");
  for (const side of sides)
    await databases
      .on(side, "auth")
      .query(`UPDATE ${clients_} SET webhook_signing_secret_created_at = NULL WHERE client_id = $1`, [client.calling]);
  await change(`callback_url = 'https://elsewhere.example.test/' WHERE created_at > now() - interval '50 hours'`);
  await told("without the time it was saved");
  await compare.same("a webhook nothing is sent to", 200, at(bench, of(grant.odd, "/webhook")));
}

/** Nothing is stored for a grant that ended before, and none ends while something is stored for it. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  const writes = [
    ["mandate", mandate({ daily_cap_cents: 77 }), "platform-operations", mandates_],
    ["webhook", { callback_url: address }, "auth", clients_],
  ] as const;
  for (const [what, body, context, table] of writes) {
    const ask = at(bench, of(grant.odd, `/${what}`), "owner", put(body));
    await Promise.all(
      sides.map(async (side) => {
        const one = await databases.on(side, "identity").connect();
        try {
          const end = (status: string) =>
            one.query(`UPDATE ${grants_} SET status = $2 WHERE authorization_id = $1`, [grant.odd, status]);
          await one.query("BEGIN");
          await end("revoked");
          const answer = compare.alone(`a ${what} for a grant that is ending`, side, ask, "front", 409);
          await until("the one that waits", async () => {
            const { rows } = await one.query<{ waits: boolean }>(
              "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waits",
            );
            return rows[0]?.waits === true;
          });
          await one.query("COMMIT");
          await answer;
          await end("active");
        } finally {
          one.release();
        }
      }),
    );
    const write: Caught = { table, on: `BEFORE INSERT OR UPDATE ON ${table}`, when: "true" };
    for (const side of sides) {
      const pool = databases.on(side, context);
      const undo = await trap(pool, false, write);
      await holding(pool, async (caught) => {
        const answer = compare.alone(`a ${what} that takes long`, side, ask, "front", 200);
        await caught();
        const end = databases
          .on(side, "identity")
          .query(`SELECT FROM ${grants_} WHERE authorization_id = $1 FOR UPDATE NOWAIT`, [grant.odd]);
        const isHeld = await end.then(
          () => false,
          () => true,
        );
        compare.note(`the grant of a ${what} that takes long, ${side}`, isHeld ? null : "is not held");
        // The answer comes once the lock is given back.
        waiting.push(answer);
      });
      for (const answer of waiting.splice(0)) keep(what, await answer);
      await undo();
    }
  }
  await mandateRows(bench, "mandates after races");
}
const waiting: Promise<Answer>[] = [];
const keep = (what: string, answer: Answer) => {
  if (what === "webhook") minted.push(answer.json<{ webhook: { signing_secret: string } }>().webhook.signing_secret);
};

export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const setting: Caught = { table: mandates_, on: `BEFORE INSERT OR UPDATE ON ${mandates_}`, when: "true" };
  const calling: Caught = { table: clients_, on: `BEFORE UPDATE ON ${clients_}`, when: "true" };
  const setMandate = at(bench, of(grant.whole, "/mandate"), "owner", put(mandate({ daily_cap_cents: 5 })));
  const setWebhook = at(bench, of(grant.whole, "/webhook"), "owner", put({ callback_url: address }));
  for (const [name, ask, context, write] of [
    ["a mandate", setMandate, "platform-operations", setting],
    ["a webhook", setWebhook, "auth", calling],
  ] as const) {
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, context), true, write)));
    await compare.same(`${name} that cannot be written`, 500, ask);
    for (const drop of undo) await drop();
  }
  await mandateRows(bench, "mandates after a failure");
  await strike(bench, "platform-operations", "a mandate that is not stored", setMandate, setting, false);
  await mandateRows(bench, "mandates after a host that died");
  await strike(bench, "platform-operations", "a mandate that is stored", setMandate, setting, true);
  await compare.same("the mandate, once more", 200, setMandate);
  await mandateRows(bench, "mandates after it was set twice");
}

export async function introspection(bench: Bench) {
  const { compare } = bench;
  const form = (body: string, type = "application/x-www-form-urlencoded"): Ask => ({
    method: "POST",
    path: `${own}/introspect`,
    headers: { "content-type": type },
    body,
  });
  const json = (body: unknown): Ask => ({ method: "POST", path: `${own}/introspect`, body });
  const isActive = async (name: string, active: boolean, ask: Ask) => {
    const { native } = await compare.same(name, 200, ask);
    compare.note(name, native.json<{ active: boolean }>().active === active ? null : "is told otherwise");
  };
  await isActive("an access token", true, json({ token: token.access }));
  await isActive("a refresh token", true, json({ token: token.refresh, token_type_hint: "refresh_token" }));
  await isActive("a refresh token whose access is over", true, json({ token: token.endless }));
  await isActive("a token in a form", true, form(`token=${token.access}`));
  await isActive(
    "a token in a form with a character set",
    true,
    form(`a=b&token=${token.access}`, "application/x-www-form-urlencoded; charset=utf-8"),
  );
  await isActive("a token between spaces", true, form(`token=+${token.access}%20`));
  await isActive("the last of two tokens", true, form(`token=none&token=${token.access}`));
  await isActive("the first of two tokens", false, form(`token=${token.access}&token=none`));
  await isActive("a token that is over", false, json({ token: token.late }));
  await isActive("a refresh token that is over", false, json({ token: token.lateRefresh }));
  await isActive("a token of an ended grant", false, json({ token: token.ended }));
  await isActive("a token nobody has", false, json({ token: "none" }));
  for (const body of ["", "{", "null", "[]", { token: "" }, { token: " " }, { token: 5 }, {}])
    await isActive(`a body of ${JSON.stringify(body)}`, false, json(body));
  await isActive("an empty form", false, form(""));
  await isActive("a form that is said to be JSON", false, form(`token=${token.access}`, "application/json"));
  const agent = bench.fixture.callers["agent that sells"].headers.authorization!.slice("Bearer ".length);
  await isActive("the token of an agent", true, json({ token: agent }));
}

const proof = (capturedAt: string): RevocationActivationProof => {
  const [releaseCommit, imageDigest] = ["a".repeat(40), `sha256:${"b".repeat(64)}`];
  const replica = (role: "platform-api" | "platform-worker") => ({
    id: `parity-${role}`,
    uid: `parity-${role}-uid`,
    role,
    commit: releaseCommit,
    digest: imageDigest,
    supportVersion: 1 as const,
  });
  return {
    environment: "staging",
    namespace: "parity",
    releaseCommit,
    imageDigest,
    evidenceId: "parity-run",
    fenceId: "parity-fence",
    capturedAt,
    expectedReplicas: ["parity-platform-api", "parity-platform-worker"],
    replicas: [replica("platform-api"), replica("platform-worker")],
  };
};
const by = (user: string, account: string) =>
  ({ tenantId: "tnt_identity", audit: { performedByUserId: user, forAccountId: account } }) as EventStoreContext;

export async function revocations(bench: Bench) {
  const { compare, databases } = bench;
  const attempt = "eea0342d-079b-460e-9dfe-06c42a0a8a70";
  const told = (name: string, status: number, which: string, asked = attempt, caller: CallerName = "owner") =>
    compare.same(name, status, at(bench, of(which, `/revocation/${encodeURIComponent(asked)}`), caller));
  await told("an attempt nobody made", 200, grant.leaving);
  for (const asked of ["none", `${attempt}0`, attempt.replace("460e", "960e"), attempt.replace("9dfe", "cdfe"), " "])
    await told(`an attempt that is none, ${asked}`, 409, grant.leaving, asked);
  await compare.same("a grant before ends are recorded", 200, at(bench, of(grant.ended)));

  const capturedAt = new Date().toISOString();
  const stores = Object.fromEntries(
    sides.map((side) => [side, createPostgresEventStore({ pool: databases.on(side, "identity") })]),
  ) as Readonly<Record<Side, ReturnType<typeof createPostgresEventStore>>>;
  const revocations = Object.fromEntries(
    sides.map((side) => [side, createAgentGrantRevocations(databases.on(side, "identity"), stores[side])]),
  ) as Readonly<Record<Side, ReturnType<typeof createAgentGrantRevocations>>>;
  for (const side of sides)
    await revocations[side].activate(proof(capturedAt), by("usr_identity_deployment", "acc_identity_deployment"), {
      revalidate: async () => proof(new Date().toISOString()),
    });
  for (const which of ["leaving", "ended"] as const)
    await compare.same(`a grant once ends are recorded, ${which}`, 200, at(bench, of(grant[which])));

  const binding = (grantId: string, attemptId: string): RevocationBinding => ({
    attemptId,
    tenantId: "tnt_identity",
    accountId: accounts.owner,
    grantId,
    userId: id("usr", 1),
    // The owner's own, which is the first there is.
    sessionId: id("ses", 1),
    provenance: "session",
    reason: "account_consent_revoked",
    intent: "revoke",
    contractVersion: 1,
  });
  const context = by(id("usr", 1), accounts.owner);
  const phases = ["identity-terminal", "payments-terminal", "webhook-excluded", "completed"];
  const other = attempt.replace("eea0", "ffa0");
  for (const [which, one, made] of [
    ["one that ends", grant.leaving, attempt],
    ["one that had ended", grant.adopted, other],
  ] as const) {
    const owned = Object.fromEntries(
      await Promise.all(
        sides.map(async (side) => [side, (await revocations[side].admit(binding(one, made), context))!] as const),
      ),
    ) as Readonly<Record<Side, NonNullable<Awaited<ReturnType<(typeof revocations)[Side]["admit"]>>>>>;
    const look = async (phase: string) => {
      await told(`${which}, ${phase}`, 200, one, made);
      await told(`${which}, ${phase}, in capitals`, 200, one, made.toUpperCase());
      await compare.same(`the grant of ${which}, ${phase}`, 200, at(bench, of(one)));
    };
    await look("admitted");
    for (const [index, phase] of phases.entries()) {
      for (const side of sides) {
        const { operationId, accountId, grantId, revokedAt, reason, provenance, effectContext } = owned[side];
        const { rows } = await databases.on(side, "identity").query<{
          stream: string;
        }>("SELECT payload->>'ownerStream' AS stream FROM event_store_events WHERE stream_id = $1", [`identity.agent-grant-revocation-attempt-${made}`]);
        await stores[side].appendToStream({
          streamId: rows[0]!.stream,
          expectedVersion: index + 1,
          context: effectContext,
          events: [
            {
              eventType: `identity.agent-grant-revocation.${phase}`,
              payload: { operationId, accountId, grantId, revokedAt, reason, provenance },
            },
          ],
        });
      }
      await look(phase);
    }
  }
  await told("another's attempt", 409, grant.whole, attempt);
  await told("the attempt with another session", 409, grant.leaving, attempt, "manager");
  await told("an attempt nobody made at an ended one", 200, grant.leaving, attempt.replace("eea0", "eeb0"));
  await told("the attempt of a stranger", 404, grant.leaving, attempt, "stranger");
}

/** A history that is not what a revocation writes is told by neither. */
export async function unreadable(bench: Bench) {
  const { compare, databases } = bench;
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: "identity.agent-grant-revocation-release-v1",
      expectedVersion: 1,
      context: by(id("usr", 1), accounts.owner),
      events: [{ eventType: "identity.agent-grant-revocation-release.activated", payload: {} }],
    });
  await compare.same("a grant when the release has two events", 500, at(bench, of(grant.whole)));
  await compare.same("the grants when the release has two events", 200, at(bench, "/authorizations"));
  const end = { method: "POST", body: { token: token.access } };
  await compare.same("a token when the release has two events", 500, at(bench, "/revoke", "nobody", end));
  await compare.same(
    "an end when the release has two events",
    500,
    at(bench, of(grant.whole, "/revoke"), "owner", end),
  );
}

/** What is no route is the TypeScript API's to answer. */
export async function relayed(bench: Bench) {
  const { compare } = bench;
  for (const [method, path] of [
    ["GET", "/revoke"],
    ["GET", "/none"],
    ["DELETE", of(grant.whole)],
  ] as const) {
    const ask: Ask = { method, path: `${own}${path}` };
    const { typescript, native } = await compare.ask(ask);
    compare.note(
      `${method} ${path}`,
      typescript.status === native.status && typescript.text === native.text
        ? null
        : `${typescript.status} ${typescript.text} is ${native.status} ${native.text}`,
    );
    compare.note(
      `${method} ${path} here`,
      native.headers["content-security-policy"] === typescript.headers["content-security-policy"] ? null : "is native",
    );
  }
}

/** Neither the logs nor what is exported hold a token or a secret. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/ucp/oauth/authorizations"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `do not hold ${told}`);
    for (const one of [...fixture.secrets, ...minted, secret])
      compare.note(name, text.includes(one) ? "hold a secret" : null);
  }
  compare.note("the secrets that were made", minted.length > 12 ? null : `${minted.length}`);
}
