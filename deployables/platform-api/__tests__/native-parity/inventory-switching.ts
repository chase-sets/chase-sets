import { randomUUID } from "node:crypto";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import { trap, type Caught } from "./collections-failures";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { blocking, waiting } from "./identity-attempts";
import { records, record } from "./inventory-file-reads";
import { items } from "./inventory-fixtures";
import { count, says } from "./inventory-locations";
import { cutOff } from "./inventory-returns";
import { item } from "./inventory-words";

const activate = `${records}/activate`;
const resolve = "/import-batches/account-sku-mappings/resolve-inventory-items";
const switched = {
  runs: ["inventory_switch_runs", "source, as_of"],
  attempts: ["inventory_switch_attempts", "attempt"],
  parts: ["inventory_switch_parts", "digest, part"],
  members: ["inventory_switch_members", "source, part, kind, record_id, revision"],
  facts: ["inventory_switch_revisions", "source, kind, record_id, revision"],
  start: ["inventory_switch_cutover_baselines", "account_id"],
} as const;

const columns = [
  ...["format", "source", "asOf", "part", "parts", "records", "kind", "recordId", "revision", "sellerSku"],
  ...["location", "game", "form", "language", "currency", "quantity", "price", "costStatus", "totalCost", "occurredAt"],
];
type Cells = Readonly<Record<string, string | number>>;
const second = (at: number) => `${new Date(at).toISOString().slice(0, 19)}Z`;
/** When the records say they were made, which is a minute ago. */
const made = second(Date.now() - 60_000);
const stock: Cells = {
  ...{ format: "ledger-v1", source: "shop", asOf: made, part: 1, parts: 1, records: 1 },
  ...{ kind: "stock", recordId: "s-1", revision: 1, sellerSku: "card-1", location: "Main", game: "Magic" },
  ...{ form: "Raw", language: "English", currency: "USD", quantity: 1, price: "2.50" },
};
const receipt: Cells = {
  ...stock,
  kind: "receipt",
  recordId: "r-1",
  price: "",
  costStatus: "unknown",
  occurredAt: made,
};
const order: Cells = { ...receipt, kind: "order", recordId: "o-1", costStatus: "" };
const line = (cells: Cells, names: readonly string[] = columns) => names.map((name) => cells[name] ?? "").join(",");
/** A file of these rows, each of which is of the same part. */
const ledger = (part: Cells, ...rows: readonly Cells[]) =>
  [columns.join(","), ...rows.map((row) => line({ ...row, records: rows.length, ...part }))].join("\r\n");

const exportedColumns = [
  ...["TCGplayer Id", "Product Line", "Set Name", "Product Name", "Title", "Number", "Rarity", "Condition"],
  ...["TCG Market Price", "TCG Direct Low", "TCG Low Price With Shipping", "TCG Low Price", "Total Quantity"],
  ...["Add to Quantity", "TCG Marketplace Price", "Photo URL"],
];
const listed: Cells = {
  ...{ "TCGplayer Id": "503", "Product Line": "Magic", "Set Name": "Alpha", "Product Name": "Card" },
  ...{ Condition: "Near Mint", "Total Quantity": 0, "Add to Quantity": 0, "TCG Marketplace Price": "2.5" },
};
const exported = (...rows: readonly Cells[]) =>
  [exportedColumns.join(","), ...rows.map((row) => line({ ...listed, ...row }, exportedColumns))].join("\n");

type Sent = Readonly<{ caller?: CallerName; attempt?: string; type?: string }>;
const take = (
  { at }: Bench,
  body: string | Buffer,
  { caller = "stranger", attempt = randomUUID(), type = "text/csv" }: Sent = {},
) =>
  at(records, caller, {
    method: "POST",
    body,
    headers: { "content-type": type, "inventory-mutation-attempt": attempt },
  });
const start = ({ at }: Bench, body: unknown, caller: CallerName = "stranger") =>
  at(activate, caller, { method: "POST", body });

