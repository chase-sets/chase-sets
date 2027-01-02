import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { callersTrace } from "./collections-additions";
import { strike, type Caught } from "./collections-failures";
import type { Answers, Ask, AskOf } from "./compare";
import { sides, type Side } from "./databases";
import { composeTypeScriptApi } from "./hosts";
import { addPolicy, bulkKey, bulkPrices } from "./pricing-fixtures";
import { bulk, job } from "./pricing-reads";
import { words } from "./pricing-words";
import { count } from "./pricing-writes";
import { ago, day, minute } from "./times";
import type { Woken } from "./woken";

type Row = Readonly<Record<string, unknown>>;
type Doors = "front" | "back";
const doors = ["front", "back"] as const;

const jobs = "pricing_bulk_reprice_jobs";
const events = "pricing_bulk_reprice_job_events";
const inputs = "pricing_bulk_reprice_job_inputs";
const buckets = "pricing_bulk_reprice_create_rate_limit_buckets";

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "pricing").query(sql, [...values]);
};

/** Bulk prices as they are for these cases. No window of requests ends during a run. */
async function ruled({ databases }: Bench, change: Row = {}) {
  for (const side of sides) {
    const db = databases.on(side, "pricing");
    await db.query("DELETE FROM platform_policy_documents WHERE document_id = 'uploads'");
    const value = { ...bulkPrices, createJobRateLimitMax: 1_000, createJobRateLimitWindowMs: day, ...change };
    await addPolicy(db, "uploads", bulkKey, value, { effective_from: ago(minute) });
  }
  // The TypeScript API keeps the policies it has read for a second.
  await new Promise((resolve) => setTimeout(resolve, 1_200));
}

type Sent = Readonly<{ body: unknown; type?: string; key?: string; headers?: Readonly<Record<string, string>> }>;
const send = ({ at }: Bench, { body, type, key, headers }: Sent, caller: CallerName = "owner") =>
  at(bulk, caller, {
    method: "POST",
    body,
    headers: {
      ...(type === undefined ? {} : { "content-type": type }),
      ...(key === undefined ? {} : { "idempotency-key": key }),
      ...headers,
    },
  });
const cancelling = ({ at }: Bench, path: string, caller: CallerName = "owner") =>
  at(`${path}/cancel`, caller, { method: "POST", body: "{" });

const keyOf = (name: string) => `parity-upload-${name.replaceAll(" ", "-")}`.padEnd(22, "_");
const one = { rows: [{ sellerSku: "A", newPriceAmount: "5" }] } as const;
const other = { rows: [{ sellerSku: "A", newPriceAmount: "6" }] } as const;

/** What a price is written as and what is kept of it, or null where that is the same. */
const written = {
  taken: {
    "0.3500": "0.35",
    "1050.0000": "1050.00",
    "12.500": "12.50",
    "4.5000000": "4.50",
    "9999999999.9900": "9999999999.99",
  },
  finer: { "10.505": null, "0.3501": null, "1.234000": null, "0.0049": null },
  refused: {
    "0.0000": "0.00",
    "10000000000.0000": "10000000000.00",
    "1,050.0000": "1,050.00",
    "$1.2300": "$1.23",
    ".5000": ".50",
    "5.": null,
  },
} as const;

const form = "multipart/form-data; boundary=parity-1";
const parts = (...of: readonly (readonly [said: string, text: string])[]) =>
  Buffer.from(
    `${of.map(([said, text]) => `--parity-1\r\nContent-Disposition: form-data; ${said}\r\n\r\n${text}\r\n`).join("")}--parity-1--\r\n`,
  );

export async function writers(bench: Bench) {
  await ruled(bench);
  await everyCaller(bench, "listings.manage", [
    ["POST", bulk, 400],
    ["POST", `${job("of nobody")}/cancel`, 400],
  ]);
}

