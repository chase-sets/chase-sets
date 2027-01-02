import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, refusal, type CallerName } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Answers, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { blocking, waiting } from "./identity-attempts";
import { files } from "./inventory-file-reads";
import { locations } from "./inventory-fixtures";
import { next } from "./inventory-import-rows";
import { count, finished, says } from "./inventory-locations";

const unread = "We couldn't read this import. Check the file and where it is from, then try again.";
const empty = "There are no items in this file.";
const encoding = "We couldn't read some of the characters in this file.";

const form = "multipart/form-data; boundary=parity-1";
const parts = (...of: readonly (readonly [said: string, text: string | Buffer])[]) =>
  Buffer.concat([
    ...of.flatMap(([said, text]) => [
      Buffer.from(`--parity-1\r\nContent-Disposition: form-data; ${said}\r\n\r\n`),
      Buffer.from(text),
      Buffer.from("\r\n"),
    ]),
    Buffer.from("--parity-1--\r\n"),
  ]);

type Sent = Readonly<{ body?: unknown; type?: string; attempt?: string | null; caller?: CallerName }>;
function upload({ at }: Bench, { body, type, attempt = next(), caller = "owner" }: Sent) {
  const headers: Readonly<Record<string, string>> = {
    ...(type === undefined ? {} : { "content-type": type }),
    ...(attempt === null ? {} : { "Inventory-Mutation-Attempt": attempt }),
  };
  return at(files, caller, { method: "POST", body, headers });
}

/** More than one row may have. */
const long = "x".repeat(256 * 1_024 + 1);
const csv = "sellerSku,totalQuantity,Condition\nA-1,1,Near Mint\nB-2,2,";
const plain = { csvText: csv } as const;
const row = (rowNumber: unknown, values: unknown = { sellerSku: "A-1", totalQuantity: "1" }) => ({ rowNumber, values });

const kept = [
  "inventory_import_batch_job_inputs",
  "inventory_import_snapshot_rows",
  "inventory_import_batches",
  "inventory_import_batch_jobs",
  "inventory_import_batch_work_units",
  "inventory_mutation_attempts",
] as const;
/** What a file that is not taken leaves: nothing. */
async function untouched(bench: Bench, name: string, during: () => Promise<unknown>) {
  const counted = async () => {
    const counts: string[] = [];
    for (const side of sides) for (const table of kept) counts.push(String(await count(bench, table, side)));
    return counts.join();
  };
  const before = await counted();
  await during();
  const after = await counted();
  bench.compare.note(name, before === after ? null : `left something: ${before} is ${after}`);
}

/** The file and the work are told as they are now. */
async function follow({ compare, at }: Bench, name: string, answers: Answers) {
  const made = (side: Side) => answers[side].json<Readonly<{ jobId: string; batchId: string }>>();
  await compare.same(`${name}: its work`, 200, (side) => at(`${files}/jobs/${made(side).jobId}`, "owner"));
  await compare.same(`${name}: the file`, 200, (side) => at(`${files}/${made(side).batchId}`, "owner"));
}

