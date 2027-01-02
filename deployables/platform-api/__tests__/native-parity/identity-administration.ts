import { parseCapabilityAdministrationAuthority } from "@chase-sets/identity/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { publicPolicyPublicationRecords as published } from "@chase-sets/public-docs";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import { trap } from "./collections-failures";
import type { Ask, AskOf, Door } from "./compare";
import { sides, type Side } from "./databases";
import { committing, inserted } from "./identity-attempts";
import { authorityOf, authoritySetting, instance, release } from "./identity-authority";
import { account, platformAgent } from "./identity-fixtures";
import { ago, day } from "./times";
import { crowded, deaths, writesIn } from "./writes";

export const staff: CallerName = "platform admin";
const anyCase = "support.evidence.any-case";
const { align, stored, dies, crowd } = writesIn("identity");
/** Those who are signed in as somebody the setting names. */
const named: readonly string[] = ["owner", "owner by bearer", "owner beside cookies nobody can decode", staff];

type Coded = Readonly<{ error?: Readonly<{ code: string }> }>;
type Assigned = Readonly<{
  state: Readonly<{ assignmentId: string; status: string }>;
  version: number;
  appended: boolean;
}>;

/** Both sides answer this, and store so many events. */
export async function told(
  bench: Bench,
  name: string,
  status: number,
  ask: AskOf,
  { code, events = 0, door = "front" }: Readonly<{ code?: string; events?: number; door?: Door }> = {},
) {
  const before = await stored(bench);
  const { native } = await bench.compare.same(name, status, ask, { door });
  const added = (await stored(bench)) - before;
  bench.compare.note(name, added === events ? null : `stored ${added}`);
  if (code !== undefined) {
    const found = native.json<Coded>().error?.code;
    bench.compare.note(name, found === code ? null : `is ${found}`);
  }
  return native;
}

/** While whoever is called `platform admin` signed in so long ago, on both sides. */
async function signedIn({ databases }: Bench, since: number, during: () => Promise<void>) {
  const set = async (at: string | null) => {
    const back: string[] = [];
    for (const side of sides) {
      const { rows } = await databases.on(side, "auth").query<{ was: string }>(
        `UPDATE event_store_events event SET recorded_at = COALESCE($2::timestamptz, now()) FROM event_store_events old
          WHERE old.event_id = event.event_id AND event.stream_id LIKE 'auth.session-%' AND event.stream_version = 1
            AND event.performed_by_user_id = $1 RETURNING old.recorded_at::text AS was`,
        [id("usr", 9), at],
      );
      back.push(rows[0]!.was);
    }
    return back[0]!;
  };
  const was = await set(ago(since));
  await during();
  await set(was);
}
const minute = 60_000;

const change = ({ at }: Bench, action: "grant" | "revoke", body: unknown, caller: CallerName = staff): Ask =>
  at(`/account-capabilities/${action}`, caller, { method: "POST", body });
const asked = (expectedVersion: unknown, accountId: string = accounts.stranger, capabilityKey: string = anyCase) => ({
  accountId,
  capabilityKey,
  expectedVersion,
});
const state = ({ at }: Bench, one: string = accounts.stranger, caller: CallerName = staff, key: string = anyCase) =>
  at(`/account-capabilities/${one}/${key}`, caller);