/** Uploads that are refused, while an upload of the seller goes on. */
export async function refusals(bench: Bench) {
  const { compare, at } = bench;
  await ruled(bench, { maxRowsPerUpload: 3 });
  const before = await Promise.all([jobs, inputs].map((table) => count(bench, table)));
  const csv = "sellerSku,newPrice\nA,5";
  for (const [name, sent, status = 400] of [
    ["nothing", { body: {} }],
    ["no body", { body: "" }],
    ["no JSON", { body: "{" }],
    ["null", { body: "null" }],
    ["a list", { body: [] }],
    ["a text", { body: '"x"' }],
    ["a number", { body: "5" }],
    ["no rows", { body: { rows: [] } }],
    ["rows that are a text", { body: { rows: "x" } }],
    ["a file that is a list", { body: { csvText: [csv] } }],
    ["a file without a line", { body: { csvText: " " } }],
    ["a file with columns alone", { body: { csvText: "sellerSku,newPrice\n\n , \n" } }],
    ["one row too many", { body: { rows: [{}, {}, {}, {}] } }],
    ["one line too many", { body: { csvText: `${csv}\nB,5\nC,5\nD,5` } }],
    ["a form without its boundary", { body: "x", type: "multipart/form-data" }],
    ["a form that is none", { body: "x", type: form }],
    ["a form that ends too soon", { body: parts(["name=csvText", csv]).subarray(0, -12), type: form }],
    ["a form with nothing", { body: parts(), type: form }],
    ["a form with an empty file", { body: parts(['name="file"; filename="a.csv"', ""]), type: form }],
    ["a form in capitals", { body: parts(["name=csvText", csv]), type: form.toUpperCase() }],
    ["a short key", { body: one, key: "x".repeat(21) }],
    ["a long key", { body: one, key: "x".repeat(129) }],
    ["a key with a dot", { body: one, key: "x".repeat(22) + "." }],
    ["no rows by a short key", { body: {}, key: "x" }],
    // The upload named `running` goes on.
    ["a row", { body: one }],
    ["a row by an empty key", { body: one, key: "" }],
    ["a row by a key", { body: one, key: keyOf("too early") }],
    ["a row that no column can hold", { body: { rows: [{ sellerSku: "a\u0000b" }] } }, 500],
  ] as const satisfies readonly (readonly [string, Sent, number?])[])
    for (const door of doors) await compare.same(`an upload of ${name}, ${door}`, status, send(bench, sent), { door });
  // The native host takes as large a list as it has room for.
  const long = send(bench, { body: { csvText: `${csv}\nB,5\nC,5\nD,${"x".repeat(11 << 20)}` } });
  await compare.same("a list of 11 MiB", 400, long, { relayed: true });
  await bench.restart({ PLATFORM_API_NATIVE_ANSWERS_MIB: "256" });
  await compare.same("a list of 11 MiB, with more memory", 400, long);
  await bench.restart();
  const after = await Promise.all([jobs, inputs].map((table) => count(bench, table)));
  compare.note("refused uploads", after.join() === before.join() ? null : `are ${before} and then ${after}`);

  for (const [name, path, caller = "owner"] of [
    ["nobody has", `${bulk}/jobs/${id("job", 999)}`],
    ["is of a stranger", job("of a stranger")],
    ["is of its owner, by a stranger", job("running"), "stranger"],
    ["is of nobody", job("of nobody")],
    ["has ended", job("done")],
    ["has ended without all its results", job("unsure")],
  ] as const)
    for (const door of doors)
      await compare.same(`cancelling one that ${name}, ${door}`, 400, cancelling(bench, path, caller), { door });

  await ruled(bench, { createJobRateLimitMax: 1 });
  for (const door of doors) {
    const { native } = await compare.same(`one upload too many, ${door}`, 429, send(bench, { body: one }), { door });
    compare.note("when to come back", Number(native.headers["retry-after"]) > 0 ? null : "is not said");
  }
  await compare.same("one too many of nobody", 401, send(bench, { body: one }, "nobody"));
  await ruled(bench, { enabled: false });
  for (const [name, ask] of [
    ["an upload", send(bench, { body: one })],
    ["an upload of nobody", send(bench, { body: one }, "nobody")],
    ["cancelling one", cancelling(bench, job("running"))],
    ["cancelling one of nobody", cancelling(bench, job("running"), "nobody")],
  ] as const satisfies readonly (readonly [string, Ask])[]) {
    // The TypeScript API says it in text, as of an address nobody has.
    const incumbent = await compare.alone(`${name} while it is off`, "typescript", ask, "front", 404);
    compare.note(name, incumbent.text === "404 Not Found" ? null : `is ${incumbent.text}`);
    const native = await compare.alone(`${name} while it is off`, "native", ask, "front", 404);
    compare.note(name, native.text === '{"error":{"code":"not_found"}}' ? null : `is ${native.text}`);
  }
  await ruled(bench);
}