export async function refused(bench: Bench) {
  const { compare } = bench;
  await untouched(bench, "files that are not taken", async () => {
    for (const [name, sent, word] of [
      ["without an attempt", { body: plain, attempt: null }, unread],
      ["with an attempt that is no name", { body: plain, attempt: "again" }, unread],
      ["with nothing in it and without an attempt", { body: { csvText: "a,b\n" }, attempt: null }, empty],
      ["that cannot be read and without an attempt", { body: { csvText: "a,b\n1" }, attempt: null }, unread],
      ["that is not there", { body: "" }, unread],
      ["that is no JSON", { body: "{" }, unread],
      ["that is null", { body: "null" }, unread],
      ["that is a list", { body: [csv] }, unread],
      ["that is a text", { body: JSON.stringify(csv) }, unread],
      ["that says nothing", { body: {} }, unread],
      ["that is null in a body", { body: { csvText: null } }, unread],
      ["that is a number", { body: { csvText: 5 } }, unread],
      ["with a field nobody knows", { body: { ...plain, accountId: accounts.owner } }, unread],
      ["with a source that is a number", { body: { ...plain, sourceKey: 5 } }, unread],
      ["of a source nobody knows", { body: { ...plain, sourceKey: "other" } }, unread],
      ["of nothing and of a source nobody knows", { body: { csvText: "", sourceKey: "other" } }, unread],
      ["that counts in another way", { body: { ...plain, quantityMode: "subtract" } }, unread],
      ["that counts in no way", { body: { ...plain, quantityMode: "" } }, unread],
      ["that counts in another way and is empty", { body: { csvText: "", quantityMode: "subtract" } }, empty],
      ["with a place that is a link", { body: { ...plain, defaultStorageLocationId: "https://example.test" } }, unread],
      ["with nothing in it", { body: { csvText: "" } }, empty],
      ["with names alone", { body: { csvText: "sellerSku,totalQuantity\r\n\r\n , \r\n" } }, empty],
      ["with a letter nobody can read", { body: { csvText: "a,b\n1,\ufffd" } }, encoding],
      ["with a column without a name", { body: { csvText: "\n\na,,b\n1,2,3" } }, "The column names in row 3 need"],
      ["with a name twice", { body: { csvText: "Seller SKU,sellerSku\n1,2" } }, "The column names in row 1 need"],
      ["with a row that is short", { body: { csvText: "a,b\n1,2\n\n1" } }, "Row 4 doesn't have"],
      [
        "with a row that is short far down",
        { body: { csvText: `a,b\n${"1,2\n".repeat(1_200)}1` } },
        "Row 1202 doesn't have",
      ],
      [
        "with too many names",
        { body: { csvText: `\na${",".repeat(2_000)}\n1` } },
        "Row 2 names more than 2,000 columns",
      ],
      ["with too long a name", { body: { csvText: `${"a".repeat(262_145)}\n1` } }, "Row 1 names more than 2,000"],
      ["with too long a row that is short", { body: { csvText: `a,b\n${long}` } }, "Row 2 doesn't have"],
      ["with an open quote in too long a row", { body: { csvText: `a\n"${long}` } }, "The quotes in row 2 don't"],
      ["with a bell in too long a row", { body: { parsedRows: [row(2, { a: `\u0007${long}` })] } }, unread],
      ["with an open quote", { body: { csvText: 'a,b\n1,"2' } }, "The quotes in row 2 don't"],
      ["with a quote in a value", { body: { csvText: 'a,b\n1,2\n1,x"y"' } }, "The quotes in row 3 don't"],
      ["with a bell", { body: { csvText: "a,b\n1,\u0007" } }, unread],
      ["with a link", { body: { csvText: "sellerSku,b\nhttps://example.test,2" } }, unread],
      ["with a long text", { body: { csvText: `sellerSku,b\n${"x".repeat(1025)},2` } }, unread],
      ["whose rows are null", { body: { parsedRows: null } }, unread],
      ["whose rows are an object", { body: { parsedRows: {} } }, unread],
      ["without a row", { body: { parsedRows: [] } }, unread],
      ["without a row beside an empty text", { body: { csvText: "", parsedRows: [] } }, unread],
      ["with a row that is null", { body: { parsedRows: [null] } }, unread],
      ["with a row that is a list", { body: { parsedRows: [[2, {}]] } }, unread],
      ["with a row that says more", { body: { parsedRows: [{ ...row(2), more: 1 }] } }, unread],
      ["with a row without its number", { body: { parsedRows: [{ values: {} }] } }, unread],
      ["with a row without its values", { body: { parsedRows: [{ rowNumber: 2 }] } }, unread],
      ["with a row numbered zero", { body: { parsedRows: [row(0)] } }, unread],
      ["with a row numbered in part", { body: { parsedRows: [row(2.5)] } }, unread],
      ["with a row numbered in a text", { body: { parsedRows: [row("2")] } }, unread],
      ["with a row beyond counting", { body: { parsedRows: [row(3e9)] } }, unread],
      ["with the first row beyond counting", { body: { parsedRows: [row(2_147_483_648)] } }, unread],
      ["with two rows of one number", { body: { parsedRows: [row(2), row(2)] } }, unread],
      ["with a value that is a number", { body: { parsedRows: [row(2, { a: 1 })] } }, unread],
      ["with values that are a list", { body: { parsedRows: [row(2, ["a"])] } }, unread],
    ] as const satisfies readonly (readonly [string, Sent, string])[]) {
      const text = `a file ${name}`;
      says(bench, text, await compare.same(text, 400, upload(bench, sent)), word);
    }

    const file = 'name="file"; filename="a.csv"';
    for (const [name, body, word, type = form] of [
      ["without its boundary", "x", unread, "multipart/form-data"],
      ["that is none", "x", unread],
      ["that ends too soon", parts(["name=csvText", csv]).subarray(0, -12), unread],
      ["with nothing", parts(), empty],
      ["with a part nobody knows", parts(["name=csvText", csv], ["name=other", ""]), unread],
      ["with a part twice", parts(["name=csvText", csv], ["name=csvText", csv]), unread],
      ["with an empty file", parts([file, ""]), empty],
      ["with a file that is no text", parts([file, Buffer.from([0x61, 0x0a, 0xe9])]), encoding],
      ["with a file of short rows", parts([file, "a,b\n1"]), "Row 2 doesn't have"],
      ["with a file for a source", parts(["name=csvText", csv], ['name="sourceKey"; filename="a"', "x"]), unread],
      ["in capitals", parts(["name=csvText", csv]), unread, form.replace("multipart/form-data", "Multipart/Form-Data")],
    ] as const satisfies readonly (readonly [string, string | Buffer, string, string?])[]) {
      const text = `a form ${name}`;
      says(bench, text, await compare.same(text, 400, upload(bench, { body, type })), word);
    }

    const live = "TCGplayer Id,Product Name,Condition,Total Quantity,Add to Quantity\n5001,Pikachu,Near Mint,3,0";
    for (const [name, body] of [
      ["that is added", { csvText: live, quantityMode: "add" }],
      ["with a listing of the seller's own", { csvText: `${live}\nC-12,Own,Near Mint,1,0`, quantityMode: "add" }],
      ["with a count that is none", { csvText: `${live}\n5002,Eevee,Near Mint,x,0` }],
      ["with a listing without its SKU", { csvText: `${live}\n,Eevee,Near Mint,1,0` }],
    ] as const) {
      const text = `a Live export ${name}`;
      says(
        bench,
        text,
        await compare.same(text, 400, upload(bench, { body: { ...body, sourceKey: "tcgplayer-csv" } })),
        unread,
      );
    }

    const head = "Item number,Variation details,Available quantity,ebayGrader,ebayCertificate\n";
    for (const [name, rows, word] of [
      ["with a listing twice", "101,,1,,\n\n101,,1,,", "Rows 2 and 4 share an eBay listing."],
      ["with a card twice", "101,,1,PSA,12\n102,,1,psa,#12", "Rows 2 and 3 have the same grader"],
      ["with copies of one card", "101,,2,PSA,12", "Row 2 has one certificate"],
      ["with a number a spreadsheet wrote", "1.5E+11,,1,,", "Row 2 has a number in scientific"],
      ["with a template's parent", "101,,1,,\n101,Size:L,1,,", "Row 2 looks like a listing template"],
      ["with everything wrong", "101,,2,PSA,12\n101,,2,PSA,12\n1e5,,1,,\n103,a=1;b,1,,", "Rows 2 and 3 share"],
      ["with more than is told", "101,,1,,\n".repeat(1_100), "Additional conflicts not shown: 1079."],
    ] as const) {
      const body = { csvText: head + rows, sourceKey: "ebay-csv" };
      const text = `a file of eBay ${name}`;
      says(bench, text, await compare.same(text, 400, upload(bench, { body })), word);
    }
  });

  // The native host keeps a file whole or not at all.
  await untouched(bench, "a file that only the native host refuses", async () => {
    const twice = `{"csvText":${JSON.stringify(csv)},"csvText":${JSON.stringify(csv)}}`;
    await compare.alone("a file that is there twice", "native", upload(bench, { body: twice }), "front", 400);
  });

  // What it has no room for is answered by the TypeScript API behind it.
  await untouched(bench, "files that are too large for the native host", async () => {
    for (const [name, text, word] of [
      ["of 9 MiB", `a,b\n${"x".repeat(9 * 1024 * 1024)}`, "Row 2 doesn't have"],
    ] as const) {
      const title = `a file ${name}`;
      const answers = await compare.same(title, 400, upload(bench, { body: { csvText: text } }), { relayed: true });
      says(bench, title, answers, word);
    }
    const parsedRows = Array.from({ length: 60_000 }, () => row(2, {}));
    const many = upload(bench, { body: { parsedRows } });
    says(bench, "many given rows", await compare.same("many given rows", 400, many, { relayed: true }), unread);
  });
  await bench.restart({ PLATFORM_API_NATIVE_ANSWERS_MIB: "256" });
  await untouched(bench, "a large file where there is more memory", async () => {
    const text = `a,b\n${`1,${"x".repeat(200 * 1024)}\n`.repeat(46)}1`;
    const answers = await compare.same("a file of 9 MiB", 400, upload(bench, { body: { csvText: text } }));
    says(bench, "a file of 9 MiB", answers, "Row 48 doesn't have");
  });
  await bench.restart();
}