/** The seller whose stock is one card, and whose records these are. */
const seller = accounts.stranger;
/** That card. Whatever else other phases gave the seller is sold out here. */
const only = item(items.ofStranger);
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = [seller]) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql, [...values]);
};
async function clear(bench: Bench) {
  for (const [table] of [switched.start, switched.runs, switched.facts])
    await everywhere(bench, `DELETE FROM ${table} WHERE account_id = $1`);
  const others = "UPDATE inventory_items SET total_quantity = 0 WHERE account_id = $1 AND item_id <> $2";
  await everywhere(bench, others, [seller, only]);
}
/** Both sides keep the same of the seller, and this many rows. */
async function stands(
  { compare, databases }: Bench,
  name: string,
  right: Partial<Record<keyof typeof switched, number>>,
) {
  for (const [what, [table, key]] of Object.entries(switched)) {
    const found = await compare.rows(
      `${name}: ${what}`,
      (side) => databases.on(side, "inventory"),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row WHERE account_id = '${seller}' ORDER BY ${key}`,
    );
    const wanted = right[what as keyof typeof switched];
    if (wanted !== undefined) compare.note(`${name}: ${what}`, found === wanted ? null : `${found}, not ${wanted}`);
  }
}

let door: Door = "back";
/** Asked of one door and then of the other. */
const next = () => (door = door === "front" ? "back" : "front");
async function takes(bench: Bench, name: string, text: string | Buffer, accepted: number, sent: Sent = {}) {
  const ask = take(bench, text, sent);
  says(bench, name, await bench.compare.same(name, 200, ask, { door: next() }), `"accepted":${accepted}}`);
  const twice = `${name}, twice`;
  says(bench, twice, await bench.compare.same(twice, 200, ask, { door: next() }), `"accepted":${accepted}}`);
}
async function refuses(bench: Bench, name: string, status: number, ask: Ask, word: string) {
  const told = await bench.compare.same(name, status, ask);
  says(bench, name, told, word);
  bench.compare.note(name, told.native.headers["cache-control"] === "no-store" ? null : "may be stored");
}
const why = (reason: string, more = "") => `"reason":"${reason}"${more}`;

export async function refused(bench: Bench) {
  await clear(bench);
  const whole = ledger({}, stock);
  for (const [name, status, ask, word] of [
    ["a record without a name", 400, take(bench, whole, { attempt: "" }), "invalid-attempt"],
    ["a record of an odd name", 400, take(bench, whole, { attempt: "again" }), "invalid-attempt"],
    ["a record in JSON", 415, take(bench, whole, { type: "application/json" }), "invalid-file"],
    ["a record in capitals", 415, take(bench, whole, { type: "TEXT/CSV" }), "invalid-file"],
    ["a record of a kind with a space", 415, take(bench, whole, { type: "text/csv ; charset=utf-8" }), "invalid-file"],
    ["a file that is too large", 413, take(bench, Buffer.alloc(8 * 1024 * 1024 + 1, "a")), why("file-limit")],
  ] as const satisfies readonly (readonly [string, number, Ask, string])[])
    await refuses(bench, name, status, ask, word);

  const row = (change: Cells) => ledger({}, { ...stock, ...change });
  const dated = second(Date.parse(made) + 1000);
  for (const [name, text, reason, at] of [
    ["nothing", "", "header", 1],
    ["a header alone", columns.join(","), "header", 1],
    ["bytes that are no text", Buffer.from([0x61, 0xff, 0x0a, 0x31]), "header", 1],
    ["quotes that do not close", `${whole}\r\n"`, "header", 1],
    ["a quote inside a cell", whole.replace("Magic", 'Ma"gic'), "header", 1],
    ["a row with a cell too few", whole.slice(0, whole.lastIndexOf(",")), "header", 1],
    ["a column of the same name", whole.replace("sellerSku", "SOURCE"), "header", 1],
    ["a column of another name", whole.replace("sellerSku", "sku"), "export", 2],
    ["more than a mebibyte", `${whole}\r\n${" ".repeat(1_048_576)}`, "ledger-limit", 1],
    ["more than a thousand rows", ledger({}, ...Array.from({ length: 1001 }, () => stock)), "ledger-limit", 1],
    ["the template", row({ source: "example" }), "export", 2],
    ["another format", row({ format: "ledger-v2" }), "export", 2],
    ["a source with a slash", row({ source: "tcgplayer/1" }), "export", 2],
    ["a day that is none", row({ asOf: "2026-02-30T00:00:00Z" }), "export", 2],
    ["a day with a part of a second", row({ asOf: "2026-02-03T00:00:00.5Z" }), "export", 2],
    ["a part past the last one", ledger({ part: 2 }, stock), "export", 2],
    ["more rows than the record has", ledger({ records: 1 }, stock, { ...stock, recordId: "s-2" }), "export", 2],
    [
      "a row of another record",
      `${ledger({ records: 2 }, stock)}\r\n${line({ ...stock, records: 2, source: "b" })}`,
      "export",
      3,
    ],
    ["the same row twice", ledger({}, stock, stock), "duplicate", 3],
    ["a row of no kind", row({ kind: "gift" }), "identity", 2],
    ["a currency in small letters", row({ currency: "usd" }), "identity", 2],
    ["a name with a space", row({ recordId: "s 1" }), "identity", 2],
    ["a revision of zero", row({ revision: 0 }), "identity", 2],
    ["a SKU that begins with a dash", row({ sellerSku: "-1" }), "identity", 2],
    ["a place with a sign", row({ location: "Main #1" }), "identity", 2],
    ["a place of 81 letters", row({ location: "x".repeat(81) }), "identity", 2],
    ["less than nothing", row({ quantity: -1 }), "quantity", 2],
    ["half a card", row({ quantity: "0.5" }), "quantity", 2],
    ["more than can be counted", row({ quantity: "2147483648" }), "quantity", 2],
    ["stock with a day", row({ occurredAt: made }), "date", 2],
    ["an order without a day", ledger({}, { ...order, occurredAt: "" }), "date", 2],
    ["an order of later", ledger({}, { ...order, occurredAt: dated }), "date", 2],
    ["an order with a price", ledger({}, { ...order, price: "1" }), "price", 2],
    ["a price below zero", row({ price: "-1" }), "price", 2],
    ["a price of a part of a cent", row({ price: "1.001" }), "price", 2],
    ["stock with a cost", row({ costStatus: "unknown" }), "cost", 2],
    ["a receipt without a cost", ledger({}, { ...receipt, costStatus: "" }), "cost", 2],
    ["a cost without an amount", ledger({}, { ...receipt, costStatus: "actual" }), "cost", 2],
    [
      "a cost past the largest amount",
      ledger({}, { ...receipt, costStatus: "actual", totalCost: "10000000000" }),
      "cost",
      2,
    ],
    ["an unknown cost with an amount", ledger({}, { ...receipt, totalCost: "1" }), "cost", 2],
    ["an export without a row", exportedColumns.join(","), "portal-empty", 1],
    [
      "an export in another order",
      exported({}).replace("Set Name,Product Name", "Product Name,Set Name"),
      "portal-header",
      1,
    ],
    ["an export with half a store", exported({}).replace("URL", "URL,My Store Price").concat(","), "portal-header", 1],
    ["an export in small letters", exported({}).replace("TCGplayer Id", "tcgplayer id"), "portal-header", 1],
    ["an export without a SKU", exported({ "TCGplayer Id": "" }), "portal-row", 2],
    ["an export with an odd SKU", exported({ "TCGplayer Id": "0503" }), "portal-row", 2],
    ["an export of less than nothing", exported({ "Total Quantity": -1 }), "portal-row", 2],
    ["an export of too many", exported({ "Total Quantity": 1_000_001 }), "portal-row", 2],
    ["an export without a change", exported({ "Add to Quantity": "" }), "portal-row", 2],
    ["an export of a long name", exported({ "Product Name": "x".repeat(257) }), "portal-row", 2],
    ["an export at a price in words", exported({ "TCG Marketplace Price": "$1" }), "price", 2],
    ["an export at a part of a cent", exported({ "TCG Marketplace Price": "1.001" }), "price", 2],
    ["an export of one card twice", exported({}, {}), "duplicate", 3],
    [
      "an export of one card of its own twice",
      exported({ "TCGplayer Id": "C-1" }, { "TCGplayer Id": "C-1" }),
      "duplicate",
      3,
    ],
  ] as const satisfies readonly (readonly [string, string | Buffer, string, number])[])
    await refuses(bench, name, 400, take(bench, text), `"row":${at},"reason":"${reason}"`);
  await stands(bench, "what was no record", { runs: 0, facts: 0 });

  for (const [name, body] of [
    ["the start in no JSON", "{"],
    ["the start in no body", ""],
    ["the start in a list", []],
    ["the start without a record", { oldWriterStopped: true }],
    ["the start by a number", { runId: 1, oldWriterStopped: true }],
    ["the start without a word", { runId: "x" }],
    ["the start by a word", { runId: "x", oldWriterStopped: "true" }],
  ] as const)
    await refuses(bench, name, 400, start(bench, body), "invalid-cutover");
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "inventory.manage", [
    ["POST", records, 400],
    ["POST", activate, 400],
    ["POST", resolve, 200],
  ]);
}