/** Listings a worker can price. */
const listed = [1, 2, 3].map((n) => id("lst", 8_000 + n));

/** What the worker does with one upload, on both sides. `during` runs while Marketplace is asked for the last time. */
async function worked({ databases }: Bench, waves = 1, during?: () => Promise<void>) {
  let go = () => {};
  const told = new Promise<void>((resolve) => (go = resolve));
  let waiting = 0;
  let all = () => {};
  const asked = new Promise<void>((resolve) => (all = resolve));
  const work = async (side: Side) => {
    const api = composeTypeScriptApi(databases.urls[side]);
    try {
      const { bulkRepriceIngestion } = api.runtime.services.pricing as Readonly<{
        bulkRepriceIngestion: Readonly<{ processNextBulkRepriceJob: (input: Row) => Promise<number> }>;
      }>;
      let wave = 0;
      return await bulkRepriceIngestion.processNextBulkRepriceJob({
        claimOwnerId: "parity worker",
        claimTtlMs: 2_000,
        marketplaceListingGatewayForAccount: () => ({
          applyBulkListingPriceUpdates: async ({
            updates,
          }: Readonly<{ updates: readonly Readonly<{ listingId: string }>[] }>) => {
            if ((wave += 1) === waves && during) {
              if ((waiting += 1) === sides.length) all();
              await told;
            }
            return { items: updates.map(({ listingId }) => ({ listingId, outcome: "applied" })) };
          },
        }),
        inventorySkuGatewayForAccount: () => ({
          resolveSellerSkusToInventoryItems: async (skus: readonly string[]) =>
            skus.map((sellerSku) => ({ sellerSku, status: "missing" })),
        }),
      });
    } finally {
      await api.close();
    }
  };
  const ended = Promise.all(sides.map(work));
  if (during) {
    await Promise.race([asked, ended]);
    try {
      await during();
    } finally {
      go();
    }
  }
  return ended;
}