export async function callers(bench: Bench) {
  const { compare } = bench;
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const status = refusal(caller, "inventory.manage") ?? 400;
    await compare.same(`a file sent by ${name}`, status, upload(bench, { body: {}, caller: name as CallerName }));
  }
  const answers = await compare.same(
    "a file sent by a colleague",
    202,
    upload(bench, { body: plain, caller: "manager" }),
  );
  const made = (side: Side) => answers[side].json<Readonly<{ batchId: string }>>().batchId;
  const strange = (side: Side) => bench.at(`${files}/${made(side)}`, "stranger");
  await compare.same("a file of a colleague, read by a stranger", 404, strange);
}

/** Files of every source, in each way they can be sent. */
export async function taken(bench: Bench) {
  const { compare } = bench;
  const file = 'name="file"; filename="a \u00e9.csv"';
  const said = [
    "\ufeffSeller SKU,Condition,totalQuantity,note,Storage Location,option:finish",
    'A-1,Near Mint, 3 ,"x, ""y""\nz",Main,foil',
    "",
    " , , ,,, ",
    `B-2,,1,https://example.test,${locations.side},`,
    "\u00a0Caf\u00c9\u3000,Played,2,,,\u{1F0CF}",
  ].join("\r\n");
  const graded = [
    "Item number,Title,Variation details,Available quantity,Current price,Currency,CD:Professional Grader - (ID: 27501),CDA:Certification Number - (ID: 27503)",
    "101,Pikachu,,1,12.50,USD,Professional Sports Authenticator (PSA),0012",
    "102,Eevee,Size:L|Color=Red,3,$1,USD,,",
    '102,Eevee,Size:M,3,"1,050.00",USD,,000',
  ].join("\n");
  const live = [
    "TCGplayer Id,Product Line,Set Name,Product Name,Condition,TCG Market Price,Total Quantity,Add to Quantity,TCG Marketplace Price",
    "5001,Pokemon,Base,Pikachu,Near Mint,1.50,3,0,2.00",
    "C-12,Pokemon,Base,Own,Near Mint,,1,0,2.00",
    "5002,Pokemon,Base,Eevee,Near Mint,,0,2,",
  ].join("\n");
  for (const [name, sent] of [
    ["in a body", { body: plain }],
    [
      "with everything it can say",
      {
        body: {
          csvText: said,
          defaultStorageLocationId: ` ${locations.main} `,
          sourceFilename: "a.csv",
          sourceKey: "native-csv",
          quantityMode: "add",
        },
      },
    ],
    [
      "with nothing else said",
      { body: { ...plain, sourceKey: null, quantityMode: null, defaultStorageLocationId: null, sourceFilename: null } },
    ],
    ["with empty words", { body: { ...plain, sourceKey: " ", defaultStorageLocationId: " ", sourceFilename: " " } }],
    ["that sets stock", { body: { ...plain, quantityMode: "replace" } }],
    [
      "in rows",
      { body: { parsedRows: [row(9), row(2.0, { a: "1", condition: "Played", "Seller SKU": "x" }), row(4, {})] } },
    ],
    ["in the last row that counts", { body: { parsedRows: [row(2_147_483_647)] } }],
    ["in rows beside a text", { body: { csvText: "a,b\n1", parsedRows: [row(1)] } }],
    [
      "in a form",
      { body: parts(["name=csvText", said], ["name=sourceKey", ""], ["name=quantityMode", ""]), type: form },
    ],
    [
      "as a file",
      {
        body: parts(
          ["name=csvText", "x"],
          [file, said],
          ["name=quantityMode", "replace"],
          ["name=defaultStorageLocationId", ` ${locations.bare} `],
          ["name=sourceFilename", "b.csv"],
        ),
        type: form,
      },
    ],
    ["of eBay", { body: { csvText: graded, sourceKey: "ebay-csv" } }],
    [
      "of TCGplayer",
      { body: { csvText: "TCGplayer SKU,Product Name,Quantity\n5001,Pikachu,3", sourceKey: "tcgplayer-csv" } },
    ],
    ["of a Live export", { body: { csvText: live, sourceKey: "tcgplayer-csv" } }],
    [
      "of a Live export that sets stock",
      { body: { csvText: live, sourceKey: "tcgplayer-csv", quantityMode: "replace" } },
    ],
    [
      "of Shopify",
      {
        body: {
          csvText: "Handle,Title,Variant SKU,Variant Inventory Qty,Variant Price\nx,Pikachu,A-1,4,2.50",
          sourceKey: "shopify-csv",
        },
      },
    ],
    [
      "of Whatnot",
      { body: { csvText: "Title,Quantity,Price,SKU,Condition\nPikachu,1,5,A-1,Near Mint", sourceKey: "whatnot-csv" } },
    ],
    [
      "of CardTrader",
      {
        body: {
          csvText: "Blueprint ID,Name,Quantity,Price,Condition\n77,Pikachu,2,5,Near Mint",
          sourceKey: "cardtrader-csv",
        },
      },
    ],
    ["of a list", { body: { csvText: "catalogItemId,totalQuantity\nitm_1,1", sourceKey: "saved-list" } }],
    ["with many rows", { body: { csvText: `sellerSku,totalQuantity\n${"A-1,1\n".repeat(1_050)}` } }],
    [
      "with much to keep",
      { body: { csvText: `sellerSku,option:finish\n${`A-1,${"x".repeat(1_000)}\n`.repeat(1_200)}` } },
    ],
    [
      "with rows that are too long",
      {
        body: {
          csvText: [
            "sellerSku,totalQuantity,note",
            `A-1,1,${"x".repeat(256 * 1_024 - 6)}`,
            `A-2,1,${"x".repeat(256 * 1_024 - 5)}`,
            "",
            `A-3,1,"${"\u00e9".repeat(131_068)}"`,
            `A-4,1,"${'""'.repeat(131_068)}"`,
            `A-5,1,"${'""'.repeat(131_069)}"`,
            `,,"${" ".repeat(300_000)}"`,
            "A-6,2,",
          ].join("\r\n"),
        },
      },
    ],
    [
      "of a Live export with a row that is too long",
      { body: { csvText: `${live}\n5003,${long},Base,Mew,Near Mint,,1,0,2`, sourceKey: "tcgplayer-csv" } },
    ],
    [
      "of eBay with a row that is too long",
      { body: { csvText: `${graded}\n101,${long},,1,1,USD,PSA,0012`, sourceKey: "ebay-csv" } },
    ],
    [
      "in rows that are too large",
      {
        body: {
          parsedRows: [
            row(2, Object.fromEntries(Array.from({ length: 2_000 }, (_, at) => [`c${at}`, ""]))),
            row(3, Object.fromEntries(Array.from({ length: 2_001 }, (_, at) => [`c${at}`, ""]))),
            row(4, { sellerSku: "A-1", note: "x".repeat(256 * 1_024 - 16) }),
            row(5, { sellerSku: "A-1", note: "x".repeat(256 * 1_024 - 15) }),
            row(6),
          ],
        },
      },
    ],
    ["of 2 MiB", { body: { csvText: `sellerSku,note\n${`A-1,"${"\n".repeat(20_000)}"\n`.repeat(105)}` } }],
  ] as const satisfies readonly (readonly [string, Sent])[]) {
    const text = `a file ${name}`;
    await follow(bench, text, await compare.same(text, 202, upload(bench, sent)));
  }
}

