import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { sameKept, throwAway } from "./agent-call-logs";
import { expected, same, say, wrong } from "./agent-calls";
import { before, during, throughMemberships } from "./agent-operators";
import { content, internal, invalid, is, nobody, statusOf, unavailable, underSettings, without } from "./agent-reads";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask, Door } from "./compare";
import type { Side } from "./databases";
import { after, custodyOf, evidence, fine, keepPictures } from "./fulfillment-evidence";
import { savedPreferences, type Stored } from "./fulfillment-histories";
import { facilities, fresh, open, openTracking, streamOf, unnamed, unnamedStream } from "./fulfillment-returns";
import * as held from "./identity-attempts";
import { ago, day, hour } from "./times";
import { context as by } from "./user-history";

export { logs } from "./agent-reads";

type Row = Readonly<Record<string, unknown>>;
type Headers = Readonly<Record<string, string>>;

const context = "fulfillment";
const ship = "fulfillment.update-channel-shipping-preferences";
const take = "fulfillment.complete-return-intake";
const correct = "fulfillment.correct-return-intake";
const record = "fulfillment.record-unidentified-return-package";
const reconcile = "fulfillment.reconcile-unidentified-return-package";

/** What somebody agrees to, in the words of each. */
const sentences = {
  [ship]: "Update Channel Shipping Preferences.",
  [take]: "Complete Return Intake.",
  [correct]: "Correct Return Intake.",
  [record]: "Record Unidentified Return Package.",
  [reconcile]: "Reconcile Unidentified Return Package.",
} as const;
type Change = keyof typeof sentences;
const changes = Object.keys(sentences) as readonly Change[];
const ofOperators = [take, correct, record, reconcile] as const satisfies readonly Change[];

const operator = "platform admin";
const doors = ["front", "back"] as const satisfies readonly Door[];
const overtaken = "Expected stream version does not match current version.";
const another = "MCP tool accountId must match the authenticated actor account.";
const noTry = "dryRun is not supported for return-intake MCP writes.";
const notExpected = "Return shipment is not expected at this facility.";
const noReturn = "Return shipment was not found.";
const noParcel = "Unidentified package was not found.";
const notWhole =
  "These shipping settings aren't complete. Nothing was saved. Enter whole cards, and weights to a tenth of an ounce.";
const tooMuch =
  "One of these settings is outside what letters and parcels allow. Nothing was saved. Check the limits for each setting.";
const changed =
  "Someone else changed these settings. Your change wasn't saved. Check the current settings, then save again.";
const unread = "We couldn't load your shipping settings right now. Try again in a moment.";

const rsh = (n: number) => id("rsh", n);
const urp = (n: number) => id("urp", n);
const parcel: Row = {
  facilityId: facilities.fresh,
  stationId: " station-1\n",
  receivedAt: ago(hour),
  packageCondition: " Intact",
  sealCondition: "BROKEN",
  measuredWeightOunces: 4.5,
  evidence: [evidence.front],
  custodyIdentifier: "\u00a0custody-1 ",
};
const arrival = (n: number, more: Row = {}): Row => ({
  returnShipmentId: rsh(n),
  ...parcel,
  discrepancies: [fine],
  disposition: "completed",
  ...more,
});
const stray = (n: number, more: Row = {}): Row => ({
  unidentifiedPackageId: urp(n),
  ...parcel,
  custodyIdentifier: `\u00a0${custodyOf(n)} `,
  owner: "facility",
  nextAction: " ask ",
  ...more,
});
/** A custody identifier is one parcel's. */
const isOf = (n: number, custody: string) =>
  `Package ${urp(n)} already has the custody identifier ${custody}. Give this package another one.`;
