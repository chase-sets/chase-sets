import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  decodeTcgplayerMoveToLiveQualification,
  decodeTcgplayerStagedImportQualification,
  recordedTcgplayerStagedImportQualification,
  tcgplayerLaneDefaults,
  tcgplayerLiveExportAuthority,
  tcgplayerMoveToLiveAuthority,
} from "../src/channels";
import { moveCaptureDigest, moveToLiveQualificationFromCapture } from "../src/move-to-live-capture";
import {
  admittedMemberName,
  decodeMoveCaptureReceipt,
  moveRunConfirmations,
  moveRunSteps,
  type MoveCaptureReceipt,
  type MoveObservation,
  type MoveRunHop,
  type MoveRunHopRecord,
  type MoveRunStep,
} from "../src/move-to-live-receipt";
import {
  canaryRowState,
  classifyMoveAcknowledgement,
  moveRunLimits,
  moveRunPaths,
  moveToLiveCandidateForm,
} from "../src/move-to-live-run";

const stagedDigest = decodeTcgplayerStagedImportQualification(recordedTcgplayerStagedImportQualification).captureDigest;
const at = (ms: number) => new Date(Date.UTC(2026, 11, 21, 15, 0, 0) + ms).toISOString();
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** A receipt as a clean window leaves it: the canary move, then one restore move per row. */
function syntheticReceipt(): Mutable<MoveCaptureReceipt> {
  const hops: MoveRunHopRecord[] = [];
  let clock = 0;
  const hop = (step: MoveRunStep, name: MoveRunHop, upload: MoveRunHopRecord["upload"], durationMs: number) => {
    const read = name.endsWith("Read");
    hops.push({
      step,
      hop: name,
      upload,
      status: 200,
      contentType: read ? "csv" : "json",
      redirected: "no",
      byteSize: read ? 4_812_330 : name === "move" ? 96 : 40,
      records: read ? 41_250 : null,
      outcome: read ? "read" : name === "move" ? "outcome-lists" : "qualified",
      durationMs,
      startedAt: at(clock),
      completedAt: at(clock + durationMs),
    });
    clock += Math.max(2000, durationMs);
  };
  const stage = (step: MoveRunStep, upload: MoveRunHopRecord["upload"]) => {
    hop(step, "initialize", upload, 110);
    hop(step, "upload", upload, 190);
    hop(step, "finalize", upload, 320);
  };
  const moved = (step: MoveRunStep, upload: "canary" | "restore") => {
    hop(step, "liveRead", null, 18_400);
    hop(step, "stagedRead", null, 21_900);
    hop(step, "move", upload, 1_450);
    hop(step, "liveRead", null, 19_700);
    hop(step, "stagedRead", null, 22_300);
  };
  hop("stage-canary", "liveRead", null, 18_100);
  hop("stage-canary", "stagedRead", null, 21_700);
  stage("stage-canary", "canary");
  hop("stage-canary", "stagedRead", null, 21_800);
  moved("move-canary", "canary");
  hop("stage-restore", "liveRead", null, 18_300);
  hop("stage-restore", "stagedRead", null, 21_600);
  stage("stage-restore", "restore");
  stage("stage-restore", "restore");
  hop("stage-restore", "stagedRead", null, 22_000);
  moved("move-restore", "restore");
  moved("move-restore", "restore");
  const move = (
    upload: "canary" | "restore",
    rows: number,
    list: string,
    other: MoveObservation["otherPendingUpload"],
  ): MoveObservation => ({
    upload,
    rows,
    answer: { status: 200, contentType: "json", redirected: "no", byteSize: 96, durationMs: 1_450 },
    acknowledgement: {
      shape: "outcome-lists",
      lists: ["Success", "Update", "Warning", "Error"].map((key) => ({
        key,
        items: key === list ? rows : 0,
        uploadSkus: key === list ? rows : 0,
        itemFields: key === list ? [{ key: "ProductConditionId", kind: "number" as const }] : [],
      })),
      skuField: "ProductConditionId",
      foreignItems: 0,
    },
    live: {
      verdict: "applied",
      reads: 1,
      visibleAfterAckMs: { readStarted: 550, readCompleted: 20_250 },
      quantity: "basis-plus-delta",
      price: "upload-price",
      rowsChangedElsewhere: 0,
    },
    otherPendingUpload: other,
    // The seller's own staged rows, which no move of the window named: 34 of them, 31 with a pending price.
    foreign: { rows: 34, waiting: 31, live: "unchanged", staged: "unchanged" },
    stagedAfter: "left-staged",
  });
  return {
    schemaVersion: 2,
    kind: "tcgplayer-move-to-live-capture",
    providerBuild: null,
    capturedAt: at(0),
    stagedCaptureDigest: stagedDigest,
    requestSpacingMs: 2000,
    form: moveToLiveCandidateForm,
    hops,
    moves: [
      move("canary", 2, "Update", "none-pending"),
      move("restore", 1, "Update", "stayed-staged"),
      move("restore", 1, "Update", "none-pending"),
    ],
    stagedTotalTracksLive: { beforeAnyWrite: "yes", rowsCompared: 33, rowsDiffering: 0 },
    endState: "restored",
  };
}
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** The receipt with one change, as plain JSON. */
function changed(edit: (receipt: Mutable<MoveCaptureReceipt> & Record<string, unknown>) => void) {
  const receipt = plain(syntheticReceipt()) as Mutable<MoveCaptureReceipt> & Record<string, unknown>;
  edit(receipt);
  return receipt;
}
type Loose = Record<string, unknown>;

