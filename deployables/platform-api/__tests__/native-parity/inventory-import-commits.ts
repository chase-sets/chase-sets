import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Answers, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { blocking, waiting } from "./identity-attempts";
import { files, job } from "./inventory-file-reads";
import { batches, batchId } from "./inventory-files";
import { locations } from "./inventory-fixtures";
import { filed, next, place, setting, single, unchanged, unlogged, type Made } from "./inventory-import-rows";
import { count, finished, says } from "./inventory-locations";
import { cards, raw, type Row } from "./inventory-words";

const [title, sku] = unlogged;
const noName = "A caller-created Inventory mutation attempt is required.";
const notFound = "Import batch not found.";
const nothing = "Import batch has no accepted rows waiting to commit.";
const running = "Import commit is already running.";
const unchecked = "Import validation must finish before committing rows.";

type Sent = Readonly<{ body?: unknown; attempt?: string | null; caller?: CallerName }>;
function commit({ at }: Bench, batch: string, { body = "", attempt = next(), caller = "owner" }: Sent = {}) {
  const headers: Readonly<Record<string, string>> = attempt === null ? {} : { "Inventory-Mutation-Attempt": attempt };
  return at(`${files}/${batch}/commit`, caller, { method: "POST", body, headers });
}

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql, [...values]);
};

/** A row that adds to stock. */
const adding = (of: number, at: number, quantity: number, change: Row = {}) =>
  setting(of, at, quantity, { quantity_mode: "add", set_quantity: null, quantity_delta: quantity, ...change });
/** A row that waits for its seller. */
const left: Row = { status: "rejected", resolution_status: "unresolved" };

type File = Readonly<{ source?: string; mode?: "add" | "replace"; says?: Row; batch?: Row }>;
/** Stores a file of these rows on both sides, counted as its check counts them. */
function ready(bench: Bench, [row, ...others]: readonly [Row, ...Row[]], { batch, ...file }: File = {}) {
  const of = (...states: readonly string[]) =>
    [row, ...others].filter(({ status }) => states.includes(String(status))).length;
  const counts = {
    accepted_count: of("accepted", "committed"),
    rejected_count: of("rejected"),
    committed_count: of("committed"),
  };
  return filed(bench, { ...file, row, others, batch: { ...counts, ...batch } });
}
export const plain = (bench: Bench) => ready(bench, [adding(cards.plain, locations.main, 2)]);

const jobsOf = (batch: string) => `inventory_import_batch_jobs WHERE payload->>'batchId' = '${batch}'`;
/** What a file that is not put into stock leaves: neither a receipt nor work. */
const untouched = async (bench: Bench, name: string, during: () => Promise<unknown>) => {
  const kept = async () =>
    [await count(bench, "inventory_import_batch_jobs"), await count(bench, "inventory_import_commit_inputs")].join();
  const before = await kept();
  await unchanged(bench, name, during);
  const after = await kept();
  bench.compare.note(name, before === after ? null : `left work: ${before} is ${after}`);
};

/** The file and the work are told as they are now. */
async function follow({ compare, at }: Bench, name: string, batch: string, answers: Answers) {
  const made = (side: Side) => answers[side].json<Readonly<{ jobId: string }>>().jobId;
  await compare.same(`${name}: its work`, 200, (side) => at(`${files}/jobs/${made(side)}`, "owner"));
  await compare.same(`${name}: the file`, 200, at(`${files}/${batch}`, "owner"));
}

export async function refused(bench: Bench) {
  const { compare } = bench;
  const made = await plain(bench);
  await untouched(bench, "files that are not put into stock", async () => {
    for (const [name, attempt] of [
      ["without an attempt", null],
      ["with an attempt that is no name", "again"],
      ["with an attempt of nothing", ""],
    ] as const) {
      const text = `a file ${name}`;
      says(bench, text, await compare.same(text, 400, commit(bench, made.batch, { attempt })), noName);
    }
    for (const [name, n, word] of [
      ["there is not", 999, notFound],
      ["of a stranger", batches.ofStranger, notFound],
      ["that expired", batches.expired, "Import batch expired; create a new import from the source."],
      ["that is still read", batches.validating, unchecked],
      ["that could not be read", batches.failed, unchecked],
      ["that was asked for and never ended", batches.ambiguous, unchecked],
      ["that is being put into stock", batches.committing, running],
      ["that is in stock", batches.committed, nothing],
      ["without rows", batches.uploaded, nothing],
      ["without a row that can be", batches.fromList, nothing],
      ["a connector sent", batches.shadow, "It is never applied."],
      ["a connector sent before", batches.replacedShadow, "It is never applied."],
    ] as const) {
      const text = `a file ${name}`;
      says(bench, text, await compare.same(text, 400, commit(bench, batchId(n))), word);
    }
    const odd = `${made.batch}%20`;
    says(bench, "a file with a space", await compare.same("a file with a space", 400, commit(bench, odd)), notFound);
  });
}

