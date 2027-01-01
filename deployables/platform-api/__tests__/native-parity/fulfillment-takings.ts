import type { Bench } from "./bench";
import { id } from "./callers";
import type { Ask } from "./compare";
import {
  after,
  custodyOf,
  evidence,
  fine,
  keepPictures,
  large,
  pictureOf,
  record,
  take,
  type Said,
} from "./fulfillment-evidence";
import { correct, refused, stored } from "./fulfillment-intake";
import { base, facilities, fresh, unnamed } from "./fulfillment-returns";
import * as held from "./identity-attempts";
import { ago, day } from "./times";

const context = "fulfillment";
const failed = "intake_failed";
const invalid = "validation_failed";
const notFound = ["not_found", "is not expected at this facility"] as const;
type Refusal = readonly [name: string, change: Said, words: string];

/** What is wrong with a picture, wherever it is shown. */
const unshown: readonly Refusal[] = [
  ["a picture of another facility", { evidence: [evidence.open] }, "does not belong"],
  ["a picture under another key", { evidence: [{ ...evidence.front, attachmentId: "rie_back" }] }, "does not belong"],
  ["a picture of another kind", { evidence: [{ ...evidence.front, contentType: "image/gif" }] }, "does not belong"],
  ["a number for a picture", { evidence: [7] }, "does not belong"],
  ["a picture nobody kept", { evidence: [evidence.missing] }, "was not found"],
  ["a picture that was altered", { evidence: [evidence.altered] }, "audited metadata"],
  ["a picture kept as another kind", { evidence: [evidence.typed] }, "audited metadata"],
  ["a longer picture", { evidence: [evidence.longer] }, "audited metadata"],
  ["a picture of another length", { evidence: [{ ...evidence.front, byteSize: 3 }] }, "audited metadata"],
  ["a word for a length", { evidence: [{ ...evidence.front, byteSize: "17" }] }, "audited metadata"],
  ["a picture nobody looked at", { evidence: [{ ...evidence.front, securityScanStatus: "pending" }] }, "security scan"],
  ["a picture without a time", { evidence: [{ ...evidence.front, uploadedAt: " " }] }, "must record a timestamp"],
  ["a picture without an end", { evidence: [{ ...evidence.front, retentionUntil: "x" }] }, "retention deadline"],
  ["a picture that ended", { evidence: [{ ...evidence.front, retentionUntil: ago(2 * day) }] }, "extend beyond"],
  ["a picture kept for a year too long", { evidence: [{ ...evidence.front, retentionUntil: after(730) }] }, "policy"],
  [
    "a picture of tomorrow",
    { evidence: [{ ...evidence.front, uploadedAt: ago(-day), retentionUntil: after(365, ago(-day)) }] },
    "after intake completion",
  ],
  ["the same picture twice", { evidence: [evidence.front, evidence.front] }, "must be unique"],
];
/** What nobody can read, or what the bucket does not tell. */
const unread: readonly (readonly [name: string, change: Said | string])[] = [
  ["no body", ""],
  ["no JSON", "{"],
  ["null", "null"],
  ["no picture", { evidence: [null] }],
  ["a picture the bucket refuses", { evidence: [evidence.denied] }],
  ["a picture whose time is missing", { evidence: [{ ...evidence.front, uploadedAt: undefined }] }],
  ["a station that cannot be stored", { stationId: "a\0b" }],
  ["a custody identifier that cannot be stored", { custodyIdentifier: "a\0b" }],
];
const damaged: Said = { ...fine, type: "damaged", evidenceAttachmentIds: [" rie_front "] };

type Taken = Readonly<{ version: number; duplicate: boolean; intake: Said }>;

