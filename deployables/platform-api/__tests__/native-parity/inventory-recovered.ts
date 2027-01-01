import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { trap } from "./collections-failures";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { align, blocking, committing, inserted, waiting } from "./identity-attempts";
import { count, says } from "./inventory-locations";
import { returns } from "./inventory-reads";
import { cutOff } from "./inventory-returns";
import { contextOf, event, stockUp } from "./inventory-stock";
import { card, cards, product } from "./inventory-words";

const kind = (name: string) => `inventory.recovered-item.${name}.v1`;

/** What an operator found out. None of it may be logged. */
export const unlogged = ["Rosewood photo 7", "Maren signed it"] as const;
const [photo, signed] = unlogged;

type Body = Readonly<Record<string, unknown>>;
type Door = "front" | "back";

/** The cards of each phase. */
const at = {
  refused: 1,
  sold: 2,
  returned: 4,
  lost: 6,
  merged: 8,
  damaged: 10,
  held: 11,
  cut: 12,
  crowded: 13,
} as const;
const last = 14;
export const cardId = (n: number) => id("rcv", 60 + n);
export const streamOf = (n: number) => `inventory.recovered-item-${cardId(n)}`;
const then = "2026-12-20T10:00:00.000Z";

const arrived = new WeakSet<Bench>();

/** Stores cards that came back to the facility on both sides, once. */
export async function arrive(bench: Bench) {
  await stockUp(bench);
  if (arrived.has(bench)) return;
  arrived.add(bench);
  for (const side of sides) {
    const store = createPostgresEventStore({ pool: bench.databases.on(side, "inventory") });
    for (let n = 1; n <= last; n += 1) {
      const payload = {
        recoveredItemId: cardId(n),
        returnShipmentId: id("rsh", 60 + n),
        remedyId: id("rem", 60 + n),
        custodyLocationId: "facility:desk",
        custodyIdentifier: `bin-${n}`,
        evidenceReferences: [photo],
        intakeDisposition: "completed",
        // Each of these alone keeps a card from being known.
        hasDiscrepancy: n % 3 === 1,
        observedItemReference: n % 3 === 2 ? null : "seen",
        policyVersion: "v1",
        receivedAt: then,
      };
      await store.appendToStream({
        streamId: streamOf(n),
        expectedVersion: "no_stream",
        events: [event(kind("created"), payload)],
        context: contextOf(accounts.platform),
      });
    }
  }
  await bench.sync();
}

const everywhere = async ({ databases }: Bench, sql: string) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql);
};

const send = (bench: Bench, n: number | string, body: unknown, caller: CallerName = "platform admin") =>
  bench.at(`${returns}/${typeof n === "string" ? n : cardId(n)}/actions`, caller, { method: "POST", body });
const act = (bench: Bench, n: number | string, intent: unknown, more: Body = {}) =>
  send(bench, n, {
    intent,
    evidenceReferences: [` ${photo} `, photo, "", 5, signed],
    policyVersion: "v1",
    reason: signed,
    reasonCode: "high-value",
    ...more,
  });

const known = {
  catalogItemId: card(cards.plain),
  productId: product(cards.plain),
  selectedOptions: [{ dimensionId: " form ", optionId: "raw", more: 1 }],
};
const grade = { conditionGrade: "nm" };
const real = { outcome: "authentic", reviewReference: "rev_1" };
const ours = {
  legalOwner: "platform",
  authorityKind: "terms-acceptance",
  allowedDispositions: ["platform-resale", "platform-resale", " donation", 5, "return-to-buyer"],
};
const sell = { disposition: "platform-resale", storageLocationId: "loc_1" };
const proceeds = {
  recoveryType: "resale-proceeds",
  grossAmount: " 12.5",
  costAmount: "0",
  currencyCode: "usd",
};

