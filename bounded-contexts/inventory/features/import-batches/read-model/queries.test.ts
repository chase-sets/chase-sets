import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PgQueryResult, PgQueryable } from "@chase-sets/event-core-postgres";
import {
  censusImportCommitParent,
  getImportBatch,
  listImportBatches,
  type InventoryImportBatch,
  type InventoryImportCommitCensusRow,
} from "./queries";
import { inventoryImportSourceProfiles } from "../domain/import-source-profiles";

const rejectedBatch: InventoryImportBatch = {
  batch_id: "imb_rejected",
  account_id: "acc_1",
  status: "committed",
  source_key: "native-csv",
  adapter_version: 1,
  quantity_mode: "add",
  default_storage_location_id: "loc_1",
  total_count: 1,
  accepted_count: 0,
  rejected_count: 1,
  committed_count: 0,
  created_at: "2026-06-23T11:35:30.237Z",
  updated_at: "2026-06-23T11:35:30.310Z",
};

const mixedCommittedBatch: InventoryImportBatch = {
  batch_id: "imb_mixed",
  account_id: "acc_1",
  status: "uploaded",
  source_key: "native-csv",
  adapter_version: 1,
  quantity_mode: "add",
  default_storage_location_id: "loc_1",
  total_count: 2,
  accepted_count: 1,
  rejected_count: 1,
  committed_count: 1,
  created_at: "2026-06-23T11:35:30.237Z",
  updated_at: "2026-06-23T11:35:30.310Z",
};

function normalizedStatus(batch: InventoryImportBatch): InventoryImportBatch["status"] {
  return batch.total_count > 0 && batch.accepted_count > 0 && batch.committed_count === batch.accepted_count
    ? "committed"
    : "uploaded";
}

type DraftListingState = "none" | "pending" | "sending" | "accepted" | "failed";

class ImportBatchReadModelDb implements PgQueryable {
  private readonly batches = [rejectedBatch, mixedCommittedBatch];
  private draftListingState: DraftListingState = "pending";
  private readonly rows = [
    {
      row_id: "imr_rejected",
      batch_id: rejectedBatch.batch_id,
      row_number: 2,
      status: "rejected",
      raw_row: {},
      external_reference: null,
      row_fingerprint: "native-csv|2||cat_1|loc_1|2|",
      quantity_mode: "add",
      quantity_delta: 2,
      set_quantity: null,
      source_price_amount: null,
      resolution_status: "native",
      catalog_item_id: "cat_1",
      product_id: null,
      selected_options: [],
      storage_location_id: "loc_1",
      total_quantity: 2,
      acquisition_cost_amount: null,
      acquisition_cost_currency_code: null,
      seller_sku: null,
      listing_price_amount: null,
      listing_quantity_cap: null,
      row_note: null,
      validation_errors: ["Selected options must include Form."],
      committed_inventory_item_id: null,
      committed_listing_id: null,
      committed_at: null,
      created_at: rejectedBatch.created_at,
      updated_at: rejectedBatch.updated_at,
    },
    {
      row_id: "imr_mixed_accepted",
      batch_id: mixedCommittedBatch.batch_id,
      row_number: 2,
      status: "committed",
      raw_row: {},
      external_reference: null,
      row_fingerprint: "native-csv|2||cat_1|loc_1|2|",
      quantity_mode: "add",
      quantity_delta: 2,
      set_quantity: null,
      source_price_amount: null,
      resolution_status: "native",
      catalog_item_id: "cat_1",
      product_id: "cat_1::form:raw",
      selected_options: [{ dimensionId: "form", optionId: "raw" }],
      storage_location_id: "loc_1",
      total_quantity: 2,
      acquisition_cost_amount: null,
      acquisition_cost_currency_code: null,
      seller_sku: null,
      listing_price_amount: "4.44",
      listing_quantity_cap: 1,
      row_note: null,
      validation_errors: [],
      committed_inventory_item_id: "inv_1",
      committed_listing_id: "lst_mixed_pending",
      committed_at: mixedCommittedBatch.updated_at,
      created_at: mixedCommittedBatch.created_at,
      updated_at: mixedCommittedBatch.updated_at,
    },
    {
      row_id: "imr_mixed_rejected",
      batch_id: mixedCommittedBatch.batch_id,
      row_number: 3,
      status: "rejected",
      raw_row: {},
      external_reference: null,
      row_fingerprint: "native-csv|3||cat_missing|loc_1|2|",
      quantity_mode: "add",
      quantity_delta: null,
      set_quantity: null,
      source_price_amount: null,
      resolution_status: "unresolved",
      catalog_item_id: "cat_missing",
      product_id: null,
      selected_options: [],
      storage_location_id: "loc_1",
      total_quantity: 2,
      acquisition_cost_amount: null,
      acquisition_cost_currency_code: null,
      seller_sku: null,
      listing_price_amount: null,
      listing_quantity_cap: null,
      row_note: null,
      validation_errors: ["Catalog item was not found."],
      committed_inventory_item_id: null,
      committed_listing_id: null,
      committed_at: null,
      created_at: mixedCommittedBatch.created_at,
      updated_at: mixedCommittedBatch.updated_at,
    },
  ] as const;

