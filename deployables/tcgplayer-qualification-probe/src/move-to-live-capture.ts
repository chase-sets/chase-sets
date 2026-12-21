import { createHash } from "node:crypto";
import { unobservedProviderBuild } from "./capture";
import {
  decodeTcgplayerMoveToLiveQualification,
  decodeTcgplayerStagedImportQualification,
  recordedTcgplayerStagedImportQualification,
  tcgplayerLiveExportAuthority,
  tcgplayerLiveMoveMaxMembers,
  tcgplayerLiveMoveReadbackCeilings,
  tcgplayerMoveToLiveAcknowledgementMaxBytes,
  tcgplayerMoveToLiveGrammarVersion,
  type TcgplayerMoveToLiveQualification,
} from "./channels";
import {
  decodeMoveCaptureReceipt,
  type HopOutcome,
  type MoveCaptureReceipt,
  type MoveRunHop,
  type MoveRunHopRecord,
  type MoveRunStep,
  type UploadPurpose,
} from "./move-to-live-receipt";
import { moveRunLimits } from "./move-to-live-run";

function fail(message: string): never {
  throw new Error(`move-to-live-capture-${message}`);
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
    .join(",")}}`;
}
export function moveCaptureDigest(receipt: MoveCaptureReceipt): string {
  return createHash("sha256").update(canonical(receipt)).digest("hex");
}

/**
 * Whether the requests are the designed window's and nothing else, in order: each step's fresh Live and
 * Staged reads, the three qualified staging hops of each upload, each move, and the reads that proved them.
 * A step whose fresh reads stopped it before it wrote anything may have been armed again, up to three times:
 * such an attempt is its two reads and nothing else. A step repeated after a write, a compensation upload,
 * a move without its staged upload or a request out of place does not match.
 */
function designedWindow(hops: readonly MoveRunHopRecord[]): boolean {
  const one = (step: MoveRunStep, hop: MoveRunHop, upload: UploadPurpose | null, outcome: HopOutcome) =>
    `${step}/${hop}/${upload ?? "none"}/${outcome};`;
  const read = (step: MoveRunStep, hop: "liveRead" | "stagedRead") => one(step, hop, null, "read");
  const reads = (step: MoveRunStep) => read(step, "liveRead") + read(step, "stagedRead");
  const before = (step: MoveRunStep) => `(?:${reads(step)}){1,4}`;
  const polls = (step: MoveRunStep, hop: "liveRead" | "stagedRead", most: number) =>
    `(?:${read(step, hop)}){1,${most}}`;
  const staging = (step: MoveRunStep, upload: UploadPurpose) =>
    (["initialize", "upload", "finalize"] as const).map((hop) => one(step, hop, upload, "qualified")).join("");
  const moving = (step: MoveRunStep, upload: UploadPurpose) =>
    before(step) +
    one(step, "move", upload, "outcome-lists") +
    polls(step, "liveRead", moveRunLimits.maxLivePolls) +
    polls(step, "stagedRead", moveRunLimits.maxStagedPolls);
  const window = new RegExp(
    [
      "^",
      before("stage-canary"),
      staging("stage-canary", "canary"),
      polls("stage-canary", "stagedRead", moveRunLimits.maxStagedPolls),
      moving("move-canary", "canary"),
      before("stage-restore"),
      `(?:${staging("stage-restore", "restore")}){2}`,
      polls("stage-restore", "stagedRead", moveRunLimits.maxStagedPolls),
      `(?:${moving("move-restore", "restore")}){2}`,
      "$",
    ].join(""),
  );
  return window.test(hops.map((hop) => one(hop.step, hop.hop, hop.upload, hop.outcome)).join(""));
}

/** What a reviewer of the converted qualification should look at; counts and classes only. */
export type MoveCaptureReview = Readonly<{
  moves: number;
  /** Rows Staged held that the run did not stage: every move left them in Staged and unchanged on Live. */
  foreignRows: number;
  /**
   * The fewest of them, at any move, whose Staged price or pending delta was not their Live value. Only such
   * a row would have shown on Live had a move published it; with none the foreign rows prove nothing more
   * than the window's own second upload does.
   */
  foreignRowsWaiting: number;
  liveReads: number;
  /** Times a step's fresh reads stopped it before any write and it was armed again. */
  stepsArmedAgain: number;
  /** The most Live rows outside the canary that differed across one move. A sale during the window shows here. */
  rowsChangedElsewhere: number;
  /** Outcome lists no Live-proven move filled; the qualification treats each as a refusal list. */
  listsNeverFilled: number;
}>;

/**
 * Convert a closed Move to Live receipt to the exact qualification the product decodes, and re-decode it
 * before returning. Only a window that ended restored, in which every hop was answered as expected, every
 * move was proven on Live and the requests are exactly the designed window's, converts. Each derived value
 * states its rule:
 *
 * 1. scope "named-upload": the first restore move left the other row's pending restore upload in Staged, and
 *    the second restore move then found that row still waiting and moved it. Every move also left every
 *    foreign row, the rows Staged held before the window, waiting in Staged and unchanged on Live.
 * 2. quantity "additive-at-move": the canary move lowered and a restore move raised Live by the upload's delta.
 * 3. stagedTotalTracksLive: before any write, and at the fresh reads of every step that then wrote, every
 *    foreign row that Live holds showed its Live quantity as its Staged total.
 * 3a. stagedAfterMove: after every move the moved rows left Staged, or after every move they stayed there
 *    with nothing pending and their Live quantity as their total. A window that showed both does not convert.
 * 4. hops: the longest move and the longest Live read the window measured.
 * 5. liveVisibleWithinMs: the longest time from a move's acknowledgement to the start of the Live read that
 *    showed it. A Live read started that long after the acknowledgement, or later, showed every moved row.
 * 6. refusalLists: every outcome list that no Live-proven move filled.
 * 7. acknowledgement.maxBytes: the largest answer, plus a kilobyte, plus the largest observed bytes per item
 *    for each member a production move may carry, capped at the product's ceiling.
 * 8. liveReadback limits: twice the largest Live read, capped at the product's ceilings.
 *
 * The result depends on the receipt and the stated time alone: without one it is the time the window's last
 * request completed, never the clock of the machine that converts it.
 */
export function moveToLiveQualificationFromCapture(
  input: unknown,
  statedRecordedAt?: string,
): Readonly<{ qualification: TcgplayerMoveToLiveQualification; review: MoveCaptureReview }> {
  const receipt = decodeMoveCaptureReceipt(input);
  const staged = decodeTcgplayerStagedImportQualification(recordedTcgplayerStagedImportQualification);
  if (receipt.stagedCaptureDigest !== staged.captureDigest) fail("staged-qualification");
  if (receipt.endState !== "restored") fail("window-open");
  if (!receipt.hops.length) fail("window-empty");
  // Every answered request of a convertible window was answered as expected: a refused write or an unread
  // read needs a person to judge the window, not a converter.
  for (const hop of receipt.hops)
    if (hop.status !== 200 || hop.redirected !== "no" || hop.outcome === "refused" || hop.outcome === "unread")
      fail("window-not-clean");
  const windowEnd = receipt.hops.reduce(
    (latest, hop) => (Date.parse(hop.completedAt) > Date.parse(latest) ? hop.completedAt : latest),
    receipt.capturedAt,
  );
  let recordedAt = windowEnd;
  if (statedRecordedAt !== undefined) {
    if (
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(statedRecordedAt) ||
      Number.isNaN(Date.parse(statedRecordedAt))
    )
      fail("recorded-at");
    recordedAt = new Date(Date.parse(statedRecordedAt)).toISOString();
  }
  if (Date.parse(recordedAt) < Date.parse(windowEnd)) fail("recorded-at");

  // The designed window and nothing else: the canary's one move of both rows, then one restore move per row.
  const moves = receipt.moves;
  if (
    moves.filter((move) => move.upload === "canary").length !== 1 ||
    moves[0]!.upload !== "canary" ||
    moves[0]!.rows !== 2
  )
    fail("canary-move");
  for (const move of moves) {
    // A move that published a row it did not name is the opposite of what the record states.
    if (move.otherPendingUpload === "moved" || move.foreign.live === "moved") fail("scope");
    const proven =
      move.answer?.status === 200 &&
      move.answer.redirected === "no" &&
      move.answer.contentType === "json" &&
      move.acknowledgement?.shape === "outcome-lists" &&
      move.acknowledgement.skuField !== null &&
      move.acknowledgement.foreignItems === 0 &&
      move.acknowledgement.lists.reduce((sum, list) => sum + list.uploadSkus, 0) === move.rows &&
      move.live.verdict === "applied" &&
      move.live.quantity === "basis-plus-delta" &&
      move.live.price === "upload-price" &&
      move.live.rowsChangedElsewhere !== null &&
      (move.stagedAfter === "tracks-live" || move.stagedAfter === "left-staged");
    if (!proven) fail("move-unproven");
    if (move.otherPendingUpload === "unobserved") fail("scope");
    // Every foreign row was still waiting in Staged and read on Live as before the move.
    if (move.foreign.rows < 1 || move.foreign.live !== "unchanged" || move.foreign.staged !== "unchanged")
      fail("foreign-rows");
  }
  if (moves.length !== 3 || moves.slice(1).some((move) => move.rows !== 1)) fail("restore-move");
  // The first restore move left the other row's upload waiting in Staged, and the second restore move found
  // that row still waiting at its own fresh reads before it moved it.
  if (moves[1]!.otherPendingUpload !== "stayed-staged" || moves[2]!.otherPendingUpload !== "none-pending")
    fail("scope");
  // One foreign set for the whole window, and one way a moved row stands in Staged afterwards.
  if (moves.some((move) => move.foreign.rows !== moves[0]!.foreign.rows)) fail("foreign-rows");
  if (moves.some((move) => move.stagedAfter !== moves[0]!.stagedAfter)) fail("staged-after-move-varies");
  const tracking = receipt.stagedTotalTracksLive;
  if (tracking.beforeAnyWrite !== "yes" || !tracking.rowsCompared || tracking.rowsDiffering !== 0) fail("staged-total");

  const first = moves[0]!.acknowledgement!;
  const outcomeLists = first.lists.map((list) => list.key);
  const filled = new Set<string>();
  let largestAnswer = 0;
  let bytesPerItem = 0;
  for (const move of moves) {
    const acknowledgement = move.acknowledgement!;
    if (
      acknowledgement.skuField !== first.skuField ||
      acknowledgement.lists.length !== outcomeLists.length ||
      acknowledgement.lists.some((list, index) => list.key !== outcomeLists[index])
    )
      fail("acknowledgement-varies");
    let items = 0;
    for (const list of acknowledgement.lists) {
      items += list.items;
      if (list.items > 0) filled.add(list.key);
    }
    largestAnswer = Math.max(largestAnswer, move.answer!.byteSize);
    bytesPerItem = Math.max(bytesPerItem, Math.ceil(move.answer!.byteSize / Math.max(1, items)));
  }
  const refusalLists = outcomeLists.filter((key) => !filled.has(key));
  if (!refusalLists.length) fail("refusal-lists");
  // Every upload a move named was staged through the qualified hops in this window, and nothing else was
  // sent: the requests are the designed window's, in its order.
  if (!designedWindow(receipt.hops)) fail("hops");
  const moveHops = receipt.hops.filter((hop) => hop.hop === "move");
  const liveReads = receipt.hops.filter((hop) => hop.hop === "liveRead");
  if (moveHops.length !== moves.length || !liveReads.length) fail("hops");
  // Each move observation is the record of its own request and of the Live reads that followed it.
  for (const [index, move] of moves.entries()) {
    const hop = moveHops[index]!;
    const at = receipt.hops.indexOf(hop);
    let reads = 0;
    while (receipt.hops[at + 1 + reads]?.hop === "liveRead") reads += 1;
    if (
      move.upload !== hop.upload ||
      move.answer!.byteSize !== hop.byteSize ||
      move.answer!.durationMs !== hop.durationMs ||
      move.live.reads !== reads
    )
      fail("hops");
  }
  const longest = (durations: readonly number[]) => durations.reduce((max, value) => Math.max(max, value), 1);
  const qualification = {
    schemaVersion: 1 as const,
    grammarVersion: tcgplayerMoveToLiveGrammarVersion,
    source: "founder-session" as const,
    providerBuild: unobservedProviderBuild,
    recordedAt,
    captureDigest: moveCaptureDigest(receipt),
    stagedCaptureDigest: receipt.stagedCaptureDigest,
    scope: "named-upload" as const,
    quantity: "additive-at-move" as const,
    stagedTotalTracksLive: true as const,
    stagedAfterMove:
      moves[0]!.stagedAfter === "left-staged" ? ("rows-leave-staged" as const) : ("rows-stay-tracking-live" as const),
    form: receipt.form,
    hops: {
      move: { maximumDurationMs: longest(moveHops.map((hop) => hop.durationMs)) },
      liveRead: { maximumDurationMs: longest(liveReads.map((hop) => hop.durationMs)) },
    },
    acknowledgement: {
      status: 200,
      contentType: "application/json" as const,
      maxBytes: Math.min(
        tcgplayerMoveToLiveAcknowledgementMaxBytes,
        Math.max(2, largestAnswer + 1024 + bytesPerItem * tcgplayerLiveMoveMaxMembers),
      ),
      outcomeLists,
      refusalLists,
      skuField: first.skuField!,
    },
    liveVisibleWithinMs: moves.reduce((max, move) => Math.max(max, move.live.visibleAfterAckMs!.readStarted), 0),
    liveReadback: {
      header: [...tcgplayerLiveExportAuthority.header],
      maxBytes: Math.min(
        tcgplayerLiveMoveReadbackCeilings.maxBytes,
        Math.max(1, 2 * liveReads.reduce((max, hop) => Math.max(max, hop.byteSize), 0)),
      ),
      maxRecords: Math.min(
        tcgplayerLiveMoveReadbackCeilings.maxRecords,
        Math.max(1, 2 * liveReads.reduce((max, hop) => Math.max(max, hop.records ?? 0), 0)),
      ),
    },
  };
  let decoded: TcgplayerMoveToLiveQualification;
  try {
    decoded = decodeTcgplayerMoveToLiveQualification(qualification);
  } catch (error) {
    // The product's own refusal code names what the window did not show.
    const code = (error as { code?: unknown } | null)?.code;
    fail(typeof code === "string" && /^[a-z-]{1,64}$/.test(code) ? `qualification-${code}` : "qualification");
  }
  return Object.freeze({
    qualification: decoded,
    review: Object.freeze({
      moves: moves.length,
      foreignRows: moves[0]!.foreign.rows,
      foreignRowsWaiting: moves.reduce((min, move) => Math.min(min, move.foreign.waiting), moves[0]!.foreign.waiting),
      liveReads: liveReads.length,
      // Every Live read is a step's first request or a read after a move; the designed window has five steps.
      stepsArmedAgain: liveReads.length - moves.reduce((sum, move) => sum + move.live.reads, 0) - 5,
      rowsChangedElsewhere: moves.reduce((max, move) => Math.max(max, move.live.rowsChangedElsewhere!), 0),
      listsNeverFilled: refusalLists.length,
    }),
  });
}
