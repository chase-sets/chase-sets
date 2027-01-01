import { request as httpRequest } from "node:http";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { sides } from "./databases";
import { publicHost } from "./hosts";
import { files, records } from "./inventory-file-reads";
import { card, cards, product, words } from "./inventory-words";
import { expected } from "./payments-reads";

const template = `${files}/templates/native-csv`;
const stock = `${files}/exports/native-csv`;
const record = `${records}/template.csv`;
/** More items than two pages of the file have. */
const many = 4_321;
/** What has to stand between quotes. */
const written = `=1+"2",\r\n${words}`;

/** The files of a seller's stock, and those they fill in. */
export async function exports(bench: Bench) {
  const { compare, databases, at } = bench;
  const everywhere = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "inventory").query(sql, [...values]);
  };
  await everyCaller(bench, "inventory.view", [
    ["GET", template, 200],
    ["GET", stock, 200],
    ["GET", record, 200],
  ]);
  // A file has no pages.
  await compare.same("a file by a query", 200, at(`${stock}?limit=1&offset=ten`, "owner"));
  await compare.same("a file that is none", 404, at(`${files}/exports/other-csv`, "owner"), { relayed: true });
  const { native: own } = await compare.same("an owner's stock", 200, at(stock, "owner"));
  expected(bench, "an owner's stock", own, () => own.text.includes("option:unreadable"), true);
  const { native: other } = await compare.same("a stranger's stock", 200, at(stock, "stranger"));
  expected(bench, "a stranger's stock", other, () => other.text.split("\n").length, 2);
  const { native: none } = await compare.same("no stock", 200, at(stock, "recovery"));
  expected(bench, "no stock", none, () => none.text.split("\n").length, 1);

  for (const side of sides) {
    const db = databases.on(side, "inventory");
    for (const [n, name] of [
      [801, written],
      [802, "a"],
    ] as const)
      await insert(db, "inventory_storage_locations", {
        storage_location_id: id("loc", n),
        account_id: accounts.recovery,
        name,
        ship_from_code: "SF",
        ship_from_address: "{}",
        updated_at: "2026-12-01T10:00:00Z",
      });
    // Two of one time each, so a page ends between two that only their ids tell apart.
    await db.query(
      `INSERT INTO inventory_items (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id,
           total_quantity, last_stream_version, created_at, updated_at, selected_options, acquisition_cost_amount,
           acquisition_cost_currency_code)
         SELECT 'itm_many_' || lpad((n * 7 % ${many})::text, 5, '0'), $1, $2 || n, $3, $4, n % 5, 1, now(),
           '2026-12-01T10:00:00Z'::timestamptz - ((n + 1) / 2) * interval '1 second',
           CASE n % 6
             WHEN 0 THEN '[]'::jsonb
             WHEN 1 THEN '[{"dimensionId":"form","optionId":"r,\\"aw"}]'::jsonb
             WHEN 2 THEN '[{"dimensionId":" finish ","optionId":"foil"},{"dimensionId":"form","optionId":"slab"}]'::jsonb
             WHEN 3 THEN '[{"dimensionId":"form","optionId":"a"},{"dimensionId":"form","optionId":"b","more":1}]'::jsonb
             WHEN 4 THEN '[{"dimensionId":"form"},{"dimensionId":"condition","optionId":" "},7]'::jsonb
             ELSE '{"dimensionId":"a b"}'::jsonb
           END,
           CASE WHEN n % 2 = 0 THEN n / 100.0 END, CASE WHEN n % 2 = 0 THEN 'USD' END
         FROM generate_series(0, ${many - 1}) AS n`,
      [accounts.recovery, card(cards.whole), product(cards.whole), id("loc", 802)],
    );
  }
  const { native: long } = await compare.same("a stock of many pages", 200, at(stock, "recovery"));
  expected(bench, "a stock of many pages", long, () => long.text.split("\n").length, many + 1);
  await compare.same("the head of many pages", 200, at(stock, "recovery", { method: "HEAD" }));
  const { native: places } = await compare.same("places with odd names", 200, at(template, "recovery"));
  expected(bench, "places with odd names", places, () => places.text.includes('"Example for =1+""2"",'), true);

  // The choice of the very last item has a column as well.
  await everywhere(
    "UPDATE inventory_items SET selected_options = $1, updated_at = '2020-01-01T00:00:00Z' WHERE item_id = $2",
    ['[{"dimensionId":"late","optionId":"é"}]', "itm_many_00007"],
  );
  const { native: last } = await compare.same("an option that comes last", 200, at(stock, "recovery"));
  const columns = () => last.text.split("\n", 1)[0]!.includes("option:late");
  expected(bench, "an option that comes last", last, columns, true);

  // What the native host would have to hold for the file is too much, so it leaves the file to the other.
  const options = `jsonb_build_array(jsonb_build_object('dimensionId', 'form', 'optionId', repeat(right(item_id, 1), 400000)))`;
  const wide = "item_id LIKE 'itm_many_0000%' AND item_id < 'itm_many_00005'";
  await everywhere(`UPDATE inventory_items SET selected_options = ${options} WHERE ${wide}`);
  await compare.same("options too large to hold", 200, at(stock, "recovery"), { relayed: true });
  await everywhere(`UPDATE inventory_items SET selected_options = '[]' WHERE ${wide}`);
  await everywhere("UPDATE inventory_items SET item_id = item_id || repeat('x', 300) WHERE item_id LIKE 'itm_many_%'");
  await compare.same("too many ids to hold", 200, at(stock, "recovery"), { relayed: true });
  await bench.restart({ PLATFORM_API_NATIVE_ANSWERS_MIB: "256" });
  await compare.same("as many ids where there is more memory", 200, at(stock, "recovery"));
  await bench.restart();
  await everywhere("UPDATE inventory_items SET item_id = left(item_id, 14) WHERE item_id LIKE 'itm_many_%'");
  await anItemThatGoes(bench);
  await everywhere("DELETE FROM inventory_items WHERE item_id LIKE 'itm_many_%'");
  await everywhere("DELETE FROM inventory_storage_locations WHERE storage_location_id = ANY($1)", [
    [id("loc", 801), id("loc", 802)],
  ]);
}

