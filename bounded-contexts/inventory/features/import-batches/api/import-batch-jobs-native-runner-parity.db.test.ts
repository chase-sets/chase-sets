import { expect, it } from "vitest";
import {
  NEAR,
  catalogItems,
  file,
  files,
  good,
  askedOftenSkus,
  linkedSkus,
  live,
  many,
  numbered,
  own,
  priced,
  savedList,
  stockCatalog,
  type Values,
} from "./import-batch-files.test-support";
import {
  SELLER,
  all,
  parityConfiguration,
  withImportJobs,
  type Asked,
  type CreateRequest,
  type LiveSnapshot,
} from "../../../tests/import-batch-jobs-native-parity-test-harness";

const config = parityConfiguration();

type Jobs = Parameters<Parameters<typeof withImportJobs>[1]>[0];
/** Its units, as if its request ended before it stored them. */
const uncut = ({ onBoth }: Jobs, { job }: Asked) =>
  onBoth("DELETE FROM inventory_import_batch_work_units WHERE job_id=$1", [job]);
/** Holds up the cut of `many(205)` halfway through its units. */
const halfway = "IF NEW.unit_id='100' THEN PERFORM pg_sleep(1); END IF";

async function schedule({ native, control, elsewhere, note, probe, ts, both, comeDue }: Jobs) {
  await elsewhere(async () => note("a-contended", await probe(), await ts(native, control)));
  await both("a-idle");
  note("a-interval", await probe({ interval: 300_000 }), await probe({ interval: 300_000 }), await probe());
  await comeDue();
  await both("a-due-again");
}

async function sources({ native, ask, askSavedList, both, note, state, batchState, rowStates }: Jobs) {
  for (const [source, request] of [...Object.entries(files), ["saved-list", null] as const]) {
    const asked = request ? await ask(request) : await askSavedList(savedList);
    await both(`b-${source}`);
    note("b-says", await state(native, asked), await batchState(native, asked), await rowStates(native, asked));
  }
}

/** What a seller's own link of each SKU says of it, which is nothing to another. */
async function links({ native, ask, both, note, rowStates }: Jobs) {
  const listed = linkedSkus.map((SKU) => ({ SKU, ...priced }));
  const request = file("tcgplayer-csv", [
    ...listed,
    { ...listed[0]!, catalogItemId: "cat_sealed" },
    { ...listed[0]!, catalogItemId: "cat_card", "option:Condition": "Lightly Played", "option:Printing": "Normal" },
    { ...listed[0]!, productId: "cat_card::older" },
    // Its links go by the SKU's number, so this one has none.
    { SKU: "07001", ...priced },
  ]);
  const mine = await ask(request);
  const theirs = await ask({ ...request, defaultStorageLocationId: "loc_theirs" }, "acc_other");
  await both("c-links");
  note("c-mine", await rowStates(native, mine));
  note("c-theirs", await rowStates(native, theirs));
  const often = await ask(
    file(
      "tcgplayer-csv",
      askedOftenSkus.map((SKU) => ({ SKU, ...priced })),
    ),
  );
  await both("c-asked-often");
  note("c-says", await rowStates(native, often));
}

/** Numbers from 0 to 1 that are the same in every run. */
const numbers = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
/** The names a file gives a value, what most rows say there, and what some do. */
type Column = readonly [names: readonly string[], usual: readonly string[], odd: readonly string[]];
const oneOf = (random: () => number) => {
  return <T>(of: readonly T[]) => of[Math.floor(random() * of.length)]!;
};
const generated = (
  seed: number,
  count: number,
  columns: readonly Column[],
  fixed: (i: number) => Values = () => ({}),
) => {
  const random = numbers(seed);
  const one = oneOf(random);
  return Array.from({ length: count }, (_, i): Values => {
    const row: Record<string, string> = { ...fixed(i) };
    for (const [names, usual, odd] of columns) {
      const chance = random();
      if (chance < 0.1) continue;
      row[one(names)] = one(chance < 0.9 ? usual : odd);
    }
    return row;
  });
};
/** Good rows, but for what one or two columns of two in three of them say. */
const spoiled = (seed: number, count: number, rows: readonly Values[], columns: readonly Column[]) => {
  const one = oneOf(numbers(seed));
  return Array.from({ length: count }, (_, i): Values => {
    const row: Record<string, string> = { ...rows[i % rows.length]! };
    for (let spoils = i % 3; spoils > 0; spoils--) {
      const [names, usual, odd] = one(columns);
      row[one(names)] = one([...usual, ...odd]);
    }
    return row;
  });
};
const quantities = [
  ["2", "3", "5.0", "+4", " 8 ", "6e0", "0x7", "0b11"],
  ["0", "-1", "1.5", "many", "1,000", "Infinity", "1_000", ".5", "5.", "0x", "\u0663"],
] as const;
const prices = [
  ["4.99", "5", "007.1", "9999999999.99"],
  ["0", "0.00", "0.001", ".5", "5.", "-1", "1e2", "free", "$1,234.50"],
] as const;
const currencies = [
  ["USD", "usd", "Eur"],
  ["US", "USDT", "U$D", "\u00c5BC"],
] as const;
const caps = [
  ["1", "2"],
  ["0", "50", "-1", "1.5", "two"],
] as const;
const times = [
  ["2026-11-30T10:00:00Z", "2026-11-30T10:00:00.123456789+05:30", "2024-02-29T23:59:59.5-08:00"],
  ["2026-11-30", "yesterday", "2026-11-30T10:00:00", "2026-11-30t10:00:00z"],
] as const;
const locations = [
  ["loc_main", "loc_back"],
  ["loc_old", "loc_theirs", "loc_gone"],
] as const;
const places = [
  ["Main shelf", "back room"],
  ["TWIN", "Old shelf", "Nowhere", "\u68da", "\u7bb1"],
] as const;
const sellerSkus = [
  ["NM-1", "nm-1", " Slab-1 ", "Box-1", "Words-1"],
  ["twin-1", "Gone-1", "Left-1", "Theirs-1", "Free-1"],
] as const;
const barcodes = [
  ["012345678905", "96385074", "4006381333931", "10012345678902", "0-12345-67890-5"],
  ["012345678904", "12345", "N/A", "00000000"],
] as const;
const conditions = [
  ["Near Mint", "near-mint", "opt_lp"],
  ["NM", "Damaged", "graded", "Raw"],
] as const;
const options: readonly Column[] = [
  [["option:Condition", "option:dim_condition", "Condition"], ...conditions],
  [
    ["option:Printing", "Printing"],
    ["Normal", "HOLOFOIL"],
    ["Reverse", ""],
  ],
  [["option:Form", "Form"], ["graded", "raw"], ["signed"]],
  [["option:Grader"], ["PSA"], ["CGC"]],
  [["option:Wear"], ["new", ""], ["worn"]],
  [["option:Finish"], ["foil", ""], ["matte"]],
  [["option:dim_gone", "option:"], [""], ["gone"]],
];
const place: Column = [["Location", "Storage Location Name"], ...places];
/** The terms of a file that says them in another marketplace's words. */
const terms = (quantity: readonly string[], price: readonly string[]): readonly Column[] => [
  [quantity, ...quantities],
  [price, ...prices],
  [["Currency", "Currency Code"], ...currencies],
  [["Acquired At"], ["", ...times[0]], times[1]],
  [["acquisitionCostAmount"], [""], prices[0]],
  [
    ["Location", "Storage Location Name"],
    ["", "", ...places[0]],
    ["Nowhere", "Old shelf", "TWIN"],
  ],
];
const ids = (known: readonly string[], unknown: readonly string[]) => [known, unknown] as const;
const ownColumns: readonly Column[] = [
  [
    ["catalogItemId"],
    ["cat_card", "cat_sealed", "cat_slab", "cat_finish", " cat_plain "],
    [...catalogItems, "cat_gone"],
  ],
  [["productId"], [""], [NEAR, "cat_sealed::", "cat_plain::", "cat_card::older"]],
  ...options,
  [["storageLocationId"], locations[0], ["", ...locations[1]]],
  place,
  [["totalQuantity"], ...quantities],
  [["acquisitionCostAmount"], ["", ...prices[0]], prices[1]],
  [["acquisitionCostCurrencyCode"], ["", "USD"], ["usd", "US"]],
  [["Purchase Date"], ["", ...times[0]], times[1]],
  [["listingPriceAmount"], ["", ...prices[0]], prices[1]],
  [["listingPriceCurrencyCode"], ["", ...currencies[0]], currencies[1]],
  [["listingQuantityCap"], ["", ...caps[0]], caps[1]],
  [["sourcePriceAmount"], [""], prices.flat()],
];
const goodItems: readonly Values[] = [
  { catalogItemId: "cat_card", "option:Condition": "Near Mint", "option:Printing": "Normal" },
  { catalogItemId: "cat_slab", "option:Form": "graded", "option:Grader": "PSA" },
  { catalogItemId: "cat_slab", "option:Form": "raw", "option:Wear": "new" },
  { catalogItemId: "cat_finish", "option:Finish": "foil" },
  { catalogItemId: "cat_finish" },
  { catalogItemId: "cat_plain" },
  { catalogItemId: "cat_sealed" },
];
const goodRows = goodItems.map(
  (item): Values => ({
    ...{ ...item, storageLocationId: "loc_main", totalQuantity: "2" },
    ...{ acquisitionCostAmount: "1.25", acquisitionCostCurrencyCode: "USD" },
    ...{ listingPriceAmount: "4.99", listingPriceCurrencyCode: "USD", listingQuantityCap: "2" },
  }),
);