/** The same attempt again gets the same work, and leaves nothing more. */
export async function repeated(bench: Bench) {
  const { compare } = bench;
  const attempt = next();
  const first = await compare.same("a file that is sent", 202, upload(bench, { body: plain, attempt }));
  await untouched(bench, "a file sent again", async () => {
    for (const door of ["front", "back"] as const) {
      const mine = await compare.same(`the same file again, ${door}`, 202, upload(bench, { body: plain, attempt }), {
        door,
      });
      for (const side of sides)
        compare.note(
          `the same file again, ${door}, ${side}`,
          mine[side].text === first[side].text ? null : "is told of other work",
        );
      const crlf = { csvText: `\ufeff${csv.replaceAll("\n", "\r\n")}`, sourceFilename: "b.csv" };
      await compare.same(`the same rows again, ${door}`, 202, upload(bench, { body: crlf, attempt }), { door });
      for (const [name, sent] of [
        ["for other rows", { body: { csvText: `${csv}x` } }],
        ["for another place", { body: { ...plain, defaultStorageLocationId: locations.main } }],
        ["for another way to count", { body: { ...plain, quantityMode: "replace" } }],
        ["by a colleague", { body: plain, caller: "manager" }],
        ["by a stranger", { body: plain, caller: "stranger" }],
      ] as const satisfies readonly (readonly [string, Sent])[]) {
        const text = `the same attempt ${name}, ${door}`;
        says(bench, text, await compare.same(text, 400, upload(bench, { ...sent, attempt }), { door }), unread);
      }
    }
  });
  await compare.same("what became of it", 200, bench.at(`/mutation-attempts/${attempt}`, "owner"));
  // A file can be sent twice, by another attempt.
  await compare.same("the same file by another attempt", 202, upload(bench, { body: plain }));
}