export async function taken(bench: Bench) {
  const { compare } = bench;
  await clear(bench);
  // What a file may look like, and what it may say.
  const names = [...columns].reverse();
  const turned = [names.join(","), line({ ...stock, source: "turned" }, names)].join("\n");
  await takes(bench, "a record in another order", turned, 1);
  const quoted = line({ ...stock, source: "quoted", game: "Magic (old)" })
    .split(",")
    .map((cell) => `" ${cell} "`)
    .join(",");
  await takes(bench, "a record in quotes", `\uFEFF\r\n${columns.join(",")}\r,,\r\n${quoted}\r\n\r\n`, 1);
  await takes(
    bench,
    "a record of every kind",
    ledger(
      { source: "kinds" },
      { ...stock, quantity: 0, price: "" },
      {
        ...stock,
        recordId: "s:2",
        quantity: 2_147_483_647,
        price: "02.5",
        location: "棚 2/3 (é)",
        game: "Pokémon & Co.",
      },
      { ...stock, recordId: "s_3", price: "0", sellerSku: "x".repeat(80), revision: 2_147_483_647, language: "日本語" },
      receipt,
      { ...receipt, recordId: "r-2", costStatus: "actual", totalCost: "-1.5" },
      { ...receipt, recordId: "r-3", costStatus: "estimated", totalCost: "9999999999.99", kind: "pending" },
      { ...order, occurredAt: "1000-01-01T00:00:00Z" },
      { ...order, kind: "pending", costStatus: "unknown" },
    ),
    8,
  );
  const words = 'Glurak: “1” 🐉 <b> \\ ""x""';
  await takes(
    bench,
    "an export",
    exported(
      { "Total Quantity": 3, "Add to Quantity": "-1", "Product Name": `"${words}"` },
      { "TCGplayer Id": "C-12", "Total Quantity": "x" },
      { "TCGplayer Id": "777", "TCG Marketplace Price": "", Condition: "" },
      { "TCGplayer Id": "778", "TCG Marketplace Price": "0.10000" },
    ),
    3,
  );
  const ofStore = [
    `${exportedColumns.join(",")},My Store Reserve Quantity,My Store Price`,
    `${line(listed, exportedColumns)},1,2`,
  ].join("\n");
  await takes(bench, "an export of a store", ofStore, 1);
  await takes(bench, "an export of cards of one's own", exported({ "TCGplayer Id": "C-1" }), 0);
  await stands(bench, "what files say", { runs: 6, parts: 6, facts: 14 });
  await compare.same("the last record of six", 200, bench.at(records, "stranger"));

  // A record in parts, in order and each once.
  await clear(bench);
  const of = (part: number, change: Cells = {}, ...rows: readonly Cells[]) =>
    ledger({ source: "parts", parts: 3, records: 4, part, ...change }, ...rows);
  const card = (n: number, change: Cells = {}): Cells => ({ ...stock, recordId: `s-${n}`, ...change });
  const conflicts = async (name: string, text: string, word: string, attempt?: string) => {
    const ask = take(bench, text, { attempt });
    await refuses(bench, name, 409, ask, "ledger-conflict");
    says(bench, name, await compare.same(`${name}, at the other door`, 409, ask, { door: "back" }), word);
  };
  await conflicts("a part before the first", of(2, {}, card(3)), why("out-of-order", ',"part":1'));
  const first = randomUUID();
  await takes(bench, "the first part", of(1, {}, card(1), card(2)), 2, { attempt: first });
  await takes(bench, "the first part by another name", of(1, {}, card(1), card(2)), 2);
  await conflicts("another part by the same name", of(2, {}, card(3)), why("attempt", ',"part":2'), first);
  await conflicts("another first part", of(1, {}, card(1)), why("part-conflict", ',"part":1'));
  await conflicts("a part of another length", of(2, { records: 5 }, card(3)), why("export-conflict"));
  await conflicts("a part of more parts", of(2, { parts: 4 }, card(3)), why("export-conflict"));
  await conflicts("a part too far", of(3, {}, card(4)), why("out-of-order", ',"part":2'));
  await conflicts("a part that leaves none", of(2, {}, card(3), card(4)), why("counts", ',"part":2'));
  await conflicts(
    "a part that says a row anew",
    of(2, {}, card(1, { quantity: 9 })),
    why("changed", ',"part":2,"records":["s-1"]'),
  );
  await conflicts("a part with a row of before", of(2, {}, card(1)), why("duplicate", ',"part":2,"records":["s-1"]'));
  await stands(bench, "one part of three", { runs: 1, attempts: 2, parts: 1, members: 2, facts: 2 });
  const { typescript, native } = await compare.same("one part of three, read", 200, bench.at(records, "stranger"));
  compare.note(
    "both have one run",
    typescript.text.includes('"partial"') && native.text.includes('"partial"') ? null : "no",
  );
  await takes(bench, "the second part", of(2, {}, card(3)), 1);
  await conflicts("a last part that is too long", of(3, {}, card(4), card(5)), why("counts", ',"part":3'));
  await takes(bench, "the last part", of(3, {}, card(4, { revision: 2 })), 1);
  await stands(bench, "all three parts", { runs: 1, parts: 3, members: 4, facts: 4 });
  // The same rows in a later record are kept once.
  const later = second(Date.parse(made) + 5000);
  const again = { source: "parts", asOf: later };
  await takes(bench, "a later record", ledger(again, card(1), card(4, { revision: 2 }), card(5)), 3);
  await conflicts(
    "a later record that says old rows anew",
    ledger(
      { source: "parts", asOf: second(Date.parse(made) + 6000) },
      ...[1, 2, 3, 5].map((n) => card(n, { price: "9" })),
    ),
    why("changed", ',"part":1,"records":["s-1","s-2","s-3","s-5"]'),
  );
  await stands(bench, "a later record", { runs: 2, members: 7, facts: 5 });

  // Eight are kept. One that is completed makes room for the next, but not the only one for a part.
  await clear(bench);
  const nth = (n: number, part: number, parts: number) =>
    ledger({ source: `run-${n}`, part, parts, records: parts }, card(part));
  for (let n = 1; n <= 8; n += 1) await takes(bench, `record ${n} of eight`, nth(n, 1, 2), 1);
  await conflicts("a ninth record", nth(9, 1, 1), why("run-limit"));
  await takes(bench, "the end of the first", nth(1, 2, 2), 1);
  await conflicts("a ninth record in parts", nth(9, 1, 2), why("run-limit"));
  await takes(bench, "a ninth record at once", nth(9, 1, 1), 1);
  await takes(bench, "a tenth record at once", nth(10, 1, 1), 1);
  await stands(bench, "eight records", { runs: 8, facts: 11 });
}

