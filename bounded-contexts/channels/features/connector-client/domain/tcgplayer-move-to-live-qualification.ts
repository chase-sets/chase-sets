import { tcgplayerLiveExportHeader } from "../../tcgplayer-csv/domain/profile";
import { closedRecord, connectorValue, utcInstant } from "./extension-records";
import { tcgplayerLiveExportAuthority } from "./live-export-authority";
import { stagedImportLiveMovePath, stagedImportResponseMaxBytes } from "./staged-import-dispatch";
import {
  tcgplayerLiveMoveReadbackCeilings,
  type TcgplayerLiveMoveExpectedState,
  type TcgplayerLiveMoveSales,
} from "./tcgplayer-live-move-readback-verdict";
import {
  decodeTcgplayerStagedImportQualification,
  deepFreeze,
  recordedTcgplayerStagedImportQualification,
  stagedImportProviderOrigin,
} from "./tcgplayer-staged-import-qualification";

/**
 * The one-time Move to Live qualification a founder session must record, once per protocol version,
 * before any seller's extension may move a proven Staged upload to Live. Every field is something the
 * window observed and the executor consumes; a field the window did not observe cannot be supplied, so
 * the executor stays unbuildable. Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export type TcgplayerMoveToLiveQualification = Readonly<{
  schemaVersion: 1;
  grammarVersion: typeof tcgplayerMoveToLiveGrammarVersion;
  source: "founder-session";
  /** Provenance: the portal build observed during the window. */
  providerBuild: string;
  /** When the host validated the closed capture receipt. */
  recordedAt: string;
  /** SHA-256 of the closed, sanitized capture receipt. */
  captureDigest: string;
  /** The staged-import qualification whose uploads the window moved; a different one needs a new window. */
  stagedCaptureDigest: string;
  /**
   * Exclusivity: the window observed that a move publishes only the rows of the upload it names, and that
   * every other row waiting in Staged stays Staged and unchanged on Live: the window's own second upload and
   * the rows the seller had staged before it. A move of the whole Staged surface needs a new grammar.
   */
  scope: "named-upload";
  /** The window observed that Live total after a move is Live at the move plus the upload's Add to Quantity. */
  quantity: "additive-at-move";
  /**
   * The window observed that a row the Staged export holds with no pending delta shows Live's quantity as its
   * Total Quantity and follows a Live sale. The Staged export is a sparse list of staged rows, not a copy of
   * Live, so this says nothing about a row Staged does not hold. The bracket's final Staged read is then the
   * sale and stock recheck before the move.
   */
  stagedTotalTracksLive: true;
  /**
   * What the window observed of a moved row in the Staged export after its move: it left the export, or it
   * stayed with nothing pending and Live's quantity as its total. A later bracket on the same row starts
   * from that state. One window shows one of the two; a mix needs a person.
   */
  stagedAfterMove: (typeof stagedAfterMoveClasses)[number];
  /** The move form, in the observed order; the upload id is the staged bracket's initialize continuation. */
  form: readonly TcgplayerMoveToLiveFormField[];
  /**
   * Elapsed times one session measured for the move and the Live readback. They are not provider maximums: the
   * move's client ceiling is its measured time or `tcgplayerMoveToLiveCeilingFloorMs`, whichever is larger, and
   * the Live read may also use time the reservation can spare, up to `stagedImportReadCeilingMs`.
   */
  hops: Readonly<Record<TcgplayerMoveToLiveHop, Readonly<{ maximumDurationMs: number }>>>;
  /** The only move response that permits the Live readback; anything else is outcome-unknown. */
  acknowledgement: TcgplayerMoveToLiveAcknowledgement;
  /**
   * The longest time the window observed between the move acknowledgement and a Live export showing every
   * moved row. The Live read starts at least one floor after the move started, so this plus the move's
   * client ceiling must fit in the floor's minimum interval.
   */
  liveVisibleWithinMs: number;
  /**
   * The Live export the readback parses: its pinned header, and size limits derived from this one seller's
   * export. Only the header binds the executor; another seller's store may be larger, so a read is bounded by
   * `tcgplayerLiveMoveReadbackCeilings` alone.
   */
  liveReadback: Readonly<{ header: readonly string[]; maxBytes: number; maxRecords: number }>;
}>;