export async function given(bench: Bench) {
  const { compare, fixture } = bench;
  const input = "invalid_assignment_input";
  for (const [name, body] of [
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["nothing", {}],
    ["no version", { accountId: accounts.stranger, capabilityKey: anyCase }],
    ["a version of text", asked("0")],
    ["a version below none", asked(-1)],
    ["a part of a version", asked(0.5)],
    ["a version no number holds", asked(2 ** 53)],
    ["more", { ...asked(0), more: 1 }],
    ["a user", asked(0, id("usr", 3))],
    ["an account of odd letters", asked(0, "acc_a-b")],
    ["a key of odd letters", asked(0, accounts.stranger, "Support Evidence")],
  ] as const)
    await told(bench, `giving ${name}`, 400, change(bench, "grant", body), { code: input, events: 1 });
  for (const [name, ask, code] of [
    [
      "another thing",
      change(bench, "grant", asked(0, accounts.stranger, "support.evidence")),
      "invalid_capability_key",
    ],
    ["to nobody", change(bench, "revoke", asked(0, account.nobody)), "target_account_outside_tenant"],
  ] as const)
    await told(bench, `giving ${name}`, 403, ask, { code, events: 1 });

  await told(bench, "what nobody was given", 200, state(bench));
  const unavailable = { code: "assignment_unavailable", events: 1 };
  await told(bench, "taking what was never given", 503, change(bench, "revoke", asked(0)), unavailable);
  await told(bench, "giving what somebody else gave", 503, change(bench, "grant", asked(4)), unavailable);
  const first = change(bench, "grant", asked(0));
  const one = (await told(bench, "giving it", 200, first, { events: 2 })).json<Assigned>();
  compare.note("giving it", one.appended && one.version === 1 ? null : JSON.stringify(one));
  for (const door of ["front", "back"] as const)
    await told(bench, `giving it again, ${door}`, 200, first, { events: 1, door });
  await told(bench, "giving what is given", 503, change(bench, "grant", asked(1)), unavailable);
  await told(bench, "what is given", 200, state(bench), { door: "back" });
  await told(bench, "taking an older one", 503, change(bench, "revoke", asked(0)), unavailable);
  await told(bench, "taking it", 200, change(bench, "revoke", asked(1)), { events: 2, door: "back" });
  await told(bench, "what was taken", 200, state(bench));
  const again = await told(bench, "giving it anew", 200, change(bench, "grant", asked(2), "owner"), { events: 2 });
  const { state: now, version } = again.json<Assigned>();
  const isSame = now.assignmentId === one.state.assignmentId && now.status === "granted" && version === 3;
  compare.note("giving it anew", isSame ? null : JSON.stringify(now));

  // Whoever is let is told that it is another version.
  for (const [name, caller] of Object.entries(fixture.callers)) {
    const who = name as CallerName;
    const status = caller.may === null ? 401 : named.includes(name) ? 503 : 403;
    const events = caller.may === null ? 0 : 1;
    await told(bench, `giving it by ${name}`, status, change(bench, "grant", asked(9), who), { events });
    await told(bench, `giving nothing by ${name}`, caller.may === null ? 401 : 400, change(bench, "grant", {}, who), {
      events,
    });
    const reads = caller.may === null ? 401 : name === staff ? 200 : 403;
    await told(bench, `what is given, to ${name}`, reads, state(bench, accounts.stranger, who));
  }
  for (const [name, status, ask, code] of [
    ["of a user", 400, state(bench, id("usr", 3)), input],
    ["of another thing", 400, state(bench, accounts.stranger, staff, "support.evidence"), input],
    ["of nobody", 404, state(bench, account.nobody), "account_not_found"],
    ["of a user, to an owner", 403, state(bench, id("usr", 3), "owner"), "platform_admin_required"],
    ["of a user, to an agent", 403, state(bench, id("usr", 3), platformAgent as CallerName), "platform_admin_required"],
  ] as const)
    await told(bench, `what is given ${name}`, status, ask, { code });

  for (const [name, since] of [
    ["long ago", 16 * minute],
    ["in a while", -5 * minute],
  ] as const)
    await signedIn(bench, since, async () => {
      const late = { code: "recent_authentication_required" };
      const ask = change(bench, "revoke", asked(3));
      await told(bench, `by one who signed in ${name}`, 403, ask, { ...late, events: 1 });
      await told(bench, `a text by one who signed in ${name}`, 403, text(bench, "deactivate", terms, {}), late);
      await told(bench, `what is given, to one who signed in ${name}`, 200, state(bench));
    });

  await damaged(bench);
  // Its attempt is stored all the same, and says that it was refused. Once the commit is sent, nobody can say that.
  const overtaken = { code: "assignment_concurrency_conflict" };
  for (const [name, fails, write, status, right] of [
    ["from a database that fails", true, inserted(revoked), 503, { ...unavailable, events: 1 }],
    ["from a database that refuses the commit", true, committing(revoked), 503, { ...unavailable, events: 1 }],
    ["over a connection that ends", "the connection", inserted(revoked), 409, { ...overtaken, events: 1 }],
    [
      "over a connection that ends at the commit",
      "the connection",
      committing(revoked),
      503,
      { ...unavailable, events: 0 },
    ],
  ] as const) {
    const undo = [];
    for (const side of sides) undo.push(await trap(bench.databases.on(side, "identity"), fails, write));
    await told(bench, `taking it ${name}`, status, change(bench, "revoke", asked(3)), right);
    for (const drop of undo) await drop();
  }
  await align(bench);
  await dies(bench, deaths(revoked)[1], change(bench, "revoke", asked(3)), 503);
  await told(bench, "taking it again after the host died", 200, change(bench, "revoke", asked(3)), { events: 1 });
}
const revoked = "identity.account-capability.revoked";
const recordedBy = "identity.capability-administration-authority";