export const sent = (woken: Woken) => async (bench: Bench) => {
  const { compare, at } = bench;
  const idOf = (answers: Answers) => (side: Side) => answers[side].json<{ jobId: string }>().jobId;
  const of = (answers: Answers, more = "", caller: CallerName = "owner", ask: Omit<Ask, "path"> = {}): AskOf => {
    const own = idOf(answers);
    return (side) => at(`${bulk}/jobs/${own(side)}${more}`, caller, ask);
  };
  /** How it stands, by either host, and the file of its results. */
  const read = async (name: string, answers: Answers, caller: CallerName = "owner") => {
    for (const door of doors) await compare.same(`${name}, read ${door}`, 200, of(answers, "", caller), { door });
    // The file is named by its upload, which has another id on each side.
    const own = idOf(answers);
    const [one, other] = await Promise.all(
      sides.map((side) =>
        compare.alone(
          `the results of ${name}`,
          side,
          at(`${bulk}/jobs/${own(side)}/results.csv`, caller),
          "front",
          200,
        ),
      ),
    );
    compare.note(`the results of ${name}`, one!.text === other!.text ? null : `are ${one!.text} | ${other!.text}`);
  };
  const cancel = async (name: string, answers: Answers, caller: CallerName = "owner") => {
    const ask = of(answers, "/cancel", caller, { method: "POST" });
    for (const [n, door] of (["front", "back", "front"] as const).entries())
      await compare.same(`${name}, cancelled ${n + 1}`, 200, ask, { door });
    await read(`${name}, cancelled`, answers, caller);
  };

  for (const side of sides)
    for (const [n, listing] of listed.entries())
      await insert(bench.databases.on(side, "pricing"), "pricing_market_listing_inputs", {
        listing_id: listing,
        seller_account_id: accounts.owner,
        inventory_item_id: id("inv", 8_000 + n),
        catalog_catalog_item_id: id("cat", 80),
        product_id: "near-mint",
        price_amount: "4.99",
        price_currency_code: "USD",
        quantity_cap: 1,
        status: "active",
        updated_at: ago(day),
      });

  const heard = await woken(bench, async () => {
    // One that a worker has had, and one that none ever had, without the rows they are of.
    for (const [name, caller] of [
      ["running", "owner"],
      ["of a stranger", "stranger"],
    ] as const)
      for (const door of ["front", "back", "front"] as const)
        await compare.same(`cancelling ${name}, ${door}`, 200, cancelling(bench, job(name), caller), { door });

    const csv = ` NewPrice ,other,SELLERSKU,"listingId"\r\n12.5,,  A-1 ,\n , ,\r"1,000",x,"a ""b""\nc",lst_1,more\n0.00\n,,,${words}`;
    const long = "x".repeat(2_000);
    const shapes: readonly (readonly [name: string, sent: Sent])[] = [
      [
        "rows",
        {
          body: {
            rows: [
              { sellerSku: ` ${words} `, newPriceAmount: 12.5, more: 1 },
              { sellerSku: 5, listingId: "lst_1", newPriceAmount: "007.5" },
              null,
              5,
              [],
              { listingId: "lst_2", newPriceAmount: 1e21 },
              { listingId: "lst_2", newPriceAmount: 1e-7 },
              { listingId: "lst_2", newPriceAmount: "-0" },
              { listingId: "lst_2", newPriceAmount: " 9999999999.99\u00a0" },
              { listingId: "lst_2", newPriceAmount: "10000000000" },
              { listingId: "lst_2", newPriceAmount: "\u0661" },
              { listingId: "lst_2", newPriceAmount: true },
            ],
            sourceFilename: words,
          },
        },
      ],
      ["a file in JSON", { body: { csvText: csv, rows: [{}], sourceFilename: 5 } }],
      ["a file without columns", { body: { csvText: "a,b\n1,2", sourceFilename: "" } }],
      ["a file after its mark", { body: { csvText: "\ufeffsellerSku,newPrice\nA,1" } }],
      [
        "a form with a file",
        {
          type: form,
          body: parts(['name="csvText"', "x"], ['name="file"; filename="a%22b é.csv"\r\nContent-Type: text/csv', csv]),
        },
      ],
      [
        "a form with a file that has a mark",
        { type: form, body: parts(["name=file; filename=a.csv", "\ufeffsellerSku,newPrice\nA,1"]) },
      ],
      [
        "a form with a text",
        {
          type: `${form}; charset=utf-8`,
          body: parts(['name="csvText"', csv], ['name="sourceFilename"', ` ${words} `]),
        },
      ],
      [
        "a form with a file that is a text",
        { type: form, body: parts(['name="file"', csv], ['name="csvText"', "listingId\nlst_1"]) },
      ],
      [
        "more than a megabyte",
        {
          body: { rows: Array.from({ length: 700 }, (_, n) => ({ sellerSku: `${long}${n}`, newPriceAmount: n / 4 })) },
        },
      ],
      ["a row with a trace", { body: one, headers: { traceparent: `00-${callersTrace}-00f067aa0ba902b7-01` } }],
    ];
    for (const [n, [name, body]] of shapes.entries()) {
      const answers = await compare.same(`an upload of ${name}`, 202, send(bench, body), { door: doors[n % 2]! });
      await read(`an upload of ${name}`, answers);
      await compare.same(`another beside ${name}`, 400, send(bench, { body: one }));
      await cancel(`an upload of ${name}`, answers);
    }

    // Zeros behind the cents are not kept, and a third decimal is refused in words of its own.
    const prices = Object.values(written).flatMap((of) => Object.keys(of));
    const right = Object.entries(written).flatMap(([how, of]) =>
      Object.entries(of).map(([price, kept]) => {
        const words = { taken: "", finer: "has more than two decimals.", refused: "is not a valid positive" }[how]!;
        return [kept ?? price, words === "" ? null : `New price '${price}' ${words}`] as const;
      }),
    );
    for (const [n, [name, body]] of (
      [
        ["rows", { rows: prices.map((newPriceAmount) => ({ sellerSku: "A", newPriceAmount })) }],
        ["a file", { csvText: ["sellerSku,newPrice", ...prices.map((price) => `A,"${price}"`)].join("\n") }],
      ] as const
    ).entries()) {
      const what = `prices with four decimals in ${name}`;
      const answers = await compare.same(what, 202, send(bench, { body }), { door: doors[n % 2]! });
      await read(what, answers);
      for (const side of sides) {
        const { rows } = await bench.databases.on(side, "pricing").query<{ kept: string; refusal: string | null }>(
          `SELECT line->>'newPriceAmount' AS kept, line->'validationErrors'->>0 AS refusal
               FROM (SELECT rows FROM ${inputs} ORDER BY created_at DESC LIMIT 1) AS input, jsonb_array_elements(input.rows) AS line
              ORDER BY (line->>'rowNumber')::integer`,
        );
        const isRight = ({ kept, refusal }: (typeof rows)[number], i: number) =>
          kept === right[i]?.[0] &&
          (right[i][1] === null ? refusal === null : refusal?.startsWith(right[i][1]) === true);
        const odd = rows.filter((row, i) => !isRight(row, i));
        compare.note(`${what}, ${side}`, rows.length === right.length && !odd.length ? null : JSON.stringify(odd));
      }
      await cancel(what, answers);
    }
    // So the same rows with and without them are one request.
    for (const [n, first] of doors.entries()) {
      const key = keyOf(`cents ${n}`);
      const priced = (newPriceAmount: string) => ({ body: { rows: [{ sellerSku: "A", newPriceAmount }] }, key });
      const answers = await compare.same(`cents, ${first}`, 202, send(bench, priced("0.3500")), { door: first });
      for (const door of doors) {
        const { native } = await compare.same(`cents again, ${first}, ${door}`, 202, send(bench, priced("0.35")), {
          door,
        });
        const isOne = native.json<{ jobId: string }>().jobId === idOf(answers)("native");
        compare.note("cents", isOne ? null : "have two jobs");
      }
      await cancel(`cents, ${first}`, answers);
    }

    // The first request with a key is the only one, whichever host has it.
    for (const [n, first] of doors.entries()) {
      const key = keyOf(first);
      const answers = await compare.same(`a key, ${first}`, 202, send(bench, { body: one, key }), { door: first });
      const same = { body: { ...one, sourceFilename: "another.csv" }, key };
      const again = async (when: string) => {
        for (const door of doors) {
          const { native } = await compare.same(`the key ${n} ${when}, ${door}`, 202, send(bench, same), { door });
          compare.note(
            "a key",
            native.json<{ jobId: string }>().jobId === idOf(answers)("native") ? null : "has two jobs",
          );
          await compare.same(`the key ${n} for other rows ${when}, ${door}`, 409, send(bench, { body: other, key }), {
            door,
          });
        }
      };
      await again("again");
      await cancel(`a key, ${first}`, answers);
      await again("after its end");
    }
    // A stranger's key is another one.
    const strange = await compare.same(
      "a stranger's key",
      202,
      send(bench, { body: other, key: keyOf("front") }, "stranger"),
    );
    await compare.same("a stranger's upload, by the owner", 400, of(strange, "/cancel", "owner", { method: "POST" }));
    await cancel("a stranger's upload", strange, "stranger");

    // What the worker does with an upload that either host took.
    const rows = [
      { listingId: listed[0], newPriceAmount: "5.25" },
      { listingId: "lst_nobody", newPriceAmount: "5.25" },
      { listingId: listed[1], newPriceAmount: 6 },
      { sellerSku: words, newPriceAmount: "7" },
      { listingId: listed[2], newPriceAmount: "8.5" },
      { listingId: listed[2], newPriceAmount: "0" },
    ];
    for (const door of doors) {
      const name = `an upload that is worked, ${door}`;
      const answers = await compare.same(name, 202, send(bench, { body: { rows } }), { door });
      const done = await worked(bench);
      compare.note(name, done.join() === "1,1" ? null : `is done ${done.join()} times`);
      await read(name, answers);
      await compare.same(`${name}, cancelled too late`, 400, of(answers, "/cancel", "owner", { method: "POST" }));
    }
    // One that is cancelled while a price is on its way: the worker says later what became of it.
    await ruled(bench, { chunkSize: 2 });
    for (const door of doors) {
      const name = `an upload that is cancelled at work, ${door}`;
      const answers = await compare.same(name, 202, send(bench, { body: { rows } }), { door });
      await worked(bench, 2, async () => {
        await read(`${name}, before`, answers);
        await compare.same(name, 200, of(answers, "/cancel", "owner", { method: "POST" }), { door });
        await read(`${name}, after`, answers);
      });
      await read(`${name}, settled`, answers);
      await compare.same(`${name}, again`, 200, of(answers, "/cancel", "owner", { method: "POST" }), { door });
      await read(`${name}, settled again`, answers);
    }
  });
  compare.note(
    "the workers",
    heard.native.length === heard.typescript.length
      ? null
      : `are woken ${heard.typescript.length} and ${heard.native.length} times`,
  );
  for (const [n, told] of heard.typescript.entries())
    compare.note(`the workers, ${n}`, compare.twins.difference(told, heard.native[n] ?? ""));
  await ruled(bench);
  // One that was cancelled at work keeps when another worker could have had it. That is over when the rows are compared.
  await everywhere(
    bench,
    `SELECT pg_sleep(GREATEST(0, LEAST(4, EXTRACT(EPOCH FROM max(next_eligible_at) - now())))) FROM ${jobs}`,
  );
};