/** Does the same with a card on both sides, and looks at what it is by then. */
async function done(bench: Bench, name: string, ask: Ask, version: number, status: string, door: Door = "front") {
  const answers = await bench.compare.same(name, 200, ask, { door });
  for (const word of [`"version":${version}`, `"status":"${status}"`]) says(bench, name, answers, word);
  return answers;
}

export async function refused(bench: Bench) {
  await arrive(bench);
  const { compare } = bench;
  const n = at.refused;
  const before = await count(bench);
  const [noAction, noValue] = ["Unsupported recovered item action.", "Unsupported recovered value type."];
  const noTime = "Identification must record a timestamp.";
  const noEvidence = "Recovered item actions require evidence.";
  const noOwner = "Disposition authority legal owner is unsupported.";
  for (const [name, ask, word] of [
    ["in a list", send(bench, n, []), noAction],
    ["in a text", send(bench, n, '"identify"'), noAction],
    ["of nothing", send(bench, n, {}), noAction],
    ["nobody knows", act(bench, n, "sell"), noAction],
    ["in capitals", act(bench, n, "Identify"), noAction],
    ["that is a list", act(bench, n, ["identify"]), noAction],
    ["of a value nobody knows", act(bench, n, "record-value", { ...proceeds, recoveryType: "found" }), noValue],
    ["of a value of no kind", act(bench, n, "record-value"), noValue],
    ["on a card nobody has", act(bench, "rcv_nobody", "identify", known), "Recovered item must exist first."],
    ["that names no card", act(bench, n, "identify"), "Catalog item id is required."],
    ["that names no product", act(bench, n, "identify", { ...known, productId: " " }), "Product id is required."],
    [
      "that names no dimension",
      act(bench, n, "identify", { ...known, selectedOptions: [5] }),
      "Selected option dimension is required.",
    ],
    [
      "that names no option",
      act(bench, n, "identify", { ...known, selectedOptions: [{ dimensionId: "form" }] }),
      "Selected option is required.",
    ],
    ["without evidence", act(bench, n, "identify", { ...known, evidenceReferences: [" ", 5] }), noEvidence],
    ["with evidence in a text", act(bench, n, "identify", { ...known, evidenceReferences: photo }), noEvidence],
    ["in a year", act(bench, n, "identify", { ...known, occurredAt: "2026" }), noTime],
    ["on a day there is not", act(bench, n, "identify", { ...known, occurredAt: "2026-02-30" }), noTime],
    ["in words", act(bench, n, "identify", { ...known, occurredAt: "Dec 20, 2026" }), noTime],
    ["that grades a card nobody knows", act(bench, n, "inspect", grade), "must be identified before"],
    ["that asks to look closer too early", act(bench, n, "require-authenticity-review"), "Inspection must complete"],
    ["that nobody asked for", act(bench, n, "complete-authenticity-review", real), "was not required by policy."],
    ["for an owner nobody knows", act(bench, n, "record-authority", { ...ours, legalOwner: "me" }), noOwner],
    [
      "for a reason nobody knows",
      act(bench, n, "record-authority", { ...ours, authorityKind: "" }),
      "Disposition authority kind is unsupported.",
    ],
    [
      "that allows nothing",
      act(bench, n, "record-authority", { ...ours, allowedDispositions: ["keep"] }),
      "must allow at least one action.",
    ],
    [
      "that allows it by no policy",
      act(bench, n, "record-authority", { ...ours, policyVersion: "" }),
      "authority policy version is required.",
    ],
    [
      "that does what nobody knows",
      act(bench, n, "decide-disposition", { disposition: "keep" }),
      "Unsupported recovered item disposition.",
    ],
    ["nobody may do yet", act(bench, n, "decide-disposition", sell), "requires explicit ownership"],
    ["that sold what is still here", act(bench, n, "record-value", proceeds), "requires a recorded disposition."],
    ["that names no shipment", act(bench, n, "correct-source"), "Corrected return shipment is required."],
    [
      "that names no reason",
      act(bench, n, "correct-source", { correctedReturnShipmentId: "rsh_1", reason: "" }),
      "Source correction reason is required.",
    ],
    ["that names no other card", act(bench, n, "merge"), "Canonical recovered item is required."],
    [
      "that names the card itself",
      act(bench, n, "merge", { canonicalRecoveredItemId: cardId(n) }),
      "Recovered item cannot merge into itself.",
    ],
  ] as const) {
    const title = `an action ${name}`;
    says(bench, title, await compare.same(title, 400, ask), word);
  }
  await compare.same(
    "an action that cannot be stored",
    500,
    act(bench, n, "identify", { ...known, productId: "a\u0000b" }),
  );
  for (const [name, body] of [
    ["in a body that is no JSON", "{"],
    ["in no body", ""],
    ["of null", "null"],
    ["of a text", '"identify"'],
    ["of a number", "1"],
    ["of a list", []],
  ] as const) {
    const title = `an action ${name}`;
    says(bench, title, await compare.same(title, 400, send(bench, n, body)), noAction);
  }
  const half = '{"intent":"identify","productId":"\\ud800"}';
  const { text } = await compare.alone("an action of half a character", "native", send(bench, n, half), "front", 400);
  compare.note("an action of half a character", text.includes(noAction) ? null : `says ${text}`);
  for (const selectedOptions of [[null], [1], [{ optionId: "x" }]]) {
    const title = `an action with the option ${JSON.stringify(selectedOptions)}`;
    const ask = act(bench, n, "identify", { ...known, selectedOptions });
    says(bench, title, await compare.same(title, 400, ask), "Selected option dimension is required.");
  }
  compare.note("refused actions", (await count(bench)) === before ? null : "stored events");
  await align(bench, "inventory");
}

