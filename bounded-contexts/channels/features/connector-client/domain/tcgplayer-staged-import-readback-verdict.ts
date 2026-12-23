import {
  isTcgplayerCustomListingId,
  parseTcgplayerMoneyToMinorUnits,
} from "@chase-sets/tcgplayer-market-observations/live-export";

/**
 * Automatic Staged readback is one streamed export, not a proven paged API. The 16 MiB / 100,000-row
 * envelope matches the founder probe and manual-ingest precedent while remaining a hard cap; the CSV
 * scanner still processes chunks linearly and never accepts an unbounded body.
 */
export const tcgplayerStagedImportReadbackLimits = Object.freeze({ maxBytes: 16_777_216, maxRows: 100_000 });

export type TcgplayerStagedImportReadbackRow = Readonly<{
  id: string;
  sellerColumns: Readonly<Record<string, string>>;
  marketColumns: Readonly<Record<string, string>>;
}>;

export type TcgplayerStagedImportReadback = Readonly<{
  rows: readonly TcgplayerStagedImportReadbackRow[];
  completeness:
    | Readonly<{ kind: "complete"; expectedRows: number }>
    | Readonly<{ kind: "incomplete"; reason: "partial" | "missing" }>
    | Readonly<{ kind: "overflow" }>
    | null;
}>;

export type TcgplayerStagedImportReadbackAuthority = Readonly<{
  origin: "worker" | "page";
  method: "GET";
  path: string;
  status: number;
  contentType: string;
}>;

export type TcgplayerStagedImportReadbackMember = Readonly<{
  externalKey: string;
  basisTotalQuantity: number;
  basisPriceAmountMinor: number;
  /**
   * The delta the member's Staged row already carried, when it is not zero. An upload adds to it, so the row then
   * shows the sum of both; `basisTotalQuantity` is the Staged total, which already includes it.
   */
  basisPendingAddToQuantity?: number;
  /**
   * TCGplayer's Staged list is sparse: this member was not in it, and its basis is the seller's stored Live export.
   * The bracket then requires it to be still absent before the write and to be the only kind of row the write adds.
   */
  basisAbsentFromStaged?: true;
  csvRow: Readonly<{ "Add to Quantity": string; "TCG Marketplace Price": string }>;
}>;

export type TcgplayerStagedImportReadbackVerdict =
  | Readonly<{ kind: "applied"; counts: Readonly<{ preRows: number; postRows: number; members: number }> }>
  | Readonly<{
      kind: "outcome-unknown";
      reason:
        | "missing-completeness-discriminator"
        | "incomplete-readback"
        | "overflow-readback"
        | "authority-unavailable"
        | "id-set-changed"
        | "member-projection-mismatch"
        | "non-member-drift";
      counts: Readonly<{ preRows: number; postRows: number; members: number }>;
    }>
  | Readonly<{ kind: "basis-diverged"; counts: Readonly<{ preRows: number; postRows: number; members: number }> }>;

const outcomeUnknownReasons: readonly string[] = [
  "missing-completeness-discriminator",
  "incomplete-readback",
  "overflow-readback",
  "authority-unavailable",
  "id-set-changed",
  "member-projection-mismatch",
  "non-member-drift",
] satisfies readonly Extract<TcgplayerStagedImportReadbackVerdict, { kind: "outcome-unknown" }>["reason"][];

/** The closed persisted verdict grammar: exact keys, a known kind and reason, and bounded counts. */
export function isTcgplayerStagedImportReadbackVerdict(value: unknown): value is TcgplayerStagedImportReadbackVerdict {
  const closed = (record: unknown, keys: readonly string[]): record is Record<string, unknown> =>
    typeof record === "object" &&
    record !== null &&
    !Array.isArray(record) &&
    Object.getPrototypeOf(record) === Object.prototype &&
    Object.keys(record).length === keys.length &&
    keys.every((key) => Object.hasOwn(record, key));
  if (typeof value !== "object" || value === null || !("kind" in value) || !("counts" in value)) return false;
  if (value.kind === "outcome-unknown") {
    if (!closed(value, ["kind", "reason", "counts"]) || !("reason" in value)) return false;
    if (typeof value.reason !== "string" || !outcomeUnknownReasons.includes(value.reason)) return false;
  } else if (value.kind !== "applied" && value.kind !== "basis-diverged") return false;
  else if (!closed(value, ["kind", "counts"])) return false;
  const counts = value.counts;
  if (!closed(counts, ["preRows", "postRows", "members"])) return false;
  return (["preRows", "postRows", "members"] as const).every((key) => {
    const count = counts[key];
    return (
      typeof count === "number" &&
      Number.isSafeInteger(count) &&
      count >= 0 &&
      count <= (key === "members" ? 500 : tcgplayerStagedImportReadbackLimits.maxRows)
    );
  });
}