describe("Move to Live run constants", () => {
  it("paces with the founder app's store throttle as the product scheduler mirrors it", () => {
    expect(tcgplayerLaneDefaults.store).toMatchObject({
      delay: 2000,
      maxDelay: 10_000,
      rateLimitCooldownMs: 10_000,
      maxConcurrency: 1,
    });
    expect(moveRunLimits).toEqual({
      spacingMs: 2000,
      cooldownMs: 10_000,
      maxUploads: 8,
      maxLivePolls: 4,
      maxStagedPolls: 4,
    });
  });

  it("reads Live and moves on the product's own paths and sends the product's admitted form", () => {
    expect(moveRunPaths).toEqual({
      liveRead: `${tcgplayerLiveExportAuthority.path}?${tcgplayerLiveExportAuthority.query}`,
      move: tcgplayerMoveToLiveAuthority.movePath,
    });
    expect(moveRunPaths).toEqual({
      liveRead: "/Admin/Pricing/DownloadMyExportCSV?type=Pricing",
      move: "/admin/pricing/movetolive",
    });
    expect(moveToLiveCandidateForm).toEqual([
      { key: "scope", value: { kind: "literal", value: "3" } },
      { key: "connectionId", value: { kind: "literal", value: "" } },
      { key: "stagedPricingUploadId", value: { kind: "upload-id" } },
      { key: "type", value: { kind: "literal", value: "Pricing" } },
    ]);
  });

  it("arms each step with its own phrase, and no phrase is another's or a prefix of another's", () => {
    const phrases = moveRunSteps.map((step) => moveRunConfirmations[step]);
    expect(phrases).toEqual(["STAGE CANARY", "MOVE CANARY TO LIVE", "STAGE RESTORE", "MOVE RESTORE TO LIVE"]);
    expect(new Set(phrases).size).toBe(4);
    for (const phrase of phrases)
      for (const other of [...phrases, "RUN ONE BATCH", "RUN READ ONLY"])
        if (other !== phrase) expect(other.startsWith(phrase) || phrase.startsWith(other)).toBe(false);
  });
});