/** Rows that say what no two of a seller's do. */
const odd: Readonly<Record<string, CreateRequest>> = {
  items: own(...generated(1, 60, ownColumns)),
  terms: own(...spoiled(9, 150, goodRows, ownColumns)),
  // Every one is an item of the odd kind, which only its schema can refuse.
  schemas: own(
    ...catalogItems.flatMap((catalogItemId) => [
      { ...good, catalogItemId },
      { ...good, catalogItemId, "option:Condition": "Near Mint" },
      { ...good, catalogItemId, "option:dim_condition": "opt_nm", "option:Condition": "Lightly Played" },
    ]),
    { ...good, catalogItemId: "cat_guarded", "option:Condition": "Near Mint", "option:Finish": "foil" },
  ),
  references: own(
    ...generated(2, 60, [
      [["sellerSku"], ...sellerSkus],
      [["UPC", "EAN"], ["", ...barcodes[0]], barcodes[1]],
      ...options.slice(0, 4),
      [["storageLocationId"], ["loc_main"], [""]],
      [["totalQuantity"], ...quantities],
    ]),
  ),
  tcgplayer: file(
    "tcgplayer-csv",
    generated(3, 60, [
      [
        ["SKU", "Product SKU"],
        ...ids(["5001", "5002", "5003", "5005", "7001"], [...linkedSkus, "5004", "5006", "5007", "5999"]),
      ],
      [["Product ID"], ...ids(["", "9001", "9002"], ["9999"])],
      [["Seller SKU", "Custom SKU"], ["", ...sellerSkus[0]], sellerSkus[1]],
      [["Condition", "Printing Condition"], ...conditions],
      ...terms(["Quantity", "Qty"], ["My Price", "TCG Marketplace Price"]),
    ]),
  ),
  "tcgplayer-live": file(
    "tcgplayer-csv",
    generated(
      4,
      50,
      [
        [["Condition"], ...conditions],
        [["Add to Quantity"], ["0", "5"], ["-3"]],
        [["TCG Marketplace Price"], ["", "4.99", "0.10"], ["12345678901.00", "4.999", "none"]],
        [["Storage Location Id"], [""], locations[1]],
        [["Location"], ["", "back room"], ["Nowhere"]],
        [["Product ID"], [""], ["9001"]],
      ],
      (i) =>
        live([...linkedSkus, "5001", "5002", "5003", "5999", "C-1", "C-2"][i % (linkedSkus.length + 6)]!, `${i % 4}`),
    ),
    { quantityMode: "replace" },
  ),
  // No two rows of an eBay file may name one listing.
  ebay: file(
    "ebay-csv",
    generated(
      5,
      50,
      [
        [["ePID", "Catalog Product ID"], ...ids(["", "13001"], ["13999"])],
        [["Custom label", "Inventory SKU"], ["", ...sellerSkus[0]], sellerSkus[1]],
        [["GTIN", "UPC"], ["", ...barcodes[0]], barcodes[1]],
        [["Condition"], ...conditions],
        ...terms(["Available quantity", "Available"], ["Current price", "Start price"]),
      ],
      (i) => ({ "Item ID": `${11001 + i}` }),
    ),
  ),
  shopify: file(
    "shopify-csv",
    generated(6, 50, [
      [["Variant ID"], ...ids(["", "21001"], ["21999"])],
      [["Product ID"], ...ids(["", "22001"], ["22999"])],
      [["Handle"], ...ids(["", "sealed-box", "SEALED-BOX"], ["other-box"])],
      [["Variant SKU"], ["", ...sellerSkus[0]], sellerSkus[1]],
      [["Variant Barcode"], ["", ...barcodes[0]], barcodes[1]],
      [["Option1 Value"], ...conditions],
      ...options.slice(1, 3),
      ...terms(["Variant Inventory Qty", "On hand"], ["Variant Price"]),
    ]),
  ),
  whatnot: file(
    "whatnot-csv",
    generated(7, 40, [
      [["Product ID"], ...ids(["", "33001"], ["33999"])],
      [["Listing ID"], ...ids(["", "31001"], ["31999"])],
      [["Inventory ID"], ...ids(["", "32001"], ["32999"])],
      [["SKU"], ["", ...sellerSkus[0]], sellerSkus[1]],
      [["Condition"], ...conditions],
      ...terms(["Quantity"], ["Buy It Now Price", "Price"]),
    ]),
  ),
  cardtrader: file(
    "cardtrader-csv",
    generated(8, 50, [
      [["CardTrader Product ID"], ...ids(["", "42001"], ["42999"])],
      [["Blueprint ID"], ...ids(["", "43001"], ["43999"])],
      [["Article ID"], ...ids(["", "41001"], ["41999"])],
      [["User Data"], ["", ...sellerSkus[0]], sellerSkus[1]],
      [["TCGplayer ID"], ...ids(["", "9001"], ["9999"])],
      [["Cardmarket ID"], ...ids(["", "44001"], ["44999"])],
      [["Condition"], ...conditions],
      ...terms(["Quantity"], ["Selling Price"]),
    ]),
  ),
};

async function values({ native, ask, both, note, state, census }: Jobs) {
  for (const [source, request] of Object.entries(odd)) {
    const asked = await ask(request);
    await both(`d-${source}`);
    note("d-says", await state(native, asked), await census(native, asked));
  }
}

const at = (time: string) => ({ acquisitionOccurredAt: `2026-11-30T${time}` });
const on = (day: string) => ({ acquisitionOccurredAt: `${day}T10:00:00Z` });
/** What only the last or the first of its kind can be, or is just beyond that. */
const extremes: readonly Values[] = [
  ...["2026-02-28", "2026-02-29", "2026-02-30", "2026-02-31", "2026-02-32", "2026-04-30", "2026-04-31"].map(on),
  ...[
    "2025-12-31",
    "2025-12-32",
    "1899-12-31",
    "1900-01-01",
    "2026-13-01",
    "2026-00-10",
    "2026-01-00",
    "2024-02-29",
    "2024-02-30",
  ].map(on),
  ...["2000-02-29", "1900-02-28", "1900-02-29", "0000-01-01", "0001-01-01", "9999-12-31", "+02026-11-30"].map(on),
  ...["24:00:00Z", "24:00:00.000Z", "24:00:00.001Z", "24:00:01Z", "24:01:00Z", "25:00:00Z", "23:60:00Z"].map(at),
  ...["23:59:59Z", "23:59:60Z", "10:00Z", "10:00:00", "10:00:00z", "10:00:00 Z"].map(at),
  ...["15:59", "16:00", "23:59", "24:00", "05:60"].flatMap((zone) => [at(`10:00:00+${zone}`), at(`10:00:00-${zone}`)]),
  ...["-00:00", "+0900", "+09"].map((zone) => at(`10:00:00${zone}`)),
  ...[".1", ".123456789", ".9999999", ".1234567891", "."].map((fraction) => at(`10:00:00${fraction}Z`)),
  { acquisitionOccurredAt: "2026-11-30t10:00:00Z" },
  { acquisitionOccurredAt: "2026-11-30 10:00:00Z" },
  ...["2147483647", "2147483648", "-2147483648", "-2147483649", "1e300", "1e400"].map((n) => ({ totalQuantity: n })),
  ...["9999999999.99", "10000000000", "010000000000.00"].flatMap((n): Values[] => [
    { acquisitionCostAmount: n, acquisitionCostCurrencyCode: "USD" },
    { sourcePriceAmount: n },
    { listingPriceAmount: n, listingPriceCurrencyCode: "USD", listingQuantityCap: "1" },
  ]),
  ...["2147483647", "2147483648"].map((n) => ({ listingQuantityCap: n })),
];

async function limits({ native, ask, both, note, state }: Jobs) {
  const jobs: (readonly [string, Asked])[] = [];
  for (const extreme of extremes) jobs.push([Object.values(extreme)[0]!, await ask(own({ ...good, ...extreme }))]);
  await both("e-limits");
  const came = new Map<string, string[]>();
  for (const [extreme, asked] of jobs) {
    const status = await all(native, "SELECT status FROM inventory_import_batch_rows WHERE batch_id=$1", [asked.batch]);
    const how = status.length ? String(status[0]!.status) : await state(native, asked);
    came.set(how, [...(came.get(how) ?? []), extreme]);
  }
  for (const [how, which] of came) note(`e-${how}`, which.join(", "));
}

/** What an amount is read as in each column that takes one, and a file of them that is sent again. */
async function cents({ native, ask, both, note, state }: Jobs) {
  const amounts = [
    ...["0.3500", "0.3501", "12.500", "4.5000000", "0.0000", "0.0049", "0.0100", "10.505", "5.", ".5000"],
    ...["1,050.0000", "$1,050.5000", "9999999999.9900", "10000000000.0000"],
  ];
  const told = async ({ batch }: Asked) =>
    (
      await all(
        native,
        `SELECT status,acquisition_cost_amount::text AS cost,source_price_amount::text AS source,listing_price_amount::text AS price
           FROM inventory_import_batch_rows WHERE batch_id=$1 ORDER BY row_number`,
        [batch],
      )
    ).map(({ status, cost, source, price }) => (status === "accepted" ? (price ?? source ?? cost) : status));
  const mine = await ask(
    own(
      ...amounts.flatMap((amount): Values[] => [
        { ...good, acquisitionCostAmount: amount, acquisitionCostCurrencyCode: "USD" },
        { ...good, sourcePriceAmount: amount },
        { ...good, listingPriceAmount: amount, listingPriceCurrencyCode: "USD", listingQuantityCap: "1" },
      ]),
    ),
  );
  await both("e-cents");
  const read = await told(mine);
  for (const [n, amount] of amounts.entries()) note(`e-cents-${amount}`, read.slice(n * 3, n * 3 + 3).join(", "));
  const listed = file(
    "tcgplayer-csv",
    amounts.map((Price) => ({ SKU: "5001", ...priced, Price })),
  );
  for (const tag of ["e-cents-listed", "e-cents-listed-again"]) {
    const asked = await ask(listed);
    await both(tag);
    note(`${tag}-says`, await state(native, asked), (await told(asked)).join(", "));
  }
}

const none = "repeat('0',64)";
const input = (set: string) =>
  [`UPDATE inventory_import_batch_job_inputs SET ${set} WHERE input_id=$1`, "input"] as const;
const row = (set: string) =>
  [`UPDATE inventory_import_snapshot_rows SET ${set} WHERE input_id=$1 AND row_number=3`, "input"] as const;