export type TcgplayerStagedImportPreflight =
  | Readonly<{ kind: "proceed"; counts: Readonly<{ preRows: number; members: number }> }>
  | Readonly<{ kind: "basis-diverged"; counts: Readonly<{ preRows: number; members: number }> }>
  | Readonly<{
      kind: "outcome-unknown";
      reason:
        | "missing-completeness-discriminator"
        | "incomplete-readback"
        | "overflow-readback"
        | "member-projection-mismatch";
      counts: Readonly<{ preRows: number; members: number }>;
    }>;

export class TcgplayerStagedImportReadbackError extends Error {
  constructor(readonly code: "invalid-record" | "header-changed" | "unframed") {
    super(`staged-import-readback-${code}`);
  }
}

const marketColumns = new Set([
  "TCG Market Price",
  "TCG Direct Low",
  "TCG Low Price With Shipping",
  "TCG Low Price",
  "Photo URL",
]);
const composedRowColumns = new Set([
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
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.has(key));
}

function idOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.startsWith("product:") ? value.slice("product:".length) : value;
  return /^\d+$/.test(id) ? id : null;
}

/**
 * A Staged export names most rows by their numeric TCGplayer SKU, but sellers can also hold rows whose
 * id is `C-` and digits. Those rows are seller stock the import grammar cannot address by SKU, so they
 * are never members, yet they stay in every row set, id digest and drift comparison like any other row.
 */
export function isTcgplayerStagedSkuRowId(id: string): boolean {
  return /^\d+$/.test(id);
}

/**
 * The row a Staged export would hold for these cells under its pinned header, split into seller and market columns
 * exactly as the export scanner splits them, or null when a header column has no cell. Used for a member TCGplayer's
 * sparse Staged list does not hold yet, whose cells come from the seller's stored Live export.
 */
export function tcgplayerStagedRowOf(
  header: readonly string[],
  cells: Readonly<Record<string, string>>,
): TcgplayerStagedImportReadbackRow | null {
  const id = idOf(cells["TCGplayer Id"]);
  if (!id) return null;
  const sellerColumns: Record<string, string> = {};
  const market: Record<string, string> = {};
  for (const key of header) {
    const cell = cells[key];
    if (typeof cell !== "string") return null;
    if (marketColumns.has(key)) market[key] = cell;
    else sellerColumns[key] = cell;
  }
  return { id, sellerColumns: Object.freeze(sellerColumns), marketColumns: Object.freeze(market) };
}

function rowIdOf(value: unknown): string | null {
  if (typeof value === "string" && isTcgplayerCustomListingId(value)) return value;
  return idOf(value);
}

function decodeStringRecord(value: unknown, stripMarket: boolean): Readonly<Record<string, string>> | null {
  if (!isRecord(value)) return null;
  const columns: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return null;
    if (stripMarket && marketColumns.has(key)) continue;
    columns[key] = entry;
  }
  return Object.freeze(columns);
}

function decodeRows(rows: unknown, maxRows: number): readonly TcgplayerStagedImportReadbackRow[] | "overflow" | null {
  if (!Array.isArray(rows)) return null;
  if (rows.length > maxRows) return "overflow";
  const ids = new Set<string>();
  const decoded: TcgplayerStagedImportReadbackRow[] = [];
  for (const value of rows) {
    if (!isRecord(value) || !exactKeys(value, ["id", "sellerColumns"], ["marketColumns"])) return null;
    const id = rowIdOf(value.id);
    const sellerColumns = decodeStringRecord(value.sellerColumns, true);
    const market = value.marketColumns === undefined ? {} : decodeStringRecord(value.marketColumns, false);
    if (!id || !sellerColumns || !market || ids.has(id)) return null;
    ids.add(id);
    decoded.push({ id, sellerColumns, marketColumns: market });
  }
  return Object.freeze(decoded);
}

export function decodeTcgplayerStagedImportReadback(
  input: unknown,
  limits: Readonly<{ maxRows?: number }> = {},
): TcgplayerStagedImportReadback {
  if (!isRecord(input) || !exactKeys(input, ["rows", "completeness"]))
    throw new TcgplayerStagedImportReadbackError("invalid-record");
  const rows = decodeRows(input.rows, limits.maxRows ?? tcgplayerStagedImportReadbackLimits.maxRows);
  if (rows === "overflow") return Object.freeze({ rows: [], completeness: { kind: "overflow" } });
  if (!rows) throw new TcgplayerStagedImportReadbackError("invalid-record");
  const completeness = input.completeness;
  if (completeness === null) return Object.freeze({ rows, completeness: null });
  if (!isRecord(completeness) || typeof completeness.kind !== "string")
    throw new TcgplayerStagedImportReadbackError("invalid-record");
  if (completeness.kind === "overflow" && exactKeys(completeness, ["kind"]))
    return Object.freeze({ rows: [], completeness: { kind: "overflow" } });
  if (
    completeness.kind === "incomplete" &&
    exactKeys(completeness, ["kind", "reason"]) &&
    (completeness.reason === "partial" || completeness.reason === "missing")
  )
    return Object.freeze({ rows, completeness: { kind: "incomplete", reason: completeness.reason } });
  if (
    completeness.kind === "complete" &&
    exactKeys(completeness, ["kind", "expectedRows"]) &&
    typeof completeness.expectedRows === "number" &&
    Number.isSafeInteger(completeness.expectedRows) &&
    completeness.expectedRows >= 0
  )
    return Object.freeze({ rows, completeness: { kind: "complete", expectedRows: completeness.expectedRows } });
  throw new TcgplayerStagedImportReadbackError("invalid-record");
}

