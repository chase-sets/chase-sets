// The closed vocabulary of the Move to Live qualification run and its value-free receipt. Nothing here reads
// a node or chrome API, so the service worker, through its bundled runtime, and the converter share it.

export const moveRunSteps = ["stage-canary", "move-canary", "stage-restore", "move-restore"] as const;
export type MoveRunStep = (typeof moveRunSteps)[number];
/** The phrase the operator types to arm each step. No phrase arms another step. */
export const moveRunConfirmations: Readonly<Record<MoveRunStep, string>> = Object.freeze({
  "stage-canary": "STAGE CANARY",
  "move-canary": "MOVE CANARY TO LIVE",
  "stage-restore": "STAGE RESTORE",
  "move-restore": "MOVE RESTORE TO LIVE",
});
export const moveRunHops = ["liveRead", "stagedRead", "initialize", "upload", "finalize", "move"] as const;
export type MoveRunHop = (typeof moveRunHops)[number];
export const moveRunWrites: readonly MoveRunHop[] = ["initialize", "upload", "finalize", "move"];
export const uploadPurposes = ["canary", "restore", "compensation"] as const;
export type UploadPurpose = (typeof uploadPurposes)[number];
export const mediaClasses = ["json", "csv", "text", "html", "other", "absent"] as const;
export type MediaClass = (typeof mediaClasses)[number];
export const hopOutcomes = ["read", "unread", "qualified", "refused", "outcome-lists"] as const;
export type HopOutcome = (typeof hopOutcomes)[number];
export const itemValueKinds = ["string", "number", "boolean", "null", "object", "array", "mixed"] as const;
export type ItemValueKind = (typeof itemValueKinds)[number];
export const rowStates = [
  "clean",
  "canary-pending",
  "canary-live",
  "restore-pending",
  "unrecognized",
  "absent",
] as const;
export type RowState = (typeof rowStates)[number];
const liveVerdicts = ["applied", "unchanged", "mismatch", "unread", "not-read"] as const;
const quantityClasses = ["basis-plus-delta", "other", "unobserved"] as const;
const priceClasses = ["upload-price", "other", "unobserved"] as const;
const otherUploadClasses = ["stayed-staged", "moved", "none-pending", "unobserved"] as const;
/**
 * Where the moved rows stand in Staged after their move. Staged is a sparse list of staged rows, so a moved
 * row may leave it (left-staged) or stay with nothing pending and its Live quantity as its total (tracks-live).
 */
const stagedAfterClasses = ["left-staged", "tracks-live", "differs", "not-read"] as const;
const foreignLiveClasses = ["unchanged", "moved", "changed", "unobserved"] as const;
const foreignStagedClasses = ["unchanged", "changed", "not-read"] as const;