const job = (set: string) => [`UPDATE inventory_import_batch_jobs SET ${set} WHERE job_id=$1`, "job"] as const;
const create = (key: string, value: string) => job(`payload=jsonb_set(payload,'{create,${key}}','${value}')`);
const changes: Readonly<Record<string, readonly [string, "input" | "job"]>> = {
  "the row is gone": ["DELETE FROM inventory_import_snapshot_rows WHERE input_id=$1 AND row_number=3", "input"],
  "a value of the row": row(`snapshot_row=jsonb_set(snapshot_row,'{values,totalQuantity}','"9"')`),
  "the row's other values": row(`snapshot_row=jsonb_set(snapshot_row,'{rawRow,totalQuantity}','"9"')`),
  "the row's number": row("snapshot_row=jsonb_set(snapshot_row,'{rowNumber}','9')"),
  "a name in the row": row(`snapshot_row=jsonb_set(snapshot_row,'{extra}','"1"')`),
  "the row's hash": row(`row_hash=${none}`),
  "the row's place": row("row_index=7"),
  "the row's proof": row(`row_proof=jsonb_set(row_proof,'{0,hash}',to_jsonb(${none}))`),
  "the side of the row's proof": row(`row_proof=jsonb_set(row_proof,'{0,side}','"right"')`),
  "the row's proof is short": row("row_proof='[]'"),
  "the source is gone": ["DELETE FROM inventory_import_batch_job_inputs WHERE input_id=$1", "input"],
  "the source's hash": input(`snapshot_hash=${none}`),
  "the source's count": input("row_count=4"),
  "the source's kind": input("source_key='ebay-csv'"),
  "the source's kind is unknown": input("source_key='other-csv'"),
  "the source's mode": input("quantity_mode='replace'"),
  "the source's location": input("default_storage_location_id='loc_main'"),
  "the source's adapter": input("adapter_version=3"),
  "the source's version": input("snapshot_version=2"),
  "the source has no version": input("snapshot_version=NULL"),
  "the source's account": input("account_id='acc_other'"),
  "the job's hash": create("snapshotHash", `"${"0".repeat(64)}"`),
  "the job's count": create("rowCount", "4"),
  "the job's version": create("snapshotVersion", "2"),
  "the job's total": job("progress=jsonb_set(progress,'{total}','4')"),
  "the job's source is none": job("payload=payload #- '{create,inputId}'"),
  "the job's account is none": job("payload=payload-'accountId'"),
  "the job's batch is told once": job("payload=payload #- '{create,batchId}'"),
  "the job's old request": job(
    "job_kind='create',payload=jsonb_set(payload,'{create}',(payload->'create')-'snapshotVersion'-'snapshotHash'-'rowCount')",
  ),
  "the job has no context": job("event_context=NULL"),
};

/** What was stored is not what was asked for, or no longer what was stored. */
async function changed(jobs: Jobs) {
  const { native, ask, onBoth, both, note, state, unitStates } = jobs;
  const asked: (readonly [string, Asked, Asked])[] = [];
  for (const [what, [sql, of]] of Object.entries(changes)) {
    const [cut, whole] = [await ask(many(3)), await ask(many(3))];
    for (const one of [cut, whole]) await onBoth(sql, [one[of]]);
    await uncut(jobs, whole);
    asked.push([what, cut, whole]);
  }
  await both("f-changed");
  for (const [i, how] of ["by its units", "whole"].entries()) {
    const came = new Map<string, string[]>();
    for (const [what, ...two] of asked) {
      const says = `${await state(native, two[i]!)} (${await unitStates(native, two[i]!)})`;
      came.set(says, [...(came.get(says) ?? []), what]);
    }
    for (const [says, which] of came) note(`f-${how}`, says, which.join(", "));
  }
}

/** A job is tried ten times and a unit until it ends. Either also gives up a unit
 * that ten workers in a row lost, as if it had ended each of them. */
async function attempts(jobs: Jobs) {
  const { native, inc, ask, onBoth, both, note, probe, ts, state, unitStates, gone } = jobs;
  const [spent, lost, last] = [await ask(many(2)), await ask(many(2)), await ask(many(2))];
  for (const whole of [spent, lost, last]) await uncut(jobs, whole);
  const tried = "UPDATE inventory_import_batch_jobs SET attempt_count=$2 WHERE job_id=$1";
  for (const [asked, count] of [[spent, 10] as const, [last, 9] as const]) await onBoth(tried, [asked.job, count]);
  await onBoth(
    "UPDATE inventory_import_batch_jobs SET attempt_count=10,status='running',started_at=created_at,claim_owner_id='lost-worker',claimed_until=created_at WHERE job_id=$1",
    [lost.job],
  );
  await both("g-attempts");
  for (const asked of [spent, lost, last]) note("g-says", await state(native, asked), await unitStates(native, asked));
  await gone();
  const worn = await ask(many(2));
  await onBoth("UPDATE inventory_import_batch_work_units SET attempt_count=10 WHERE job_id=$1 AND unit_id='2'", [
    worn.job,
  ]);
  await both("g-unit");
  note("g-unit-says", await state(native, worn), await unitStates(native, worn));
  await gone();
  const ending = await ask(many(2));
  await onBoth("UPDATE inventory_import_batch_jobs SET status='running',started_at=created_at WHERE job_id=$1", [
    ending.job,
  ]);
  await onBoth(
    `UPDATE inventory_import_batch_work_units SET state='running',attempt_count=10,claim_owner_id='lost-worker',
        claim_token='durable-job-claim_lost~9',claimed_until=created_at WHERE job_id=$1 AND unit_id='2'`,
    [ending.job],
  );
  note("g-unit-lost", await probe(), await ts());
  for (const db of [native, inc]) note("g-unit-lost-says", await state(db, ending), await unitStates(db, ending));
}

/** Another worker's claim is left alone for as long as it lasts, and one unit
 * claimed is as many as the workflow may have. */
async function claims(jobs: Jobs) {
  const { native, ask, onBoth, both, lapse, note, state, unitStates, gone } = jobs;
  const theirs = "attempt_count=1,claim_owner_id='other-worker',claimed_until=now()+interval '1 hour'";
  const [first, second, whole] = [await ask(many(2)), await ask(many(1)), await ask(many(1))];
  await uncut(jobs, whole);
  await onBoth("UPDATE inventory_import_batch_jobs SET status='running',started_at=created_at WHERE job_id=$1", [
    first.job,
  ]);
  await onBoth(
    `UPDATE inventory_import_batch_work_units SET state='running',claim_token='durable-job-claim_other',${theirs} WHERE job_id=$1 AND unit_id='3'`,
    [first.job],
  );
  await both("h-unit-claimed");
  await lapse();
  await both("h-unit-lapsed");
  for (const asked of [first, second, whole])
    note("h-says", await state(native, asked), await unitStates(native, asked));
  await gone();
  const [taken, other] = [await ask(many(1)), await ask(many(1))];
  for (const asked of [taken, other]) await uncut(jobs, asked);
  await onBoth(
    `UPDATE inventory_import_batch_jobs SET status='running',started_at=created_at,${theirs} WHERE job_id=$1`,
    [taken.job],
  );
  await both("h-job-claimed");
  await lapse();
  await both("h-job-lapsed");
  note("h-says", await state(native, taken), await state(native, other));
}

/** What a worker of another release, or one that died, can leave of a job. */
async function leftovers(jobs: Jobs) {
  const { native, inc, ask, onBoth, both, lapse, note, state, unitStates, rowStates, batchState, gone } = jobs;
  const { drain, probe, ts, parity } = jobs;
  const pages = await ask(many(205));
  await uncut(jobs, pages);
  await both("i-pages");
  note("i-says", await state(native, pages), await unitStates(native, pages), await batchState(native, pages));
  await gone();
  // Cut in part by a worker that died.
  const some = await ask(many(9));
  await onBoth("DELETE FROM inventory_import_batch_work_units WHERE job_id=$1 AND unit_id::int>6", [some.job]);
  note("i-some-units", await drain(), await ts());
  for (const db of [native, inc])
    note("i-says", await state(db, some), await unitStates(db, some), await batchState(db, some));
  await gone();
  // One pass gives a job that runs without a unit those it lacks, and the next works them.
  const none = await ask(many(3));
  await uncut(jobs, none);
  await onBoth("UPDATE inventory_import_batch_jobs SET status='running',started_at=created_at WHERE job_id=$1", [
    none.job,
  ]);
  note("i-no-units", await probe(), await unitStates(native, none), await ts());
  note("i-says", await drain(), await state(native, none), await ts(), await state(inc, none));
  await gone();
  // Its units ended, but nobody told the job.
  const reopened = "status='queued',completed_at=NULL,result=NULL,error_message=NULL,next_eligible_at=created_at";
  const reopen = async ({ job }: Asked) => {
    await onBoth(`UPDATE inventory_import_batch_jobs SET ${reopened} WHERE job_id=$1`, [job]);
    await onBoth("DELETE FROM inventory_import_batch_job_events WHERE job_id=$1", [job]);
  };
  const untold = await ask(many(9));
  await both("i-ended");
  await reopen(untold);
  await both("i-all-ended");
  note("i-says", await state(native, untold));
  await reopen(untold);
  await onBoth("UPDATE inventory_import_batch_work_units SET state='failed' WHERE job_id=$1 AND unit_id='7'", [
    untold.job,
  ]);
  // One of its units failed.
  for (const again of ["", "-again"]) {
    note(`i-one-failed${again}`, await drain(), await ts());
    await parity(false);
    await lapse();
  }
  for (const db of [native, inc]) note("i-one-failed-says", await state(db, untold));
  await gone();
  const moved = await ask(many(9));
  await drain();
  await ts();
  await reopen(moved);
  await onBoth("UPDATE inventory_import_batch_rows SET status='rejected' WHERE batch_id=$1 AND row_number=8", [
    moved.batch,
  ]);
  await both("i-row-moved-on");
  note("i-says", await state(native, moved));
  await gone();
  const kept = await ask(many(3));
  for (const [number, status] of [[2, "rejected"] as const, [3, "committed"] as const])
    await onBoth(
      `INSERT INTO inventory_import_batch_rows (row_id,batch_id,row_number,status,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5::timestamptz,$5::timestamptz)`,
      [`imr_before_${number}`, kept.batch, number, status, "2026-12-01T10:00:00Z"],
    );
  const headless = await ask(many(2));
  await onBoth("DELETE FROM inventory_import_batches WHERE batch_id=$1", [headless.batch]);
  const foreign = await ask(many(1));
  await onBoth("UPDATE inventory_import_batches SET account_id='acc_other' WHERE batch_id=$1", [foreign.batch]);
  await both("i-batches");
  for (const asked of [kept, headless, foreign])
    note("i-says", await state(native, asked), await batchState(native, asked), await rowStates(native, asked));
}