class ExportOverflow extends Error {}

function invalid(): never {
  throw new TcgplayerStagedImportReadbackError("invalid-record");
}

// A transport chunk is not a CSV record or an independent inventory snapshot.
// Keep one lexer, header and ID set for the entire response, including the last byte.
function stagedCsv(maxRows: number, expected: readonly string[] | undefined, retain: boolean) {
  const rows: TcgplayerStagedImportReadbackRow[] = [];
  const ids = new Set<string>();
  let header: string[] | undefined;
  let idIndex = -1;
  let record: string[] = [];
  let recordLength = 0;
  let field = "";
  let state: "start" | "plain" | "quoted" | "closing" = "start";
  const pushField = () => {
    if (record.length >= 64) invalid();
    record.push(field);
    field = "";
    state = "start";
  };
  const pushRecord = () => {
    recordLength = 0;
    if (state === "start" && !record.length) return;
    pushField();
    const fields = record;
    record = [];
    if (!header) {
      if (fields.some((name) => !name) || new Set(fields).size !== fields.length) invalid();
      // A well-formed header that is not the pinned one is a changed contract, not a partial read.
      if (expected && (expected.length !== fields.length || fields.some((name, i) => name !== expected[i])))
        throw new TcgplayerStagedImportReadbackError("header-changed");
      idIndex = fields.indexOf("TCGplayer Id");
      if (idIndex < 0) invalid();
      header = fields;
      return;
    }
    if (ids.size >= maxRows) throw new ExportOverflow();
    if (fields.length !== header.length) invalid();
    const id = rowIdOf(fields[idIndex]);
    if (!id || (!retain && id.length > 64) || ids.has(id)) invalid();
    ids.add(id);
    if (!retain) return;
    const sellerColumns: Record<string, string> = {};
    const market: Record<string, string> = {};
    for (const [i, key] of header.entries()) {
      if (marketColumns.has(key)) market[key] = fields[i]!;
      else sellerColumns[key] = fields[i]!;
    }
    rows.push({ id, sellerColumns: Object.freeze(sellerColumns), marketColumns: Object.freeze(market) });
  };
  return {
    write(text: string) {
      for (const character of text) {
        if (state === "quoted") {
          if (character === '"') state = "closing";
          else field += character;
        } else if (character === ",") pushField();
        else if (character === "\r" || character === "\n") {
          pushRecord();
          continue;
        } else if (character === '"') {
          if (state === "plain") invalid();
          if (state === "closing") field += '"';
          state = "quoted";
        } else {
          if (state === "closing") invalid();
          field += character;
          state = "plain";
        }
        // The diagnostic has a larger byte envelope but never needs a whole export in memory.
        if (!retain && ++recordLength > 65_536) throw new ExportOverflow();
      }
    },
    finish() {
      if (state === "quoted") invalid();
      pushRecord();
      return { header, count: ids.size, rows };
    },
  };
}

function parsed(rows: TcgplayerStagedImportReadbackRow[]): TcgplayerStagedImportReadback {
  if (!rows.length) return Object.freeze({ rows: [], completeness: { kind: "incomplete", reason: "missing" } });
  return Object.freeze({ rows: Object.freeze(rows), completeness: null });
}
function overflow(): TcgplayerStagedImportReadback {
  return Object.freeze({ rows: [], completeness: { kind: "overflow" } });
}

/** Parse RFC 4180 CSV; the completeness discriminator stays caller-supplied. */
export function parseTcgplayerStagedImportReadback(
  input: string,
  limits: Readonly<{ maxBytes?: number; maxRows?: number; expectedHeader?: readonly string[] }> = {},
): TcgplayerStagedImportReadback {
  const maxBytes = limits.maxBytes ?? tcgplayerStagedImportReadbackLimits.maxBytes;
  if (new TextEncoder().encode(input).byteLength > maxBytes) return overflow();
  const scanner = stagedCsv(limits.maxRows ?? tcgplayerStagedImportReadbackLimits.maxRows, limits.expectedHeader, true);
  try {
    scanner.write(input);
    return parsed(scanner.finish().rows);
  } catch (error) {
    if (error instanceof ExportOverflow) return overflow();
    throw error;
  }
}

