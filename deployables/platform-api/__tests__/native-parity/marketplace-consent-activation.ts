import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id } from "./callers";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { gateKey } from "./marketplace-policies";
import { contextOf } from "./marketplace-histories";
import { activated, consentStream, deactivated, tellConsent, type Told } from "./marketplace-offers";
import { align, context, doors, refused, says, storing, tell } from "./marketplace-review-told";
import type { Row } from "./marketplace-words";
import * as strikes from "./marketplace-strikes";
import { minute } from "./times";

const operator = "platform admin";
const path = "/policies/offer-payment-consent/activate";
const policyKey = "marketplace.offer-payment-consent";
const text = "offer-automatic-charge-v1";
const words = "sha256:1c10af9da4e7b3391e1e73592f044923de01305fa9792e4ed26e4dfb2b32f680";
const authority = "platform-policy.consent-activation-authority";
const conflict = { status: 409 };
const at = "2026-12-01T00:00:00.000Z";
const registration = {
  contextName: context,
  schemaSummary: "{ approvedConsentVersion: null or an offer-automatic-charge-v<N> version }",
  registeredAt: at,
};
const registered: Told = ["registered", { policyKey, registration }];

const send = (bench: Bench, body: unknown): Ask => bench.at(path, operator, { method: "POST", body });
const asked = (documentId: string, more: Row = {}): Row => ({
  documentId,
  version: text,
  contentFingerprint: words,
  ...more,
});

/** The operator signed in so long ago, to be let in here for a while. */
async function signedIn({ databases }: Bench, since: number) {
  const began = new Date(Date.now() - since).toISOString();
  for (const side of sides)
    await databases
      .on(side, "auth")
      .query(
        "UPDATE event_store_events SET recorded_at = $1 WHERE event_type = 'auth.session.started' AND payload->>'userId' = $2",
        [began, id("usr", 9)],
      );
}

let made = 0;
type Fact = readonly [kind: "created" | "revised", payload: Row];
const approving = (approvedConsentVersion: unknown, more: Row = {}) => ({ value: { approvedConsentVersion, ...more } });
/** A document with these events, the same on both sides. */
async function document(bench: Bench, ...facts: readonly Fact[]): Promise<string> {
  const one = id("pol", 7_000 + (made += 1));
  const told = facts.map(([kind, payload]) => {
    const whole = {
      documentId: one,
      policyKey,
      status: "inactive",
      effectiveFrom: at,
      effectiveUntil: null,
      ...payload,
    };
    return [`platform-policy.document.${kind}`, whole] as const;
  });
  await tell(bench, `platform-policy.document-${one}`, told);
  return one;
}
const right = (bench: Bench) => document(bench, ["created", approving(text)]);

/** Takes streams away on both sides, as if nothing had been said in them. */
async function forget({ databases }: Bench, ...streams: readonly string[]) {
  for (const side of sides)
    for (const table of ["event_store_events", "event_store_streams"])
      await databases.on(side, context).query(`DELETE FROM ${table} WHERE stream_id = ANY($1)`, [streams]);
}

/** Only this was ever said of the text. */
async function only(bench: Bench, ...history: readonly Told[]) {
  await forget(bench, consentStream);
  await align(bench);
  if (history.length > 0) for (const side of sides) await tellConsent(bench.databases.on(side, context), 0, history);
}
/** Of the version after this one. */
const later = "offer-automatic-charge-v2";
const ended = [registered, activated(text), deactivated(text)] as const;

export async function consentCallers(bench: Bench) {
  await signedIn(bench, 0);
  await everyCaller(bench, "platform-policy.manage", [["POST", path, 400]]);
  const one = await right(bench);
  await signedIn(bench, 16 * minute);
  const late = "recent_authentication_required";
  for (const body of [asked(one), {}])
    for (const door of ["front", "back"] as const)
      await refused(bench, `long after a sign-in, ${door}`, late, send(bench, body), { status: 403, door });
  await signedIn(bench, 14 * minute);
  await refused(bench, "a while after a sign-in", "invalid_activation_input", send(bench, {}));
}