/** A job is cut into all its units or none, whatever ends the pass in between. */
async function interrupted(jobs: Jobs) {
  const { native, control, ask, start, probe, ts, note, parity, state, unitStates, gone, lapse, drain } = jobs;
  const { hinder, unhinder, until, asleep, ended, depose } = jobs;
  // Under way once half of its units are written, which nobody else can see.
  const cutting = async () => {
    const asked = await ask(many(205));
    await uncut(jobs, asked);
    await hinder("inventory_import_batch_work_units", halfway);
    const pass = start();
    await until("half of the units", asleep);
    expect(await unitStates(native, asked)).toBe("");
    return { asked, pass };
  };

  const stopping = await cutting();
  stopping.pass.stop();
  note(
    "j-stopped",
    await stopping.pass.receipt(),
    await state(native, stopping.asked),
    await unitStates(native, stopping.asked),
  );
  await unhinder();
  note("j-stopped-finished", await drain(), await state(native, stopping.asked), await ts());
  // Its cut was held up, so the job waited longer.
  await parity(false);
  await gone();

  const dying = await cutting();
  await dying.pass.crash();
  await ended();
  note("j-crashed", await state(native, dying.asked), await unitStates(native, dying.asked));
  note("j-leased", await probe({ owner: "another-worker" }));
  await unhinder();
  await control.query("UPDATE platform_control_leases SET expires_at=now()");
  note("j-still-claimed", await probe({ owner: "another-worker" }), await state(native, dying.asked));
  await lapse([native]);
  note("j-crashed-finished", await drain(), await state(native, dying.asked), await ts());
  await parity(false);
  await gone();

  const deposed = await cutting();
  await depose();
  note(
    "j-deposed",
    await deposed.pass.receipt(),
    await state(native, deposed.asked),
    await unitStates(native, deposed.asked),
  );
  await unhinder();
  await control.query("DELETE FROM platform_control_leases");
  await lapse([native]);
  note("j-deposed-finished", await drain(), await state(native, deposed.asked), await ts());
  await parity(false);
}

/** A row is stored with the end of its unit, or neither is. */
async function interruptedUnits(jobs: Jobs) {
  const { native, control, ask, start, probe, ts, note, parity, state, unitStates, gone, lapse, drain } = jobs;
  const { hinder, unhinder, until, asleep, ended, depose } = jobs;
  const slowly = () => hinder("inventory_import_batch_rows", "PERFORM pg_sleep(1)");
  const begin = async () => {
    const asked = await ask(many(3));
    await slowly();
    const pass = start();
    await until("a unit under way", asleep);
    return { asked, pass };
  };

  const stopping = await begin();
  stopping.pass.stop();
  note("k-stopped", await stopping.pass.receipt(), await unitStates(native, stopping.asked));
  await unhinder();
  note("k-stopped-finished", await drain(), await state(native, stopping.asked), await ts());
  await parity();
  await gone();

  const dying = await begin();
  await dying.pass.crash();
  await ended();
  await unhinder();
  await control.query("UPDATE platform_control_leases SET expires_at=now()");
  note("k-crashed", await unitStates(native, dying.asked), await probe({ owner: "another-worker" }));
  await lapse([native]);
  note("k-crashed-finished", await drain(), await unitStates(native, dying.asked), await ts());
  await parity(false);
  await gone();

  const deposed = await begin();
  await depose();
  note("k-deposed", await deposed.pass.receipt(), await unitStates(native, deposed.asked));
  await unhinder();
  await control.query("DELETE FROM platform_control_leases");
  await lapse([native]);
  note("k-deposed-finished", await drain(), await unitStates(native, deposed.asked), await ts());
  await parity(false);
}

/** Both workers know the lane during a handover, and one has it at a time. */
async function handover(jobs: Jobs) {
  const { native, control, ask, start, probe, ts, note, parity, state, unitStates, gone, lapse, drain, quiet } = jobs;
  const { hinder, unhinder, until, asleep, ended } = jobs;
  await ask(many(3));
  await hinder("inventory_import_batch_rows", "PERFORM pg_sleep(0.5)");
  const turn = start();
  await until("its turn", asleep);
  note(
    "l-meanwhile",
    await probe({ owner: "another-worker" }),
    await ts(native, control, { worker: "another-worker" }),
  );
  note("l-turn", await turn.receipt(), await ts());
  await parity();
  await gone();

  const handed = await ask(many(6));
  const stop = new AbortController();
  const partial = ts(native, control, { signal: stop.signal });
  await until("a unit that ended", async () => (await unitStates(native, handed)).includes("completed"));
  stop.abort();
  await partial.catch(() => {});
  await quiet();
  await unhinder();
  await lapse([native]);
  const left = (await unitStates(native, handed)).includes("queued");
  await drain();
  note("l-incumbent-stopped", `units left: ${left}`, await state(native, handed), await ts());
  await parity(false);
  await gone();

  const returned = await ask(many(205));
  await uncut(jobs, returned);
  await hinder("inventory_import_batch_work_units", halfway);
  const lost = start();
  await until("half of the units", asleep);
  await lost.crash();
  await ended();
  await unhinder();
  await control.query("DELETE FROM platform_control_leases");
  await lapse([native]);
  note("l-handed-back", await ts(native, control), await state(native, returned), await probe(), await ts());
  await parity(false);
}

/** What passes is tried again after a wait, for which a unit's whole job waits. What
 * the database refuses for good fails. */
async function refused(jobs: Jobs) {
  const { native, inc, ask, probe, ts, note, parity, state, unitStates, gone, lapse, drain, hinder, unhinder } = jobs;
  const two = [native, inc];
  const [tables, passes, never] = [
    ["inventory_import_batch_rows", "inventory_import_batch_work_units"] as const,
    "RAISE EXCEPTION 'out of the way' USING ERRCODE='55P03'",
    "RAISE EXCEPTION 'never'",
  ];
  for (const [i, table] of tables.entries()) {
    const what = ["unit", "job"][i]!;
    const asked = await ask(many(2));
    if (i === 1) await uncut(jobs, asked);
    await hinder(table, passes, two);
    note(`m-${what}-passing`, await probe(), await state(native, asked), await unitStates(native, asked));
    note(`m-${what}-passing-again`, await probe(), await unitStates(native, asked));
    note(`m-${what}-incumbent`, await ts(), await state(inc, asked), await unitStates(inc, asked));
    await unhinder(two);
    await lapse([native]);
    note(`m-${what}-passed`, await drain(), await state(native, asked), await unitStates(native, asked));
    await gone();
    const refusing = await ask(many(2));
    if (i === 1) await uncut(jobs, refusing);
    await hinder(table, never, two);
    note(
      `m-${what}-refused`,
      await drain(),
      await ts(),
      await state(native, refusing),
      await unitStates(native, refusing),
    );
    await unhinder(two);
    await parity();
    await gone();
  }
}

/** Those who wait for a job hear of each step from either. */
async function heard(jobs: Jobs) {
  const { ask, probe, ts, note, parity, wakes } = jobs;
  await ask(many(2));
  await uncut(jobs, await ask(many(2)));
  await wakes();
  note("n-woke", await probe({ wakes: true }));
  const woken = await wakes();
  note("n-incumbent", await ts());
  expect(woken).toEqual(await wakes());
  const channels = new Set(woken.map(({ channel }) => channel));
  note(
    "n-wakes",
    ...[...channels].map((channel) => `${channel} ${woken.filter((wake) => wake.channel === channel).length}`),
  );
  await parity();
}

/** A Live export is compared with what its seller's cutover counted, which waits
 * for one that is newer, whole and the same. */