const correction = (n: number, more: Row = {}): Row => ({
  returnShipmentId: rsh(n),
  facilityId: facilities.open,
  correctionId: " first ",
  reason: " Asked for ",
  owner: "facility",
  ...more,
});
const match = (n: number, to: number | string, more: Row = {}): Row => ({
  unidentifiedPackageId: urp(n),
  returnShipmentId: typeof to === "number" ? rsh(to) : to,
  reason: " The label was found ",
  ...more,
});
const saving = (version: number, more: Row = {}): Row => ({ version, preferences: { ...savedPreferences, ...more } });
/** Each with arguments that fit, about nothing that is there or, for what is saved, of a version nobody saw. */
const ofNothing: Readonly<Record<Change, Row>> = {
  [ship]: saving(99, { maxLetterCards: 3 }),
  [take]: arrival(9_999),
  [correct]: correction(9_999),
  [record]: stray(9_999, { evidence: [evidence.missing] }),
  [reconcile]: match(9_999, open.ready),
};
const nothingThere: Readonly<Record<Change, string>> = {
  [ship]: changed,
  [take]: notExpected,
  [correct]: noReturn,
  [record]: "Evidence object was not found.",
  [reconcile]: noParcel,
};

let last = 0;
const next = () => `7b3f0c52-6d1e-4f8a-9b47-${String((last += 1)).padStart(12, "0")}`;
const isOfOperators = (tool: Change) => tool !== ship;

/** All that is sent for a change. What is given stands over what would be said for it. */
const whole = (tool: Change, accountId: string, given: Row): Row => ({
  ...(isOfOperators(tool) ? {} : { accountId }),
  idempotencyKey: next(),
  confirmed: true,
  confirmationText: sentences[tool],
  ...given,
});
const send = (tool: Change, args: Row, headers: Headers): Ask =>
  say("tools/call", { name: tool, arguments: args }, headers);
const accountOf = (name: CallerName) =>
  name === "stranger" ? accounts.stranger : name === operator ? accounts.platform : accounts.owner;
const whoseIs = (tool: Change): CallerName => (isOfOperators(tool) ? operator : "owner");
const asks = ({ fixture }: Bench, tool: Change, given: Row, caller: CallerName = whoseIs(tool)) =>
  send(tool, whole(tool, accountOf(caller), given), fixture.callers[caller].headers);

const count = (bench: Bench) => held.events(bench, "native", context);
let asked = 0;
/** Asks for a change. `wanted` is what it tells, or the words it is refused in, and as many events are `stored`. */
async function change(
  bench: Bench,
  name: string,
  tool: Change,
  given: Row,
  wanted: Row | string,
  stored = typeof wanted === "string" ? 0 : 1,
  caller: CallerName = whoseIs(tool),
) {
  const ask = asks(bench, tool, given, caller);
  const earlier = await count(bench);
  const answers = await same(bench.compare, name, 200, ask, { door: doors[(asked += 1) % 2]! });
  expected(bench, name, answers, typeof wanted === "string" ? wanted : null);
  is(bench, `${name}: its events`, Number(await count(bench)) - Number(earlier), stored);
  if (typeof wanted !== "string") {
    const says = content(answers) ?? {};
    for (const [part, its] of Object.entries(wanted)) is(bench, `${name}: its ${part}`, says[part], its);
  }
  // What was not stored took a place all the same.
  await held.align(bench, context);
}

/** Who may not is told so before anything is looked for, and nothing is there for who may. */
export async function everybody(bench: Bench) {
  keepPictures(bench);
  const earlier = await count(bench);
  for (const name of Object.keys(bench.fixture.callers) as CallerName[])
    for (const tool of changes) {
      const its = `${tool} for ${name}`;
      const isNobody = bench.fixture.callers[name].may === null;
      const status = isNobody
        ? 401
        : isOfOperators(tool)
          ? 200
          : statusOf(bench, name, "fulfillment.manage", "fulfillment:write");
      const answers = await same(bench.compare, its, status, asks(bench, tool, ofNothing[tool], name));
      if (isNobody) expected(bench, its, answers, nobody);
      // Identity says here from the start that this one operates the platform.
      else if (isOfOperators(tool)) expected(bench, its, answers, name === operator ? nothingThere[tool] : unavailable);
      else if (name === "owner") expected(bench, its, answers, nothingThere[tool]);
      else if (wrong(answers) === null || wrong(answers)?.startsWith(internal))
        bench.compare.note(its, `says ${wrong(answers)}`);
    }
  is(bench, "the events of all of them", await count(bench), earlier);
  await held.align(bench, context);
  await sameKept(bench, "what was kept of every caller", 50);
}

