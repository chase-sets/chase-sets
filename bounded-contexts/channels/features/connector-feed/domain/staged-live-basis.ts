import { closedRecord } from "../../connector-client/domain/extension-records";

/**
 * TCGplayer's Staged inventory is a sparse list of staged rows, not a mirror of Live: a listing nobody has
 * staged is simply not in it. For such a member the bracket's basis is the seller's own stored Live export,
 * which the connector's Live export executor captured and the server keeps as a Channel Inventory Snapshot.
 * The server answers each claimed member with one of three states:
 *
 * 1. `fresh`: the newest Live snapshot is within the age bound and no Chase Sets Move to Live of this listing
 *    started at or after its capture, and the snapshot holds the listing's row (quantity, price and the
 *    reference columns an upload repeats).
 * 2. `missing`: that snapshot is usable but does not hold the listing.
 * 3. `stale`: there is no usable snapshot for this listing (none, too old, captured in the future, or older than a
 *    Chase Sets move of the listing), so nothing on Live can be told from it.
 *
 * The final Staged read still proves the basis at write time: a staged row's Total Quantity tracks Live, so a
 * Live quantity that moved since capture leaves the bracket `outcome-unknown`, never `applied`.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export type StagedLiveBasis =
  | Readonly<{
      state: "fresh";
      totalQuantity: number;
      priceAmountMinor: number | null;
      referenceColumns: Readonly<Record<string, string>>;
    }>
  | Readonly<{ state: "missing" }>
  | Readonly<{ state: "stale" }>;

/**
 * The oldest Live snapshot a Staged basis may use: the default Live export interval (6 hours, `connectorPolicyDefaults.
 * liveExportIntervalSeconds`) plus one hour for the export to be claimed, downloaded and ingested. A connector that
 * runs keeps one export inside the bound; a stopped connector or a longer configured interval holds absent members
 * as `liveSnapshot` rather than writing a delta against an older quantity. A test pins the relation.
 */
export const stagedLiveBasisMaxAgeSeconds = 25_200;
/** A connector-captured instant this far ahead of the server clock cannot be aged, so it is never fresh. */
export const stagedLiveBasisFutureSkewSeconds = 300;
const maxReferenceColumns = 64;
/**
 * The most UTF-8 bytes one member's encoded `liveBasis` may take. The extension reads the basis response inside a
 * byte budget of this plus the 4 KiB it already allows each claimed link, so the server answers a Live row that
 * would not fit as `stale` rather than send a response the extension must refuse for the whole batch.
 */
export const stagedLiveBasisMaxEncodedBytes = 12_288;

function encodedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function quantity(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000;
}

/** Whether a Live snapshot captured at `capturedAt` may serve as a basis at `at`. */
export function stagedLiveSnapshotFresh(capturedAt: string, at: string): boolean {
  const age = Date.parse(at) - Date.parse(capturedAt);
  return (
    Number.isFinite(age) &&
    age >= -stagedLiveBasisFutureSkewSeconds * 1000 &&
    age <= stagedLiveBasisMaxAgeSeconds * 1000
  );
}

/**
 * The server's decision for one member, from the newest Live snapshot (or none), whether a Chase Sets move of the
 * listing started at or after that snapshot's capture, and the snapshot's row for the listing (or none).
 */
export function resolveStagedLiveBasis(
  input: Readonly<{
    snapshot: Readonly<{ capturedAt: string }> | null;
    at: string;
    movedSinceCapture: boolean;
    row: Readonly<{
      totalQuantity: number;
      pendingQuantityDelta: number;
      priceAmountMinor: number | null;
      referenceColumns: Readonly<Record<string, string>>;
    }> | null;
  }>,
): StagedLiveBasis {
  if (!input.snapshot || !stagedLiveSnapshotFresh(input.snapshot.capturedAt, input.at) || input.movedSinceCapture)
    return { state: "stale" };
  if (!input.row) return { state: "missing" };
  // A Live export never carries a pending delta; one that does is not a Live observation.
  if (input.row.pendingQuantityDelta !== 0) return { state: "stale" };
  const basis: StagedLiveBasis = {
    state: "fresh",
    totalQuantity: input.row.totalQuantity,
    priceAmountMinor: input.row.priceAmountMinor,
    referenceColumns: input.row.referenceColumns,
  };
  // A row the extension's grammar or byte budget would refuse cannot serve as a basis.
  try {
    decodeStagedLiveBasis(basis);
    return basis;
  } catch {
    return { state: "stale" };
  }
}

/** The closed member grammar the extension accepts; anything else is a changed contract. */
export function decodeStagedLiveBasis(value: unknown): StagedLiveBasis {
  const state = (value as { state?: unknown } | null)?.state;
  if (state === "missing" || state === "stale") {
    closedRecord(value, ["state"]);
    return { state };
  }
  const row = closedRecord(value, ["state", "totalQuantity", "priceAmountMinor", "referenceColumns"]);
  if (row.state !== "fresh" || !quantity(row.totalQuantity)) throw new Error("staged-live-basis-invalid");
  if (
    row.priceAmountMinor !== null &&
    !(
      typeof row.priceAmountMinor === "number" &&
      Number.isSafeInteger(row.priceAmountMinor) &&
      row.priceAmountMinor >= 0
    )
  )
    throw new Error("staged-live-basis-invalid");
  const columns = row.referenceColumns;
  if (
    !columns ||
    typeof columns !== "object" ||
    Array.isArray(columns) ||
    Object.keys(columns).length > maxReferenceColumns ||
    Object.entries(columns).some(
      ([key, cell]) => !key || key.length > 256 || typeof cell !== "string" || cell.length > 1024,
    )
  )
    throw new Error("staged-live-basis-invalid");
  if (encodedBytes(value) > stagedLiveBasisMaxEncodedBytes) throw new Error("staged-live-basis-invalid");
  return {
    state: "fresh",
    totalQuantity: row.totalQuantity,
    priceAmountMinor: row.priceAmountMinor as number | null,
    referenceColumns: Object.freeze({ ...(columns as Record<string, string>) }),
  };
}