const stagedAfterMoveClasses = ["rows-leave-staged", "rows-stay-tracking-live"] as const;
export type TcgplayerMoveToLiveHop = "move" | "liveRead";
export type TcgplayerMoveToLiveFormField = Readonly<{
  key: string;
  value: Readonly<{ kind: "literal"; value: string }> | Readonly<{ kind: "upload-id" }>;
}>;
/**
 * A positive move acknowledgement: one status, a JSON object of at most maxBytes whose top-level keys are
 * exactly the observed per-SKU outcome lists, each an array of objects naming a SKU in skuField, with
 * every list the window saw carry a failure (refusalLists) empty. The lists only permit the readback;
 * they are never Live evidence.
 */
export type TcgplayerMoveToLiveAcknowledgement = Readonly<{
  status: number;
  contentType: "application/json";
  maxBytes: number;
  outcomeLists: readonly string[];
  refusalLists: readonly string[];
  skuField: string;
}>;

export const tcgplayerMoveToLiveGrammarVersion = "TcgplayerMoveToLiveGrammar/v1";
export const tcgplayerMoveToLiveAcknowledgementMaxBytes = stagedImportResponseMaxBytes.liveMutation;
/** The request floor's minimum; a Live result slower than one floor is not admitted by grammar v1. */
export const tcgplayerMoveToLiveVisibilityCeilingMs = 60_000;
/**
 * The probe's own bound on the move request, so an answer that slow was still inside what the window
 * admitted. One measured move is far shorter and would turn ordinary slowness into an unknown outcome.
 */
export const tcgplayerMoveToLiveCeilingFloorMs = 30_000;

/** The form keys grammar v1 admits, in order, and the one that carries the upload id. */
export const tcgplayerMoveToLiveAdmittedFormKeys = Object.freeze([
  "scope",
  "connectionId",
  "stagedPricingUploadId",
  "type",
] as const);
const uploadIdKey = "stagedPricingUploadId";

/** Fixed worker-origin authority paths; a different path needs a new grammar version. */
export const tcgplayerMoveToLiveAuthority = Object.freeze({
  host: tcgplayerLiveExportAuthority.host,
  movePath: stagedImportLiveMovePath,
  livePath: tcgplayerLiveExportAuthority.path,
  liveQuery: tcgplayerLiveExportAuthority.query,
} as const);