async function scanExport(
  response: Response,
  limits: { maxRows: number; maxBytes: number },
  expected?: readonly string[],
  framed = false,
) {
  const reader = response.body?.getReader();
  if (!reader) invalid();
  try {
    const length = response.headers.get("content-length");
    const encoding = response.headers.get("content-encoding")?.trim().toLowerCase() || "identity";
    if (
      response.status !== 200 ||
      response.redirected ||
      response.headers.has("content-range") ||
      response.headers.has("link") ||
      (length !== null && !/^\d+$/.test(length))
    )
      invalid();
    // A framed read needs a declared length in an encoding whose transfer the browser checks against it.
    if (framed && (length === null || (encoding !== "identity" && encoding !== "gzip")))
      throw new TcgplayerStagedImportReadbackError("unframed");
    if (Number(length) > limits.maxBytes) throw new ExportOverflow();
    const scanner = stagedCsv(limits.maxRows, expected, !!expected);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let tail = "";
    const write = (text: string) => {
      scanner.write(text);
      tail = (tail + text).slice(-2);
    };
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      try {
        bytes += chunk.value.byteLength;
        if (bytes > limits.maxBytes) throw new ExportOverflow();
        // Do not rely on fetch delivering small chunks.
        for (let i = 0; i < chunk.value.length; i += 16_384) {
          write(decoder.decode(chunk.value.subarray(i, i + 16_384), { stream: true }));
        }
      } finally {
        chunk.value.fill(0);
      }
    }
    write(decoder.decode());
    // Fetch exposes decoded bytes. A compressed representation's length is not comparable.
    if (length !== null && encoding === "identity" && bytes !== Number(length)) invalid();
    // The export ends every record, the last one included, with CRLF; a body that stops elsewhere was cut.
    if (framed && tail !== "\r\n") invalid();
    return { ...scanner.finish(), bytes };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Reads one Staged export under the completeness rule the read-only founder window recorded. No row count is
 * supplied from outside. The response must declare a Content-Length, be identity or gzip encoded, carry no
 * Content-Range or Link, and be read to its end without a transport error: the browser fails a body shorter
 * than its declared length, so a read that ends is a full transfer. The body must then hold the pinned header,
 * rows of that width with closed quotes and unique IDs, and a final CRLF. Such a read is complete at the rows
 * it holds; the bracket's two reads still have to agree. Anything else throws (`unframed` for a missing length
 * or another encoding, `header-changed` for a different header), and a read past the hard cap reports overflow. Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export async function readStagedExport(
  response: Response,
  expectedHeader: readonly string[],
): Promise<TcgplayerStagedImportReadback> {
  try {
    const { header, rows } = await scanExport(response, tcgplayerStagedImportReadbackLimits, expectedHeader, true);
    // No pinned header is no observation. The header alone, framed and terminated, is an empty Staged list: Staged
    // holds only staged rows, so a seller with nothing staged has none. Issue: https://github.com/chase-sets/chase-sets/issues/12625
    if (!header) return Object.freeze({ rows: [], completeness: { kind: "incomplete", reason: "missing" } });
    return Object.freeze({ rows: Object.freeze(rows), completeness: { kind: "complete", expectedRows: rows.length } });
  } catch (error) {
    if (error instanceof ExportOverflow) return overflow();
    throw error;
  }
}

/** Measurement only. The manual ingest envelope does not authorize an automatic readback. */
export async function stagedExportShape(response: Response) {
  const { header, count, bytes } = await scanExport(response, { maxRows: 100_000, maxBytes: 32 * 1024 * 1024 });
  if (!header || !count) invalid();
  return { rows: count, bytes, header: header.map((name) => (composedRowColumns.has(name) ? name : "unlisted")) };
}

function count(pre: TcgplayerStagedImportReadback, post: TcgplayerStagedImportReadback, members: readonly unknown[]) {
  return { preRows: pre.rows.length, postRows: post.rows.length, members: members.length };
}