/** Parcels somebody waited for. */
export async function takings(bench: Bench) {
  const { compare } = bench;
  keepPictures(bench);
  const before = await stored(bench);
  const at = fresh.asked;
  for (const [name, of, change, status, code, words] of [
    ["a list", at, "[]", 404, ...notFound],
    ["a word", at, '"x"', 404, ...notFound],
    ["no facility", at, { facilityId: undefined, idempotencyKey: "" }, 404, ...notFound],
    ["another facility", at, { facilityId: facilities.open }, 404, ...notFound],
    ["no such return", 9_999, {}, 404, ...notFound],
    ["an odd return", "🐉", {}, 404, ...notFound],
    ["no key", at, { idempotencyKey: undefined, evidence: [] }, 400, invalid, "is required"],
    ["a number for a key", at, { idempotencyKey: 7 }, 400, invalid, "is required"],
    ["a long key", at, { idempotencyKey: "k".repeat(201) }, 400, invalid, "200 characters"],
    ["a key with a tab", at, { idempotencyKey: "a\tb" }, 400, invalid, "cannot be used"],
    // The pictures come before what the return is, and that before the rest of what is said.
    ["no history and no such picture", fresh.bare, { evidence: [evidence.missing] }, 400, failed, "was not found"],
    ["no history", fresh.bare, { evidence: [] }, 400, failed, "requested first"],
    ["nobody's remedy", fresh.nobody, { evidence: [] }, 400, failed, "must reference a remedy"],
    ["one that goes to its seller", fresh.seller, {}, 400, failed, "Only a platform return"],
    ["one that goes elsewhere", fresh.elsewhere, {}, 400, failed, "different facility"],
    ["one of another remedy", fresh.other, {}, 400, failed, "must correlate"],
    ["one that was cancelled", fresh.cancelled, {}, 400, failed, "after cancellation or expiry"],
    ["one that expired", fresh.expired, {}, 400, failed, "after cancellation or expiry"],
    ["one that goes elsewhere and no station", fresh.elsewhere, { stationId: "" }, 400, failed, "station"],
    ...unshown.map(([name, change, words]) => [name, at, change, 400, failed, words] as const),
    ["no pictures", at, { evidence: "x" }, 400, failed, "at least one custody evidence"],
    ["no time", at, { receivedAt: "yesterday", evidence: [] }, 400, failed, "receipt timestamp"],
    ["nothing found", at, { discrepancies: [] }, 400, failed, "at least one expected"],
    ["something unknown", at, { discrepancies: [{ ...fine, type: "gone" }] }, 400, failed, "Intake state must be"],
    [
      "a picture that is not shown",
      at,
      { discrepancies: [{ ...damaged, evidenceAttachmentIds: ["rie_back"] }] },
      400,
      failed,
      "must belong to this intake",
    ],
    [
      "damage nobody shows",
      at,
      { discrepancies: [{ ...damaged, evidenceAttachmentIds: [" "] }] },
      400,
      failed,
      "at least one evidence attachment",
    ],
    ["nobody's damage", at, { discrepancies: [{ ...damaged, owner: "\u3000" }] }, 400, failed, "requires an owner"],
    ["nothing to do", at, { discrepancies: [{ ...fine, nextAction: "" }] }, 400, failed, "requires a next action"],
    ["an odd end", at, { disposition: "sold" }, 400, failed, "disposition must be"],
    ["damage that is done with", at, { discrepancies: [fine, damaged] }, 400, failed, "must route to quarantine"],
    ["no weight", at, { measuredWeightOunces: 0 }, 400, failed, "Measured weight"],
    ["a word for a weight", at, { measuredWeightOunces: "heavy" }, 400, failed, "Measured weight"],
    ["no station", at, { stationId: null }, 400, failed, "station is required"],
    ["an odd package", at, { packageCondition: "wet" }, 400, failed, "Package condition"],
    ["an odd seal", at, { sealCondition: undefined }, 400, failed, "Seal condition"],
    ["nobody who has it", at, { custodyIdentifier: " " }, 400, failed, "custody identifier"],
    ["a version it does not have", at, { expectedVersion: 0 }, 409, "stale_intake", "does not match"],
    ["a later version", at, { expectedVersion: 2 }, 409, "stale_intake", "does not match"],
  ] as const satisfies readonly (readonly [string, number | string, Said | string, number, string, string])[])
    await refused(bench, `a return with ${name}`, status, code, words, take(bench, of, change));
  for (const [name, change] of [
    ...unread,
    ["a facility nobody can read", { facilityId: "\0" }],
    ["nothing where something was found", { discrepancies: [null] }],
    ["no type of what was found", { discrepancies: [{ ...fine, type: undefined }] }],
    ["no pictures of what was found", { discrepancies: [{ ...fine, evidenceAttachmentIds: undefined }] }],
  ] as const) {
    await compare.same(`a return with ${name}`, 500, take(bench, at, change));
    await held.align(bench, context);
  }
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");

  const everything: Said = {
    stationId: 7,
    receivedAt: undefined,
    packageCondition: "OPENED ",
    sealCondition: "not-applicable",
    measuredWeightOunces: " 5.25 ",
    evidence: [evidence.back, evidence.plain, evidence.front],
    disposition: " Quarantine",
    custodyIdentifier: true,
    idempotencyKey: "k".repeat(200),
    discrepancies: [
      { ...fine, quantity: undefined, notes: " ", expectedItemReference: " card-1 " },
      { ...damaged, quantity: 2.9, notes: "🐉", evidenceAttachmentIds: ["rie_back", " rie_back", "", "rie_plain"] },
      { ...damaged, type: "Extra", quantity: -3, observedItemReference: "card-2", expectedItemReference: null },
      { ...damaged, type: "missing", quantity: "4", unknown: 1 },
    ],
  };
  const quarantined: Said = { disposition: "quarantine" };
  for (const [n, [name, of, change, version, duplicate]] of (
    [
      ["one that was asked for", at, {}, 2, false],
      ["the same again", at, {}, 3, true],
      // What is told of it is what was found first.
      ["another time", at, { custodyIdentifier: "other", receivedAt: ago(0) }, 4, true],
      ["an old version of it", at, { expectedVersion: 1 }, 5, true],
      ["the version there is", at, { expectedVersion: 5 }, 6, true],
      ["everything", fresh.delivered, everything, 8, false],
      ["everything again", fresh.delivered, everything, 9, true],
      ["one that was cancelled", fresh.cancelled, quarantined, 4, false],
      ["one that was cancelled, again", fresh.cancelled, {}, 5, true],
      ["one that expired", fresh.expired, { disposition: "manual-review", measuredWeightOunces: null }, 4, false],
      ["one that was corrected", fresh.taken, { facilityId: `\t${facilities.fresh} ` }, 5, true],
    ] as readonly (readonly [string, number, Said, number, boolean])[]
  ).entries()) {
    const title = `a return: ${name}`;
    const door = n % 2 ? "back" : "front";
    const { native } = await compare.same(title, 200, take(bench, of, change), { door });
    if (native.status !== 200) continue;
    const is = native.json<Taken>();
    const isRight = is.version === version && is.duplicate === duplicate && is.intake !== null;
    compare.note(title, isRight ? null : `is version ${is.version}, ${is.duplicate}`);
  }
  // What was found is corrected as it is for a return that was taken in by the other host.
  const correction = { facilityId: facilities.fresh, owner: "somebody else" };
  await compare.same("a correction of what was taken in", 200, correct(bench, at, correction));
  const { native } = await compare.same("a return: once it was corrected", 200, take(bench, at));
  const [first] = native.json<Taken>().intake["discrepancies"] as readonly Said[];
  compare.note("a return: once it was corrected", first?.["owner"] === "somebody else" ? null : "is not");
}