/** A file whose last item is removed while its caller has only begun to read ends before its end. */
async function anItemThatGoes({ at, databases, native }: Bench) {
  const db = databases.on("native", "inventory");
  // Far more than the buffers between the host and a caller who doesn't read take.
  const place = "'loc_' || repeat('x', 3000)";
  await db.query(`UPDATE inventory_items SET catalog_catalog_item_id = ${place} WHERE item_id LIKE 'itm_many_%'`);
  const { path, headers } = at(stock, "recovery");
  const ended = await new Promise<Readonly<{ isWhole: boolean; bytes: number }>>((resolve, reject) => {
    const asked = httpRequest(
      { host: "127.0.0.1", port: native().port, agent: false, path, headers: { ...headers, host: publicHost } },
      (answer) => {
        let bytes = 0;
        // Nothing is read until the item is gone.
        const gone = db.query(
          `DELETE FROM inventory_items WHERE item_id = (SELECT item_id FROM inventory_items
             WHERE account_id = $1 ORDER BY updated_at ASC, item_id DESC LIMIT 1)`,
          [accounts.recovery],
        );
        gone.then(() => answer.on("data", (part: Buffer) => (bytes += part.length)), reject);
        answer.on("error", () => {});
        answer.on("close", () => resolve({ isWhole: answer.complete, bytes }));
      },
    );
    asked.on("error", reject);
    asked.end();
  });
  if (ended.isWhole || ended.bytes === 0) throw new Error(`a file that lacks an item: ${JSON.stringify(ended)}`);
}