export type MoveFormField = Readonly<{
  key: string;
  value: Readonly<{ kind: "literal"; value: string }> | Readonly<{ kind: "upload-id" }>;
}>;
export type MoveRunHopRecord = Readonly<{
  step: MoveRunStep;
  hop: MoveRunHop;
  upload: UploadPurpose | null;
  /** 0 is a redirect the worker did not follow. */
  status: number;
  contentType: MediaClass;
  redirected: "yes" | "no";
  byteSize: number;
  /** Data records of a readable export; null for a write or an unreadable read. */
  records: number | null;
  outcome: HopOutcome;
  durationMs: number;
  startedAt: string;
  completedAt: string;
}>;
export type MoveAcknowledgementList = Readonly<{
  key: string;
  items: number;
  /** Items that name a row of the upload the move named. */
  uploadSkus: number;
  itemFields: readonly Readonly<{ key: string; kind: ItemValueKind }>[];
}>;
export type MoveAcknowledgementRecord = Readonly<{
  shape: "outcome-lists" | "other";
  lists: readonly MoveAcknowledgementList[];
  skuField: string | null;
  /** Items that name a row the upload did not hold. */
  foreignItems: number;
}>;
export type MoveObservation = Readonly<{
  upload: "canary" | "restore";
  rows: number;
  answer: null | Readonly<{
    status: number;
    contentType: MediaClass;
    redirected: "yes" | "no";
    byteSize: number;
    durationMs: number;
  }>;
  acknowledgement: MoveAcknowledgementRecord | null;
  live: Readonly<{
    verdict: (typeof liveVerdicts)[number];
    reads: number;
    /** From the acknowledgement's last byte to the start and the end of the Live read that showed the move. */
    visibleAfterAckMs: null | Readonly<{ readStarted: number; readCompleted: number }>;
    quantity: (typeof quantityClasses)[number];
    price: (typeof priceClasses)[number];
    /** Live rows outside the canary whose quantity or price differs from the read before the move. */
    rowsChangedElsewhere: number | null;
  }>;
  /** What became of the other canary row's pending restore upload, which this move did not name. */
  otherPendingUpload: (typeof otherUploadClasses)[number];
  /**
   * The rows Staged held that the run did not stage, across this move. Counts and classes only.
   * rows: how many there were at the fresh reads before the move. waiting: how many of them held a Staged
   * price or pending delta that was not their Live value, so a move that published them would show.
   * live: moved when at least one shows its Staged value on Live after the move, changed when one differs
   * in another way. staged: whether Staged still held every one of them unchanged after the move.
   */
  foreign: Readonly<{
    rows: number;
    waiting: number;
    live: (typeof foreignLiveClasses)[number];
    staged: (typeof foreignStagedClasses)[number];
  }>;
  stagedAfter: (typeof stagedAfterClasses)[number];
}>;
export type MoveCaptureReceipt = Readonly<{
  schemaVersion: 2;
  kind: "tcgplayer-move-to-live-capture";
  /** Nothing the worker may read names the portal's build, so none is recorded. */
  providerBuild: null;
  capturedAt: string;
  /** The recorded staged-import qualification whose grammar staged every upload of this window. */
  stagedCaptureDigest: string;
  requestSpacingMs: number;
  form: readonly MoveFormField[];
  hops: readonly MoveRunHopRecord[];
  moves: readonly MoveObservation[];
  /** Before any write: every row Staged held that Live also holds, Staged total against Live quantity. */
  stagedTotalTracksLive: Readonly<{
    beforeAnyWrite: "yes" | "no" | "unobserved";
    rowsCompared: number | null;
    rowsDiffering: number | null;
  }>;
  endState: "restored" | "open";
}>;

export const moveReceiptLimits = Object.freeze({ hops: 400, moves: 16, lists: 8, itemFields: 16, items: 1000 });
const memberName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const credentialShape = /(?:cookie|credential|token|ticket|session|anti[-_]?forgery|password|secret)/i;
/** A provider member name the receipt may carry: a plain identifier that is not credential-shaped. */
export const admittedMemberName = (key: string) => memberName.test(key) && !credentialShape.test(key);

function fail(message: string): never {
  throw new Error(`move-to-live-capture-${message}`);
}
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("record");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key))) fail("record");
  return row;
}
function oneOf<const T extends readonly unknown[]>(value: unknown, allowed: T): T[number] {
  if (!allowed.includes(value)) fail("class");
  return value as T[number];
}
function count(value: unknown, max: number, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) fail("number");
  return value;
}
function instant(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
    Number.isNaN(Date.parse(value))
  )
    fail("instant");
  return value;
}
function list(value: unknown, max: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > max) fail("list");
  return value;
}
function name(value: unknown): string {
  if (typeof value !== "string" || !admittedMemberName(value)) fail("member");
  return value;
}
const yesNo = ["yes", "no"] as const;
const maxBytes = 67_108_864;

