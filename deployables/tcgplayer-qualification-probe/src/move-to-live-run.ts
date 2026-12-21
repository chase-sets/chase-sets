// The Move to Live qualification run: four armed steps, each admitted from fresh Live and Staged reads, and
// the closed receipt they leave. This module makes no chrome or fetch call; the service worker supplies its
// requests, clock and storage, so the same code runs against the loopback harness.
//
// Staged is a sparse list of staged rows, not a copy of Live. The rows it holds before the window are the
// foreign set: somebody else's staged changes, which the run never stages over, never moves and checks at
// every step. The canary rows are Live rows Staged does not hold.
import {
  acknowledgeTcgplayerStagedImportHop,
  buildTcgplayerStagedImportEnvelope,
  decodeTcgplayerStagedImportQualification,
  parseStrictJson,
  parseTcgplayerLiveMoveRead,
  parseTcgplayerStagedImportReadback,
  recordedTcgplayerStagedImportQualification,
  tcgplayerLaneDefaults,
  tcgplayerLiveExportAuthority,
  tcgplayerLiveMoveReadbackCeilings,
  tcgplayerMoveToLiveAdmittedFormKeys,
  tcgplayerMoveToLiveAuthority,
  tcgplayerMoveToLiveVisibilityCeilingMs,
  type TcgplayerStagedImportReadbackRow,
} from "./channels";
import {
  admittedMemberName,
  decodeMoveCaptureReceipt,
  moveReceiptLimits,
  moveRunConfirmations,
  moveRunHops,
  moveRunSteps,
  moveRunWrites,
  rowStates,
  uploadPurposes,
  type ItemValueKind,
  type MediaClass,
  type MoveAcknowledgementRecord,
  type MoveCaptureReceipt,
  type MoveFormField,
  type MoveObservation,
  type MoveRunHop,
  type MoveRunHopRecord,
  type MoveRunStep,
  type RowState,
  type UploadPurpose,
} from "./move-to-live-receipt";
import { ADD, PRICE, TOTAL, minorOrNull, preferredCanaryIds, sellerEqual, strictUploadPrice } from "./staged-rows";

export { moveRunConfirmations, moveRunSteps };

const store = tcgplayerLaneDefaults.store;
/**
 * Pacing is the founder app's production store-host throttle, as the product scheduler mirrors it: one
 * request at a time, starts at least its delay apart, and its longest wait after a stop, a restart or any
 * answer that is not 200.
 */
export const moveRunLimits = Object.freeze({
  spacingMs: store.delay,
  cooldownMs: Math.max(store.maxDelay, store.rateLimitCooldownMs),
  /** Every upload the install may ever stage: the canary and the restore or compensation uploads after it. */
  maxUploads: 8,
  /** Live reads after one move while the move is not yet visible. */
  maxLivePolls: 4,
  /** Staged reads after an upload or a move while Staged does not yet show it. */
  maxStagedPolls: 4,
});
/** The worker-origin paths of the run, from the product's own authorities. */
export const moveRunPaths = Object.freeze({
  liveRead: `${tcgplayerLiveExportAuthority.path}?${tcgplayerLiveExportAuthority.query}`,
  move: tcgplayerMoveToLiveAuthority.movePath,
});
/**
 * The move form the founder's production app sends, in its order. The literals are that app's constants and
 * the upload id is the one initialize issued; the receipt states the form so the qualification can carry it.
 */
export const moveToLiveCandidateForm: readonly MoveFormField[] = Object.freeze([
  Object.freeze({ key: "scope", value: Object.freeze({ kind: "literal" as const, value: "3" }) }),
  Object.freeze({ key: "connectionId", value: Object.freeze({ kind: "literal" as const, value: "" }) }),
  Object.freeze({ key: "stagedPricingUploadId", value: Object.freeze({ kind: "upload-id" as const }) }),
  Object.freeze({ key: "type", value: Object.freeze({ kind: "literal" as const, value: "Pricing" }) }),
]);

export type MoveRunAnswer = Readonly<{
  status: number;
  contentType: string | null;
  redirected: boolean;
  bytes: Uint8Array;
}>;
export type MoveRunPorts = Readonly<{
  /**
   * Sends one request and reads its whole answer. It rejects with an Error whose message is a closed reason
   * when the request ran out of time, was stopped or lost its connection.
   */
  request(hop: MoveRunHop, body: string | null): Promise<MoveRunAnswer>;
  /** Resolves after the wait, or rejects with the stop reason. */
  wait(ms: number): Promise<void>;
  /** Why the run was told to stop, or null while it may go on. */
  stopReason(): string | null;
  wall(): number;
  monotonic(): number;
  load(): Promise<unknown>;
  save(journal: unknown): Promise<void>;
  digest(bytes: Uint8Array): Promise<string>;
}>;

type Upload = {
  purpose: UploadPurpose;
  /** Canary row indexes, never seller identifiers. */
  rows: number[];
  /** The identifier initialize issued. It stays in the journal and never reaches a receipt, a result or a status. */
  id: string | null;
  /**
   * started: a write for it may have left. verified: a Staged read right after staging showed exactly its
   * rows as it wanted them. resolved: a later read accounted for it; it is never moved.
   */
  stage: "started" | "verified" | "resolved";
  /** Its rows may have reached the portal: the upload hop was journaled. */
  rowsSent: boolean;
  /** sent: the one move for it may have left. applied: a Live read proved it. */
  move: "none" | "sent" | "applied";
  /** Its rows were found already applied, so it is never moved. */
  superseded: boolean;
};
export type MoveRunStop = Readonly<{
  state: "stopped";
  run: "move-to-live";
  step: MoveRunStep;
  reason: string;
  lastHop: MoveRunHop | null;
  writeSent: "yes" | "no";
  outcome: "refused" | "outcome-unknown";
  rows: readonly RowState[] | null;
}>;
export type MoveRunComplete = Readonly<{
  state: "step-complete";
  run: "move-to-live";
  step: MoveRunStep;
  rows: readonly RowState[];
  uploadsStaged: number;
  /** Uploads whose rows may have reached the portal and that no Staged read has accounted for. */
  unresolvedUploads: number;
  next: MoveRunStep | null;
  /** restored: both rows read clean, Staged and Live hold the foreign rows unchanged and no upload is unresolved. */
  window: "restored" | "open";
}>;
type Journal = {
  schemaVersion: 2;
  /** One digest over the Live baseline and the Staged baseline the window was started with. */
  baselineDigest: string | null;
  uploads: Upload[];
  /** The step in progress, written before each request so a worker that ends mid-step is known. */
  open: null | { step: MoveRunStep; hop: MoveRunHop | null; writeSent: boolean };
  stop: MoveRunStop | null;
  receipt: Mutable<MoveCaptureReceipt> | null;
};
type Mutable<T> = { -readonly [K in keyof T]: T[K] extends readonly (infer U)[] ? U[] : T[K] };

class Stop extends Error {}
/** A refusal before any request of the step: nothing was sent and the journal is untouched. */
class Refusal extends Error {}
const closedReason = (error: unknown, fallback: string) => {
  const reason = error instanceof Error ? error.message : "";
  return /^[a-z][A-Za-z0-9-]{0,63}$/.test(reason) ? reason : fallback;
};
function stop(reason: string): never {
  throw new Stop(reason);
}