/** Runs `during` while an event of a stream says something else, on both sides or on one. */
async function altered(
  { databases }: Bench,
  [stream, version, column, value]: readonly [stream: string, version: number, column: string, value: string],
  during: () => Promise<void>,
  on: readonly Side[] = sides,
) {
  const back: (() => Promise<unknown>)[] = [];
  for (const side of on) {
    const db = databases.on(side, "identity");
    const at = "stream_id = $1 AND stream_version = $2";
    const { rows } = await db.query<{ was: string }>(
      `SELECT ${column}::text AS was FROM event_store_events WHERE ${at}`,
      [stream, version],
    );
    await db.query(`UPDATE event_store_events SET ${column} = ${value} WHERE ${at}`, [stream, version]);
    const type = column === "payload" ? "jsonb" : "text";
    back.push(() =>
      db.query(`UPDATE event_store_events SET ${column} = $3::text::${type} WHERE ${at}`, [
        stream,
        version,
        rows[0]!.was,
      ]),
    );
  }
  await during();
  for (const restore of back) await restore();
}

async function damaged(bench: Bench) {
  const own = `identity.account-capability-tnt_identity-${accounts.stranger}-${anyCase}`;
  const ask = change(bench, "revoke", asked(3));
  const put = (name: string, value: unknown) => `payload || '${JSON.stringify({ [name]: value })}'`;
  for (const [name, column, value] of [
    ["an event nobody knows", "event_type", "'identity.account-capability.lent'"],
    ["another account", "payload", put("accountId", accounts.owner)],
    ["another tenant", "payload", put("tenantId", "tnt_other")],
    ["another version", "payload", put("version", 5)],
    ["another assignment", "payload", put("assignmentId", "acap_other")],
    ["what was so already", "event_type", "'identity.account-capability.granted'"],
  ] as const)
    await altered(bench, [own, 2, column, value], async () => {
      const code = "assignment_unavailable";
      await told(bench, `a history with ${name}`, 503, ask, { code, events: 1 });
      await told(bench, `what is given by a history with ${name}`, 503, state(bench), { code });
    });
  for (const [name, column, value, status, code] of [
    ["more", "payload", put("more", 1), 503, "authority_unavailable"],
    ["no digest", "payload", put("configDigest", "x"), 503, "authority_unavailable"],
    ["no revision", "payload", put("revision", 0), 503, "authority_unavailable"],
    ["an event nobody knows", "event_type", `'${recordedBy}.lent'`, 503, "authority_unavailable"],
    ["a later revision", "payload", put("revision", 2), 403, "authority_receipt_stale"],
  ] as const)
    await altered(bench, [recordedBy, 1, column, value], async () => {
      await told(bench, `a record of who may with ${name}`, status, ask, { code, events: 1 });
    });
  const tenant = [`identity.account-${accounts.stranger}`, 1, "tenant_id", "'tnt_other'"] as const;
  await altered(bench, tenant, async () => {
    await told(bench, "an account of another tenant", 403, ask, { code: "target_account_outside_tenant", events: 1 });
    await told(bench, "what is given to it", 404, state(bench), { code: "account_not_found" });
  });
}

