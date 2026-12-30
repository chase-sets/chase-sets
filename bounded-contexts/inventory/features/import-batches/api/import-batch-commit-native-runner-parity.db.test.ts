import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { expect, it } from "vitest";
import {
  dimension,
  file,
  files,
  good,
  option,
  own,
  priced,
  schemaOf,
  stockCatalog,
  when,
  type Values,
} from "./import-batch-files.test-support";
import {
  REFUSED,
  SELLER,
  all,
  parityConfiguration,
  withImportJobs,
  type Asked,
  type CreateRequest,
} from "../../../tests/import-batch-jobs-native-parity-test-harness";

const config = parityConfiguration();

type ImportJobs = Parameters<Parameters<typeof withImportJobs>[1]>[0];
type Jobs = ImportJobs & ReturnType<typeof stockroom>;
const tenant = "tnt_import_batch_jobs_fixture";

/** What the cases of a commit do besides what those of every import job do. */
function stockroom({ native, inc, requests, otherRequests, onBoth, ...jobs }: ImportJobs) {
  const { ask, askCommit, drain, probe, ts, note, state, unitStates, batchState, until, waiting } = jobs;
  const context = {
    tenantId: tenant,
    audit: { performedByUserId: "usr_asker", forAccountId: SELLER },
  } as EventStoreContext;
  const append = async (
    streamId: string,
    eventType: string,
    payload: JsonObject,
    to: readonly PgTransactionalPool[] = [native, inc],
  ) => {
    for (const pool of to)
      await createPostgresEventStore({ pool }).appendToStream({
        ...{ streamId, expectedVersion: "any", context },
        events: [{ eventType, payload }],
      });
  };
  /** A seller's own hold of some of an item. */
  const hold = (itemId: string, quantity: number) => {
    const holdId = `hld_${itemId}`;
    const payload: JsonObject = {
      ...{ holdId, accountId: SELLER, itemId, quantity, reason: "Test", notes: null },
      ...{ purpose: "manual", sourceRef: null, expiresAt: null },
    };
    return append(`inventory.hold-${holdId}`, "inventory.hold.placed", payload);
  };
  /** A seller's own count of an item. */
  const recount = (itemId: string, quantityDelta: number, to: readonly PgTransactionalPool[]) =>
    append(`inventory.item-${itemId}`, "inventory.item.adjusted", { itemId, quantityDelta, reason: "Test" }, to);
  /** A native pass that reads an item before that count of it is stored, and has to
   * wait for it. */
  const against = async (itemId: string, quantityDelta: number) => {
    let pass: Promise<string> | undefined;
    const connect = async () => {
      const client = await native.connect();
      return {
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          if (sql === "COMMIT") {
            pass = probe();
            await until("its wait for the count", waiting);
          }
          return client.query<Row>(sql, values);
        },
        release: (error?: unknown) => client.release(error),
      };
    };
    await recount(itemId, quantityDelta, [{ ...native, connect }]);
    if (!pass) throw new Error("the count was never stored");
    return pass;
  };
  /** An entry of a stock that no import made. */
  const entry = (itemId: string, storageLocationId: string, totalQuantity: number, given: JsonObject = {}) =>
    append(`inventory.item-${itemId}`, "inventory.item.created", {
      ...{ itemId, accountId: SELLER, catalogItemId: "cat_sealed", productId: "cat_sealed::", selectedOptions: [] },
      ...{ gradedCard: null, storageLocationId, totalQuantity },
      ...{ acquisitionCostAmount: null, acquisitionCostCurrencyCode: null, ...given },
    });
  /** The items and holds that are stored, as Inventory's projections keep them. */
  const caughtUp = async () => {
    await onBoth(`INSERT INTO inventory_items (item_id,account_id,catalog_catalog_item_id,product_id,selected_options,graded_card,storage_location_id,total_quantity,created_at,last_stream_version)
        SELECT made.payload->>'itemId',made.payload->>'accountId',made.payload->>'catalogItemId',made.payload->>'productId',made.payload->'selectedOptions',
          NULLIF(made.payload->'gradedCard','null'),made.payload->>'storageLocationId',
          (SELECT sum(COALESCE(e.payload->>'totalQuantity',e.payload->>'quantityDelta')::int) FROM event_store_events e WHERE e.stream_id=made.stream_id),
          timestamptz '2026-12-01T10:00:00Z'+row_number() OVER (ORDER BY made.global_position)*interval '1 second',
          (SELECT current_version FROM event_store_streams s WHERE s.stream_id=made.stream_id)
        FROM event_store_events made WHERE made.event_type='inventory.item.created'
        ON CONFLICT (item_id) DO UPDATE SET total_quantity=EXCLUDED.total_quantity,last_stream_version=EXCLUDED.last_stream_version`);
    await onBoth(`INSERT INTO inventory_holds (hold_id,account_id,item_id,quantity,reason,purpose)
        SELECT payload->>'holdId',payload->>'accountId',payload->>'itemId',(payload->>'quantity')::int,payload->>'reason',payload->>'purpose'
        FROM event_store_events WHERE event_type='inventory.hold.placed' ON CONFLICT DO NOTHING`);
  };
  const itemAt = async (place: string) => {
    const [item] = await all(
      inc,
      "SELECT payload->>'itemId' AS id FROM event_store_events WHERE event_type='inventory.item.created' AND payload->>'storageLocationId'=$1",
      [place],
    );
    return String(item?.id);
  };

  /** A shelf like the main one. */
  const shelf = (id: string) =>
    onBoth(
      `INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code,ship_from_address)
        SELECT $1,account_id,$1,ship_from_code,ship_from_address FROM inventory_storage_locations WHERE storage_location_id='loc_main'`,
      [id],
    );

  /** These files, once both have checked them. */
  const checked = async (asking: readonly CreateRequest[]) => {
    const asked: Asked[] = [];
    for (const request of asking) asked.push(await ask(request));
    await drain();
    await ts();
    return asked;
  };
  /** What asks to have each of these files' rows put into stock. */
  const commits = async <const Asking extends readonly CreateRequest[]>(...asking: Asking) => {
    const asked: Asked[] = [];
    for (const batch of await checked(asking)) asked.push(await askCommit(batch));
    return asked as { [_ in keyof Asking]: Asked };
  };
  /** Stock that a case finds there. */
  const stocked = async (...rows: Values[]) => {
    await commits(own(...rows));
    await drain();
    await ts();
    await caughtUp();
  };

  const lines = async (sql: string) => (await all(native, sql)).map(({ line }) => String(line)).join("; ");
  /** How many there are of each Product at each place, by the events of its items. */
  const stock = () =>
    lines(`SELECT concat_ws(' ',sum(COALESCE(e.payload->>'totalQuantity',e.payload->>'quantityDelta')::bigint),made.payload->>'productId',
          made.payload->>'storageLocationId') AS line
        FROM event_store_events made JOIN event_store_events e USING (stream_id) WHERE made.event_type='inventory.item.created'
        GROUP BY made.payload->>'productId',made.payload->>'storageLocationId' ORDER BY made.payload->>'productId',made.payload->>'storageLocationId'`);
  const drafts = async () =>
    `drafts ${await lines("SELECT concat_ws(' ',count(*),state) AS line FROM inventory_import_draft_listing_outbox GROUP BY state ORDER BY 1")}`;
  const says = async (tag: string, commit: Asked) =>
    note(`${tag}-says`, await state(native, commit), await batchState(native, commit), await stock(), await drafts());
  /** How each of these ended, and which of them ended alike. */
  const outcomes = async (tag: string, asked: Iterable<readonly [what: string, Asked]>) => {
    const came = new Map<string, string[]>();
    for (const [what, commit] of asked) {
      const said = `${await state(native, commit)} (${await unitStates(native, commit)})`;
      came.set(said, [...(came.get(said) ?? []), what]);
    }
    for (const [said, which] of came) note(`${tag}-says`, said, which.join(", "));
  };

  /** A repricing that has a stream of an item's stock to itself, and how it ended if
   * Marketplace can say. */
  const reserve = async (ownerStreamId: string, request: string, outcome?: "OPEN" | "COMMITTED") => {
    const target = { ownerStreamId };
    const reservation = {
      ...{ reservationId: `res_${request}`, operationId: `op_${request}`, ownerStreamId, purpose: "repricing-stock" },
      ...{ resourceKey: ownerStreamId, seal: { version: 2, storeIncarnation: "inventory-fixture" }, target },
      ...{ consumer: { storeId: "marketplace", incarnation: "fixture", requestId: request } },
      commandFingerprint: `print_${request}`,
    };
    const { reservationId, operationId, purpose, commandFingerprint } = reservation;
    await onBoth(
      `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
        VALUES ($1,$2,$3,$4,$3,'marketplace','fixture',$5,2,'inventory-fixture',$6::text::jsonb,$7,'OPEN',now()-interval '1 day')`,
      [reservationId, operationId, ownerStreamId, purpose, request, JSON.stringify(target), commandFingerprint],
    );
    const ended = async (status: string) => {
      const binding = {
        ...{ consumerStoreId: "marketplace", consumerIncarnation: "fixture", requestId: request, commandFingerprint },
        ...{ target, reservations: [reservation], preparationDeadline: "2026-12-02T10:01:00.000Z" },
      };
      for (const db of [requests, otherRequests])
        await db.query(
          "INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at) VALUES ('marketplace',$1,$2,$3::text::jsonb,now()-interval '1 day',now()-interval '1 day')",
          [request, status, JSON.stringify(binding)],
        );
    };
    if (outcome) await ended(outcome);
    return ended;
  };

  return {
    ...{ entry, hold, recount, against, caughtUp, itemAt, shelf, checked, commits, stocked },
    ...{ lines, stock, drafts, says, outcomes, reserve },
  };
}

const cost = { acquisitionCostAmount: "1.5", acquisitionCostCurrencyCode: "USD" };
const offer = (cap = 1) => ({
  ...{ listingPriceAmount: "4.99", listingPriceCurrencyCode: "USD", listingQuantityCap: `${cap}` },
});
const at = (storageLocationId: string, totalQuantity: string, given: Values = {}): Values => ({
  ...{ ...good, storageLocationId, totalQuantity, ...given },
});
const recounted = (...rows: Values[]): CreateRequest => ({ ...own(...rows), quantityMode: "replace" });
const places = ["loc_main", "loc_back", "loc_twin_1", "loc_twin_2", "loc_shelf", "loc_bare"] as const;
/** Its units, as if its request ended before it stored them. */
const uncut = ({ onBoth }: Jobs, { job }: Asked) =>
  onBoth("DELETE FROM inventory_import_batch_work_units WHERE job_id=$1", [job]);

/** Each source's rows are put into stock, those of a file into what the ones before it left. */
async function sources({ commits, both, says, caughtUp }: Jobs) {
  // Its slabs say no grade, without which nobody may stock one.
  const { ebay } = files;
  const raw = { ...ebay, parsedRows: ebay!.parsedRows!.filter(({ rowNumber }) => ![3, 6].includes(rowNumber)) };
  for (const [source, request] of Object.entries({ ...files, ebay: raw })) {
    const [commit] = await commits(request);
    await both(`a-${source}`);
    await says(`a-${source}`, commit);
    await caughtUp();
  }
}

const ofGraded = when("dim_form", "opt_graded");
/** A card that is sold raw or with a grade. */
const gradable = {
  status: "active",
  product_schema: JSON.stringify(
    schemaOf(
      dimension("dim_form", "Form", [option("opt_raw", "raw", "Raw"), option("opt_graded", "graded", "Graded")]),
      dimension("dim_company", "Grading Company", [option("opt_psa", "psa", "PSA")], ofGraded),
      dimension("dim_grade", "Grade", [option("opt_ten", "ten", "10")], ofGraded),
    ),
  ),
};

const slab = { "option:Form": "Graded", "option:Grading Company": "PSA", "option:Grade": "10" };