describe("canary row state", () => {
  const live = (quantity: number, price: number | null) => ({ quantity, price });
  const staged = (total: number | null, add: number | null, price: number | null) => ({ total, add, price });
  it("reads where a canary row stands from its Live price and its Staged pending delta and price", () => {
    expect(canaryRowState(live(4, 20), staged(4, 0, 20), 20)).toBe("clean");
    expect(canaryRowState(live(4, 20), staged(3, -1, 21), 20)).toBe("canary-pending");
    expect(canaryRowState(live(3, 21), staged(3, 0, 21), 20)).toBe("canary-live");
    expect(canaryRowState(live(3, 21), staged(4, 1, 20), 20)).toBe("restore-pending");
    // A sale changes the quantity on both sides and leaves the state readable.
    expect(canaryRowState(live(2, 21), staged(3, 1, 20), 20)).toBe("restore-pending");
    expect(canaryRowState(live(1, 20), staged(1, 0, 20), 20)).toBe("clean");
  });

  it("reads a row the sparse Staged export does not hold as a row with nothing waiting", () => {
    // How a canary row starts, and how a moved row may end: Live alone says where it stands.
    expect(canaryRowState(live(4, 20), undefined, 20)).toBe("clean");
    expect(canaryRowState(live(3, 21), undefined, 20)).toBe("canary-live");
    expect(canaryRowState(live(4, 22), undefined, 20)).toBe("unrecognized");
    expect(canaryRowState(live(4, null), undefined, 20)).toBe("unrecognized");
    expect(canaryRowState(undefined, undefined, 20)).toBe("absent");
  });

  it("recognizes nothing else, so no step writes on a state it cannot name", () => {
    const unrecognized = [
      [live(4, 20), staged(4, 0, 21)],
      [live(4, 20), staged(2, -2, 21)],
      [live(4, 20), staged(5, 1, 20)],
      [live(4, 20), staged(3, -1, 20)],
      [live(3, 21), staged(5, 2, 20)],
      [live(3, 21), staged(2, -1, 21)],
      [live(3, 21), staged(4, 1, 21)],
      [live(4, 22), staged(4, 0, 22)],
      [live(4, 19), staged(4, 0, 19)],
      // The Staged total must be Live plus the pending delta.
      [live(4, 20), staged(5, 0, 20)],
      [live(3, 21), staged(3, 1, 20)],
      [live(4, null), staged(4, 0, 20)],
      [live(4, 20), staged(null, 0, 20)],
      [live(4, 20), staged(4, null, 20)],
      [live(4, 20), staged(4, 0, null)],
    ] as const;
    for (const [liveRow, stagedRow] of unrecognized)
      expect(canaryRowState(liveRow, stagedRow, 20)).toBe("unrecognized");
    expect(canaryRowState(undefined, staged(4, 0, 20), 20)).toBe("absent");
  });
});