/** What the native host records of who may, and what it does with a setting that is none. After it the sides differ. */
export async function recorded(bench: Bench) {
  const { compare, databases, restart } = bench;
  const native = databases.on("native", "identity");
  const alone = async (name: string, status: number, code: string | null, ask: Ask, door: Door = "front") => {
    const answer = await compare.alone(name, "native", ask, door, status);
    const found = answer.json<Coded>().error?.code ?? null;
    compare.note(name, found === code ? null : `is ${found}`);
  };
  const ask = change(bench, "grant", asked(9, accounts.owner));
  for (const [name, settings] of [
    ["none", { [authoritySetting]: "" }],
    ["no JSON", { [authoritySetting]: "{" }],
    ["another environment", { [authoritySetting]: authorityOf(1, { environment: "staging" }) }],
    ["another deployment", { [authoritySetting]: authorityOf(1, { deploymentInstance: "x" }) }],
    ["one named twice", { [authoritySetting]: authorityOf(1, { adminUserIds: [id("usr", 9), id("usr", 9)] }) }],
    ["no release", { CHASE_SETS_IMPLEMENTATION_SHA: "" }],
    ["no deployment", { CHASE_SETS_DEPLOYMENT_INSTANCE: "" }],
  ] as const) {
    await restart(settings);
    await alone(`giving with ${name}`, 403, "administration_authority_required", ask);
  }
  await altered(
    bench,
    [recordedBy, 1, "payload", `jsonb_set(payload, '{configDigest}', '"sha256:${"5e".repeat(32)}"')`],
    async () => {
      const came = await restart().then(
        () => "it started",
        (error: unknown) => String(error),
      );
      const isRefused = came.includes("identity could not begin") && came.includes("others are recorded");
      compare.note("a start with others of the same revision", isRefused ? null : came);
    },
    ["native"],
  );

  const next = authorityOf(3);
  await restart({ [authoritySetting]: next });
  const { rows } = await native.query<{ payload: unknown; by: string }>(
    `SELECT payload, performed_by_user_id AS by FROM event_store_events
      WHERE stream_id = '${recordedBy}' AND stream_version > 1`,
  );
  const known = parseCapabilityAdministrationAuthority(next, {
    environment: "test",
    deploymentInstance: instance,
    implementationSha: release,
  });
  if (known.kind !== "configured") throw new Error("who may is not known");
  const { authorityId, revision, configDigest, implementationSha } = known;
  const wanted = [{ authorityId, revision, configDigest, implementationSha }];
  const isKept = rows.length === 1 && rows.every(({ by }) => by === "usr_identity_system");
  const sorted = (value: unknown) => JSON.stringify(Object.entries(value as object).sort());
  const isWanted = isKept && sorted(rows[0]!.payload) === sorted(wanted[0]);
  compare.note("who may, as it is recorded", isWanted ? null : JSON.stringify(rows));
  // Nobody has asked for anything yet. Those who do find an earlier one there, and one of them records it.
  await native.query(
    `UPDATE event_store_events SET payload = jsonb_set(payload, '{revision}', '2')
      WHERE stream_id = $1 AND stream_version = 2`,
    [recordedBy],
  );
  const many = Array.from({ length: crowded }, () => ask);
  const answers = await Promise.all(many.map((one) => compare.alone("many that record who may", "native", one)));
  const codes = new Set(answers.map((answer) => answer.json<Coded>().error?.code));
  codes.delete("authority_unavailable");
  const isOne = codes.size === 1 && codes.has("assignment_unavailable");
  compare.note("many that record who may", isOne ? null : `are told ${[...codes]}`);
  const { rows: left } = await native.query("SELECT FROM event_store_events WHERE stream_id = $1", [recordedBy]);
  compare.note("who may, once many have asked", left.length === 3 ? null : `is recorded ${left.length} times`);
  await alone("giving where somebody else may by now", 403, "authority_receipt_stale", ask, "back");
  await restart();
  await alone("giving with an earlier revision", 403, "authority_receipt_stale", ask);
  await restart({ [authoritySetting]: next });
}

/** One of many gives it. */
export async function fought(bench: Bench) {
  const { compare } = bench;
  await bench.restart({ [authoritySetting]: authorityOf(3) });
  const ask = change(bench, "grant", asked(0, accounts.owner));
  const answers = await atOnce(
    bench,
    "many that give one thing",
    [200, 403, 409, 503],
    Array(crowded).fill(ask) as Ask[],
  );
  const done = answers.filter(({ status }) => status === 200).filter((answer) => answer.json<Assigned>().appended);
  compare.note("many that give one thing", done.length === 1 ? null : `${done.length} gave it`);
  await bench.restart();
}