/** What a new item can be of, and what can be known of how its seller got it. */
async function products({ insert, onBoth, checked, askCommit, commits, both, says }: Jobs) {
  await insert("inventory_catalog_items", { catalog_item_id: "cat_graded", title: "cat_graded", ...gradable });
  const of = (catalogItemId: string, given: Values) => at("loc_main", "3", { catalogItemId, ...given });
  const [commit] = await commits(
    own(
      of("cat_graded", { ...slab, ...cost, ...offer(3), "Purchase Date": "2026-11-30T10:00:00.123456789+05:30" }),
      of("cat_graded", { "option:Form": "Raw", "Purchase Date": "1900-01-01T00:00:00Z" }),
      of("cat_finish", { "option:Finish": "foil", ...cost, acquisitionCostAmount: "0" }),
      of("cat_finish", { ...offer(), listingPriceCurrencyCode: "eur" }),
      of("cat_plain", { totalQuantity: "2147483647", ...cost, acquisitionCostAmount: "9999999999.99" }),
    ),
  );
  await both("b-new");
  await says("b-new", commit);
  // Checked before a date like its own was refused.
  const [asked] = await checked([own(at("loc_back", "1", { ...cost, "Purchase Date": "1900-01-01T00:00:00Z" }))]);
  await onBoth(
    "UPDATE inventory_import_batch_rows SET acquisition_occurred_at='0026-11-30T10:00:00Z' WHERE batch_id=$1",
    [asked!.batch],
  );
  const early = await askCommit(asked!);
  await both("b-early");
  await says("b-early", early);
}

/** Stock that is there is added to, taken from or counted again. */
async function quantities({ commits, stocked, both, says, caughtUp }: Jobs) {
  await stocked(...places.map((place) => at(place, "5")));
  const [added] = await commits(
    own(
      at("loc_main", "2", { ...cost, "Purchase Date": "2026-11-30T10:00:00Z" }),
      at("loc_back", "-5"),
      at("loc_twin_1", "-1"),
      at("loc_twin_2", "1", offer()),
    ),
  );
  await both("c-added");
  await says("c-added", added);
  await caughtUp();
  const [counted] = await commits(
    recounted(
      at("loc_main", "7", offer(2)),
      at("loc_back", "0"),
      at("loc_twin_1", "9", cost),
      at("loc_twin_2", "2"),
      at("loc_shelf", "0"),
      at("loc_main", "4", { catalogItemId: "cat_plain", ...cost }),
      at("loc_back", "0", { catalogItemId: "cat_plain" }),
    ),
  );
  await both("c-counted");
  await says("c-counted", counted);
}

/** Nobody takes more than there is or what is held, even of a hold that its own
 * projection has not seen. */
async function held({ commits, stocked, hold, itemAt, caughtUp, both, outcomes, note, stock }: Jobs) {
  await stocked(...places.map((place) => at(place, "5")));
  for (const place of ["loc_main", "loc_back", "loc_twin_1"]) await hold(await itemAt(place), 3);
  await caughtUp();
  await hold(await itemAt("loc_twin_2"), 3);
  const requests = {
    "one that is held": own(at("loc_main", "-3")),
    "all that are free": own(at("loc_back", "-2")),
    "a count below those held": recounted(at("loc_twin_1", "2")),
    "one that is held since": own(at("loc_twin_2", "-3")),
    "one more than there are": own(at("loc_shelf", "-6")),
    "all there are": own(at("loc_bare", "-5")),
    "one of none": own(at("loc_main", "-1", { catalogItemId: "cat_plain" })),
  };
  const asked = await commits(...Object.values(requests));
  await both("d-taken");
  await outcomes(
    "d-taken",
    Object.keys(requests).map((what, i) => [what, asked[i]!]),
  );
  note("d-taken-stock", await stock());
}

/** The stock that a file's rows are weighed against, at a shelf of its own. */
type Shelf = Readonly<{
  /** An entry more. */
  more: (total: number, certificate?: string) => Promise<void>;
  /** So many more or fewer of one of its entries. */
  count: (delta: number, of?: number) => Promise<void>;
  hold: (quantity: number, of?: number) => Promise<void>;
  /** One of its rows is in stock already, in this entry. */
  imported: (row: number, of?: number) => Promise<void>;
  /** An entry that one of its rows made. */
  made: (row: number, total: number) => Promise<void>;
}>;
type Weighed = Readonly<{
  /** How many each entry has when the file is checked. */
  had?: readonly number[];
  file: (place: string) => CreateRequest;
  /** Before its commit is asked for, and after. */
  first?: (shelf: Shelf) => Promise<void>;
  then?: (shelf: Shelf) => Promise<void>;
}>;
const offered = (place: string, quantities: readonly number[]) =>
  quantities.map((quantity) => at(place, `${quantity}`, quantity > 1 ? offer(2) : {}));
const sets =
  (...quantities: number[]) =>
  (place: string) =>
    recounted(...offered(place, quantities));
const adds =
  (...quantities: number[]) =>
  (place: string) =>
    own(...offered(place, quantities));
/** Graded cards of one Product, each a listing of its own, some with a certificate. No
 * other place has a card of the same certificate. */
const slabs = (quantityMode: "add" | "replace", ...cards: (readonly [quantity: number, certificate?: string])[]) => {
  const rows = (place: string) =>
    cards.map(([quantity, certificate], i) => ({
      ...{ "Item ID": `${15001 + i}`, SKU: "Ten-1", ...priced, Quantity: `${quantity}`, Grader: "PSA" },
      ...(certificate && { "Certification Number": `${certificate}-${place.replaceAll("_", "-")}` }),
    }));
  return (place: string) => file("ebay-csv", rows(place), { quantityMode, defaultStorageLocationId: place });
};
const weighed: Readonly<Record<string, Weighed>> = {
  "rows that add up": { had: [5], file: sets(2, 3) },
  "rows that add up to two entries": { had: [3, 2], file: sets(2, 3) },
  "a row that two entries add up to since": { had: [5], file: sets(7), then: ({ more }) => more(2) },
  "a row, with another entry since": { had: [5], file: sets(4), then: ({ more }) => more(2) },
  "rows, with another entry since": { had: [5], file: sets(2, 3), then: ({ more }) => more(1) },
  "rows that no longer add up": { had: [5], file: sets(2, 3), then: ({ count }) => count(1) },
  "rows of a stock emptied since": { had: [5], file: sets(2, 3), then: ({ count }) => count(-5) },
  "rows that empty it": { had: [2, 3], file: sets(0, 0) },
  "rows of which one emptied it": {
    ...{ had: [2, 3], file: sets(0, 0) },
    then: ({ imported }) => imported(0),
  },
  "a row that counts none of nothing": { file: sets(0) },
  "a row, one held since": { had: [5], file: sets(0), then: ({ hold }) => hold(1) },
  "a row, some held since": { had: [5], file: sets(2), then: ({ hold }) => hold(3) },
  "a row of two emptied entries": {
    ...{ had: [1, 1], file: sets(2) },
    then: async ({ count }) => {
      await count(-1);
      await count(-1, 1);
    },
  },
  "a row whose other half is imported": {
    ...{ had: [5], file: sets(2, 3) },
    first: ({ imported }) => imported(0),
    then: ({ count }) => count(4),
  },
  "a row that takes from the oldest": { had: [2, 5], file: adds(-1) },
  "a row that joins the oldest": { had: [2, 5], file: adds(3) },
  "a row that no entry has enough for": { had: [2, 5], file: adds(-4) },
  "a row that takes more than there are": { had: [2, 5], file: adds(-8) },
  "a row that takes one held": { had: [5], file: adds(-3), then: ({ hold }) => hold(4) },
  "a row that makes the most there can be": { had: [2_147_483_640], file: adds(7) },
  "a row that passes the most there can be": { had: [2_147_483_640], file: adds(8) },
  "a row that passes it since": { had: [2_147_483_640], file: adds(5), then: ({ count }) => count(5) },
  "cards of nothing": { file: slabs("replace", [1, "101"], [1, "102"]) },
  "cards, with an entry since": { file: slabs("replace", [1, "101"], [1, "102"]), then: ({ more }) => more(1) },
  "a card that joins no entry": { had: [2], file: slabs("add", [1, "101"]) },
  "a card without a certificate": { had: [2], file: slabs("add", [1]) },
  "no card, of an entry of one": { had: [1], file: slabs("replace", [0, "101"]) },
  "no card, of an entry of several since": {
    ...{ had: [1], file: slabs("replace", [0, "101"]) },
    then: ({ count }) => count(2),
  },
  "no cards, of an entry of more since": {
    ...{ had: [2], file: slabs("replace", [0, "101"], [0, "102"]) },
    then: ({ count }) => count(1),
  },
  "no cards, of another entry since": {
    ...{ had: [1], file: slabs("replace", [0, "101"], [0, "102"]) },
    then: ({ more }) => more(2),
  },
  "a card of an emptied named one": {
    file: slabs("replace", [1, "101"]),
    then: async ({ more, count }) => {
      await more(1, "999");
      await count(-1);
    },
  },
  "a card this file already made": {
    file: slabs("replace", [1, "101"], [1, "102"]),
    then: ({ made }) => made(0, 3),
  },
  "a certificate missing": { had: [2], file: slabs("replace", [1, "101"], [1]), then: ({ count }) => count(-2) },
  "a certificate missing, one more since": {
    ...{ had: [2], file: slabs("replace", [1, "101"], [1]) },
    then: ({ count }) => count(1),
  },
  "no certificates": { had: [2], file: slabs("replace", [1], [1]), then: ({ count }) => count(-2) },
  "no certificates, one more since": {
    ...{ had: [2], file: slabs("replace", [1], [1]) },
    then: ({ count }) => count(1),
  },
};
const graded = {
  ...{ catalogItemId: "cat_ten", productId: "cat_ten::dim_form:opt_graded|dim_company:opt_psa|dim_grade:opt_ten" },
  selectedOptions: [
    { dimensionId: "dim_form", optionId: "opt_graded" },
    { dimensionId: "dim_company", optionId: "opt_psa" },
    { dimensionId: "dim_grade", optionId: "opt_ten" },
  ],
};

/** Whether each row was refused, and the first that its seller reads of why. */
const refusals = ({ batch }: Asked) =>
  `SELECT concat_ws(' ',row_number,status,split_part(validation_errors->>0,'. ',1)) AS line
    FROM inventory_import_batch_rows WHERE batch_id='${batch}' ORDER BY row_number`;

/** The rows for one stock are weighed together against what its seller has of it by then,
 * whether the seller's list has seen that or not. */