export async function callers(bench: Bench) {
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const turned = refusal(caller, "recovered-inventory.manage");
    for (const [what, body] of [
      ["an action", { intent: "identify" }],
      ["an action nobody knows", {}],
    ] as const)
      await bench.compare.same(
        `${what} by ${name}`,
        turned ?? 400,
        send(bench, "rcv_nobody", body, name as CallerName),
      );
  }
}

/** Every way a card may go, half of them at either host. */
export async function followed(bench: Bench) {
  await arrive(bench);
  const { compare } = bench;
  const refuse = async (name: string, ask: Ask, word: string) =>
    says(bench, name, await compare.same(name, 400, ask), word);
  const doors: readonly Door[] = ["front", "back"];
  for (const [index, door] of doors.entries()) {
    let n: number = at.sold + index;
    let version = 1;
    const step = (intent: string, more: Body, status: string, events = 1) => {
      version += events;
      return done(bench, `card ${n}: ${intent}, ${door}`, act(bench, n, intent, more), version, status, door);
    };
    await step("identify", { ...known, occurredAt: "2026-12-20 10:00" }, "quarantined");
    await step("inspect", { ...grade, occurredAt: "2026-12-20T10:00:00.123456789+05:30" }, "inspection-complete");
    await step("require-authenticity-review", {}, "authenticity-review");
    await step("record-authority", ours, "authenticity-review");
    const unsure = "Authenticity review must be complete and authentic before resale.";
    await refuse(`card ${n} before anybody looked closer`, act(bench, n, "decide-disposition", sell), unsure);
    await step("complete-authenticity-review", { ...real, outcome: "inconclusive" }, "inspection-complete");
    await refuse(`card ${n} when nobody is sure`, act(bench, n, "decide-disposition", sell), unsure);
    await step("complete-authenticity-review", real, "inspection-complete");
    await step("record-authority", ours, "ready-for-disposition");
    await refuse(
      `card ${n} in no place`,
      act(bench, n, "decide-disposition", { ...sell, storageLocationId: 5 }),
      "Resale requires an Inventory custody location.",
    );
    for (const [name, more] of [
      ["for what is not allowed", { disposition: "donation" }],
      ["by another policy", { ...sell, policyVersion: "v2" }],
    ] as const)
      await refuse(`card ${n} ${name}`, act(bench, n, "decide-disposition", more), "requires explicit ownership");
    await refuse(
      `card ${n} for no reason`,
      act(bench, n, "decide-disposition", { ...sell, reasonCode: "" }),
      "Disposition reason is required.",
    );
    await step("decide-disposition", sell, "sellable", 2);
    for (const [intent, more, word] of [
      ["identify", known, "A disposed recovered item cannot be reidentified."],
      ["decide-disposition", sell, "is already terminal or approved."],
      ["correct-source", { correctedReturnShipmentId: "rsh_1" }, "cannot change its intake source."],
      ["merge", { canonicalRecoveredItemId: "rcv_1" }, "A terminal disposition cannot be merged."],
      ["record-value", { ...proceeds, recoveryId: "" }, "Recovery id is required."],
      ["record-value", { ...proceeds, recoveryId: "x", currencyCode: "" }, "Recovery currency is required."],
      ["record-value", { ...proceeds, recoveryId: "x", grossAmount: "0.0" }, "A recovery posting cannot be zero."],
    ] as const)
      await refuse(`card ${n}, which is for sale: ${word}`, act(bench, n, intent, more), word);
    const sold = { ...proceeds, recoveryId: `rec_${n}` };
    await step("record-value", sold, "sellable");
    await step("record-value", sold, "sellable", 0);
    const words = { ...sold, grossAmount: "0012.50", currencyCode: "USD", evidenceReferences: [] };
    await step("record-value", words, "sellable", 0);
    for (const more of [{ costAmount: "0.01" }, { recoveryType: "carrier-claim" }, { currencyCode: "EUR" }])
      await refuse(
        `card ${n} sold otherwise`,
        act(bench, n, "record-value", { ...sold, ...more }),
        "Recovery id was reused with different value terms.",
      );
    for (const costAmount of ["-1", "1.234", "", "10000000000.00", "1e3", 5]) {
      const title = `card ${n} sold for ${costAmount}`;
      const ask = act(bench, n, "record-value", { ...sold, recoveryId: "y", costAmount });
      says(bench, title, await compare.same(title, 400, ask), "Enter the amounts in dollars and cents.");
    }
    await step("record-value", { ...sold, recoveryId: `fee_${n}`, recoveryType: "disposition-cost" }, "sellable");
    // Some of it may still be told of a card that is gone.
    await step("inspect", grade, "inspection-complete");

    [n, version] = [at.returned + index, 1];
    await step(
      "record-authority",
      { ...ours, legalOwner: "buyer" },
      n % 3 === 0 ? "quarantined" : "awaiting-identification",
    );
    const back = { disposition: "return-to-buyer" };
    await refuse(`card ${n} to nobody`, act(bench, n, "decide-disposition", back), "requires its target account.");
    await step("decide-disposition", { ...back, targetAccountId: " acc_1 " }, "transferred", 2);

    [n, version] = [at.lost + index, 1];
    await step("decide-disposition", { disposition: "lost-unresolved", policyVersion: "" }, "disposed", 2);

    [n, version] = [at.merged + index, 1];
    const source = { correctedReturnShipmentId: ` rsh_${n} ` };
    await step("correct-source", source, n % 3 === 0 ? "quarantined" : "awaiting-identification");
    await step("merge", { canonicalRecoveredItemId: cardId(at.sold) }, "merged");
    const over = "A merged recovered item cannot be changed.";
    await refuse(`card ${n}, which is another by now`, act(bench, n, "identify", known), over);
  }
  await bench.sync();
  for (let n = 1; n <= last; n += 1)
    await compare.same(`card ${n} as it is by now`, 200, bench.at(`${returns}/${cardId(n)}`, "platform admin"));
  await align(bench, "inventory");
}