const unrecorded = "unidentified_package_failed";

/** Parcels nobody could name. */
export async function strays(bench: Bench) {
  const { compare } = bench;
  keepPictures(bench);
  const before = await stored(bench);
  const n = 40;
  for (const [name, ask, code, words] of [
    ["a word for an id", record(bench, null, { unidentifiedPackageId: "urp_none" }), invalid, "package id is not"],
    ["another kind of id", record(bench, null, { unidentifiedPackageId: id("rsh", 1) }), invalid, "package id is not"],
    ["an id with a space", record(bench, null, { unidentifiedPackageId: ` ${id("urp", n)}` }), invalid, "id is not"],
    ["a number for an id", record(bench, null, { unidentifiedPackageId: 7 }), invalid, "package id is not"],
    ["an empty id", record(bench, null, { unidentifiedPackageId: "" }), invalid, "package id is not"],
    ["a list", record(bench, n, "[]"), unrecorded, "at least one evidence"],
    ["a word", record(bench, n, '"x"'), unrecorded, "at least one evidence"],
    ...unshown.map(([name, change, words]) => [name, record(bench, n, change), unrecorded, words] as const),
    ["no time", record(bench, n, { receivedAt: " ", evidence: [] }), unrecorded, "receipt must record"],
    ["no weight", record(bench, n, { measuredWeightOunces: -1, stationId: "" }), unrecorded, "Measured weight"],
    ["no station", record(bench, n, { stationId: "", packageCondition: "" }), unrecorded, "Station is required"],
    ["an odd package", record(bench, n, { packageCondition: "wet" }), unrecorded, "Package condition"],
    ["an odd seal", record(bench, n, { sealCondition: 1 }), unrecorded, "Seal condition"],
    ["nobody who has it", record(bench, n, { custodyIdentifier: null }), unrecorded, "Custody identifier"],
    ["no owner", record(bench, n, { owner: undefined, nextAction: "" }), unrecorded, "requires an owner"],
    ["nothing to do", record(bench, n, { nextAction: "\ufeff" }), unrecorded, "requires a next action"],
    // One that was recorded stands, whatever else is said now.
    ["another facility's", record(bench, unnamed.known), unrecorded, "already recorded a different package"],
    [
      "another custody",
      record(bench, unnamed.known, { facilityId: facilities.open, evidence: [] }),
      unrecorded,
      "already recorded a different package",
    ],
  ] as const satisfies readonly (readonly [string, Ask, string, string])[])
    await refused(bench, `a stray with ${name}`, 400, code, words, ask);
  for (const [name, change] of unread) {
    await compare.same(`a stray with ${name}`, 500, record(bench, n, change));
    await held.align(bench, context);
  }
  const known: Said = { facilityId: facilities.open, custodyIdentifier: `custody-${unnamed.known} `, evidence: [] };
  await compare.same("a stray that is recorded already", 201, record(bench, unnamed.known, known));
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");

  for (const [i, [name, of, change]] of (
    [
      ["one", n, {}],
      ["the same again", n, { evidence: [], notes: "other" }],
      ["one without an id", null, {}],
      ["null for an id", null, { unidentifiedPackageId: null, notes: null, measuredWeightOunces: null }],
      [
        "everything",
        41,
        { evidence: [evidence.plain, evidence.back], notes: {}, owner: [1, 2], receivedAt: undefined },
      ],
      ["spaces around the facility", 42, { facilityId: `${facilities.fresh}\n`, notes: "\t" }],
    ] as readonly (readonly [string, number | null, Said])[]
  ).entries()) {
    const door = i % 2 ? "back" : "front";
    const { native } = await compare.same(`a stray: ${name}`, 201, record(bench, of, change), { door });
    compare.note(`a stray: ${name}`, native.text.includes('"version":1') ? null : native.text);
  }

  // A custody identifier is one parcel's, whichever facility has it.
  const own = custodyOf(n);
  const has = (of: number, custody: string) =>
    `Package ${id("urp", of)} already has the custody identifier ${custody}. Give this package another one.`;
  const kept = await stored(bench);
  for (const [name, change, words] of [
    ["another one's custody identifier", { custodyIdentifier: `\t${own}\u00a0` }, has(n, own)],
    [
      "it at another facility",
      { custodyIdentifier: own, facilityId: facilities.open, evidence: [evidence.open] },
      has(n, own),
    ],
    [
      "one from long ago",
      { custodyIdentifier: `custody-${unnamed.done}` },
      has(unnamed.done, `custody-${unnamed.done}`),
    ],
    ["it and no owner", { custodyIdentifier: own, owner: "" }, "requires an owner"],
  ] as const)
    await refused(bench, `a stray with ${name}`, 400, unrecorded, words, record(bench, 44, change));
  compare.note("a custody identifier twice", (await stored(bench)) === kept ? null : "was stored");
  await compare.same(
    "a custody identifier in other letters",
    201,
    record(bench, 44, { custodyIdentifier: own.toUpperCase() }),
  );
}