const lastRun =
  "SELECT run_id AS id FROM inventory_switch_runs WHERE account_id = $1 AND source LIKE $2 ORDER BY as_of DESC";
const runOf = async ({ databases }: Bench, side: Side, source: string) => {
  const { rows } = await databases.on(side, "inventory").query<{ id: string }>(lastRun, [seller, source]);
  return rows[0]?.id ?? "none";
};
/** The start from the last record of a source, on each side by its own id. */
async function starting(bench: Bench, source: string, more: Readonly<Record<string, unknown>> = {}) {
  const ids = { typescript: await runOf(bench, "typescript", source), native: await runOf(bench, "native", source) };
  return (side: Side) => start(bench, { runId: ids[side], oldWriterStopped: true, ...more });
}

export async function begun(bench: Bench) {
  const { compare } = bench;
  await clear(bench);
  const cannot = async (name: string, ask: Ask | ((side: Side) => Ask), reason: string) => {
    for (const at of ["front", "back"] as const) {
      const told = await compare.same(`${name}, at the ${at}`, 409, ask, { door: at });
      says(bench, name, told, `"code":"cutover-refused","reason":"${reason}","drift":[`);
    }
  };
  const begins = async (name: string, ask: (side: Side) => Ask) => {
    const told = await compare.same(name, 200, ask, { door: next() });
    says(bench, name, told, '"status":"awaiting-shadow"');
    const again = await compare.same(`${name}, twice`, 200, ask, { door: next() });
    compare.note(`${name}, twice`, again.native.text === told.native.text ? null : "is another");
  };
  await cannot("a start from nothing", start(bench, { runId: "", oldWriterStopped: true }), "run-required");
  await cannot(
    "a start beside another",
    start(bench, { runId: "x", oldWriterStopped: false }),
    "old-writer-not-stopped",
  );
  await cannot(
    "a start from no record",
    start(bench, { runId: randomUUID(), oldWriterStopped: true }),
    "run-incomplete",
  );
  // The TypeScript asks the database for a record of this name, which is none.
  const odd = start(bench, { runId: "x", oldWriterStopped: true });
  const told = await compare.alone("a start from an odd record", "native", odd, "front", 409);
  compare.note("a start from an odd record", told.text.includes("run-incomplete") ? null : told.text);

  const only = (source: string, change: Cells = {}, part: Cells = {}) =>
    ledger({ source, ...part }, { ...stock, ...change });
  await takes(bench, "half a record", only("half", {}, { parts: 2, records: 2 }), 1);
  await cannot("a start from half a record", await starting(bench, "half"), "run-incomplete");
  await takes(bench, "a record without stock", ledger({ source: "orders" }, order), 1);
  await cannot("a start without stock", await starting(bench, "orders"), "no-baseline");
  await takes(
    bench,
    "a record that differs",
    ledger({ source: "differs" }, { ...stock, quantity: 5 }, { ...stock, recordId: "s-2", sellerSku: "gone" }),
    2,
  );
  await cannot("a start with other stock", await starting(bench, "differs"), "stock-differences");
  await takes(bench, "an old record", only("old", {}, { asOf: second(Date.now() - 25 * 3_600_000) }), 1);
  await cannot("a start from an old record", await starting(bench, "old"), "run-stale");
  await takes(bench, "a record that agrees", only("agrees"), 1);
  await takes(bench, "a record after it", ledger({ source: "after" }, stock, receipt, order), 3);
  await cannot("a start from the one before", await starting(bench, "agrees"), "run-stale");
  await cannot(
    "a start by a day that is none",
    await starting(bench, "after", { stoppedAt: "soon" }),
    "old-writer-not-stopped",
  );
  const capitals = await starting(bench, "after");
  await cannot(
    "a start by a record in capitals",
    (side) => {
      const ask = capitals(side);
      const { runId } = ask.body as Readonly<{ runId: string }>;
      return { ...ask, body: { runId: runId.toUpperCase(), oldWriterStopped: true } };
    },
    "run-incomplete",
  );
  await stands(bench, "no start yet", { runs: 6, start: 0 });

  await begins("a start", await starting(bench, "after", { stoppedAt: "2026-12-20T10:00:00.5+01:00" }));
  await stands(bench, "a start", { start: 1 });
  await compare.same("a record after its start", 200, bench.at(records, "stranger"));
  await takes(bench, "an export that agrees", exported({}), 1);
  await everywhere(
    bench,
    "UPDATE inventory_switch_cutover_baselines SET drift = '[{\"sku\": \"1\"}]', shadow_batch_id = 'b' WHERE account_id = $1",
  );
  await begins("a start from an export", await starting(bench, "tcgplayer/%", { stoppedAt: null }));
  await stands(bench, "a start from an export", { start: 1 });
  await everywhere(bench, "UPDATE inventory_switch_cutover_baselines SET status = 'active' WHERE account_id = $1");
  const same = await compare.same("a start that is over", 200, await starting(bench, "tcgplayer/%"));
  says(bench, "a start that is over", same, '"status":"active"');
  await cannot("another start after one that is over", await starting(bench, "after"), "baseline-exists");
}