/** What does not fit a schema, what is not agreed to, and what somebody only tries. */
export async function misfits(bench: Bench) {
  keepPictures(bench);
  for (const tool of changes) {
    const { headers } = bench.fixture.callers[whoseIs(tool)];
    const fits = whole(tool, accountOf(whoseIs(tool)), ofNothing[tool]);
    const names = Object.keys(fits);
    const optional = ["confirmed", "measuredWeightOunces", ...(tool === correct ? ["owner"] : [])];
    for (const [name, given] of [
      ["more than it takes", { ...fits, more: 1 }],
      ["nothing", {}],
      ...names
        .filter((name) => !optional.includes(name))
        .map((left) => [`no ${left}`, { ...fits, [left]: undefined }] as const),
      ...names.map(
        (odd) => [`another kind of ${odd}`, { ...fits, [odd]: typeof fits[odd] === "number" ? "5" : 5 }] as const,
      ),
      ...names.map((none) => [`null for its ${none}`, { ...fits, [none]: null }] as const),
    ] as const) {
      const its = `${tool} given ${name}`;
      const answers = await same(bench.compare, its, 200, send(tool, given, headers));
      if (!wrong(answers)?.startsWith(invalid)) bench.compare.note(its, `says ${wrong(answers)}`);
    }
    for (const [name, given] of [
      ["other words", { confirmationText: "Yes." }],
      ["no yes", { confirmed: false }],
      ["a key that is none", { idempotencyKey: "take-1" }],
    ] as const) {
      const its = `${tool} with ${name}`;
      const answers = await same(bench.compare, its, 200, asks(bench, tool, { ...ofNothing[tool], ...given }));
      if (wrong(answers) === null) bench.compare.note(its, "is done");
    }
    if (isOfOperators(tool)) await change(bench, `${tool} as a try`, tool, { ...ofNothing[tool], dryRun: true }, noTry);
  }
  await change(bench, "how another ships", ship, { ...ofNothing[ship], accountId: accounts.stranger }, another);
  for (const [tool, name, given] of [
    [ship, "a try", { dryRun: true }],
    [ship, "half a version", { version: 1.5 }],
    [ship, "half a card", { preferences: { ...savedPreferences, maxLetterCards: 1.5 } }],
    [ship, "a service nobody knows", { preferences: { ...savedPreferences, expeditedService: "Express" } }],
    [ship, "three of them", { preferences: { ...savedPreferences, expeditedService: undefined } }],
    [take, "a picture that says more", { evidence: [{ ...evidence.front, more: 1 }] }],
    [take, "a picture of another kind", { evidence: [{ ...evidence.front, contentType: "image/gif" }] }],
    [take, "a picture nobody looked at", { evidence: [{ ...evidence.front, securityScanStatus: "pending" }] }],
    [take, "a find nobody knows", { discrepancies: [{ ...fine, type: "gone" }] }],
    [take, "half a card that was found", { discrepancies: [{ ...fine, quantity: 0.5 }] }],
    [take, "nothing where something was found", { discrepancies: [null] }],
    [correct, "half a version", { expectedVersion: 1.5 }],
  ] as const) {
    const its = `${tool} given ${name}`;
    const answers = await same(bench.compare, its, 200, asks(bench, tool, { ...ofNothing[tool], ...given }));
    if (!wrong(answers)?.startsWith(invalid)) bench.compare.note(its, `says ${wrong(answers)}`);
  }
  await held.align(bench, context);
  await sameKept(bench, "what was kept of misfits", 100);
}