async function cutover(jobs: Jobs) {
  const { native, insert, onBoth, askLive, both, note, state, batchState, gone } = jobs;
  const stopped = "2026-12-20T10:00:00.250Z";
  const near = [
    { dimensionId: "dim_condition", optionId: "opt_nm" },
    { dimensionId: "dim_printing", optionId: "opt_normal" },
  ];
  let exported = 0;
  const ask = (rows: readonly Values[], capturedAt = "2026-12-20T10:00:01.000Z") => {
    const sequence = `${++exported}`;
    return askLive({
      ...{ accountId: SELLER, connectionId: "conn_live", snapshotId: `snapshot-${sequence}`, exportSequence: sequence },
      ...{ capturedAt, contentSha256: "c".repeat(64), rows: numbered(rows) },
    } satisfies LiveSnapshot);
  };
  const awaits = () =>
    insert("inventory_switch_cutover_baselines", {
      ...{ account_id: SELLER, baseline_id: "11111111-1111-4111-8111-111111111111", source: "ledger" },
      ...{ run_id: "22222222-2222-4222-8222-222222222222", digest: "e".repeat(64), status: "awaiting-shadow" },
      ...{ old_writer_stopped_at: stopped, activated_at: stopped },
    });
  const baseline = async () => {
    const [row] = await all(
      native,
      `SELECT concat_ws(' ',status,CASE WHEN drift IS NULL THEN 'no drift' END,
          (SELECT string_agg(said,', ' ORDER BY said) FROM (SELECT concat_ws(' ',count(*),d->>'reason',d->>'sku',d->>'expected',d->>'available') AS said
            FROM jsonb_array_elements(drift) AS d GROUP BY d) AS differences)) AS stands FROM inventory_switch_cutover_baselines`,
    );
    return row ? String(row.stands) : "none";
  };
  const compared = async (tag: string, rows: readonly Values[], capturedAt?: string) => {
    await awaits();
    const asked = await ask(rows, capturedAt);
    await both(tag);
    note(`${tag}-says`, await state(native, asked), await batchState(native, asked), await baseline());
    await gone();
  };
  const whole = [live("5001", "2"), live("5002", "1"), live("5003", "0")];

  const alone = await ask(whole);
  await both("o-no-baseline");
  note("o-no-baseline-says", await state(native, alone), await batchState(native, alone), await baseline());
  await gone();
  // An export says no SKU of the seller's own, so nothing can be told apart.
  await compared("o-no-sku", whole);

  // As if it did.
  await onBoth(`CREATE FUNCTION says_sku() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
      NEW.seller_sku=NEW.raw_row->>'tcgplayerSku'; RETURN NEW; END$$`);
  await onBoth(
    "CREATE TRIGGER says_sku BEFORE INSERT ON inventory_import_batch_rows FOR EACH ROW EXECUTE FUNCTION says_sku()",
  );
  const sku = (id: string, seller_sku: string, catalog_item_id: string, selected_options: unknown = []) =>
    insert("inventory_import_account_sku_mappings", {
      ...{ mapping_id: id, account_id: SELLER, seller_sku, normalized_seller_sku: seller_sku.toLowerCase() },
      ...{ catalog_item_id, selected_options, created_at: stopped, updated_at: stopped },
    });
  const item = (item_id: string, catalog: string, total_quantity: number, given: Record<string, unknown> = {}) =>
    insert("inventory_items", {
      ...{ item_id, account_id: SELLER, catalog_catalog_item_id: catalog, product_id: `${catalog}::` },
      ...{ storage_location_id: "loc_main", total_quantity, selected_options: [], ...given },
    });
  await sku("map_o_1", "5001", "cat_card", near);
  await item("inv_near", "cat_card", 3, { selected_options: near });
  await insert("inventory_holds", {
    ...{ hold_id: "hold_near", account_id: SELLER, item_id: "inv_near", quantity: 1, reason: "Test" },
  });
  await insert("inventory_holds", {
    ...{
      hold_id: "hold_over",
      account_id: SELLER,
      item_id: "inv_near",
      quantity: 1,
      reason: "Test",
      status: "released",
    },
  });
  // Neither is on sale: one is graded and the other's shelf is archived.
  await item("inv_graded", "cat_slab", 1, { graded_card: { grader: "PSA" } });
  await item("inv_archived", "cat_plain", 5, { storage_location_id: "loc_old" });
  await compared("o-same", [live("5001", "2"), live("5003", "0")]);
  await compared("o-another-quantity", [live("5001", "3")]);
  await compared("o-unresolved", whole);
  await compared("o-twice", [live("5001", "2"), live("5001", "2")]);
  await compared("o-missing", [live("5003", "0")]);
  await compared("o-refused-row", [live("5001", "2"), live("5999", "0")]);
  await compared("o-same-second", [live("5001", "2")], "2026-12-20T10:00:00.900Z");
  await compared("o-too-early", [live("5001", "2")], "2026-12-20T09:59:59.000Z");
  // Its rows had ended, but nobody told the job.
  for (const [tag, quantity] of [
    ["o-untold", "2"],
    ["o-untold-another-quantity", "3"],
  ] as const) {
    await awaits();
    const untold = await ask([live("5001", quantity), live("5003", "0")]);
    await both(tag);
    await onBoth(
      "UPDATE inventory_switch_cutover_baselines SET status='awaiting-shadow',shadow_batch_id=NULL,shadow_verified_at=NULL,drift=NULL",
    );
    await onBoth(
      "UPDATE inventory_import_batch_jobs SET status='queued',completed_at=NULL,result=NULL,next_eligible_at=created_at WHERE job_id=$1",
      [untold.job],
    );
    await onBoth("DELETE FROM inventory_import_batch_job_events WHERE job_id=$1", [untold.job]);
    await both(`${tag}-again`);
    note(`${tag}-says`, await state(native, untold), await batchState(native, untold), await baseline());
    await gone();
  }
  // A SKU of two names, and two SKUs of one item.
  await sku("map_o_2", "5002", "cat_card", near);
  await sku("map_o_3", "5003", "cat_sealed");
  await sku("map_o_4", "5003", "cat_plain");
  await compared("o-ambiguous", [live("5001", "2"), live("5002", "2"), live("5003", "1")]);
  await compared("o-ambiguous-none", [live("5001", "2"), live("5003", "0")]);
  // More than one holding of a SKU, and more differences than are kept.
  await item("inv_near_back", "cat_card", 4, { selected_options: near, storage_location_id: "loc_back" });
  await compared("o-two-places", [live("5001", "6")]);
  await compared("o-many", [live("5001", "6"), ...Array.from({ length: 60 }, () => live("5001", "6"))]);
  await onBoth("DELETE FROM inventory_import_account_sku_mappings WHERE mapping_id LIKE 'map_o_%'");
  await compared("o-unmapped", [live("5001", "2")]);

  // A newer export replaces the one before it, whose check ends unless it stopped right after it was stored.
  for (const [tag, open] of [
    ["o-replaced", false],
    ["o-superseded", true],
  ] as const) {
    await awaits();
    const [older, newer] = [await ask([live("5001", "2")]), await ask([live("5001", "2")])];
    if (open)
      await onBoth(
        "UPDATE inventory_import_batch_jobs SET status='queued',error_message=NULL,completed_at=NULL WHERE job_id=$1",
        [older.job],
      );
    await both(tag);
    note(`${tag}-says`, await state(native, older), await state(native, newer), await baseline());
    await gone();
  }
  await onBoth("DROP FUNCTION says_sku() CASCADE");
}

const cases: Readonly<Record<string, (jobs: Jobs) => Promise<void>>> = {
  ...{ schedule, sources, links, values, limits, cents, changed, attempts, claims, leftovers },
  ...{ interrupted, interruptedUnits, handover, refused, heard, cutover },
};

it.skipIf(!config)(
  "makes import batches as the incumbent does",
  async () => {
    if (!config) return;
    await withImportJobs(config, async (jobs) => {
      await stockCatalog(jobs);
      for (const run of Object.values(cases)) {
        await run(jobs);
        await jobs.gone();
      }
      const refusals = [...jobs.refusals].sort();
      expect(jobs.receipts).toEqual(RECEIPTS);
      expect(refusals).toEqual(REFUSALS);
    });
  },
  600_000,
);