export async function resolved(bench: Bench) {
  const { compare, at } = bench;
  const ask = (body: unknown, caller: CallerName = "owner") => at(resolve, caller, { method: "POST", body });
  type Told = Readonly<{ items: readonly Readonly<{ status: string }>[]; total: number; count: number }>;
  for (const [name, body, right] of [
    [
      "SKUs of every kind",
      {
        sellerSkus: [
          " CARD-1 ",
          "card-1-TÓO",
          "card-2",
          "card-5",
          "card-4",
          "gone",
          "",
          null,
          1,
          true,
          [["card-1"]],
          {},
          "card-1",
        ],
      },
      [
        "mapped",
        "mapped",
        null,
        "unmapped-item",
        "ambiguous",
        ...Array.from({ length: 5 }, () => "missing"),
        "mapped",
        "missing",
        "mapped",
      ],
    ],
    ["no SKUs", { sellerSkus: [] }, []],
    ["SKUs that are no list", { sellerSkus: "card-1" }, []],
    ["SKUs in no JSON", "{", []],
    ["SKUs in no body", "", []],
    ["SKUs in a list", ["card-1"], []],
  ] as const satisfies readonly (readonly [string, unknown, readonly (string | null)[]])[])
    for (const door of ["front", "back"] as const) {
      const { native } = await compare.same(`${name}, at the ${door}`, 200, ask(body), { door });
      const { items, total, count } = native.json<Told>();
      const is = items.map(({ status }) => status);
      const isRight = is.length === right.length && right.every((one, n) => one === null || one === is[n]);
      compare.note(name, isRight && total === is.length && count === is.length ? null : `is ${is.join()}`);
    }
  await compare.same("the SKUs of another", 200, ask({ sellerSkus: ["card-1", "card-2"] }, "stranger"));
  // The database has no word with a zero in it.
  for (const body of ["null", { sellerSkus: ["card\0"] }])
    await compare.alone("SKUs nobody can look up", "native", ask(body), "front", 200);
}