/** The pictures of what a facility took in. */
export async function pictures(bench: Bench) {
  const { compare, at } = bench;
  keepPictures(bench);
  const by = (path: string) => at(path, "platform admin");
  for (const [name, path, status] of [
    ["one of a return", pictureOf("ready"), 200],
    ["one of a parcel without a name", pictureOf("stray"), 200],
    ["a large one", pictureOf("large"), 200],
    ["one kept as something else", pictureOf("other-type"), 200],
    ["one without an end", pictureOf("undated"), 200],
    ["spaces around the facility", pictureOf("ready", `\u00a0${facilities.fresh}\n`), 200],
    ["one that is over", pictureOf("passed"), 410],
    ["one that is not there", pictureOf("gone"), 404],
    ["no such picture", pictureOf("🐉"), 404],
    ["another facility's", pictureOf("ready", facilities.tidy), 404],
    ["one the bucket refuses", pictureOf("denied"), 500],
    ["a blank facility", pictureOf("ready", " "), 400],
    ["no facility", `${base}/evidence/ready`, 400],
  ] as const) {
    const { native } = await compare.same(`a picture: ${name}`, status, by(path));
    if (name === "a large one") compare.note(`a picture: ${name}`, native.text === large ? null : "is cut");
  }
  for (const of of ["odd-type", "some-day"]) {
    await compare.alone(`a picture nothing stores: ${of}`, "typescript", by(pictureOf(of)), "front", 200);
    await compare.alone(`a picture nothing stores: ${of}`, "native", by(pictureOf(of)), "front", 500);
  }
  await compare.same("a picture: a zero byte", 500, by(pictureOf("\0")), { relayed: true });

  // Without a bucket of its own the native host leaves what needs one to the TypeScript API.
  await bench.restart({ MARKETPLACE_LISTING_PHOTO_STORAGE_KIND: "filesystem" });
  const relayed = { relayed: true };
  await compare.same("a picture without a bucket", 200, by(pictureOf("ready")), relayed);
  await compare.same("a return without a bucket", 200, take(bench, fresh.taken), relayed);
  await compare.same("a stray without a bucket", 201, record(bench, 43), relayed);
  await bench.restart();
  await compare.same("a stray with a bucket again", 201, record(bench, 43));
}
