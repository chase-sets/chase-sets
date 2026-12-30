import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { readable, type Answers, type Ask, type AskOf, type Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { contextOf } from "./marketplace-histories";
import { payment } from "./marketplace-offer-reads";
import { unverified } from "./marketplace-offer-writes";
import { activated, consentStream, deactivated, tellConsent, type Told } from "./marketplace-offers";
import { broken, put } from "./marketplace-review-states";
import { align, attempt, context, doors, refused, says, storing, tell } from "./marketplace-review-told";
import type { Row } from "./marketplace-words";
import * as strikes from "./platform-operations-feedback";
import { ago, day } from "./times";

const buyer = "stranger";
const buyerAccountId = accounts[buyer];
const stream = `marketplace.offer-payment-authorization-${buyerAccountId}`;
const kinds = "marketplace.offer-payment-authorization";
const text = "offer-automatic-charge-v1";
const other = "offer-automatic-charge-v2";

const [stale, unapproved, unpaid, impossible, incomplete] = [
  "stale_preview",
  "offer_payment_consent_not_approved",
  "invalid_payment_source",
  "invalid_transition",
  "history_incomplete",
] as const;
const conflict = { status: 409 };

type Step = "preview" | "authorize" | "resume" | "revoke";
const by = (instrumentId: string | null, useBalance = false) => ({ source: { useBalance, instrumentId } });
const card = by("pm_1");

/** How many events the buyer's authorization has. Everything here is about the one stream of the one buyer. */
async function version({ databases }: Bench): Promise<number> {
  const { rows } = await databases.on("native", context).query<{
    last: number;
  }>("SELECT coalesce(max(stream_version), 0)::int AS last FROM event_store_events WHERE stream_id = $1", [stream]);
  return rows[0]!.last;
}
/** How many events the consent text has. */
let said = 2;
async function say({ databases }: Bench, ...history: readonly Told[]) {
  for (const side of sides) await tellConsent(databases.on(side, context), said, history);
  said += history.length;
}

const wants = (type: Step, expectedVersion: number, more: Row = {}): Row => {
  const attemptId = attempt();
  return { type, operationId: `op-${attemptId.slice(-4)}`, expectedVersion, attemptId, ...more };
};
const send = ({ at }: Bench, body: unknown, caller: CallerName = buyer): Ask =>
  at(`${payment}/commands`, caller, { method: "POST", body });
const ask = async (bench: Bench, type: Step, more: Row = {}) => send(bench, wants(type, await version(bench), more));

/** One change on one host, and the same one again on both. */
async function once(
  bench: Bench,
  name: string,
  count: number,
  change: AskOf,
  right: Row = {},
  door: Door = "front",
): Promise<Answers> {
  const { compare } = bench;
  const first = await storing(bench, name, count, () => compare.same(name, 200, change, { door }));
  says(bench, name, first, right);
  await storing(bench, `${name}, again`, 0, async () => {
    for (const door of ["front", "back"] as const) {
      const again = await compare.same(`${name}, again, ${door}`, 200, change, { door });
      const isSame = readable(again.native.text) === readable(first.native.text);
      compare.note(`${name}, again, ${door}`, isSame ? null : "is told otherwise");
    }
  });
  return first;
}

/** Shows the buyer what paying so would allow, and says its name, which is the same on both sides. */
async function shown(bench: Bench, source: Row = card): Promise<string> {
  const { native } = await bench.compare.same(
    `what ${JSON.stringify(source)} would allow`,
    200,
    await ask(bench, "preview", source),
  );
  return native.json<{ preview: { previewId: string } }>().preview.previewId;
}
const agreed = (previewId: string) => ({ previewId, consent: true });
const allow = async (bench: Bench, source: Row = card) => ask(bench, "authorize", agreed(await shown(bench, source)));

/** A source that is not the one in force, so that it can be allowed. */
async function another({ databases }: Bench) {
  const { rows } = await databases.on("native", context).query<{ is_balance: boolean | null }>(
    `SELECT (payload #>> '{snapshot,source,useBalance}')::boolean AS is_balance FROM event_store_events
      WHERE stream_id = $1 AND event_type <> $2 ORDER BY stream_version DESC LIMIT 1`,
    [stream, `${kinds}.changed`],
  );
  return by("pm_1", !rows[0]?.is_balance);
}

/** Says where it stands, as the workers do. */
async function stands(bench: Bench, kind: "held" | "payment-method-unavailable" | "marked-required", more: Row = {}) {
  const last = await version(bench);
  const snapshot = {
    state: kind,
    generation: 4,
    source: { ...card.source, category: "card" },
    consentVersion: text,
    latestHeldOrderId: kind === "held" ? id("ord", 1) : null,
    ...more,
  };
  const told = { buyerAccountId, state: snapshot.state, available: false, streamVersion: last + 2 };
  await tell(
    bench,
    stream,
    [
      [`${kinds}.${kind}`, { buyerAccountId, snapshot }],
      [`${kinds}.changed`, told],
    ],
    last,
  );
}

export async function paymentCallers(bench: Bench) {
  const { compare, fixture } = bench;
  for (const name of Object.keys(fixture.callers) as CallerName[]) {
    const status = (unverified.has(name) ? null : refusal(fixture.callers[name], "offers.manage")) ?? 400;
    await compare.same(`a change by ${name}`, status, send(bench, {}, name));
  }
}

/** What is no request, and what cannot be before anything is allowed. Neither stores anything. */
export async function paymentRefusals(bench: Bench) {
  await storing(bench, "changes that are refused", 0, async () => {
    const invalid = (name: string, body: unknown) => refused(bench, name, "invalid_authority", send(bench, body));
    for (const body of ["", "{", "null", "[]", "7", '"text"', "{}"]) await invalid(`a change that is ${body}`, body);
    for (const [name, more] of [
      ["no kind", { type: undefined }],
      ["another kind", { type: "charge" }],
      ["a kind that is a list", { type: ["revoke"] }],
      ...["", "a".repeat(129), 7, null].map(
        (operationId) => [`the operation ${String(operationId).slice(0, 9)}`, { operationId }] as const,
      ),
      ...[-1, 0.5, "0", null, undefined, 9_007_199_254_740_992].map(
        (expectedVersion) => [`the version ${JSON.stringify(expectedVersion)}`, { expectedVersion }] as const,
      ),
      ...["a".repeat(21), "a".repeat(129), "a name of 22 characters", 7, undefined].map(
        (attemptId) => [`the name ${String(attemptId).slice(0, 9)}`, { attemptId }] as const,
      ),
      ["a word more", { more: null }],
      ["a source", card],
      ["a consent", { consent: true }],
    ] as const satisfies readonly (readonly [string, Row])[])
      await invalid(`an end with ${name}`, wants("revoke", 0, more));
    for (const type of ["preview", "resume"] as const)
      for (const [name, more] of [
        ["no source", {}],
        ["a source that is none", { source: null }],
        ["a source with more", { source: { ...card.source, category: "card" } }],
        ["a source without a word of the balance", { source: { instrumentId: "pm_1" } }],
        ["a source without a word of what pays", { source: { useBalance: true } }],
        ["the balance in words", { source: { useBalance: "true", instrumentId: null } }],
        ...["", "a".repeat(129), 7, ["pm_1"]].map(
          (instrumentId) =>
            [`by ${String(instrumentId).slice(0, 9)}`, { source: { useBalance: true, instrumentId } }] as const,
        ),
      ] as const satisfies readonly (readonly [string, Row])[])
        await invalid(`a ${type} with ${name}`, wants(type, 0, more));
    const previewId = "a".repeat(64);
    for (const [name, more] of [
      ["no preview", { previewId: undefined }],
      ["a preview in capitals", { previewId: "A".repeat(64) }],
      ["a short preview", { previewId: "a".repeat(63) }],
      ["a consent in words", { previewId, consent: "true" }],
      ["a consent that is null", { previewId, consent: null }],
    ] as const satisfies readonly (readonly [string, Row])[])
      await invalid(`a consent with ${name}`, wants("authorize", 0, more));

    for (const door of ["front", "back"] as const)
      for (const [name, code, type, more, at = 0] of [
        ["a preview at another version", stale, "preview", card, 1],
        ["a preview of nothing that pays", unpaid, "preview", by(null)],
        ["a consent to nothing", stale, "authorize", agreed(previewId)],
        ["no consent to nothing", unapproved, "authorize", { previewId }],
        ["a consent of no", unapproved, "authorize", { previewId, consent: false }],
        ["what was never held goes on", impossible, "resume", card],
        ["what was never held goes on by nothing", unpaid, "resume", by(null)],
        ["an end of nothing", impossible, "revoke", {}],
      ] as const satisfies readonly (readonly [string, string, Step, Row, number?])[])
        await refused(bench, `${name}, ${door}`, code, send(bench, wants(type, at, more)), { ...conflict, door });
  });
  await align(bench);
}

/** What can pay, by what is known of it now. */
export async function paymentSources(bench: Bench) {
  for (const [name, source, category] of [
    ["the balance", by(null, true), null],
    ["a card", card, "card"],
    ["a card and the balance", by("pm_1", true), "card"],
    ["a bank account", by("pm_2"), "bank-account"],
    ["a card that is removed later", by("pm_6"), "card"],
  ] as const) {
    const first = await once(bench, `what ${name} would allow`, 2, await ask(bench, "preview", source));
    const { preview } = first.native.json<{ preview: { source: Row; consentVersion: string } }>();
    const isRight = preview.source.category === category && preview.consentVersion === text;
    bench.compare.note(`what ${name} would allow`, isRight ? null : `is ${JSON.stringify(preview)}`);
  }
  await storing(bench, "what cannot pay", 0, async () => {
    for (const one of ["pm_3", "pm_4", "pm_5", "pm_7", "pm_8", "pm_9", "\u{1f409}".repeat(128)])
      await refused(
        bench,
        `what ${one.slice(0, 4)} would allow`,
        unpaid,
        await ask(bench, "preview", by(one, true)),
        conflict,
      );
  });
  await align(bench);
}

/** All a buyer does about it, from the first consent to the last end, with each step at either host. */
export async function paymentLives(bench: Bench) {
  const { compare } = bench;
  for (const [here, there] of doors) {
    const step = async (name: string, count: number, change: Ask, right: Row, door: Door = here) =>
      once(bench, `${name}, ${here}`, count, change, right, door);
    await step("what is shown", 2, await ask(bench, "preview", card), {});
    const allowed = await step("what is allowed", 3, await allow(bench), { state: "active", preview: null });
    const first = allowed.native.json<{ generation: number }>().generation;
    await refused(bench, `the same allowed anew, ${here}`, impossible, await allow(bench), conflict);
    await refused(bench, `what is in force goes on, ${here}`, impossible, await ask(bench, "resume", card), conflict);
    const more = await allow(bench, by("pm_2", true));
    await step("another source", 3, more, { state: "active", generation: first + 1 }, there);
    await step("an end", 3, await ask(bench, "revoke"), { state: "revoked", generation: first + 1 });
    await refused(bench, `an end of what ended, ${here}`, impossible, await ask(bench, "revoke"), conflict);
    await step("the same after its end", 3, await allow(bench, by("pm_2", true)), { generation: first + 2 }, there);
    for (const kind of ["held", "payment-method-unavailable"] as const) {
      await stands(bench, kind);
      await refused(bench, `what is ${kind} allowed anew, ${here}`, impossible, await allow(bench), conflict);
      const on = await ask(bench, "resume", by("pm_6"));
      await step(`what was ${kind} goes on`, 3, on, { state: "active", generation: 5, consentVersion: text });
      await stands(bench, kind);
      await step(
        `an end of what is ${kind}`,
        3,
        await ask(bench, "revoke"),
        { state: "revoked", generation: 4 },
        there,
      );
    }
    await stands(bench, "marked-required", { state: "none", generation: 0, source: null, consentVersion: null });
    await refused(bench, `an end of what is only asked for, ${here}`, impossible, await ask(bench, "revoke"), conflict);
    await compare.same(`what is allowed, read, ${here}`, 200, bench.at(payment, buyer));
  }
  await align(bench);
  await bench.sync();
}

/** One operation under several names, and one name for several operations. */
export async function paymentOperations(bench: Bench) {
  const { compare } = bench;
  const same = (body: Row): Row => ({ ...body, attemptId: attempt() });
  for (const [here, there] of doors) {
    const previews = wants("preview", await version(bench), card);
    const first = await once(bench, `an operation, ${here}`, 2, send(bench, previews), {}, here);
    const agreement = agreed(first.native.json<{ preview: { previewId: string } }>().preview.previewId);
    const again = await once(
      bench,
      `the operation by another name, ${here}`,
      1,
      send(bench, same(previews)),
      {},
      there,
    );
    compare.note(
      `the operation by another name, ${here}`,
      readable(again.native.text) === readable(first.native.text) ? null : "is told otherwise",
    );
    const consents = wants("authorize", await version(bench), agreement);
    await once(bench, `a consent, ${here}`, 3, send(bench, consents), { state: "active" }, there);
    const ends = wants("revoke", await version(bench));
    await once(bench, `an end, ${here}`, 3, send(bench, ends), { state: "revoked" }, here);
    // What it came to then, whatever became of it since.
    await once(bench, `the consent once more, ${here}`, 1, send(bench, same(consents)), { state: "active" }, here);
    await storing(bench, "names that are taken", 0, async () => {
      for (const [name, body, code] of [
        ["the operation with another source", { ...same(previews), ...by("pm_2") }, "operation_conflict"],
        ["the operation at another version", { ...same(previews), expectedVersion: 0 }, "operation_conflict"],
        ["the operation as an end", wants("revoke", 0, { operationId: previews.operationId }), "operation_conflict"],
        ["the name with another source", { ...previews, ...by("pm_2") }, "attempt_conflict"],
        ["the name of another operation", { ...previews, operationId: "op-other" }, "attempt_conflict"],
      ] as const)
        await refused(bench, `${name}, ${here}`, code, send(bench, body), { ...conflict, door: here });
    });
  }
  await align(bench);
}

/** What was shown is no longer so when the buyer allows it. */
export async function paymentsOvertaken(bench: Bench) {
  const { databases } = bench;
  const not = async (name: string, code: string, change: Ask) => {
    for (const door of ["front", "back"] as const)
      await storing(bench, name, 0, () => refused(bench, `${name}, ${door}`, code, change, { ...conflict, door }));
  };
  const source = await another(bench);
  const consent = async (previewId: string) => ask(bench, "authorize", agreed(previewId));

  // The text a buyer consents to is no longer in force, or another one is.
  const before = await shown(bench, source);
  await say(bench, deactivated(text));
  await not("a consent to a text of before", stale, await consent(before));
  await not("a preview without a text", unapproved, await ask(bench, "preview", source));
  await not("a preview of nothing without a text", unapproved, await ask(bench, "preview", by(null)));
  await say(bench, activated(other));
  await not("a consent to a text nobody published", stale, await consent(before));
  await not("a preview of a text nobody published", unapproved, await ask(bench, "preview", source));
  // An end shows nothing any more, so nothing is there to be stale.
  await stands(bench, "held");
  await not("a consent to nothing without a text", unapproved, await consent(before));
  await once(bench, "what was held goes on without a text", 3, await ask(bench, "resume", card), { state: "active" });
  await once(bench, "an end without a text", 3, await ask(bench, "revoke"), { state: "revoked" });
  await say(bench, deactivated(other), activated(text));
  await not("a consent to what was shown before that", stale, await consent(before));

  // What pays can do so no longer, or is something else.
  const instrument = async (set: string) => {
    for (const side of sides)
      await databases
        .on(side, context)
        .query(`UPDATE marketplace_buyer_payment_instruments SET ${set} WHERE instrument_id = 'pm_1'`);
  };
  const last = await shown(bench, source);
  for (const [name, code, wrong, right] of [
    ["is not ready", unpaid, "readiness = 'pending'", "readiness = 'ready'"],
    ["may not pay here", unpaid, "checkout_eligible = false", "checkout_eligible = true"],
    ["is removed", unpaid, `removed_at = '${ago(day)}'`, "removed_at = NULL"],
    ["is a bank account now", stale, "category = 'bank-account'", "category = 'card'"],
    ["is something else now", unpaid, "category = 'wallet'", "category = 'card'"],
  ] as const) {
    await instrument(wrong);
    await not(`a consent when the card ${name}`, code, await consent(last));
    await instrument(right);
  }
  await not("a consent to another preview", stale, await consent("a".repeat(64)));
  await once(bench, "a consent with nothing wrong", 3, await consent(last), { state: "active" });
  await not("a consent to what is allowed", stale, await consent(last));
  await align(bench);
}

/** Authorizations and attempts changed so that no command wrote them. */
export async function paymentsDamaged(bench: Bench) {
  const { compare } = bench;
  const first = await allow(bench, await another(bench));
  await compare.same("a consent before the damage", 200, first);
  for (const [what, set, reason = incomplete] of [
    ["says more", "payload = payload || '{\"more\": 1}'"],
    ["has a result that says more", put("result,more", "1")],
    ["is of another version", put("result,version", "7")],
    ["has no result", "payload = payload - 'result'"],
    ["is of a state nobody knows", put("result,state", '"open"')],
    ["is of nobody's", put("result,authorizationId", '"marketplace.offer-payment-authorization-"')],
    ["shows a source that is none", put("result,source", '{"useBalance": true}')],
    ["is not done", put("recovery,ownerStatus", '"prepared"')],
    ["is of another request", put("recovery,canonicalRequestHash", `"${"0".repeat(64)}"`), "attempt_conflict"],
    ["is of another account", `for_account_id = '${accounts.owner}'`],
    ["is another event", "event_type = 'marketplace.mutation-attempt.begun'"],
  ] as const)
    await broken(bench, "marketplace.mutation-attempt.completed", set, async () => {
      for (const door of ["front", "back"] as const)
        await refused(bench, `an attempt that ${what}, ${door}`, reason, first, { ...conflict, door });
    });
  await compare.same("a consent with nothing wrong", 200, first);

  const [authorized, changed] = [`${kinds}.authorized`, `${kinds}.changed`];
  for (const [what, kind, set] of [
    ["an event nobody writes", authorized, `event_type = '${kinds}.kept'`],
    ["a consent that says more", authorized, "payload = payload || '{\"more\": 1}'"],
    ["a consent of another buyer", authorized, put("buyerAccountId", `"${accounts.owner}"`)],
    ["a consent for another account", authorized, `for_account_id = '${accounts.owner}'`],
    ["a consent to no text", authorized, put("snapshot,consentVersion", '"v1"')],
    ["a consent that shows something", authorized, `event_type = '${kinds}.previewed'`],
    ["an operation without a hash", authorized, put("operation,requestHash", '"x"')],
    ["another standing", changed, put("available", "false")],
    ["a standing of another version", changed, put("streamVersion", "1")],
    ["a standing for another account", changed, `for_account_id = '${accounts.owner}'`],
    ["no standing", changed, `event_type = '${kinds}.revoked'`],
  ] as const)
    await broken(bench, kind, set, async () => {
      for (const door of ["front", "back"] as const) {
        const end = await ask(bench, "revoke");
        await refused(bench, `an end after ${what}, ${door}`, incomplete, end, { ...conflict, door });
      }
    });
  await align(bench);
}

/** Somebody else changes what a change is decided from, between its read and its write. */
export async function paymentsHeldUp(bench: Bench) {
  const { compare, databases } = bench;
  type Hold = (client: PgPoolClient, side: Side) => Promise<unknown>;
  const append =
    (streamId: string, last: number, account: string, told: readonly (readonly [string, Row])[]): Hold =>
    (client, side) => {
      const store = createPostgresEventStore({ pool: databases.on(side, context) });
      return store.appendToStreamsInTransaction(client, [
        {
          streamId,
          expectedVersion: last,
          context: contextOf(account),
          events: told.map(([eventType, payload]) => ({ eventType, payload })),
        } as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1][number],
      ]);
    };
  const row =
    (streamId: string): Hold =>
    (client) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
  const behind = async (name: string, hold: Hold, change: Ask, isStale = false) => {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = isStale ? refused(bench, name, stale, change, conflict) : compare.same(name, 200, change);
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await align(bench);
  };
  /** Holds up a payment, as a worker does. */
  const holds = async () => {
    const last = await version(bench);
    const snapshot = {
      state: "held",
      generation: 4,
      source: { ...card.source, category: "card" },
      consentVersion: text,
      latestHeldOrderId: id("ord", 2),
    };
    const told = { buyerAccountId, state: "held", available: false, streamVersion: last + 2 };
    return append(stream, last, buyerAccountId, [
      [`${kinds}.held`, { buyerAccountId, snapshot }],
      [`${kinds}.changed`, told],
    ]);
  };
  const ends = async () => {
    const [kind, payload] = deactivated(text);
    said += 1;
    return append(consentStream, said - 1, accounts.platform, [
      [`platform-policy.consent-activation-authority.${kind}`, payload!],
    ]);
  };

  await compare.same("what is in force before", 200, await allow(bench, await another(bench)));
  const end = await ask(bench, "revoke");
  await behind("an end beside a payment that is held", await holds(), end, true);
  await compare.same("what was held goes on", 200, await ask(bench, "resume", card));
  const consent = await allow(bench, await another(bench));
  await behind("a consent beside the end of its text", await ends(), consent, true);
  await say(bench, activated(text));
  const preview = await ask(bench, "preview", card);
  await behind("a preview beside the end of its text", await ends(), preview, true);
  await say(bench, activated(text));

  await behind("a preview that waits for its text", row(consentStream), await ask(bench, "preview", card));
  await behind("a consent that waits for its text", row(consentStream), await allow(bench, await another(bench)));
  await behind("an end that waits for its stream", row(stream), await ask(bench, "revoke"));
  await align(bench);
}