describe("move acknowledgement classes", () => {
  const skus = ["8527463", "8527473"];
  const other = { shape: "other", lists: [], skuField: null, foreignItems: 0 };
  it("records the outcome lists as member names, counts and value kinds only", () => {
    const body = {
      Success: [{ ProductConditionId: 8527463 }],
      Update: [{ ProductConditionId: 8527473, Message: "Harness updated the listing" }],
      Warning: [],
      Error: [],
    };
    const seen = classifyMoveAcknowledgement(JSON.stringify(body), skus);
    expect(seen).toEqual({
      shape: "outcome-lists",
      lists: [
        { key: "Success", items: 1, uploadSkus: 1, itemFields: [{ key: "ProductConditionId", kind: "number" }] },
        {
          key: "Update",
          items: 1,
          uploadSkus: 1,
          itemFields: [
            { key: "ProductConditionId", kind: "number" },
            { key: "Message", kind: "string" },
          ],
        },
        { key: "Warning", items: 0, uploadSkus: 0, itemFields: [] },
        { key: "Error", items: 0, uploadSkus: 0, itemFields: [] },
      ],
      skuField: "ProductConditionId",
      foreignItems: 0,
    });
    expect(JSON.stringify(seen)).not.toMatch(/Harness|8527463|8527473/);
  });

  it("names the SKU field only when every item carries it and it names every row of the upload", () => {
    const lists = (success: unknown[]) => JSON.stringify({ Success: success, Update: [], Warning: [], Error: [] });
    // SKUs as strings are the same rows.
    expect(classifyMoveAcknowledgement(lists([{ Sku: "8527463" }, { Sku: "8527473" }]), skus).skuField).toBe("Sku");
    // A row the upload did not hold is counted, never named.
    expect(
      classifyMoveAcknowledgement(lists([{ Sku: 8527463 }, { Sku: 8527473 }, { Sku: 7000001 }]), skus),
    ).toMatchObject({ skuField: "Sku", foreignItems: 1 });
    // A missing row, an item without the field and two fields that both fit leave no SKU field.
    expect(classifyMoveAcknowledgement(lists([{ Sku: 8527463 }]), skus).skuField).toBeNull();
    expect(
      classifyMoveAcknowledgement(lists([{ Sku: 8527463 }, { Sku: 8527473 }, { Note: "x" }]), skus).skuField,
    ).toBeNull();
    expect(
      classifyMoveAcknowledgement(
        lists([
          { A: 8527463, B: 8527463 },
          { A: 8527473, B: 8527473 },
        ]),
        skus,
      ).skuField,
    ).toBeNull();
    expect(classifyMoveAcknowledgement(lists([]), skus)).toMatchObject({ shape: "outcome-lists", skuField: null });
    // Kinds that vary between items are recorded as mixed.
    expect(
      classifyMoveAcknowledgement(
        lists([
          { Sku: 8527463, Message: null },
          { Sku: 8527473, Message: "Harness" },
        ]),
        skus,
      ).lists[0]!.itemFields,
    ).toEqual([
      { key: "Sku", kind: "number" },
      { key: "Message", kind: "mixed" },
    ]);
  });

  it("leaves no member name behind for a body that is not lists of objects under plain names", () => {
    for (const body of [
      "",
      "not json Harness",
      "null",
      "[]",
      "{}",
      '{"Success":true}',
      '{"Success":[1]}',
      '{"Success":[[]]}',
      '{"Success":[],"Message":"Harness"}',
      '{"8527463":[]}',
      '{"Harness Shop":[]}',
      '{"sessionToken":[]}',
      '{"Success":[{"anti-forgery":"x"}]}',
      '{"Success":[{"csrfToken":"x"}]}',
      // A repeated member, in any spelling and at any depth, has no one reading: the product refuses it too.
      '{"Success":[],"Update":[],"Success":[{"ProductConditionId":8527463},{"ProductConditionId":8527473}]}',
      '{"Succ\\u0065ss":[],"Success":[{"ProductConditionId":8527463},{"ProductConditionId":8527473}]}',
      '{"Success":[{"ProductConditionId":8527463,"ProductConditionId":8527473}]}',
      JSON.stringify(Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`List${index}`, []]))),
    ])
      expect(classifyMoveAcknowledgement(body, skus), body).toEqual(other);
  });

  it("admits only plain member names that are not credential-shaped", () => {
    for (const name of ["Success", "ProductConditionId", "a_b9"]) expect(admittedMemberName(name)).toBe(true);
    for (const name of ["", "9a", "a b", "a-b", "Cookie", "authToken", "SessionId", "password", "x".repeat(65)])
      expect(admittedMemberName(name)).toBe(false);
  });
});

