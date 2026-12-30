import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import { skus } from "./channels-orders";
import { history } from "./channels-reads";
import { failsAlike, number, words } from "./channels-words";
import { context, count, doors, everywhere } from "./channels-writes";
import type { Ask, Door } from "./compare";
import type { Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import * as feedback from "./platform-operations-feedback";

const gross = "Gross Item Proceeds USD";
const unit = "Unit Price USD";
const required = ["Order Number", "Order Time", "Status", "SKU ID", "Quantity"];
const row = { "Order Time": "2026-07-01 10:00:00Z", Status: "Shipped", "SKU ID": skus.exported, Quantity: "1" };
type Told = Readonly<Record<string, string>>;

const quoted = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
/** A file of these rows. Each names the columns it has besides the ones every file has. */
const file = (rows: readonly Told[], end = "\n") => {
  const said = [...new Set(rows.flatMap((told) => Object.keys(told)))].filter((name) => !required.includes(name));
  const names = [...required, ...(said.includes(unit) || said.includes(gross) ? [] : [gross]), ...said];
  const lines = rows.map((told) => names.map((name) => ({ ...row, [gross]: "4.01", ...told })[name] ?? ""));
  return [names, ...lines].map((line) => line.map(quoted).join(",")).join(end);
};
const one = (name: string, change: Told = {}) => file([{ "Order Number": name, ...change }]);

let named = 0;
const attempt = () => `00000000-0000-4000-8000-${String((named += 1)).padStart(12, "0")}`;
type Sent = Readonly<{ caller?: CallerName; as?: string | null; kind?: string }>;
const upload = ({ at }: Bench, body: string | Buffer, { caller = "owner", as = attempt(), kind }: Sent = {}): Ask =>
  at(history, caller, {
    method: "POST",
    body,
    headers: { "content-type": kind ?? "text/csv", ...(as === null ? {} : { "idempotency-key": as }) },
  });

const tables = [
  ["channel_order_history", "account_id, order_number"],
  ["channel_order_history_revisions", "account_id, order_number, revision"],
  ["channel_order_history_files", "account_id, attempt"],
  ["channel_tcgplayer_seller_binding_accounts", "account_id"],
] as const;
async function alike({ compare, databases }: Bench, when: string) {
  for (const [table, key] of tables)
    await compare.rows(
      `${table}, ${when}`,
      (side: Side) => databases.on(side, context),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`,
    );
}
const files = (bench: Bench) => count(bench, "SELECT count(*) FROM channel_order_history_files");

/** How many orders of the file are new, and how many are not. */
async function taken(bench: Bench, name: string, ask: Ask, right: readonly [number, number], door: Door = "front") {
  const { native } = await bench.compare.same(`${name}, ${door}`, 200, ask, { door });
  const told = () => {
    const { inserted, unchanged } = native.json<Readonly<{ inserted: number; unchanged: number }>>();
    return [inserted, unchanged];
  };
  expected(bench, name, native, told, right);
}

/** The TypeScript API fails at a file that is too large, and the native host refuses it. */
async function tooMuch({ compare }: Bench, name: string, ask: Ask) {
  await compare.alone(name, "typescript", ask, "front", 500);
  const { text } = await compare.alone(name, "native", ask, "front", 413);
  compare.note(name, text.includes("payload_too_large") ? null : "is refused as something else");
}

/** Files that are taken, whoever sends them again. */
export async function uploads(bench: Bench) {
  const { compare } = bench;
  const known = number(1);
  const sold = number(7);
  for (const [name, text, right] of [
    ["one order", one("H-1"), [1, 0]],
    ["an order that is known", one(known), [0, 1]],
    ["an order that was sold here", one(sold), [0, 1]],
    ["some that are new", file(["H-2", known, "H-3", sold].map((of) => ({ "Order Number": of }))), [2, 2]],
    [
      "lines that end in every way",
      `${file([{ "Order Number": "H-4" }, { "Order Number": "H-5" }], "\r\n")}\r`,
      [2, 0],
    ],
    ["a mark at its start", `\ufeff${one("H-6")}`, [1, 0]],
    ["two marks at its start", `\ufeff\ufeff${one("H-7")}`, [1, 0]],
    ["prices", one("H-8", { [unit]: "3.5", Quantity: "0007" }), [1, 0]],
    ["cents that do not divide", one("H-9", { [gross]: "10.00", Quantity: "3" }), [1, 0]],
    ["less than a cent each", one("H-10", { [gross]: "0.02", Quantity: "1000000" }), [1, 0]],
    ["the most money", one("H-11", { [gross]: "9999999999.99" }), [1, 0]],
    [
      "what it may say besides",
      one("H-12", {
        "SKU ID": "",
        "Product ID": "12345678901234567890",
        "Product Name": `${words}\r\n"\0"`,
        "Order Channel": "a,b",
        "Order Fulfillment": " ",
        "Summary Order Time": "never",
        "Refund Status": "?",
        Currency: "USD",
      }),
      [1, 0],
    ],
    [
      "refunds",
      file(
        [
          { "Refund Amount USD": "-1.5", "Refund Type": "Partial" },
          { "Refund Amount USD": "-1.5", "Refund Type": "Partial" },
          { "Refund Amount USD": "1.50", "Refund Type": "Partial" },
          { "Refund Amount USD": "1.5", "Refund Origin": "Seller" },
          { "Refund Amount USD": "", Quantity: "2" },
        ].map((told) => ({ "Order Number": "H-13", ...told }) as Told),
      ),
      [1, 0],
    ],
    [
      "every state",
      file(
        [
          "Cancelled",
          "canceled",
          "SHIPPED",
          "Shipped - In Transit",
          "delivered",
          "Shipped - Delivered",
          "Completed",
          "Completed - Paid",
          " Ready to Ship ",
          "Processing",
        ].map((Status, n) => ({ "Order Number": `S-${n}`, Status })),
      ),
      [10, 0],
    ],
    [
      "every form of a time",
      file(
        [
          "2026-07-01T10:00:00Z",
          "2026-07-01T24:00:00+02:00",
          "2024-02-29 10:00:00.123456789-11:30",
          "0001-02-28T10:00:00Z",
          "9999-12-31T23:59:59Z",
        ].map((at, n) => ({ "Order Number": `T-${n}`, "Order Time": at })),
      ),
      [5, 0],
    ],
    ["as many as it may", file(Array.from({ length: 100 }, (_, n) => ({ "Order Number": `M:${n}` }))), [100, 0]],
    [
      "as many lines as it may",
      file(Array.from({ length: 500 }, (_, n) => ({ "Order Number": `L._-${n % 5}`, [gross]: "1.00" }))),
      [5, 0],
    ],
  ] as const) {
    const as = attempt();
    await taken(bench, name, upload(bench, text, { as }), right);
    // The same name gets the same answer, and another finds that nothing is new.
    await taken(bench, `${name}, again`, upload(bench, text, { as: as.toUpperCase() }), right, "back");
    const all = right[0] + right[1];
    for (const door of doors) await taken(bench, `${name}, once more`, upload(bench, text), [0, all], door);
    await compare.same(`${name}, for another file`, 409, upload(bench, one("H-other"), { as }));
    await alike(bench, name);
  }
  const full = one("H-14", { "Product Name": "" });
  const filled = one("H-14", { "Product Name": "a".repeat(262_144 - Buffer.byteLength(full)) });
  await taken(bench, "as many bytes as it may", upload(bench, filled), [1, 0]);
  await tooMuch(bench, "a byte more", upload(bench, `${filled}a`));
  const bad = Buffer.concat([Buffer.from(one("H-15", { "Product Name": "" })), Buffer.from([0xff, 0xc3, 0x0a])]);
  await taken(bench, "bytes that are no text", upload(bench, bad), [1, 0]);
  await taken(bench, "a kind that says more", upload(bench, one("H-16"), { kind: "text/csv;charset=latin1" }), [1, 0]);
  const as = attempt();
  await taken(bench, "a name of the owner", upload(bench, one("H-17"), { as }), [1, 0]);
  await taken(bench, "the same of somebody else", upload(bench, one("H-18"), { as, caller: "stranger" }), [1, 0]);
  await alike(bench, "after every file");
  for (const offset of [0, 20, 200])
    await compare.same("what is told of it", 200, bench.at(`${history}?offset=${offset}`, "owner"));
}

/** What is wrong is said in the same words, and nothing is stored. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const before = await files(bench);
  const rows = (length: number, told: (n: number) => Told) => file(Array.from({ length }, (_, n) => told(n)));
  for (const [name, text] of [
    ["nothing", ""],
    ["a mark alone", "\ufeff"],
    ["headings alone", required.join(",")],
    ["a quote that is not closed", `${one("R-1")}\n"a`],
    ["a quote inside", `${one("R-1")}\na"b`],
    ["words behind a quote", `${one("R-1")}\n"a"b`],
    ["too many lines", rows(501, (n) => ({ "Order Number": `R-${n % 5}` }))],
    ["too many orders", rows(101, (n) => ({ "Order Number": `R-${n}` }))],
    ["too much of one order", rows(251, () => ({ "Order Number": "R-1", Quantity: "3" }))],
    [
      "too much refunded",
      rows(2, (n) => ({ "Order Number": "R-1", "Refund Amount USD": "9999999999.99", "Refund Type": `${n}` })),
    ],
    ["two states", rows(2, (n) => ({ "Order Number": "R-1", Status: n ? "Shipped" : "Delivered" }))],
    ["two times", rows(2, (n) => ({ "Order Number": "R-1", "Order Time": `2026-07-0${n + 1}T10:00:00Z` }))],
    ["a column that is missing", one("R-1").replace("SKU ID", "SKU")],
    ["both amounts", one("R-1", { [gross]: "1.00", [unit]: "1.00" })],
    ["a column twice", one("R-1").replace("SKU ID", "Status")],
    ["a column nobody knows", one("R-1", { [words]: "a" })],
    ["a long name nobody knows", one("R-1", { ["é🐉x".repeat(60)]: "a" })],
    ["a row that is short", `${one("R-1")}\n\n`],
    ["two that are wrong", one(".", { Status: "?", Quantity: "0" })],
  ] as const)
    await compare.same(`a file with ${name}`, 400, upload(bench, text));
  // The TypeScript API tells half a character at the end of a name it cuts off, and the native host none.
  const cut = upload(bench, one("R-1", { ["é🐉".repeat(60)]: "a" }));
  for (const [side, column] of [
    ["typescript", `${"é🐉".repeat(26)}é\ud83d`],
    ["native", `${"é🐉".repeat(26)}é`],
  ] as const) {
    const { error } = (await compare.alone("a name cut in a character", side, cut, "front", 400)).json<{
      error: Readonly<{ column: string }>;
    }>();
    compare.note(`a name cut in a character, ${side}`, error.column === column ? null : `is ${error.column}`);
  }
  for (const [column, texts] of [
    ["Order Number", ["", ".a", "a b", "é", "a".repeat(129)]],
    ["Status", ["", "Lost", "Shipped-Delivered"]],
    [
      "Order Time",
      [
        "",
        "2026-07-01",
        "2026-07-01T10:00:00",
        "2026-07-01  10:00:00Z",
        "2026-07-01t10:00:00Z",
        "2026-07-01T10:00:00z",
        "2026-02-29T10:00:00Z",
        "2026-13-01T10:00:00Z",
        "2026-07-01T10:00:60Z",
        "2026-07-01T24:00:01Z",
        "2026-07-01T10:00:00+24:00",
        "2026-07-01T10:00:00.Z",
        "0000-07-01T10:00:00Z",
      ],
    ],
    ["Quantity", ["", "0", "-1", "1.0", "1e3", "1000001", "9".repeat(400)]],
    ["Currency", ["EUR", "usd"]],
    ["SKU ID", ["0", "012", "a", "123456789012345678901"]],
    ["Product ID", ["-1"]],
    [gross, ["", "1.", ".5", "1.001", "-1", "1,000.00", "12345678901", "$1"]],
    ["Refund Amount USD", ["--1", "-", "1.001"]],
  ] as const)
    for (const text of texts)
      await compare.same(`${column} of ${text.slice(0, 40)}`, 400, upload(bench, one("R-1", { [column]: text })));
  for (const kind of ["text/plain", "text/csv ;a", "TEXT/CSV", "application/json", ""])
    await compare.same(`a file sent as ${kind}`, 415, upload(bench, one("R-1"), { kind }));
  for (const as of [
    null,
    "",
    "a",
    attempt().replace("-4000-", "-5000-"),
    attempt().replace("-8000-", "-c000-"),
    `${attempt()}a`,
  ])
    await compare.same(`a file named ${as}`, 400, upload(bench, one("R-1"), { as }));
  // Which of two is said first.
  await compare.same("a file that is no file, without a name", 400, upload(bench, "a", { as: null }));
  await tooMuch(bench, "too much of another kind", upload(bench, "a".repeat(262_145), { kind: "text/plain" }));
  compare.note("files that were refused", (await files(bench)) === before ? null : "are stored");

  // PostgreSQL has no such offset.
  await failsAlike(
    bench,
    "a time no database takes",
    upload(bench, one("R-1", { "Order Time": "2026-07-01T10:00:00+23:59" })),
    "no-store",
  );
  const closing = "UPDATE channel_tcgplayer_seller_binding_accounts SET closed_at = $2 WHERE account_id = $1";
  await everywhere(bench, closing, [accounts.owner, "2026-07-01T10:00:00Z"]);
  for (const door of doors) await compare.same("a file of who closed", 409, upload(bench, one("R-1")), { door });
  await everywhere(bench, closing, [accounts.owner, null]);
  await alike(bench, "after what was refused");
}