// What the native passes took, worked through, changed and could not do; what the
// incumbent processed; where jobs, units and rows then stand.
const RECEIPTS: string[] = [
  "a-contended=contended | contended",
  "a-idle=ran 0 0 0 0 | processed 0",
  "a-interval=ran 0 0 0 0 | not due | not due",
  "a-due-again=ran 0 0 0 0 | processed 0",
  "b-own=ran 7 7 3 0 | processed 7",
  "b-says=completed completed 7/7 attempt 0 Import validation completed. | uploaded 7 3 4 0 | 2 accepted native cat_card::dim_condition:opt_nm|dim_printing:opt_normal; 3 accepted resolved cat_sealed::; 4 accepted resolved cat_card::dim_condition:opt_nm|dim_printing:opt_normal; 5 rejected unresolved Seller SKU '...' has multiple mappings for this account: ... Catalog item id is required.; 6 rejected unresolved The source Product no longer matches the current Catalog selection.; 7 rejected unresolved Left out by its source.; 8 rejected unresolved Catalog item id is required. storageLocationId or defaultStorageLocationId is required.",
  "b-own-replaces=ran 2 2 1 0 | processed 2",
  "b-says=completed completed 2/2 attempt 0 Import validation completed. | uploaded 2 1 1 0 | 2 accepted native cat_sealed::; 3 rejected native cat_sealed:: replace imports require totalQuantity to be zero or greater.",
  "b-tcgplayer=ran 7 7 6 0 | processed 7",
  "b-says=completed completed 7/7 attempt 0 Import validation completed. | uploaded 7 6 1 0 | 2, 4, 8 accepted resolved cat_card::dim_condition:opt_nm|dim_printing:opt_normal; 3 accepted resolved cat_card::dim_condition:opt_nm|dim_printing:opt_holo; 5, 6 accepted resolved cat_sealed::; 7 rejected unresolved External product references are not mapped to Chase Sets catalog items: ... Catalog item id is required.",
  "b-tcgplayer-live=ran 5 5 3 0 | processed 5",
  "b-says=completed completed 5/5 attempt 0 Import validation completed. | uploaded 5 3 2 0 | 2 accepted resolved cat_card::dim_condition:opt_nm|dim_printing:opt_normal; 3 accepted resolved cat_card::dim_condition:opt_lp|dim_printing:opt_holo; 4 accepted resolved cat_sealed::; 5 rejected unresolved Custom TCGplayer listings have no TCGplayer SKU to link.; 6 rejected unresolved External product reference is not mapped to a Chase Sets catalog item. Catalog item id is required.",
  "b-ebay=ran 5 5 3 0 | processed 5",
  "b-says=completed completed 5/5 attempt 0 Import validation completed. | uploaded 5 3 2 0 | 2 rejected resolved cat_card::dim_condition:opt_nm|dim_printing:opt_normal This price needs a currency. Put a code such as USD in the file's Currency column.; 3, 6 accepted resolved cat_slab::dim_form:opt_graded|dim_grader:opt_psa|dim_wear:-; 4 rejected unresolved Selected options must include Form.; 5 accepted resolved cat_sealed::",
  "b-shopify=ran 3 3 3 0 | processed 3",
  "b-says=completed completed 3/3 attempt 0 Import validation completed. | uploaded 3 3 0 0 | 2 accepted resolved cat_card::dim_condition:opt_nm|dim_printing:opt_normal; 3 accepted resolved cat_card::dim_condition:opt_lp|dim_printing:opt_holo; 4 accepted resolved cat_sealed::",
  "b-whatnot=ran 4 4 4 0 | processed 4",
  "b-says=completed completed 4/4 attempt 0 Import validation completed. | uploaded 4 4 0 0 | 2 accepted resolved cat_card::dim_condition:opt_lp|dim_printing:opt_holo; 3 accepted resolved cat_sealed::; 4 accepted resolved cat_finish::dim_finish:-; 5 accepted resolved cat_card::dim_condition:opt_nm|dim_printing:opt_holo",
  "b-cardtrader=ran 4 4 2 0 | processed 4",
  "b-says=completed completed 4/4 attempt 0 Import validation completed. | uploaded 4 2 2 0 | 2 accepted resolved cat_card::dim_condition:opt_nm|dim_printing:opt_normal; 3 rejected unresolved Selected options must include Form.; 4 rejected unresolved Selected options must include Printing.; 5 accepted resolved cat_finish::dim_finish:-",
  "b-saved-list=ran 3 3 0 0 | processed 3",
  "b-says=completed completed 3/3 attempt 0 Import validation completed. | uploaded 3 0 3 0 | 1 rejected native cat_card::dim_condition:opt_nm|dim_printing:opt_normal storageLocationId or defaultStorageLocationId is required.; 2 rejected unresolved The source Product no longer matches the current Catalog selection. storageLocationId or defaultStorageLocationId is required.; 3 rejected native cat_sealed:: add imports require totalQuantity to be a non-zero whole number. storageLocationId or defaultStorageLocationId is required.",
  "c-links=ran 58 58 5 0 | processed 58",
  "c-mine=2 accepted resolved cat_card::dim_condition:opt_nm|dim_printing:opt_normal; 3 accepted resolved cat_sealed::; 4, 11 rejected unresolved tcgplayer_listing_review You chose to ignore this item, so it isn't stocked. Catalog item id is required.; 5 rejected resolved cat_card::dim_condition:opt_nm|dim_printing:opt_normal This TCGplayer listing is matched to a different product. Correct this import row's product to stock it.; 6 rejected unresolved This TCGplayer listing is matched to a different product. Correct this import row's product to stock it. Catalog item must be active.; 7, 20, 26 rejected unresolved tcgplayer_listing_review This item isn'...'t stocked. Catalog item id is required.; 8, 9, 10 rejected unresolved tcgplayer_listing_review We're still matching this TCGplayer listing to the catalog. Check the import again in a few minutes. Catalog item id is required.; 12 rejected unresolved This TCGplayer listing is matched to a different product. Correct this import row's product to stock it. Catalog item was not found.; 13 rejected unresolved tcgplayer_listing_review Confirm this item's condition in your TCGplayer listing review to stock it. Catalog item id is required.; 14 rejected unresolved tcgplayer_listing_review Confirm which printing this is in your TCGplayer listing review to stock it. Catalog item id is required.; 15 rejected unresolved tcgplayer_listing_review Confirm this item's language in your TCGplayer listing review to stock it. Catalog item id is required.; 16, 19 rejected unresolved tcgplayer_listing_review Confirm this item's details in your TCGplayer listing review to stock it. Catalog item id is required.; 17 rejected unresolved tcgplayer_listing_review Confirm whether this is a raw card or a graded slab in your TCGplayer listing review to stock it. Catalog item id is required.; 18 rejected unresolved tcgplayer_listing_review Confirm whether your TCGplayer listings are raw cards in your TCGplayer listing review to stock them. Catalog item id is required.; 21 rejected unresolved tcgplayer_listing_review This language isn'...'t stocked. Catalog item id is required.; 22 rejected unresolved tcgplayer_listing_review This printing isn'...'t stocked. Catalog item id is required.; 23 rejected unresolved tcgplayer_listing_review This condition isn'...'t stocked. Catalog item id is required.; 24 rejected unresolved tcgplayer_listing_review TCGplayer'...'t match the Chase Sets catalog, so it isn't stocked. Catalog item id is required.; 25 rejected unresolved tcgplayer_listing_review TCGplayer no longer lists this item, so it isn't stocked. Catalog item id is required.; 27 rejected native cat_sealed:: This TCGplayer listing is matched to a different product. Correct this import row's product to stock it.; 28 rejected native cat_card::dim_condition:opt_lp|dim_printing:opt_normal This TCGplayer listing is matched to a different product. Correct this import row's product to stock it.; 29 rejected unresolved This TCGplayer listing is matched to a different product. Correct this import row's product to stock it. The source Product no longer matches the current Catalog selection.; 30 rejected unresolved External product reference is not mapped to a Chase Sets catalog item. Catalog item id is required.",
  "c-theirs=2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 30 rejected unresolved External product reference is not mapped to a Chase Sets catalog item. Catalog item id is required.; 9 accepted resolved cat_sealed::; 27 accepted native cat_sealed::; 28 accepted native cat_card::dim_condition:opt_lp|dim_printing:opt_normal; 29 rejected unresolved External product references are not mapped to Chase Sets catalog items: ... Catalog item id is required.",
  "c-asked-often=ran 5 5 0 0 | processed 5",
  "c-says=2, 4 rejected unresolved tcgplayer_listing_review We're still matching this TCGplayer listing to the catalog. Check the import again in a few minutes. Catalog item id is required.; 3 rejected unresolved tcgplayer_listing_review We couldn'...'s details from TCGplayer yet, so it isn't stocked. We keep trying. Catalog item id is required.; 5 rejected unresolved tcgplayer_listing_review You chose to ignore this item, so it isn't stocked. Catalog item id is required.; 6 rejected unresolved tcgplayer_listing_review This item isn'...'t stocked. Catalog item id is required.",
  "d-items=ran 60 60 0 0 | processed 60",
  "d-says=completed completed 60/60 attempt 0 Import validation completed. | 60 rejected unresolved",
  "d-terms=ran 150 150 80 0 | processed 150",
  "d-says=completed completed 150/150 attempt 0 Import validation completed. | 34 rejected unresolved; 36 rejected native; 80 accepted native",
  "d-schemas=ran 67 67 5 0 | processed 67",
  "d-says=completed completed 67/67 attempt 0 Import validation completed. | 5 accepted native; 62 rejected unresolved",
  "d-references=ran 60 60 12 0 | processed 60",
  "d-says=completed completed 60/60 attempt 0 Import validation completed. | 12 accepted resolved; 39 rejected unresolved; 9 rejected resolved",
  "d-tcgplayer=ran 60 60 28 0 | processed 60",
  "d-says=completed completed 60/60 attempt 0 Import validation completed. | 27 rejected resolved; 28 accepted resolved; 2 rejected unresolved tcgplayer_listing_review; 3 rejected unresolved",
  "d-tcgplayer-live=ran 50 50 6 0 | processed 50",
  "d-says=completed completed 50/50 attempt 0 Import validation completed. | 34 rejected unresolved tcgplayer_listing_review; 4 accepted resolved; 5 rejected resolved; 7 rejected unresolved",
  "d-ebay=ran 50 50 5 0 | processed 50",
  "d-says=completed completed 50/50 attempt 0 Import validation completed. | 16 rejected resolved; 29 rejected unresolved; 5 accepted resolved",
  "d-shopify=ran 50 50 7 0 | processed 50",
  "d-says=completed completed 50/50 attempt 0 Import validation completed. | 11 rejected resolved; 32 rejected unresolved; 7 accepted resolved",
  "d-whatnot=ran 40 40 18 0 | processed 40",
  "d-says=completed completed 40/40 attempt 0 Import validation completed. | 18 accepted resolved; 18 rejected resolved; 4 rejected unresolved",
  "d-cardtrader=ran 50 50 7 0 | processed 50",
  "d-says=completed completed 50/50 attempt 0 Import validation completed. | 10 rejected resolved; 33 rejected unresolved; 7 accepted resolved",
  "e-limits=ran 73 73 20 0 | processed 73",
  "e-accepted=2026-02-28T10:00:00Z, 2026-04-30T10:00:00Z, 2025-12-31T10:00:00Z, 1900-01-01T10:00:00Z, 2024-02-29T10:00:00Z, 2000-02-29T10:00:00Z, 1900-02-28T10:00:00Z, 2026-11-30T24:00:00Z, 2026-11-30T24:00:00.000Z, 2026-11-30T23:59:59Z, 2026-11-30T10:00:00+15:59, 2026-11-30T10:00:00-15:59, 2026-11-30T10:00:00-00:00, 2026-11-30T10:00:00.1Z, 2026-11-30T10:00:00.123456789Z, 2026-11-30T10:00:00.9999999Z, 2147483647, 9999999999.99, 9999999999.99, 9999999999.99",
  "e-rejected=2026-02-29T10:00:00Z, 2026-02-30T10:00:00Z, 2026-02-31T10:00:00Z, 2026-02-32T10:00:00Z, 2026-04-31T10:00:00Z, 2025-12-32T10:00:00Z, 1899-12-31T10:00:00Z, 2026-13-01T10:00:00Z, 2026-00-10T10:00:00Z, 2026-01-00T10:00:00Z, 2024-02-30T10:00:00Z, 1900-02-29T10:00:00Z, 0000-01-01T10:00:00Z, 0001-01-01T10:00:00Z, 9999-12-31T10:00:00Z, +02026-11-30T10:00:00Z, 2026-11-30T24:00:00.001Z, 2026-11-30T24:00:01Z, 2026-11-30T24:01:00Z, 2026-11-30T25:00:00Z, 2026-11-30T23:60:00Z, 2026-11-30T23:59:60Z, 2026-11-30T10:00Z, 2026-11-30T10:00:00, 2026-11-30T10:00:00z, 2026-11-30T10:00:00 Z, 2026-11-30T10:00:00+16:00, 2026-11-30T10:00:00-16:00, 2026-11-30T10:00:00+23:59, 2026-11-30T10:00:00-23:59, 2026-11-30T10:00:00+24:00, 2026-11-30T10:00:00-24:00, 2026-11-30T10:00:00+05:60, 2026-11-30T10:00:00-05:60, 2026-11-30T10:00:00+0900, 2026-11-30T10:00:00+09, 2026-11-30T10:00:00.1234567891Z, 2026-11-30T10:00:00.Z, 2026-11-30t10:00:00Z, 2026-11-30 10:00:00Z, 2147483648, -2147483648, -2147483649, 1e300, 1e400, 10000000000, 10000000000, 10000000000, 010000000000.00, 010000000000.00, 010000000000.00, 2147483647, 2147483648",
  "e-cents=ran 42 42 17 0 | processed 42",
  "e-cents-0.3500=0.35, 0.35, 0.35",
  "e-cents-0.3501=rejected, rejected, rejected",
  "e-cents-12.500=12.50, 12.50, 12.50",
  "e-cents-4.5000000=4.50, 4.50, 4.50",
  "e-cents-0.0000=0.00, 0.00, rejected",
  "e-cents-0.0049=rejected, rejected, rejected",
  "e-cents-0.0100=0.01, 0.01, 0.01",
  "e-cents-10.505=rejected, rejected, rejected",
  "e-cents-5.=rejected, rejected, rejected",
  "e-cents-.5000=rejected, rejected, rejected",
  "e-cents-1,050.0000=rejected, rejected, rejected",
  "e-cents-$1,050.5000=rejected, rejected, rejected",
  "e-cents-9999999999.9900=9999999999.99, 9999999999.99, 9999999999.99",
  "e-cents-10000000000.0000=rejected, rejected, rejected",
  "e-cents-listed=ran 14 14 7 0 | processed 14",
  "e-cents-listed-says=completed completed 14/14 attempt 0 Import validation completed. | 0.35, rejected, 12.50, 4.50, rejected, rejected, 0.01, rejected, rejected, rejected, 1050.00, 1050.50, 9999999999.99, rejected",
  "e-cents-listed-again=ran 14 14 7 0 | processed 14",
  "e-cents-listed-again-says=completed completed 14/14 attempt 0 Import validation completed. | 0.35, rejected, 12.50, 4.50, rejected, rejected, 0.01, rejected, rejected, rejected, 1050.00, 1050.50, 9999999999.99, rejected",
  "f-changed=ran 88 33 33 55 | processed 88",
  "f-by its units=failed processing 2/3 attempt 0 Validated row. import_validation_failed_reconciliation_required (1 completed attempt 1 accepted; 1 failed attempt 1 rejected import_validation_failed_reconciliation_required; 1 queued attempt 0) | the row is gone, a value of the row, the row's other values, the row's number, a name in the row, the row's hash, the row's place, the row's proof, the side of the row's proof, the row's proof is short",
  "f-by its units=failed processing 1/3 attempt 0 Validated row. import_validation_failed_reconciliation_required (1 failed attempt 1 rejected import_validation_failed_reconciliation_required; 2 queued attempt 0) | the source is gone, the source's hash, the source's count, the source's kind, the source's kind is unknown, the source's mode, the source's location, the source's adapter, the source's version, the source has no version, the source's account, the job's hash, the job's count, the job's version, the job's source is none, the job's account is none",
  "f-by its units=failed processing 1/4 attempt 0 Validated row. import_validation_failed_reconciliation_required (1 failed attempt 1 rejected import_validation_failed_reconciliation_required; 2 queued attempt 0) | the job's total",
  "f-by its units=completed completed 3/3 attempt 0 Import validation completed. (3 completed attempt 1 accepted) | the job's batch is told once, the job's old request, the job has no context",
  "f-whole=failed processing 2/3 attempt 1 Validated row. import_validation_failed_reconciliation_required (1 completed attempt 1 accepted; 1 failed attempt 1 rejected import_validation_failed_reconciliation_required) | the row is gone",
  "f-whole=failed failed 0/3 attempt 1 import_job_failed_reconciliation_required import_job_failed_reconciliation_required () | a value of the row, the row's other values, the row's number, a name in the row, the row's hash, the row's place, the row's proof, the side of the row's proof, the row's proof is short, the source is gone, the source's hash, the source's count, the source's kind, the source's kind is unknown, the source's mode, the source's location, the source's adapter, the source's version, the source has no version, the source's account, the job's source is none, the job's account is none, the job has no context",
  "f-whole=failed processing 1/3 attempt 1 Validated row. import_validation_failed_reconciliation_required (1 failed attempt 1 rejected import_validation_failed_reconciliation_required; 2 queued attempt 0) | the job's hash, the job's count, the job's version",
  "f-whole=failed processing 1/4 attempt 1 Validated row. import_validation_failed_reconciliation_required (1 failed attempt 1 rejected import_validation_failed_reconciliation_required; 2 queued attempt 0) | the job's total",
  "f-whole=completed completed 3/3 attempt 1 Import validation completed. (3 completed attempt 1 accepted) | the job's batch is told once, the job's old request",
  "g-attempts=ran 5 3 3 2 | processed 3",
  "g-says=failed queued 0/2 attempt 10 Import validation queued. Durable job retry attempts exhausted. | ",
  "g-says=failed queued 0/2 attempt 10 Import validation queued. Durable job retry attempts exhausted. | ",
  "g-says=completed completed 2/2 attempt 10 Import validation completed. | 2 completed attempt 1 accepted",
  "g-unit=ran 2 2 2 0 | processed 2",
  "g-unit-says=completed completed 2/2 attempt 0 Import validation completed. | 1 completed attempt 11 accepted; 1 completed attempt 1 accepted",
  "g-unit-lost=ran 1 0 0 1 | processed 1",
  "g-unit-lost-says=failed processing 1/2 attempt 0 Validated row. import_validation_failed_reconciliation_required | 1 failed attempt 11 rejected import_validation_failed_reconciliation_required; 1 queued attempt 0",
  "g-unit-lost-says=failed processing 1/2 attempt 0 Validated row. import_validation_failed_reconciliation_required | 1 failed attempt 11 rejected import_validation_failed_reconciliation_required; 1 queued attempt 0",
  "h-unit-claimed=ran 0 0 0 0 | processed 0",
  "h-unit-lapsed=ran 5 5 5 0 | processed 5",
  "h-says=completed completed 2/2 attempt 0 Import validation completed. | 1 completed attempt 1 accepted; 1 completed attempt 2 accepted",
  "h-says=completed completed 1/1 attempt 0 Import validation completed. | 1 completed attempt 1 accepted",
  "h-says=completed completed 1/1 attempt 1 Import validation completed. | 1 completed attempt 1 accepted",
  "h-job-claimed=ran 2 2 2 0 | processed 2",
  "h-job-lapsed=ran 2 2 2 0 | processed 2",
  "h-says=completed completed 1/1 attempt 2 Import validation completed. | completed completed 1/1 attempt 1 Import validation completed.",
  "i-pages=ran 206 206 206 0 | processed 206",
  "i-says=completed completed 205/205 attempt 1 Import validation completed. | 205 completed attempt 1 accepted | uploaded 205 205 0 0",
  "i-some-units=ran 9 9 9 0 | processed 5",
  "i-says=completed completed 9/9 attempt 0 Import validation completed. | 9 completed attempt 1 accepted | uploaded 9 9 0 0",
  "i-says=failed processing 5/9 attempt 0 Validated row. import_validation_failed_reconciliation_required | 1 failed attempt 1 rejected import_validation_failed_reconciliation_required; 4 completed attempt 1 accepted | uploaded 4 4 0 0",
  "i-no-units=ran 0 0 0 0 | 3 queued attempt 0 | processed 0",
  "i-says=ran 3 3 3 0 | completed completed 3/3 attempt 0 Import validation completed. | processed 0 | running queued 0/3 attempt 0 by its units Import validation queued.",
  "i-ended=ran 9 9 9 0 | processed 9",
  "i-all-ended=ran 1 1 1 0 | processed 1",
  "i-says=completed completed 9/9 attempt 1 Import validation completed.",
  "i-one-failed=ran 2 2 2 0 | processed 1",
  "i-one-failed-again=ran 0 0 0 0 | processed 0",
  "i-one-failed-says=failed failed 9/9 attempt 2 import_job_failed_reconciliation_required import_job_failed_reconciliation_required",
  "i-one-failed-says=running processing 9/9 attempt 2 by its units Validated row.",
  "i-row-moved-on=ran 1 0 0 1 | processed 1",
  "i-says=failed failed 9/9 attempt 1 import_job_failed_reconciliation_required import_job_failed_reconciliation_required",
  "i-batches=ran 6 6 5 0 | processed 6",
  "i-says=completed completed 3/3 attempt 0 Import validation completed. | uploaded 3 2 1 1 | 2 rejected native; 3 committed native; 4 accepted native cat_sealed::",
  "i-says=completed completed 2/2 attempt 0 Import validation completed. | uploaded 2 2 0 0 | 2, 3 accepted native cat_sealed::",
  "i-says=completed completed 1/1 attempt 0 Import validation completed. | uploaded 1 1 0 0 | 2 accepted native cat_sealed::",
  "j-stopped=ran 1 1 1 0 | queued queued 0/205 attempt 1 for 1s Import validation queued. | 205 queued attempt 0",
  "j-stopped-finished=ran 205 205 205 0 | completed completed 205/205 attempt 1 Import validation completed. | processed 206",
  "j-crashed=running queued 0/205 attempt 1 claimed Import validation queued. | ",
  "j-leased=contended",
  "j-still-claimed=ran 0 0 0 0 | running queued 0/205 attempt 1 claimed Import validation queued.",
  "j-crashed-finished=ran 206 206 206 0 | completed completed 205/205 attempt 2 Import validation completed. | processed 206",
  "j-deposed=lease lost | running queued 0/205 attempt 1 claimed Import validation queued. | ",
  "j-deposed-finished=ran 206 206 206 0 | completed completed 205/205 attempt 2 Import validation completed. | processed 206",
  "k-stopped=ran 1 1 1 0 | 1 completed attempt 1 accepted; 2 queued attempt 0",
  "k-stopped-finished=ran 2 2 2 0 | completed completed 3/3 attempt 0 Import validation completed. | processed 3",
  "k-crashed=1 running attempt 1; 2 queued attempt 0 | ran 0 0 0 0",
  "k-crashed-finished=ran 3 3 3 0 | 1 completed attempt 2 accepted; 2 completed attempt 1 accepted | processed 3",
  "k-deposed=lease lost | 1 running attempt 1; 2 queued attempt 0",
  "k-deposed-finished=ran 3 3 3 0 | 1 completed attempt 2 accepted; 2 completed attempt 1 accepted | processed 3",
  "l-meanwhile=contended | contended",
  "l-turn=ran 3 3 3 0 | processed 3",
  "l-incumbent-stopped=units left: true | completed completed 6/6 attempt 0 Import validation completed. | processed 6",
  "l-handed-back=processed 206 | completed completed 205/205 attempt 2 Import validation completed. | ran 0 0 0 0 | processed 206",
  "m-unit-passing=ran 1 0 0 1 | running queued 0/2 attempt 0 by its units Import validation queued. | 1 queued attempt 0; 1 queued attempt 1",
  "m-unit-passing-again=ran 0 0 0 0 | 1 queued attempt 0; 1 queued attempt 1",
  "m-unit-incumbent=processed 1 | failed processing 1/2 attempt 0 Validated row. import_validation_failed_reconciliation_required | 1 failed attempt 1 rejected import_validation_failed_reconciliation_required; 1 queued attempt 0",
  "m-unit-passed=ran 2 2 2 0 | completed completed 2/2 attempt 0 Import validation completed. | 1 completed attempt 1 accepted; 1 completed attempt 2 accepted",
  "m-unit-refused=ran 1 0 0 1 | processed 1 | failed processing 1/2 attempt 0 Validated row. import_validation_failed_reconciliation_required | 1 failed attempt 1 rejected import_validation_failed_reconciliation_required; 1 queued attempt 0",
  "m-job-passing=ran 1 0 0 1 | queued queued 0/2 attempt 1 for 1s Import validation queued. | ",
  "m-job-passing-again=ran 0 0 0 0 | ",
  "m-job-incumbent=processed 1 | failed failed 0/2 attempt 1 import_job_failed_reconciliation_required import_job_failed_reconciliation_required | ",
  "m-job-passed=ran 3 3 3 0 | completed completed 2/2 attempt 2 Import validation completed. | 2 completed attempt 1 accepted",
  "m-job-refused=ran 1 0 0 1 | processed 1 | failed failed 0/2 attempt 1 import_job_failed_reconciliation_required import_job_failed_reconciliation_required | ",
  "n-woke=ran 5 5 5 0",
  "n-incumbent=processed 5",
  "n-wakes=durable_job_events 10",
  "o-no-baseline=ran 3 3 3 0 | processed 3",
  "o-no-baseline-says=completed completed 3/3 attempt 0 Import validation completed. | expired 3 3 0 0 | none",
  "o-no-sku=ran 3 3 3 0 | processed 3",
  "o-no-sku-says=completed completed 3/3 attempt 0 Import validation completed. | expired 3 3 0 0 | awaiting-shadow 1 unresolved 5001, 1 unresolved 5002",
  "o-same=ran 2 2 2 0 | processed 2",
  "o-same-says=completed completed 2/2 attempt 0 Import validation completed. | expired 2 2 0 0 | active no drift",
  "o-another-quantity=ran 1 1 1 0 | processed 1",
  "o-another-quantity-says=completed completed 1/1 attempt 0 Import validation completed. | expired 1 1 0 0 | awaiting-shadow 1 quantity 5001 2 3",
  "o-unresolved=ran 3 3 3 0 | processed 3",
  "o-unresolved-says=completed completed 3/3 attempt 0 Import validation completed. | expired 3 3 0 0 | awaiting-shadow 1 unresolved 5002",
  "o-twice=ran 2 2 2 0 | processed 2",
  "o-twice-says=completed completed 2/2 attempt 0 Import validation completed. | expired 2 2 0 0 | awaiting-shadow 1 duplicate 5001",
  "o-missing=ran 1 1 1 0 | processed 1",
  "o-missing-says=completed completed 1/1 attempt 0 Import validation completed. | expired 1 1 0 0 | awaiting-shadow 1 missing 5001",
  "o-refused-row=ran 2 2 1 0 | processed 2",
  "o-refused-row-says=completed completed 2/2 attempt 0 Import validation completed. | expired 2 1 1 0 | awaiting-shadow no drift",
  "o-same-second=ran 1 1 1 0 | processed 1",
  "o-same-second-says=completed completed 1/1 attempt 0 Import validation completed. | expired 1 1 0 0 | active no drift",
  "o-too-early=ran 1 1 1 0 | processed 1",
  "o-too-early-says=completed completed 1/1 attempt 0 Import validation completed. | expired 1 1 0 0 | awaiting-shadow no drift",
  "o-untold=ran 2 2 2 0 | processed 2",
  "o-untold-again=ran 1 1 1 0 | processed 1",
  "o-untold-says=completed completed 2/2 attempt 1 Import validation completed. | expired 2 2 0 0 | active no drift",
  "o-untold-another-quantity=ran 2 2 2 0 | processed 2",
  "o-untold-another-quantity-again=ran 1 1 1 0 | processed 1",
  "o-untold-another-quantity-says=completed completed 2/2 attempt 1 Import validation completed. | expired 2 2 0 0 | awaiting-shadow 1 quantity 5001 2 3",
  "o-ambiguous=ran 3 3 3 0 | processed 3",
  "o-ambiguous-says=completed completed 3/3 attempt 0 Import validation completed. | expired 3 3 0 0 | awaiting-shadow 1 ambiguous 5002, 1 ambiguous 5003",
  "o-ambiguous-none=ran 2 2 2 0 | processed 2",
  "o-ambiguous-none-says=completed completed 2/2 attempt 0 Import validation completed. | expired 2 2 0 0 | active no drift",
  "o-two-places=ran 1 1 1 0 | processed 1",
  "o-two-places-says=completed completed 1/1 attempt 0 Import validation completed. | expired 1 1 0 0 | active no drift",
  "o-many=ran 61 61 61 0 | processed 61",
  "o-many-says=completed completed 61/61 attempt 0 Import validation completed. | expired 61 61 0 0 | awaiting-shadow 50 duplicate 5001",
  "o-unmapped=ran 1 1 1 0 | processed 1",
  "o-unmapped-says=completed completed 1/1 attempt 0 Import validation completed. | expired 1 1 0 0 | awaiting-shadow 1 unresolved 5001, 2 missing NM-1",
  "o-replaced=ran 1 1 1 0 | processed 1",
  "o-replaced-says=failed queued 0/1 attempt 0 Import validation queued. import_check_replaced_by_newer_export | completed completed 1/1 attempt 0 Import validation completed. | awaiting-shadow 1 unresolved 5001, 2 missing NM-1",
  "o-superseded=ran 2 2 2 0 | processed 2",
  "o-superseded-says=completed completed 1/1 attempt 0 Import validation completed. | completed completed 1/1 attempt 0 Import validation completed. | awaiting-shadow 1 unresolved 5001, 2 missing NM-1",
];
// Every message a row was refused with, without what its row says.
const REFUSALS: string[] = [
  "Catalog item id is required.",
  "Catalog item must be active.",
  "Catalog item was not found.",
  "Confirm this item's condition in your TCGplayer listing review to stock it.",
  "Confirm this item's details in your TCGplayer listing review to stock it.",
  "Confirm this item's language in your TCGplayer listing review to stock it.",
  "Confirm whether this is a raw card or a graded slab in your TCGplayer listing review to stock it.",
  "Confirm whether your TCGplayer listings are raw cards in your TCGplayer listing review to stock them.",
  "Confirm which printing this is in your TCGplayer listing review to stock it.",
  "Custom TCGplayer listings have no TCGplayer SKU to link.",
  "External product reference is not mapped to a Chase Sets catalog item.",
  "External product references are not mapped to Chase Sets catalog items: ...",
  "Left out by its source.",
  "Purchase date has a time zone that doesn't exist. Check the end of the date.",
  "Purchase date is before 1900. Check the year.",
  "Purchase date is in the future. Check the date.",
  "Purchase date isn't a real date. Check the day and month.",
  "Rows 3 and 29 set the stock of the same item at the same location, so they can't be imported as they are. Put the total in one row, then upload that row again.",
  "Selected options are not allowed for this catalog item.",
  "Selected options cannot include inactive dimensions.",
  "Selected options cannot include unknown dimensions.",
  "Selected options may include each dimension at most once.",
  "Selected options must include .",
  "Selected options must include Condition.",
  "Selected options must include Form.",
  "Selected options must include Grader.",
  "Selected options must include Printing.",
  "Selected options must include Wear.",
  "Selected options must use an allowed option for Condition.",
  "Selected options must use an allowed option for Finish.",
  "Selected options must use an allowed option for Form.",
  "Selected options must use an allowed option for Wear.",
  "Selected options must use an option for Condition that applies to the other options.",
  "Selected options schema is invalid.",
  "Seller SKU '...' has multiple mappings for this account: ...",
  "Seller SKU '...' is not mapped for this account.",
  "Storage location '...' was not found. Valid active storage locations: ...",
  "Storage location is archived.",
  "Storage location was not found.",
  "TCGplayer no longer lists this item, so it isn't stocked.",
  "TCGplayer'...'t match the Chase Sets catalog, so it isn't stocked.",
  "The currency for this price isn'...'s Currency column.",
  "The source Product no longer matches the current Catalog selection.",
  "This TCGplayer listing is matched to a different product. Correct this import row's product to stock it.",
  "This condition isn'...'t stocked.",
  "This item isn'...'t stocked.",
  "This language isn'...'t stocked.",
  "This price needs a currency. Put a code such as USD in the file's Currency column.",
  "This printing isn'...'t stocked.",
  "We can't use this price. Write it as a number above 0 with at most two decimals, such as 10.50 or 1,050.00.",
  "We couldn'...'s details from TCGplayer yet, so it isn't stocked. We keep trying.",
  "We're still matching this TCGplayer listing to the catalog. Check the import again in a few minutes.",
  "You chose to ignore this item, so it isn't stocked.",
  "acquisitionCostAmount and acquisitionCostCurrencyCode must be supplied together.",
  "acquisitionCostAmount is too large.",
  "acquisitionCostAmount must be a zero-or-greater amount with at most two decimals.",
  "acquisitionCostCurrencyCode must be an uppercase three-letter ISO-4217 code.",
  "acquisitionOccurredAt must be a valid timezone-bearing RFC3339 instant.",
  "add imports require totalQuantity to be a non-zero whole number.",
  "listingPriceAmount is required when listingQuantityCap is set.",
  "listingPriceAmount is too large.",
  "listingPriceAmount must be a positive amount with at most two decimals.",
  "listingPriceCurrencyCode is required when listingPriceAmount is set.",
  "listingPriceCurrencyCode must be a three-letter ISO-4217 code.",
  "listingQuantityCap cannot exceed totalQuantity.",
  "listingQuantityCap is required when listingPriceAmount is set.",
  "listingQuantityCap is too large.",
  "listingQuantityCap must be a positive whole number.",
  "replace imports require totalQuantity to be zero or greater.",
  "sourcePriceAmount is too large.",
  "sourcePriceAmount must be a zero-or-greater amount with at most two decimals.",
  "storageLocationId or defaultStorageLocationId is required.",
  "totalQuantity is required.",
  "totalQuantity is too large.",
  "totalQuantity must be a whole number.",
];