type LiveRow = Readonly<{ quantity: number; price: number | null }>;
type LiveRead = Readonly<{
  rows: ReadonlyMap<string, LiveRow>;
  order: readonly string[];
  repeated: ReadonlySet<string>;
  /** Every row of the export as its cells read, custom listings included: what a Staged row is compared against. */
  all: ReadonlyMap<string, StagedRow>;
}>;
/** The operator's two page exports, taken before the window: what restore returns to and what must not change. */
type Baseline = Readonly<{ live: LiveRead; staged: ReadonlyMap<string, StagedRow> }>;
type StagedRow = Readonly<{
  total: number | null;
  add: number | null;
  price: number | null;
  source: TcgplayerStagedImportReadbackRow;
}>;
type Canary = Readonly<{ id: string; quantity: number; price: number }>;
/** The foreign set, the Staged baseline's rows, as one pair of reads shows it. Counts and reasons only. */
type ForeignView = Readonly<{
  rows: number;
  /** Foreign rows Live holds too: their Staged total was compared with their Live quantity. */
  compared: number;
  /** Of those, the rows whose Staged total is not their Live quantity. */
  differing: number;
  /**
   * Foreign rows Staged holds with a quantity delta waiting, whatever their total shows. A move that
   * published one would change a Live quantity, which a later read could not tell from a sale, so no step
   * writes while there is one.
   */
  pending: number;
  /**
   * Why Staged does not hold exactly the foreign rows, each with the baseline's seller columns, or null. A row
   * Live holds may show another total, which is compared with Live instead; any other row beside the canary
   * rows, a missing row or a changed cell is a change.
   */
  staged: "foreign-rows-changed" | "staged-row-unreadable" | null;
  /** Why Live does not hold the foreign rows as the Live baseline did, or null. A lower quantity is a sale. */
  live: "foreign-live-rows-changed" | null;
}>;
type Snapshot = Readonly<{
  live: LiveRead;
  staged: ReadonlyMap<string, StagedRow>;
  states: readonly RowState[];
  /** Whether Staged holds each canary row at all. */
  inStaged: readonly boolean[];
  foreign: ForeignView;
}>;

const decodeText = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
};
/** A Live export as the product's Live readback parses it, under the pinned Live header. */
function readLive(text: string): LiveRead | null {
  let parsed;
  try {
    parsed = parseTcgplayerLiveMoveRead(text, tcgplayerLiveMoveReadbackCeilings.maxRecords);
  } catch {
    return null;
  }
  if (parsed.kind !== "read") return null;
  const rows = new Map<string, LiveRow>();
  const order: string[] = [];
  const repeated = new Set<string>();
  for (const row of parsed.rows) {
    const id = row.externalKey.startsWith("product:") ? row.externalKey.slice("product:".length) : "";
    if (!/^\d+$/.test(id)) return null;
    if (rows.has(id)) repeated.add(id);
    else order.push(id);
    rows.set(id, { quantity: row.totalQuantity, price: row.priceAmountMinor });
  }
  // The same export read row by row. The product's Live readback sets custom listings aside; Staged holds
  // them, so they are read here to be compared like any other row.
  const all = exportRows(text, tcgplayerLiveExportAuthority.header, {
    maxBytes: tcgplayerLiveMoveReadbackCeilings.maxBytes,
    maxRows: tcgplayerLiveMoveReadbackCeilings.maxRecords,
  });
  if (!all || order.some((id) => !all.has(id))) return null;
  return { rows, order, repeated, all };
}
const integer = (value: string | undefined, blank: number | null): number | null =>
  value === undefined || value === "" ? blank : /^-?\d{1,9}$/.test(value) ? Number(value) : null;
/**
 * Every row of an export under its exact header, as the product's Staged readback parses one: SKU rows and
 * custom listing rows alike. A repeated id, a row of another width or an export past its limits is no read.
 */
function exportRows(
  text: string,
  header: readonly string[],
  limits: Readonly<{ maxBytes?: number; maxRows?: number }> = {},
): ReadonlyMap<string, StagedRow> | null {
  let parsed;
  try {
    parsed = parseTcgplayerStagedImportReadback(text, { ...limits, expectedHeader: header });
  } catch {
    return null;
  }
  if (parsed.completeness !== null) return null;
  const rows = new Map<string, StagedRow>();
  for (const row of parsed.rows) {
    const total = integer(row.sellerColumns[TOTAL], null);
    const add = integer(row.sellerColumns[ADD], 0);
    const price = minorOrNull(row.sellerColumns[PRICE]);
    rows.set(row.id, { total, add, price, source: row });
  }
  return rows;
}
/** A Staged export under the qualified header. */
const readStaged = (text: string, header: readonly string[]) => exportRows(text, header);
/** Data records of an export: its line count less the header, never less than the logical records. */
const recordsOf = (text: string) =>
  Math.max(0, text.split("\n").length - 1 - (text.endsWith("\n") || text === "" ? 1 : 0));

/**
 * Where one canary row stands, read from Live and Staged alone. The Live price says whether the canary is on
 * Live; the Staged pending delta and price say what is waiting. A Staged total counts its pending delta.
 * Staged is sparse: a row it does not hold has nothing waiting, which is how a canary row starts and how a
 * moved row may end. "absent" means Live does not hold the row.
 */
export function canaryRowState(
  live: LiveRow | undefined,
  staged: Pick<StagedRow, "total" | "add" | "price"> | undefined,
  basePrice: number,
): RowState {
  if (!live) return "absent";
  if (live.price === null) return "unrecognized";
  if (!staged)
    return live.price === basePrice ? "clean" : live.price === basePrice + 1 ? "canary-live" : "unrecognized";
  if (staged.total === null || staged.add === null || staged.price === null) return "unrecognized";
  if (staged.total !== live.quantity + staged.add) return "unrecognized";
  const liveAt = live.price === basePrice ? "base" : live.price === basePrice + 1 ? "canary" : null;
  const stagedAt = staged.price === basePrice ? "base" : staged.price === basePrice + 1 ? "canary" : null;
  if (liveAt === "base" && staged.add === 0 && stagedAt === "base") return "clean";
  if (liveAt === "base" && staged.add === -1 && stagedAt === "canary") return "canary-pending";
  if (liveAt === "canary" && staged.add === 0 && stagedAt === "canary") return "canary-live";
  if (liveAt === "canary" && staged.add === 1 && stagedAt === "base") return "restore-pending";
  return "unrecognized";
}

/**
 * The canary rule of make-canary.mjs, read from the Live baseline and the Staged baseline: both preferred
 * rows, else the first two eligible. A row Staged holds is never eligible: it carries somebody else's staged
 * change, or one left from an earlier run, and the canary must not touch it.
 */
export function selectCanaryRows(live: LiveRead, staged: ReadonlyMap<string, unknown>): readonly Canary[] {
  const eligible = live.order.filter((id) => {
    const row = live.rows.get(id)!;
    return !live.repeated.has(id) && row.quantity >= 2 && row.price !== null && !staged.has(id);
  });
  const preferred = preferredCanaryIds.filter((id) => eligible.includes(id));
  const chosen = preferred.length === 2 ? preferred : eligible.slice(0, 2);
  if (chosen.length !== 2) throw new Refusal("two-eligible-rows-required");
  return chosen.map((id) => {
    const row = live.rows.get(id)!;
    return { id, quantity: row.quantity, price: row.price! };
  });
}