function decodeHop(value: unknown): MoveRunHopRecord {
  const row = object(value, [
    "step",
    "hop",
    "upload",
    "status",
    "contentType",
    "redirected",
    "byteSize",
    "records",
    "outcome",
    "durationMs",
    "startedAt",
    "completedAt",
  ]);
  const hop = oneOf(row.hop, moveRunHops);
  const read = hop === "liveRead" || hop === "stagedRead";
  const status = count(row.status, 599);
  if (status !== 0 && status < 100) fail("status");
  const outcome = oneOf(row.outcome, hopOutcomes);
  const allowed: readonly HopOutcome[] = read
    ? ["read", "unread"]
    : hop === "move"
      ? ["outcome-lists", "refused"]
      : ["qualified", "refused"];
  if (!allowed.includes(outcome)) fail("outcome");
  const records = row.records === null ? null : count(row.records, 10_000_000);
  if ((outcome === "read") !== (records !== null)) fail("records");
  const upload = row.upload === null ? null : oneOf(row.upload, uploadPurposes);
  if (read !== (upload === null)) fail("upload");
  const startedAt = instant(row.startedAt);
  const completedAt = instant(row.completedAt);
  if (Date.parse(completedAt) < Date.parse(startedAt)) fail("timing");
  return Object.freeze({
    step: oneOf(row.step, moveRunSteps),
    hop,
    upload,
    status,
    contentType: oneOf(row.contentType, mediaClasses),
    redirected: oneOf(row.redirected, yesNo),
    byteSize: count(row.byteSize, maxBytes),
    records,
    outcome,
    durationMs: count(row.durationMs, 600_000, 1),
    startedAt,
    completedAt,
  });
}
function decodeAcknowledgement(value: unknown): MoveAcknowledgementRecord {
  const row = object(value, ["shape", "lists", "skuField", "foreignItems"]);
  const shape = oneOf(row.shape, ["outcome-lists", "other"] as const);
  const keys = new Set<string>();
  const lists = list(row.lists, moveReceiptLimits.lists).map((candidate) => {
    const entry = object(candidate, ["key", "items", "uploadSkus", "itemFields"]);
    const key = name(entry.key);
    if (keys.has(key)) fail("member");
    keys.add(key);
    const items = count(entry.items, moveReceiptLimits.items);
    const fields = new Set<string>();
    const itemFields = list(entry.itemFields, moveReceiptLimits.itemFields).map((field) => {
      const pair = object(field, ["key", "kind"]);
      const fieldKey = name(pair.key);
      if (fields.has(fieldKey)) fail("member");
      fields.add(fieldKey);
      return Object.freeze({ key: fieldKey, kind: oneOf(pair.kind, itemValueKinds) });
    });
    return Object.freeze({
      key,
      items,
      uploadSkus: count(entry.uploadSkus, items),
      itemFields: Object.freeze(itemFields),
    });
  });
  const skuField = row.skuField === null ? null : name(row.skuField);
  // A body that is not the outcome lists carries no member name at all.
  if (shape === "other" && (lists.length !== 0 || skuField !== null)) fail("shape");
  if (shape === "outcome-lists" && lists.length === 0) fail("shape");
  return Object.freeze({
    shape,
    lists: Object.freeze(lists),
    skuField,
    foreignItems: count(row.foreignItems, moveReceiptLimits.items * moveReceiptLimits.lists),
  });
}
function decodeMove(value: unknown): MoveObservation {
  const row = object(value, [
    "upload",
    "rows",
    "answer",
    "acknowledgement",
    "live",
    "otherPendingUpload",
    "foreign",
    "stagedAfter",
  ]);
  let answer: MoveObservation["answer"] = null;
  if (row.answer !== null) {
    const seen = object(row.answer, ["status", "contentType", "redirected", "byteSize", "durationMs"]);
    const status = count(seen.status, 599);
    if (status !== 0 && status < 100) fail("status");
    answer = Object.freeze({
      status,
      contentType: oneOf(seen.contentType, mediaClasses),
      redirected: oneOf(seen.redirected, yesNo),
      byteSize: count(seen.byteSize, maxBytes),
      durationMs: count(seen.durationMs, 600_000, 1),
    });
  }
  const acknowledgement = row.acknowledgement === null ? null : decodeAcknowledgement(row.acknowledgement);
  if (answer === null && acknowledgement !== null) fail("acknowledgement");
  const live = object(row.live, ["verdict", "reads", "visibleAfterAckMs", "quantity", "price", "rowsChangedElsewhere"]);
  const verdict = oneOf(live.verdict, liveVerdicts);
  let visibleAfterAckMs: MoveObservation["live"]["visibleAfterAckMs"] = null;
  if (live.visibleAfterAckMs !== null) {
    const visible = object(live.visibleAfterAckMs, ["readStarted", "readCompleted"]);
    const readStarted = count(visible.readStarted, 3_600_000);
    const readCompleted = count(visible.readCompleted, 3_600_000);
    if (readCompleted < readStarted) fail("timing");
    visibleAfterAckMs = Object.freeze({ readStarted, readCompleted });
  }
  // Only a move the Live read proved carries a visibility time.
  if ((verdict === "applied") !== (visibleAfterAckMs !== null)) fail("visibility");
  const foreign = object(row.foreign, ["rows", "waiting", "live", "staged"]);
  const foreignRows = count(foreign.rows, 10_000_000);
  return Object.freeze({
    upload: oneOf(row.upload, ["canary", "restore"] as const),
    rows: count(row.rows, 2, 1),
    answer,
    acknowledgement,
    live: Object.freeze({
      verdict,
      reads: count(live.reads, 16),
      visibleAfterAckMs,
      quantity: oneOf(live.quantity, quantityClasses),
      price: oneOf(live.price, priceClasses),
      rowsChangedElsewhere: live.rowsChangedElsewhere === null ? null : count(live.rowsChangedElsewhere, 10_000_000),
    }),
    otherPendingUpload: oneOf(row.otherPendingUpload, otherUploadClasses),
    foreign: Object.freeze({
      rows: foreignRows,
      waiting: count(foreign.waiting, foreignRows),
      live: oneOf(foreign.live, foreignLiveClasses),
      staged: oneOf(foreign.staged, foreignStagedClasses),
    }),
    stagedAfter: oneOf(row.stagedAfter, stagedAfterClasses),
  });
}
function decodeForm(value: unknown): readonly MoveFormField[] {
  return Object.freeze(
    list(value, 8).map((candidate) => {
      const row = object(candidate, ["key", "value"]);
      const key = name(row.key);
      const kind = (row.value as { kind?: unknown } | null)?.kind;
      if (kind === "upload-id") {
        object(row.value, ["kind"]);
        return Object.freeze({ key, value: Object.freeze({ kind: "upload-id" as const }) });
      }
      if (kind !== "literal") fail("form");
      const literal = object(row.value, ["kind", "value"]).value;
      // A literal is one of the probe's own constants: a short plain token, never a seller or provider value.
      if (typeof literal !== "string" || !/^[A-Za-z0-9_.-]{0,64}$/.test(literal)) fail("form");
      return Object.freeze({ key, value: Object.freeze({ kind: "literal" as const, value: literal }) });
    }),
  );
}