/** Somebody else is first, or an event is one that nobody knows. */
export async function heldUp(bench: Bench) {
  await arrive(bench);
  const { compare, databases } = bench;
  const n = at.damaged;
  const kindOf = (to: string) =>
    everywhere(bench, `UPDATE event_store_events SET event_type = '${to}' WHERE stream_id = '${streamOf(n)}'`);
  await kindOf(kind("polished"));
  await compare.same("a card with an event nobody knows", 500, act(bench, n, "identify", known));
  await kindOf(kind("created"));
  await done(bench, "a card all of whose events are known", act(bench, n, "identify", known), 2, "quarantined");

  const inspected = {
    conditionGrade: "lp",
    inspectedByUserId: id("usr", 9),
    evidenceReferences: [photo],
    inspectedAt: then,
  };
  const first = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, "inventory") }).appendToStreamsInTransaction(client, [
      {
        streamId: streamOf(at.held),
        expectedVersion: 1,
        context: contextOf(accounts.platform),
        events: [event(kind("inspection-completed"), inspected)],
      },
    ]);
  await blocking(
    bench,
    first,
    async (free) => {
      const title = "an action somebody else is ahead of";
      const asked = compare.same(title, 409, act(bench, at.held, "identify", known));
      await waiting(bench, "inventory");
      await free();
      says(bench, title, await asked, '"code":"conflict"');
    },
    "inventory",
  );
  await align(bench, "inventory");
  await done(bench, "an action after somebody else's", act(bench, at.held, "identify", known), 3, "quarantined");
}