  setDraftListingState(state: DraftListingState) {
    this.draftListingState = state;
  }

  readonly statements: string[] = [];
  readonly catalogItems: Record<string, unknown>[] = [];
  readonly namedItemIds: unknown[] = [];

  public async query<Row = Record<string, unknown>>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    this.statements.push(sql);
    if (sql.includes("COUNT(*)")) {
      return { rows: [{ count: String(this.batches.length) } as Row], rowCount: 1 };
    }

    if (sql.includes("FROM inventory_catalog_items")) {
      const ids = values[0] as readonly unknown[];
      this.namedItemIds.push(ids);
      const items = this.catalogItems.filter((item) => ids.includes(item.catalog_item_id));
      return { rows: items as Row[], rowCount: items.length };
    }

    // The batch read counts held rows in a subquery; the rows read selects them.
    if (sql.includes("FROM inventory_import_batch_rows") && !sql.includes("AS held_count")) {
      const rows = this.rows.filter((row) => row.batch_id === values[0]);
      const normalized = sql.includes("inventory_import_draft_listing_outbox")
        ? rows.map((row) => ({
            ...row,
            committed_listing_id: this.draftListingState === "failed" ? null : row.committed_listing_id,
          }))
        : rows;
      return { rows: normalized as Row[], rowCount: normalized.length };
    }

    if (sql.includes("FROM inventory_import_batches")) {
      const matchingBatches = sql.includes("WHERE batch_id = $1")
        ? this.batches.filter((batch) => batch.batch_id === values[0] && batch.account_id === values[1])
        : this.batches.filter((batch) => batch.account_id === values[0]);
      const rows = matchingBatches.map((batch) => ({
        ...batch,
        status: normalizedStatus(batch),
      }));
      return { rows: rows as Row[], rowCount: rows.length };
    }

    throw new Error(`Unexpected query: ${sql}`);
  }
}

const censusBatchId = "imb_c51c_unit";
const censusJobId = "job_c51c_unit";

function censusRows(count: number): InventoryImportCommitCensusRow[] {
  return Array.from({ length: count }, (_, index) => ({
    row_id: `imr_c51c_${String(index + 1).padStart(3, "0")}`,
    batch_id: censusBatchId,
    row_number: index + 1,
    status: "accepted",
  }));
}

