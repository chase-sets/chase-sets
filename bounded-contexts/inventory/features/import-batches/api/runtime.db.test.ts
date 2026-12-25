import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as inventoryModule } from "../../../index";
import { createInventoryServices } from "../../../support/runtime-support/services";
import { createInventoryImportBatchRuntime } from "./runtime";
import {
  createImportResolutionAttentionSourceFromReadModel,
  importResolutionRowPredicateSql,
} from "../read-model/seller-attention-source";
import { inventoryImportSourceProfiles } from "../domain/import-source-profiles";
import { INVENTORY_IMPORT_CREATE_JOB_KINDS, INVENTORY_IMPORT_PRODUCT_RESOLUTION_JOB_KIND } from "../domain/job-kinds";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import { randomUUID } from "node:crypto";
import { tcgplayerLiveExportHeader } from "@chase-sets/tcgplayer-market-observations/live-export";
import { Hono } from "hono";
import type { InventoryApiEnv } from "../../../api";
import { ledgerRoutes } from "./ledger-route";
import { withPgTransaction } from "@chase-sets/event-core-postgres";
import { parseLedger, ledgerHeader } from "../domain/ledger";
import { stageLedger, ledgerSummary, LedgerConflict, pruneLedgers } from "../read-model/ledger";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for Import Product DB proof.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const claim = { claimOwnerId: "import-product-db", claimTtlMs: 30_000 };
const accountId = "acc_import_review" as AccountId;
const context: EventStoreContext = {
  tenantId: "tnt_import_review" as never,
  audit: { performedByUserId: "usr_import_review" as never, forAccountId: accountId },
};