/** One row read twice: every seller column but the total is the same, and the total is the same or lower. */
function sameOrSold(was: StagedRow, now: StagedRow): boolean {
  if (!sellerEqual(was.source.sellerColumns, now.source.sellerColumns, [TOTAL])) return false;
  if (was.source.sellerColumns[TOTAL] === now.source.sellerColumns[TOTAL]) return true;
  // A sale lowers a quantity; nothing the window allows raises one.
  return was.total !== null && now.total !== null && now.total <= was.total;
}
/** The foreign set as these two reads show it, against the two baselines. */
function foreignView(
  baseline: Baseline,
  canaryIds: ReadonlySet<string>,
  live: LiveRead,
  staged: ReadonlyMap<string, StagedRow>,
): ForeignView {
  let changed = false;
  let unreadable = false;
  let liveChanged = false;
  let compared = 0;
  let differing = 0;
  let pending = 0;
  // A row that is neither a canary row nor one the Staged baseline held was staged by somebody else since.
  for (const id of staged.keys()) if (!canaryIds.has(id) && !baseline.staged.has(id)) changed = true;
  for (const [id, was] of baseline.staged) {
    const now = staged.get(id);
    const wasLive = baseline.live.all.get(id);
    const nowLive = live.all.get(id);
    if (!wasLive !== !nowLive || (wasLive && nowLive && !sameOrSold(wasLive, nowLive))) liveChanged = true;
    if (!now) {
      changed = true;
      continue;
    }
    // Read from the row itself, not inferred from its total: a delta may wait without showing in the total.
    if (now.add === null) unreadable = true;
    else if (now.add !== 0) pending += 1;
    if (!wasLive || !nowLive) {
      // A row Live does not hold has no quantity to follow: every seller column is the baseline's.
      if (!sellerEqual(was.source.sellerColumns, now.source.sellerColumns)) changed = true;
      continue;
    }
    if (!sellerEqual(was.source.sellerColumns, now.source.sellerColumns, [TOTAL])) changed = true;
    if (now.total === null || nowLive.total === null) unreadable = true;
    else {
      compared += 1;
      if (now.total !== nowLive.total) differing += 1;
    }
  }
  return {
    rows: baseline.staged.size,
    compared,
    differing,
    pending,
    staged: changed ? "foreign-rows-changed" : unreadable ? "staged-row-unreadable" : null,
    live: liveChanged ? "foreign-live-rows-changed" : null,
  };
}
/** Foreign rows whose Staged price or pending delta is not their Live value: a move of them would show on Live. */
function foreignWaiting(baseline: Baseline, seen: Pick<Snapshot, "live" | "staged">): number {
  let waiting = 0;
  for (const id of baseline.staged.keys()) {
    const row = seen.staged.get(id);
    const live = seen.live.all.get(id);
    if (row && (!live || row.price !== live.price || row.add !== 0)) waiting += 1;
  }
  return waiting;
}
/**
 * What a move did to the foreign rows on Live, from the Live read before it and the latest one after it.
 * moved: a row shows the price or the pending delta Staged held for it, or a row only Staged held now reads
 * on Live. changed: a row differs in another way. A lower quantity alone is a sale.
 */
function foreignAcrossMove(
  baseline: Baseline,
  before: Pick<Snapshot, "live" | "staged">,
  latest: LiveRead,
): "unchanged" | "moved" | "changed" {
  let verdict: "unchanged" | "changed" = "unchanged";
  for (const id of baseline.staged.keys()) {
    const was = before.live.all.get(id);
    const now = latest.all.get(id);
    if (!was && !now) continue;
    if (!was) return "moved";
    if (!now) {
      verdict = "changed";
      continue;
    }
    const waiting = before.staged.get(id);
    const priceMoved =
      !!waiting && waiting.price !== null && waiting.price !== was.price && now.price === waiting.price;
    const deltaMoved = !!waiting && !!waiting.add && was.total !== null && now.total === was.total + waiting.add;
    if (priceMoved || deltaMoved) return "moved";
    if (!sameOrSold(was, now)) verdict = "changed";
  }
  return verdict;
}

const kindOf = (value: unknown): ItemValueKind =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : typeof value === "string"
        ? "string"
        : typeof value === "number"
          ? "number"
          : typeof value === "boolean"
            ? "boolean"
            : "object";
const otherAcknowledgement: MoveAcknowledgementRecord = Object.freeze({
  shape: "other",
  lists: Object.freeze([]),
  skuField: null,
  foreignItems: 0,
});
/**
 * Reads a move answer into member names and value kinds only. The body counts as outcome lists when it is an
 * object whose every member is a list of objects with plain member names; anything else is "other" and leaves
 * no name behind. The SKU field is the one item member that every item carries and that names every row of
 * the upload.
 */
export function classifyMoveAcknowledgement(text: string, uploadSkus: readonly string[]): MoveAcknowledgementRecord {
  let body: unknown;
  try {
    // The product's move executor reads its answer this way: a body with a repeated member has no one
    // reading, so it is no acknowledgement there and none here.
    body = parseStrictJson(text);
  } catch {
    return otherAcknowledgement;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return otherAcknowledgement;
  const entries = Object.entries(body as Record<string, unknown>);
  if (entries.length < 1 || entries.length > moveReceiptLimits.lists) return otherAcknowledgement;
  const all: Record<string, unknown>[] = [];
  const lists: { key: string; items: Record<string, unknown>[]; fields: Map<string, ItemValueKind> }[] = [];
  for (const [key, value] of entries) {
    if (!admittedMemberName(key) || !Array.isArray(value) || value.length > moveReceiptLimits.items)
      return otherAcknowledgement;
    const fields = new Map<string, ItemValueKind>();
    const items: Record<string, unknown>[] = [];
    for (const item of value as unknown[]) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return otherAcknowledgement;
      for (const [field, held] of Object.entries(item as Record<string, unknown>)) {
        if (!admittedMemberName(field)) return otherAcknowledgement;
        const kind = kindOf(held);
        fields.set(field, fields.has(field) && fields.get(field) !== kind ? "mixed" : kind);
      }
      if (fields.size > moveReceiptLimits.itemFields) return otherAcknowledgement;
      items.push(item as Record<string, unknown>);
    }
    all.push(...items);
    lists.push({ key, items, fields });
  }
  const names = (item: Record<string, unknown>, field: string) =>
    Object.hasOwn(item, field) && (typeof item[field] === "string" || typeof item[field] === "number")
      ? String(item[field])
      : null;
  const candidates = all.length
    ? Object.keys(all[0]!).filter(
        (field) =>
          all.every((item) => names(item, field) !== null) &&
          uploadSkus.every((sku) => all.some((item) => names(item, field) === sku)),
      )
    : [];
  const skuField = candidates.length === 1 ? candidates[0]! : null;
  const inUpload = (item: Record<string, unknown>) => skuField !== null && uploadSkus.includes(names(item, skuField)!);
  return Object.freeze({
    shape: "outcome-lists",
    lists: Object.freeze(
      lists.map((entry) =>
        Object.freeze({
          key: entry.key,
          items: entry.items.length,
          uploadSkus: entry.items.filter(inUpload).length,
          itemFields: Object.freeze([...entry.fields].map(([key, kind]) => Object.freeze({ key, kind }))),
        }),
      ),
    ),
    skuField,
    foreignItems: skuField === null ? 0 : all.filter((item) => !inUpload(item)).length,
  });
}

