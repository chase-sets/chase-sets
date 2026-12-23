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

/**
 * A change Chase Sets itself uploaded to Staged for a listing that no Live read has proven since: the pending
 * quantity and price the row shows if the upload landed. A staged row with exactly these values is Chase Sets' own
 * leftover, which the next change replaces; any other pending value is someone else's edit.
 * Issue: https://github.com/chase-sets/chase-sets/issues/13387
 */
export type StagedLeftover = Readonly<{ addToQuantity: number; priceAmountMinor: number }>;
/** How many of a listing's newest uploads may name a leftover. */
export const stagedLeftoverMaxUploads = 8;

/**
 * The leftovers of one listing from its newest uploads, newest first. An uploaded row's pending quantity is its target
 * less the Live quantity the run was composed over. An upload whose Staged readback was proven fixed the row, so
 * nothing older can still be there; one that was never proven may not have landed, so the row may be as an earlier
 * upload left it. A run proven on Live left nothing waiting.
 */
export function stagedLeftoversOf(
  uploads: readonly Readonly<{
    provenOnLive: boolean;
    provenInStaged: boolean;
    basisTotalQuantity: number;
    targetQuantity: number;
    targetPriceAmountMinor: number;
  }>[],
): readonly StagedLeftover[] {
  const leftovers: StagedLeftover[] = [];
  for (const upload of uploads.slice(0, stagedLeftoverMaxUploads)) {
    if (upload.provenOnLive) break;
    const leftover = {
      addToQuantity: upload.targetQuantity - upload.basisTotalQuantity,
      priceAmountMinor: upload.targetPriceAmountMinor,
    };
    if (!isStagedLeftover(leftovers, leftover)) leftovers.push(leftover);
    if (upload.provenInStaged) break;
  }
  return leftovers;
}

export function isStagedLeftover(leftovers: readonly StagedLeftover[], row: StagedLeftover): boolean {
  return leftovers.some(
    (item) => item.addToQuantity === row.addToQuantity && item.priceAmountMinor === row.priceAmountMinor,
  );
}

/**
 * The pending quantity a composed member's Staged row already held: what its target needs over the Live basis, less
 * what the upload adds. Zero for a row with nothing waiting. Null when the row's delta is not a canonical integer.
 */
export function stagedPendingOf(
  member: Readonly<{
    basisTotalQuantity: number;
    targetQuantity: number;
    csvRow: Readonly<Record<string, string>> | null;
  }>,
): number | null {
  if (member.csvRow === null) return 0;
  const delta = member.csvRow["Add to Quantity"] ?? "";
  if (!/^(?:0|-?[1-9]\d{0,6})$/.test(delta)) return null;
  return member.targetQuantity - member.basisTotalQuantity - Number(delta);
}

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

/** The closed leftover list the extension accepts; anything else is a changed contract. */
export function decodeStagedLeftovers(value: unknown): readonly StagedLeftover[] {
  if (!Array.isArray(value) || value.length > stagedLeftoverMaxUploads) throw new Error("staged-leftovers-invalid");
  return value.map((item) => {
    const row = closedRecord(item, ["addToQuantity", "priceAmountMinor"]);
    const { addToQuantity, priceAmountMinor } = row;
    if (
      typeof addToQuantity !== "number" ||
      !Number.isSafeInteger(addToQuantity) ||
      Math.abs(addToQuantity) > 1_000_000 ||
      typeof priceAmountMinor !== "number" ||
      !Number.isSafeInteger(priceAmountMinor) ||
      priceAmountMinor < 0
    )
      throw new Error("staged-leftovers-invalid");
    return { addToQuantity, priceAmountMinor };
  });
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