export async function callers(bench: Bench) {
  const { compare } = bench;
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const status = refusal(caller, "inventory.manage") ?? 400;
    const ask = commit(bench, batchId(999), { caller: name as CallerName });
    await compare.same(`a file put into stock by ${name}`, status, ask);
  }
  const { batch } = await plain(bench);
  const strange = commit(bench, batch, { caller: "stranger" });
  says(bench, "a file by a stranger", await compare.same("a file by a stranger", 400, strange), notFound);
  await compare.same("a file by a colleague", 202, commit(bench, batch, { caller: "manager" }));
}

/** What a row can hold, and what nobody should have stored. */
const full = adding(cards.whole, locations.main, 3, {
  raw_row: {
    "Product Name": title,
    "Seller SKU": sku,
    acquisitionCostCurrencyCode: "USD",
    listingPriceCurrencyCode: "USD",
    a: [null, 1.5],
    b: { z: 1, a: true },
  },
  external_reference: { provider: "tcgplayer", key: "sku:1" },
  source_price_amount: "4.50",
  selected_options: JSON.stringify(raw),
  acquisition_occurred_at: "2026-11-01T10:00:00.123456Z",
  acquisition_cost_amount: "1.05",
  seller_sku: sku,
  listing_price_amount: "12.50",
  listing_quantity_cap: 1,
  row_note: title,
});
const damaged = adding(cards.whole, locations.main, 3, {
  raw_row: "[]",
  external_reference: '"text"',
  selected_options: "{}",
  validation_errors: "{}",
  acquisition_occurred_at: "1899-12-31T23:59:59Z",
});
const numbers = '{"pendingQuantityDelta": 1.0, "b": 1e3, "a": 0.1000, "z": {"b": -0.0, "a": 12345678901234567890}}';

export async function asked(bench: Bench) {
  const { compare, databases } = bench;
  for (const [name, rows, file = {}] of [
    ["of one row", [adding(cards.plain, locations.main, 2)]],
    ["whose rows say all they can", [full, adding(cards.plain, locations.side, 1), left]],
    ["with columns nobody can read", [damaged, { ...damaged, raw_row: '"text"', selected_options: "[null, 7]" }]],
    ["with numbers in other words", [{ ...full, raw_row: numbers }]],
    [
      "of which some is in stock",
      [
        {
          ...full,
          status: "committed",
          committed_inventory_item_id: id("inv", 1),
          committed_at: "2026-12-01T10:00:00Z",
        },
        adding(cards.plain, locations.main, 1),
        left,
      ],
    ],
    [
      "that sets stock",
      [setting(cards.accented, locations.bare, 4), setting(cards.plain, locations.bare, 0)],
      { mode: "replace" },
    ],
    ["of another marketplace", [full], { source: "shopify-csv" }],
    ["counted as more than it has", [full], { batch: { accepted_count: 5, total_count: 7 } }],
  ] as const satisfies readonly (readonly [string, readonly [Row, ...Row[]], File?])[]) {
    const { batch } = await ready(bench, rows, file);
    await follow(bench, name, batch, await compare.same(`a file ${name}`, 202, commit(bench, batch)));
    const again = `a file ${name}, asked for anew`;
    says(bench, again, await compare.same(again, 400, commit(bench, batch)), running);
  }
  await compare.same("the first file", 202, commit(bench, batchId(batches.partial)));

  // Nothing of the body is looked at.
  for (const body of ["{", "null", "[1]", { accountId: accounts.stranger, batchId: batchId(999) }]) {
    const { batch } = await plain(bench);
    await compare.same(`a file with ${JSON.stringify(body)}`, 202, commit(bench, batch, { body }));
  }

  // The native host has no room for the last, and leaves it to the TypeScript API.
  for (const [many, relayed] of [
    [1_100, false],
    [8_000, true],
  ] as const) {
    const name = `a file of ${many} rows`;
    const { batch, row } = await ready(bench, [full], { batch: { accepted_count: many, total_count: many } });
    await everywhere(
      bench,
      `INSERT INTO inventory_import_batch_rows
        SELECT (jsonb_populate_record(row, jsonb_build_object(
          'row_id', row.row_id || '-' || lpad(n::text, 5, '0'), 'row_number', n, 'row_fingerprint', 'native-csv|' || n))).*
        FROM inventory_import_batch_rows row, generate_series(2, ${many}) n WHERE row.row_id = $1`,
      [row],
    );
    const { native } = await compare.same(name, 202, commit(bench, batch), { relayed });
    const { jobId, progress } = native.json<Readonly<{ jobId: string; progress: Readonly<{ total: number }> }>>();
    compare.note(name, progress.total === many ? null : `counts ${progress.total}`);
    const { rows } = await databases.on("native", "inventory").query<{
      units: number;
    }>("SELECT count(*)::int AS units FROM inventory_import_batch_work_units WHERE job_id = $1", [jobId]);
    compare.note(`${name}: work`, rows[0]?.units === many ? null : `is ${rows[0]?.units}`);
  }
}