export async function heldUp(bench: Bench) {
  const { compare } = bench;
  await clear(bench);
  const first = ledger({ source: "waits", parts: 2, records: 2 }, stock);
  await takes(bench, "a part before the waits", first, 1);
  const second = ledger(
    { source: "waits", parts: 2, records: 2, part: 2 },
    { ...stock, recordId: "s-2", sellerSku: "gone", quantity: 0 },
  );
  const of = (sql: string, value: string) => (client: PgPoolClient) => client.query(sql, [value]);
  const lock = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
  const wait = async (
    name: string,
    ask: Ask | ((side: Side) => Ask),
    hold: (client: PgPoolClient) => Promise<unknown>,
  ) =>
    blocking(
      bench,
      hold,
      async (free) => {
        const told = compare.same(name, 200, ask);
        await waiting(bench, "inventory");
        await free();
        await told;
      },
      "inventory",
    );
  await wait("a part while another is taken", take(bench, second), of(lock, `inventory-switch/${seller}`));
  const touch = "UPDATE inventory_switch_runs SET touched_at = touched_at WHERE account_id = $1";
  await wait("a part while its record is held", take(bench, first), of(touch, seller));
  await wait(
    "a start while another is made",
    await starting(bench, "waits"),
    of(lock, `inventory-switch-cutover/${seller}`),
  );
  await stands(bench, "what was held up", { runs: 1, parts: 2, start: 1 });
}