describeDb("Import Product review and commit in real storage", () => {
  let snapshots: MultiContextTestSnapshots<"inventory"> | undefined;
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(databaseBaseUrl!, "inventory_import_product_resolution", {
      inventory: (pool) => bootstrapContextDatabase(inventoryModule, pool),
    });
  });
  beforeEach(async () => {
    pools = await snapshots!.restore();
    await pools.inventory.query(`INSERT INTO inventory_catalog_items (catalog_item_id, status)
      VALUES ('cat_active', 'active'), ('cat_inactive', 'draft')`);
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id, account_id, name, ship_from_code)
      VALUES ('loc_import', $1, 'Import shelf', 'MAIN')`,
      [accountId],
    );
  });
  afterAll(async () => snapshots?.close());

  it("resumes exactly one seller's ledger, fences changed revisions and compares held stock without writing it", async () => {
    const db = pools.inventory;
    await db.query(
      `INSERT INTO inventory_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity)
        VALUES('item_switch',$1,'cat_active','product','loc_import',6)`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_holds(hold_id,account_id,item_id,quantity,reason) VALUES('hold_switch',$1,'item_switch',2,'reserved')`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_import_account_sku_mappings(mapping_id,account_id,seller_sku,normalized_seller_sku,catalog_item_id,created_at,updated_at)
        VALUES('map_switch',$1,'CARD','card','cat_active',now(),now())`,
      [accountId],
    );
    const prefix = "ledger-v1,old-store,2026-10-01T00:00:00Z,";
    const first = prefix + "1,2,3,stock,id-1,1,CARD,Import shelf,Magic,Raw,English,USD,4,,,,";
    const second =
      prefix +
      "2,2,3,pending,p-1,1,CARD,Import shelf,Magic,Raw,English,USD,3,,estimated,-0.30,2026-09-01T00:00:00Z\n" +
      prefix +
      "2,2,3,order,o-1,1,CARD,Import shelf,Magic,Raw,English,USD,4,,,,2025-01-01T00:00:00Z";
    const upload = (seller: string, body: string, attempt = randomUUID()) =>
      withPgTransaction(db, (tx) => stageLedger(tx, seller, attempt, parseLedger(ledgerHeader + "\n" + body)));
    const read = (seller: string, id: string | null = null) =>
      withPgTransaction(db, (tx) => ledgerSummary(tx, seller, id, 0), { isolationLevel: "repeatable read" });
    const attempt = randomUUID();
    await expect(upload(accountId, second)).rejects.toMatchObject({ reason: "out-of-order", part: 1 });
    const [a, retry] = await Promise.all([upload(accountId, first, attempt), upload(accountId, first, attempt)]);
    expect(retry).toEqual(a);
    expect(await read(accountId)).toMatchObject({
      status: "partial",
      staged: 1,
      nextPart: 2,
      activation: { allowed: false },
    });
    expect(await read("other", a.run)).toBeNull();
    await expect(upload(accountId, second, attempt)).rejects.toBeInstanceOf(LedgerConflict);
    await expect(upload(accountId, first.replace(",4,,,,", ",6,,,,"))).rejects.toMatchObject({
      reason: "changed",
      records: ["id-1"],
    });
    await upload(accountId, second);
    await expect(upload(accountId, first.replace("10-01", "10-02").replace(",4,,,,", ",6,,,,"))).rejects.toBeInstanceOf(
      LedgerConflict,
    );
    expect(await read(accountId)).toMatchObject({
      status: "matched",
      history: { pending: 3, orders: 1 },
      comparison: { units: { agree: 1, available: 4, expected: 4 }, prices: { unpriced: 1 } },
      activation: { allowed: false },
    });
    await upload("other", first);
    await upload("other", second);
    expect(await read("other")).toMatchObject({
      status: "review",
      comparison: { units: { unresolved: 1, available: 0 } },
    });
    expect((await db.query("SELECT total_quantity FROM inventory_items")).rows).toEqual([{ total_quantity: 6 }]);
    expect((await db.query("SELECT * FROM inventory_item_ledger")).rows).toEqual([]);
    await db.query(
      `INSERT INTO inventory_storage_locations(storage_location_id,account_id,name,ship_from_code,is_archived)
        VALUES('old_shelf',$1,'Old','OLD',true)`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_items(item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity,graded_card)
        VALUES('archived',$1,'cat_active','prod_old','old_shelf',12,NULL),
        ('graded',$1,'cat_active','prod_slab','loc_import',5,'{}')`,
      [accountId],
    );
    expect(await read(accountId)).toMatchObject({
      status: "matched",
      comparison: { units: { available: 4, agreeingUnits: 4 } },
      excludedUnits: 17,
    });
    const latest = await upload(accountId, first.replace("10-01", "10-02"));
    await upload(accountId, second.replaceAll("10-01", "10-02"));
    for (let day = 3; day <= 8; day++) await upload(accountId, first.replace("10-01", "10-0" + day));
    await upload(accountId, first.replace("10-01", "10-09"));
    expect(await read(accountId, a.run)).toBeNull();
    await expect(upload(accountId, first.replace("10-01", "10-10"))).rejects.toMatchObject({ reason: "run-limit" });
    await db.query(
      "UPDATE inventory_switch_runs SET touched_at=now()-interval '10 days' WHERE account_id=$1 AND run_id<>$2",
      [accountId, latest.run],
    );
    expect(await pruneLedgers(db, new Date(), new Date())).toBe(7);
    expect(await read(accountId, a.run)).toBeNull();
    expect(await read(accountId, latest.run)).toMatchObject({ status: "matched" });
    expect(await read("other")).toMatchObject({ status: "review" });
    expect(
      (await db.query("SELECT count(*)::int AS count FROM inventory_switch_runs WHERE account_id=$1", [accountId]))
        .rows,
    ).toEqual([{ count: 1 }]);
  });

  it("compares portal SKUs across active locations without a seller SKU or an invented cutoff", async () => {
    const db = pools.inventory;
    await db.query(
      `INSERT INTO inventory_storage_locations(storage_location_id,account_id,name,ship_from_code)
      VALUES('second',$1,'Cabinet','SECOND')`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_items(item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity)
      VALUES('p1',$1,'cat_active','active','loc_import',4),('p2',$1,'cat_active','active','second',3),
      ('excluded',$1,'cat_inactive','other','second',17)`,
      [accountId],
    );
    await db.query(
      `INSERT INTO inventory_holds(hold_id,account_id,item_id,quantity,reason) VALUES('hold',$1,'p1',1,'reserved')`,
      [accountId],
    );
    await db.query(
      "INSERT INTO inventory_catalog_items(catalog_item_id,status,title) VALUES('cat_empty','active','Known card')",
    );
    await db.query(`INSERT INTO inventory_catalog_external_product_references(provider_key,external_key,catalog_item_id)
      VALUES('tcgplayer','sku:12345','cat_active'),('tcgplayer','product:12345','cat_inactive'),
      ('tcgplayer','sku:12346','cat_active'),('tcgplayer','sku:12347','cat_empty')`);
    const line = "12345,Game,Set,Card,,1,Rare,Near Mint,3.25,2.10,2.50,1.80,6,-2,4.2600,";
    const app = new Hono<InventoryApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId, permissions: ["inventory.manage", "inventory.view"] });
      c.set("context", context);
      await next();
    });
    app.route("/api/inventory/switching-tools", ledgerRoutes(db));
    const importFile = async (lines: string) => {
      const response = await app.request("/api/inventory/switching-tools", {
        method: "POST",
        headers: { "Content-Type": "text/csv", "Inventory-Mutation-Attempt": randomUUID() },
        body: tcgplayerLiveExportHeader.join(",") + "\n" + lines,
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { run: string };
    };
    const read = (run: string | null) =>
      withPgTransaction(db, (tx) => ledgerSummary(tx, accountId, run, 0), { isolationLevel: "repeatable read" });
    const saved = await importFile(line);
    expect(await importFile(line)).toEqual(saved);
    expect(await read(saved.run)).toMatchObject({
      sourceKind: "tcgplayer-file",
      asOf: null,
      excludedUnits: null,
      pendingEdits: 1,
      status: "file-compared",
      comparison: { units: { agreeingUnits: 6, available: 6 } },
      activation: { allowed: false },
    });
    const next = await importFile(line.replace("6,-2", "5,0"));
    expect(next.run).not.toBe(saved.run);
    expect(await read(next.run)).toMatchObject({
      status: "review",
      comparison: { differences: [{ reason: "quantity", item: null, available: 6, expected: 5 }] },
    });
    const duplicate = await importFile(line + "\n" + line.replace("12345", "12346"));
    expect(await read(duplicate.run)).toMatchObject({
      status: "review",
      comparison: { units: { duplicated: 2, available: 6 } },
    });
    const empty = await importFile(line.replace("12345", "12347"));
    expect(await read(empty.run)).toMatchObject({
      status: "review",
      comparison: { differences: [{ reason: "quantity", item: null, title: "Known card", available: 0, expected: 6 }] },
    });
    const unknown = await importFile(line.replace("12345", "99999").replace("6,-2", "0,0"));
    expect(await read(unknown.run)).toMatchObject({
      status: "review",
      comparison: {
        units: { unresolved: 1 },
        differenceCount: 1,
        differences: [],
        soldOutUnlinked: { count: 1, examples: ["99999"] },
      },
    });
    expect(await importFile(line)).toEqual(saved);
    expect(await read(null)).toMatchObject({ run: saved.run });
    expect((await db.query("SELECT * FROM inventory_item_ledger")).rows).toEqual([]);
  });

  function runtime(db: PgQueryable = pools.inventory, rollout?: { stockProgressionEnabled: boolean }) {
    const services = createInventoryServices(pools.inventory);
    return createInventoryImportBatchRuntime({
      db,
      catalogItems: services.catalogItems,
      items: services.items,
      importProductRollout: rollout,
    });
  }
  async function seedRows(count: number, sourceKey = "tcgplayer-csv", batchId = "batch_legacy") {
    await pools.inventory.query(
      `INSERT INTO inventory_import_batches (batch_id, account_id, status, source_key, created_at, updated_at)
      VALUES ($1, $2, 'uploaded', $3, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')`,
      [batchId, accountId, sourceKey],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_import_batch_rows
      (row_id, batch_id, row_number, status, raw_row, external_reference, row_fingerprint, catalog_item_id, product_id,
       selected_options, storage_location_id, total_quantity, quantity_delta, seller_sku, row_note, validation_errors, created_at, updated_at)
      SELECT $1 || ':' || lpad(value::text, 4, '0'), $1, value, 'rejected',
        '{"original":"source evidence","Catalog item was not found.":"not an error"}'::jsonb,
        '{"providerKey":"tcgplayer","externalKey":"product:source"}'::jsonb, 'unchanged fingerprint',
        'cat_inactive', 'cat_inactive::', '[]'::jsonb, 'loc_import', 2, 2, 'original-sku', 'original note',
        '["quantity stays first","Catalog item was not found.","Seller SKU ''keep'' is not mapped for this account.","Selected options stale.","External product reference is not mapped to a Chase Sets catalog item.","listing stays last"]'::jsonb,
        '2020-01-01T00:00:00Z'::timestamptz + value * interval '1 microsecond', '2020-01-01T00:00:00Z'
      FROM generate_series(1, $2::integer) AS value`,
      [batchId, count],
    );
  }
  const commitStates = [
    { status: "uploaded", total: 0, accepted: 1, committed: 0 },
    { status: "uploaded", total: 0, accepted: 0, committed: 0 },
    { status: "ready-to-commit", total: 1, accepted: 1, committed: 0 },
    { status: "ready-to-commit", total: 1, accepted: 0, committed: 0 },
    { status: "partial", total: 2, accepted: 2, committed: 1 },
    { status: "partial", total: 1, accepted: 0, committed: 1 },
    { status: "committed", total: 1, accepted: 1, committed: 1 },
    ...(["expired", "validating", "failed-safe", "ambiguous", "committing"] as const).flatMap((status) =>
      [0, 1].map((ready) => ({ status, total: 1, accepted: ready, committed: 0 })),
    ),
  ];
  it.each(commitStates.flatMap((state) => [undefined, true, false].map((rollout) => ({ ...state, rollout }))))(
    "commit enqueue refuses exactly when can_commit is false: $status/$accepted/$committed/rollout=$rollout",
    async ({ status, total, accepted, committed, rollout }) => {
      await seedRows(1, "native-csv", "imb_readiness");
      await pools.inventory.query(
        `UPDATE inventory_import_batches SET status = $1, total_count = $2,
        accepted_count = $3, committed_count = $4 WHERE batch_id = 'imb_readiness'`,
        [status === "expired" ? "expired" : "uploaded", total, accepted, committed],
      );
      await pools.inventory.query(`UPDATE inventory_import_batch_rows SET status = 'accepted',
        catalog_item_id = 'cat_active', product_id = 'cat_active::', resolution_status = 'resolved',
        validation_errors = '[]'::jsonb WHERE batch_id = 'imb_readiness'`);
      if (["validating", "failed-safe", "ambiguous", "committing"].includes(status)) {
        await pools.inventory.query(
          `INSERT INTO inventory_import_batch_jobs
          (job_id, job_kind, status, payload, progress, created_at, updated_at)
          VALUES ('job_state', $1, $2, $3::jsonb, '{"total":2}', now(), now())`,
          [
            status === "committing" ? "commit" : INVENTORY_IMPORT_CREATE_JOB_KINDS[0],
            status === "failed-safe" ? "failed" : status === "ambiguous" ? "completed" : "queued",
            JSON.stringify({ batchId: "imb_readiness", accountId }),
          ],
        );
      }
      const services = createInventoryServices(pools.inventory, {
        importProductRollout: rollout === undefined ? undefined : { stockProgressionEnabled: rollout },
      }).importBatches;
      const detail = (await services.getBatch("imb_readiness", accountId, { limit: 1 }))!;
      const ready = Math.max(0, accepted - committed);
      const expected = ["uploaded", "ready-to-commit", "partial"].includes(status) && ready > 0 && rollout !== false;
      expect(detail).toMatchObject({ status, can_commit: expected, commit_ready_count: ready });
      const counts = () =>
        pools.inventory.query(`SELECT
        (SELECT count(*)::integer FROM inventory_import_batch_jobs) AS jobs,
        (SELECT count(*)::integer FROM inventory_import_commit_inputs) AS inputs,
        (SELECT count(*)::integer FROM inventory_mutation_attempts) AS receipts`);
      const before = await counts();
      const attempt = withInventoryMutationAttempt(context, randomUUID());
      const enqueue = () => services.enqueueCommitBatchJob({ batchId: "imb_readiness", accountId }, attempt);
      if (!expected) {
        const message =
          status === "expired"
            ? "Import batch expired; create a new import from the source."
            : ["validating", "failed-safe", "ambiguous"].includes(status)
              ? "Import validation must finish before committing rows."
              : rollout === false
                ? "Import stock progression is disabled; Product review remains available."
                : status === "committing"
                  ? "Import commit is already running."
                  : "Import batch has no accepted rows waiting to commit.";
        await expect(enqueue()).rejects.toThrow(message);
        expect((await counts()).rows).toEqual(before.rows);
      } else {
        const queued = await enqueue();
        expect((await enqueue()).jobId).toBe(queued.jobId);
        expect((await counts()).rows).toEqual([{ jobs: 1, inputs: 1, receipts: 1 }]);
        const input = await pools.inventory.query<{ accepted_rows: Record<string, unknown>[] }>(
          "SELECT accepted_rows FROM inventory_import_commit_inputs",
        );
        expect(input.rows[0]?.accepted_rows[0]).not.toHaveProperty("needs_seller");
      }
    },
  );

  it("names each row's matched item, telling two printings of one card apart", async () => {
    await seedRows(5, "native-csv", "imb_names");
    const schema = {
      canonicalDimensionOrder: [{ dimensionId: "condition", dimensionName: "Condition" }],
      dimensions: [
        {
          dimensionId: "condition",
          dimensionName: "Condition",
          required: true,
          appliesWhen: [],
          allowedOptions: [{ optionId: "nm", code: "near-mint", label: "Near Mint" }],
        },
      ],
    };
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id, status, language_code, title, subtitle, card_variant, product_schema)
       VALUES ('cat_abra', 'active', 'en', 'Abra', 'Twilight Masquerade #80', 'Standard Set', $1::jsonb),
              ('cat_abra_foil', 'active', 'ja', 'Abra', 'Twilight Masquerade #80', 'Parallel Set - Reverse Foil', $1::jsonb)`,
      [JSON.stringify(schema)],
    );
    // Rows 1 and 2: the two printings. Row 3: an item Inventory does not have. Row 4: one that arrived without a
    // title. Row 5: no match.
    await pools.inventory.query(
      `UPDATE inventory_import_batch_rows
       SET catalog_item_id = (ARRAY['cat_abra', 'cat_abra_foil', 'cat_unknown', 'cat_active', NULL])[row_number],
           selected_options = '[{"dimensionId":"condition","optionId":"nm"}]'::jsonb
       WHERE batch_id = 'imb_names'`,
    );
    const named = async (page: { limit: number; offset?: number }) =>
      (await runtime().getBatch("imb_names", accountId, page))!.rows.map((row) => [
        row.row_number,
        row.item_title,
        row.item_language_code,
        row.item_subtitle,
        row.card_variant,
        row.product_summary,
      ]);
    expect(await named({ limit: 100 })).toEqual([
      [1, "Abra", "en", "Twilight Masquerade #80", "Standard Set", "Condition: Near Mint"],
      [2, "Abra", "ja", "Twilight Masquerade #80", "Parallel Set - Reverse Foil", "Condition: Near Mint"],
      [3, null, null, null, null, null],
      [4, null, null, null, null, null],
      [5, null, null, null, null, null],
    ]);
    expect(await named({ limit: 1, offset: 1 })).toEqual([
      [2, "Abra", "ja", "Twilight Masquerade #80", "Parallel Set - Reverse Foil", "Condition: Near Mint"],
    ]);
  });

  async function acquisitionOccurrences() {
    const occurrences = await pools.inventory.query<{ occurrence: unknown }>(
      `SELECT payload->'acquisitionOccurrence' AS occurrence FROM event_store_events
       WHERE event_type = 'inventory.item.created'`,
    );
    return occurrences.rows.map((row) => row.occurrence);
  }

  it("commits a row stored with a future purchase date without the date", async () => {
    await seedRows(1, "native-csv");
    await pools.inventory.query(
      `UPDATE inventory_import_batch_rows SET status = 'accepted', resolution_status = 'resolved',
         catalog_item_id = 'cat_active', product_id = 'cat_active::', validation_errors = '[]'::jsonb,
         acquisition_occurred_at = '9999-01-01T00:00:00Z'`,
    );
    const committed = await runtime().commitBatch(
      { batchId: "batch_legacy", accountId },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    expect(committed.rows[0]).toMatchObject({ status: "committed" });
    expect(await acquisitionOccurrences()).toEqual([{ kind: "unknown" }]);
  });

  it("reads rows stored with an impossible purchase date and commits their stock without it", async () => {
    await seedRows(3, "native-csv");
    await pools.inventory.query(
      `UPDATE inventory_import_batch_rows SET status = 'accepted', resolution_status = 'resolved',
         catalog_item_id = 'cat_active', product_id = 'cat_active::', validation_errors = '[]'::jsonb,
         acquisition_occurred_at = (ARRAY['0026-09-01T00:00:00Z', '0005-12-25T00:00:00Z',
           '2026-05-01T10:00:00Z']::timestamptz[])[row_number]`,
    );
    const batch = (await runtime().getBatch("batch_legacy", accountId))!;
    expect(batch.rows.map((row) => row.acquisition_occurred_at)).toEqual([null, null, "2026-05-01T10:00:00.000Z"]);

    // One mutation attempt writes one item, so only the first row stays ready to commit.
    await pools.inventory.query("UPDATE inventory_import_batch_rows SET status = 'rejected' WHERE row_number > 1");
    const committed = await runtime().commitBatch(
      { batchId: "batch_legacy", accountId },
      withInventoryMutationAttempt(context, randomUUID()),
    );
    expect(committed.rows[0]).toMatchObject({ status: "committed" });
    expect(await acquisitionOccurrences()).toEqual([{ kind: "unknown" }]);
  });

  it("AC-04 bootstraps a valid keyset scan index through an idempotent migration", async () => {
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    const indexes = await pools.inventory.query<{ valid: boolean; definition: string }>(
      `SELECT indisvalid AS valid, pg_get_indexdef(indexrelid) AS definition
       FROM pg_index
       WHERE indexrelid = 'inventory_import_batch_rows_product_resolution_scan_idx'::regclass`,
    );
    expect(indexes.rows).toHaveLength(1);
    expect(indexes.rows[0]?.valid).toBe(true);
    expect(indexes.rows[0]?.definition).toContain("(created_at, row_id)");
    expect(indexes.rows[0]?.definition).toContain("(status = 'rejected'::text) AND (committed_at IS NULL)");
  });

  it("keeps the finished Product repair's job through retention, because its row is the receipt", async () => {
    const finished = (jobId: string, jobKind: string) =>
      pools.inventory.query(
        `INSERT INTO inventory_import_batch_jobs
         (job_id, job_kind, status, payload, progress, result, created_at, completed_at, updated_at)
         VALUES ($1, $2, 'completed', '{"accountId":"system"}', '{}', '{"maintenanceReceipt":{"complete":true}}',
                 '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')`,
        [jobId, jobKind],
      );
    await finished(INVENTORY_IMPORT_PRODUCT_RESOLUTION_JOB_KIND, INVENTORY_IMPORT_PRODUCT_RESOLUTION_JOB_KIND);
    await finished("another-finished-job", "another-kind");
    await runtime().pruneImportBatchJobRetention({ completedBefore: "2099-01-01T00:00:00Z" });
    expect(
      (await pools.inventory.query("SELECT job_id, status, result FROM inventory_import_batch_jobs")).rows,
    ).toEqual([
      {
        job_id: INVENTORY_IMPORT_PRODUCT_RESOLUTION_JOB_KIND,
        status: "completed",
        result: { maintenanceReceipt: { complete: true } },
      },
    ]);
  });

  it.each(["native-csv", "tcgplayer-csv"])(
    "AC-06 disabling stock progression refuses commit and keeps %s review open",
    async (sourceKey) => {
      await seedRows(1, sourceKey);
      await pools.inventory.query("UPDATE inventory_import_batch_rows SET product_id = NULL");
      const halted = runtime(pools.inventory, { stockProgressionEnabled: false });
      await expect(halted.commitBatch({ batchId: "batch_legacy", accountId }, context)).rejects.toThrow(
        "stock progression is disabled",
      );
      const detail = (await halted.getBatch("batch_legacy", accountId))!;
      expect(detail.rows.filter((row) => row.needs_seller)).toHaveLength(1);
      const items = await createImportResolutionAttentionSourceFromReadModel(pools.inventory).load({
        accountId,
        now: new Date().toISOString(),
      });
      expect(items).toHaveLength(1);
    },
  );

  it("AC-07 actual SQL IDs equal drawer IDs across sources; old-native-only and valid-Product rejection controls diverge", async () => {
    for (const { sourceKey } of inventoryImportSourceProfiles) {
      await seedRows(5, sourceKey, sourceKey);
      await pools.inventory.query(
        `UPDATE inventory_import_batch_rows SET product_id = CASE WHEN row_number >= 2 THEN 'valid-product' ELSE NULL END,
        resolution_status = CASE WHEN row_number = 1 THEN 'native' WHEN row_number = 2 THEN 'unresolved' ELSE 'resolved' END,
        status = CASE WHEN row_number = 4 THEN 'accepted' WHEN row_number = 5 THEN 'committed' ELSE 'rejected' END WHERE batch_id = $1`,
        [sourceKey],
      );
      const batch = (await runtime().getBatch(sourceKey, accountId))!;
      const ids = await pools.inventory.query<{ row_id: string }>(
        `SELECT row.row_id FROM inventory_import_batch_rows AS row
        JOIN inventory_import_batches AS batch ON batch.batch_id = row.batch_id
        WHERE batch.account_id = $1 AND batch.batch_id = $2 AND ${importResolutionRowPredicateSql} ORDER BY row.row_number`,
        [accountId, sourceKey],
      );
      expect(ids.rows.map((row) => row.row_id)).toEqual(
        batch.rows.filter((row) => row.needs_seller).map((row) => row.row_id),
      );
      expect(ids.rows).toHaveLength(sourceKey === "saved-list" ? 3 : 2);
      expect(ids.rows.some((row) => row.row_id.endsWith(":0003"))).toBe(sourceKey === "saved-list");
    }
    const attention = await createImportResolutionAttentionSourceFromReadModel(pools.inventory).load({
      accountId,
      now: new Date().toISOString(),
    });
    expect(attention).toHaveLength(7);
    expect(
      attention.every((item) => item.summary.params.count === (item.id === "inventory-resolution:saved-list" ? 3 : 2)),
    ).toBe(true);
  });

  it("AC-09 durable create and manual resolve use the same Product validator in real storage", async () => {
    const services = runtime();
    const params = {
      accountId,
      sourceKey: "native-csv" as const,
      defaultStorageLocationId: "loc_import",
      parsedRows: [{ rowNumber: 1, values: { catalogItemId: "cat_inactive", totalQuantity: "2" } }],
    };
    const queued = await services.enqueueCreateBatchJob(params, context);
    await services.processNextImportBatchJob(claim);
    const durable = (await services.getBatch(queued.payload.batchId!, accountId))!;
    for (const batch of [durable]) {
      expect(batch.rows[0]).toMatchObject({ product_id: null, resolution_status: "unresolved", status: "rejected" });
      const resolved = await services.resolveRow(
        {
          accountId,
          batchId: batch.batch_id,
          rowId: batch.rows[0]!.row_id,
          expectedRowVersion: batch.rows[0]!.row_version,
          expectedRowFingerprint: batch.rows[0]!.row_fingerprint,
          catalogItemId: "cat_active",
          selectedOptions: [],
          storageLocationId: "loc_import",
        },
        context,
      );
      expect(resolved.rows[0]).toMatchObject({
        product_id: "cat_active::",
        resolution_status: "resolved",
        status: "accepted",
      });
    }
  });

  it("AC-04 scan index is ledgered and boot-idempotent", async () => {
    await pools.inventory.query("DROP INDEX inventory_import_batch_rows_product_resolution_scan_idx");
    await pools.inventory.query(
      "DELETE FROM bounded_context_schema_migrations WHERE migration_id = '20261006_inventory_import_product_resolution_scan'",
    );
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    expect(
      (
        await pools.inventory.query(
          "SELECT count(*)::integer AS count FROM bounded_context_schema_migrations WHERE migration_id = '20261006_inventory_import_product_resolution_scan'",
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
    expect(
      (
        await pools.inventory.query(
          "SELECT to_regclass('inventory_import_batch_rows_product_resolution_scan_idx') AS index",
        )
      ).rows[0]?.index,
    ).toBeTruthy();
  });
});