/**
 * The founder window of 2026-12-22 (run 8), converted from its closed receipt. It held one canary move of two
 * rows and one restore move per row. Every request answered 200 as expected, each move was proven on Live and
 * in Staged, and the window ended with both rows at their baseline.
 *
 * What it does not show: no unit sold during the window, so `stagedTotalTracksLive` rests on the foreign Staged
 * rows equalling Live before the first write; and no move failed, so each outcome list that stayed empty is a
 * refusal list and any item in one leaves the move unknown until a Live read settles it.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export const recordedTcgplayerMoveToLiveQualification: unknown = deepFreeze({
  schemaVersion: 1,
  grammarVersion: "TcgplayerMoveToLiveGrammar/v1",
  source: "founder-session",
  providerBuild: "unobserved",
  recordedAt: "2026-12-22T23:15:47.287Z",
  captureDigest: "05765133979cb8b26a4bc6a3d1b9ad300aa79ce17ea8f2cefbec41a5cabd2667",
  stagedCaptureDigest: "07df7f18b0d3233376b27cec039a3926f393a845dc6db1ecd3a2d6e708350b67",
  scope: "named-upload",
  quantity: "additive-at-move",
  stagedTotalTracksLive: true,
  stagedAfterMove: "rows-leave-staged",
  form: [
    {
      key: "scope",
      value: {
        kind: "literal",
        value: "3",
      },
    },
    {
      key: "connectionId",
      value: {
        kind: "literal",
        value: "",
      },
    },
    {
      key: "stagedPricingUploadId",
      value: {
        kind: "upload-id",
      },
    },
    {
      key: "type",
      value: {
        kind: "literal",
        value: "Pricing",
      },
    },
  ],
  hops: {
    move: {
      maximumDurationMs: 2782,
    },
    liveRead: {
      maximumDurationMs: 13783,
    },
  },
  acknowledgement: {
    status: 200,
    contentType: "application/json",
    maxBytes: 94840,
    outcomeLists: ["Success", "Warning", "Error", "Update"],
    refusalLists: ["Success", "Warning", "Error"],
    skuField: "ProductConditionId",
  },
  liveVisibleWithinMs: 5581,
  liveReadback: {
    header: [
      "TCGplayer Id",
      "Product Line",
      "Set Name",
      "Product Name",
      "Title",
      "Number",
      "Rarity",
      "Condition",
      "TCG Market Price",
      "TCG Direct Low",
      "TCG Low Price With Shipping",
      "TCG Low Price",
      "Total Quantity",
      "Add to Quantity",
      "TCG Marketplace Price",
      "Photo URL",
    ],
    maxBytes: 8921004,
    maxRecords: 56122,
  },
});

export class TcgplayerMoveToLiveQualificationError extends Error {
  constructor(
    readonly code:
      | "qualification-unrecorded"
      | "invalid-record"
      | "founder-session-required"
      | "grammar-version-changed"
      | "scope-unqualified"
      | "quantity-semantics-unqualified"
      | "staged-total-untracked"
      | "staged-after-move-unqualified"
      | "form-mapping-changed"
      | "readback-header-changed"
      | "live-visibility-exceeds-floor"
      | "injected-qualification-refused"
      | "staged-qualification-mismatch",
  ) {
    super(`move-to-live-qualification-${code}`);
  }
}

const hops: readonly TcgplayerMoveToLiveHop[] = ["move", "liveRead"];

/** One hop's client ceiling: the move gets its measured time or the reviewed floor, a read its measured time. */
export function tcgplayerMoveToLiveHopCeilingMs(
  qualified: Pick<TcgplayerMoveToLiveQualification, "hops">,
  hop: TcgplayerMoveToLiveHop,
): number {
  const measured = qualified.hops[hop].maximumDurationMs;
  return hop === "move" ? Math.max(measured, tcgplayerMoveToLiveCeilingFloorMs) : measured;
}

function invalid(): never {
  throw new TcgplayerMoveToLiveQualificationError("invalid-record");
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  try {
    return closedRecord(value, keys);
  } catch {
    return invalid();
  }
}

function text(value: unknown, max = 256): string {
  try {
    return connectorValue(value, max);
  } catch {
    return invalid();
  }
}

function bounded(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid();
  return value;
}

function decodeForm(input: unknown): readonly TcgplayerMoveToLiveFormField[] {
  if (!Array.isArray(input)) invalid();
  const fields = input.map((candidate) => {
    const row = record(candidate, ["key", "value"]);
    const key = text(row.key, 64);
    const kind = (row.value as { kind?: unknown } | null)?.kind;
    if (kind === "upload-id") {
      record(row.value, ["kind"]);
      return Object.freeze({ key, value: Object.freeze({ kind: "upload-id" as const }) });
    }
    if (kind !== "literal") invalid();
    const literal = record(row.value, ["kind", "value"]).value;
    // An observed literal may be empty; it is form-encoded as given and never derived from a seller row.
    if (typeof literal !== "string" || literal.length > 64 || !/^[A-Za-z0-9_.-]*$/.test(literal)) invalid();
    return Object.freeze({ key, value: Object.freeze({ kind: "literal" as const, value: literal }) });
  });
  if (
    fields.length !== tcgplayerMoveToLiveAdmittedFormKeys.length ||
    fields.some((field, index) => field.key !== tcgplayerMoveToLiveAdmittedFormKeys[index]) ||
    fields.some((field) => (field.value.kind === "upload-id") !== (field.key === uploadIdKey))
  )
    throw new TcgplayerMoveToLiveQualificationError("form-mapping-changed");
  return Object.freeze(fields);
}