/** What names no published text, and documents that do not approve it. */
export async function consentRefusals(bench: Bench) {
  await signedIn(bench, 0);
  const one = await right(bench);
  await only(bench, ...ended);
  const documents = [
    ["another policy's document", "document_policy_mismatch", ["created", { ...approving(text), policyKey: gateKey }]],
    ["a document of another name", "document_policy_mismatch", ["created", { ...approving(text), documentId: one }]],
    ["a document without a name", "document_not_found", ["created", { ...approving(text), documentId: null }]],
    ["a document that was never made", "document_not_found", ["revised", approving(text)]],
    ["a document that approves nothing", "document_invalid", ["created", approving(null)]],
    ["a document that approves another", "document_invalid", ["created", approving(later)]],
    ["a document that approves no version", "document_invalid", ["created", approving("v1")]],
    ["a document that says more", "document_invalid", ["created", approving(text, { note: 1 })]],
    ["a document without a value", "document_invalid", ["created", {}]],
  ] as const satisfies readonly (readonly [string, string, Fact])[];
  const seeded: [string, string, string][] = [];
  for (const [name, code, fact] of documents) seeded.push([name, code, await document(bench, fact)]);
  const taken = await document(bench, ["created", approving(text)], ["revised", approving(null)]);
  seeded.push(["a document that approves it no more", "document_invalid", taken]);
  seeded.push(["no document", "document_not_found", "pol_nobody"]);
  const odd = await right(bench);
  await tell(bench, `platform-policy.document-${odd}`, [["marketplace.parity.odd", {}]], 1);

  await storing(bench, "texts that are refused", 0, async () => {
    for (const body of ["", "{", "null", "[]", "7", '"text"', "{}"])
      await refused(bench, `a text of ${body}`, "invalid_activation_input", send(bench, body));
    for (const [name, value] of [
      ...["", "v1", "offer-automatic-charge-v0", "offer-automatic-charge-v01", `${text}\n`, 1, null].map(
        (version) => ["version", version] as const,
      ),
      ["version", `offer-automatic-charge-v${"1".repeat(41)}`],
      ...["", "-a", "a/b", "a b", "a\0", "\u{1f409}", "a".repeat(65), 7, [one]].map(
        (documentId) => ["documentId", documentId] as const,
      ),
      ...["", words.toUpperCase(), words.slice(7), `${words}0`, 7].map(
        (fingerprint) => ["contentFingerprint", fingerprint] as const,
      ),
      ["note", 1],
      ["note", null],
      ["documentId", undefined],
    ] as const)
      await refused(
        bench,
        `a text with the ${name} ${JSON.stringify(value)?.slice(0, 40)}`,
        "invalid_activation_input",
        send(bench, asked(one, { [name]: value })),
      );
    for (const door of ["front", "back"] as const) {
      const not = (name: string, code: string, body: Row) =>
        refused(bench, `${name}, ${door}`, code, send(bench, body), { ...conflict, door });
      await not("a version nobody published", "publication_version_mismatch", asked(one, { version: later }));
      const others = { contentFingerprint: `sha256:${"a".repeat(64)}` };
      await not("other words", "publication_fingerprint_mismatch", asked(one, others));
      for (const [name, code, documentId] of seeded) await not(name, code, asked(documentId));
      const status = { status: 503, door };
      await refused(bench, `an odd document, ${door}`, "activation_unavailable", send(bench, asked(odd)), status);
    }
  });
  // No page can be made of some of them.
  const gone = [...seeded.map(([, , documentId]) => documentId), odd];
  await forget(bench, ...gone.map((documentId) => `platform-policy.document-${documentId}`));
  await align(bench);
}

/** One version put in force, which stores this many events. The same again is refused. */
async function put(bench: Bench, name: string, count: number, right: Row, door: Door, documentId: string) {
  const { compare } = bench;
  const first: Answers = await storing(bench, name, count, () =>
    compare.same(name, 200, send(bench, asked(documentId)), { door }),
  );
  says(bench, name, first, { status: "active", activeVersion: text, activeDocumentId: documentId, ...right });
  await storing(bench, `${name}, again`, 0, async () => {
    for (const door of ["front", "back"] as const)
      await refused(bench, `${name}, again, ${door}`, "version_not_newer", send(bench, asked(documentId)), {
        ...conflict,
        door,
      });
  });
}