export const texts = ["terms-of-service", "privacy-policy", "seller-agreement", "payments-terms"] as const;
export type Text = (typeof texts)[number];
const [terms, privacy, seller, payments] = texts;
const policies = "/admin/consents";
export const agreed = "/consents/terms-of-service";
const facts = "platform-policy.consent-activation-authority";
const keyOf = (one: Text) => `identity.${one}-active-version`;
const streamOf = (one: Text) => `${facts}-${keyOf(one)}`;

export const text = (
  { at }: Bench,
  action: "activate" | "deactivate",
  one: string,
  body: unknown,
  caller: CallerName = staff,
): Ask => at(`${policies}/${one}/${action}`, caller, { method: "POST", body });

const whole = {
  version: "v1",
  documentId: "pol_parity",
  contentFingerprint: `sha256:${"5e".repeat(32)}`,
} as const;

const operator = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;
/** How a text is registered before it is put in force. */
const inWords = "{ version: string matching /^v[1-9][0-9]*$/ }";
/** Says of a text on both sides that it is in force, in a version that was published or in another. */
export async function enforce({ databases }: Bench, one: Text, version = "v1") {
  // Neither host reads a history whose times have more than milliseconds.
  const at = new Date(ago(day)).toISOString();
  const activation = { version, documentId: "pol_parity", activatedAt: at, actorUserId: id("usr", 9) };
  const registration = { contextName: "identity", schemaSummary: inWords, registeredAt: at };
  for (const side of sides) {
    const pool = databases.on(side, "identity");
    const { rows } = await pool.query<{ version: number }>(
      "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id = $1",
      [streamOf(one)],
    );
    const after = rows[0]?.version ?? 0;
    const events: (readonly [string, JsonObject])[] = [["activated", { policyKey: keyOf(one), activation }]];
    if (after === 0) events.unshift(["registered", { policyKey: keyOf(one), registration }]);
    await createPostgresEventStore({ pool }).appendToStream({
      streamId: streamOf(one),
      expectedVersion: after === 0 ? "no_stream" : after,
      context: operator,
      events: events.map(([kind, payload]) => ({ eventType: `${facts}.${kind}`, payload })),
    });
  }
}

/** Says on both sides that a text that is in force is not any more. */
export async function lift({ databases }: Bench, one: Text) {
  const at = new Date(ago(day)).toISOString();
  for (const side of sides) {
    const pool = databases.on(side, "identity");
    const { rows } = await pool.query<{ count: number; version: string }>(
      `SELECT stream_version AS count, payload->'activation'->>'version' AS version FROM event_store_events
        WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1`,
      [streamOf(one)],
    );
    const { count, version } = rows[0]!;
    const deactivation = { deactivatedVersion: version, deactivatedAt: at, actorUserId: id("usr", 9) };
    await createPostgresEventStore({ pool }).appendToStream({
      streamId: streamOf(one),
      expectedVersion: Number(count),
      context: operator,
      events: [{ eventType: `${facts}.deactivated`, payload: { policyKey: keyOf(one), deactivation } }],
    });
  }
}

