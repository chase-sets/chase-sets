import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { ending, grant, steps, token } from "./agent-authorizations-subject";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import { readable, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { relied, without } from "./identity-memberships";

const own = "/ucp/oauth";
const events = "event_store_events";
const methods = "payments_saved_checkout_instruments";
const deliveries = "identity_agent_webhook_deliveries";
const attempt = (n: number) => `c0a80000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Headers = Readonly<Record<string, string>>;
const byToken = (body: unknown, headers: Headers = {}): Ask => ({
  method: "POST",
  path: `${own}/revoke`,
  headers,
  body,
});
const inForm = (body: string): Ask => byToken(body, { "content-type": "application/x-www-form-urlencoded" });
const byPerson = (
  { fixture }: Bench,
  which: string,
  body: unknown = {},
  headers: Headers = {},
  caller: CallerName = "owner",
): Ask => ({
  method: "POST",
  path: `${own}/authorizations/${encodeURIComponent(which)}/revoke`,
  headers: { ...fixture.callers[caller].headers, ...headers },
  body,
});

/** Every row an end leaves, in the four stores it touches. */
async function stored({ compare, databases }: Bench, name: string) {
  const all = (table: string, order: string, without_ = "") =>
    `SELECT (to_jsonb(row)${without_})::text AS row FROM ${table} row ORDER BY ${order}`;
  const position = " - 'global_position'";
  // Of others that were renewed the tokens have no twin.
  const ends = [grant.ended, ...Object.values(ending).map(({ id: one }) => one)].map((one) => `'${one}'`);
  const grants = `(SELECT * FROM identity_linked_platform_authorizations WHERE authorization_id IN (${ends.join(", ")}))`;
  // How often the key of another grant closed is up to who came first when several renewed it at once.
  const ours = Object.values(ending).map(({ id: one }) => `'delegation/${one}'`);
  const closings = `(SELECT * FROM event_configuration_guard_history WHERE key IN (${ours.join(", ")}))`;
  const heads = `(SELECT * FROM event_configuration_journal_heads WHERE key IN (${ours.join(", ")}))`;
  for (const [context, table, sql] of [
    ["identity", events, all(events, "stream_id, stream_version", position)],
    ["identity", "streams", all("event_store_streams", "stream_id")],
    ["identity", "grants", all(grants, "authorization_id", " - 'created_at'")],
    ["identity", "work", all("identity_agent_grant_revocation_work", "account_id, grant_id", " - 'position'")],
    ["identity", "closings", all(closings, "role, key, sequence")],
    ["identity", "heads", all(heads, "role, key")],
    ["marketplace", "closings", all("event_configuration_guard_history", "role, key, sequence")],
    ["payments", events, all(events, "stream_id, stream_version", position)],
    ["payments", "streams", all("event_store_streams", "stream_id")],
    ["payments", methods, all(methods, "instrument_id")],
    ["payments", "audit", all("payments_saved_checkout_instrument_audit", "instrument_id, action")],
    ["payments", "ended grants", all("payments_revoked_agent_grants", "account_id, agent_grant_id")],
    ["auth", deliveries, all(deliveries, "delivery_id")],
  ] as const)
    await compare.rows(`${table} of ${context}, ${name}`, (side) => databases.on(side, context), sql);
}

/** Until ends are recorded the TypeScript API ends a grant, in its earlier way. */
export async function early(bench: Bench) {
  const { compare } = bench;
  const relayed = { relayed: true };
  await compare.same("no token yet", 400, byToken({}));
  await compare.same("a token nobody has yet", 200, byToken({ token: "none" }));
  await compare.same("an end by nobody yet", 401, byPerson(bench, ending.earlyPerson.id, {}, {}, "nobody"));
  await compare.same("a token, before ends are recorded", 200, byToken({ token: ending.early.access }), relayed);
  await compare.same("that token again", 200, byToken({ token: ending.early.access }), relayed);
  const end = byPerson(bench, ending.earlyPerson.id);
  await compare.same("a grant, before ends are recorded", 200, end, relayed);
  await compare.same("that grant again", 200, end, relayed);
  await compare.same("a grant there is not, before ends are recorded", 200, byPerson(bench, "none"), relayed);
  await stored(bench, "before ends are recorded");
}

/** What is wrong with each attempt that is none. */
const wrong: readonly (readonly [name: string, body: object, headers: Headers])[] = [
  ["that is none", { attempt_id: "none" }, {}],
  ["of another version", { attempt_id: attempt(1).replace("-4000-", "-9000-") }, {}],
  ["that is a number", { attempt_id: 5 }, {}],
  ["that is null", { attempt_id: null }, {}],
  ["that is empty", { attempt_id: "" }, {}],
  ["in a header that is none", {}, { "idempotency-key": "none" }],
  ["in an empty header", {}, { "idempotency-key": "" }],
  ["in a header and another", { attempt_id: attempt(1) }, { "idempotency-key": attempt(2) }],
];

export async function refusals(bench: Bench) {
  const { compare, fixture } = bench;
  for (const name of Object.keys(fixture.callers) as CallerName[]) {
    const isPerson = fixture.callers[name].may !== null && !/agent|guest/u.test(name);
    await compare.same(`an end of none, by ${name}`, isPerson ? 404 : 401, byPerson(bench, "none", {}, {}, name));
  }
  await compare.same("an end of a stranger's", 404, byPerson(bench, grant.foreign));
  await compare.same("an end by a stranger", 404, byPerson(bench, ending.person.id, {}, {}, "stranger"));
  await compare.same("an end by an agent", 401, byPerson(bench, ending.person.id, {}, {}, "agent"));
  for (const body of ["", "{", "null", "[]", {}, { access_token: ending.access.access }])
    await compare.same(`a token of ${JSON.stringify(body).slice(0, 12)}`, 400, byToken(body));
  await compare.same("a token of an empty form", 400, inForm(""));
  // Whoever has none learns nothing.
  for (const [name, one] of [
    ["empty", ""],
    ["blank", " "],
    ["a number", 5],
    ["null", null],
    ["unknown", "none"],
    ["of the longest", "a".repeat(1_024)],
    ["too long", "a".repeat(1_025)],
    ["with a zero in it", "a\u0000b"],
  ] as const)
    await compare.same(`a token that is ${name}`, 200, byToken({ token: one }));
  await compare.same("an empty token in a form", 200, inForm("token="));
  for (const [name, body, headers] of wrong) {
    const token_ = { token: ending.access.access, ...body };
    await compare.same(`a token with an attempt ${name}`, 503, byToken(token_, headers));
    await compare.same(`a grant with an attempt ${name}`, 409, byPerson(bench, ending.person.id, body, headers));
  }
  await stored(bench, "after refusals");
}

export async function ends(bench: Bench) {
  const { compare } = bench;
  const good = async (name: string, ask: Ask) => {
    await compare.same(name, 200, ask);
    await compare.same(`${name}, again`, 200, ask);
    await compare.same(`${name}, behind`, 200, ask, { door: "back" });
  };
  const { access, refresh, form, keyed, person, personKeyed } = ending;
  await good("an access token", byToken({ token: access.access }));
  await good("the other token of that grant", byToken({ token: access.refresh }));
  await good("a refresh token whose access is over", byToken({ token: ` ${refresh.refresh} ` }));
  await good("a token in a form", inForm(`token=none&token=${form.access}&token_type_hint=access_token`));
  await good("a token with an attempt", byToken({ token: keyed.access }, { "idempotency-key": attempt(1) }));
  const upper = { token: keyed.access, attempt_id: attempt(1).toUpperCase() };
  await good("the attempt in capitals", byToken(upper, { "idempotency-key": attempt(1) }));
  await good("another attempt", byToken({ token: keyed.access, attempt_id: attempt(2) }));
  await good("an attempt in a form", inForm(`token=${keyed.access}&attempt_id=${attempt(3)}`));
  await stored(bench, "after tokens");

  await good("a grant by its person", byPerson(bench, person.id));
  await good("a grant by its person, of no object", byPerson(bench, person.id, "[]"));
  await good("a grant with an attempt", byPerson(bench, personKeyed.id, { attempt_id: attempt(4) }));
  await good("a grant with another", byPerson(bench, personKeyed.id, {}, { "idempotency-key": attempt(5) }));
  // An attempt is one grant's, one person's and one session's.
  const taken = { attempt_id: attempt(4) };
  await compare.same("an attempt at another grant", 409, byPerson(bench, ending.raced.id, taken));
  await compare.same("an attempt with another session", 409, byPerson(bench, personKeyed.id, taken, {}, "manager"));
  await compare.same("a token with an attempt of a person", 503, byToken({ token: ending.raced.access, ...taken }));
  await stored(bench, "after people");

  // What had ended before is adopted as it ended.
  await good("a token of one that had ended", byToken({ token: ending.early.access }));
  await good("one that had ended, by its person", byPerson(bench, ending.earlyPerson.id));
  await good("one that ended long ago", byToken({ token: token.ended }));
  await stored(bench, "after those that had ended");
}

/** A step that cannot be taken leaves the rest to be done, by whoever asks next. */
export async function obstacles(bench: Bench) {
  const { compare, databases } = bench;
  const [one, other] = [byToken({ token: ending.relied.access }), byPerson(bench, ending.reliedPerson.id)];
  for (const { id: which } of [ending.relied, ending.reliedPerson]) await relied(bench, `delegation/${which}`);
  await without(bench, "event_configuration_guard_history", async () => {
    for (const door of ["front", "back"] as const) {
      await compare.same(`a token Marketplace cannot confirm, ${door}`, 503, one, { door });
      await compare.same(`a grant Marketplace cannot confirm, ${door}`, 503, other, { door });
    }
  });
  await stored(bench, "without Marketplace");
  await compare.same("a token Marketplace confirms", 200, one);
  await compare.same("a grant Marketplace confirms", 200, other);
  await stored(bench, "with Marketplace again");

  for (const [name, context, write, asks] of [
    [
      "payment methods",
      "payments",
      { table: methods, on: `BEFORE UPDATE ON ${methods}`, when: "true" },
      [byToken({ token: ending.unpaid.access }), byPerson(bench, ending.unpaidPerson.id)],
    ],
    [
      "deliveries",
      "auth",
      { table: deliveries, on: `BEFORE UPDATE ON ${deliveries}`, when: "true" },
      [byToken({ token: ending.unsent.access }), byPerson(bench, ending.unsentPerson.id)],
    ],
  ] as const) {
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, context), true, write)));
    for (const ask of asks) await compare.same(`an end whose ${name} stay`, 503, ask);
    await stored(bench, `while ${name} stay`);
    for (const drop of undo) await drop();
    for (const ask of asks) await compare.same(`an end whose ${name} go`, 200, ask);
    await stored(bench, `once ${name} go`);
  }
}

/** Many with one token, half of them at either host. A grant ends once. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  const doors = ["front", "back", "front", "back", "front", "front"] as const;
  for (const [name, ask] of [
    ["tokens", byToken({ token: ending.raced.access })],
    ["people", byPerson(bench, ending.racedPerson.id)],
  ] as const) {
    for (const side of sides) {
      const answers = await Promise.all(doors.map((door) => compare.alone(`${name} at once`, side, ask, door)));
      const told = answers.map(({ status }) => status);
      // Whoever is overtaken while they wait may be told to ask again.
      const isGood = told.includes(200) && told.every((status) => status === 200 || status === 503);
      compare.note(`${name} at once, ${side}`, isGood ? null : `is ${told}`);
    }
    await compare.same(`${name} after many`, 200, ask);
  }
  await stored(bench, "after many");
}

/** The host dies at each write there is. Whoever asks next, at either host, ends what is left. */
export async function deaths(bench: Bench) {
  const { compare } = bench;
  const step = (kind: string) => [events, "INSERT", `NEW.event_type = '${kind}'`] as const;
  const at = {
    admitted: ["identity", ...step("identity.agent-grant-revocation.admitted")],
    terminal: ["identity", ...step("identity.agent-grant-revocation.identity-terminal")],
    cleaned: ["payments", ...step("payments.agent-grant-cleanup.completed")],
    paid: ["identity", ...step("identity.agent-grant-revocation.payments-terminal")],
    untold: ["auth", deliveries, "UPDATE", "NEW.status = 'failed'"],
    excluded: ["identity", ...step("identity.agent-grant-revocation.webhook-excluded")],
    completed: ["identity", ...step("identity.agent-grant-revocation.completed")],
  } as const satisfies Readonly<Record<(typeof steps)[number], unknown>>;
  for (const [n, name] of steps.entries()) {
    const [context, table, how, when] = at[name];
    for (const isStored of [false, true]) {
      const one = ending[`${name}${isStored ? "Kept" : "Lost"}`];
      const ask = n % 2 ? byPerson(bench, one.id) : byToken({ token: one.access });
      const write: Caught = isStored
        ? { table, kind: "CONSTRAINT", on: `AFTER ${how} ON ${table} DEFERRABLE INITIALLY DEFERRED`, when }
        : { table, on: `BEFORE ${how} ON ${table}`, when };
      const what = `a host that dies when it is ${name}, ${isStored ? "stored" : "lost"}`;
      await strike(bench, context, what, ask, write, isStored);
      // Only the side whose host died says that the grant had ended before.
      const told = ({ text }: Answer) => readable(text).replace(/"state":"[a-z-]+"/u, "");
      await compare.same(`${what}, and the next`, 200, ask, { door: isStored ? "back" : "front", told });
      await compare.same(`${what}, and the last`, 200, ask);
    }
  }
  await stored(bench, "after hosts that died");
}

/** A history that is not what an end writes, and one with as many attempts as there may be. */
export async function damages(bench: Bench) {
  const { compare, databases } = bench;
  const context = {
    tenantId: "tnt_identity",
    audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
  } as EventStoreContext;
  const ownerOf = async (side: Side, which: string) => {
    const sql = `SELECT stream_id AS stream FROM ${events}
      WHERE event_type = 'identity.agent-grant-revocation.admitted' AND payload->>'grantId' = $1`;
    const { rows } = await databases.on(side, "identity").query<{ stream: string }>(sql, [which]);
    return rows[0]!.stream;
  };
  for (const side of sides) {
    const db = databases.on(side, "identity");
    await createPostgresEventStore({ pool: db }).appendToStream({
      streamId: await ownerOf(side, ending.access.id),
      expectedVersion: 5,
      context,
      events: [{ eventType: "identity.agent-grant-revocation.completed", payload: {} }],
    });
    const made = "'identity.agent-grant-revocation-attempt-seeded-' || n";
    await db.query(`INSERT INTO event_store_streams SELECT ${made}, 1, now() FROM generate_series(1, 500) n`);
    await db.query(
      `INSERT INTO ${events} (event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category,
          event_type, payload, occurred_at, recorded_at, performed_by_user_id, for_account_id)
        SELECT 'evt_seeded_' || n, ${made}, 1, 'tnt_identity', 'identity', 'agent-grant-revocation-attempt',
          'identity.agent-grant-revocation-attempt.admitted', jsonb_build_object('ownerStream', $1::text), now(), now(),
          'usr_seeded', 'acc_seeded' FROM generate_series(1, 500) n`,
      [await ownerOf(side, ending.personKeyed.id)],
    );
  }
  for (const door of ["front", "back"] as const) {
    await compare.same(`a token of a damaged history, ${door}`, 503, byToken({ token: ending.access.access }), {
      door,
    });
    await compare.same(`a grant of a damaged history, ${door}`, 503, byPerson(bench, ending.access.id), { door });
    const asked = (n: number) => byPerson(bench, ending.personKeyed.id, { attempt_id: attempt(n) });
    await compare.same(`one attempt too many, ${door}`, 503, asked(6), { door });
    await compare.same(`one of the attempts before, ${door}`, 200, asked(4), { door });
  }
  await stored(bench, "after damages");
}