function mediaClass(value: string | null): MediaClass {
  if (value === null) return "absent";
  const type = value.split(";", 1)[0]!.trim().toLowerCase();
  // Only the plain JSON type: the product's move acknowledgement admits nothing else.
  if (type === "application/json") return "json";
  if (type === "text/csv" || type === "application/csv") return "csv";
  if (type === "text/plain") return "text";
  if (type === "text/html") return "html";
  return "other";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const reasonShape = /^[a-z][A-Za-z0-9-]{0,63}$/;
/** Reads the stored journal back only when every member is exact; anything else is not a journal. */
function decodeJournal(input: unknown): Journal | null {
  if (!isRecord(input) || !exact(input, ["schemaVersion", "baselineDigest", "uploads", "open", "stop", "receipt"]))
    return null;
  if (input.schemaVersion !== 2) return null;
  if (
    input.baselineDigest !== null &&
    !(typeof input.baselineDigest === "string" && /^[a-f0-9]{64}$/.test(input.baselineDigest))
  )
    return null;
  if (!Array.isArray(input.uploads) || input.uploads.length > moveRunLimits.maxUploads) return null;
  const uploads: Upload[] = [];
  for (const value of input.uploads as unknown[]) {
    if (!isRecord(value) || !exact(value, ["purpose", "rows", "id", "stage", "rowsSent", "move", "superseded"]))
      return null;
    const rows = value.rows;
    if (
      !(uploadPurposes as readonly unknown[]).includes(value.purpose) ||
      !Array.isArray(rows) ||
      rows.length < 1 ||
      rows.length > 2 ||
      rows.some((row) => row !== 0 && row !== 1) ||
      new Set(rows).size !== rows.length ||
      !(value.id === null || (typeof value.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value.id))) ||
      !["started", "verified", "resolved"].includes(value.stage as string) ||
      typeof value.rowsSent !== "boolean" ||
      // Rows are sent only under the identifier initialize issued.
      (value.rowsSent && value.id === null) ||
      (value.stage !== "started" && !value.rowsSent) ||
      !["none", "sent", "applied"].includes(value.move as string) ||
      typeof value.superseded !== "boolean" ||
      // Only a verified upload with an identifier can ever have been moved, and a compensation never is.
      (value.move !== "none" &&
        (value.stage !== "verified" || value.id === null || value.purpose === "compensation")) ||
      (value.purpose === "restore" && rows.length !== 1)
    )
      return null;
    uploads.push({
      purpose: value.purpose as UploadPurpose,
      rows: [...(rows as number[])],
      id: value.id as string | null,
      stage: value.stage as Upload["stage"],
      rowsSent: value.rowsSent,
      move: value.move as Upload["move"],
      superseded: value.superseded,
    });
  }
  if (uploads.some((upload, index) => (upload.purpose === "canary") !== (index === 0))) return null;
  const hop = (value: unknown) => value === null || (moveRunHops as readonly unknown[]).includes(value);
  const step = (value: unknown) => (moveRunSteps as readonly unknown[]).includes(value);
  let open: Journal["open"] = null;
  if (input.open !== null) {
    const value = input.open;
    if (!isRecord(value) || !exact(value, ["step", "hop", "writeSent"])) return null;
    if (!step(value.step) || !hop(value.hop) || typeof value.writeSent !== "boolean") return null;
    open = { step: value.step as MoveRunStep, hop: value.hop as MoveRunHop | null, writeSent: value.writeSent };
  }
  let stopped: MoveRunStop | null = null;
  if (input.stop !== null) {
    const value = input.stop;
    if (
      !isRecord(value) ||
      !exact(value, ["state", "run", "step", "reason", "lastHop", "writeSent", "outcome", "rows"]) ||
      value.state !== "stopped" ||
      value.run !== "move-to-live" ||
      !step(value.step) ||
      typeof value.reason !== "string" ||
      !reasonShape.test(value.reason) ||
      !hop(value.lastHop) ||
      !["yes", "no"].includes(value.writeSent as string) ||
      value.outcome !== (value.writeSent === "yes" ? "outcome-unknown" : "refused") ||
      !(
        value.rows === null ||
        (Array.isArray(value.rows) &&
          value.rows.length === 2 &&
          value.rows.every((state) => (rowStates as readonly unknown[]).includes(state)))
      )
    )
      return null;
    stopped = stopRecord(
      value.step as MoveRunStep,
      value.reason,
      value.lastHop as MoveRunHop | null,
      value.writeSent === "yes",
      value.rows as RowState[] | null,
    );
  }
  let receipt: Journal["receipt"] = null;
  if (input.receipt !== null) {
    try {
      receipt = structuredClone(decodeMoveCaptureReceipt(input.receipt)) as Journal["receipt"];
    } catch {
      return null;
    }
  }
  return {
    schemaVersion: 2,
    baselineDigest: input.baselineDigest as string | null,
    uploads,
    open,
    stop: stopped,
    receipt,
  };
}
function stopRecord(
  step: MoveRunStep,
  reason: string,
  lastHop: MoveRunHop | null,
  writeSent: boolean,
  rows: readonly RowState[] | null,
): MoveRunStop {
  return Object.freeze({
    state: "stopped",
    run: "move-to-live",
    step,
    reason,
    lastHop,
    writeSent: writeSent ? "yes" : "no",
    outcome: writeSent ? "outcome-unknown" : "refused",
    rows: rows === null ? null : Object.freeze([...rows]),
  });
}