export async function enforced(bench: Bench) {
  const { compare, databases, fixture } = bench;
  const shown = async (name: string, version: string | null, caller: CallerName = "owner") => {
    const native = await told(bench, name, 200, bench.at(agreed, caller));
    const { acceptedVersion } = native.json<Readonly<{ acceptedVersion: string | null }>>();
    compare.note(name, acceptedVersion === version ? null : `is ${acceptedVersion}`);
  };
  await shown("the terms before anybody agreed", null);
  for (const [name, body] of [
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["nothing", {}],
    ["a version that is none", { ...whole, version: "v0" }],
    ["a document of odd letters", { ...whole, documentId: "-a" }],
    ["no digest", { ...whole, contentFingerprint: "5e" }],
    ["more", { ...whole, more: 1 }],
  ] as const)
    await told(bench, `putting ${name} in force`, 400, text(bench, "activate", terms, body), {
      code: "invalid_activation_input",
    });
  const unknown = { code: "invalid_policy_key" };
  await told(bench, "putting what is no text in force", 400, text(bench, "activate", "founders", "{"), unknown);
  await told(bench, "ending what is no text", 400, text(bench, "deactivate", "founders", {}), unknown);
  for (const one of texts) {
    // Its version is another, which is said only from the day on that the text is for.
    const isEarly = Date.now() < Date.parse(published[one].effectiveAt);
    const code = isEarly ? "publication_not_yet_effective" : "publication_version_mismatch";
    await told(bench, `putting the ${one} in force`, 409, text(bench, "activate", one, whole), { code });
    const never = { code: "invalid_transition" };
    await told(bench, `ending the ${one} that never were`, 409, text(bench, "deactivate", one, {}), never);
  }

  for (const one of texts) await enforce(bench, one);
  await shown("the terms once they are in force", null);
  for (const [name, body] of [
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["more", { more: 1 }],
  ] as const)
    await told(bench, `ending with ${name}`, 400, text(bench, "deactivate", terms, body), {
      code: "invalid_deactivation_input",
    });
  for (const [name, caller] of Object.entries(fixture.callers)) {
    const who = name as CallerName;
    const status = refusal(caller, "platform-policy.manage");
    if (status !== null)
      for (const action of ["activate", "deactivate"] as const)
        await told(bench, `${action} by ${name}`, status, text(bench, action, "founders", "{", who));
    const isOther = name === "checkout guest" || name.includes("agent");
    const accept = bench.at(`${agreed}/accept`, who, { method: "POST", body: "{" });
    await told(bench, `the terms, to ${name}`, caller.may === null ? 401 : 200, bench.at(agreed, who));
    await told(bench, `agreeing by ${name}`, caller.may === null ? 401 : isOther ? 403 : 409, accept);
  }

  await misread(bench);
  const end = text(bench, "deactivate", terms, {});
  await told(bench, "ending the terms", 200, end, { events: 1 });
  await told(bench, "ending the terms twice", 409, end, { code: "invalid_transition" });
  await enforce(bench, terms);
  await told(bench, "ending the terms on the other host", 200, end, { events: 1, door: "back" });
  await told(bench, "ending the terms there twice", 409, end, { code: "invalid_transition" });
  for (const [death, one] of [
    [deaths(`${facts}.deactivated`)[0], privacy],
    [deaths(`${facts}.deactivated`)[1], seller],
  ] as const)
    await dies(bench, death, text(bench, "deactivate", one, {}), 503);
  await told(bench, "ending the privacy policy after all", 200, text(bench, "deactivate", privacy, {}), { events: 1 });
  await told(bench, "ending what a host that died ended", 409, text(bench, "deactivate", seller, {}));

  // What was agreed to before is told: the last one of this person in this account.
  const agree = async (change: Readonly<Record<string, unknown>>) => {
    for (const side of sides)
      await insert(databases.on(side, "identity"), "identity_consents", {
        subject_type: "user",
        consent_id: id("cns", 801),
        user_id: id("usr", 1),
        account_id: accounts.owner,
        policy_key: terms,
        policy_version: "v7",
        status: "recorded",
        recorded_at: ago(2 * day),
        withdrawn_at: null,
        updated_at: ago(2 * day),
        ...change,
      });
  };
  await agree({});
  await shown("the terms somebody agreed to", "v7");
  await shown("the terms somebody else of the account agreed to", null, "viewer");
  await shown("the terms nobody there agreed to", null, "stranger");
  const latest = { policy_version: "v8", recorded_at: ago(day), updated_at: ago(3 * day) };
  await agree({ ...latest, account_id: accounts.stranger, consent_id: id("cns", 802) });
  await agree({ ...latest, subject_type: "account", consent_id: id("cns", 803) });
  await shown("the terms beside those of another account and of the account", "v7");
  await agree({ ...latest, consent_id: id("cns", 804) });
  await shown("the terms agreed to later", "v8");
  await agree({ ...latest, policy_version: "v9", consent_id: id("cns", 805) });
  await shown("two texts agreed to at once", "v9");
  const made = [801, 802, 803, 804, 805].map((n) => id("cns", n));
  for (const side of sides)
    await databases.on(side, "identity").query("DELETE FROM identity_consents WHERE consent_id = ANY($1)", [made]);
}

/**
 * The published version of a text is put in force from the day on that it is for, by a document that names it. Before
 * that day no version is, whatever is asked.
 */