async function weighing(jobs: Jobs) {
  const { native, inc, onBoth, insert, askCommit, checked, entry, recount, hold, caughtUp, shelf } = jobs;
  const { both, note, lines, rowStates, unstocked } = jobs;
  const rowIds = async ({ batch }: Asked) =>
    (
      await all(native, "SELECT row_id FROM inventory_import_batch_rows WHERE batch_id=$1 ORDER BY row_number", [batch])
    ).map(({ row_id }) => String(row_id));
  await insert("inventory_catalog_items", { catalog_item_id: "cat_ten", title: "cat_ten", ...gradable });
  await insert("inventory_import_account_sku_mappings", {
    ...{ mapping_id: "map_ten", account_id: SELLER, seller_sku: "Ten-1", normalized_seller_sku: "ten-1" },
    ...{ catalog_item_id: "cat_ten", selected_options: graded.selectedOptions },
    ...{ created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z" },
  });
  for (const list of ["seen", "behind"]) {
    const whats = Object.entries(weighed);
    const places = whats.map((_, i) => `loc_${list}_${String(i).padStart(2, "0")}`);
    const kinds = whats.map(([, { file }]) => (file("").sourceKey === "ebay-csv" ? graded : {}));
    const entries: string[][] = whats.map(() => []);
    const more = async (i: number, total: number, certificate?: string, id?: string) => {
      const itemId = id ?? `inv_${list}_${i}_${entries[i]!.length}`;
      entries[i]!.push(itemId);
      const card = { gradingCompany: "PSA", grade: "10", population: null, conditionDescriptors: [] };
      const gradedCard = kinds[i] === graded ? { ...card, certificationNumber: certificate ?? null } : null;
      await entry(itemId, places[i]!, total, { ...kinds[i], gradedCard });
    };
    for (const [i, [, { had = [] }]] of whats.entries()) {
      await shelf(places[i]!);
      for (const total of had) await more(i, total);
    }
    await caughtUp();
    const files = await checked(whats.map(([, { file }], i) => file(places[i]!)));
    const at = (i: number): Shelf => ({
      more: (total, certificate) => more(i, total, certificate),
      count: (delta, of = 0) => recount(entries[i]![of]!, delta, [native, inc]),
      hold: (quantity, of = 0) => hold(entries[i]![of]!, quantity),
      imported: async (row, of = 0) => {
        const id = (await rowIds(files[i]!))[row];
        await onBoth(
          `UPDATE inventory_import_batch_rows SET status='committed',commit_generation=1,committed_at=created_at,
              committed_inventory_item_id=$2 WHERE row_id=$1`,
          [id, entries[i]![of]],
        );
        await onBoth("UPDATE inventory_import_batches SET committed_count=committed_count+1 WHERE batch_id=$1", [
          files[i]!.batch,
        ]);
      },
      made: async (row, total) => more(i, total, undefined, (await rowIds(files[i]!))[row]!.replace("imr_", "inv_")),
    });
    // Each of them can be imported until something changes.
    const accepted = await Promise.all(files.map((file) => rowStates(native, file)));
    expect(whats.map(([what], i) => [what, accepted[i]]).filter(([, said]) => said!.includes("rejected"))).toEqual([]);
    const asked: Asked[] = [];
    for (const [i, [, { first }]] of whats.entries()) {
      await first?.(at(i));
      asked.push(await askCommit(files[i]!));
    }
    for (const [i, [, { then }]] of whats.entries()) await then?.(at(i));
    if (list === "seen") await caughtUp();
    await both(`q-${list}`);
    for (const [i, [what]] of whats.entries())
      note(
        `q-${list}-${what}`,
        await lines(refusals(asked[i]!)),
        await lines(`SELECT sum(COALESCE(e.payload->>'totalQuantity',e.payload->>'quantityDelta')::int) AS line
            FROM event_store_events made JOIN event_store_events e USING (stream_id)
            WHERE made.event_type='inventory.item.created' AND made.payload->>'storageLocationId'='${places[i]}'
            GROUP BY made.global_position ORDER BY made.global_position`),
      );
    await unstocked();
  }
}

/** A sold-out card that a file adds one of, and who else may have its certificate. */
type Certified = Readonly<{
  number: string | null;
  /** How many of it are left. */
  left?: number;
  /** Another item, of which there is one. */
  other?: Readonly<{ certificationNumber?: string | null; gradingCompany?: string; accountId?: string }>;
  /** Who took the certificate last, if anyone did since that is recorded. */
  holder?: "itself" | "other" | "nothing";
  /** What becomes of the other that the seller's list does not see. */
  since?: "sold" | "a gap in its history";
  unlisted?: boolean;
}>;
const certified: Readonly<Record<string, Certified>> = {
  "no other has it": { number: "1001" },
  "it took it before": { number: "1002", holder: "itself" },
  "its holder never was": { number: "1003", holder: "nothing" },
  "it has no number": { number: null, other: {} },
  "its number names no card": { number: "N/A", other: {} },
  "its number is all noughts": { number: "000", other: {} },
  "it is not sold out": { number: "1004", left: 1, other: {} },
  "another has it": { number: "1005", other: {} },
  "another that took it, unlisted": { number: "1006", other: {}, holder: "other", unlisted: true },
  "another, written otherwise": { number: "ab 1007", other: { certificationNumber: "#\uff21B1007" } },
  "another company's": { number: "1008", other: { gradingCompany: "BGS" } },
  "another seller's": { number: "1009", other: { accountId: "acc_other" } },
  "another that sold since": { number: "1010", other: {}, holder: "other", since: "sold" },
  "another that nobody can read": { number: "1011", other: {}, since: "a gap in its history" },
};
const psa = (certificationNumber: string | null) => ({
  ...{ gradingCompany: "PSA", grade: "10", certificationNumber, population: null, conditionDescriptors: [] },
});

/** A card comes back into stock only while no other item in stock has its certificate. */
async function certificates(jobs: Jobs) {
  const { native, inc, onBoth, insert, entry, recount, caughtUp, shelf, commits, both, note, lines, unstocked } = jobs;
  const { ts, start, probe, drain, addOne, otherControl, hinder, unhinder, until, asleep, busy, parity } = jobs;
  const one = (place: string) => at(place, "1", { catalogItemId: "cat_ten", ...slab });
  /** A card of which there are so many left, alone at its shelf. */
  const card = async (id: string, number: string | null, left = 0) => {
    await entry(`inv_${id}`, `loc_${id}`, 1, { ...graded, gradedCard: psa(number) });
    if (left !== 1) await recount(`inv_${id}`, left - 1, [native, inc]);
  };
  const took = (company: string, certificate: string, itemId: string) =>
    insert("inventory_certificate_holders", {
      ...{ account_id: SELLER, grading_company: company, certificate, item_id: itemId },
    });
  const stocks = (place: string) =>
    lines(`SELECT sum(COALESCE(e.payload->>'totalQuantity',e.payload->>'quantityDelta')::int) AS line
      FROM event_store_events made JOIN event_store_events e USING (stream_id)
      WHERE made.event_type='inventory.item.created' AND made.payload->>'storageLocationId'='${place}'
        AND made.payload->>'catalogItemId'='cat_ten' GROUP BY made.stream_id`);
  const holders = () =>
    lines(
      "SELECT certificate||' '||item_id AS line FROM inventory_certificate_holders ORDER BY certificate COLLATE \"C\"",
    );

  const whats = Object.entries(certified);
  for (const [i, [, { number, left, other, holder }]] of whats.entries()) {
    await shelf(`loc_t_${i}`);
    await card(`t_${i}`, number, left);
    if (other) {
      const { accountId = SELLER, ...given } = other;
      await entry(`inv_t_${i}_other`, "loc_main", 1, {
        ...graded,
        accountId,
        gradedCard: { ...psa(number), ...given },
      });
    }
    const by = { itself: `inv_t_${i}`, other: `inv_t_${i}_other`, nothing: "inv_never" };
    if (holder) await took("PSA", String(number), by[holder]);
  }
  await caughtUp();
  for (const [i, [, { since, unlisted }]] of whats.entries()) {
    const other = `inv_t_${i}_other`;
    if (unlisted) await onBoth("UPDATE inventory_items SET total_quantity=0 WHERE item_id=$1", [other]);
    if (since) await recount(other, -1, [native, inc]);
    if (since === "a gap in its history") {
      await recount(other, 1, [native, inc]);
      await onBoth(`DELETE FROM event_store_events WHERE stream_id='inventory.item-${other}' AND stream_version=2`);
    }
  }
  // The other row of each file is stocked whatever becomes of the card.
  const asked = await commits(...whats.map((_, i) => own(one(`loc_t_${i}`), at(`loc_t_${i}`, "1"))));
  await both("t-raised");
  for (const [i, [what]] of whats.entries())
    note(`t-${what}`, await lines(refusals(asked[i]!)), await stocks(`loc_t_${i}`));
  note("t-taken", await holders());
  await unstocked();

  for (const id of ["one", "two"]) await shelf(`loc_${id}`);
  /** Two sold-out cards of one certificate. */
  const twins = async () => {
    for (const id of ["one", "two"]) await card(id, "2001");
    await caughtUp();
  };
  const became = async (tag: string, ...files: Asked[]) => {
    for (const file of files) note(`${tag}-says`, await lines(refusals(file)));
    note(`${tag}-stock`, await stocks("loc_one"), await stocks("loc_two"), await holders());
  };
  await twins();
  const [together] = await commits(own(one("loc_one"), one("loc_two")));
  await both("t-one-file");
  await became("t-one-file", together);
  await unstocked();

  // Two imports at once. However many workers there are, one row is put into stock at a time.
  await twins();
  const files = await commits(own(one("loc_one")), own(one("loc_two")));
  // Each finds nothing while the other has it, so what both leave is worked after them.
  await Promise.all([start().receipt(), ts(native, otherControl, { worker: "other-worker" })]);
  await drain();
  await ts();
  await parity(false);
  await became("t-two-files", ...files);
  await unstocked();

  // Its seller adds the first card while a pass adds the second, and the later one waits.
  for (const first of ["the seller", "the pass"]) {
    await twins();
    const [commit] = await commits(own(one("loc_two")));
    await hinder("event_store_events", "PERFORM pg_sleep(1)");
    const add = (db = native) =>
      addOne(db, "inv_one").then(
        () => "added",
        (error: Error) => error.message,
      );
    const [ahead, behind] = first === "the seller" ? [add, probe] : [probe, add];
    const earlier = ahead();
    await until("the earlier one's event", asleep);
    const later = behind();
    await until("the later one's wait", () => busy("wait_event_type='Lock'"));
    note(`t-${first}-first`, await earlier, await later);
    await unhinder();
    if (first === "the seller") note(`t-${first}-first-too`, await add(inc), await drain(), await ts());
    else note(`t-${first}-first-too`, await drain(), await ts(), await add(inc));
    await parity(false);
    await became(`t-${first}-first`, commit);
    await unstocked();
  }
}

/** A card whose row is stored with a grader and a number, and what its seller has. */
type Named = Readonly<{
  card?: readonly [ebayGrader: string, ebayCertificate: string];
  /** The row doesn't say that it names one card, without which the two count for nothing. */
  unsaid?: boolean;
  quantityMode?: "add" | "replace";
  /** The certificate of another item in stock. */
  other?: string;
  /** The certificate of an entry of its shelf that is sold out, if it has one. */
  emptied?: string | null;
}>;
const named: Readonly<Record<string, Named>> = {
  "a card": { card: ["PSA", "5001"] },
  "a card, written otherwise": { card: ["Professional Sports Authenticator (PSA)", " #\uff15\uff10 02 "] },
  "another company's": { card: ["BGS", "5003"] },
  "no card's number": { card: ["PSA", "N/A"] },
  "a row that says no card": { card: ["PSA", "5005"], unsaid: true },
  "one in stock already": { card: ["psa", "5006"], other: "5006" },
  "one counted": { card: ["PSA", "5007"], quantityMode: "replace" },
  "one counted, of a sold-out entry": { card: ["PSA", "5008"], quantityMode: "replace", emptied: null },
  "one counted, of a sold-out card": { card: ["PSA", "5009"], quantityMode: "replace", emptied: "5009" },
  "one counted without its number, of a sold-out entry": { quantityMode: "replace", emptied: null },
};

/** An item that an import makes of a card keeps the number of the card, and is that card. */
async function numbers(jobs: Jobs) {
  const { native, inc, onBoth, entry, recount, caughtUp, shelf, checked, askCommit, itemAt, both, note, lines } = jobs;
  const { unstocked } = jobs;
  /** Each file's rows are stored with these two, or as a release that keeps neither stores them. */
  const commit = async (asking: readonly (readonly [CreateRequest, Named["card"]])[]) => {
    const files = await checked(asking.map(([request]) => request));
    const asked: Asked[] = [];
    for (const [i, [, card]] of asking.entries()) {
      const stored = card ? { ebayGrader: card[0], ebayCertificate: card[1] } : {};
      await onBoth(
        `UPDATE inventory_import_batch_rows
          SET raw_row=raw_row-ARRAY['ebayGrader','ebayCertificate']||$2::text::jsonb WHERE batch_id=$1`,
        [files[i]!.batch, JSON.stringify(stored)],
      );
      asked.push(await askCommit(files[i]!));
    }
    return asked;
  };
  const became = async (what: string, { batch }: Asked, place: string) =>
    note(
      `u-${what}`,
      await lines(`SELECT concat_ws(' ',status,validation_errors->>0) AS line FROM inventory_import_batch_rows
          WHERE batch_id='${batch}' ORDER BY row_number`),
      await lines(`SELECT concat_ws(' ',sum(COALESCE(e.payload->>'totalQuantity',e.payload->>'quantityDelta')::int),
            COALESCE(made.payload#>>'{gradedCard,certificationNumber}','unnumbered')) AS line
          FROM event_store_events made JOIN event_store_events e USING (stream_id)
          WHERE made.event_type='inventory.item.created' AND made.payload->>'storageLocationId'='${place}'
          GROUP BY made.global_position,made.payload ORDER BY made.global_position`),
    );
  const whats = Object.entries(named);
  const places = whats.map((_, i) => `loc_u_${i}`);
  for (const [i, [, { other, emptied }]] of whats.entries()) {
    await shelf(places[i]!);
    if (other) await entry(`inv_u_${i}_other`, "loc_main", 1, { ...graded, gradedCard: psa(other) });
    if (emptied === undefined) continue;
    await entry(`inv_u_${i}`, places[i]!, 1, { ...graded, gradedCard: psa(emptied) });
    await recount(`inv_u_${i}`, -1, [native, inc]);
  }
  await caughtUp();
  const asked = await commit(
    whats.map(([, { card, unsaid, quantityMode = "add" }], i) => [
      slabs(quantityMode, unsaid ? [1] : [1, "1"])(places[i]!),
      card,
    ]),
  );
  await both("u-named");
  for (const [i, [what]] of whats.entries()) await became(what, asked[i]!, places[i]!);
  note("u-taken", await lines("SELECT certificate AS line FROM inventory_certificate_holders ORDER BY 1"));
  await unstocked();

  // Cards that an import made and that are sold, before the seller's list has either.
  const sold = { numbered: "6001", unnumbered: undefined } as const;
  for (const what of Object.keys(sold)) await shelf(`loc_u_${what}`);
  await commit(
    Object.entries(sold).map(([what, number]) => [
      slabs("add", [1, "1"])(`loc_u_${what}`),
      number && (["PSA", number] as const),
    ]),
  );
  await both("u-made");
  for (const what of Object.keys(sold)) await recount(await itemAt(`loc_u_${what}`), -1, [native, inc]);
  const counted = await commit(
    Object.keys(sold).map((what) => [slabs("replace", [1])(`loc_u_${what}`), undefined] as const),
  );
  await both("u-counted");
  for (const [i, what] of Object.keys(sold).entries())
    await became(`one more of a sold card that is ${what}`, counted[i]!, `loc_u_${what}`);
}

/** What the events of an item can be that are not a history of the seller's stock. */
const unreadable: Readonly<Record<string, (stream: string) => string>> = {
  "an event of a later release": (stream) =>
    `UPDATE event_store_events SET event_type='inventory.item.renamed' WHERE stream_id='${stream}' AND stream_version=2`,
  "a change of no number": (stream) =>
    `UPDATE event_store_events SET payload=jsonb_set(payload,'{quantityDelta}','"one"') WHERE stream_id='${stream}' AND stream_version=2`,
  "a change of half an item": (stream) =>
    `UPDATE event_store_events SET payload=jsonb_set(payload,'{quantityDelta}','0.5') WHERE stream_id='${stream}' AND stream_version=2`,
  "another seller's item": (stream) =>
    `UPDATE event_store_events SET payload=jsonb_set(payload,'{accountId}','"acc_other"') WHERE stream_id='${stream}' AND stream_version=1`,
  "another item's history": (stream) =>
    `UPDATE event_store_events SET payload=jsonb_set(payload,'{itemId}','"inv_other"') WHERE stream_id='${stream}' AND stream_version=1`,
  "a gap": (stream) => `DELETE FROM event_store_events WHERE stream_id='${stream}' AND stream_version=2`,
  "no creation": (stream) => `DELETE FROM event_store_events WHERE stream_id='${stream}' AND stream_version=1`,
};

/** Files that can't say how much to set are refused when they are checked. What is held is
 * left to the commit. */
const unclear: Readonly<Record<string, Weighed>> = {
  "rows that don't add up": { had: [4], file: sets(2, 3) },
  "rows of nothing": { file: sets(2, 3) },
  "a row of two entries": { had: [5, 2], file: sets(4) },
  "no certificates": { had: [1], file: slabs("replace", [1], [1]) },
  "a certificate missing": { file: slabs("replace", [1, "101"], [1]) },
  "cards of an entry": { had: [1], file: slabs("replace", [1, "101"], [1, "102"]) },
  "no card, of an entry of several": { had: [3], file: slabs("replace", [0, "101"]) },
  "one that is held": { had: [5], file: sets(2) },
  "a row more, of its own": { had: [4], file: (place) => recounted(...offered(place, [2, 3]), at("loc_main", "1")) },
};
async function doubted({ entry, hold, caughtUp, shelf, ask, both, note, lines }: Jobs) {
  const asked: Asked[] = [];
  for (const [i, { had = [], file }] of Object.values(unclear).entries()) {
    const place = `loc_doubted_${i}`;
    await shelf(place);
    const kind = file(place).sourceKey === "ebay-csv" ? graded : {};
    for (const [of, total] of had.entries()) await entry(`inv_doubted_${i}_${of}`, place, total, kind);
  }
  await hold(`inv_doubted_${Object.keys(unclear).indexOf("one that is held")}_0`, 4);
  await caughtUp();
  for (const [i, { file }] of Object.values(unclear).entries()) asked.push(await ask(file(`loc_doubted_${i}`)));
  await both("s-doubted");
  for (const [i, what] of Object.keys(unclear).entries()) note(`s-${what}`, await lines(refusals(asked[i]!)));
}

/** Rows of items whose history cannot be read. */
async function illegible({ native, inc, onBoth, entry, recount, caughtUp, shelf, ...jobs }: Jobs) {
  const { checked, askCommit, drain, ts, note, unitStates, unstocked } = jobs;
  for (const list of ["seen", "behind"])
    for (const [i, [what, spoil]] of Object.entries(unreadable).entries()) {
      const [place, itemId] = [`loc_illegible_${list}_${i}`, `inv_illegible_${list}_${i}`];
      await shelf(place);
      await entry(itemId, place, 5);
      await recount(itemId, 1, [native, inc]);
      await recount(itemId, 1, [native, inc]);
      await caughtUp();
      const [asked] = await checked([own(at(place, "1"), at("loc_main", "1"))]);
      const commit = await askCommit(asked!);
      await onBoth(spoil(`inventory.item-${itemId}`));
      if (list === "behind") await onBoth("UPDATE inventory_items SET last_stream_version=1");
      note(`r-${list}-${what}`, await drain(), await ts());
      for (const db of [native, inc]) note(`r-${list}-${what}-says`, await unitStates(db, commit));
      await unstocked();
    }
}

type Change = (asked: Asked) => string;
const change =
  (table: string, key: string, of: (asked: Asked) => string) =>
  (set: string): Change =>
  (asked) =>
    `UPDATE inventory_import_${table} SET ${set} WHERE ${key}='${of(asked)}'`;
const input = change("commit_inputs", "input_id", (asked) => asked.input);
const batch = change("batches", "batch_id", (asked) => asked.batch);
const job = change("batch_jobs", "job_id", (asked) => asked.job);
const row = change("batch_rows", "batch_id", (asked) => asked.batch);
const audit = (key: string, value: string) =>
  job(`event_context=jsonb_set(event_context,'{audit,${key}}','"${value}"')`);

/** What a job was asked for, or by whom, when it has two rows. */
const ofJobs: Readonly<Record<string, Change>> = {
  "a value of its input": input("accepted_rows=jsonb_set(accepted_rows,'{0,quantity_delta}','9')"),
  "the hash of its input": input("snapshot_hash=repeat('0',64)"),
  "the count of its input": input("row_count=3"),
  "the tenant of its input": input("tenant_id='tnt_other'"),
  "the asker of its input": input("actor_user_id='usr_other'"),
  "the seller of its input": input("account_id='acc_other'"),
  "its input has no rows": input("accepted_rows='{}'"),
  "its input is gone": ({ input }) => `DELETE FROM inventory_import_commit_inputs WHERE input_id='${input}'`,
  "it names no input": job("payload=payload #- '{commit,inputId}'"),
  "it names no seller": job("payload=payload-'accountId'"),
  "it names no batch": job("payload=payload-'batchId'"),
  "it has no context": job("event_context=NULL"),
  "another asked for it": audit("performedByUserId", "usr_other"),
  "it was asked for another seller": audit("forAccountId", "acc_other"),
  "its batch is gone": ({ batch }) => `DELETE FROM inventory_import_batches WHERE batch_id='${batch}'`,
  "its batch is of a source that is not known": batch("source_key='other-csv'"),
  "its batch is of another source": batch("source_key='saved-list'"),
  "its batch is a Live export's": ({ batch, job, input }) =>
    `INSERT INTO inventory_import_connector_shadows (batch_id,account_id,provider_key,connection_id,snapshot_id,export_sequence,job_id,input_id,captured_at)
      VALUES ('${batch}','${SELLER}','tcgplayer','conn_live','snapshot-1',1,'${job}','${input}',now())`,
  "a unit has no row": ({ job }) =>
    `INSERT INTO inventory_import_batch_work_units (job_id,unit_id,unit_kind,state,payload,created_at,updated_at)
      SELECT job_id,'imr_none','commit-row-v1','queued','{"rowNumber":9}',created_at,created_at FROM inventory_import_batch_jobs WHERE job_id='${job}'`,
};
/** What became of one row, and of its batch. */
const ofRows: Readonly<Record<string, Change>> = {
  "it was rejected": row("status='rejected'"),
  "it is gone": ({ batch }) => `DELETE FROM inventory_import_batch_rows WHERE batch_id='${batch}'`,
  "another has it": row("commit_claim_token='other',commit_claimed_until=updated_at+interval '1 hour'"),
  "another had it": row("commit_claim_token='other',commit_claimed_until=updated_at"),
  "it is in stock": row(
    "status='committed',commit_generation=1,committed_at=created_at,committed_inventory_item_id='inv_before'",
  ),
  "its batch is another seller's": batch("account_id='acc_other'"),
};
/** What a row relies on that others change, each of one row that has it to itself. */
type Relied = readonly [what: string, set: string | null, given?: Values];
const links: readonly Relied[] = [
  ["its link is as it was", "revision=revision+1"],
  ["its link names another Product", "product_id='cat_sealed::older'"],
  ["its link names another item", "catalog_item_id='cat_plain'"],
  ["its link is ignored", "ignored=true"],
  ["its link is matched again", "state='matching',facts='{}',catalog_item_id=NULL,product_id=NULL"],
  [
    "its link asks its seller",
    `state='needs-you',reason='choose-condition',dimension_id='dim_condition',question_options='[{"optionId":"opt_nm"}]'`,
  ],
  ["its link is left out", "state='excluded',reason='not-in-catalog'"],
  ["its link is gone", null],
];
const shelves: readonly Relied[] = [
  ["its shelf is archived", "is_archived=true"],
  ["the shelf of its stock is archived", "is_archived=true", { stocked: "1" }],
  ["its shelf is gone", null],
  ["its shelf is another seller's", "account_id='acc_other'"],
  ["the shelf of its offer is another seller's", "account_id='acc_other'", { stocked: "1", ...offer() }],
  ["its shelf has no address", "ship_from_address='{}'"],
  ["the shelf of its offer has no address", "ship_from_address='{}'", offer()],
  ["the shelf of its offer has another name", "name='Another shelf'", offer()],
];
const items: readonly Relied[] = [
  ["its item is no longer active", "status='draft'"],
  ["the item of its stock is no longer active", "status='draft'", { stocked: "1" }],
  ["its item is gone", null],
  ["its item has options", `product_schema='${JSON.stringify(schemaOf(dimension("dim_form", "Form", [])))}'`],
];

/** What changes between a seller's asking and a row's turn. */
async function changed(jobs: Jobs) {
  const { insert, onBoth, commits, stocked, shelf, both, outcomes, note, stock } = jobs;
  await stocked(at("loc_main", "5"));
  const whats = Object.entries(ofJobs);
  const two = own(good, good);
  // At once, as asking for more works through those asked for before.
  const asked = await commits(...[...whats, ...whats].map(() => two));
  const [byUnits, whole] = [asked.slice(0, whats.length), asked.slice(whats.length)];
  for (const [i, [, of]] of whats.entries()) {
    await uncut(jobs, whole[i]!);
    for (const one of [byUnits[i]!, whole[i]!]) await onBoth(of(one));
  }
  await both("e-jobs");
  await outcomes(
    "e-by-units",
    whats.map(([what], i) => [what, byUnits[i]!]),
  );
  await outcomes(
    "e-whole",
    whats.map(([what], i) => [what, whole[i]!]),
  );
  note("e-jobs-stock", await stock());

  const rows: (readonly [string, CreateRequest, Change])[] = [];
  for (const [what, of] of Object.entries(ofRows)) rows.push([what, own(good), of]);
  const relied = (table: string, key: string, id: string, set: string | null) => () =>
    set ? `UPDATE ${table} SET ${set} WHERE ${key}='${id}'` : `DELETE FROM ${table} WHERE ${key}='${id}'`;
  const before: Values[] = [];
  const found = "2026-12-01T10:00:00.000Z";
  for (const [i, [what, set]] of links.entries()) {
    const sku_id = `${8101 + i}`;
    await insert("inventory_catalog_external_product_references", {
      ...{
        provider_key: "tcgplayer",
        external_key: `sku:${sku_id}`,
        catalog_item_id: "cat_sealed",
        selected_options: [],
      },
    });
    await insert("inventory_channel_sku_links", {
      ...{ account_id: SELLER, provider_key: "tcgplayer", sku_id, connection_id: "conn_links", listing: {} },
      ...{ state: "matched", catalog_item_id: "cat_sealed", product_id: "cat_sealed::", selected_options: [] },
      ...{ evidence_digest: "d".repeat(64), next_attempt_at: found, updated_at: found },
    });
    const request = file("tcgplayer-csv", [{ SKU: sku_id, ...priced }]);
    rows.push([what, request, relied("inventory_channel_sku_links", "sku_id", sku_id, set)]);
  }
  for (const [i, [what, set, { stocked: there, ...given } = {}]] of shelves.entries()) {
    const storage_location_id = `loc_changed_${i}`;
    await shelf(storage_location_id);
    if (there) before.push(at(storage_location_id, there));
    const of = relied("inventory_storage_locations", "storage_location_id", storage_location_id, set);
    rows.push([what, own(at(storage_location_id, "1", given)), of]);
  }
  for (const [i, [what, set, { stocked: there } = {}]] of items.entries()) {
    const catalogItemId = `cat_changed_${i}`;
    await insert("inventory_catalog_items", { catalog_item_id: catalogItemId, title: catalogItemId, status: "active" });
    if (there) before.push(at("loc_main", there, { catalogItemId }));
    const of = relied("inventory_catalog_items", "catalog_item_id", catalogItemId, set);
    rows.push([what, own(at("loc_main", "1", { catalogItemId })), of]);
  }
  await stocked(...before);
  const each = await commits(...rows.map(([, request]) => request));
  for (const [i, [, , of]] of rows.entries()) await onBoth(of(each[i]!));
  await both("e-rows");
  await outcomes(
    "e-rows",
    rows.map(([what], i) => [what, each[i]!]),
  );
  note("e-rows-stock", await stock());
}

/** What a commit left behind is asked for again. Rows that are in stock stay as they are. */
async function again({ checked, askCommit, stocked, onBoth, both, says, caughtUp }: Jobs) {
  await stocked(at("loc_main", "5"));
  // Marketplace accepts none of their offers.
  const eight = at("loc_main", "8", offer(REFUSED));
  const [asked] = await checked([own(eight, eight, eight)]);
  const last = "UPDATE inventory_import_batch_rows SET commit_claimed_until=NULL,commit_claim_token=";
  await onBoth(
    "UPDATE inventory_import_batch_rows SET commit_claim_token='other',commit_claimed_until=updated_at+interval '1 hour' WHERE batch_id=$1 AND row_number=4",
    [asked!.batch],
  );
  const first = await askCommit(asked!);
  await both("f-first");
  await says("f-first", first);
  await caughtUp();
  await onBoth(`${last}NULL WHERE batch_id=$1 AND row_number=4`, [asked!.batch]);
  const second = await askCommit(asked!);
  await both("f-again");
  await says("f-again", second);
}

/** A repricing that relies on an item's stock is settled before the stock changes. */
async function repriced(jobs: Jobs) {
  const { native, inc, commits, stocked, itemAt, reserve, both, says, note, probe, drain, ts, lapse, lines } = jobs;
  const { state, unitStates, parity } = jobs;
  await stocked(...places.slice(0, 4).map((place) => at(place, "5")));
  const [one, two, three, four] = await Promise.all(places.slice(0, 4).map(itemAt));
  await reserve(`inventory.item-${one}`, "one", "OPEN");
  await reserve(`inventory.channel-stock-allocation-${two}`, "two", "COMMITTED");
  await reserve(`predicate:["repricing-stock","${SELLER}","${three}"]`, "three", "OPEN");
  const settled = () =>
    lines(
      "SELECT concat_ws(' ',request_id,status,release_status) AS line FROM event_owner_stream_reservations ORDER BY created_at",
    );
  const [commit] = await commits(own(...places.slice(0, 3).map((place) => at(place, "1"))));
  await both("g-settled");
  await says("g-settled", commit);
  note("g-settled-with", await settled());

  // Nobody can say yet how this one ends, so its row waits.
  const ended = await reserve(`inventory.item-${four}`, "four");
  const [waiting] = await commits(own(at("loc_twin_2", "1")));
  note("g-waits", await probe(), await ts(), await state(native, waiting), await unitStates(native, waiting));
  await ended("COMMITTED");
  await lapse();
  // The two try a row that waits at another pace. Neither counts that as an attempt of its job.
  note("g-waited", await drain(), await ts());
  await parity(false);
  expect(await state(native, waiting)).toBe(await state(inc, waiting));
  await says("g-waited", waiting);
  note("g-waited-for", await settled());
}

/** A row's stock is stored with the end of its unit, or neither is, whatever ends the
 * pass in between. */
async function interrupted(jobs: Jobs) {
  const { native, control, stocked, commits, start, probe, drain, ts, lapse, note, parity, says, unitStates } = jobs;
  const { stock, hinder, unhinder, until, asleep, ended, depose, unstocked } = jobs;
  // Under way once the change that its first row makes is being written.
  const begin = async () => {
    await stocked(at("loc_main", "5"), at("loc_back", "5"));
    const [commit] = await commits(own(at("loc_main", "2", offer()), at("loc_back", "-1"), at("loc_shelf", "3")));
    await hinder("event_store_events", "PERFORM pg_sleep(1)");
    const pass = start();
    await until("a row under way", asleep);
    return { commit, pass };
  };
  const finish = async (tag: string, commit: Asked, whole = false) => {
    note(`${tag}-finished`, await drain(), await ts());
    await parity(whole);
    await says(`${tag}-finished`, commit);
    await unstocked();
  };

  const stopping = await begin();
  stopping.pass.stop();
  note("h-stopped", await stopping.pass.receipt(), await unitStates(native, stopping.commit), await stock());
  await unhinder();
  await finish("h-stopped", stopping.commit, true);

  const dying = await begin();
  await dying.pass.crash();
  await ended();
  await unhinder();
  await control.query("UPDATE platform_control_leases SET expires_at=now()");
  note("h-crashed", await probe({ owner: "another-worker" }), await unitStates(native, dying.commit), await stock());
  await lapse([native]);
  await finish("h-crashed", dying.commit);

  const deposed = await begin();
  await depose();
  note("h-deposed", await deposed.pass.receipt(), await unitStates(native, deposed.commit), await stock());
  await unhinder();
  await control.query("DELETE FROM platform_control_leases");
  await lapse([native]);
  await finish("h-deposed", deposed.commit);
}

/** A commit is given a unit for each of its rows or none at all, and one that lacks
 * some goes on with those rows too. */
async function cut(jobs: Jobs) {
  const { native, control, onBoth, commits, start, drain, ts, lapse, note, parity, says, state, unitStates } = jobs;
  const { hinder, unhinder, until, asleep, ended, unstocked } = jobs;
  // None are counted where there are none, so that nothing is left to do for a row.
  const [dying] = await commits(recounted(...Array.from({ length: 205 }, () => at("loc_main", "0"))));
  await uncut(jobs, dying);
  const halfway = "IF NEW.payload->>'rowNumber'='100' THEN PERFORM pg_sleep(1); END IF";
  await hinder("inventory_import_batch_work_units", halfway);
  const pass = start();
  await until("half of the units", asleep);
  await pass.crash();
  await ended();
  await unhinder();
  note("i-crashed", await state(native, dying), await unitStates(native, dying));
  await control.query("DELETE FROM platform_control_leases");
  await lapse([native]);
  note("i-crashed-finished", await drain(), await ts());
  await parity(false);
  await says("i-crashed-finished", dying);
  await unstocked();

  const [some] = await commits(own(...places.slice(0, 4).map((place, i) => at(place, `${i + 1}`))));
  await onBoth("DELETE FROM inventory_import_batch_work_units WHERE job_id=$1 AND payload->>'rowNumber'>'3'", [
    some.job,
  ]);
  note("i-some-units", await drain());
  await says("i-some-units", some);
}

/** What is in stock is not put there again for a unit or a job that does not say so. */
async function leftovers({ native, onBoth, stocked, commits, drain, both, note, says, state }: Jobs) {
  await stocked(at("loc_main", "5"));
  const [commit] = await commits(own(at("loc_main", "2", offer()), at("loc_back", "3")));
  await both("j-committed");
  const reopen = async (status: string) => {
    await onBoth(
      "UPDATE inventory_import_batch_jobs SET status=$2,completed_at=NULL,result=NULL,next_eligible_at=created_at WHERE job_id=$1",
      [commit.job, status],
    );
    await onBoth("DELETE FROM inventory_import_batch_job_events WHERE job_id=$1", [commit.job]);
  };
  await reopen("running");
  await onBoth(
    `UPDATE inventory_import_batch_work_units SET state='running',claim_owner_id='lost-worker',claim_token='durable-job-claim_lost',
        claimed_until=created_at,completed_at=NULL,result=NULL WHERE job_id=$1 AND payload->>'rowNumber'='3'`,
    [commit.job],
  );
  await both("j-unit-lost");
  await says("j-unit-lost", commit);
  await reopen("queued");
  await both("j-all-ended-queued");
  note("j-all-ended-queued-says", await state(native, commit));
  // The incumbent does not look at a running job that nobody has claimed.
  await reopen("running");
  note("j-all-ended-running", await drain(), await state(native, commit));
  await says("j-all-ended", commit);
}

/** Either worker goes on with what the other has left. */
async function handover(jobs: Jobs) {
  const { native, control, stocked, commits, start, probe, drain, ts, lapse, note, parity, says, unitStates } = jobs;
  const { hinder, unhinder, until, asleep, ended, quiet, unstocked } = jobs;
  const begin = async () => {
    await stocked(at("loc_main", "5"));
    const rows = [at("loc_main", "1", offer()), at("loc_back", "2"), at("loc_twin_1", "3"), at("loc_twin_2", "4")];
    const [commit] = await commits(own(...rows));
    await hinder("event_store_events", "PERFORM pg_sleep(0.5)");
    return commit;
  };
  const handed = await begin();
  const stop = new AbortController();
  const partial = ts(native, control, { signal: stop.signal });
  await until("a row in stock", async () => (await unitStates(native, handed)).includes("completed"));
  stop.abort();
  await partial.catch(() => {});
  await quiet();
  await unhinder();
  await lapse([native]);
  const left = (await unitStates(native, handed)).includes("queued");
  await drain();
  note("k-incumbent-stopped", `units left: ${left}`, await ts());
  await parity(false);
  await says("k-incumbent-stopped", handed);
  await unstocked();

  const returned = await begin();
  const lost = start();
  await until("a row under way", asleep);
  await lost.crash();
  await ended();
  await unhinder();
  await control.query("DELETE FROM platform_control_leases");
  await lapse([native]);
  note("k-handed-back", await ts(native, control), await probe(), await ts());
  await parity(false);
  await says("k-handed-back", returned);
}

/** What passes is tried again after a wait. What the database refuses for good fails. */
async function refused(jobs: Jobs) {
  const { native, inc, stocked, commits, hinder, unhinder, probe, drain, ts, lapse, note, parity, says } = jobs;
  const { state, unitStates, stock, unstocked } = jobs;
  const begin = async () => {
    await stocked(at("loc_main", "5"));
    const [commit] = await commits(own(at("loc_main", "2", offer()), at("loc_back", "3")));
    return commit;
  };
  const passing = await begin();
  await hinder("event_store_events", "RAISE EXCEPTION 'out of the way' USING ERRCODE='55P03'");
  note("l-passing", await probe(), await probe(), await state(native, passing), await unitStates(native, passing));
  note("l-passing-stock", await stock());
  await unhinder();
  await lapse([native]);
  note("l-passed", await drain());
  await says("l-passed", passing);
  await unstocked();

  const refusing = await begin();
  await hinder("event_store_events", "RAISE EXCEPTION 'never'", [native, inc]);
  note("l-refused", await drain(), await ts());
  await unhinder([native, inc]);
  await parity();
  await says("l-refused", refusing);
}

/** Stock that someone else changes after a row has read it is read again. */
async function raced(jobs: Jobs) {
  const { native, inc, stocked, commits, itemAt, against, recount, lapse, drain, ts, note, parity, says } = jobs;
  const { unitStates, unstocked } = jobs;
  for (const [what, by] of Object.entries({ "m-more": 4, "m-fewer": -2 })) {
    await stocked(at("loc_main", "5"));
    const item = await itemAt("loc_main");
    const [commit] = await commits(own(at("loc_main", "-4")));
    note(what, await against(item, by), await unitStates(native, commit));
    await recount(item, by, [inc]);
    await lapse([native]);
    note(`${what}-again`, await drain(), await ts());
    await parity(false);
    await says(`${what}-again`, commit);
    await unstocked();
  }
}

/** Those who follow a seller's stock or wait for the commit hear of each step. */
async function heard({ stocked, commits, probe, ts, note, parity, wakes }: Jobs) {
  await stocked(at("loc_main", "5"));
  await commits(own(at("loc_main", "2", offer()), at("loc_back", "3")));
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

/** Rows go into stock while a draft listing cannot be handed over. */
async function undelivered({ native, onBoth, commits, probe, ts, both, note, says, state, drafts }: Jobs) {
  const [commit] = await commits(own(at("loc_main", "2", offer()), at("loc_back", "3")));
  await onBoth(`CREATE FUNCTION withhold() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
      RAISE EXCEPTION 'out of the way' USING ERRCODE='55P03'; END$$`);
  await onBoth(
    "CREATE TRIGGER withhold BEFORE UPDATE ON inventory_import_draft_listing_outbox FOR EACH ROW EXECUTE FUNCTION withhold()",
  );
  note("o-withheld", await probe(), await ts(), await state(native, commit), await drafts());
  await onBoth("DROP FUNCTION withhold() CASCADE");
  await both("o-delivered");
  await says("o-delivered", commit);
}

/** Files that wait to be checked are worked with the rows that wait for stock. */
async function mixed(jobs: Jobs) {
  const { native, ask, commits, both, note, state } = jobs;
  const two = own(good, good);
  const [byUnits, whole] = await commits(two, two);
  const [checkedByUnits, checkedWhole] = [await ask(two), await ask(two)];
  for (const asked of [whole, checkedWhole]) await uncut(jobs, asked);
  await both("p-mixed");
  for (const asked of [byUnits, whole, checkedByUnits, checkedWhole]) note("p-says", await state(native, asked));
}

const cases: Readonly<Record<string, (jobs: Jobs) => Promise<void>>> = {
  ...{
    sources,
    products,
    quantities,
    held,
    weighing,
    doubted,
    certificates,
    numbers,
    illegible,
    changed,
    again,
    repriced,
  },
  ...{ interrupted, cut, leftovers, handover, refused, raced, heard, undelivered, mixed },
};

it.skipIf(!config)(
  "puts the rows of an import into stock as the incumbent does",
  async () => {
    if (!config) return;
    await withImportJobs(config, async (jobs) => {
      await stockCatalog(jobs);
      for (const run of Object.values(cases)) {
        await run({ ...jobs, ...stockroom(jobs) });
        await jobs.unstocked();
      }
      expect(jobs.receipts).toEqual(RECEIPTS);
    });
  },
  600_000,
);

// What the native passes took, worked through, changed and could not do; what the
// incumbent processed; where jobs, units, batches, stock and drafts then stand.
const RECEIPTS: string[] = [
  "a-own=ran 4 4 4 0 | processed 4",
  "a-own-says=completed completed 3/3 attempt 0 Commit completed. | committed 7 3 4 3 | 2 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_back; 1 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_main; 1 cat_sealed:: loc_main | drafts 1 accepted",
  "a-own-replaces=ran 1 1 1 0 | processed 1",
  "a-own-replaces-says=completed completed 1/1 attempt 0 Commit completed. | committed 2 1 1 1 | 2 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_back; 1 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_main; 0 cat_sealed:: loc_main | drafts 1 accepted",
  "a-tcgplayer=ran 11 11 11 0 | processed 11",
  "a-tcgplayer-says=completed completed 6/6 attempt 0 Commit completed. | committed 7 6 1 6 | 1 cat_card::dim_condition:opt_nm|dim_printing:opt_holo loc_main; 2 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_back; 4 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_main; 2 cat_sealed:: loc_main | drafts 6 accepted",
  "a-tcgplayer-live=ran 3 3 3 0 | processed 3",
  "a-tcgplayer-live-says=completed completed 3/3 attempt 0 Commit completed. | committed 5 3 2 3 | 4 cat_card::dim_condition:opt_lp|dim_printing:opt_holo loc_main; 1 cat_card::dim_condition:opt_nm|dim_printing:opt_holo loc_main; 2 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_back; 1 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_main; 0 cat_sealed:: loc_main | drafts 6 accepted",
  "a-ebay=ran 2 2 2 0 | processed 2",
  "a-ebay-says=completed completed 1/1 attempt 0 Commit completed. | committed 3 1 2 1 | 4 cat_card::dim_condition:opt_lp|dim_printing:opt_holo loc_main; 1 cat_card::dim_condition:opt_nm|dim_printing:opt_holo loc_main; 2 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_back; 1 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_main; 1 cat_sealed:: loc_main | drafts 7 accepted",
  "a-shopify=ran 6 6 6 0 | processed 6",
  "a-shopify-says=completed completed 3/3 attempt 0 Commit completed. | committed 3 3 0 3 | 5 cat_card::dim_condition:opt_lp|dim_printing:opt_holo loc_main; 1 cat_card::dim_condition:opt_nm|dim_printing:opt_holo loc_main; 2 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_back; 4 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_main; 1001 cat_sealed:: loc_main | drafts 10 accepted",
  "a-whatnot=ran 8 8 8 0 | processed 8",
  "a-whatnot-says=completed completed 4/4 attempt 0 Commit completed. | committed 4 4 0 4 | 6 cat_card::dim_condition:opt_lp|dim_printing:opt_holo loc_main; 2 cat_card::dim_condition:opt_nm|dim_printing:opt_holo loc_main; 2 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_back; 4 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_main; 1 cat_finish::dim_finish:- loc_main; 1002 cat_sealed:: loc_main | drafts 14 accepted",
  "a-cardtrader=ran 4 4 4 0 | processed 4",
  "a-cardtrader-says=completed completed 2/2 attempt 0 Commit completed. | committed 4 2 2 2 | 6 cat_card::dim_condition:opt_lp|dim_printing:opt_holo loc_main; 2 cat_card::dim_condition:opt_nm|dim_printing:opt_holo loc_main; 2 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_back; 5 cat_card::dim_condition:opt_nm|dim_printing:opt_normal loc_main; 2 cat_finish::dim_finish:- loc_main; 1002 cat_sealed:: loc_main | drafts 16 accepted",
  "b-new=ran 7 7 7 0 | processed 7",
  "b-new-says=completed completed 5/5 attempt 0 Commit completed. | committed 5 5 0 5 | 3 cat_finish::dim_finish:- loc_main; 3 cat_finish::dim_finish:opt_foil loc_main; 3 cat_graded::dim_form:opt_graded|dim_company:opt_psa|dim_grade:opt_ten loc_main; 3 cat_graded::dim_form:opt_raw|dim_company:-|dim_grade:- loc_main; 2147483647 cat_plain:: loc_main | drafts 2 accepted",
  "b-early=ran 1 1 1 0 | processed 1",
  "b-early-says=completed completed 1/1 attempt 0 Commit completed. | committed 1 1 0 1 | 3 cat_finish::dim_finish:- loc_main; 3 cat_finish::dim_finish:opt_foil loc_main; 3 cat_graded::dim_form:opt_graded|dim_company:opt_psa|dim_grade:opt_ten loc_main; 3 cat_graded::dim_form:opt_raw|dim_company:-|dim_grade:- loc_main; 2147483647 cat_plain:: loc_main; 1 cat_sealed:: loc_back | drafts 2 accepted",
  "c-added=ran 5 5 5 0 | processed 5",
  "c-added-says=completed completed 4/4 attempt 0 Commit completed. | committed 4 4 0 4 | 0 cat_sealed:: loc_back; 5 cat_sealed:: loc_bare; 7 cat_sealed:: loc_main; 5 cat_sealed:: loc_shelf; 4 cat_sealed:: loc_twin_1; 6 cat_sealed:: loc_twin_2 | drafts 1 accepted",
  "c-counted=ran 8 8 8 0 | processed 8",
  "c-counted-says=completed completed 7/7 attempt 0 Commit completed. | committed 7 7 0 7 | 4 cat_plain:: loc_main; 0 cat_sealed:: loc_back; 5 cat_sealed:: loc_bare; 7 cat_sealed:: loc_main; 0 cat_sealed:: loc_shelf; 9 cat_sealed:: loc_twin_1; 2 cat_sealed:: loc_twin_2 | drafts 2 accepted",
  "d-taken=ran 7 7 2 0 | processed 7",
  "d-taken-says=completed completed 1/1 attempt 0 Commit completed. (1 skipped attempt 1 rejected) | one that is held, a count below those held, one that is held since, one more than there are, one of none",
  "d-taken-says=completed completed 1/1 attempt 0 Commit completed. (1 completed attempt 1 committed) | all that are free, all there are",
  "d-taken-stock=3 cat_sealed:: loc_back; 0 cat_sealed:: loc_bare; 5 cat_sealed:: loc_main; 5 cat_sealed:: loc_shelf; 5 cat_sealed:: loc_twin_1; 5 cat_sealed:: loc_twin_2",
  "q-seen=ran 68 68 38 0 | processed 68",
  "q-seen-rows that add up=2 committed; 3 committed | 5",
  "q-seen-rows that add up to two entries=2 committed; 3 committed | 3; 2",
  "q-seen-a row that two entries add up to since=2 committed | 5; 2",
  "q-seen-a row, with another entry since=2 rejected You have more than one stock entry for this item at this location, and they don't add up to what this file says | 5; 2",
  "q-seen-rows, with another entry since=2 rejected You have more than one stock entry for this item at this location, and they don't add up to what this file says; 3 rejected You have more than one stock entry for this item at this location, and they don't add up to what this file says | 5; 1",
  "q-seen-rows that no longer add up=2 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are; 3 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are | 6",
  "q-seen-rows of a stock emptied since=2 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are; 3 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are | 0",
  "q-seen-rows that empty it=2 committed; 3 committed | 0; 0",
  "q-seen-rows of which one emptied it=2 committed; 3 committed | 2; 3",
  "q-seen-a row that counts none of nothing=2 committed | ",
  "q-seen-a row, one held since=2 rejected 1 of this item is held, for example for an order, so stock can't go below 1 | 5",
  "q-seen-a row, some held since=2 rejected 3 of this item are held, for example for an order, so stock can't go below 3 | 5",
  "q-seen-a row of two emptied entries=2 committed | 0; 2",
  "q-seen-a row whose other half is imported=2 committed; 3 rejected Row 2 already set the stock of this item at this location, so this row was not imported | 9",
  "q-seen-a row that takes from the oldest=2 committed | 1; 5",
  "q-seen-a row that joins the oldest=2 committed | 5; 5",
  "q-seen-a row that no entry has enough for=2 rejected You have more than one stock entry for this item at this location, and no single one has enough for this row to take away | 2; 5",
  "q-seen-a row that takes more than there are=2 rejected This row takes away more than you have at this location | 2; 5",
  "q-seen-a row that takes one held=2 rejected 4 of this item are held, for example for an order, so stock can't go below 4 | 5",
  "q-seen-a row that makes the most there can be=2 committed | 2147483647",
  "q-seen-a row that passes the most there can be=2 rejected This row would bring this item above 2,147,483,647, the most we can record | 2147483640",
  "q-seen-a row that passes it since=2 rejected This row would bring this item above 2,147,483,647, the most we can record | 2147483645",
  "q-seen-cards of nothing=2 committed; 3 committed | 1; 1",
  "q-seen-cards, with an entry since=2 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are; 3 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are | 1",
  "q-seen-a card that joins no entry=2 committed | 2; 1",
  "q-seen-a card without a certificate=2 committed | 3",
  "q-seen-no card, of an entry of one=2 committed | 0",
  "q-seen-no card, of an entry of several since=2 rejected This row is one graded card, but your stock entry holds more than one | 3",
  "q-seen-no cards, of an entry of more since=2 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are; 3 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are | 3",
  "q-seen-no cards, of another entry since=2 rejected You have more than one stock entry for this item at this location, and they don't add up to what this file says; 3 rejected You have more than one stock entry for this item at this location, and they don't add up to what this file says | 1; 2",
  "q-seen-a card of an emptied named one=2 committed | 0; 1",
  "q-seen-a card this file already made=2 committed; 3 committed | 1; 1",
  "q-seen-a certificate missing=2 rejected Rows 2 and 3 are for the same graded item at the same location, and not every row has a grader and a certificate number, so they can't be imported as they are; 3 rejected Rows 2 and 3 are for the same graded item at the same location, and not every row has a grader and a certificate number, so they can't be imported as they are | 0",
  "q-seen-a certificate missing, one more since=2 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are; 3 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are | 3",
  "q-seen-no certificates=2 rejected Rows 2 and 3 are for the same graded item at the same location, so they can't be imported as they are; 3 rejected Rows 2 and 3 are for the same graded item at the same location, so they can't be imported as they are | 0",
  "q-seen-no certificates, one more since=2 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are; 3 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are | 3",
  "q-behind=ran 73 73 50 0 | processed 73",
  "q-behind-rows that add up=2 committed; 3 committed | 5",
  "q-behind-rows that add up to two entries=2 committed; 3 committed | 3; 2",
  "q-behind-a row that two entries add up to since=2 committed | 7; 2",
  "q-behind-a row, with another entry since=2 committed | 4; 2",
  "q-behind-rows, with another entry since=2 committed; 3 committed | 5; 1",
  "q-behind-rows that no longer add up=2 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are; 3 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are | 6",
  "q-behind-rows of a stock emptied since=2 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are; 3 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are | 0",
  "q-behind-rows that empty it=2 committed; 3 committed | 0; 0",
  "q-behind-rows of which one emptied it=2 committed; 3 committed | 2; 3",
  "q-behind-a row that counts none of nothing=2 committed | ",
  "q-behind-a row, one held since=2 rejected 1 of this item is held, for example for an order, so stock can't go below 1 | 5",
  "q-behind-a row, some held since=2 rejected 3 of this item are held, for example for an order, so stock can't go below 3 | 5",
  "q-behind-a row of two emptied entries=2 committed | 0; 2",
  "q-behind-a row whose other half is imported=2 committed; 3 rejected Row 2 already set the stock of this item at this location, so this row was not imported | 9",
  "q-behind-a row that takes from the oldest=2 committed | 1; 5",
  "q-behind-a row that joins the oldest=2 committed | 5; 5",
  "q-behind-a row that no entry has enough for=2 rejected You have more than one stock entry for this item at this location, and no single one has enough for this row to take away | 2; 5",
  "q-behind-a row that takes more than there are=2 rejected This row takes away more than you have at this location | 2; 5",
  "q-behind-a row that takes one held=2 rejected 4 of this item are held, for example for an order, so stock can't go below 4 | 5",
  "q-behind-a row that makes the most there can be=2 committed | 2147483647",
  "q-behind-a row that passes the most there can be=2 rejected This row would bring this item above 2,147,483,647, the most we can record | 2147483640",
  "q-behind-a row that passes it since=2 rejected This row would bring this item above 2,147,483,647, the most we can record | 2147483645",
  "q-behind-cards of nothing=2 committed; 3 committed | 1; 1",
  "q-behind-cards, with an entry since=2 committed; 3 committed | 1; 1; 1",
  "q-behind-a card that joins no entry=2 committed | 2; 1",
  "q-behind-a card without a certificate=2 committed | 3",
  "q-behind-no card, of an entry of one=2 committed | 0",
  "q-behind-no card, of an entry of several since=2 rejected This row is one graded card, but your stock entry holds more than one | 3",
  "q-behind-no cards, of an entry of more since=2 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are; 3 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are | 3",
  "q-behind-no cards, of another entry since=2 committed; 3 committed | 0; 2",
  "q-behind-a card of an emptied named one=2 committed | 0; 1",
  "q-behind-a card this file already made=2 committed; 3 committed | 3; 1",
  "q-behind-a certificate missing=2 rejected Rows 2 and 3 are for the same graded item at the same location, and not every row has a grader and a certificate number, so they can't be imported as they are; 3 rejected Rows 2 and 3 are for the same graded item at the same location, and not every row has a grader and a certificate number, so they can't be imported as they are | 0",
  "q-behind-a certificate missing, one more since=2 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are; 3 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are | 3",
  "q-behind-no certificates=2 rejected Rows 2 and 3 are for the same graded item at the same location, so they can't be imported as they are; 3 rejected Rows 2 and 3 are for the same graded item at the same location, so they can't be imported as they are | 0",
  "q-behind-no certificates, one more since=2 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are; 3 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are | 3",
  "s-doubted=ran 16 16 16 0 | processed 16",
  "s-rows that don't add up=2 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are; 3 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are",
  "s-rows of nothing=2 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are; 3 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are",
  "s-a row of two entries=2 rejected You have more than one stock entry for this item at this location, and they don't add up to what this file says",
  "s-no certificates=2 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are; 3 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are",
  "s-a certificate missing=2 rejected Rows 2 and 3 are for the same graded item at the same location, and not every row has a grader and a certificate number, so they can't be imported as they are; 3 rejected Rows 2 and 3 are for the same graded item at the same location, and not every row has a grader and a certificate number, so they can't be imported as they are",
  "s-cards of an entry=2 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are; 3 rejected Rows 2 and 3 are graded cards of the same item, and they don't add up to the stock you have, so they can't be imported as they are",
  "s-no card, of an entry of several=2 rejected This row is one graded card, but your stock entry holds more than one",
  "s-one that is held=2 accepted",
  "s-a row more, of its own=2 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are; 3 rejected Rows 2 and 3 set the stock of the same item at the same location, so they can't be imported as they are; 4 accepted",
  "t-raised=ran 28 28 24 0 | processed 28",
  "t-no other has it=2 committed; 3 committed | 1",
  "t-it took it before=2 committed; 3 committed | 1",
  "t-its holder never was=2 committed; 3 committed | 1",
  "t-it has no number=2 committed; 3 committed | 1",
  "t-its number names no card=2 committed; 3 committed | 1",
  "t-its number is all noughts=2 committed; 3 committed | 1",
  "t-it is not sold out=2 committed; 3 committed | 2",
  "t-another has it=2 rejected PSA certification number 1005 is already in your inventory; 3 committed | 0",
  "t-another that took it, unlisted=2 rejected PSA certification number 1006 is already in your inventory; 3 committed | 0",
  "t-another, written otherwise=2 rejected PSA certification number ab 1007 is already in your inventory; 3 committed | 0",
  "t-another company's=2 committed; 3 committed | 1",
  "t-another seller's=2 committed; 3 committed | 1",
  "t-another that sold since=2 committed; 3 committed | 1",
  "t-another that nobody can read=2 rejected Another item has this certification number and we can't read its stock history, so this one can't come into stock; 3 committed | 0",
  "t-taken=1001 inv_t_0; 1002 inv_t_1; 1003 inv_t_2; 1006 inv_t_8_other; 1008 inv_t_10; 1009 inv_t_11; 1010 inv_t_12",
  "t-one-file=ran 2 2 1 0 | processed 2",
  "t-one-file-says=2 committed; 3 rejected PSA certification number 2001 is already in your inventory",
  "t-one-file-stock=1 | 0 | 2001 inv_one",
  "t-two-files-says=2 committed",
  "t-two-files-says=2 rejected PSA certification number 2001 is already in your inventory",
  "t-two-files-stock=1 | 0 | 2001 inv_one",
  "t-the seller-first=added | ran 1 1 0 0",
  "t-the seller-first-too=added | ran 0 0 0 0 | processed 1",
  "t-the seller-first-says=2 rejected PSA certification number 2001 is already in your inventory",
  "t-the seller-first-stock=1 | 0 | 2001 inv_one",
  "t-the pass-first=ran 1 1 1 0 | PSA certification number 2001 is already in your inventory.",
  "t-the pass-first-too=ran 0 0 0 0 | processed 1 | PSA certification number 2001 is already in your inventory.",
  "t-the pass-first-says=2 committed",
  "t-the pass-first-stock=0 | 1 | 2001 inv_two",
  "u-named=ran 19 19 18 0 | processed 19",
  "u-a card=committed | 1 5001",
  "u-a card, written otherwise=committed | 1 5002",
  "u-another company's=committed | 1 unnumbered",
  "u-no card's number=committed | 1 unnumbered",
  "u-a row that says no card=committed | 1 unnumbered",
  "u-one in stock already=rejected PSA certification number 5006 is already in your inventory. This row was not imported, and nothing was added for it. | ",
  "u-one counted=committed | 1 5007",
  "u-one counted, of a sold-out entry=committed | 0 unnumbered; 1 5008",
  "u-one counted, of a sold-out card=committed | 0 5009; 1 5009",
  "u-one counted without its number, of a sold-out entry=committed | 1 unnumbered",
  "u-taken=5001; 5002; 5007; 5008; 5009",
  "u-made=ran 4 4 4 0 | processed 4",
  "u-counted=ran 4 4 4 0 | processed 4",
  "u-one more of a sold card that is numbered=committed | 0 6001; 1 unnumbered",
  "u-one more of a sold card that is unnumbered=committed | 1 unnumbered",
  "r-seen-an event of a later release=ran 2 2 1 0 | processed 2",
  "r-seen-an event of a later release-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-seen-an event of a later release-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-seen-a change of no number=ran 2 2 1 0 | processed 2",
  "r-seen-a change of no number-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-seen-a change of no number-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-seen-a change of half an item=ran 2 2 1 0 | processed 2",
  "r-seen-a change of half an item-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-seen-a change of half an item-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-seen-another seller's item=ran 1 0 0 1 | processed 1",
  "r-seen-another seller's item-says=1 failed attempt 1 rejected import_job_failed_reconciliation_required; 1 queued attempt 0",
  "r-seen-another seller's item-says=1 failed attempt 1 rejected import_job_failed_reconciliation_required; 1 queued attempt 0",
  "r-seen-another item's history=ran 1 0 0 1 | processed 1",
  "r-seen-another item's history-says=1 failed attempt 1 rejected import_job_failed_reconciliation_required; 1 queued attempt 0",
  "r-seen-another item's history-says=1 failed attempt 1 rejected import_job_failed_reconciliation_required; 1 queued attempt 0",
  "r-seen-a gap=ran 2 2 1 0 | processed 2",
  "r-seen-a gap-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-seen-a gap-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-seen-no creation=ran 2 2 1 0 | processed 2",
  "r-seen-no creation-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-seen-no creation-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-an event of a later release=ran 2 2 1 0 | processed 2",
  "r-behind-an event of a later release-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-an event of a later release-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-a change of no number=ran 2 2 1 0 | processed 2",
  "r-behind-a change of no number-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-a change of no number-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-a change of half an item=ran 2 2 1 0 | processed 2",
  "r-behind-a change of half an item-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-a change of half an item-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-another seller's item=ran 2 2 1 0 | processed 2",
  "r-behind-another seller's item-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-another seller's item-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-another item's history=ran 2 2 1 0 | processed 2",
  "r-behind-another item's history-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-another item's history-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-a gap=ran 2 2 1 0 | processed 2",
  "r-behind-a gap-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-a gap-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-no creation=ran 2 2 1 0 | processed 2",
  "r-behind-no creation-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "r-behind-no creation-says=1 completed attempt 1 committed; 1 skipped attempt 1 rejected",
  "e-jobs=ran 46 13 13 33 | processed 42",
  "e-by-units-says=failed failed 0/2 attempt 0 Import row commit failed; reconciliation is required. import_job_failed_reconciliation_required (1 failed attempt 1 rejected import_job_failed_reconciliation_required; 1 queued attempt 0) | a value of its input, the hash of its input, the count of its input, the tenant of its input, the asker of its input, the seller of its input, its input has no rows, its input is gone, it names no input, it names no seller, it names no batch, another asked for it, it was asked for another seller, its batch is gone, its batch is of a source that is not known",
  "e-by-units-says=failed failed 0/2 attempt 0 Import commit context is unavailable. import_commit_missing_event_context (1 failed attempt 1 import_commit_missing_event_context; 1 queued attempt 0) | it has no context",
  "e-by-units-says=completed completed 2/2 attempt 0 Commit completed. (2 completed attempt 1 committed) | its batch is of another source",
  "e-by-units-says=failed failed 0/2 attempt 0 This import was checked automatically from your TCGplayer listings to show how they match the Catalog. It is never applied. import_commit_refused_connector_shadow (1 failed attempt 1 rejected import_commit_refused_connector_shadow; 1 queued attempt 0) | its batch is a Live export's",
  "e-by-units-says=failed failed 1/2 attempt 0 Import row commit failed; reconciliation is required. import_job_failed_reconciliation_required (1 failed attempt 1 rejected import_job_failed_reconciliation_required; 2 completed attempt 1 committed) | a unit has no row",
  "e-whole-says=failed failed 0/2 attempt 1 import_job_failed_reconciliation_required import_job_failed_reconciliation_required () | a value of its input, the hash of its input, the count of its input, the tenant of its input, the asker of its input, the seller of its input, its input has no rows, its input is gone, it names no input, it names no seller, it names no batch, it has no context, another asked for it, its batch is gone",
  "e-whole-says=failed failed 0/2 attempt 0 Import row commit failed; reconciliation is required. import_job_failed_reconciliation_required (1 failed attempt 1 rejected import_job_failed_reconciliation_required; 1 queued attempt 0) | it was asked for another seller, its batch is of a source that is not known",
  "e-whole-says=completed completed 2/2 attempt 0 Commit completed. (2 completed attempt 1 committed) | its batch is of another source",
  "e-whole-says=failed failed 0/2 attempt 0 This import was checked automatically from your TCGplayer listings to show how they match the Catalog. It is never applied. import_commit_refused_connector_shadow (1 failed attempt 1 rejected import_commit_refused_connector_shadow; 1 queued attempt 0) | its batch is a Live export's",
  "e-whole-says=failed failed 0/2 attempt 0 Import row commit failed; reconciliation is required. import_job_failed_reconciliation_required (1 failed attempt 1 rejected import_job_failed_reconciliation_required) | a unit has no row",
  "e-jobs-stock=23 cat_sealed:: loc_main",
  "e-rows=ran 29 11 11 18 | processed 29",
  "e-rows-says=failed failed 0/1 attempt 0 Import row commit failed; reconciliation is required. import_job_failed_reconciliation_required (1 failed attempt 1 rejected import_job_failed_reconciliation_required) | it was rejected, it is gone, another has it, its batch is another seller's, its link names another Product, its link names another item, its link is ignored, its link is matched again, its link asks its seller, its link is left out, its shelf is archived, its shelf is gone, its shelf is another seller's, the shelf of its offer is another seller's, the shelf of its offer has no address, its item is no longer active, its item is gone, its item has options",
  "e-rows-says=completed completed 1/1 attempt 0 Commit completed. (1 completed attempt 1 committed) | another had it, it is in stock, its link is as it was, its link is gone, the shelf of its stock is archived, its shelf has no address, the shelf of its offer has another name, the item of its stock is no longer active",
  "e-rows-stock=2 cat_changed_1:: loc_main; 2 cat_sealed:: loc_changed_1; 1 cat_sealed:: loc_changed_4; 1 cat_sealed:: loc_changed_5; 1 cat_sealed:: loc_changed_7; 28 cat_sealed:: loc_main",
  "f-first=ran 5 2 2 3 | processed 5",
  "f-first-says=failed failed 2/3 attempt 0 Import row commit failed; reconciliation is required. import_job_failed_reconciliation_required | uploaded 3 3 0 2 | 21 cat_sealed:: loc_main | drafts 2 failed",
  "f-again=ran 4 3 3 1 | processed 4",
  "f-again-says=completed completed 3/3 attempt 0 Commit completed. | committed 3 3 0 3 | 29 cat_sealed:: loc_main | drafts 3 failed",
  "g-settled=ran 3 3 3 0 | processed 3",
  "g-settled-says=completed completed 3/3 attempt 0 Commit completed. | committed 3 3 0 3 | 6 cat_sealed:: loc_back; 6 cat_sealed:: loc_main; 6 cat_sealed:: loc_twin_1; 5 cat_sealed:: loc_twin_2 | drafts ",
  "g-settled-with=one RELEASED ABORTED; two RELEASED COMMITTED; three RELEASED ABORTED",
  "g-waits=ran 1 0 0 1 | processed 0 | running queued 0/1 attempt 0 by its units Commit queued. | 1 queued attempt 1",
  "g-waited=ran 1 1 1 0 | processed 1",
  "g-waited-says=completed completed 1/1 attempt 0 Commit completed. | committed 1 1 0 1 | 6 cat_sealed:: loc_back; 6 cat_sealed:: loc_main; 6 cat_sealed:: loc_twin_1; 6 cat_sealed:: loc_twin_2 | drafts ",
  "g-waited-for=one RELEASED ABORTED; two RELEASED COMMITTED; three RELEASED ABORTED; four RELEASED COMMITTED",
  "h-stopped=ran 1 1 1 0 | 1 completed attempt 1 committed; 2 queued attempt 0 | 5 cat_sealed:: loc_back; 7 cat_sealed:: loc_main",
  "h-stopped-finished=ran 3 3 3 0 | processed 4",
  "h-stopped-finished-says=completed completed 3/3 attempt 0 Commit completed. | committed 3 3 0 3 | 4 cat_sealed:: loc_back; 7 cat_sealed:: loc_main; 3 cat_sealed:: loc_shelf | drafts 1 accepted",
  "h-crashed=ran 0 0 0 0 | 1 running attempt 1; 2 queued attempt 0 | 5 cat_sealed:: loc_back; 5 cat_sealed:: loc_main",
  "h-crashed-finished=ran 4 4 4 0 | processed 4",
  "h-crashed-finished-says=completed completed 3/3 attempt 0 Commit completed. | committed 3 3 0 3 | 4 cat_sealed:: loc_back; 7 cat_sealed:: loc_main; 3 cat_sealed:: loc_shelf | drafts 1 accepted",
  "h-deposed=lease lost | 1 running attempt 1; 2 queued attempt 0 | 5 cat_sealed:: loc_back; 5 cat_sealed:: loc_main",
  "h-deposed-finished=ran 4 4 4 0 | processed 4",
  "h-deposed-finished-says=completed completed 3/3 attempt 0 Commit completed. | committed 3 3 0 3 | 4 cat_sealed:: loc_back; 7 cat_sealed:: loc_main; 3 cat_sealed:: loc_shelf | drafts 1 accepted",
  "i-crashed=running queued 0/205 attempt 1 claimed Commit queued. | ",
  "i-crashed-finished=ran 206 206 206 0 | processed 205",
  "i-crashed-finished-says=completed completed 205/205 attempt 1 Commit completed. | committed 205 205 0 205 |  | drafts ",
  "i-some-units=ran 4 4 4 0",
  "i-some-units-says=completed completed 4/4 attempt 0 Commit completed. | committed 4 4 0 4 | 2 cat_sealed:: loc_back; 1 cat_sealed:: loc_main; 3 cat_sealed:: loc_twin_1; 4 cat_sealed:: loc_twin_2 | drafts ",
  "j-committed=ran 3 3 3 0 | processed 3",
  "j-unit-lost=ran 1 1 1 0 | processed 1",
  "j-unit-lost-says=completed completed 2/2 attempt 0 Commit completed. | committed 2 2 0 2 | 3 cat_sealed:: loc_back; 7 cat_sealed:: loc_main | drafts 1 accepted",
  "j-all-ended-queued=ran 1 1 1 0 | processed 1",
  "j-all-ended-queued-says=completed completed 2/2 attempt 1 Commit completed.",
  "j-all-ended-running=ran 1 1 1 0 | completed completed 2/2 attempt 1 Commit completed.",
  "j-all-ended-says=completed completed 2/2 attempt 1 Commit completed. | committed 2 2 0 2 | 3 cat_sealed:: loc_back; 7 cat_sealed:: loc_main | drafts 1 accepted",
  "k-incumbent-stopped=units left: true | processed 5",
  "k-incumbent-stopped-says=completed completed 4/4 attempt 0 Commit completed. | committed 4 4 0 4 | 2 cat_sealed:: loc_back; 6 cat_sealed:: loc_main; 3 cat_sealed:: loc_twin_1; 4 cat_sealed:: loc_twin_2 | drafts 1 accepted",
  "k-handed-back=processed 5 | ran 0 0 0 0 | processed 5",
  "k-handed-back-says=completed completed 4/4 attempt 0 Commit completed. | committed 4 4 0 4 | 2 cat_sealed:: loc_back; 6 cat_sealed:: loc_main; 3 cat_sealed:: loc_twin_1; 4 cat_sealed:: loc_twin_2 | drafts 1 accepted",
  "l-passing=ran 1 0 0 1 | ran 0 0 0 0 | running queued 0/2 attempt 0 by its units Commit queued. | 1 queued attempt 0; 1 queued attempt 1",
  "l-passing-stock=5 cat_sealed:: loc_main",
  "l-passed=ran 3 3 3 0",
  "l-passed-says=completed completed 2/2 attempt 0 Commit completed. | committed 2 2 0 2 | 3 cat_sealed:: loc_back; 7 cat_sealed:: loc_main | drafts 1 accepted",
  "l-refused=ran 1 0 0 1 | processed 1",
  "l-refused-says=failed failed 0/2 attempt 0 Import row commit failed; reconciliation is required. import_job_failed_reconciliation_required | uploaded 2 2 0 0 | 5 cat_sealed:: loc_main | drafts ",
  "m-more=ran 1 0 0 1 | 1 queued attempt 1",
  "m-more-again=ran 1 1 1 0 | processed 1",
  "m-more-again-says=completed completed 1/1 attempt 0 Commit completed. | committed 1 1 0 1 | 5 cat_sealed:: loc_main | drafts ",
  "m-fewer=ran 1 0 0 1 | 1 queued attempt 1",
  "m-fewer-again=ran 1 1 0 0 | processed 1",
  "m-fewer-again-says=completed completed 1/1 attempt 0 Commit completed. | uploaded 1 0 1 0 | 3 cat_sealed:: loc_main | drafts ",
  "n-woke=ran 3 3 3 0",
  "n-incumbent=processed 3",
  "n-wakes=durable_job_events 4 | platform_event_store_commits 2",
  "o-withheld=ran 3 2 2 1 | processed 2 | completed completed 2/2 attempt 0 Commit completed. | drafts 1 pending",
  "o-delivered=ran 1 1 1 0 | processed 1",
  "o-delivered-says=completed completed 2/2 attempt 0 Commit completed. | committed 2 2 0 2 | 3 cat_sealed:: loc_back; 2 cat_sealed:: loc_main | drafts 1 accepted",
  "p-mixed=ran 10 10 10 0 | processed 9",
  "p-says=completed completed 2/2 attempt 0 Commit completed.",
  "p-says=completed completed 2/2 attempt 0 Commit completed.",
  "p-says=completed completed 2/2 attempt 0 Import validation completed.",
  "p-says=completed completed 2/2 attempt 1 Import validation completed.",
];
