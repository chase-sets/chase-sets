import { readFile } from "node:fs/promises";
import { parseTcgplayerStagedImportReadback, type TcgplayerStagedImportReadbackRow } from "./channels";
import { readCsv } from "./csv";
import { ADD, PRICE, TOTAL, minorOrNull, sellerDifferences, strictUploadPrice } from "./staged-rows";

export type StagedExport = Readonly<{
  header: readonly string[];
  rows: ReadonlyMap<string, TcgplayerStagedImportReadbackRow>;
}>;
/** Reads an export with the product parser, which is what separates seller columns from market columns. */
export async function readStagedExport(file: string): Promise<StagedExport> {
  const { header } = await readCsv(file);
  const text = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
  const parsed = parseTcgplayerStagedImportReadback(text, { expectedHeader: header });
  if (parsed.completeness !== null) throw new Error("staged-export-unreadable");
  return Object.freeze({ header, rows: new Map(parsed.rows.map((row) => [row.id, row])) });
}

export type StagedComparison = Readonly<{
  headerChanged: boolean;
  /** Rows present in only one of the two exports. */
  rowsAddedOrMissing: number;
  /** Rows other than the canary rows with any seller column changed. */
  otherRowsDiffering: number;
  /** Canary rows changed in a seller column the canary never touches. */
  canaryRowsOtherColumns: number;
  /** Canary rows whose quantity, pending delta or price is not the baseline's. */
  canaryRowsDiffering: readonly string[];
}>;
const canaryColumns: readonly string[] = [TOTAL, ADD, PRICE];
/** Every seller column of every row, baseline against current. Only the provider's market columns are left out. */
export function compareStaged(
  baseline: StagedExport,
  current: StagedExport,
  canaryIds: readonly string[],
): StagedComparison {
  const ids = new Set([...baseline.rows.keys(), ...current.rows.keys()]);
  let rowsAddedOrMissing = 0;
  let otherRowsDiffering = 0;
  let canaryRowsOtherColumns = 0;
  const canaryRowsDiffering = [];
  for (const id of ids) {
    const before = baseline.rows.get(id);
    const after = current.rows.get(id);
    if (!before || !after) {
      rowsAddedOrMissing += 1;
      continue;
    }
    const differing = sellerDifferences(before.sellerColumns, after.sellerColumns);
    if (!differing.length) continue;
    if (!canaryIds.includes(id)) otherRowsDiffering += 1;
    else if (differing.some((column) => !canaryColumns.includes(column))) canaryRowsOtherColumns += 1;
    else canaryRowsDiffering.push(id);
  }
  return Object.freeze({
    headerChanged:
      baseline.header.length !== current.header.length ||
      baseline.header.some((column, index) => column !== current.header[index]),
    rowsAddedOrMissing,
    otherRowsDiffering,
    canaryRowsOtherColumns,
    canaryRowsDiffering: Object.freeze(canaryRowsDiffering),
  });
}
const sameHeader = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((column, index) => column === b[index]);
const whole = (value: string | undefined) => (value !== undefined && /^-?\d{1,9}$/.test(value) ? Number(value) : null);
/** A row's pending quantity delta as the worker reads it: an empty cell is none; anything else is a whole number or unreadable. */
const pendingDelta = (row: TcgplayerStagedImportReadbackRow) =>
  row.sellerColumns[ADD] === undefined || row.sellerColumns[ADD] === "" ? 0 : whole(row.sellerColumns[ADD]);

/**
 * The Move to Live window on a sparse Staged export, from the page's own exports. Staged is a list of staged
 * rows, not a copy of Live: the rows it held before the window are the foreign rows, which the window never
 * touches, and the canary rows are Live rows it did not hold.
 */
