import { closedRecord, connectorValue, utcInstant } from "./extension-records";
import {
  decodeTcgplayerStagedImportFieldClassification,
  type TcgplayerStagedImportFieldClassification,
} from "./tcgplayer-staged-import-classification";

/**
 * The one-time protocol qualification a founder session must record before any seller's
 * extension may send a staged import. Every field is consumed by the bracket executor;
 * a field the capture did not observe cannot be supplied, so the executor stays unbuildable.
 *
 * Issue: https://github.com/chase-sets/chase-sets/issues/9976
 */
export type TcgplayerStagedImportQualification = Readonly<{
  schemaVersion: 1;
  grammarVersion: typeof tcgplayerStagedImportGrammarVersion;
  source: "founder-session";
  /** Provenance: the portal build observed during the capture. */
  providerBuild: string;
  /** When the host validated the closed capture receipt. */
  recordedAt: string;
  /** SHA-256 of the closed, sanitized capture receipt; it becomes the plan's captureDigest. */
  captureDigest: string;
  /** Page-origin field classification of the three mutation forms, founder-session only. */
  classification: TcgplayerStagedImportFieldClassification;
  /** Observed upper bound for each worker hop; the request floor still separates every start. */
  hops: Readonly<Record<TcgplayerStagedImportHop, Readonly<{ maximumDurationMs: number }>>>;
  /** The only response each mutation hop may return to continue; anything else is outcome-unknown. */
  acknowledgement: Readonly<Record<TcgplayerStagedImportMutationHop, TcgplayerStagedImportAcknowledgement>>;
  /** Where the initialize acknowledgement carries the staged upload continuation. */
  continuation: Readonly<{ kind: "json-field"; field: string }>;
  /** The Staged export header pinned at capture. A different header is a changed contract. */
  readbackHeader: readonly string[];
}>;

export type TcgplayerStagedImportHop = "priorRead" | "initialize" | "upload" | "finalize" | "finalRead";
export type TcgplayerStagedImportMutationHop = "initialize" | "upload" | "finalize";
export type TcgplayerStagedImportAcknowledgement = Readonly<{
  status: number;
  contentType: "application/json" | "text/html" | "text/plain";
}>;

export const tcgplayerStagedImportGrammarVersion = "TcgplayerStagedImportGrammar/v1";

/** Fixed worker-origin authority paths; a different path needs a new grammar version. */
export const tcgplayerStagedImportAuthority = Object.freeze({
  host: "store.tcgplayer.com",
  readPath: "/Admin/Pricing/DownloadStagedInventoryExportCSV",
  initializePath: "/admin/pricing/initializeexportcsv",
  uploadPath: "/admin/pricing/uploadexportcsv",
  finalizePath: "/admin/pricing/finalizeexportcsv",
} as const);

/**
 * No founder session has been recorded. While this is null no seller extension can build
 * the staged-import executor. Recording a qualification replaces it in its own reviewed change.
 */
export const recordedTcgplayerStagedImportQualification: unknown = null;

export class TcgplayerStagedImportQualificationError extends Error {
  constructor(
    readonly code:
      | "qualification-unrecorded"
      | "invalid-record"
      | "founder-session-required"
      | "grammar-version-changed"
      | "initialize-depends-on-continuation"
      | "readback-header-unusable",
  ) {
    super(`staged-import-qualification-${code}`);
  }
}

const hops: readonly TcgplayerStagedImportHop[] = ["priorRead", "initialize", "upload", "finalize", "finalRead"];
const mutationHops: readonly TcgplayerStagedImportMutationHop[] = ["initialize", "upload", "finalize"];
const contentTypes = new Set(["application/json", "text/html", "text/plain"]);
const requiredReadbackColumns = ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"];

