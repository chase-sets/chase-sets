import {
  missingCertificateMessage,
  repeatedStockMessage,
  severalEntriesMessage,
  stockAlreadySetMessage,
  uncertainCardsMessage,
} from "./stock-refusals";

/** One of the seller's inventory items for the item, printing and location a row names. */
export type StockEntry = Readonly<{
  item_id: string;
  total_quantity: number;
  held_quantity: number;
}>;

/** A Replace row that is accepted or already imported. */
export type ReplaceStockRow = Readonly<{
  row_id: string;
  row_number: number;
  imported: boolean;
  quantity: number;
  /** Whether the file gave this row a grader and certificate number, so it is one card and no other row's. */
  one_card: boolean;
  /** The inventory item this row creates when it needs one of its own. */
  own_item_id: string;
}>;

export type ReplaceStockPlan =
  | Readonly<{ kind: "refuse"; message: string }>
  /** Nothing to compare with: the row's quantity becomes an entry of its own. */
  | Readonly<{ kind: "create" }>
  /** Stock already matches. A draft listing starts on this entry. */
  | Readonly<{ kind: "keep"; entry: StockEntry | null }>
  /**
   * Every one of these entries gets the row's quantity; there are several only when it is 0. The first of
   * `rows` to be imported does it for all of them.
   */
  | Readonly<{ kind: "set"; entries: readonly StockEntry[]; rows: readonly string[] }>;

const sum = (quantities: readonly number[]) => quantities.reduce((total, quantity) => total + quantity, 0);

/** The entry each row's draft starts on: one holding exactly its quantity, otherwise the fullest. */
function keptEntries(rows: readonly ReplaceStockRow[], entries: readonly StockEntry[]) {
  const free = [...entries];
  const fullest = entries.reduce<StockEntry | null>(
    (best, entry) => (best && best.total_quantity >= entry.total_quantity ? best : entry),
    null,
  );
  return rows.map((row) => {
    const match = free.findIndex((entry) => entry.total_quantity === row.quantity);
    return match < 0 ? fullest : free.splice(match, 1)[0]!;
  });
}

/**
 * Decides together what the Replace rows for one item, printing and location do to the seller's stock of it.
 * That stock can be several entries, as every graded card is its own, so the rows are compared with all of them
 * together: nothing kept from a file says which entry a row means.
 */
export function planReplaceStock(
  fileRows: readonly ReplaceStockRow[],
  stock: readonly StockEntry[],
): ReadonlyMap<string, ReplaceStockPlan> {
  const plans = new Map<string, ReplaceStockPlan>();
  let rows = [...fileRows].sort((left, right) => left.row_number - right.row_number);
  let entries = [...stock];

  // A card this file already gave an entry of its own, before the import stopped and went on.
  for (const row of rows) {
    const own = row.one_card && entries.find((entry) => entry.item_id === row.own_item_id);
    if (!own) continue;
    plans.set(row.row_id, { kind: "set", entries: [own], rows: [row.row_id] });
    entries = entries.filter((entry) => entry !== own);
  }
  rows = rows.filter((row) => !plans.has(row.row_id));
  if (rows.length === 0) return plans;

  const cards = rows.filter((row) => row.one_card).length;
  const wanted = sum(rows.map((row) => row.quantity));
  const total = sum(entries.map((entry) => entry.total_quantity));
  const rowNumbers = rows.map((row) => row.row_number);
  const set: ReplaceStockPlan = { kind: "set", entries, rows: rows.map((row) => row.row_id) };
  const planAll = (plan: ReplaceStockPlan) => {
    for (const row of rows) plans.set(row.row_id, plan);
    return plans;
  };

  if (wanted === total) {
    const kept = keptEntries(rows, entries);
    rows.forEach((row, index) => plans.set(row.row_id, { kind: "keep", entry: kept[index]! }));
    return plans;
  }
  // A row that names one card can't clear entries that hold more cards than the file names.
  const clearsUnnamedCards = cards === rows.length && total > rows.length;
  if (wanted === 0 && !(entries.length > 1 && clearsUnnamedCards)) return planAll(set);
  if (entries.length > 1) return planAll({ kind: "refuse", message: severalEntriesMessage });
  if (rows.length === 1) return planAll(entries.length === 1 ? set : { kind: "create" });
  if (cards > 0) {
    if (entries.length === 1) return planAll({ kind: "refuse", message: uncertainCardsMessage(rowNumbers) });
    return planAll(
      cards === rows.length ? { kind: "create" } : { kind: "refuse", message: missingCertificateMessage(rowNumbers) },
    );
  }
  const imported = rows.filter((row) => row.imported).map((row) => row.row_number);
  return planAll({
    kind: "refuse",
    message: imported.length > 0 ? stockAlreadySetMessage(imported) : repeatedStockMessage(rowNumbers),
  });
}