/** Rows that set stock, where stock or the file changed after its check. */
export async function planned(bench: Bench) {
  const { compare } = bench;
  const at = (quantity: number, change: Row = {}) => setting(cards.accented, locations.side, quantity, change);
  const several = (quantity: number) =>
    setting(cards.plain, locations.main, quantity, {
      catalog_item_id: single,
      product_id: `${single}::form:raw|condition:nm|grade:-`,
      selected_options: JSON.stringify(raw),
    });
  const slab = [
    { dimensionId: "form", optionId: "slab" },
    { dimensionId: "grade", optionId: "ten" },
  ];
  const graded = (change: Row = {}) =>
    setting(cards.plain, locations.bare, 1, {
      catalog_item_id: single,
      product_id: `${single}::form:slab|condition:-|grade:ten`,
      selected_options: JSON.stringify(slab),
      ...change,
    });
  const ebay = { "Item number": "1003", "Available quantity": "1", "Current price": "9", Currency: "USD" };
  const certificate = { ...ebay, "Professional Grader": "PSA", "Certification Number": "7102" };
  const fine = adding(cards.plain, locations.side, 1);

  for (const [name, rows, source] of [
    ["one stock twice", [at(4), fine, at(2)]],
    ["stock of several items", [fine, several(4)]],
    ["graded cards twice", [graded(), graded(), fine]],
    ["graded cards of eBay twice", [graded({ raw_row: ebay }), graded({ raw_row: certificate }), fine], "ebay-csv"],
  ] as const satisfies readonly (readonly [string, readonly [Row, ...Row[]], string?])[]) {
    const file = { mode: "replace", ...(source ? { source } : {}) } as const;
    const { batch } = await ready(bench, rows, file);
    const title = `a file that sets ${name}, beside a row that can be`;
    await follow(bench, title, batch, await compare.same(title, 202, commit(bench, batch)));

    const alone = rows.filter((row) => row !== fine) as unknown as readonly [Row, ...Row[]];
    const made = await ready(bench, alone, file);
    await untouched(bench, `a file that sets ${name}`, async () => {
      const refusedText = `a file that sets only ${name}`;
      await compare.same(refusedText, 400, commit(bench, made.batch));
      const still = `inventory_import_batch_rows WHERE batch_id = '${made.batch}' AND status = 'accepted'`;
      for (const side of sides)
        compare.note(
          `${refusedText}, ${side}`,
          (await count(bench, still, side)) === alone.length ? null : "refused a row for good",
        );
    });
  }
  for (const [name, rows] of [
    ["one stock twice to the same", [at(0), at(0)]],
    ["one stock beside a refused row", [at(4), at(2, left)]],
    ["one stock beside a row that adds", [at(4), adding(cards.accented, locations.side, 2)]],
  ] as const satisfies readonly (readonly [string, readonly [Row, ...Row[]]])[]) {
    const { batch } = await ready(bench, rows, { mode: "replace" });
    await compare.same(`a file that sets ${name}`, 202, commit(bench, batch));
  }
  const after = await ready(bench, [{ ...at(4), status: "committed" }, at(2), fine], { mode: "replace" });
  const text = "a file that sets what it has set";
  await follow(bench, text, after.batch, await compare.same(text, 202, commit(bench, after.batch)));
}

/** The same attempt again gets the same work, and leaves nothing more. */
export async function repeated(bench: Bench) {
  const { compare } = bench;
  const [{ batch }, other, attempt] = [await plain(bench), await plain(bench), next()];
  const first = await compare.same("a file that is asked for", 202, commit(bench, batch, { attempt }));
  await untouched(bench, "a file asked for again", async () => {
    for (const door of ["front", "back"] as const) {
      const text = `the same attempt again, ${door}`;
      const again = await compare.same(text, 202, commit(bench, batch, { attempt }), { door });
      compare.note(text, again.native.text === first.native.text ? null : "is told of other work");
      const mine = "Inventory mutation is not authorized.";
      for (const [name, file, caller, word] of [
        ["for another file", other.batch, "owner", "Inventory mutation"],
        ["by a colleague", batch, "manager", mine],
        ["by a stranger", batch, "stranger", mine],
      ] as const) {
        const title = `the same attempt ${name}, ${door}`;
        const ask = commit(bench, file, { attempt, caller });
        says(bench, title, await compare.same(title, 400, ask, { door }), word);
      }
      const title = `another attempt, ${door}`;
      says(bench, title, await compare.same(title, 400, commit(bench, batch), { door }), running);
    }
  });
  await compare.same("what became of it", 200, bench.at(`/mutation-attempts/${attempt}`, "owner"));

  // The workers ended without putting anything into stock, so it can be asked for anew. The old attempt still answers.
  const fail = "UPDATE inventory_import_batch_jobs SET status = 'failed' WHERE payload->>'batchId' = $1";
  await everywhere(bench, fail, [batch]);
  const told = await compare.same("the same attempt after its work failed", 202, commit(bench, batch, { attempt }));
  compare.note("the same attempt after its work failed", told.native.text === first.native.text ? null : "is another");
  await compare.same("a file whose work failed", 202, commit(bench, batch));
  await compare.same("work nobody asked for", 404, bench.at(job(998), "owner"));
}

