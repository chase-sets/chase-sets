import { readFile } from "node:fs/promises";
import {
  parseTcgplayerStagedImportReadback,
  type TcgplayerStagedImportReadbackRow,
} from "../../../bounded-contexts/channels/features/connector-client/domain/tcgplayer-staged-import-readback-verdict";
import { readCsv } from "./csv";
import { ADD, PRICE, TOTAL, sellerDifferences } from "./staged-rows";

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
/** The two rows the canary file names. A canary of any other size is not this probe's canary. */
export function canaryIdsOf(canary: StagedExport): readonly [string, string] {
  const ids = [...canary.rows.keys()];
  if (ids.length !== 2) throw new Error("canary-needs-two-rows");
  return [ids[0]!, ids[1]!];
}