const locked = (client: PgPoolClient) =>
  client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `inventory-target:tnt_identity:${accounts.owner}:import-create:draft`,
  ]);

export async function heldUp(bench: Bench) {
  const { compare } = bench;
  const attempt = next();
  const ask = upload(bench, { body: plain, attempt });
  // Only the native host says that another was first, and that the file can be sent again.
  await blocking(
    bench,
    locked,
    async () => {
      const { text } = await compare.alone("an upload held for long", "native", ask, "front", 409);
      compare.note("an upload held for long", text.includes('"code":"conflict"') ? null : `says ${text}`);
    },
    "inventory",
  );
  await blocking(
    bench,
    locked,
    async (release) => {
      const waits = compare.same("an upload held for a moment", 202, ask);
      await waiting(bench, "inventory");
      await release();
      await waits;
    },
    "inventory",
  );
}

const before = (table: string): Caught => ({ table, on: `BEFORE INSERT ON ${table}`, when: "TRUE" });
const atItsCommit: Caught = {
  table: "inventory_import_batch_jobs",
  when: "TRUE",
  kind: "CONSTRAINT",
  on: "AFTER INSERT ON inventory_import_batch_jobs DEFERRABLE INITIALLY DEFERRED",
};

/** The host dies before or while a file is committed, and it is sent again. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  const batchCount = (side: Side) => count(bench, "inventory_import_batches", side);
  for (const [word, write, isStored] of [
    ["at its first row", before("inventory_import_batch_job_inputs"), false],
    ["at its rows", before("inventory_import_snapshot_rows"), false],
    ["at its batch", before("inventory_import_batches"), false],
    ["at its job", before("inventory_import_batch_jobs"), false],
    ["at its units", before("inventory_import_batch_work_units"), false],
    ["at its receipt", finished, false],
    ["at its commit", atItsCommit, true],
  ] as const) {
    const ask: Ask = upload(bench, { body: plain });
    const had = { typescript: await batchCount("typescript"), native: await batchCount("native") };
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    await compare.alone(
      `an upload cut off ${word}, on the other side`,
      "typescript",
      ask,
      "front",
      isStored ? 202 : 400,
    );
    if (!isStored) await compare.alone(`an upload that is refused ${word}`, "native", ask, "front", 500);
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, ask).then(
        ({ status }) => `answered ${status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died ${word}`, await answer);
    });
    await until("the end of the write", async () => {
      const { rows } = await native.query<{ busy: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
      );
      return rows[0]?.busy === false;
    });
    for (const drop of undo) await drop();
    await bench.restart();
    for (const side of sides) {
      const isKept = (await batchCount(side)) === had[side] + 1;
      compare.note(`an upload cut off ${word}, ${side}`, isKept === isStored ? null : "is the other way round");
    }
    for (const door of ["front", "back"] as const)
      await compare.same(`an upload cut off ${word}, again, ${door}`, 202, ask, { door });
    for (const side of sides)
      compare.note(
        `an upload cut off ${word}, in the end, ${side}`,
        (await batchCount(side)) === had[side] + 1 ? null : "has no batch or two",
      );
  }
}

/** One attempt many times at once, half of them at either host. */
export async function races(bench: Bench) {
  const { compare } = bench;
  for (let n = 0; n < 3; n += 1) {
    const ask = upload(bench, { body: plain, attempt: next() });
    const had = await count(bench, "inventory_import_batches");
    const answers = await atOnce(
      bench,
      "one upload many times",
      [202],
      Array.from({ length: 12 }, () => ask),
    );
    const told = new Set(answers.map(({ text }) => text)).size;
    compare.note("one upload many times: answers", told === 1 ? null : `${told} kinds`);
    const made = (await count(bench, "inventory_import_batches")) - had;
    compare.note("one upload many times: batches", made === 1 ? null : `${made}`);

    const each = Array.from({ length: 12 }, () => upload(bench, { body: plain }));
    const others = await atOnce(bench, "many uploads", [202], each);
    const kinds = new Set(others.map(({ text }) => text)).size;
    compare.note("many uploads: answers", kinds === 12 ? null : `${kinds} kinds`);
  }
}