/** The host dies while a change is stored, or when all of it is, and a caller leaves before the answer. */
export async function paymentsBroken(bench: Bench) {
  const { compare } = bench;
  const again = (name: string, change: AskOf, count: number) =>
    storing(bench, name, count, async () => {
      for (const door of ["front", "back"] as const) await compare.same(`${name}, ${door}`, 200, change, { door });
      await align(bench);
    });
  const ends = async () => {
    await compare.same("what is to end", 200, await allow(bench, await another(bench)));
    return ask(bench, "revoke");
  };
  for (const [name, kind, count, make] of [
    ["a preview", "previewed", 2, () => ask(bench, "preview", card)],
    ["a consent", "authorized", 3, async () => allow(bench, await another(bench))],
    // All of a change is stored, or nothing of it: here it is what others are told that is not.
    ["an end", "changed", 3, ends],
  ] as const satisfies readonly (readonly [string, string, number, () => Promise<Ask>])[])
    for (const [n, death] of strikes.deaths(`${kinds}.${kind}`).entries()) {
      const change = await make();
      await strikes.dies(bench, death, change, 500, { of: context });
      await again(`${name} after a death at ${death[0]}`, change, n === 0 ? count : 0);
    }
  const [[, inserted]] = strikes.deaths(`${kinds}.previewed`);
  const left = await ask(bench, "preview", card);
  await strikes.leaves(bench, inserted, left, 2, { of: context });
  await again("a preview of a caller who left", left, 0);
  await bench.sync();
}