/** The host dies before or while something is committed, and it is asked for again. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  await clear(bench);
  const inserted = (table: string): Caught => ({ table, on: `BEFORE INSERT ON ${table}`, when: "true" });
  const committed = (table: string): Caught => ({
    table,
    kind: "CONSTRAINT",
    on: `AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED`,
    when: "true",
  });
  const parts = "inventory_switch_parts";
  const starts = "inventory_switch_cutover_baselines";
  const part = (n: number) => {
    const rows = { ...stock, recordId: `s-${n}`, ...(n === 2 ? { sellerSku: "gone", quantity: 0 } : {}) };
    const ask = take(bench, ledger({ source: "dies", parts: 2, records: 2, part: n }, rows));
    return async () => () => ask;
  };
  const begin = () => starting(bench, "dies");
  for (const [name, make, write, isStored] of [
    ["a part cut off", part(1), inserted("inventory_switch_members"), false],
    ["a part cut off at its commit", part(2), committed(parts), true],
    ["a start cut off", begin, inserted(starts), false],
    ["a start cut off at its commit", begin, committed(starts), true],
  ] as const satisfies readonly (readonly [string, () => Promise<(side: Side) => Ask>, Caught, boolean])[]) {
    if (name.startsWith("a start")) await everywhere(bench, `DELETE FROM ${starts} WHERE account_id = $1`);
    const ask = await make();
    const native = databases.on("native", "inventory");
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    await compare.alone(`${name}, on the other side`, "typescript", ask("typescript"), "front", isStored ? 200 : 500);
    await cutOff(bench, name, ask("native"));
    for (const drop of undo) await drop();
    await bench.restart();
    await compare.same(`${name}, asked for again`, 200, ask);
    await stands(bench, name, {});
  }
  await stands(bench, "what was cut off", { runs: 1, attempts: 2, parts: 2, members: 2, start: 1 });
}

/** As many rows as a file may have. */
export async function large(bench: Bench) {
  const { compare } = bench;
  await clear(bench);
  const rows = (length: number) =>
    exported(
      ...Array.from({ length }, (_, n) => ({
        ...{ "TCGplayer Id": n + 10_000, "Product Name": `Card ${n}` },
        ...{ "Total Quantity": Number(n % 10 === 0) },
      })),
    );
  await refuses(bench, "a row too many", 400, take(bench, rows(50_001)), why("file-limit"));
  const started = Date.now();
  await compare.same("a full file", 200, take(bench, rows(50_000)));
  const took = Date.now() - started;
  compare.note("a full file", took < 25_000 ? null : `took ${took} ms`);
  // Read at once, before the database has any figures of so many new rows.
  const asked = Date.now();
  await compare.same("a full file, read at once", 200, bench.at(records, "stranger"));
  const waited = Date.now() - asked;
  compare.note("a full file, read at once", waited < 25_000 ? null : `took ${waited} ms`);
  await everywhere(bench, "ANALYZE inventory_switch_members, inventory_switch_revisions", []);
  const compared = await compare.same("a full file, compared", 200, bench.at(records, "stranger"));
  says(bench, "a full file, compared", compared, '"differenceCount":');
  for (const offset of [2_500, 4_990, 50_000]) {
    const page = `${records}?offset=${offset}&groupOffset=1`;
    await compare.same(`a full file, from difference ${offset}`, 200, bench.at(page, "stranger"));
  }
  await compare.same("a start from a full file", 409, await starting(bench, "tcgplayer/%"));

  // The digest of a start is taken of every row. The stock is in the last part.
  await clear(bench);
  const [parts, each] = [12, 1_000];
  for (let part = 1; part <= parts; part += 1) {
    const orders = Array.from({ length: each }, (_, n) => ({ ...order, recordId: `O-${part}-${n}` }));
    const rows = part === parts ? [stock, ...orders.slice(1)] : orders;
    const text = ledger({ source: "long", part, parts, records: parts * each }, ...rows);
    await compare.same(`part ${part} of a long record`, 200, take(bench, text));
  }
  const read = await compare.same("a long record", 200, bench.at(records, "stranger"));
  says(bench, "a long record", read, '"status":"matched"');
  const begun = await compare.same("a start from a long record", 200, await starting(bench, "long"));
  says(bench, "a start from a long record", begun, '"status":"awaiting-shadow"');
  await stands(bench, "a start from a long record", { runs: 1, members: parts * each, start: 1 });
  await clear(bench);
}