function censusDb(
  acceptedRows: readonly InventoryImportCommitCensusRow[],
  options: Readonly<{
    missingRowId?: string;
    queuedCommittedRowId?: string;
    refusedRowId?: string;
    refusedOutcome?: Readonly<Record<string, unknown>>;
  }> = {},
): PgQueryable & { pageSizes: number[] } {
  const pageSizes: number[] = [];
  const units = acceptedRows.map((row) => ({
    unit_id: row.row_id,
    unit_kind: "commit-row-v1",
    state:
      options.queuedCommittedRowId === row.row_id
        ? "queued"
        : options.refusedRowId === row.row_id
          ? "skipped"
          : "completed",
    payload: { rowNumber: row.row_number },
    result:
      options.queuedCommittedRowId === row.row_id
        ? null
        : { rowId: row.row_id, status: options.refusedRowId === row.row_id ? "rejected" : "committed" },
    claim_owner_id: null,
    claim_token: null,
    claimed_until: null,
  }));
  const db: PgQueryable & { pageSizes: number[] } = {
    pageSizes,
    async query<Row = Record<string, unknown>>(
      sql: string,
      values: readonly unknown[] = [],
    ): Promise<PgQueryResult<Row>> {
      if (sql.includes("FROM jsonb_array_elements")) {
        const page = JSON.parse(String(values[0])) as InventoryImportCommitCensusRow[];
        const offset = Number(values[2]);
        pageSizes.push(page.length);
        return {
          rows: page.map((row, index) => ({
            ordinal: offset + index + 1,
            row_id: row.row_id,
            row_number: row.row_number,
            expected_batch_id: row.batch_id,
            expected_status: row.status,
            unit: units.find((unit) => unit.unit_id === row.row_id) ?? null,
            outcome:
              row.row_id === options.missingRowId
                ? null
                : {
                    row_id: row.row_id,
                    batch_id: censusBatchId,
                    status: "committed",
                    commit_generation: 1,
                    committed_at: "2026-10-31T00:00:00.000Z",
                    ...(row.row_id === options.refusedRowId
                      ? { status: "rejected", commit_generation: 0, committed_at: null, ...options.refusedOutcome }
                      : {}),
                  },
          })) as Row[],
          rowCount: page.length,
        };
      }
      if (sql.includes("SELECT unit_id, unit_kind, state")) {
        const after = String(values[1] ?? "");
        const page = units.filter((unit) => unit.unit_id > after).slice(0, Number(values[2]));
        return { rows: page as Row[], rowCount: page.length };
      }
      throw new Error(`Unexpected census query: ${sql}`);
    },
  };
  return db;
}