/** The host dies before or while an action is committed, and it is asked for again. An action has no name. */
export async function failures(bench: Bench) {
  await arrive(bench);
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  const n = at.cut;
  let version = 1;
  const allowed = { ...ours, legalOwner: "buyer" };
  await done(
    bench,
    "a card before the crash",
    act(bench, n, "record-authority", allowed),
    (version += 1),
    "quarantined",
  );
  const back = act(bench, n, "decide-disposition", { disposition: "return-to-buyer", targetAccountId: "acc_1" });
  for (const [word, ask, write, isStored] of [
    ["at its event", act(bench, n, "identify", known), inserted(kind("identified")), false],
    ["at its commit", act(bench, n, "identify", known), committing(kind("identified")), true],
    ["between its events", back, inserted(kind("transferred")), false],
  ] as const) {
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    const elsewhere = `an action that is cut off ${word}, on the other side`;
    await compare.alone(elsewhere, "typescript", ask, "front", isStored ? 200 : 500);
    await cutOff(bench, `an action ${word}`, ask);
    for (const drop of undo) await drop();
    await align(bench, "inventory");
    await bench.restart();
    const isLast = ask === back;
    version += (isStored ? 1 : 0) + (isLast ? 2 : 1);
    const title = `an action that was cut off ${word}, asked for again`;
    await done(bench, title, ask, version, isLast ? "transferred" : "quarantined");
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await arrive(bench);
  const { compare } = bench;
  const n = at.crowded;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const all = async (name: string, ask: Ask, allowed: readonly number[]) => {
    const answers = await atOnce(bench, name, allowed, Array<Ask>(12).fill(ask));
    return answers.filter(({ status }) => status === 200);
  };
  const events = (name: string) =>
    count(bench, `event_store_events WHERE stream_id = '${streamOf(n)}' AND event_type = '${kind(name)}'`);

  const found = await all("one card many find out about", act(bench, n, "identify", known), [200, 409]);
  must("one card many find out about", await events("identified"), found.length);
  const lost = act(bench, n, "decide-disposition", { disposition: "lost-unresolved" });
  const gone = await all("one card many give up", lost, [200, 400, 409]);
  must("one card many give up: answers", gone.length, 1);
  must("one card many give up: decisions", await events("disposition-decided"), 1);
  must("one card many give up: ends", await events("disposed"), 1);
  const claim = act(bench, n, "record-value", { ...proceeds, recoveryId: "rec_1" });
  await all("one value many times", claim, [200, 409]);
  must("one value many times", await events("value-reported"), 1);
}