/** How a seller packs and sends channel orders. */
export async function shipping(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const now = { name: "fulfillment.get-channel-shipping-preferences", arguments: { accountId: accounts.owner } };
  const answers = await same(bench.compare, "how they ship now", 200, say("tools/call", now, headers));
  const seen = Number(content(answers)?.version);
  for (const [name, given, words] of [
    ["a version below none", saving(-1), notWhole],
    ["no cards", saving(seen, { maxLetterCards: 0 }), notWhole],
    ["a hundredth of an ounce", saving(seen, { envelopeWeightOunces: 0.75 }), notWhole],
    ["an envelope of nothing", saving(seen, { envelopeWeightOunces: 0 }), notWhole],
    ["too many cards", saving(seen, { maxLetterCards: 9_000 }), `maxLetterCards: ${tooMuch}`],
    ["a heavy envelope", saving(seen, { envelopeWeightOunces: 90 }), `envelopeWeightOunces: ${tooMuch}`],
    ["a heavy box", saving(seen, { parcelPackingWeightOunces: 900 }), `parcelPackingWeightOunces: ${tooMuch}`],
    ["an old version", saving(seen - 1, { maxLetterCards: 9 }), changed],
    ["a later version", saving(seen + 1, { maxLetterCards: 9 }), changed],
  ] as const)
    await change(bench, `${name} for how they ship`, ship, given, words);
  const nine = { maxLetterCards: 9 };
  const saved = { accountId: accounts.owner, saved: true, preferences: { ...savedPreferences, ...nine } };
  await change(bench, "nine cards", ship, saving(seen, nine), { ...saved, version: seen + 1 });
  // What is saved already is no change, whatever its caller saw.
  await change(bench, "nine cards again", ship, saving(seen, nine), { ...saved, version: seen + 1 }, 0);
  await change(bench, "what there was before", ship, saving(seen + 1), { version: seen + 2, saved: true });
  await without(bench, "ordering", "ordering_postage_policy_pages", () =>
    change(bench, "how they ship by rules nobody can read", ship, saving(seen + 2, nine), unread),
  );
  await sameKept(bench, "what was kept of how they ship", 14);
}

/** What was written down wrong about a return. */
export async function corrected(bench: Bench) {
  for (const [name, n, given, words] of [
    ["no facility", open.ready, { facilityId: " ", returnShipmentId: "x" }, "facilityId is required."],
    ["no id", open.ready, { returnShipmentId: " " }, "returnShipmentId must start with rsh_."],
    ["a tracking number", open.ready, { returnShipmentId: openTracking }, "returnShipmentId must start with rsh_."],
    ["another facility", open.ready, { facilityId: facilities.busy, correctionId: "" }, noReturn],
    ["no such return", 9_999, {}, noReturn],
    ["an empty key", open.untaken, { correctionId: " ", reason: "" }, "The correction id is required."],
    [
      "a long key",
      open.untaken,
      { correctionId: "k".repeat(201) },
      "The correction id must be 200 characters or fewer.",
    ],
    [
      "a key with a tab",
      open.untaken,
      { correctionId: "a\tb" },
      "The correction id contains characters that cannot be used.",
    ],
    ["no reason", open.untaken, { reason: " \ufeff" }, "reason is required."],
    ["no history", open.bare, { owner: " " }, "Return shipment must be requested first."],
    ["one that is not there yet", open.untaken, {}, "Facility intake must be completed before it can be corrected."],
    ["nothing new", open.early, { owner: " " }, "A correction must change at least one field."],
    ["one that comes tomorrow", open.early, {}, "An intake correction cannot be earlier than the package's receipt."],
    ["one of another remedy", open.other, {}, "Fact metadata must correlate to the return shipment's remedy."],
    ["an old version", open.ready, { expectedVersion: 1 }, overtaken],
    ["a version below none", open.ready, { expectedVersion: -1 }, overtaken],
    ["an id nobody can read", open.ready, { returnShipmentId: "rsh_\0" }, internal],
    ["a reason no database takes", open.ready, { reason: "a\0b" }, internal],
  ] as const satisfies readonly (readonly [string, number, Row, string])[])
    await change(bench, `a correction with ${name}`, correct, correction(n, given), words);
  const ready = { returnShipmentId: rsh(open.ready) };
  await change(bench, "a correction", correct, correction(open.ready), { ...ready, version: 3 });
  // One that is sent again without its version is another one.
  await change(bench, "the same correction", correct, correction(open.ready), { ...ready, version: 4 });
  const more = { expectedVersion: 4, nextAction: "\nb", custodyIdentifier: " \u{1f409} " };
  const all = correction(open.ready, { ...more, facilityId: ` ${facilities.open}\t` });
  await change(bench, "a correction of everything", correct, all, { ...ready, version: 5 });
  const spaced = correction(open.ready, { returnShipmentId: ` ${rsh(open.ready)} ` });
  await change(bench, "a correction with spaces", correct, spaced, { ...ready, version: 6 });
  await sameKept(bench, "what was kept of corrections", 20);
}