describe("inventory import batch read model queries", () => {
  it.each(inventoryImportSourceProfiles)(
    "getImportBatch projects needs_seller for $sourceKey",
    async ({ sourceKey }) => {
      const stored = new ImportBatchReadModelDb();
      const db: PgQueryable = {
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          const result = await stored.query<Record<string, unknown>>(sql, values);
          return {
            ...result,
            rows: result.rows.map((row) =>
              row.row_id
                ? { ...row, resolution_status: "resolved", product_id: "valid-product" }
                : { ...row, source_key: sourceKey },
            ) as Row[],
          };
        },
      };
      const detail = await getImportBatch(db, "imb_rejected", "acc_1");
      expect(detail?.rows[0]?.needs_seller).toBe(sourceKey === "saved-list");
    },
  );
  it("reads a held code only for a rejected, uncommitted row, whatever an older writer left stored", async () => {
    const stored = new ImportBatchReadModelDb();
    // Every stored row carries the code; an older release that resolves or commits a row never clears it.
    const withCode = (
      change: (row: Record<string, unknown>) => Record<string, unknown> = (row) => row,
    ): PgQueryable => ({
      query: async <Row>(sql: string, values?: readonly unknown[]) => {
        const result = await stored.query<Record<string, unknown>>(sql, values);
        return {
          ...result,
          rows: result.rows.map((row) =>
            row.row_id ? change({ ...row, held_reason: "tcgplayer_listing_review" }) : row,
          ) as Row[],
        };
      },
    });
    const held = await getImportBatch(withCode(), "imb_rejected", "acc_1");
    expect(held?.rows.map((row) => row.held_reason)).toEqual(["tcgplayer_listing_review"]);
    // A committed row and a rejected one in the same batch.
    const mixed = await getImportBatch(withCode(), "imb_mixed", "acc_1");
    expect(mixed?.rows.map((row) => [row.status, row.held_reason])).toEqual([
      ["committed", null],
      ["rejected", "tcgplayer_listing_review"],
    ]);
    // An older release resolved the row after its listing matched: accepted, no errors, the code left behind.
    const resolved = await getImportBatch(
      withCode((row) => ({ ...row, status: "accepted", validation_errors: [], product_id: "cat_1::form:raw" })),
      "imb_rejected",
      "acc_1",
    );
    expect(resolved?.rows.map((row) => row.held_reason)).toEqual([null]);
    // Or committed it.
    const committed = await getImportBatch(
      withCode((row) => ({ ...row, status: "committed", committed_at: "2026-06-23T12:00:00.000Z" })),
      "imb_rejected",
      "acc_1",
    );
    expect(committed?.rows.map((row) => row.held_reason)).toEqual([null]);
    // The batch counts held rows across every page, by the same rule the rows read back with.
    const counted = await getImportBatch(
      {
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          const result = await stored.query<Record<string, unknown>>(sql, values);
          if (!sql.includes("FROM inventory_import_batches")) return result as PgQueryResult<Row>;
          expect(sql).toMatch(
            /held_row\.status = 'rejected' AND held_row\.committed_at IS NULL\s+AND held_row\.held_reason IN \('tcgplayer_listing_review'\)\s*\) AS held_count/,
          );
          return { ...result, rows: result.rows.map((row) => ({ ...row, held_count: "3" })) as Row[] };
        },
      },
      "imb_rejected",
      "acc_1",
    );
    expect(counted).toMatchObject({ held_count: 3 });
    expect(counted).not.toHaveProperty("held_count", "3");
    expect((await getImportBatch(new ImportBatchReadModelDb(), "imb_rejected", "acc_1"))?.held_count).toBe(0);
    // An unknown stored value is no code.
    const unknown = await getImportBatch(
      withCode((row) => ({ ...row, held_reason: "choose-printing" })),
      "imb_rejected",
      "acc_1",
    );
    expect(unknown?.rows.map((row) => row.held_reason)).toEqual([null]);
  });

  describe("the matched item's name", () => {
    const schema = {
      canonicalDimensionOrder: [
        { dimensionId: "form", dimensionName: "Form" },
        { dimensionId: "condition", dimensionName: "Condition" },
      ],
      dimensions: [
        {
          dimensionId: "form",
          dimensionName: "Form",
          required: true,
          appliesWhen: [],
          allowedOptions: [{ optionId: "raw", code: "raw", label: "Raw" }],
        },
        {
          dimensionId: "condition",
          dimensionName: "Condition",
          required: true,
          appliesWhen: [],
          allowedOptions: [{ optionId: "nm", code: "near-mint", label: "Near Mint" }],
        },
      ],
    };
    const card = (overrides: Record<string, unknown> = {}) => ({
      catalog_item_id: "cat_1",
      language_code: "ja",
      title: "Abra",
      subtitle: "Twilight Masquerade #80",
      card_variant: "Parallel Set - Reverse Foil",
      product_schema: schema,
      ...overrides,
    });
    const names = (row: Record<string, unknown> | undefined) => [
      row?.item_title,
      row?.item_language_code,
      row?.item_subtitle,
      row?.card_variant,
      row?.product_summary,
    ];
    const unnamed = [null, null, null, null, null];
    /** The stored rows, each changed by its position. */
    const changed = (
      stored: ImportBatchReadModelDb,
      change: (row: Record<string, unknown>, index: number) => Record<string, unknown>,
      copies = 1,
    ): PgQueryable => ({
      query: async <Row>(sql: string, values?: readonly unknown[]) => {
        const result = await stored.query<Record<string, unknown>>(sql, values);
        if (!result.rows[0]?.row_id) return result as PgQueryResult<Row>;
        const rows = Array.from({ length: copies }, () => result.rows)
          .flat()
          .map(change);
        return { rows: rows as Row[], rowCount: rows.length };
      },
    });

    it("names each matched row with its printing and chosen options", async () => {
      const db = new ImportBatchReadModelDb();
      db.catalogItems.push(card());
      const detail = await getImportBatch(
        changed(db, (row) =>
          row.row_id === "imr_mixed_accepted"
            ? {
                ...row,
                selected_options: [
                  { dimensionId: "condition", optionId: "nm" },
                  { dimensionId: "form", optionId: "raw" },
                ],
              }
            : row,
        ),
        "imb_mixed",
        "acc_1",
      );
      expect(names(detail?.rows[0])).toEqual([
        "Abra",
        "ja",
        "Twilight Masquerade #80",
        "Parallel Set - Reverse Foil",
        "Form: Raw | Condition: Near Mint",
      ]);
      // Matched to an item Inventory does not have: the row still reads, without a name.
      expect(detail?.rows[1]).toMatchObject({ row_id: "imr_mixed_rejected", catalog_item_id: "cat_missing" });
      expect(names(detail?.rows[1])).toEqual(unnamed);
    });

    it("leaves a row unnamed when its item has arrived without a title", async () => {
      const db = new ImportBatchReadModelDb();
      db.catalogItems.push(card({ title: " " }));
      const detail = await getImportBatch(db, "imb_rejected", "acc_1");
      expect(names(detail?.rows[0])).toEqual(unnamed);
    });

    it("says nothing about options that were not chosen", async () => {
      const db = new ImportBatchReadModelDb();
      db.catalogItems.push(card({ subtitle: null, card_variant: null, product_schema: null }));
      const detail = await getImportBatch(db, "imb_rejected", "acc_1");
      expect(names(detail?.rows[0])).toEqual(["Abra", "ja", null, null, null]);
    });

    it.each([
      ["no order", { dimensions: schema.dimensions }],
      ["no dimensions", { canonicalDimensionOrder: schema.canonicalDimensionOrder }],
      [
        "a dimension without options",
        {
          canonicalDimensionOrder: schema.canonicalDimensionOrder,
          dimensions: [{ dimensionId: "form", dimensionName: "Form" }],
        },
      ],
      ["not an object", "form"],
    ])("leaves only the options out of a row whose item has a malformed schema: %s", async (_case, malformed) => {
      const db = new ImportBatchReadModelDb();
      db.catalogItems.push(
        card({ product_schema: malformed }),
        card({ catalog_item_id: "cat_missing", title: "Kadabra" }),
      );
      const detail = await getImportBatch(
        changed(db, (row) => ({ ...row, selected_options: [{ dimensionId: "form", optionId: "raw" }] })),
        "imb_mixed",
        "acc_1",
      );
      expect(detail?.rows.map(names)).toEqual([
        ["Abra", "ja", "Twilight Masquerade #80", "Parallel Set - Reverse Foil", null],
        ["Kadabra", "ja", "Twilight Masquerade #80", "Parallel Set - Reverse Foil", "Form: Raw"],
      ]);
    });

    it("still fails when the names cannot be read", async () => {
      const db = new ImportBatchReadModelDb();
      const failing: PgQueryable = {
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          if (sql.includes("FROM inventory_catalog_items")) throw new TypeError("connection lost");
          return db.query<Row>(sql, values);
        },
      };
      await expect(getImportBatch(failing, "imb_mixed", "acc_1")).rejects.toThrow("connection lost");
    });

    it("asks for each item once a page, and not at all when no row has one", async () => {
      const db = new ImportBatchReadModelDb();
      db.catalogItems.push(card());
      const detail = await getImportBatch(
        changed(db, (row) => row, 300),
        "imb_mixed",
        "acc_1",
      );
      expect(detail?.rows).toHaveLength(600);
      expect(detail?.rows.filter((row) => row.item_title === "Abra")).toHaveLength(300);
      expect(db.namedItemIds).toEqual([
        ["cat_1", "cat_missing"],
        ["cat_1", "cat_missing"],
      ]);

      const unmatched = new ImportBatchReadModelDb();
      const rows = await getImportBatch(
        changed(unmatched, (row) => ({ ...row, catalog_item_id: null })),
        "imb_mixed",
        "acc_1",
      );
      expect(rows?.rows.map(names)).toEqual([unnamed, unnamed]);
      expect(unmatched.namedItemIds).toEqual([]);
    });

    it("skips the names for a command that shows no rows", async () => {
      const db = new ImportBatchReadModelDb();
      db.catalogItems.push(card());
      const detail = await getImportBatch(db, "imb_mixed", "acc_1", undefined, { itemNames: false });
      expect(names(detail?.rows[0])).toEqual(unnamed);
      expect(db.namedItemIds).toEqual([]);
    });
  });

  it("getImportBatch projects needs_seller", async () => {
    const rejected = await getImportBatch(new ImportBatchReadModelDb(), "imb_rejected", "acc_1");
    expect(rejected?.rows[0]).toMatchObject({ needs_seller: true });
    expect(rejected).toMatchObject({ can_commit: false, commit_ready_count: 0 });
    const mixed = await getImportBatch(new ImportBatchReadModelDb(), "imb_mixed", "acc_1");
    expect(mixed?.rows.map((row) => row.needs_seller)).toEqual([false, true]);
    expect(mixed).toMatchObject({ can_commit: false, commit_ready_count: 0 });
  });
  it("normalizes rejected-only persisted batches back to reviewable status", async () => {
    const db = new ImportBatchReadModelDb();

    const list = await listImportBatches(db, { accountId: "acc_1" });
    const detail = await getImportBatch(db, "imb_rejected", "acc_1");

    expect(list.items[0]).toMatchObject({
      batch_id: "imb_rejected",
      status: "uploaded",
      accepted_count: 0,
      rejected_count: 1,
      committed_count: 0,
    });
    expect(detail).toMatchObject({
      batch_id: "imb_rejected",
      status: "uploaded",
      rows: [
        expect.objectContaining({
          status: "rejected",
          validation_errors: ["Selected options must include Form."],
        }),
      ],
    });
  });

  it("treats mixed batches as committed once every accepted row is committed", async () => {
    const db = new ImportBatchReadModelDb();

    const list = await listImportBatches(db, { accountId: "acc_1" });
    const detail = await getImportBatch(db, "imb_mixed", "acc_1");

    expect(list.items.find((batch) => batch.batch_id === "imb_mixed")).toMatchObject({
      batch_id: "imb_mixed",
      status: "committed",
      accepted_count: 1,
      rejected_count: 1,
      committed_count: 1,
    });
    expect(detail).toMatchObject({
      batch_id: "imb_mixed",
      status: "committed",
      rows: [
        expect.objectContaining({
          status: "committed",
          committed_inventory_item_id: "inv_1",
        }),
        expect.objectContaining({
          status: "rejected",
          validation_errors: ["Catalog item was not found."],
        }),
      ],
    });
  });

  it("keeps a pending draft handoff visible but hides a terminal failed handoff", async () => {
    const db = new ImportBatchReadModelDb();
    const pending = await getImportBatch(db, "imb_mixed", "acc_1");
    expect(pending?.rows.find((row) => row.row_id === "imr_mixed_accepted")?.committed_listing_id).toBe(
      "lst_mixed_pending",
    );

    db.setDraftListingState("failed");
    const failed = await getImportBatch(db, "imb_mixed", "acc_1");
    expect(failed?.rows.find((row) => row.row_id === "imr_mixed_accepted")?.committed_listing_id).toBeNull();
  });

  it.each(["none", "pending", "sending", "accepted"] as const)(
    "issue-10918 keeps the deterministic listing identity visible for %s lineage",
    async (state) => {
      const db = new ImportBatchReadModelDb();
      db.setDraftListingState(state);
      const detail = await getImportBatch(db, "imb_mixed", "acc_1");
      expect(detail?.rows.find((row) => row.row_id === "imr_mixed_accepted")?.committed_listing_id).toBe(
        "lst_mixed_pending",
      );
    },
  );

  it("issue-10918 hides only terminal failed delivery through a batch-qualified, read-only outbox join", async () => {
    const db = new ImportBatchReadModelDb();
    await getImportBatch(db, "imb_mixed", "acc_1");
    const rowRead = db.statements.find(
      (sql) => sql.includes("FROM inventory_import_batch_rows") && !sql.includes("AS held_count"),
    );
    const join = /LEFT JOIN inventory_import_draft_listing_outbox AS outbox\s+ON ([\s\S]*?)\s+WHERE/.exec(
      rowRead ?? "",
    );
    expect(join?.[1]?.replace(/\s+/g, " ")).toBe(
      "outbox.message_id = import_row.row_id AND outbox.import_batch_id = import_row.batch_id",
    );
    const visibility = /CASE WHEN ([\s\S]*?) THEN NULL\s+ELSE import_row\.committed_listing_id END/.exec(rowRead ?? "");
    expect(visibility?.[1]?.trim()).toBe("outbox.state = 'failed'");
    expect(db.statements.some((sql) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toBe(false);
  });

  it("proves a valid later-page census and keeps every JSON page bounded", async () => {
    const acceptedRows = censusRows(250);
    const db = censusDb(acceptedRows);
    await expect(
      censusImportCommitParent(db, {
        jobId: censusJobId,
        inputId: "input",
        batchId: censusBatchId,
        accountId: "account",
        acceptedRows,
      }),
    ).resolves.toEqual({ total: 250, completed: 250, complete: true });
    expect(db.pageSizes).toEqual([100, 100, 50, 0]);
    expect(db.pageSizes.every((size) => size <= 100)).toBe(true);
  });

  it("rejects a missing outcome beyond page one", async () => {
    const acceptedRows = censusRows(250);
    const db = censusDb(acceptedRows, { missingRowId: acceptedRows[149]!.row_id });
    await expect(
      censusImportCommitParent(db, {
        jobId: censusJobId,
        inputId: "input",
        batchId: censusBatchId,
        accountId: "account",
        acceptedRows,
      }),
    ).rejects.toThrow("Import commit outcomes require reconciliation");
  });

  it("treats a queued unit with a committed outcome as nonterminal", async () => {
    const acceptedRows = censusRows(2);
    const db = censusDb(acceptedRows, { queuedCommittedRowId: acceptedRows[0]!.row_id });
    await expect(
      censusImportCommitParent(db, {
        jobId: censusJobId,
        inputId: "input",
        batchId: censusBatchId,
        accountId: "account",
        acceptedRows,
      }),
    ).resolves.toEqual({ total: 2, completed: 1, complete: false });
  });

  it("settles a row the commit refused, and only when the row says so too", async () => {
    const acceptedRows = censusRows(3);
    const census = (refusedOutcome?: Readonly<Record<string, unknown>>) =>
      censusImportCommitParent(censusDb(acceptedRows, { refusedRowId: acceptedRows[1]!.row_id, refusedOutcome }), {
        jobId: censusJobId,
        inputId: "input",
        batchId: censusBatchId,
        accountId: "account",
        acceptedRows,
      });
    await expect(census()).resolves.toEqual({ total: 3, completed: 3, complete: true });
    for (const outcome of [
      { status: "accepted" },
      { status: "committed", commit_generation: 1, committed_at: "2026-10-31T00:00:00.000Z" },
      { committed_at: "2026-10-31T00:00:00.000Z" },
    ]) {
      await expect(census(outcome)).rejects.toThrow("Import commit outcomes require reconciliation");
    }
  });

  it("counts the rows of a marketplace file that change stock without a price", async () => {
    const stored = new ImportBatchReadModelDb();
    const detail = await getImportBatch(
      {
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          const result = await stored.query<Record<string, unknown>>(sql, values);
          if (!sql.includes("AS unpriced_count")) return result as PgQueryResult<Row>;
          return { ...result, rows: result.rows.map((row) => ({ ...row, unpriced_count: "2" })) as Row[] };
        },
      },
      "imb_rejected",
      "acc_1",
    );
    expect(detail).toMatchObject({ unpriced_count: 2 });
    expect((await getImportBatch(new ImportBatchReadModelDb(), "imb_rejected", "acc_1"))?.unpriced_count).toBe(0);
  });

  it("doesn't count rows without a price for a read that asks for no rows", async () => {
    const stored = new ImportBatchReadModelDb();
    const statements: string[] = [];
    const db = {
      query: <Row>(sql: string, values?: readonly unknown[]) => {
        statements.push(sql);
        return stored.query<Row>(sql, values);
      },
    };
    const progress = await getImportBatch(db, "imb_rejected", "acc_1", { limit: 0 });
    expect(progress).not.toBeNull();
    expect(progress).not.toHaveProperty("unpriced_count");
    expect(statements.some((sql) => sql.includes("unpriced_row"))).toBe(false);
    await getImportBatch(db, "imb_rejected", "acc_1", { limit: 1 });
    expect(statements.some((sql) => sql.includes("unpriced_row"))).toBe(true);
  });

  it("keeps production census on validated rows and gates it after pending units", () => {
    const queries = readFileSync(new URL("./queries.ts", import.meta.url), "utf8");
    const runtime = readFileSync(new URL("../api/runtime.ts", import.meta.url), "utf8");
    expect(queries).toContain("acceptedRows.slice(ordinal, ordinal + IMPORT_COMMIT_CENSUS_PAGE_SIZE)");
    expect(queries).not.toContain("verifyAcceptedRows");
    expect(runtime).toContain("state NOT IN ('completed', 'failed', 'skipped')");
    expect(runtime).toContain("if (pending > 0)");
    expect(runtime.indexOf("const pendingResult")).toBeLessThan(
      runtime.indexOf("const census = await censusImportCommitParent"),
    );
  });
});