export type SparseWindowComparison = Readonly<{
  headerChanged: boolean;
  /** Before the window: what the worker's first step also requires. */
  foreignRows: number;
  foreignRowsOnLive: number;
  /** Foreign rows whose Staged price is not their Live price: pending price changes. */
  foreignRowsPendingPrice: number;
  /** Foreign rows with a pending quantity delta, or one that cannot be read. The window admits none. */
  foreignRowsPendingQuantity: number;
  /** Foreign rows on Live whose Staged total is not their Live quantity. */
  foreignTotalsNotLive: number;
  canaryRowsNotOnLive: number;
  canaryRowsInStagedBaseline: number;
  admissible: boolean;
  /** Baseline against current: foreign rows with any seller column changed, and rows that came or went. */
  foreignRowsDiffering: number;
  rowsAddedOrMissing: number;
  /** Canary rows the current Staged export holds, and those of them that still have something pending. */
  canaryRowsInStaged: number;
  canaryRowsNotSettled: number;
  equal: boolean;
}>;
export function compareSparseWindow(
  live: StagedExport,
  stagedBaseline: StagedExport,
  stagedCurrent: StagedExport,
  canaryIds: readonly string[],
): SparseWindowComparison {
  const headerChanged =
    !sameHeader(stagedBaseline.header, stagedCurrent.header) || !sameHeader(live.header, stagedBaseline.header);
  let foreignRows = 0;
  let foreignRowsOnLive = 0;
  let foreignRowsPendingPrice = 0;
  let foreignRowsPendingQuantity = 0;
  let foreignTotalsNotLive = 0;
  let foreignRowsDiffering = 0;
  let rowsAddedOrMissing = 0;
  for (const [id, row] of stagedBaseline.rows) {
    if (canaryIds.includes(id)) continue;
    foreignRows += 1;
    if (pendingDelta(row) !== 0) foreignRowsPendingQuantity += 1;
    const liveRow = live.rows.get(id);
    if (liveRow) {
      foreignRowsOnLive += 1;
      if (sellerDifferences(liveRow.sellerColumns, row.sellerColumns).includes(PRICE)) foreignRowsPendingPrice += 1;
      if (liveRow.sellerColumns[TOTAL] !== row.sellerColumns[TOTAL]) foreignTotalsNotLive += 1;
    }
    const now = stagedCurrent.rows.get(id);
    if (!now) rowsAddedOrMissing += 1;
    else if (sellerDifferences(row.sellerColumns, now.sellerColumns).length) foreignRowsDiffering += 1;
  }
  let canaryRowsInStaged = 0;
  let canaryRowsNotSettled = 0;
  for (const [id, row] of stagedCurrent.rows) {
    if (!canaryIds.includes(id)) {
      if (!stagedBaseline.rows.has(id)) rowsAddedOrMissing += 1;
      continue;
    }
    canaryRowsInStaged += 1;
    // Accepted after the window: nothing pending, and the Live baseline's quantity and price.
    const liveRow = live.rows.get(id);
    const price = minorOrNull(row.sellerColumns[PRICE]);
    if (
      !liveRow ||
      pendingDelta(row) !== 0 ||
      row.sellerColumns[TOTAL] !== liveRow.sellerColumns[TOTAL] ||
      price === null ||
      price !== minorOrNull(liveRow.sellerColumns[PRICE])
    )
      canaryRowsNotSettled += 1;
  }
  const canaryRowsNotOnLive = canaryIds.filter((id) => !live.rows.has(id)).length;
  const canaryRowsInStagedBaseline = canaryIds.filter((id) => stagedBaseline.rows.has(id)).length;
  return Object.freeze({
    headerChanged,
    foreignRows,
    foreignRowsOnLive,
    foreignRowsPendingPrice,
    foreignRowsPendingQuantity,
    foreignTotalsNotLive,
    canaryRowsNotOnLive,
    canaryRowsInStagedBaseline,
    admissible:
      !headerChanged &&
      canaryRowsNotOnLive === 0 &&
      canaryRowsInStagedBaseline === 0 &&
      foreignRowsOnLive > 0 &&
      foreignRowsPendingQuantity === 0 &&
      foreignTotalsNotLive === 0,
    foreignRowsDiffering,
    rowsAddedOrMissing,
    canaryRowsInStaged,
    canaryRowsNotSettled,
    equal: !headerChanged && foreignRowsDiffering === 0 && rowsAddedOrMissing === 0 && canaryRowsNotSettled === 0,
  });
}

export type SparseRestorePlan =
  | Readonly<{ refusal: string }>
  | Readonly<{
      rows: readonly Readonly<Record<string, string>>[];
      /** Canary rows with a delta waiting in Staged while Live shows the baseline: cancelled, never moved. */
      compensationRows: number;
      /** Canary rows whose canary is on Live with no restore waiting: +1 at the baseline price, to be moved. */
      canaryRestoreRows: number;
      /** Foreign rows a move published: Live shows the price Staged held; the baseline price, to be moved. */
      foreignRestoreRows: number;
      /** Canary rows whose restore already waits in Staged: nothing is written for them; they need their move. */
      restoresWaiting: number;
      /** Rows whose Live quantity is lower than the baseline's and nothing else explains: sales, left alone. */
      rowsSold: number;
    }>;
/**
 * The one-time restore import for a window on a sparse Staged export, from the four page exports. It returns
 * only what the window's own writes can have changed: a canary row's -1 and +$0.01, or its pending delta,
 * and the Live price of a foreign row that a move published. Every row is the Live baseline's own row with
 * the delta and the baseline price. Anything it cannot explain that way is refused, and a lower quantity is
 * a sale it never puts back.
 */
