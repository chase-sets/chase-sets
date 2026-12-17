import type { ParsedTcgplayerExport } from "../../tcgplayer-csv/domain/contracts";

/** One admitted TCGplayer Live export, as Inventory checks it without applying it. */
export type LiveExportShadowImport = Readonly<{
  accountId: string;
  connectionId: string;
  snapshotId: string;
  /** The export's admission sequence on its connection. */
  exportSequence: string;
  capturedAt: string;
  contentSha256: string;
  rows: readonly Readonly<{ rowNumber: number; values: Readonly<Record<string, string>> }>[];
}>;

/**
 * Inventory's import check for automatic Live exports. Absent, Channels persists snapshots only.
 * It must be idempotent per snapshot: Channels calls it again until its cursor moves past the export.
 */
export type LiveExportShadowImportPort = (input: LiveExportShadowImport) => Promise<unknown>;

/** The export's rows with the two Live columns the parser lifts out put back verbatim. */
export function liveExportShadowRows(parsed: ParsedTcgplayerExport): LiveExportShadowImport["rows"] {
  return parsed.rows.map((row) => ({
    rowNumber: row.rowNumber,
    values: {
      ...row.referenceColumns,
      "Add to Quantity": String(row.pendingQuantityDelta),
      "TCG Marketplace Price": row.priceAmountText,
    },
  }));
}