/** Every state a text can be in before a version of it is put in force. */
export async function consentsActivated(bench: Bench) {
  await signedIn(bench, 0);
  const one = await right(bench);
  for (const [here, there] of doors) {
    await only(bench);
    await put(bench, `the first version, ${here}`, 2, { activationCount: 1, authorityVersion: 2 }, here, one);
    for (const side of sides) await tellConsent(bench.databases.on(side, context), 2, [deactivated(text)]);
    await put(bench, `a version after its end, ${there}`, 1, { activationCount: 2, authorityVersion: 4 }, there, one);
    await only(bench, registered);
    const revised = await document(bench, ["created", approving(null)], ["revised", approving(text)]);
    await put(bench, `a registered text, ${here}`, 1, { activationCount: 1, authorityVersion: 2 }, here, revised);
  }
  for (const [name, code, ...history] of [
    ["a version older than the one in force", "version_not_newer", registered, activated(later)],
    ["a version beside one without a number", "version_not_newer", registered, activated("first")],
    [
      "a text registered in other words",
      "registration_conflict",
      ["registered", { policyKey, registration: { ...registration, schemaSummary: "parity" } }],
    ],
  ] as const satisfies readonly (readonly [string, string, ...Told[]])[]) {
    await only(bench, ...history);
    await storing(bench, name, 0, async () => {
      for (const door of ["front", "back"] as const)
        await refused(bench, `${name}, ${door}`, code, send(bench, asked(one)), { ...conflict, door });
    });
  }
  // Nothing is decided about a text whose history says what no command writes.
  const [kind, told] = activated(text);
  const other = "identity.terms-of-service-active-version";
  const saying = (more: Row): Told => [kind, { ...told, activation: { ...(told?.activation as Row), ...more } }];
  for (const [name, ...history] of [
    ["another policy's text", ["registered", { policyKey: other, registration }]],
    ["another policy's version", registered, [kind, { ...told, policyKey: other }]],
    ["a version that says more", registered, saying({ note: 1 })],
    ["a version without a document", registered, saying({ documentId: null })],
    ["a version of no time", registered, saying({ activatedAt: "soon" })],
    ["an event nobody knows", registered, ["parity", {}]],
    ["a version before its text", activated(text)],
  ] as const satisfies readonly (readonly [string, ...Told[]])[]) {
    await only(bench, ...history);
    await storing(bench, name, 0, async () => {
      for (const door of ["front", "back"] as const) {
        const status = { status: 503, door };
        await refused(bench, `${name}, ${door}`, "activation_unavailable", send(bench, asked(one)), status);
      }
    });
  }
  // A version without a number is no version to come after, and what is in force is told to buyers at once.
  await only(bench, ...ended);
  await put(bench, "the version that stays", 1, { activationCount: 2 }, "front", one);
}

/** Somebody else changes the document or the text between the read and the write. */
export async function consentsHeldUp(bench: Bench) {
  await signedIn(bench, 0);
  const { compare, databases } = bench;
  type Hold = (client: PgPoolClient, side: Side) => Promise<unknown>;
  const append =
    (streamId: string, expectedVersion: number, eventType: string, payload: Row = {}): Hold =>
    (client, side) => {
      const store = createPostgresEventStore({ pool: databases.on(side, context) });
      return store.appendToStreamsInTransaction(client, [
        {
          streamId,
          expectedVersion,
          context: contextOf(accounts.platform),
          events: [{ eventType, payload }],
        } as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1][number],
      ]);
    };
  const [kind, activation] = activated(text);
  const of = (one: string) => `platform-policy.document-${one}`;
  for (const [name, hold, status] of [
    ["its document's change", (one) => append(of(one), 1, "platform-policy.document.revised", approving(null)), 409],
    ["another activation", () => append(consentStream, 3, `${authority}.${kind}`, activation), 409],
    [
      "a wait for its document",
      (one) => (client) => client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [of(one)]),
      200,
    ],
  ] as const satisfies readonly (readonly [string, (one: string) => Hold, number])[]) {
    await only(bench, ...ended);
    const one = await right(bench);
    await held.blocking(
      bench,
      hold(one),
      async (release) => {
        const ask = send(bench, asked(one));
        const label = `a version beside ${name}`;
        const answer =
          status === 200
            ? compare.same(label, status, ask)
            : refused(bench, label, "activation_concurrency_conflict", ask, { status });
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await align(bench);
  }
}

/** The host dies while a version is stored, or when all of it is, and a caller leaves before the answer. */
export async function consentsBroken(bench: Bench) {
  await signedIn(bench, 0);
  const { compare } = bench;
  const one = await right(bench);
  const ask = send(bench, asked(one));
  const [atEvent, atCommit] = strikes.deaths(`${authority}.activated`);
  await only(bench);
  await strikes.dies(bench, atEvent, ask, 503);
  // It is registered by now, and nothing is in force.
  await storing(bench, "a version after a death at the event", 1, () =>
    compare.same("a version after a death at the event", 200, ask),
  );
  await only(bench, ...ended);
  await strikes.dies(bench, atCommit, ask, 503);
  await refused(bench, "a version after a death at the commit", "version_not_newer", ask, conflict);
  await only(bench, ...ended);
  await strikes.leaves(bench, atEvent[1], ask, 1);
  await refused(bench, "a version of an operator who left", "version_not_newer", ask, conflict);

  for (let round = 0; round < 3; round += 1) {
    await only(bench, ...(round === 0 ? [] : ended));
    const asks = strikes.times(() => ask);
    await strikes.crowd(bench, "one version many times", [200, 409], asks, () => (round === 0 ? 2 : 1));
  }
  await only(bench, registered, activated(text));
}