/** Which return a parcel without a name belongs to. */
export async function matched(bench: Bench) {
  const { known, bare, done } = unnamed;
  for (const [name, given, words] of [
    ["no id", match(known, open.ready, { unidentifiedPackageId: "x" }), "unidentifiedPackageId must start with urp_."],
    ["no such parcel", match(9_999, "x"), noParcel],
    ["no return", match(known, " "), "returnShipmentId must start with rsh_."],
    ["a tracking number", match(known, openTracking), "returnShipmentId must start with rsh_."],
    ["another facility's return", match(known, 1, { reason: "" }), notExpected],
    ["no reason", match(known, open.ready, { reason: "\u3000" }), "reason is required."],
    ["no history", match(bare, open.ready), "Unidentified package must be recorded first."],
    ["another return", match(done, open.held), "Package is already reconciled to another return shipment."],
    ["an id nobody can read", match(known, open.ready, { unidentifiedPackageId: "urp_\0" }), internal],
    ["a reason no database takes", match(known, open.ready, { reason: "a\0b" }), internal],
  ] as const)
    await change(bench, `a parcel with ${name}`, reconcile, given, words);
  const its = { unidentifiedPackageId: urp(known), returnShipmentId: rsh(open.ready), version: 2 };
  await change(bench, "a parcel that found its return", reconcile, match(known, open.ready), its);
  await change(bench, "the same once more", reconcile, match(known, open.ready, { reason: "x" }), its, 0);
  await sameKept(bench, "what was kept of parcels that found their return", 10);
}

const altered = "Evidence object does not match its audited metadata.";
/** What is wrong with a picture, wherever it is shown. */
const unshown: readonly (readonly [name: string, picture: Row, words: string])[] = [
  ["a picture of another facility", evidence.open, "Evidence does not belong to this facility intake."],
  ["a picture nobody kept", evidence.missing, "Evidence object was not found."],
  ["a picture that was altered", evidence.altered, altered],
  ["a picture of another length", { ...evidence.front, byteSize: 3 }, altered],
  ["a picture without a time", { ...evidence.front, uploadedAt: " " }, "Evidence upload must record a timestamp."],
  [
    "a picture that ended",
    { ...evidence.front, retentionUntil: ago(2 * day) },
    "Evidence retention must extend beyond upload.",
  ],
  [
    "a picture kept for too long",
    { ...evidence.front, retentionUntil: after(730) },
    "Evidence retention must use the facility intake retention policy.",
  ],
];
const damaged: Row = { ...fine, type: "damaged", evidenceAttachmentIds: [" rie_front "] };

