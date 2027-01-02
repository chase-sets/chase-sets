import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type { InventoryApiEnv } from "../../../api";
import { inventoryImportBatchRoutes } from "./route";
import { prepareInventoryImportSnapshot } from "./safe-snapshot";
import type { InventoryImportBatchServices, InventoryImportBatchJob } from "./runtime";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { hasInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";

describe("inventory import batch routes", () => {
  const authority: EventStoreContext = {
    tenantId: "tnt_synthetic",
    audit: {
      performedByUserId: "usr_synthetic",
      forAccountId: "acc_synthetic",
    },
  };
  function privateApp(services: Partial<InventoryImportBatchServices>, context = authority) {
    const app = new Hono<InventoryApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: context.audit.forAccountId, permissions: ["inventory.manage"] });
      c.set("context", context);
      await next();
    });
    app.route("/", inventoryImportBatchRoutes(services as InventoryImportBatchServices));
    return app;
  }

  it.each(["Import commit is already running.", "Import batch has no accepted rows waiting to commit."])(
    "retains the validation_failed envelope for commit refusal: %s",
    async (message) => {
      const enqueueCommitBatchJob = vi.fn<InventoryImportBatchServices["enqueueCommitBatchJob"]>(async () => {
        throw new InventoryDomainError(message);
      });
      const response = await privateApp({ enqueueCommitBatchJob }).request("/imb_synthetic/commit", {
        method: "POST",
        headers: { "Inventory-Mutation-Attempt": "7d3d2c8f-963e-4e4b-b6d9-9c5092403b07" },
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: "validation_failed", message } });
    },
  );

  it.each(["account", "user", "tenant"])(
    "issue-7169-c3-upload-recovery: %s mismatch hides both job and SSE",
    async (kind) => {
      const context = { ...authority, audit: { ...authority.audit } };
      if (kind === "account") context.audit.forAccountId = "acc_other";
      if (kind === "user") context.audit.performedByUserId = "usr_other";
      if (kind === "tenant") context.tenantId = "tnt_other";
      const job = {
        payload: { accountId: authority.audit.forAccountId },
        eventContext: authority,
      } as InventoryImportBatchJob;
      const listImportBatchJobEvents = vi.fn();
      const app = privateApp({ getImportBatchJob: async () => job, listImportBatchJobEvents }, context);
      expect((await app.request("/jobs/job_synthetic")).status).toBe(404);
      expect((await app.request("/jobs/job_synthetic/events")).status).toBe(404);
      expect(listImportBatchJobEvents).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["100,PSA,000123,1\n101,PSA,000123,1", "Rows 2 and 3 have the same grader and certificate number."],
    ["100,PSA,000123,1\n100,PSA,000124,1", "Rows 2 and 3 share an eBay listing."],
    ["100,PSA,000123,2", "Row 2 has one certificate but more than one copy."],
    ["1.978E+11,,,2", "Download the report again and import it without opening it in Excel."],
  ])("returns actionable eBay row numbers without echoing source data: %s", async (rows, message) => {
    const app = privateApp({
      async enqueueCreateBatchJob(params) {
        prepareInventoryImportSnapshot(params);
        throw new Error("unexpected acceptance");
      },
    });
    const response = await app.request("/", {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": "a7b08aac-e3b5-45d6-93c2-13a9139e92b6" },
      body: JSON.stringify({
        sourceKey: "ebay-csv",
        csvText: "Item ID,Grader,Cert Number,Available quantity\n" + rows,
      }),
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({
      error: {
        code: "ebay_import_conflict",
        total: 1,
        conflicts: [expect.any(Object)],
        message: expect.stringContaining(message),
      },
    });
    expect(JSON.stringify(body)).not.toContain("000123");
  });

  it("returns the first twenty conflicts together and counts the rest without disclosing certificate numbers", async () => {
    const app = privateApp({
      async enqueueCreateBatchJob(params) {
        prepareInventoryImportSnapshot(params);
        throw new Error("unexpected acceptance");
      },
    });
    const csvText = [
      "Item number,Grader,Cert Number,Available quantity",
      ...Array.from({ length: 24 }, (_, i) => `${i + 1},TAG,#00123456,1`),
    ].join("\n");
    const response = await app.request("/", {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": "a7b08aac-e3b5-45d6-93c2-13a9139e92b6" },
      body: JSON.stringify({ sourceKey: "ebay-csv", csvText }),
    });
    expect(response.status).toBe(400);
    const { error } = await response.json();
    expect(error.total).toBe(23);
    expect(error.conflicts).toHaveLength(20);
    expect(error.message.split("\n")).toHaveLength(21);
    expect(error.message).toContain("Rows 2 and 22");
    expect(error.message).toContain("Additional conflicts not shown: 3.");
    expect(JSON.stringify(error)).not.toContain("00123456");
  });

  it.each([
    ["Title,Quantity\nPikachu,1\nMew,1,$1,200", "Row 3 doesn't have the same number of columns as the first row."],
    ["\nTitle,Quantity\n\nPikachu", "Row 4 doesn't have the same number of columns as the first row."],
    ["Title,Title\nPikachu,1", "The column names in row 1 need fixing."],
    ["Title,\nPikachu,1", "The column names in row 1 need fixing."],
    ['Title,Quantity\nPikachu 5" tin,1', "The quotes in row 2 don't match up."],
    ['Title,Quantity\nPikachu,1\n"Mew,1', "The quotes in row 3 don't match up."],
    ["Title,Quantity\n\uFFFD,1", "Save it again as CSV UTF-8"],
    ["Title,Quantity\n", "There are no items in this file."],
    ["", "There are no items in this file."],
  ])("says what is wrong with a file it could not read, and where: %j", async (csvText, message) => {
    const app = privateApp({
      async enqueueCreateBatchJob(params) {
        prepareInventoryImportSnapshot(params);
        throw new Error("unexpected acceptance");
      },
    });
    const response = await app.request("/", {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": "a7b08aac-e3b5-45d6-93c2-13a9139e92b6" },
      body: JSON.stringify({ sourceKey: "native-csv", csvText }),
    });
    expect(response.status).toBe(400);
    const { error } = await response.json();
    expect(error).toEqual({ code: "validation_failed", message: expect.stringContaining(message) });
    expect(error.message).not.toMatch(/Pikachu|Mew/);
  });

  it.each(['Title,Quantity\n"Mew,1', ""])(
    "answers for the rows it was sent, not the text beside them: %j",
    async (csvText) => {
      const app = privateApp({
        async enqueueCreateBatchJob() {
          throw new InventoryDomainError("Import source snapshot is invalid.");
        },
      });
      const response = await app.request("/", {
        method: "POST",
        headers: { "Inventory-Mutation-Attempt": "a7b08aac-e3b5-45d6-93c2-13a9139e92b6" },
        body: JSON.stringify({ sourceKey: "native-csv", csvText, parsedRows: [] }),
      });
      expect(response.status).toBe(400);
      const { error } = await response.json();
      expect(error.message).toContain("We couldn't read this import.");
    },
  );

  it("rejects malformed UTF-8 before calling the create owner", async () => {
    const enqueueCreateBatchJob = vi.fn();
    const form = new FormData();
    form.set("file", new File([new Uint8Array([0xc3, 0x28])], "private-synthetic.csv"));
    const response = await privateApp({ enqueueCreateBatchJob }).request("/", {
      method: "POST",
      body: form,
      headers: { "Inventory-Mutation-Attempt": "a7b08aac-e3b5-45d6-93c2-13a9139e92b6" },
    });
    expect(response.status).toBe(400);
    const answer = await response.text();
    expect(answer).toContain("Save it again as CSV UTF-8");
    expect(answer).not.toContain("private-synthetic");
    expect(enqueueCreateBatchJob).not.toHaveBeenCalled();
  });

  it("forwards a bounded row page and refuses invalid pages", async () => {
    const getBatch = vi.fn(async () => ({ batch_id: "imb_synthetic", rows: [] }));
    const app = privateApp({ getBatch } as unknown as Partial<InventoryImportBatchServices>);
    expect((await app.request("/imb_synthetic?limit=100&offset=10000")).status).toBe(200);
    expect(getBatch).toHaveBeenCalledWith("imb_synthetic", "acc_synthetic", { limit: 100, offset: 10000 });
    expect((await app.request("/imb_synthetic?limit=101")).status).toBe(400);
    expect((await app.request("/imb_synthetic?offset=NaN")).status).toBe(400);
  });

  it("requires and forwards the caller attempt for commit acceptance", async () => {
    const enqueueCommitBatchJob = vi.fn(
      async (_params, context) =>
        ({
          jobId: "job_commit",
          jobKind: "commit",
          payload: { accountId: "acc_synthetic", batchId: "imb_synthetic" },
          progress: { phase: "queued", completed: 0, total: 0, currentRowId: null, message: null },
          eventContext: context,
          status: "queued",
        }) as unknown as InventoryImportBatchJob,
    );
    const app = privateApp({ enqueueCommitBatchJob });
    expect((await app.request("/imb_synthetic/commit", { method: "POST" })).status).toBe(400);
    const response = await app.request("/imb_synthetic/commit", {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": "d4f4f6bc-6e5f-4f8f-9cc1-6c5f2e4a4f3a" },
    });
    expect(response.status).toBe(202);
    expect(enqueueCommitBatchJob).toHaveBeenCalledWith(
      { accountId: "acc_synthetic", batchId: "imb_synthetic" },
      expect.objectContaining({ tenantId: "tnt_synthetic" }),
    );
  });
  it("downloads the account native CSV template as an attachment", async () => {
    const getNativeCsvTemplate = vi.fn(async () => "catalogItemId,storageLocationId\ncat_example,loc_1");
    const getNativeCsvExport = vi.fn();
    const app = new Hono<InventoryApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        accountId: "acc_1",
        permissions: ["inventory.view"],
      });
      c.set("context", {} as EventStoreContext);
      await next();
    });
    app.route(
      "/",
      inventoryImportBatchRoutes({
        getNativeCsvTemplate,
        getNativeCsvExport,
      } as unknown as InventoryImportBatchServices),
    );

    const response = await app.request("/templates/native-csv");

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/csv");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="chase-sets-native-inventory-template.csv"',
    );
    expect(await response.text()).toContain("loc_1");
    expect(getNativeCsvTemplate).toHaveBeenCalledWith({ accountId: "acc_1" });
  });

  it("downloads the account current inventory native CSV export as an attachment", async () => {
    const getNativeCsvExport = vi.fn(async () => "catalogItemId,storageLocationId,totalQuantity\ncat_1,loc_1,4");
    const app = new Hono<InventoryApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        accountId: "acc_1",
        permissions: ["inventory.view"],
      });
      c.set("context", {} as EventStoreContext);
      await next();
    });
    app.route(
      "/",
      inventoryImportBatchRoutes({
        getNativeCsvExport,
      } as unknown as InventoryImportBatchServices),
    );

    const response = await app.request("/exports/native-csv");

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/csv");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="chase-sets-native-inventory-export.csv"',
    );
    expect(await response.text()).toContain("cat_1");
    expect(getNativeCsvExport).toHaveBeenCalledWith({ accountId: "acc_1" });
  });

  it("resolves a review row through the authenticated account", async () => {
    const resolveRow = vi.fn(async () => ({ batch_id: "imb_1", rows: [] }));
    const app = new Hono<InventoryApiEnv>();
    const context = {} as EventStoreContext;
    app.use("*", async (c, next) => {
      c.set("actor", {
        accountId: "acc_1",
        permissions: ["inventory.manage"],
      });
      c.set("context", context);
      await next();
    });
    app.route(
      "/",
      inventoryImportBatchRoutes({
        resolveRow,
      } as unknown as InventoryImportBatchServices),
    );

    const response = await app.request("/imb_1/rows/imr_1/resolve", {
      method: "POST",
      body: JSON.stringify({
        catalogItemId: " cat_active ",
        selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
        storageLocationId: "loc_active",
        expectedRowVersion: "2026-11-01T08:00:00.123456Z",
        expectedRowFingerprint: "native-csv|1",
      }),
      headers: {
        "content-type": "application/json",
        "Inventory-Mutation-Attempt": "7d3d2c8f-963e-4e4b-b6d9-9c5092403b07",
      },
    });

    expect(response.status).toBe(200);
    expect(resolveRow).toHaveBeenCalledWith(
      {
        accountId: "acc_1",
        batchId: "imb_1",
        rowId: "imr_1",
        catalogItemId: "cat_active",
        selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
        storageLocationId: "loc_active",
        expectedRowVersion: "2026-11-01T08:00:00.123456Z",
        expectedRowFingerprint: "native-csv|1",
      },
      expect.objectContaining(context),
    );
    expect(hasInventoryMutationAttempt((resolveRow.mock.calls[0] as unknown as [unknown, EventStoreContext])[1])).toBe(
      true,
    );
  });

  const upload = (services: Partial<InventoryImportBatchServices>, body: unknown) =>
    privateApp(services).request("/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Inventory-Mutation-Attempt": "7d3d2c8f-963e-4e4b-b6d9-9c5092403b07",
      },
      body: JSON.stringify(body),
    });
  const databaseFaults = [
    ["a statement that took too long", async () => Object.assign(new Error("canceling statement"), { code: "57014" })],
    ["a lock that took too long", async () => Object.assign(new Error("canceling statement"), { code: "55P03" })],
    ["a lost connection", async () => new Error("Connection terminated unexpectedly")],
    ["a save without an answer", lostCommitAnswer],
  ] as const;

  it.each(databaseFaults)("does not call a file unreadable after %s", async (_, fault) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing = vi.fn().mockRejectedValue(await fault());
      const headers = { "Inventory-Mutation-Attempt": "7d3d2c8f-963e-4e4b-b6d9-9c5092403b07" };
      expect((await upload({ enqueueCreateBatchJob: failing }, { csvText: "sku\n1" })).status).toBe(500);
      const commit = privateApp({ enqueueCommitBatchJob: failing });
      expect((await commit.request("/imb_synthetic/commit", { method: "POST", headers })).status).toBe(500);
      expect(failing).toHaveBeenCalledTimes(2);
    } finally {
      logged.mockRestore();
    }
  });

  it("still refuses a source it doesn't know before anything is stored", async () => {
    const enqueueCreateBatchJob = vi.fn();
    const response = await upload({ enqueueCreateBatchJob }, { csvText: "sku\n1", sourceKey: "unknown" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "validation_failed" } });
    expect(enqueueCreateBatchJob).not.toHaveBeenCalled();
  });
});