describe("Move to Live receipt and its qualification", () => {
  it("decodes a closed receipt to itself and refuses anything it does not name", () => {
    const receipt = plain(syntheticReceipt());
    expect(decodeMoveCaptureReceipt(receipt)).toEqual(receipt);
    const refused: readonly [string, (receipt: Loose) => void][] = [
      ["an extra member", (r) => (r.sellerKey = "Harness")],
      ["a provider build", (r) => (r.providerBuild = "build-1")],
      ["another kind", (r) => (r.kind = "tcgplayer-staged-import-capture")],
      ["an upload identifier on a hop", (r) => ((r.hops as Loose[])[2]!.uploadId = "73110001")],
      ["a raw content type", (r) => ((r.hops as Loose[])[0]!.contentType = "text/csv; charset=utf-8")],
      ["a raw reason", (r) => ((r.hops as Loose[])[0]!.outcome = "Harness said no")],
      ["a read with an upload", (r) => ((r.hops as Loose[])[0]!.upload = "canary")],
      ["a write with records", (r) => ((r.hops as Loose[])[2]!.records = 2)],
      [
        "a credential-shaped list",
        (r) => (((r.moves as Loose[])[0]!.acknowledgement as { lists: Loose[] }).lists[0]!.key = "sessionToken"),
      ],
      [
        "a list named by a value",
        (r) => (((r.moves as Loose[])[0]!.acknowledgement as { lists: Loose[] }).lists[0]!.key = "Harness Shop"),
      ],
      [
        "an item value",
        (r) => (((r.moves as Loose[])[0]!.acknowledgement as { lists: Loose[] }).lists[0]!.message = "Harness"),
      ],
      [
        "a form literal that is not a plain token",
        (r) => (((r.form as Loose[])[0]!.value as Loose).value = "Harness Shop"),
      ],
      ["a form value on the upload id", (r) => (((r.form as Loose[])[2]!.value as Loose).value = "73110001")],
      [
        "a visibility time without an applied move",
        (r) => (((r.moves as Loose[])[0]!.live as Loose).verdict = "unchanged"),
      ],
      ["an end state", (r) => (r.endState = "done")],
      ["an earlier receipt version", (r) => (r.schemaVersion = 1)],
      ["a move without its foreign rows", (r) => delete (r.moves as Loose[])[0]!.foreign],
      ["a foreign row", (r) => (((r.moves as Loose[])[0]!.foreign as Loose).ids = ["7000001"])],
      ["a foreign class it does not name", (r) => (((r.moves as Loose[])[0]!.foreign as Loose).live = "published")],
      [
        "more waiting foreign rows than foreign rows",
        (r) => (((r.moves as Loose[])[0]!.foreign as Loose).waiting = 35),
      ],
      ["a Staged class it does not name", (r) => ((r.moves as Loose[])[0]!.stagedAfter = "cleared")],
      ["a staged digest", (r) => (r.stagedCaptureDigest = "Harness")],
    ];
    for (const [label, edit] of refused) {
      const candidate = plain(syntheticReceipt()) as unknown as Loose;
      edit(candidate);
      expect(() => decodeMoveCaptureReceipt(candidate), label).toThrow(/^move-to-live-capture-/);
    }
  });

  it("converts a clean window to the record the product decodes", () => {
    const receipt = plain(syntheticReceipt());
    const { qualification, review } = moveToLiveQualificationFromCapture(receipt);
    // The record survives the product decoder from plain JSON, unchanged.
    expect(decodeTcgplayerMoveToLiveQualification(plain(qualification))).toEqual(qualification);
    expect(qualification).toEqual({
      schemaVersion: 1,
      grammarVersion: "TcgplayerMoveToLiveGrammar/v1",
      source: "founder-session",
      providerBuild: "unobserved",
      // The time the window's last request completed, not this machine's clock.
      recordedAt: receipt.hops.at(-1)!.completedAt,
      captureDigest: moveCaptureDigest(decodeMoveCaptureReceipt(receipt)),
      stagedCaptureDigest: stagedDigest,
      scope: "named-upload",
      quantity: "additive-at-move",
      stagedTotalTracksLive: true,
      // Every moved row left the sparse Staged export.
      stagedAfterMove: "rows-leave-staged",
      form: moveToLiveCandidateForm,
      hops: { move: { maximumDurationMs: 1_450 }, liveRead: { maximumDurationMs: 19_700 } },
      acknowledgement: {
        status: 200,
        contentType: "application/json",
        // The largest answer, a kilobyte, and the largest bytes per item for each of 500 members.
        maxBytes: 96 + 1024 + 96 * 500,
        outcomeLists: ["Success", "Update", "Warning", "Error"],
        // Only Update carried a row that Live then showed; every other list is treated as a refusal.
        refusalLists: ["Success", "Warning", "Error"],
        skuField: "ProductConditionId",
      },
      // From a move's acknowledgement to the start of the Live read that showed it.
      liveVisibleWithinMs: 550,
      liveReadback: { header: [...tcgplayerLiveExportAuthority.header], maxBytes: 9_624_660, maxRecords: 82_500 },
    });
    expect(qualification.captureDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(review).toEqual({
      moves: 3,
      foreignRows: 34,
      foreignRowsWaiting: 31,
      liveReads: 8,
      stepsArmedAgain: 0,
      rowsChangedElsewhere: 0,
      listsNeverFilled: 3,
    });
    // A step whose fresh reads stopped it before any write, armed again, is still the designed window.
    const armedAgain = syntheticReceipt();
    const pair = (at: number) => armedAgain.hops.slice(at, at + 2);
    armedAgain.hops = [
      ...pair(0),
      ...armedAgain.hops.slice(0, 6),
      ...pair(6),
      ...armedAgain.hops.slice(6, 11),
      ...pair(11),
      ...armedAgain.hops.slice(11, 20),
      ...pair(20),
      ...armedAgain.hops.slice(20, 25),
      ...pair(25),
      ...pair(25),
      ...pair(25),
      ...armedAgain.hops.slice(25),
    ];
    expect(moveToLiveQualificationFromCapture(plain(armedAgain)).review).toMatchObject({
      liveReads: 15,
      stepsArmedAgain: 7,
    });
    // A window whose moved rows all stayed in Staged, with nothing pending, records that instead.
    const stayed = changed((r) => {
      for (const move of r.moves) (move as Mutable<MoveObservation>).stagedAfter = "tracks-live";
    });
    expect(moveToLiveQualificationFromCapture(stayed).qualification.stagedAfterMove).toBe("rows-stay-tracking-live");
    // The reviewer is told the fewest foreign rows that would have shown a move of them.
    const fewer = changed(
      (r) => ((r.moves[2] as Mutable<MoveObservation>).foreign = { ...r.moves[2]!.foreign, waiting: 2 }),
    );
    expect(moveToLiveQualificationFromCapture(fewer).review).toMatchObject({ foreignRows: 34, foreignRowsWaiting: 2 });
    // A stated time is carried as given; one before the window's end is refused.
    expect(moveToLiveQualificationFromCapture(receipt, "2026-12-22T00:00:00Z").qualification.recordedAt).toBe(
      "2026-12-22T00:00:00.000Z",
    );
    expect(() => moveToLiveQualificationFromCapture(receipt, at(0))).toThrow("move-to-live-capture-recorded-at");
    expect(() => moveToLiveQualificationFromCapture(receipt, "yesterday")).toThrow("move-to-live-capture-recorded-at");
    // A sale elsewhere during a move is reported to the reviewer, not hidden.
    const sale = changed((r) => ((r.moves[1]!.live as Mutable<MoveObservation["live"]>).rowsChangedElsewhere = 2));
    expect(moveToLiveQualificationFromCapture(sale).review.rowsChangedElsewhere).toBe(2);
    // The read limits never pass the product's ceilings.
    const large = changed((r) => {
      (r.hops[0] as Mutable<MoveRunHopRecord>).byteSize = 30_000_000;
      (r.hops[0] as Mutable<MoveRunHopRecord>).records = 150_000;
    });
    expect(moveToLiveQualificationFromCapture(large).qualification.liveReadback).toMatchObject({
      maxBytes: 33_554_432,
      maxRecords: 200_000,
    });
  });

  it("converts a downloaded receipt with the package script and asks for review", async () => {
    const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const dir = await mkdtemp(join(tmpdir(), "probe-move-convert-"));
    try {
      const receipt = plain(syntheticReceipt());
      await writeFile(join(dir, "capture.json"), JSON.stringify(receipt, null, 2));
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          "move-to-live-capture-to-qualification.mjs",
          join(dir, "capture.json"),
          join(dir, "qualification.json"),
        ],
        { cwd: packageRoot },
      );
      const written = JSON.parse(await readFile(join(dir, "qualification.json"), "utf8"));
      expect(written).toEqual(moveToLiveQualificationFromCapture(receipt).qualification);
      expect(decodeTcgplayerMoveToLiveQualification(written)).toEqual(written);
      expect(stdout.trim()).toBe(
        `qualification=written; captureDigest=${written.captureDigest}; recordedAt=${written.recordedAt}; recordedAtSource=window-end; providerBuild=unobserved; stagedAfterMove=rows-leave-staged; moves=3; foreignRows=34; foreignRowsWaiting=31; liveReads=8; stepsArmedAgain=0; rowsChangedElsewhere=0; listsNeverFilled=3; review=required`,
      );
    } finally {
      if (dir.startsWith(tmpdir())) await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("converts nothing the window did not show", () => {
    const live = (move: MoveObservation) => move.live as Mutable<MoveObservation["live"]>;
    const refused: readonly [string, string, (receipt: Mutable<MoveCaptureReceipt>) => void][] = [
      ["a window still open", "window-open", (r) => (r.endState = "open")],
      ["another staged qualification", "staged-qualification", (r) => (r.stagedCaptureDigest = "0".repeat(64))],
      ["a refused write", "window-not-clean", (r) => ((r.hops[2] as Mutable<MoveRunHopRecord>).outcome = "refused")],
      ["a non-200 answer", "window-not-clean", (r) => ((r.hops[3] as Mutable<MoveRunHopRecord>).status = 503)],
      [
        "an unread read",
        "window-not-clean",
        (r) => {
          (r.hops[0] as Mutable<MoveRunHopRecord>).outcome = "unread";
          (r.hops[0] as Mutable<MoveRunHopRecord>).records = null;
        },
      ],
      ["no canary move", "canary-move", (r) => (r.moves = r.moves.slice(1))],
      ["no restore move", "restore-move", (r) => (r.moves = r.moves.slice(0, 1))],
      [
        "a move Live did not show",
        "move-unproven",
        (r) => {
          live(r.moves[1]!).verdict = "unchanged";
          live(r.moves[1]!).visibleAfterAckMs = null;
        },
      ],
      [
        "a move without an answer",
        "move-unproven",
        (r) => {
          (r.moves[0] as Mutable<MoveObservation>).answer = null;
          (r.moves[0] as Mutable<MoveObservation>).acknowledgement = null;
        },
      ],
      [
        "Staged not tracking Live after a move",
        "move-unproven",
        (r) => ((r.moves[2] as Mutable<MoveObservation>).stagedAfter = "differs"),
      ],
      [
        "a move that published another upload",
        "scope",
        (r) => ((r.moves[1] as Mutable<MoveObservation>).otherPendingUpload = "moved"),
      ],
      [
        "a move that published a foreign row",
        "scope",
        (r) => ((r.moves[0] as Mutable<MoveObservation>).foreign = { ...r.moves[0]!.foreign, live: "moved" }),
      ],
      [
        "a foreign row that changed on Live across a move",
        "foreign-rows",
        (r) => ((r.moves[1] as Mutable<MoveObservation>).foreign = { ...r.moves[1]!.foreign, live: "changed" }),
      ],
      [
        "foreign rows not seen on Live after a move",
        "foreign-rows",
        (r) => ((r.moves[1] as Mutable<MoveObservation>).foreign = { ...r.moves[1]!.foreign, live: "unobserved" }),
      ],
      [
        "a foreign row that did not stay in Staged",
        "foreign-rows",
        (r) => ((r.moves[2] as Mutable<MoveObservation>).foreign = { ...r.moves[2]!.foreign, staged: "changed" }),
      ],
      [
        "a window without any foreign row",
        "foreign-rows",
        (r) => {
          for (const move of r.moves)
            (move as Mutable<MoveObservation>).foreign = { ...move.foreign, rows: 0, waiting: 0 };
        },
      ],
      [
        "another foreign set at a later move",
        "foreign-rows",
        (r) => ((r.moves[2] as Mutable<MoveObservation>).foreign = { ...r.moves[2]!.foreign, rows: 33 }),
      ],
      [
        "moved rows that left Staged after one move and stayed after another",
        "staged-after-move-varies",
        (r) => ((r.moves[1] as Mutable<MoveObservation>).stagedAfter = "tracks-live"),
      ],
      [
        "no move that left another upload staged",
        "scope",
        (r) => ((r.moves[1] as Mutable<MoveObservation>).otherPendingUpload = "none-pending"),
      ],
      [
        "Staged totals not compared before the first write",
        "staged-total",
        (r) => (r.stagedTotalTracksLive = { beforeAnyWrite: "unobserved", rowsCompared: null, rowsDiffering: null }),
      ],
      [
        "Staged totals that differed",
        "staged-total",
        (r) => (r.stagedTotalTracksLive = { beforeAnyWrite: "no", rowsCompared: 9, rowsDiffering: 1 }),
      ],
      [
        "outcome lists that changed between moves",
        "acknowledgement-varies",
        (r) => {
          const lists = r.moves[2]!.acknowledgement!.lists as unknown as Loose[];
          lists[3]!.key = "Failure";
        },
      ],
      [
        "every outcome list filled by a proven move",
        "refusal-lists",
        (r) => {
          for (const move of r.moves)
            (move.acknowledgement as unknown as { lists: Loose[] }).lists = [
              {
                key: "Update",
                items: move.rows,
                uploadSkus: move.rows,
                itemFields: [{ key: "ProductConditionId", kind: "number" }],
              },
            ];
        },
      ],
      [
        "a Live result slower than the product's floor allows",
        "qualification-live-visibility-exceeds-floor",
        (r) => (live(r.moves[0]!).visibleAfterAckMs = { readStarted: 59_000, readCompleted: 79_000 }),
      ],
      ["a form the product does not admit", "qualification-form-mapping-changed", (r) => (r.form = r.form.slice(1))],
      // The requests must be the designed window's: every moved upload staged through the qualified hops.
      [
        "moves without any staged upload",
        "hops",
        (r) => (r.hops = r.hops.filter((hop) => hop.hop === "move" || hop.hop === "liveRead")),
      ],
      [
        "a restore move whose upload was never staged",
        "hops",
        (r) => (r.hops = r.hops.filter((_, index) => index < 16 || index > 18)),
      ],
      ["a step repeated after its writes", "hops", (r) => (r.hops = [...r.hops.slice(0, 6), ...r.hops])],
      [
        "a step armed again more often than is admitted",
        "hops",
        (r) => (r.hops = [...Array.from({ length: 4 }, () => r.hops.slice(0, 2)).flat(), ...r.hops]),
      ],
      [
        "another step's reads between a step's attempts",
        "hops",
        (r) => (r.hops = [...r.hops.slice(0, 6), ...r.hops.slice(11, 13), ...r.hops.slice(6)]),
      ],
      [
        "a compensation upload",
        "hops",
        (r) => {
          for (const index of [16, 17, 18]) (r.hops[index] as Mutable<MoveRunHopRecord>).upload = "compensation";
        },
      ],
      [
        "requests out of order",
        "hops",
        (r) => (r.hops = [...r.hops.slice(0, 6), ...r.hops.slice(11, 20), ...r.hops.slice(6, 11), ...r.hops.slice(20)]),
      ],
      [
        "more reads after a move than the run makes",
        "hops",
        (r) => (r.hops = [...r.hops.slice(0, 10), ...Array.from({ length: 4 }, () => r.hops[9]!), ...r.hops.slice(10)]),
      ],
      [
        "a move observation that is not its request's",
        "hops",
        (r) => ((r.moves[1]!.answer as Mutable<NonNullable<MoveObservation["answer"]>>).byteSize = 97),
      ],
      ["Live reads the requests do not show", "hops", (r) => (live(r.moves[0]!).reads = 2)],
    ];
    for (const [label, code, edit] of refused)
      expect(() => moveToLiveQualificationFromCapture(changed(edit)), label).toThrow(`move-to-live-capture-${code}`);
    expect(() => moveToLiveQualificationFromCapture(null)).toThrow("move-to-live-capture-record");
  });
});