function decodeAcknowledgement(input: unknown): TcgplayerMoveToLiveAcknowledgement {
  const value = record(input, ["status", "contentType", "maxBytes", "outcomeLists", "refusalLists", "skuField"]);
  const status = bounded(value.status, 200, 299);
  if (status === 204 || status === 205 || value.contentType !== "application/json") invalid();
  const maxBytes = bounded(value.maxBytes, 2, tcgplayerMoveToLiveAcknowledgementMaxBytes);
  if (!Array.isArray(value.outcomeLists) || value.outcomeLists.length < 1 || value.outcomeLists.length > 8) invalid();
  const lists = value.outcomeLists.map((key) => text(key, 64));
  if (new Set(lists).size !== lists.length) invalid();
  if (!Array.isArray(value.refusalLists) || value.refusalLists.length < 1) invalid();
  const refusals = value.refusalLists.map((key) => text(key, 64));
  if (new Set(refusals).size !== refusals.length || refusals.some((key) => !lists.includes(key))) invalid();
  return Object.freeze({
    status,
    contentType: "application/json",
    maxBytes,
    outcomeLists: Object.freeze(lists),
    refusalLists: Object.freeze(refusals),
    skuField: text(value.skuField, 64),
  });
}

/** Decode the closed qualification. Candidate, partial or hand-widened records never decode. */
export function decodeTcgplayerMoveToLiveQualification(input: unknown): TcgplayerMoveToLiveQualification {
  if (input === null || input === undefined)
    throw new TcgplayerMoveToLiveQualificationError("qualification-unrecorded");
  const row = record(input, [
    "schemaVersion",
    "grammarVersion",
    "source",
    "providerBuild",
    "recordedAt",
    "captureDigest",
    "stagedCaptureDigest",
    "scope",
    "quantity",
    "stagedTotalTracksLive",
    "stagedAfterMove",
    "form",
    "hops",
    "acknowledgement",
    "liveVisibleWithinMs",
    "liveReadback",
  ]);
  if (row.schemaVersion !== 1) invalid();
  if (row.grammarVersion !== tcgplayerMoveToLiveGrammarVersion)
    throw new TcgplayerMoveToLiveQualificationError("grammar-version-changed");
  if (row.source !== "founder-session") throw new TcgplayerMoveToLiveQualificationError("founder-session-required");
  const providerBuild = text(row.providerBuild);
  if (!utcInstant(row.recordedAt)) invalid();
  for (const key of ["captureDigest", "stagedCaptureDigest"] as const)
    if (typeof row[key] !== "string" || !/^[a-f0-9]{64}$/.test(row[key])) invalid();
  if (row.scope !== "named-upload") throw new TcgplayerMoveToLiveQualificationError("scope-unqualified");
  if (row.quantity !== "additive-at-move")
    throw new TcgplayerMoveToLiveQualificationError("quantity-semantics-unqualified");
  if (row.stagedTotalTracksLive !== true) throw new TcgplayerMoveToLiveQualificationError("staged-total-untracked");
  const stagedAfterMove = stagedAfterMoveClasses.find((known) => known === row.stagedAfterMove);
  if (!stagedAfterMove) throw new TcgplayerMoveToLiveQualificationError("staged-after-move-unqualified");
  const form = decodeForm(row.form);
  const hopRow = record(row.hops, hops);
  const decodedHops = Object.fromEntries(
    hops.map((hop) => {
      const value = record(hopRow[hop], ["maximumDurationMs"]);
      return [hop, Object.freeze({ maximumDurationMs: bounded(value.maximumDurationMs, 1, 600_000) })];
    }),
  ) as Record<TcgplayerMoveToLiveHop, Readonly<{ maximumDurationMs: number }>>;
  const acknowledgement = decodeAcknowledgement(row.acknowledgement);
  const liveVisibleWithinMs = bounded(row.liveVisibleWithinMs, 0, Number.MAX_SAFE_INTEGER);
  if (
    liveVisibleWithinMs + tcgplayerMoveToLiveHopCeilingMs({ hops: decodedHops }, "move") >
    tcgplayerMoveToLiveVisibilityCeilingMs
  )
    throw new TcgplayerMoveToLiveQualificationError("live-visibility-exceeds-floor");
  const readback = record(row.liveReadback, ["header", "maxBytes", "maxRecords"]);
  if (
    !Array.isArray(readback.header) ||
    readback.header.length !== tcgplayerLiveExportHeader.length ||
    readback.header.some((column, index) => column !== tcgplayerLiveExportHeader[index])
  )
    throw new TcgplayerMoveToLiveQualificationError("readback-header-changed");
  const liveReadback = Object.freeze({
    header: Object.freeze([...(readback.header as string[])]),
    maxBytes: bounded(readback.maxBytes, 1, tcgplayerLiveMoveReadbackCeilings.maxBytes),
    maxRecords: bounded(readback.maxRecords, 1, tcgplayerLiveMoveReadbackCeilings.maxRecords),
  });
  return Object.freeze({
    schemaVersion: 1,
    grammarVersion: tcgplayerMoveToLiveGrammarVersion,
    source: "founder-session",
    providerBuild,
    recordedAt: row.recordedAt as string,
    captureDigest: row.captureDigest as string,
    stagedCaptureDigest: row.stagedCaptureDigest as string,
    scope: "named-upload",
    quantity: "additive-at-move",
    stagedTotalTracksLive: true,
    stagedAfterMove,
    form,
    hops: Object.freeze(decodedHops),
    acknowledgement,
    liveVisibleWithinMs,
    liveReadback,
  });
}
/**
 * The Move to Live stage a staged-import executor may run after a proven Staged bracket. The qualified
 * host builds it only from the reviewed recorded qualification; loopback harnesses inject a record. The
 * record must name the staged qualification the executor runs, since the window moved uploads that
 * qualification produced.
 */