/** Parcels somebody waited for. */
export async function takenIn(bench: Bench) {
  keepPictures(bench);
  const at = fresh.asked;
  const blank = { stationId: " ", receivedAt: "", packageCondition: "", sealCondition: "" };
  for (const [name, n, given, words] of [
    ["no facility", at, { facilityId: "", returnShipmentId: "x" }, "facilityId is required."],
    ["no id", at, { returnShipmentId: "x" }, "returnShipmentId must start with rsh_."],
    ["another facility", at, { facilityId: facilities.open }, notExpected],
    ["no such return", 9_999, { evidence: [evidence.missing] }, notExpected],
    // The pictures come before what else is said, and that before what the return is.
    ["no picture and no station", at, { ...blank, evidence: [evidence.missing] }, "Evidence object was not found."],
    ["no station", at, blank, "stationId is required."],
    ["no time", at, { ...blank, stationId: "s" }, "receivedAt is required."],
    ["no package", at, { packageCondition: " ", sealCondition: "" }, "packageCondition is required."],
    ["no seal", at, { sealCondition: "", custodyIdentifier: "" }, "sealCondition is required."],
    ["nobody who has it", fresh.bare, { custodyIdentifier: " " }, "custodyIdentifier is required."],
    ["no history", fresh.bare, { evidence: [] }, "Return shipment must be requested first."],
    ["one that goes to its seller", fresh.seller, {}, "Only a platform return can be intaken."],
    ["one that goes elsewhere", fresh.elsewhere, {}, "This return shipment is assigned to a different facility."],
    [
      "one that was cancelled",
      fresh.cancelled,
      {},
      "A package received after cancellation or expiry must route to quarantine or manual review.",
    ],
    ...unshown.map(([name, picture, words]) => [name, at, { evidence: [picture] }, words] as const),
    ["no pictures", at, { evidence: [] }, "Facility intake requires at least one custody evidence attachment."],
    ["an odd time", at, { receivedAt: "yesterday" }, "Facility intake must record a receipt timestamp."],
    ["nothing found", at, { discrepancies: [] }, "Intake must record at least one expected or discrepancy state."],
    [
      "damage that is done with",
      at,
      { discrepancies: [fine, damaged] },
      "A discrepancy must route to quarantine or manual review.",
    ],
    ["no weight", at, { measuredWeightOunces: 0 }, "Measured weight must be a positive number when recorded."],
    [
      "an odd package",
      at,
      { packageCondition: "wet" },
      "Package condition must be intact, damaged, opened, empty, or unreadable.",
    ],
    ["a station no database takes", at, { stationId: "a\0b" }, internal],
  ] as const satisfies readonly (readonly [string, number, Row, string])[])
    await change(bench, `a return with ${name}`, take, arrival(n, given), words);
  const its = { returnShipmentId: rsh(at) };
  await change(bench, "a return that arrives", take, arrival(at), { ...its, version: 2, duplicate: false });
  // What is told of it is what was found first.
  const other = arrival(at, { custodyIdentifier: "other" });
  await change(bench, "a return that is seen again", take, other, { ...its, version: 3, duplicate: true });
  const more = arrival(fresh.delivered, {
    packageCondition: "OPENED ",
    sealCondition: "not-applicable",
    measuredWeightOunces: undefined,
    evidence: [evidence.back, evidence.plain, evidence.front],
    disposition: "quarantine",
    discrepancies: [
      { ...fine, notes: " ", expectedItemReference: " card-1 " },
      {
        ...damaged,
        quantity: -3,
        notes: "\u{1f409}",
        evidenceAttachmentIds: ["rie_back", " rie_back", "", "rie_plain"],
      },
    ],
  });
  await change(bench, "a return with everything", take, more, { duplicate: false });
  const late = arrival(fresh.cancelled, { disposition: "quarantine" });
  await change(bench, "a return after it was cancelled", take, late, { version: 4, duplicate: false }, 2);
  await sameKept(bench, "what was kept of returns that arrive", 30);
}

