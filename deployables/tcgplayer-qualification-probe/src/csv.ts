import { readFile, writeFile } from "node:fs/promises";

export type CsvRow = Readonly<Record<string, string>>;
export type CsvTable = Readonly<{ header: readonly string[]; rows: readonly CsvRow[] }>;
const required = ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"] as const;
function parseLine(line: string): string[] {
  const cells = [];
  let cell = "",
    quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === '"' && quoted && line[index + 1] === '"') {
      cell += '"';
      index += 1;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (character === "," && !quoted) {
      cells.push(cell);
      cell = "";
      continue;
    }
    cell += character;
  }
  if (quoted) throw new Error("csv-unclosed-quote");
  cells.push(cell);
  return cells;
}
function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}
export async function readCsv(file: string): Promise<CsvTable> {
  const text = await readFile(file, "utf8");
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line, index, all) => line !== "" || index !== all.length - 1);
  if (!lines.length) throw new Error("csv-empty");
  const header = parseLine(lines[0]);
  if (!header.length || new Set(header).size !== header.length) throw new Error("csv-header");
  for (const column of required) if (!header.includes(column)) throw new Error(`csv-column-${column}`);
  const rows = lines.slice(1).map((line) => {
    const cells = parseLine(line);
    if (cells.length !== header.length) throw new Error("csv-width");
    return Object.freeze(Object.fromEntries(header.map((column, index) => [column, cells[index]])));
  });
  return Object.freeze({ header: Object.freeze(header), rows: Object.freeze(rows) });
}
export async function writeCsv(file: string, table: CsvTable): Promise<void> {
  await writeFile(
    file,
    `${[table.header.map(csvCell).join(","), ...table.rows.map((row) => table.header.map((column) => csvCell(row[column] ?? "")).join(","))].join("\r\n")}\r\n`,
    "utf8",
  );
}
export function strictPrice(value: string): number {
  if (!/^\d+(?:\.\d{1,4})?$/.test(value)) throw new Error("price-invalid");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > 2 && /[^0]/.test(fraction.slice(2))) throw new Error("price-sub-cent");
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0").slice(0, 2));
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error("price-invalid");
  return minor;
}
export function strictUploadPrice(minor: number): string {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error("price-invalid");
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}
export function eligibleRows(table: CsvTable): readonly CsvRow[] {
  return table.rows.filter((row) => {
    if (
      !/^\d+$/.test(row["TCGplayer Id"] ?? "") ||
      !/^\d+$/.test(row["Total Quantity"] ?? "") ||
      Number(row["Total Quantity"]) < 2
    )
      return false;
    try {
      strictPrice(row["TCG Marketplace Price"] ?? "");
      return true;
    } catch {
      return false;
    }
  });
}
export function preferredOrFirstTwo(table: CsvTable): readonly CsvRow[] {
  const eligible = eligibleRows(table);
  const preferred = ["8527463", "8527473"]
    .map((id) => eligible.find((row) => row["TCGplayer Id"] === id))
    .filter((row): row is CsvRow => row !== undefined);
  return preferred.length === 2 ? preferred : eligible.slice(0, 2);
}