/** The run of one install. Its journal is the only thing kept in extension storage. */
export function createMoveToLiveRun(ports: MoveRunPorts) {
  const qualification = decodeTcgplayerStagedImportQualification(recordedTcgplayerStagedImportQualification);
  if (
    moveToLiveCandidateForm.length !== tcgplayerMoveToLiveAdmittedFormKeys.length ||
    moveToLiveCandidateForm.some((field, index) => field.key !== tcgplayerMoveToLiveAdmittedFormKeys[index])
  )
    throw new Error("move-form-not-admitted");
  let journal: Journal = { schemaVersion: 2, baselineDigest: null, uploads: [], open: null, stop: null, receipt: null };
  let unavailable = false;
  let running = false;
  let lastStart: number | null = null;
  let notBefore: number | null = null;
  const ready = (async () => {
    try {
      const stored = await ports.load();
      if (stored === undefined || stored === null) return;
      const decoded = decodeJournal(stored);
      if (!decoded) {
        unavailable = true;
        return;
      }
      journal = decoded;
      // A step still open was cut short by a worker that ended. Its write counts as sent when it may have been.
      if (journal.open) {
        journal.stop = stopRecord(
          journal.open.step,
          "run-interrupted",
          journal.open.hop,
          journal.open.writeSent || (journal.open.hop !== null && moveRunWrites.includes(journal.open.hop)),
          null,
        );
        journal.open = null;
      }
      // When the last request started is not known after a restart, the next one waits the longest spacing.
      notBefore = ports.monotonic() + moveRunLimits.cooldownMs;
    } catch {
      unavailable = true;
    }
  })();
  const iso = () => new Date(ports.wall()).toISOString();
  async function save(): Promise<void> {
    try {
      await ports.save(structuredClone(journal));
    } catch {
      throw new Stop("latch-unavailable");
    }
  }
  const halt = () => {
    const reason = ports.stopReason();
    if (reason !== null) throw new Stop(closedReason(new Error(reason), "stopped"));
  };

  type Context = {
    step: MoveRunStep;
    baseline: Baseline;
    canary: readonly Canary[];
    lastHop: MoveRunHop | null;
    writeSent: boolean;
    states: readonly RowState[] | null;
    uploadsStaged: number;
  };
  /**
   * One paced request. The journal learns of it before it is sent, so a worker that dies mid-hop cannot look
   * unsent. `journaled` records a write's intent just before that save and returns how to take it back; it is
   * taken back only when the save fails, which is the one case where nothing can have left.
   */
  async function send(
    context: Context,
    hop: MoveRunHop,
    upload: Upload | null,
    body: string | null,
    journaled?: () => () => void,
  ) {
    halt();
    for (;;) {
      const now = ports.monotonic();
      const due = Math.max(lastStart === null ? now : lastStart + moveRunLimits.spacingMs, notBefore ?? now);
      if (due <= now) break;
      try {
        await ports.wait(due - now);
      } catch (error) {
        throw new Stop(closedReason(error, "stopped"));
      }
      halt();
    }
    const write = moveRunWrites.includes(hop);
    const receipt = journal.receipt!;
    if (receipt.hops.length >= moveReceiptLimits.hops) stop("window-request-limit-reached");
    const undo = journaled?.();
    const wasOpen = journal.open;
    const wasEndState = receipt.endState;
    journal.open = { step: context.step, hop, writeSent: context.writeSent || write };
    if (write) receipt.endState = "open";
    try {
      await save();
    } catch (error) {
      undo?.();
      journal.open = wasOpen;
      receipt.endState = wasEndState;
      throw error;
    }
    const started = ports.monotonic();
    const startedAt = iso();
    lastStart = started;
    notBefore = null;
    context.lastHop = hop;
    if (write) context.writeSent = true;
    let answer: MoveRunAnswer;
    try {
      answer = await ports.request(hop, body);
    } catch (error) {
      // A time limit, a stop and a lost connection land here. A write that ends this way was sent.
      notBefore = ports.monotonic() + moveRunLimits.cooldownMs;
      throw new Stop(closedReason(error, `${hop}-transport-failed`));
    }
    const completed = ports.monotonic();
    if (answer.status !== 200) notBefore = completed + moveRunLimits.cooldownMs;
    const record: Mutable<MoveRunHopRecord> = {
      step: context.step,
      hop,
      upload: upload?.purpose ?? null,
      status: answer.redirected ? 0 : answer.status,
      contentType: mediaClass(answer.contentType),
      redirected: answer.redirected ? "yes" : "no",
      byteSize: answer.bytes.byteLength,
      records: null,
      outcome: write ? "refused" : "unread",
      durationMs: Math.max(1, Math.round(completed - started)),
      startedAt,
      completedAt: iso(),
    };
    receipt.hops.push(record);
    return { answer, record, started, completed };
  }
  async function liveRead(context: Context) {
    const sent = await send(context, "liveRead", null, null);
    const { answer, record } = sent;
    if (answer.redirected) stop("live-read-redirected");
    if (answer.status !== 200 || record.contentType !== "csv") stop("live-read-refused");
    if (answer.bytes.byteLength > tcgplayerLiveMoveReadbackCeilings.maxBytes) stop("live-read-overflow");
    const text = decodeText(answer.bytes);
    const live = text === null ? null : readLive(text);
    if (text === null || live === null) return stop("live-read-unreadable");
    record.outcome = "read";
    record.records = recordsOf(text);
    return { live, started: sent.started, completed: sent.completed };
  }
  async function stagedRead(context: Context) {
    const { answer, record } = await send(context, "stagedRead", null, null);
    if (answer.redirected) stop("staged-read-redirected");
    if (answer.status !== 200 || record.contentType !== "csv") stop("staged-read-refused");
    const text = decodeText(answer.bytes);
    const staged = text === null ? null : readStaged(text, qualification.readbackHeader);
    if (text === null || staged === null) return stop("staged-read-unreadable");
    record.outcome = "read";
    record.records = recordsOf(text);
    return staged;
  }
  function snapshot(context: Context, live: LiveRead, staged: ReadonlyMap<string, StagedRow>): Snapshot {
    const ids = new Set(context.canary.map((row) => row.id));
    const states = context.canary.map((row) =>
      live.repeated.has(row.id) ? "unrecognized" : canaryRowState(live.rows.get(row.id), staged.get(row.id), row.price),
    );
    // Every row Staged holds is either a canary row or a foreign row, and every foreign row is compared with
    // the baselines: a row somebody staged since, a foreign row that left or a changed cell stops the step.
    const seen: Snapshot = {
      live,
      staged,
      states,
      inStaged: context.canary.map((row) => staged.has(row.id)),
      foreign: foreignView(context.baseline, ids, live, staged),
    };
    context.states = states;
    journal.receipt!.endState = windowState(seen);
    return seen;
  }
  /** Reads Staged until it shows what an upload or a move should leave there, or the reads run out. */
  async function stagedUntil(context: Context, live: LiveRead, settled: (seen: Snapshot) => boolean) {
    for (let reads = 1; ; reads += 1) {
      const seen = snapshot(context, live, await stagedRead(context));
      if (settled(seen) || reads >= moveRunLimits.maxStagedPolls) return seen;
    }
  }
  async function observe(context: Context): Promise<Snapshot> {
    const { live } = await liveRead(context);
    return snapshot(context, live, await stagedRead(context));
  }
  /**
   * No step writes unless Staged holds exactly the foreign rows the Staged baseline held, each with the
   * baseline's seller columns, beside the canary rows, and Live holds those rows as the Live baseline did:
   * the run then knows every row a move could publish besides its own. Nor does it write while a foreign row
   * has a quantity delta waiting: only a price may wait for a foreign row, so that a lower Live quantity is
   * always a sale. Nor while a foreign row Live holds shows a Staged total that is not its Live quantity: the
   * two reads are then not one inventory. A sale between the reads does this once; the step is armed again.
   */
  const foreignClear = (seen: Snapshot) => {
    if (seen.foreign.staged) stop(seen.foreign.staged);
    if (seen.foreign.live) stop(seen.foreign.live);
    if (seen.foreign.pending) stop("foreign-quantity-pending");
    if (seen.foreign.differing) stop("staged-total-not-tracking-live");
  };
  /**
   * After an upload: a row outside the canary that no longer reads as the baseline held it. Totals are left
   * to the next step's own fresh reads, since this Staged read is compared with a Live read older than the
   * upload and a sale in between is not a change the upload made.
   */
  const othersChanged = (seen: Snapshot) => seen.foreign.staged !== null;

  async function acknowledge(hop: "initialize" | "upload" | "finalize", sent: Awaited<ReturnType<typeof send>>) {
    const { answer, record } = sent;
    if (answer.redirected) stop(`${hop}-redirected`);
    if (answer.status !== 200) stop(`${hop}-refused`);
    let continuation: string | null;
    try {
      continuation = await acknowledgeTcgplayerStagedImportHop(
        new Response(answer.bytes.slice(), {
          status: 200,
          headers: answer.contentType === null ? {} : { "content-type": answer.contentType },
        }),
        qualification.acknowledgement[hop],
        qualification.continuation.type,
      );
    } catch {
      return stop(`${hop}-acknowledgement-refused`);
    }
    return { continuation, record };
  }
  /** Stages one upload through the qualified grammar: initialize, upload and finalize, each acknowledged. */
  async function stage(context: Context, upload: Upload, composedRows: readonly Record<string, string>[]) {
    const classification = qualification.classification;
    const batchFileName = `founder-move-${ports.wall()}.csv`;
    const build = (stagedPricingUploadId: string) => {
      try {
        return buildTcgplayerStagedImportEnvelope({
          classification,
          composedRows,
          continuation: { stagedPricingUploadId, batchFileName },
        });
      } catch {
        return stop("staged-envelope-refused");
      }
    };
    const initial = build("pending");
    const initialized = await acknowledge(
      "initialize",
      await send(context, "initialize", upload, initial.initialize, () => {
        journal.uploads.push(upload);
        return () => void journal.uploads.pop();
      }),
    );
    if (initialized.continuation === null) return stop("initialize-acknowledgement-refused");
    initialized.record.outcome = "qualified";
    upload.id = initialized.continuation;
    await save();
    const envelope = build(upload.id);
    if (envelope.initialize !== initial.initialize) stop("initialize-depends-on-continuation");
    const sent = await send(context, "upload", upload, envelope.upload, () => {
      upload.rowsSent = true;
      return () => {
        upload.rowsSent = false;
      };
    });
    const uploaded = await acknowledge("upload", sent);
    // The qualified upload answer returns the upload's identifier and the count of rows it accepted.
    let body: Record<string, unknown>;
    try {
      body = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(sent.answer.bytes)) as Record<
        string,
        unknown
      >;
    } catch {
      return stop("upload-acknowledgement-refused");
    }
    for (const field of qualification.acknowledgement.upload.fields) {
      if (field.value.kind === "opaque-id" && String(body[field.key]) !== upload.id) stop("upload-echo-refused");
      if (field.value.kind === "non-negative-integer" && body[field.key] !== composedRows.length)
        stop("upload-count-refused");
    }
    uploaded.record.outcome = "qualified";
    const finalized = await acknowledge("finalize", await send(context, "finalize", upload, envelope.finalize));
    finalized.record.outcome = "qualified";
    context.uploadsStaged += 1;
  }
  const flat = (row: TcgplayerStagedImportReadbackRow): Record<string, string> => ({
    ...row.marketColumns,
    ...row.sellerColumns,
    "TCGplayer Id": row.id,
  });
  /** A canary row as the fresh Live read holds it, with the delta and the price to stage: Staged may not hold it. */
  const composed = (seen: Snapshot, canary: Canary, add: number, price: number) => ({
    ...flat(seen.live.all.get(canary.id)!.source),
    [ADD]: String(add),
    [PRICE]: strictUploadPrice(price),
  });
  const newUpload = (purpose: UploadPurpose, rows: number[]): Upload => ({
    purpose,
    rows,
    id: null,
    stage: "started",
    rowsSent: false,
    move: "none",
    superseded: false,
  });
  const movable = (upload: Upload) =>
    upload.stage === "verified" && upload.move === "none" && !upload.superseded && upload.id !== null;
  /** A canary that was compensated in Staged is never moved. */
  const retireCanary = () => {
    const canary = journal.uploads[0];
    if (canary && movable(canary)) canary.stage = "resolved";
  };
  /** Its rows may be in Staged, or on their way there, and no read has accounted for them. */
  const unresolved = (upload: Upload) => upload.stage === "started" && upload.rowsSent;
  /**
   * restored: both canary rows read clean, so Live shows their baseline price and Staged holds them with
   * nothing pending or not at all; Staged and Live hold the foreign rows unchanged; no upload is unresolved.
   */
  const windowState = (seen: Pick<Snapshot, "states" | "foreign">) =>
    seen.states.every((state) => state === "clean") &&
    seen.foreign.staged === null &&
    seen.foreign.live === null &&
    !journal.uploads.some(unresolved)
      ? "restored"
      : "open";

  /**
   * Sends the one move for an upload, then reads Live until the upload's rows show their expected values or
   * the visibility ceiling passes, then reads Staged. The move is journaled as sent before it leaves and is
   * never sent again, whatever follows.
   */
  async function move(context: Context, upload: Upload, before: Snapshot, expected: ReadonlyMap<number, LiveRow>) {
    const receipt = journal.receipt!;
    const rowIds = upload.rows.map((index) => context.canary[index]!.id);
    const form = new URLSearchParams();
    for (const field of moveToLiveCandidateForm)
      form.append(field.key, field.value.kind === "upload-id" ? upload.id! : field.value.value);
    const observation: Mutable<MoveObservation> = {
      upload: upload.purpose === "canary" ? "canary" : "restore",
      rows: upload.rows.length,
      answer: null,
      acknowledgement: null,
      live: {
        verdict: "not-read",
        reads: 0,
        visibleAfterAckMs: null,
        quantity: "unobserved",
        price: "unobserved",
        rowsChangedElsewhere: null,
      },
      otherPendingUpload: "unobserved",
      foreign: {
        rows: before.foreign.rows,
        waiting: foreignWaiting(context.baseline, before),
        live: "unobserved",
        staged: "not-read",
      },
      stagedAfter: "not-read",
    };
    const sent = await send(context, "move", upload, form.toString(), () => {
      upload.move = "sent";
      receipt.moves.push(observation);
      return () => {
        upload.move = "none";
        receipt.moves.pop();
      };
    });
    const { answer, record } = sent;
    observation.answer = {
      status: record.status,
      contentType: record.contentType,
      redirected: record.redirected,
      byteSize: record.byteSize,
      durationMs: record.durationMs,
    };
    let problem: string | null = null;
    if (answer.redirected) problem = "move-redirected";
    else if (answer.status !== 200 || record.contentType !== "json") problem = "move-refused";
    else {
      const text = decodeText(answer.bytes);
      const acknowledgement = text === null ? otherAcknowledgement : classifyMoveAcknowledgement(text, rowIds);
      observation.acknowledgement = acknowledgement;
      const named = acknowledgement.lists.reduce((sum, entry) => sum + entry.uploadSkus, 0);
      if (
        acknowledgement.shape !== "outcome-lists" ||
        acknowledgement.skuField === null ||
        acknowledgement.foreignItems !== 0 ||
        named !== rowIds.length
      )
        problem = "move-acknowledgement-refused";
      else record.outcome = "outcome-lists";
    }
    // A refused answer still gets one Live read, as evidence of what a failed move left; then the step stops.
    const live: { -readonly [K in keyof MoveObservation["live"]]: MoveObservation["live"][K] } = {
      ...observation.live,
    };
    let latest: LiveRead | null = null;
    try {
      for (;;) {
        const read = await liveRead(context);
        latest = read.live;
        live.reads += 1;
        const rows = upload.rows.map((index) => ({
          now: read.live.repeated.has(context.canary[index]!.id)
            ? undefined
            : read.live.rows.get(context.canary[index]!.id),
          was: before.live.rows.get(context.canary[index]!.id)!,
          want: expected.get(index)!,
        }));
        const same = (a: LiveRow | undefined, b: LiveRow) => !!a && a.quantity === b.quantity && a.price === b.price;
        if (rows.every((row) => same(row.now, row.want))) {
          live.verdict = "applied";
          live.quantity = "basis-plus-delta";
          live.price = "upload-price";
          live.visibleAfterAckMs = {
            readStarted: Math.max(0, Math.round(read.started - sent.completed)),
            readCompleted: Math.max(0, Math.round(read.completed - sent.completed)),
          };
        } else if (rows.every((row) => same(row.now, row.was))) live.verdict = "unchanged";
        else {
          live.verdict = "mismatch";
          live.quantity = rows.every((row) => row.now?.quantity === row.want.quantity) ? "basis-plus-delta" : "other";
          live.price = rows.every((row) => row.now?.price === row.want.price) ? "upload-price" : "other";
        }
        if (
          problem !== null ||
          live.verdict !== "unchanged" ||
          live.reads >= moveRunLimits.maxLivePolls ||
          ports.monotonic() - sent.completed > tcgplayerMoveToLiveVisibilityCeilingMs
        )
          break;
      }
    } catch (error) {
      if (live.verdict === "not-read" || live.verdict === "unchanged") live.verdict = "unread";
      observation.live = live;
      // The refused answer is the reason the step stops; an unread Live read after it adds nothing.
      if (problem !== null) stop(problem);
      throw error;
    }
    if (latest === null) return stop("live-read-unreadable");
    const canaryIds = new Set(context.canary.map((row) => row.id));
    let elsewhere = 0;
    for (const id of new Set([...before.live.rows.keys(), ...latest.rows.keys()])) {
      if (canaryIds.has(id)) continue;
      const was = before.live.rows.get(id);
      const now = latest.rows.get(id);
      if (!was || !now || was.quantity !== now.quantity || was.price !== now.price) elsewhere += 1;
    }
    live.rowsChangedElsewhere = elsewhere;
    observation.live = live;
    // Exclusivity, observed directly: no foreign row may show on Live what Staged held for it. This is read
    // from Live alone, so it holds whatever the answer was and however far the move's own rows got.
    const foreignLive = foreignAcrossMove(context.baseline, before, latest);
    observation.foreign = { ...observation.foreign, live: foreignLive };
    if (foreignLive === "moved") stop("other-upload-moved");
    if (problem !== null) stop(problem);
    if (foreignLive === "changed") stop("foreign-live-rows-changed");
    if (live.verdict === "unchanged") stop("live-not-visible");
    if (live.verdict !== "applied") stop("live-mismatch");
    upload.move = "applied";
    await save();
    // A moved row either leaves Staged or stays there with nothing pending and its Live quantity as its
    // total. Both are accepted, every row of the upload the same way, and the receipt records which.
    const settled = upload.purpose === "canary" ? "canary-live" : "clean";
    const left = (seen: Snapshot) => upload.rows.every((index) => !seen.inStaged[index]);
    const stayed = (seen: Snapshot) => upload.rows.every((index) => seen.inStaged[index]);
    const tracks = (seen: Snapshot) =>
      upload.rows.every((index) => seen.states[index] === settled) && (left(seen) || stayed(seen));
    const after = await stagedUntil(context, latest, tracks);
    observation.stagedAfter = !tracks(after) ? "differs" : left(after) ? "left-staged" : "tracks-live";
    observation.foreign = { ...observation.foreign, staged: after.foreign.staged === null ? "unchanged" : "changed" };
    // The other canary row was not in the named upload: its pending restore must still be waiting in Staged.
    let other: MoveObservation["otherPendingUpload"] = "none-pending";
    let otherChanged = false;
    for (const index of context.canary.keys()) {
      if (upload.rows.includes(index)) continue;
      if (before.states[index] !== "restore-pending") {
        if (after.states[index] !== before.states[index] || after.inStaged[index] !== before.inStaged[index])
          otherChanged = true;
      } else if (after.states[index] === "restore-pending") other = "stayed-staged";
      else if (after.states[index] === "clean") {
        other = "moved";
        // Its own upload was published by this move, so it is never moved again.
        for (const pending of journal.uploads)
          if (pending.purpose === "restore" && pending.rows.includes(index) && movable(pending))
            pending.superseded = true;
      } else otherChanged = true;
    }
    observation.otherPendingUpload = otherChanged ? "unobserved" : other;
    await save();
    if (observation.stagedAfter === "differs") stop("staged-not-tracking-live");
    if (otherChanged) stop("other-row-changed");
    if (other === "moved") stop("other-upload-moved");
    // The foreign rows must still be waiting in Staged exactly as they were.
    if (after.foreign.staged) stop(after.foreign.staged);
    return after;
  }

  const steps: Record<MoveRunStep, (context: Context) => Promise<Snapshot>> = {
    /** Reads Live and Staged, stages both canary rows at quantity -1 and price +$0.01, and reads Staged again. */
    async "stage-canary"(context) {
      const before = await observe(context);
      for (const [index, row] of context.canary.entries()) {
        const live = before.live.rows.get(row.id);
        if (!live || live.quantity !== row.quantity || live.price !== row.price) stop("live-baseline-mismatch");
        // A canary row is one Staged does not hold. A row waiting there, even with nothing pending, is
        // somebody else's and is never staged over.
        if (before.inStaged[index] || before.states[index] !== "clean") stop("staged-not-clean");
      }
      const { foreign } = before;
      if (foreign.staged) stop(foreign.staged);
      if (foreign.live) stop(foreign.live);
      // Only a price may be waiting for a foreign row. A waiting quantity delta is refused whatever its total
      // shows: a move that published it would look like a sale or a restock afterwards.
      if (foreign.pending) stop("foreign-quantity-pending");
      // Every foreign row Live holds must show its Live quantity as its Staged total, or the window cannot
      // qualify that Staged tracks Live; with no such row there is nothing to observe it from. A sale between
      // the two reads shows here too; nothing has been sent.
      if (!foreign.compared) stop("staged-total-unobservable");
      journal.receipt!.stagedTotalTracksLive = {
        beforeAnyWrite: foreign.differing === 0 ? "yes" : "no",
        rowsCompared: foreign.compared,
        rowsDiffering: foreign.differing,
      };
      if (foreign.differing) stop("staged-total-not-tracking-live");
      const upload = newUpload("canary", [0, 1]);
      await stage(
        context,
        upload,
        context.canary.map((row) => composed(before, row, -1, row.price + 1)),
      );
      const staged = (seen: Snapshot) => seen.states.every((state) => state === "canary-pending");
      const after = await stagedUntil(context, before.live, staged);
      if (!staged(after)) stop("canary-not-visible-in-staged");
      if (othersChanged(after)) stop("non-canary-row-changed");
      upload.stage = "verified";
      return after;
    },
    /** Reads Live and Staged, sends the one move for the canary upload, and proves it from Live and Staged. */
    async "move-canary"(context) {
      const upload = journal.uploads[0]!;
      const before = await observe(context);
      if (before.states.some((state) => state !== "canary-pending")) stop("canary-not-pending");
      foreignClear(before);
      const expected = new Map<number, LiveRow>();
      for (const [index, row] of context.canary.entries()) {
        const live = before.live.rows.get(row.id)!;
        // The listing must stay live with at least one unit after the canary's -1.
        if (live.quantity < 2) stop("canary-quantity-too-low");
        expected.set(index, { quantity: live.quantity - 1, price: row.price + 1 });
      }
      return move(context, upload, before, expected);
    },
    /**
     * Reads Live and Staged and stages what returns each canary row to its baseline: a restore upload of its
     * own for a row whose canary is on Live, to be moved, and one compensation upload, never moved, for rows
     * whose canary is still only in Staged. A row already clean, or waiting for its move, gets nothing.
     */
    async "stage-restore"(context) {
      const before = await observe(context);
      foreignClear(before);
      const restore: number[] = [];
      const compensate: number[] = [];
      /** Restore uploads whose staging outcome was unknown and whose one row this read shows waiting. */
      const proven: Upload[] = [];
      for (const [index, state] of before.states.entries()) {
        const covering = (purpose: UploadPurpose) =>
          journal.uploads.filter((upload) => upload.purpose === purpose && upload.rows.includes(index));
        if (state === "clean") continue;
        if (state === "canary-pending") {
          // A compensation whose outcome is unknown may still land; a second one would then add a unit twice.
          if (covering("compensation").some(unresolved)) stop("compensation-outcome-unknown");
          compensate.push(index);
        } else if (state === "canary-live") {
          // The same holds for a restore move, or a restore upload, whose outcome is unknown.
          if (covering("restore").some((upload) => upload.move === "sent")) stop("move-outcome-unknown");
          if (covering("restore").some(unresolved)) stop("restore-outcome-unknown");
          restore.push(index);
        } else if (state === "restore-pending") {
          const waiting = covering("restore").filter(
            (upload) =>
              upload.move === "none" && !upload.superseded && (upload.stage === "verified" || unresolved(upload)),
          );
          if (waiting.length !== 1)
            stop(
              covering("restore").some((upload) => upload.move === "sent")
                ? "move-outcome-unknown"
                : "restore-pending-unverified",
            );
          if (waiting[0]!.stage === "started") proven.push(waiting[0]!);
        } else stop("restore-state-unrecognized");
      }
      // This read accounts for an upload whose outcome was unknown: a canary now waiting in Staged on every
      // row, which is compensated below and never moved, and a compensation whose rows are clean again.
      for (const upload of journal.uploads.filter(unresolved)) {
        const seen = (state: RowState) => upload.rows.every((index) => before.states[index] === state);
        if (upload.purpose === "canary" && seen("canary-pending")) upload.stage = "resolved";
        if (upload.purpose === "compensation" && seen("clean")) {
          upload.stage = "resolved";
          retireCanary();
        }
      }
      for (const upload of proven) upload.stage = "verified";
      const planned = restore.length + (compensate.length ? 1 : 0);
      if (journal.uploads.length + planned > moveRunLimits.maxUploads) stop("upload-limit-reached");
      if (!planned) return before;
      const staged: Upload[] = [];
      if (compensate.length) {
        const upload = newUpload("compensation", compensate);
        staged.push(upload);
        await stage(
          context,
          upload,
          compensate.map((index) => composed(before, context.canary[index]!, 1, context.canary[index]!.price)),
        );
      }
      for (const index of restore) {
        const upload = newUpload("restore", [index]);
        staged.push(upload);
        await stage(context, upload, [composed(before, context.canary[index]!, 1, context.canary[index]!.price)]);
      }
      const want = before.states.map((state, index) =>
        restore.includes(index) ? "restore-pending" : compensate.includes(index) ? "clean" : state,
      );
      const shown = (seen: Snapshot) => seen.states.every((state, index) => state === want[index]);
      const after = await stagedUntil(context, before.live, shown);
      if (!shown(after)) stop("restore-not-visible-in-staged");
      if (othersChanged(after)) stop("non-canary-row-changed");
      for (const upload of staged) upload.stage = "verified";
      if (compensate.length) retireCanary();
      return after;
    },
    /** Reads Live and Staged, sends the one move for the next verified restore upload, and proves it. */
    async "move-restore"(context) {
      const upload = journal.uploads.find((candidate) => candidate.purpose === "restore" && movable(candidate))!;
      const index = upload.rows[0]!;
      const before = await observe(context);
      if (before.states[index] === "clean") {
        upload.superseded = true;
        stop("restore-already-applied");
      }
      if (before.states[index] !== "restore-pending") stop("restore-row-not-pending");
      if (before.states.some((state) => state === "unrecognized" || state === "absent"))
        stop("restore-state-unrecognized");
      // A canary still waiting in Staged is compensated first, so no move can publish it.
      if (before.states.some((state) => state === "canary-pending")) stop("canary-still-pending");
      foreignClear(before);
      const live = before.live.rows.get(context.canary[index]!.id)!;
      return move(
        context,
        upload,
        before,
        new Map([[index, { quantity: live.quantity + 1, price: context.canary[index]!.price }]]),
      );
    },
  };
  /** What the operator arms next, from the journal and the latest row states. */
  function nextStep(states: readonly RowState[]): MoveRunStep | null {
    const canary = journal.uploads[0];
    if (canary && movable(canary) && states.every((state) => state === "canary-pending")) return "move-canary";
    if (states.some((state) => state === "canary-pending")) return "stage-restore";
    if (journal.uploads.some((upload) => upload.purpose === "restore" && movable(upload))) return "move-restore";
    return states.every((state) => state === "clean") ? null : "stage-restore";
  }

  /**
   * Runs one armed step. A refusal before its first request rejects and changes nothing. Once a request has
   * left, the step resolves with a completion or a stop record; no stop ever sends a write again.
   */
  async function run(
    input: Readonly<{ step: unknown; confirmation: unknown; baseline: unknown; stagedBaseline: unknown }>,
  ) {
    await ready;
    if (unavailable) throw new Refusal("latch-unavailable");
    if (running) throw new Refusal("move-run-in-progress");
    const step = input.step;
    if (typeof step !== "string" || !(moveRunSteps as readonly string[]).includes(step))
      throw new Refusal("unknown-step");
    const name = step as MoveRunStep;
    if (input.confirmation !== moveRunConfirmations[name]) throw new Refusal("confirmation-required");
    if (typeof input.baseline !== "string" || !input.baseline.trim()) throw new Refusal("baseline-required");
    if (typeof input.stagedBaseline !== "string" || !input.stagedBaseline.trim())
      throw new Refusal("staged-baseline-required");
    const text = input.baseline.replace(/^\uFEFF/, "");
    const baselineLive = readLive(text);
    if (!baselineLive) throw new Refusal("baseline-unreadable");
    // The Staged baseline names the foreign set. An export with no row is not accepted as a read anywhere,
    // so a window needs at least one row in Staged before it starts.
    const stagedText = input.stagedBaseline.replace(/^\uFEFF/, "");
    const baselineStaged = readStaged(stagedText, qualification.readbackHeader);
    if (!baselineStaged) throw new Refusal("staged-baseline-unreadable");
    const baseline: Baseline = { live: baselineLive, staged: baselineStaged };
    const canary = selectCanaryRows(baselineLive, baselineStaged);
    running = true;
    try {
      const encode = (value: string) => new TextEncoder().encode(value);
      const digest = await ports.digest(
        encode(`${await ports.digest(encode(text))}:${await ports.digest(encode(stagedText))}`),
      );
      // Every step of one window reads the same two baselines: the Live rows and prices are what restore
      // returns to, and the Staged rows are the foreign set no step may see changed.
      if (journal.uploads.length && journal.baselineDigest !== digest) throw new Refusal("baseline-changed");
      const canaryUpload = journal.uploads[0];
      if (name === "stage-canary" && journal.uploads.length) throw new Refusal("canary-already-staged");
      if (name === "move-canary") {
        if (!canaryUpload) throw new Refusal("canary-not-staged");
        if (canaryUpload.move !== "none") throw new Refusal("canary-already-moved");
        if (!movable(canaryUpload)) throw new Refusal("canary-not-movable");
      }
      if (name === "stage-restore" && !journal.uploads.length) throw new Refusal("canary-not-staged");
      if (name === "move-restore" && !journal.uploads.some((upload) => upload.purpose === "restore" && movable(upload)))
        throw new Refusal("no-restore-upload-ready");
      if ((journal.receipt?.hops.length ?? 0) + 16 > moveReceiptLimits.hops)
        throw new Refusal("window-request-limit-reached");
      if ((journal.receipt?.moves.length ?? 0) >= moveReceiptLimits.moves && name.startsWith("move-"))
        throw new Refusal("window-request-limit-reached");
      halt();
      const context: Context = {
        step: name,
        baseline,
        canary,
        lastHop: null,
        writeSent: false,
        states: null,
        uploadsStaged: 0,
      };
      const previous = structuredClone(journal);
      journal.baselineDigest = digest;
      journal.receipt ??= {
        schemaVersion: 2,
        kind: "tcgplayer-move-to-live-capture",
        providerBuild: null,
        capturedAt: iso(),
        stagedCaptureDigest: qualification.captureDigest,
        requestSpacingMs: moveRunLimits.spacingMs,
        form: structuredClone(moveToLiveCandidateForm) as MoveFormField[],
        hops: [],
        moves: [],
        stagedTotalTracksLive: { beforeAnyWrite: "unobserved", rowsCompared: null, rowsDiffering: null },
        endState: "open",
      };
      journal.open = { step: name, hop: null, writeSent: false };
      try {
        await ports.save(structuredClone(journal));
      } catch {
        journal = previous;
        throw new Refusal("latch-unavailable");
      }
      try {
        const seen = await steps[name](context);
        journal.open = null;
        journal.stop = null;
        // The step may have proven its own uploads after its last read.
        journal.receipt.endState = windowState(seen);
        await save().catch(() => {});
        const complete: MoveRunComplete = {
          state: "step-complete",
          run: "move-to-live",
          step: name,
          rows: seen.states,
          uploadsStaged: context.uploadsStaged,
          unresolvedUploads: journal.uploads.filter(unresolved).length,
          next: nextStep(seen.states),
          window: journal.receipt.endState,
        };
        return complete;
      } catch (error) {
        const record = stopRecord(
          name,
          closedReason(error, "step-failed"),
          context.lastHop,
          context.writeSent,
          context.states,
        );
        journal.open = null;
        journal.stop = record;
        await save().catch(() => {});
        return record;
      }
    } finally {
      running = false;
    }
  }
  return {
    run,
    /** A refusal as the options page shows it: nothing was sent. */
    refusal: (error: unknown) => ({
      state: "stopped" as const,
      run: "move-to-live" as const,
      reason: closedReason(error, "command-failed"),
    }),
    isRunning: () => running,
    /** The closed receipt, or null before the first step. */
    async receipt() {
      await ready;
      return journal.receipt ? structuredClone(journal.receipt) : null;
    },
    /** Counts and classes only: no identifier, row or digest. */
    async status() {
      await ready;
      return {
        state: unavailable ? "unavailable" : running ? "running" : "idle",
        uploads: journal.uploads.map((upload) => ({
          purpose: upload.purpose,
          rows: upload.rows.length,
          stage: upload.stage,
          move: upload.move,
          superseded: upload.superseded,
        })),
        unresolvedUploads: journal.uploads.filter(unresolved).length,
        hops: journal.receipt?.hops.length ?? 0,
        window: journal.receipt?.endState ?? "open",
        ...(journal.stop ? { stop: journal.stop } : {}),
      };
    },
  };
}
