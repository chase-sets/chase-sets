import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { sides } from "./databases";
import { expected } from "./payments-reads";
import { uploads } from "./pricing-fixtures";
import { bulk, job } from "./pricing-reads";
import { ago, day, hour } from "./times";

const template = `${bulk}/template.csv`;
const results = (path: string) => `${path}/results.csv`;
/** More rows than two pages of the file have. */
const many = 4_321;
/** Uploads of many rows: one that goes on, and two that an older release ended without a result for each. */
const long = { running: id("job", 901), ended: id("job", 902), untold: id("job", 903) } as const;
const of = (name: keyof typeof long) => results(`${bulk}/jobs/${long[name]}`);

/** The file a seller fills in, and what became of the rows of one they sent. */
export async function files(bench: Bench) {
  const { compare, databases, at } = bench;
  await everyCaller(bench, "nothing", [["GET", template, 200]]);
  await everyCaller(bench, "listings.manage", [["GET", results(`${bulk}/jobs/${id("job", 999)}`), 404]]);
  for (const [name, { of: owner }] of Object.entries(uploads))
    await compare.same(`the results ${name}`, owner === undefined ? 200 : 404, at(results(job(name)), "owner"));
  await compare.same("a stranger's own results", 200, at(results(job("of a stranger")), "stranger"));
  await compare.same("another's results", 404, at(results(job("done")), "stranger"));
  await compare.same("results by a query", 200, at(`${results(job("done"))}?limit=1`, "owner"));

  for (const side of sides) {
    const db = databases.on(side, "pricing");
    for (const [name, jobId] of Object.entries(long)) {
      const ended = name !== "running";
      await insert(db, "pricing_bulk_reprice_jobs", {
        job_id: jobId,
        // An account has one upload of the usual kind at a time.
        job_kind: "read-by-parity",
        status: ended ? "completed" : "running",
        payload: { accountId: accounts.stranger, rowCount: many, inputId: `input-${name}` },
        progress: { phase: "completed", completed: many, total: many, message: null, returnedAttempts: 1 },
        result: ended ? { applied: 0, unchanged: 0, failed: 0, unconfirmed: many, total: many } : null,
        event_context: {},
        next_eligible_at: ago(-365 * day),
        created_at: ago(3 * hour),
        started_at: ago(2 * hour),
        completed_at: ended ? ago(hour) : null,
        updated_at: ago(hour),
      });
      // Numbered as the lines of a file are, with gaps where a line was empty.
      await db.query(
        `INSERT INTO pricing_bulk_reprice_job_inputs (input_id, account_id, rows, row_count, created_at)
           SELECT $1, $2, jsonb_agg(jsonb_build_object(
               'rowNumber', n * 2, 'sellerSku', CASE WHEN n % 4 > 0 THEN '=sku-' || n END,
               'listingId', CASE WHEN n % 4 = 0 THEN 'lst_' || n END,
               'newPriceAmount', (ARRAY['5', '12.5', '007.25', '5.123', 'five', '99999999999999.99', NULL])[1 + n % 7],
               'validationErrors', CASE WHEN n % 7 > 2 THEN '["It is \\"no\\" price.", "Really,\\nnot."]'::jsonb
                 ELSE '[]' END) ORDER BY n), ${many}, now()
           FROM generate_series(1, ${many}) AS n`,
        [`input-${name}`, accounts.stranger],
      );
      if (name === "untold") continue;
      await db.query(
        `INSERT INTO pricing_bulk_reprice_rows (job_id, row_number, seller_sku, listing_id, requested_price_amount,
             resolved_listing_id, previous_price_amount, outcome, error_message, updated_at)
           SELECT $1, n * 2, (ARRAY['+a', '-a', '@a', E'\\ta', E'\\ra', E'\\na', ' =a', 'a"b,c', NULL])[1 + n % 9],
             NULL, n / 100.0, 'lst_' || n, CASE WHEN n % 2 = 0 THEN n / 10.0 END,
             (ARRAY['applied', 'unchanged', 'failed', 'unconfirmed'])[1 + n % 4],
             CASE WHEN n % 4 > 1 THEN 'It says "no",' || E'\\r\\n' || 'or so: é 🐉' END, now()
           FROM generate_series(1, ${many}) AS n WHERE $2 OR n % 3 > 0`,
        [jobId, !ended],
      );
    }
  }
  for (const name of ["running", "ended", "untold"] as const) {
    const { native } = await compare.same(`many results, ${name}`, 200, at(of(name), "stranger"));
    const told = () => native.text.match(/^\d+,/gmu)?.length;
    // Of one that goes on, only what is known is told.
    expected(
      bench,
      `many results, ${name}`,
      native,
      told,
      name === "running" ? many - Math.floor((many + 1) / 4) : many,
    );
  }
  await compare.same("the head of many results", 200, at(of("ended"), "stranger", { method: "HEAD" }));
  for (const side of sides) {
    const db = databases.on(side, "pricing");
    for (const table of ["pricing_bulk_reprice_rows", "pricing_bulk_reprice_jobs"])
      await db.query(`DELETE FROM ${table} WHERE job_id = ANY($1)`, [Object.values(long)]);
    await db.query("DELETE FROM pricing_bulk_reprice_job_inputs WHERE input_id = ANY($1)", [
      Object.keys(long).map((name) => `input-${name}`),
    ]);
  }
}