/** Everything stored on both sides, and nothing private in what the native host tells others. */
export async function paymentsStored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  await bench.sync();
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["marketplace_offer_payment_authorizations", "account_id"],
    ["marketplace_buyer_payment_instruments", "account_id, instrument_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // The seeds have a listing with one of its events gone.
  await strikes.gaps(bench, context, 1);
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/offer-payment/commands"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, "pm_1"])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function paymentRaces(bench: Bench) {
  const crowd = (name: string, change: () => Ask, count: (done: number) => number = () => 3) =>
    strikes.crowd(bench, name, [200, 409], strikes.times(change), count, context);
  for (let round = 0; round < 3; round += 1) {
    const [last, source] = [await version(bench), await another(bench)];
    const answers = await crowd(
      "many previews",
      () => send(bench, wants("preview", last, source)),
      () => 2,
    );
    const told = answers.find(({ status }) => status === 200)!;
    const { previewId } = told.json<{ preview: { previewId: string } }>().preview;
    const consent = wants("authorize", last + 1, agreed(previewId));
    // One operation under as many names is done once, and each name is kept that was told of it.
    const names = () => send(bench, { ...consent, attemptId: attempt() });
    await crowd("one consent by many names", names, (done) => 2 + done);
    const end = send(bench, wants("revoke", last + 3));
    await crowd("one end many times", () => end);
  }
  await strikes.gaps(bench, context, 1);
}