export async function uploaders(bench: Bench) {
  const { compare, fixture } = bench;
  const needs = ["channels.manage", "orders.view", "listings.view", "orders.manage"];
  for (const [n, [name, { may }]] of Object.entries(fixture.callers).entries())
    for (const [text, status] of [
      [one(`C-${n}`), 200],
      ["a", 400],
    ] as const) {
      const isIn = may !== null && needs.every((permission) => (may as readonly string[]).includes(permission));
      const right = may === null ? 401 : isIn ? status : 403;
      await compare.same(`a file of ${name}`, right, upload(bench, text, { caller: name as CallerName }));
    }
  await alike(bench, "after every caller");
}

/** Somebody else has the account for a moment, the host dies, and it has one connection. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const seller = (client: PgPoolClient) =>
    client.query("SELECT FROM channel_tcgplayer_seller_binding_accounts WHERE account_id = $1 FOR UPDATE", [
      accounts.owner,
    ]);
  const behind = async (name: string, status: number, hold: (client: PgPoolClient) => Promise<unknown>, of: string) => {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answered = compare.same(name, status, upload(bench, one(of)));
        await held.waiting(bench, context);
        await release();
        await answered;
      },
      context,
    );
    await alike(bench, name);
  };
  await behind("a file that waits for a moment", 200, seller, "W-1");
  await behind(
    "a file behind an account that closes",
    409,
    (client) =>
      client.query("UPDATE channel_tcgplayer_seller_binding_accounts SET closed_at = $2 WHERE account_id = $1", [
        accounts.owner,
        "2026-07-01T10:00:00Z",
      ]),
    "W-2",
  );
  await everywhere(bench, "UPDATE channel_tcgplayer_seller_binding_accounts SET closed_at = NULL");

  const table = "channel_order_history_files";
  const some = upload(bench, file(["D-1", "D-2"].map((of) => ({ "Order Number": of }))));
  await feedback.dies(
    bench,
    ["the count", { table, on: `BEFORE UPDATE ON ${table}`, when: "true" }, false],
    some,
    500,
    context,
  );
  await alike(bench, "after a death at the count");
  for (const door of doors) await taken(bench, "a file after a death", some, [2, 0], door);
  const on = `AFTER UPDATE ON ${table} DEFERRABLE INITIALLY DEFERRED`;
  const more = upload(bench, one("D-3"));
  await feedback.dies(bench, ["the commit", { table, on, when: "true", kind: "CONSTRAINT" }, true], more, 500, context);
  for (const door of doors) await taken(bench, "a file after a death at the commit", more, [1, 0], door);
  await alike(bench, "after every death");

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  const alone = upload(bench, one("D-4"));
  await taken(bench, "a file with one connection", alone, [1, 0]);
  await taken(bench, "the same with one connection", alone, [1, 0]);
  await compare.same("no file with one connection", 400, upload(bench, "a"));
  await bench.restart();
  await alike(bench, "with one connection");
}

/** Many at once, half of them at either host. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const orders = "SELECT count(*) FROM channel_order_history_revisions WHERE order_number LIKE $1";
  for (let round = 0; round < 3; round += 1) {
    const text = file([1, 2, 3].map((n) => ({ "Order Number": `P${round}-${n}` })));
    const same = upload(bench, text);
    const answers = await feedback.crowd(
      bench,
      "one file many times",
      [200],
      feedback.times(() => same),
      () => 0,
      context,
    );
    const isSame = answers.every((answer) => answer.text === answers[0]!.text);
    compare.note("one file many times", isSame ? null : "is answered in two ways");
    await feedback.crowd(
      bench,
      "one name for many",
      [200, 409],
      feedback.times((n) => ({ ...same, body: one(`Q${round}-${n}`) })).concat(same),
      () => 0,
      context,
    );
    const many = feedback.times(() =>
      upload(bench, file([3, 2, 1, 4].map((n) => ({ "Order Number": `P${round}-${n}` })))),
    );
    await feedback.crowd(bench, "many files of the same", [200], many, () => 0, context);
    const stored = [await count(bench, orders, [`P${round}-%`]), await count(bench, orders, [`Q${round}-%`])];
    compare.note("what many told", `${stored}` === "4,0" ? null : `is stored ${stored} times`);
  }
}