function invalid(): never {
  throw new TcgplayerStagedImportQualificationError("invalid-record");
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

/** Decode the closed qualification. Candidate, partial or hand-widened records never decode. */
export function decodeTcgplayerStagedImportQualification(input: unknown): TcgplayerStagedImportQualification {
  if (input === null || input === undefined)
    throw new TcgplayerStagedImportQualificationError("qualification-unrecorded");
  const row = record(input, [
    "schemaVersion",
    "grammarVersion",
    "source",
    "providerBuild",
    "recordedAt",
    "captureDigest",
    "classification",
    "hops",
    "acknowledgement",
    "continuation",
    "readbackHeader",
  ]);
  if (row.schemaVersion !== 1) invalid();
  if (row.grammarVersion !== tcgplayerStagedImportGrammarVersion)
    throw new TcgplayerStagedImportQualificationError("grammar-version-changed");
  if (row.source !== "founder-session") throw new TcgplayerStagedImportQualificationError("founder-session-required");
  const providerBuild = text(row.providerBuild);
  if (!utcInstant(row.recordedAt)) invalid();
  if (typeof row.captureDigest !== "string" || !/^[a-f0-9]{64}$/.test(row.captureDigest)) invalid();
  let classification: TcgplayerStagedImportFieldClassification;
  try {
    classification = decodeTcgplayerStagedImportFieldClassification(row.classification, {
      requireSource: "founder-session",
    });
  } catch {
    throw new TcgplayerStagedImportQualificationError("founder-session-required");
  }
  // The continuation only exists after initialize answers, so initialize cannot consume it.
  if (
    classification.initialize.some(
      (field) => field.class.kind === "closed-derivation" && field.class.derivation === "prior-hop-continuation",
    )
  )
    throw new TcgplayerStagedImportQualificationError("initialize-depends-on-continuation");
  const hopRow = record(row.hops, hops);
  const decodedHops = Object.fromEntries(
    hops.map((hop) => {
      const value = record(hopRow[hop], ["maximumDurationMs"]);
      const duration = value.maximumDurationMs;
      if (typeof duration !== "number" || !Number.isSafeInteger(duration) || duration < 1 || duration > 600_000)
        invalid();
      return [hop, Object.freeze({ maximumDurationMs: duration })];
    }),
  ) as Record<TcgplayerStagedImportHop, Readonly<{ maximumDurationMs: number }>>;
  const ackRow = record(row.acknowledgement, mutationHops);
  const acknowledgement = Object.fromEntries(
    mutationHops.map((hop) => {
      const value = record(ackRow[hop], ["status", "contentType"]);
      if (
        typeof value.status !== "number" ||
        !Number.isSafeInteger(value.status) ||
        value.status < 200 ||
        value.status > 299 ||
        typeof value.contentType !== "string" ||
        !contentTypes.has(value.contentType)
      )
        invalid();
      return [hop, Object.freeze({ status: value.status, contentType: value.contentType })];
    }),
  ) as Record<TcgplayerStagedImportMutationHop, TcgplayerStagedImportAcknowledgement>;
  if (acknowledgement.initialize.contentType !== "application/json") invalid();
  const continuation = record(row.continuation, ["kind", "field"]);
  if (continuation.kind !== "json-field") invalid();
  const field = text(continuation.field, 128);
  if (!Array.isArray(row.readbackHeader) || row.readbackHeader.length < 1 || row.readbackHeader.length > 64)
    throw new TcgplayerStagedImportQualificationError("readback-header-unusable");
  const header = row.readbackHeader.map((column) => {
    if (typeof column !== "string" || !column || column.length > 128 || /[\x00-\x1f\x7f]/.test(column))
      throw new TcgplayerStagedImportQualificationError("readback-header-unusable");
    return column;
  });
  if (new Set(header).size !== header.length || requiredReadbackColumns.some((column) => !header.includes(column)))
    throw new TcgplayerStagedImportQualificationError("readback-header-unusable");
  return Object.freeze({
    schemaVersion: 1,
    grammarVersion: tcgplayerStagedImportGrammarVersion,
    source: "founder-session",
    providerBuild,
    recordedAt: row.recordedAt as string,
    captureDigest: row.captureDigest,
    classification,
    hops: Object.freeze(decodedHops),
    acknowledgement: Object.freeze(acknowledgement),
    continuation: Object.freeze({ kind: "json-field", field }),
    readbackHeader: Object.freeze(header),
  });
}