const crowded = 12;
const active = `payload->>'accountId' = '${accounts.owner}' AND status IN ('queued', 'running')`;

/** Ends what goes on for the owner, by the native host. */
async function ended(bench: Bench, name: string) {
  const { rows } = await bench.databases
    .on("native", "pricing")
    .query<{ job_id: string }>(`SELECT job_id FROM ${jobs} WHERE ${active}`);
  for (const { job_id: of } of rows)
    await bench.compare.alone(`the end of ${name}`, "native", cancelling(bench, `${bulk}/jobs/${of}`), "front", 200);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const times = <T>(of: (n: number) => T) => Array.from({ length: crowded }, (_, n) => of(n));
  const counts = () => Promise.all([jobs, events, inputs].map((table) => count(bench, table)));
  const added = async (name: string, before: readonly number[], expected: readonly number[]) => {
    for (const [index, now] of (await counts()).entries())
      must(`${name}: ${[jobs, events, inputs][index]}`, now - before[index]!, expected[index]!);
  };
  const statuses = (answers: readonly Readonly<{ status: number }>[], status: number) =>
    answers.filter((answer) => answer.status === status).length;

  let before = await counts();
  const key = keyOf("of a crowd");
  const same = await atOnce(
    bench,
    "one key many times",
    [202],
    times(() => send(bench, { body: one, key })),
  );
  must("one key", new Set(same.map((answer) => answer.json<{ jobId: string }>().jobId)).size, 1);
  await added("one key", before, [1, 1, 1]);
  const [first] = same;
  const path = `${bulk}/jobs/${first!.json<{ jobId: string }>().jobId}`;
  await atOnce(
    bench,
    "one cancelled many times",
    [200],
    times(() => cancelling(bench, path)),
  );
  must("one cancelled", await count(bench, jobs, active), 0);
  await added("one cancelled", before, [1, 2, 1]);

  before = await counts();
  const single = await atOnce(
    bench,
    "uploads without a key",
    [202, 400],
    times(() => send(bench, { body: one })),
  );
  must("uploads without a key", statuses(single, 202), 1);
  await added("uploads without a key", before, [1, 1, 1]);
  await ended(bench, "uploads without a key");

  const unlike = await atOnce(
    bench,
    "one key for two lists",
    [202, 409],
    times((n) => send(bench, { body: n % 4 < 2 ? one : other, key: keyOf("of two lists") })),
  );
  must("one key for two lists", statuses(unlike, 202), crowded / 2);
  must("one key for two lists, its job", await count(bench, jobs, active), 1);
  await ended(bench, "one key for two lists");

  await everywhere(bench, `DELETE FROM ${buckets}`);
  await ruled(bench, { createJobRateLimitMax: 5 });
  const limited = await atOnce(
    bench,
    "uploads up to the limit",
    [202, 400, 429],
    times(() => send(bench, { body: one })),
  );
  must("uploads over the limit", statuses(limited, 429), crowded - 5);
  await ruled(bench);
  await ended(bench, "uploads up to the limit");
}