/** Parcels nobody could name. */
export async function recorded(bench: Bench) {
  keepPictures(bench);
  const blank = { stationId: " ", receivedAt: "", packageCondition: "", sealCondition: "", custodyIdentifier: "" };
  for (const [name, given, words] of [
    ["no facility", { facilityId: "", unidentifiedPackageId: "x" }, "facilityId is required."],
    ["no id", { unidentifiedPackageId: "x" }, "unidentifiedPackageId must start with urp_."],
    ["no picture and no station", { ...blank, evidence: [evidence.missing] }, "Evidence object was not found."],
    ["no station", blank, "stationId is required."],
    ["no time", { ...blank, stationId: "s" }, "receivedAt is required."],
    ["no package", { packageCondition: " ", sealCondition: "" }, "packageCondition is required."],
    ["no seal", { sealCondition: "", custodyIdentifier: "" }, "sealCondition is required."],
    ["nobody who has it", { custodyIdentifier: " ", owner: "" }, "custodyIdentifier is required."],
    ["nobody whose it is", { owner: " ", nextAction: "" }, "owner is required."],
    ["nothing to do", { nextAction: " " }, "nextAction is required."],
    ...unshown.map(([name, picture, words]) => [name, { evidence: [picture] }, words] as const),
    ["no pictures", { evidence: [] }, "An unidentified package requires at least one evidence attachment."],
    ["an odd time", { receivedAt: "yesterday" }, "Unidentified package receipt must record a timestamp."],
    ["the same picture twice", { evidence: [evidence.front, evidence.front] }, "Evidence ids must be unique."],
    ["no weight", { measuredWeightOunces: -1 }, "Measured weight must be positive when recorded."],
    ["an odd package", { packageCondition: "wet" }, "Package condition is invalid."],
    ["an odd seal", { sealCondition: "wax" }, "Seal condition is invalid."],
    ["notes no database takes", { notes: "a\0b" }, internal],
    ["a custody identifier no database takes", { custodyIdentifier: "a\0b" }, internal],
  ] as const satisfies readonly (readonly [string, Row, string])[])
    await change(bench, `a stray with ${name}`, record, stray(60, given), words);
  const its = { unidentifiedPackageId: urp(60), version: 1 };
  await change(bench, "a stray", record, stray(60, { notes: " Torn " }), its);
  await change(bench, "a stray again", record, stray(60, { evidence: [], stationId: "other" }), its, 0);
  const reused = "This form already recorded a different package. Open the station again to record another one.";
  await change(bench, "another stray under its name", record, stray(60, { custodyIdentifier: "other" }), reused);
  const shared = stray(63, { custodyIdentifier: `\t${custodyOf(60)}\u00a0` });
  await change(bench, "another stray with its custody identifier", record, shared, isOf(60, custodyOf(60)));
  // Only how an id begins is looked at.
  const odd = stray(63, { unidentifiedPackageId: " urp_parity ", measuredWeightOunces: undefined });
  const named = { unidentifiedPackageId: "urp_parity", version: 1 };
  await change(bench, "a stray with a name of its own", record, odd, named);
  await sameKept(bench, "what was kept of parcels nobody can name", 27);
}

/** Another change is stored while this one is made. */
export async function heldUp(bench: Bench) {
  keepPictures(bench);
  const first =
    (streamId: string, version: number, [eventType, payload]: Stored) =>
    (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: bench.databases.on(side, context) }).appendToStreamsInTransaction(client, [
        {
          streamId,
          expectedVersion: version,
          context: by(id("usr", 9)),
          events: [{ eventType, payload: payload as never }],
        },
      ]);
  const seen: Stored = ["fulfillment.return-shipment.duplicate-intake-scan-observed.v1", {}];
  const taken: Stored = [
    "fulfillment.return-shipment.facility-intake-completed.v1",
    { returnShipmentId: rsh(fresh.overtaken), intake: { receivedAt: ago(hour), discrepancies: [] } },
  ];
  const known: Stored = [
    "fulfillment.unidentified-return-package.recorded.v1",
    { unidentifiedPackageId: urp(61), facilityId: facilities.fresh, custodyIdentifier: custodyOf(61) },
  ];
  /** Another parcel is about to be stored with the custody identifier of this one. */
  const custody = async (client: PgPoolClient, side: Side) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('return_custody_identifier:' || $1::text, 0))", [
      custodyOf(64),
    ]);
    const payload = { ...known[1], unidentifiedPackageId: urp(65), custodyIdentifier: custodyOf(64) };
    await first(unnamedStream(65), 0, [known[0], payload])(client, side);
  };
  const isTaken = isOf(65, custodyOf(64));
  const n = unnamed.overtaken;
  const found: Stored = [
    "fulfillment.unidentified-return-package.reconciled.v1",
    { unidentifiedPackageId: urp(n), returnShipmentId: rsh(open.ready), reason: "First" },
  ];
  for (const [name, hold, tool, given, words, later] of [
    ["a correction", first(streamOf(open.overtaken), 2, seen), correct, correction(open.overtaken), overtaken, null],
    ["a return", first(streamOf(fresh.overtaken), 1, taken), take, arrival(fresh.overtaken), null, null],
    ["a stray", first(unnamedStream(61), 0, known), record, stray(61), overtaken, null],
    ["a parcel", first(unnamedStream(n), 1, found), reconcile, match(n, open.ready), overtaken, null],
    ["a stray whose custody identifier is taken", custody, record, stray(64), isTaken, isTaken],
  ] as const) {
    const ask = asks(bench, tool, given);
    const behind = `${name} that somebody else is ahead of`;
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = same(bench.compare, behind, 200, ask);
        await held.waiting(bench, context);
        await release();
        expected(bench, behind, await answer, words);
      },
      context,
    );
    await held.align(bench, context);
    // No refusal is kept under a key, so the same call asks anew.
    for (const [how, again] of [
      ["again", ask],
      ["under another key", asks(bench, tool, given)],
    ] as const) {
      expected(bench, `${name}, ${how}`, await same(bench.compare, `${name}, ${how}`, 200, again), later);
      await held.align(bench, context);
    }
  }
  await sameKept(bench, "what was kept of who was not first", 15);
}