/** Decode the probe's closed, value-free Move to Live receipt. Unknown members never survive this boundary. */
export function decodeMoveCaptureReceipt(input: unknown): MoveCaptureReceipt {
  const row = object(input, [
    "schemaVersion",
    "kind",
    "providerBuild",
    "capturedAt",
    "stagedCaptureDigest",
    "requestSpacingMs",
    "form",
    "hops",
    "moves",
    "stagedTotalTracksLive",
    "endState",
  ]);
  if (row.schemaVersion !== 2 || row.kind !== "tcgplayer-move-to-live-capture") fail("version");
  // A build identifier nobody observed is not accepted from the file either.
  if (row.providerBuild !== null) fail("provider-build");
  if (typeof row.stagedCaptureDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.stagedCaptureDigest)) fail("digest");
  const tracks = object(row.stagedTotalTracksLive, ["beforeAnyWrite", "rowsCompared", "rowsDiffering"]);
  const beforeAnyWrite = oneOf(tracks.beforeAnyWrite, ["yes", "no", "unobserved"] as const);
  const rowsCompared = tracks.rowsCompared === null ? null : count(tracks.rowsCompared, 10_000_000);
  const rowsDiffering = tracks.rowsDiffering === null ? null : count(tracks.rowsDiffering, 10_000_000);
  if (
    (beforeAnyWrite === "unobserved") !== (rowsCompared === null) ||
    (rowsCompared === null) !== (rowsDiffering === null)
  )
    fail("tracking");
  return Object.freeze({
    schemaVersion: 2,
    kind: "tcgplayer-move-to-live-capture",
    providerBuild: null,
    capturedAt: instant(row.capturedAt),
    stagedCaptureDigest: row.stagedCaptureDigest,
    requestSpacingMs: count(row.requestSpacingMs, 600_000, 1),
    form: decodeForm(row.form),
    hops: Object.freeze(list(row.hops, moveReceiptLimits.hops).map(decodeHop)),
    moves: Object.freeze(list(row.moves, moveReceiptLimits.moves).map(decodeMove)),
    stagedTotalTracksLive: Object.freeze({ beforeAnyWrite, rowsCompared, rowsDiffering }),
    endState: oneOf(row.endState, ["restored", "open"] as const),
  });
}