export function planSparseRestore(
  liveBaseline: StagedExport,
  liveCurrent: StagedExport,
  stagedBaseline: StagedExport,
  stagedCurrent: StagedExport,
  canaryIds: readonly string[],
): SparseRestorePlan {
  const refuse = (refusal: string) => Object.freeze({ refusal });
  if (
    !sameHeader(liveBaseline.header, liveCurrent.header) ||
    !sameHeader(stagedBaseline.header, stagedCurrent.header) ||
    !sameHeader(liveBaseline.header, stagedBaseline.header)
  )
    return refuse("header-changed");
  if (
    liveBaseline.rows.size !== liveCurrent.rows.size ||
    [...liveBaseline.rows.keys()].some((id) => !liveCurrent.rows.has(id))
  )
    return refuse("live-rows-added-or-missing");
  if (canaryIds.some((id) => !liveBaseline.rows.has(id) || stagedBaseline.rows.has(id)))
    return refuse("canary-row-not-admissible");
  // A row Staged holds that is neither a canary row nor a baseline row was staged by somebody else since.
  for (const id of stagedCurrent.rows.keys())
    if (!canaryIds.includes(id) && !stagedBaseline.rows.has(id)) return refuse("staged-rows-added");
  // Every foreign row must still be what somebody staged before the window, so the restore cannot write over
  // a change made since. In Staged it reads as the baseline did, apart from a total a sale lowered. A row
  // that left Staged is accepted only when Live shows the price Staged held for it: a move published it.
  for (const [id, was] of stagedBaseline.rows) {
    if (pendingDelta(was) !== 0) return refuse("foreign-quantity-pending");
    const now = stagedCurrent.rows.get(id);
    if (now) {
      const differing = sellerDifferences(was.sellerColumns, now.sellerColumns);
      const wasTotal = whole(was.sellerColumns[TOTAL]);
      const nowTotal = whole(now.sellerColumns[TOTAL]);
      if (
        differing.some((column) => column !== TOTAL) ||
        (differing.length > 0 && !(wasTotal !== null && nowTotal !== null && nowTotal < wasTotal))
      )
        return refuse("staged-rows-changed");
      continue;
    }
    const stagedPrice = minorOrNull(was.sellerColumns[PRICE]);
    const live = liveCurrent.rows.get(id);
    if (!live || stagedPrice === null || minorOrNull(live.sellerColumns[PRICE]) !== stagedPrice)
      return refuse("staged-rows-missing");
  }
  const rows: Readonly<Record<string, string>>[] = [];
  const counts = { compensationRows: 0, canaryRestoreRows: 0, foreignRestoreRows: 0, restoresWaiting: 0, rowsSold: 0 };
  const restore = (id: string, add: number, price: number) => {
    const source = liveBaseline.rows.get(id)!;
    rows.push(
      Object.freeze({
        ...source.marketColumns,
        ...source.sellerColumns,
        [ADD]: String(add),
        [PRICE]: strictUploadPrice(price),
      }),
    );
  };
  for (const [id, before] of liveBaseline.rows) {
    const after = liveCurrent.rows.get(id)!;
    const differing = sellerDifferences(before.sellerColumns, after.sellerColumns);
    const canary = canaryIds.includes(id);
    if (differing.some((column) => column !== TOTAL && column !== PRICE))
      return refuse(canary ? "canary-row-unrelated-column-diff" : "live-row-changed-unexplained");
    const basePrice = minorOrNull(before.sellerColumns[PRICE]);
    const nowPrice = minorOrNull(after.sellerColumns[PRICE]);
    const sold = () => {
      const was = whole(before.sellerColumns[TOTAL]);
      const now = whole(after.sellerColumns[TOTAL]);
      return was !== null && now !== null && now < was;
    };
    if (canary) {
      if (basePrice === null || nowPrice === null) return refuse("price-invalid");
      const staged = stagedCurrent.rows.get(id);
      const pending = staged ? pendingDelta(staged) : 0;
      if (pending === null) return refuse("canary-row-unrecognized");
      if (nowPrice === basePrice + 1) {
        // The canary is on Live. A restore already waiting in Staged only needs its move.
        if (pending === 1 && minorOrNull(staged!.sellerColumns[PRICE]) === basePrice) counts.restoresWaiting += 1;
        else if (pending === 0) {
          restore(id, 1, basePrice);
          counts.canaryRestoreRows += 1;
        } else return refuse("canary-row-unrecognized");
      } else if (nowPrice === basePrice) {
        // Live shows the baseline price: whatever still waits in Staged for the row is cancelled there.
        if (pending !== 0) {
          restore(id, -pending, basePrice);
          counts.compensationRows += 1;
        }
      } else return refuse("canary-row-unrecognized");
      continue;
    }
    if (!differing.length) continue;
    if (differing.includes(PRICE)) {
      const foreign = stagedBaseline.rows.get(id);
      // Only a foreign row that now shows on Live the price Staged held for it was published by a move.
      if (
        !foreign ||
        basePrice === null ||
        nowPrice === null ||
        minorOrNull(foreign.sellerColumns[PRICE]) !== nowPrice ||
        (differing.includes(TOTAL) && !sold())
      )
        return refuse("live-row-changed-unexplained");
      restore(id, 0, basePrice);
      counts.foreignRestoreRows += 1;
    } else if (!sold()) return refuse("live-row-changed-unexplained");
    if (differing.includes(TOTAL)) counts.rowsSold += 1;
  }
  return Object.freeze({ rows: Object.freeze(rows), ...counts });
}

/** The two rows the canary file names. A canary of any other size is not this probe's canary. */
export function canaryIdsOf(canary: StagedExport): readonly [string, string] {
  const ids = [...canary.rows.keys()];
  if (ids.length !== 2) throw new Error("canary-needs-two-rows");
  return [ids[0]!, ids[1]!];
}