function decodeMember(value: unknown): TcgplayerStagedImportReadbackMember | null {
  if (
    !isRecord(value) ||
    !exactKeys(
      value,
      ["externalKey", "basisTotalQuantity", "basisPriceAmountMinor", "csvRow"],
      ["basisPendingAddToQuantity", "basisAbsentFromStaged"],
    )
  )
    return null;
  const absent = Object.hasOwn(value, "basisAbsentFromStaged");
  // An absent member has no staged row, so it cannot carry a pending basis to compensate.
  if (absent && (value.basisAbsentFromStaged !== true || Object.hasOwn(value, "basisPendingAddToQuantity")))
    return null;
  const csv = isRecord(value.csvRow) ? value.csvRow : null;
  if (
    !idOf(value.externalKey) ||
    typeof value.basisTotalQuantity !== "number" ||
    !Number.isSafeInteger(value.basisTotalQuantity) ||
    value.basisTotalQuantity < 0 ||
    typeof value.basisPriceAmountMinor !== "number" ||
    !Number.isSafeInteger(value.basisPriceAmountMinor) ||
    value.basisPriceAmountMinor < 0 ||
    !csv ||
    !Object.hasOwn(csv, "Add to Quantity") ||
    !Object.hasOwn(csv, "TCG Marketplace Price") ||
    Object.keys(csv).some((key) => !composedRowColumns.has(key)) ||
    Object.values(csv).some((entry) => typeof entry !== "string") ||
    typeof csv["Add to Quantity"] !== "string" ||
    !/^-?\d+$/.test(csv["Add to Quantity"]) ||
    typeof csv["TCG Marketplace Price"] !== "string" ||
    !/^\d+(?:\.\d{1,2})?$/.test(csv["TCG Marketplace Price"])
  )
    return null;
  const addToQuantity = csv["Add to Quantity"];
  const marketplacePrice = csv["TCG Marketplace Price"];
  if (typeof addToQuantity !== "string" || typeof marketplacePrice !== "string") return null;
  const externalKey = value.externalKey;
  const basisTotalQuantity = value.basisTotalQuantity;
  const basisPriceAmountMinor = value.basisPriceAmountMinor;
  const hasPendingBasis = Object.hasOwn(value, "basisPendingAddToQuantity");
  const basisPendingAddToQuantity = hasPendingBasis ? value.basisPendingAddToQuantity : undefined;
  if (
    typeof externalKey !== "string" ||
    typeof basisTotalQuantity !== "number" ||
    typeof basisPriceAmountMinor !== "number"
  )
    return null;
  if (
    hasPendingBasis &&
    (typeof basisPendingAddToQuantity !== "number" ||
      !Number.isSafeInteger(basisPendingAddToQuantity) ||
      basisPendingAddToQuantity === 0 ||
      // One spelling of the uploaded delta, so the sum it must leave is exact.
      addToQuantity !== String(Number(addToQuantity)))
  )
    return null;
  return {
    externalKey,
    basisTotalQuantity,
    basisPriceAmountMinor,
    ...(typeof basisPendingAddToQuantity === "number" ? { basisPendingAddToQuantity } : {}),
    ...(absent ? { basisAbsentFromStaged: true as const } : {}),
    csvRow: {
      "Add to Quantity": addToQuantity,
      "TCG Marketplace Price": marketplacePrice,
    },
  };
}

function decodeMembers(value: readonly unknown[]): readonly TcgplayerStagedImportReadbackMember[] | null {
  if (value.length === 0) return null;
  const decoded = value.map(decodeMember);
  if (decoded.some((member) => member === null)) return null;
  const ids = new Set(decoded.map((member) => idOf(member!.externalKey)));
  if (ids.size !== decoded.length) return null;
  return decoded as readonly TcgplayerStagedImportReadbackMember[];
}

function complete(readback: TcgplayerStagedImportReadback): "ok" | "missing" | "incomplete" | "overflow" {
  if (!readback.completeness) return "missing";
  if (readback.completeness.kind === "overflow") return "overflow";
  if (readback.completeness.kind === "incomplete") return "incomplete";
  // A sparse Staged list may hold no rows at all; a complete read of the pinned header alone is that observation.
  return readback.completeness.expectedRows === readback.rows.length ? "ok" : "incomplete";
}

/**
 * Staged exports write prices at four decimal places ("0.2000") while composed uploads use two.
 * Both name the same exact cents, so comparisons and digests use the canonical two-place text. A
 * price with sub-cent digits stays as written and therefore never equals a composed price.
 */