const locked = ({ batch }: Made) => {
  const scope = `inventory-target:tnt_identity:${accounts.owner}:import-commit:${batch}`;
  return (client: PgPoolClient) => client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [scope]);
};

export async function heldUp(bench: Bench) {
  const { compare } = bench;
  const [made, attempt] = [await plain(bench), next()];
  // Only the native host says that another was first, and that the file can be asked for again.
  await blocking(
    bench,
    locked(made),
    async () => {
      const ask = commit(bench, made.batch, { attempt });
      const { text } = await compare.alone("a file held for long", "native", ask, "front", 409);
      compare.note("a file held for long", text.includes('"code":"conflict"') ? null : `says ${text}`);
    },
    "inventory",
  );
  await blocking(
    bench,
    locked(made),
    async (release) => {
      const waits = compare.same("a file held for a moment", 202, commit(bench, made.batch, { attempt }));
      await waiting(bench, "inventory");
      await release();
      await waits;
    },
    "inventory",
  );
}

const atItsJob: Caught = {
  table: "inventory_import_batch_jobs",
  on: "BEFORE INSERT ON inventory_import_batch_jobs",
  when: "NEW.job_kind = 'commit'",
};
const atItsUnits: Caught = {
  table: "inventory_import_batch_work_units",
  on: "BEFORE INSERT ON inventory_import_batch_work_units",
  when: "NEW.unit_kind = 'commit-row-v1'",
};
const atItsCommit: Caught = {
  ...atItsJob,
  kind: "CONSTRAINT",
  on: "AFTER INSERT ON inventory_import_batch_jobs DEFERRABLE INITIALLY DEFERRED",
};

/** The host dies before or while its work is committed, and the file is asked for again. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  const broken = await plain(bench);
  for (const [side, status] of [
    ["typescript", 400],
    ["native", 500],
  ] as const) {
    const undo = await trap(databases.on(side, "inventory"), true, atItsUnits);
    await compare.alone(
      `a file whose work cannot be stored, ${side}`,
      side,
      commit(bench, broken.batch),
      "front",
      status,
    );
    await undo();
  }
  await compare.same("a file whose work can be stored again", 202, commit(bench, broken.batch));

  for (const [word, write, isStored] of [
    ["at its job", atItsJob, false],
    ["at its units", atItsUnits, false],
    ["at its receipt", finished, false],
    ["at its commit", atItsCommit, true],
  ] as const) {
    const { batch } = await plain(bench);
    const ask = commit(bench, batch);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    await compare.alone(`a file cut off ${word}, on the other side`, "typescript", ask, "front", isStored ? 202 : 400);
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
      const isKept = (await count(bench, jobsOf(batch), side)) === 1;
      compare.note(`a file cut off ${word}, ${side}`, isKept === isStored ? null : "is the other way round");
    }
    for (const door of ["front", "back"] as const)
      await compare.same(`a file cut off ${word}, again, ${door}`, 202, ask, { door });
    for (const side of sides)
      compare.note(
        `a file cut off ${word}, in the end, ${side}`,
        (await count(bench, jobsOf(batch), side)) === 1 ? null : "has no work or twice",
      );
  }
}

const crowded = 12;

/** Many at once, half of them at either host. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const many = (ask: () => Ask) => Array.from({ length: crowded }, () => ask());
  for (let n = 0; n < 3; n += 1) {
    const [one, attempt] = [await plain(bench), next()];
    const once = many(() => commit(bench, one.batch, { attempt }));
    const same = await atOnce(bench, "one attempt many times", [202], once);
    must("one attempt many times: answers", new Set(same.map(({ text }) => text)).size, 1);
    must("one attempt many times: work", await count(bench, jobsOf(one.batch)), 1);

    const other = await plain(bench);
    const each = many(() => commit(bench, other.batch));
    const answers = await atOnce(bench, "one file many times", [202, 400], each);
    must("one file many times: answers", answers.filter(({ status }) => status === 202).length, 1);
    must("one file many times: work", await count(bench, jobsOf(other.batch)), 1);
  }
}