const crowd = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await clear(bench);
  const { compare } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const many = (ask: (n: number) => Ask) => Array.from({ length: crowd }, (_, n) => ask(n));
  const won = async (name: string, asks: readonly Ask[]) => {
    const answers = await atOnce(bench, name, [200, 409], asks);
    return answers.filter(({ status }) => status === 200);
  };
  const kept = (table: string) => count(bench, `${table} WHERE account_id = '${seller}'`);

  const file = ledger({ source: "races" }, stock);
  const attempt = randomUUID();
  const same = await won(
    "one part many times",
    many((n) => take(bench, file, n % 3 ? { attempt } : {})),
  );
  must("one part many times", same.length, crowd);
  must("its receipts", new Set(same.map(({ text }) => text)).size, 1);
  must("its records", await kept("inventory_switch_runs"), 1);
  must("its rows", await kept("inventory_switch_members"), 1);

  const parts = many((n) =>
    take(bench, ledger({ source: "many", parts: 2, records: 2 }, { ...stock, recordId: `m-${n}` })),
  );
  must("many first parts", (await won("many first parts", parts)).length, 1);

  const at = second(Date.parse(made) + 7000);
  await compare.alone(
    "the last record",
    "native",
    take(bench, ledger({ source: "races", asOf: at }, stock)),
    "front",
    200,
  );
  const runId = await runOf(bench, "native", "races");
  const starts = await won(
    "many starts",
    many(() => start(bench, { runId, oldWriterStopped: true })),
  );
  must("many starts", starts.length, crowd);
  must("their answers", new Set(starts.map(({ text }) => text)).size, 1);
  await compare.alone("the start, after all", "native", bench.at(record(1), "owner"), "front");
}