export async function putInForce(bench: Bench) {
  const { version, contentFingerprint, effectiveAt } = published[seller];
  const isEarly = Date.now() < Date.parse(effectiveAt);
  let made = 7_100;
  const document = async (value: JsonObject, of: Text = seller) => {
    const documentId = id("pol", (made += 1));
    const from = new Date(ago(day)).toISOString();
    const payload = { documentId, policyKey: keyOf(of), status: "inactive", effectiveFrom: from, effectiveUntil: null };
    for (const side of sides)
      await createPostgresEventStore({ pool: bench.databases.on(side, "identity") }).appendToStream({
        streamId: `platform-policy.document-${documentId}`,
        expectedVersion: "no_stream",
        context: operator,
        events: [{ eventType: "platform-policy.document.created", payload: { ...payload, value } }],
      });
    return documentId;
  };
  const put = (documentId: string, change: object = {}) =>
    text(bench, "activate", seller, { version, documentId, contentFingerprint, ...change });
  const refusedAs = (code: string) => ({ code: isEarly ? "publication_not_yet_effective" : code });
  const right = await document({ version });
  for (const [name, code, ask] of [
    ["another version", "publication_version_mismatch", put(right, { version: "v1" })],
    [
      "another fingerprint",
      "publication_fingerprint_mismatch",
      put(right, { contentFingerprint: whole.contentFingerprint }),
    ],
    ["no document", "document_not_found", put(id("pol", 7_100))],
    ["another text's document", "document_policy_mismatch", put(await document({ version }, payments))],
    ["a document of another version", "document_version_mismatch", put(await document({ version: "v1" }))],
    ["a document that says more", "document_invalid", put(await document({ version, note: "1" }))],
  ] as const)
    await told(bench, `putting a text in force by ${name}`, 409, ask, refusedAs(code));
  if (isEarly) {
    for (const door of ["front", "back"] as const)
      await told(bench, `putting a text in force before its day, ${door}`, 409, put(right), { ...refusedAs(""), door });
    return;
  }
  const end = text(bench, "deactivate", seller, {});
  await told(bench, "putting a text in force", 200, put(right), { events: 1 });
  for (const door of ["front", "back"] as const)
    await told(bench, `putting it in force again, ${door}`, 200, put(right), { door });
  await told(bench, "ending it", 200, end, { events: 1 });
  await told(bench, "putting it in force anew", 200, put(right), { events: 1, door: "back" });
  await told(bench, "putting it in force by another document", 200, put(await document({ version })), { events: 1 });
  await told(bench, "ending it anew", 200, end, { events: 1 });
  await enforce(bench, seller);
  await told(bench, "putting it in place of an older one", 200, put(right), { events: 1 });
  await told(bench, "ending it at last", 200, end, { events: 1 });
}

/** A history of a text that nobody writes. Both say that they cannot tell, and nothing is stored. */
async function misread(bench: Bench) {
  const ask = text(bench, "deactivate", payments, {});
  const before = await stored(bench);
  for (const [name, version, column, value] of [
    ["an event nobody knows", 2, "event_type", `'${facts}.renamed'`],
    ["another text", 2, "payload", 'payload || \'{"policyKey": "identity.other"}\''],
    ["more", 1, "payload", "payload || '{\"more\": 1}'"],
    ["no document", 2, "payload", "jsonb_set(payload, '{activation,documentId}', '\"\"')"],
    ["a time that is none", 2, "payload", "jsonb_set(payload, '{activation,activatedAt}', '\"2026-13-01T00:00:00Z\"')"],
  ] as const)
    await altered(bench, [streamOf(payments), version, column, value], async () => {
      const { native } = await bench.compare.same(`ending a text with ${name}`, 503, ask);
      const code = native.json<Coded>().error?.code;
      bench.compare.note(`ending a text with ${name}`, code === "activation_unavailable" ? null : `is ${code}`);
    });
  bench.compare.note("texts nobody can read", (await stored(bench)) === before ? null : "are changed");
}

/** One of many ends it, and the others are told that it is over or that somebody else was first. */
export async function ended(bench: Bench) {
  const ask = text(bench, "deactivate", payments, {});
  const asks = Array(crowded).fill(ask) as Ask[];
  await crowd(bench, "many that end one text", [200, 409], asks, (done) => (done === 1 ? 1 : -1));
}