/** Where something cannot be read or stored, the caller is told no more than that. */
export async function failures(bench: Bench) {
  keepPictures(bench);
  const tell = async (name: string, tool: Change, given: Row) => {
    expected(bench, name, await same(bench.compare, name, 200, asks(bench, tool, given)), internal);
    await held.align(bench, context);
  };
  await without(bench, context, "event_store_events", async () => {
    await tell("a return nobody can read", take, arrival(fresh.held));
    await tell("a correction of what nobody can read", correct, correction(open.held));
    await tell("a stray nobody can store", record, stray(62));
    await tell("a parcel nobody can read", reconcile, match(unnamed.held, open.ready));
    await tell("what was saved and nobody can read", ship, saving(1));
  });
  await without(bench, context, "fulfillment_return_shipment_operator_pages", async () => {
    await tell("a return without its page", take, arrival(fresh.held));
    await tell("a correction without its page", correct, correction(open.held));
  });
  await without(bench, context, "fulfillment_unidentified_return_package_pages", () =>
    tell("a parcel without its page", reconcile, match(unnamed.held, open.ready)),
  );
  await sameKept(bench, "what was kept of failures", 8);
}

/** Both sides have stored the same, in every column. */
export async function stored({ compare, databases, sync }: Bench) {
  await sync();
  for (const [table, key] of [
    ["fulfillment_return_shipment_operator_pages", "return_shipment_id"],
    ["fulfillment_unidentified_return_package_pages", "unidentified_package_id"],
    ["event_store_streams", "stream_id"],
    ["event_store_events", "global_position"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  keepPictures(bench);
  const api = "/api/marketplace";
  const arrivals = `POST ${api}/operations/return-intake`;
  const left = (route: string) => ({ PLATFORM_API_NATIVE_EXCEPT: route });
  await underSettings(bench, Object.fromEntries(changes.map((tool) => [tool, asks(bench, tool, ofNothing[tool])])), [
    ["without Fulfillment", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, changes],
    ["with every change left", left("fulfillment:writes"), changes],
    ["with how they ship left", left(`PUT ${api}/account/sales/channel-shipping-preferences`), [ship]],
    ["with returns that arrive left", left(`${arrivals}/{returnShipmentId}/complete`), [take]],
    ["with corrections left", left(`${arrivals}/{returnShipmentId}/corrections`), [correct]],
    ["with strays left", left(`${arrivals}/unidentified`), [record]],
    ["with their returns left", left(`${arrivals}/unidentified/{unidentifiedPackageId}/reconcile`), [reconcile]],
  ]);
  await throwAway(bench);
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  keepPictures(bench);
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? ofOperators : ([correct] as const)) {
        const may = (operates || when === before) && name !== "agent without operations" && name !== "agent that reads";
        const what = `${tool} for the ${name} ${when}`;
        const ask = send(tool, whole(tool, accounts.owner, ofNothing[tool]), headers);
        expected(bench, what, await same(bench.compare, what, 200, ask), may ? nothingThere[tool] : unavailable);
      }
  });
  await throwAway(bench);
}