export type TcgplayerMoveToLiveStage = Readonly<{
  origin: string;
  qualification: TcgplayerMoveToLiveQualification;
  /**
   * Units sold per member key between the bracket's final Staged read and the Live readback, from an order
   * ledger complete for that window, or null. Absent until such a ledger exists, so a quantity a sale could
   * explain stays unknown. Issue: https://github.com/chase-sets/chase-sets/issues/12495
   */
  sales?: (expected: TcgplayerLiveMoveExpectedState) => Promise<TcgplayerLiveMoveSales>;
}>;

export function createTcgplayerMoveToLiveStage(
  ports: Readonly<{
    /** Loopback harnesses only; the qualified host refuses any injected record. */
    qualification?: unknown;
    providerOrigin?: string;
    /** The capture digest of the staged-import qualification the executor runs. */
    stagedCaptureDigest: string;
    sales?: TcgplayerMoveToLiveStage["sales"];
  }>,
): TcgplayerMoveToLiveStage {
  const origin = stagedImportProviderOrigin(ports.providerOrigin);
  let qualification: TcgplayerMoveToLiveQualification;
  if (origin === `https://${tcgplayerMoveToLiveAuthority.host}`) {
    if (ports.qualification !== undefined)
      throw new TcgplayerMoveToLiveQualificationError("injected-qualification-refused");
    qualification = decodeTcgplayerMoveToLiveQualification(recordedTcgplayerMoveToLiveQualification);
  } else qualification = decodeTcgplayerMoveToLiveQualification(ports.qualification);
  if (qualification.stagedCaptureDigest !== ports.stagedCaptureDigest)
    throw new TcgplayerMoveToLiveQualificationError("staged-qualification-mismatch");
  return Object.freeze({ origin, qualification, ...(ports.sales ? { sales: ports.sales } : {}) });
}

/**
 * The stage a seller's extension runs on the qualified host: the recorded Move to Live qualification on the
 * recorded staged-import qualification. It throws when either record is missing or they do not belong together.
 */
export function createRecordedTcgplayerMoveToLiveStage(): TcgplayerMoveToLiveStage {
  return createTcgplayerMoveToLiveStage({
    stagedCaptureDigest: decodeTcgplayerStagedImportQualification(recordedTcgplayerStagedImportQualification)
      .captureDigest,
  });
}