const taken: Caught = { table: jobs, on: `BEFORE INSERT ON ${jobs}`, when: "true" };
const stopped: Caught = { table: jobs, on: `BEFORE UPDATE ON ${jobs}`, when: "NEW.status = 'failed'" };
/** The commit itself, once all is written. */
const committing = (event: "INSERT" | "UPDATE", when: string): Caught => ({
  table: jobs,
  on: `AFTER ${event} ON ${jobs} DEFERRABLE INITIALLY DEFERRED`,
  when,
  kind: "CONSTRAINT",
});

/** The host dies before an upload or its end is committed, or as it is, and the caller asks again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  for (const [name, write, isStored] of [
    ["before an upload is written", taken, false],
    ["as an upload is committed", committing("INSERT", "true"), true],
  ] as const) {
    const before = await count(bench, jobs);
    const ask = send(bench, { body: one, key: keyOf(isStored ? "stored" : "lost") });
    await strike(bench, "pricing", name, ask, write, isStored);
    must(name, (await count(bench, jobs)) - before, isStored ? 1 : 0);
    const ids = new Set<string>();
    for (const door of doors) {
      const answer = await compare.alone(`${name}, again`, "native", ask, door, 202);
      ids.add(answer.json<{ jobId: string }>().jobId);
    }
    must(`${name}, its jobs`, ids.size, 1);
    const [own] = ids;
    must(`${name}, after all`, (await count(bench, jobs)) - before, 1);
    must(`${name}, its events`, await count(bench, events, `job_id = '${own}'`), 1);

    const ending = cancelling(bench, `${bulk}/jobs/${own}`);
    const [when, end] = isStored
      ? ["as an end is committed", committing("UPDATE", "NEW.status = 'failed'")]
      : ["before an end is written", stopped];
    await strike(bench, "pricing", when, ending, end, isStored);
    must(when, await count(bench, jobs, active), isStored ? 0 : 1);
    // The rows of an upload end with it, or not at all.
    must(`${when}, its rows`, await count(bench, "pricing_bulk_reprice_rows", `job_id = '${own}'`), isStored ? 1 : 0);
    for (const door of doors) await compare.alone(`${when}, again`, "native", ending, door, 200);
    must(`${when}, its events`, await count(bench, events, `job_id = '${own}'`), 2);
    must(`${when}, after all`, await count(bench, jobs, active), 0);
  }
}