function canonicalPrice(value: string): string {
  const cents = parseTcgplayerMoneyToMinorUnits(value);
  return cents === null ? value : `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

function canonicalSellerColumns(columns: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const price = columns["TCG Marketplace Price"];
  return price === undefined ? columns : { ...columns, "TCG Marketplace Price": canonicalPrice(price) };
}

function basisMatches(row: TcgplayerStagedImportReadbackRow, member: TcgplayerStagedImportReadbackMember): boolean {
  return (
    row.sellerColumns["Total Quantity"] === String(member.basisTotalQuantity) &&
    row.sellerColumns["Add to Quantity"] ===
      (member.basisPendingAddToQuantity === undefined ? "0" : String(member.basisPendingAddToQuantity)) &&
    parseTcgplayerMoneyToMinorUnits(row.sellerColumns["TCG Marketplace Price"] ?? "") === member.basisPriceAmountMinor
  );
}

export function preflightTcgplayerStagedImport(
  pre: TcgplayerStagedImportReadback,
  members: readonly unknown[],
): TcgplayerStagedImportPreflight {
  const state = complete(pre);
  const counts = { preRows: pre.rows.length, members: members.length };
  if (state === "missing") return { kind: "outcome-unknown", reason: "missing-completeness-discriminator", counts };
  if (state === "overflow") return { kind: "outcome-unknown", reason: "overflow-readback", counts };
  if (state === "incomplete") return { kind: "outcome-unknown", reason: "incomplete-readback", counts };
  const decoded = decodeMembers(members);
  if (!decoded) return { kind: "outcome-unknown", reason: "member-projection-mismatch", counts };
  const rows = new Map(pre.rows.map((row) => [row.id, row]));
  for (const member of decoded) {
    const row = rows.get(idOf(member.externalKey)!);
    // A member composed against Live must still be absent: a row staged since is someone else's change.
    if (member.basisAbsentFromStaged ? row : !row || !basisMatches(row, member))
      return { kind: "basis-diverged", counts };
  }
  return { kind: "proceed", counts };
}

function sellerEqual(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  a = canonicalSellerColumns(a);
  b = canonicalSellerColumns(b);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}

/**
 * The columns a member that was absent from Staged must show once its upload landed. Its other cells are TCGplayer's
 * own catalog text for the SKU, which the bracket does not compose and does not claim. Its total is the Live basis
 * plus the delta: Staged Total tracks Live, so the same read also proves Live still held the basis.
 */
function addedMemberColumns(member: TcgplayerStagedImportReadbackMember): Record<string, string> | null {
  const delta = Number(member.csvRow["Add to Quantity"]);
  if (!Number.isSafeInteger(delta)) return null;
  return {
    "Total Quantity": String(member.basisTotalQuantity + delta),
    "Add to Quantity": member.csvRow["Add to Quantity"],
    "TCG Marketplace Price": canonicalPrice(member.csvRow["TCG Marketplace Price"]),
  };
}

function projectAdded(columns: Readonly<Record<string, string>>): Record<string, string> {
  const canonical = canonicalSellerColumns(columns);
  return {
    "Total Quantity": canonical["Total Quantity"] ?? "",
    "Add to Quantity": canonical["Add to Quantity"] ?? "",
    "TCG Marketplace Price": canonical["TCG Marketplace Price"] ?? "",
  };
}

function expectedMemberRow(
  pre: TcgplayerStagedImportReadbackRow,
  member: TcgplayerStagedImportReadbackMember,
): Record<string, string> {
  const expected = { ...pre.sellerColumns };
  const delta = Number(member.csvRow["Add to Quantity"]);
  const total = Number(expected["Total Quantity"]);
  if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(total)) return {};
  expected["Total Quantity"] = String(total + delta);
  expected["Add to Quantity"] =
    member.basisPendingAddToQuantity === undefined
      ? member.csvRow["Add to Quantity"]
      : String(member.basisPendingAddToQuantity + delta);
  expected["TCG Marketplace Price"] = member.csvRow["TCG Marketplace Price"];
  return expected;
}

export function deriveTcgplayerStagedImportReadbackVerdict(
  input: Readonly<{
    pre: TcgplayerStagedImportReadback;
    post: TcgplayerStagedImportReadback;
    members: readonly unknown[];
    authority: TcgplayerStagedImportReadbackAuthority;
  }>,
): TcgplayerStagedImportReadbackVerdict {
  const counts = count(input.pre, input.post, input.members);
  const preState = complete(input.pre);
  const postState = complete(input.post);
  if (preState === "missing" || postState === "missing")
    return { kind: "outcome-unknown", reason: "missing-completeness-discriminator", counts };
  if (preState === "overflow" || postState === "overflow")
    return { kind: "outcome-unknown", reason: "overflow-readback", counts };
  if (preState === "incomplete" || postState === "incomplete")
    return { kind: "outcome-unknown", reason: "incomplete-readback", counts };
  if (
    input.authority.origin !== "worker" ||
    input.authority.method !== "GET" ||
    input.authority.path !== "/Admin/Pricing/DownloadStagedInventoryExportCSV" ||
    input.authority.status !== 200 ||
    !input.authority.contentType.toLowerCase().startsWith("text/csv")
  )
    return { kind: "outcome-unknown", reason: "authority-unavailable", counts };
  const preflight = preflightTcgplayerStagedImport(input.pre, input.members);
  if (preflight.kind === "basis-diverged") return { kind: "basis-diverged", counts };
  if (preflight.kind === "outcome-unknown") return { kind: "outcome-unknown", reason: preflight.reason, counts };
  const decoded = decodeMembers(input.members)!;
  const preRows = new Map(input.pre.rows.map((row) => [row.id, row]));
  const postRows = new Map(input.post.rows.map((row) => [row.id, row]));
  const members = new Map(decoded.map((member) => [idOf(member.externalKey)!, member]));
  // The write may add exactly the members that were absent, and nothing else may appear or leave.
  const added = new Set([...members].flatMap(([id, member]) => (member.basisAbsentFromStaged ? [id] : [])));
  if (postRows.size !== preRows.size + added.size || [...preRows.keys(), ...added].some((id) => !postRows.has(id)))
    return { kind: "outcome-unknown", reason: "id-set-changed", counts };
  for (const [id, member] of members) {
    const before = preRows.get(id);
    const after = postRows.get(id);
    if (!after) return { kind: "outcome-unknown", reason: "member-projection-mismatch", counts };
    if (member.basisAbsentFromStaged) {
      const expected = addedMemberColumns(member);
      if (!expected || !sellerEqual(expected, projectAdded(after.sellerColumns)))
        return { kind: "outcome-unknown", reason: "member-projection-mismatch", counts };
      continue;
    }
    if (!before || !sellerEqual(expectedMemberRow(before, member), after.sellerColumns))
      return { kind: "outcome-unknown", reason: "member-projection-mismatch", counts };
  }
  for (const before of input.pre.rows) {
    if (members.has(before.id)) continue;
    const after = postRows.get(before.id);
    if (!after || !sellerEqual(before.sellerColumns, after.sellerColumns))
      return { kind: "outcome-unknown", reason: "non-member-drift", counts };
  }
  return { kind: "applied", counts };
}

/**
 * The exact Staged state a completed bracket must leave, kept as digests so a later read can prove it
 * without retaining any seller row. Members are named by a hash of their row id; every digest covers
 * seller columns only, so provider-computed market columns may move between reads.
 *
 * A member that TCGplayer's sparse Staged list did not hold is in `addedKeys` as well as `memberKeys`. Its expected
 * row is the projection `addedMembers` covers (total, delta and price), the id digest includes it, and `preRows`
 * does not count it. A record without `addedKeys` is a bracket whose members were all in Staged.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12624
 */
export type TcgplayerStagedImportExpectedState = Readonly<{
  preRows: number;
  members: number;
  memberKeys: readonly string[];
  ids: string;
  expectedMembers: string;
  priorMembers: string;
  others: string;
  addedKeys?: readonly string[];
  addedMembers?: string;
}>;

const hexDigest = /^[a-f0-9]{64}$/;

async function sha256(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const memberKey = (id: string) => sha256(`tcgplayer-staged-member:${id}`);

function stateDigest(rows: readonly (readonly [string, Readonly<Record<string, string>>])[]): Promise<string> {
  const sorted = rows
    .map(([id, columns]) => [id, canonicalSellerColumns(columns)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(JSON.stringify(sorted.map(([id, columns]) => [id, Object.entries(columns).sort(byKey)])));
}

function byKey(a: readonly [string, string], b: readonly [string, string]) {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
}

/**
 * Digests of the post-state the bracket expects, computed from the confirmed prior read before the
 * first write. Null unless the prior read would let the bracket proceed.
 */
export async function deriveTcgplayerStagedImportExpectedState(
  pre: TcgplayerStagedImportReadback,
  members: readonly unknown[],
): Promise<TcgplayerStagedImportExpectedState | null> {
  if (preflightTcgplayerStagedImport(pre, members).kind !== "proceed") return null;
  const decoded = decodeMembers(members)!;
  const rows = new Map(pre.rows.map((row) => [row.id, row]));
  const memberIds = new Set(decoded.map((member) => idOf(member.externalKey)!));
  const present = decoded.filter((member) => !member.basisAbsentFromStaged);
  const added = decoded.filter((member) => member.basisAbsentFromStaged);
  const expected = present.map((member) => {
    const id = idOf(member.externalKey)!;
    return [id, expectedMemberRow(rows.get(id)!, member)] as const;
  });
  const addedRows: (readonly [string, Record<string, string>])[] = [];
  for (const member of added) {
    const columns = addedMemberColumns(member);
    if (!columns) return null;
    addedRows.push([idOf(member.externalKey)!, columns]);
  }
  const presentIds = present.map((member) => idOf(member.externalKey)!);
  const addedIds = addedRows.map(([id]) => id);
  return {
    preRows: pre.rows.length,
    members: decoded.length,
    memberKeys: (await Promise.all([...memberIds].map(memberKey))).sort(),
    ids: await sha256(JSON.stringify([...pre.rows.map((row) => row.id), ...addedIds].sort())),
    expectedMembers: await stateDigest(expected),
    priorMembers: await stateDigest(presentIds.map((id) => [id, rows.get(id)!.sellerColumns] as const)),
    others: await stateDigest(
      pre.rows.filter((row) => !memberIds.has(row.id)).map((row) => [row.id, row.sellerColumns] as const),
    ),
    ...(addedIds.length
      ? {
          addedKeys: (await Promise.all(addedIds.map(memberKey))).sort(),
          addedMembers: await stateDigest(addedRows),
        }
      : {}),
  };
}

const sortedDigests = (value: unknown, length: number): boolean =>
  Array.isArray(value) &&
  value.length === length &&
  value.every(
    (key, index, keys) => typeof key === "string" && hexDigest.test(key) && (!index || keys[index - 1] < key),
  );

/** Whether a journaled expected state is well formed; anything else cannot prove a bracket. */
export function isTcgplayerStagedImportExpectedState(value: unknown): value is TcgplayerStagedImportExpectedState {
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const sparse = Object.hasOwn(value, "addedKeys") || Object.hasOwn(value, "addedMembers");
  if (
    !exactKeys(
      value,
      [
        "preRows",
        "members",
        "memberKeys",
        "ids",
        "expectedMembers",
        "priorMembers",
        "others",
        ...(sparse ? ["addedKeys", "addedMembers"] : []),
      ],
      [],
    ) ||
    !Number.isSafeInteger(value.preRows) ||
    Number(value.preRows) < 0 ||
    Number(value.preRows) > tcgplayerStagedImportReadbackLimits.maxRows ||
    !Number.isSafeInteger(value.members) ||
    Number(value.members) < 1 ||
    Number(value.members) > 500 ||
    !sortedDigests(value.memberKeys, Number(value.members))
  )
    return false;
  const added = sparse && Array.isArray(value.addedKeys) ? value.addedKeys.length : 0;
  if (
    (sparse &&
      (added < 1 ||
        !sortedDigests(value.addedKeys, added) ||
        !(value.addedKeys as string[]).every((key) => (value.memberKeys as string[]).includes(key)) ||
        typeof value.addedMembers !== "string" ||
        !hexDigest.test(value.addedMembers))) ||
    // The members that were in Staged are part of the prior read.
    Number(value.members) - added > Number(value.preRows) ||
    // A read with no rows is only a basis when every member was added to Staged.
    (Number(value.preRows) < 1 && added !== Number(value.members))
  )
    return false;
  return (["ids", "expectedMembers", "priorMembers", "others"] as const).every(
    (key) => typeof value[key] === "string" && hexDigest.test(value[key]),
  );
}

/**
 * The verdict of one reconciliation read against the journaled expected state. Only a complete read
 * whose ids, members and non-members all equal the expected post-state is applied. A read that still
 * shows the prior basis is not proof of a rollback: it stays unknown like any other mismatch.
 */
export async function deriveTcgplayerStagedImportReconciliationVerdict(
  input: Readonly<{
    expected: TcgplayerStagedImportExpectedState;
    post: TcgplayerStagedImportReadback;
    authority: TcgplayerStagedImportReadbackAuthority;
  }>,
): Promise<TcgplayerStagedImportReadbackVerdict> {
  const { expected, post } = input;
  const counts = { preRows: expected.preRows, postRows: post.rows.length, members: expected.members };
  const state = complete(post);
  if (state === "missing") return { kind: "outcome-unknown", reason: "missing-completeness-discriminator", counts };
  if (state === "overflow") return { kind: "outcome-unknown", reason: "overflow-readback", counts };
  if (state === "incomplete") return { kind: "outcome-unknown", reason: "incomplete-readback", counts };
  if (
    input.authority.origin !== "worker" ||
    input.authority.method !== "GET" ||
    input.authority.path !== "/Admin/Pricing/DownloadStagedInventoryExportCSV" ||
    input.authority.status !== 200 ||
    !input.authority.contentType.toLowerCase().startsWith("text/csv")
  )
    return { kind: "outcome-unknown", reason: "authority-unavailable", counts };
  if ((await sha256(JSON.stringify(post.rows.map((row) => row.id).sort()))) !== expected.ids)
    return { kind: "outcome-unknown", reason: "id-set-changed", counts };
  const keys = new Set(expected.memberKeys);
  const addedKeys = new Set(expected.addedKeys ?? []);
  const memberRows: (readonly [string, Readonly<Record<string, string>>])[] = [];
  const addedRows: (readonly [string, Readonly<Record<string, string>>])[] = [];
  const otherRows: (readonly [string, Readonly<Record<string, string>>])[] = [];
  for (const row of post.rows) {
    const key = await memberKey(row.id);
    if (addedKeys.has(key)) addedRows.push([row.id, projectAdded(row.sellerColumns)]);
    else (keys.has(key) ? memberRows : otherRows).push([row.id, row.sellerColumns]);
  }
  const observed = await stateDigest(memberRows);
  // An expected state equal to the prior basis proves nothing about whether the upload landed. Rows the upload
  // added to Staged were not there before, so their appearance with the composed change is that proof.
  if (
    memberRows.length + addedRows.length !== expected.members ||
    addedRows.length !== addedKeys.size ||
    (!addedKeys.size && expected.expectedMembers === expected.priorMembers) ||
    observed !== expected.expectedMembers ||
    (addedKeys.size > 0 && (await stateDigest(addedRows)) !== expected.addedMembers)
  )
    return { kind: "outcome-unknown", reason: "member-projection-mismatch", counts };
  if ((await stateDigest(otherRows)) !== expected.others)
    return { kind: "outcome-unknown", reason: "non-member-drift", counts };
  return { kind: "applied", counts };
}
