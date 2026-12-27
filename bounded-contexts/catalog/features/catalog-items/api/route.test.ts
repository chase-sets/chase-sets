import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { catalogItemRoutes } from "./route";
import {
  CatalogItemPublicationError,
  CatalogItemPublicationPreconditionError,
  type CatalogItemServices,
} from "./runtime";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import type { CatalogAuthoringBulkJobServices } from "../../../support/authoring-support/bulk-authoring-jobs";
import type { BulkSelection } from "../../../support/runtime-support/bulk-lifecycle";
import type { CatalogItemListParams } from "../read-model/queries";
import { createBulkRemoveDraftsHarness } from "./bulk-remove-drafts-test-harness";

const context: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_test" as never,
  },
};

function buildApp(
  services: CatalogItemServices,
  authoringBulkJobs: CatalogAuthoringBulkJobServices = createJobServices(),
) {
  const app = new Hono<CatalogAuthoringEnv>();
  app.use("*", async (c, next) => {
    c.set("context", context);
    await next();
  });
  app.route("/items", catalogItemRoutes(services, authoringBulkJobs));
  return app;
}

function createJobServices(overrides: Partial<CatalogAuthoringBulkJobServices> = {}): CatalogAuthoringBulkJobServices {
  return {
    enqueue: async (input) => ({
      jobId: "job_test",
      kind: input.kind,
      action: input.action,
      status: "queued",
      progress: { phase: "queued", completed: 0, total: 1, currentName: null, status: "queued" },
      result: null,
      errorMessage: null,
      createdAt: "2026-05-28T00:00:00.000Z",
      startedAt: null,
      completedAt: null,
      updatedAt: "2026-05-28T00:00:00.000Z",
    }),
    get: async () => null,
    listActive: async () => [],
    listEvents: async () => [],
    waitForEvents: async () => undefined,
    pruneRetention: async () => 0,
    processNext: async () => false,
    getWorkUnitSummary: async () => ({
      workflowName: "catalog.authoring-bulk",
      jobId: null,
      total: 0,
      queued: 0,
      running: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      activeClaims: 0,
      expiredClaims: 0,
    }),
    ...overrides,
  };
}

function createServices(overrides: Partial<CatalogItemServices> = {}): CatalogItemServices {
  return {
    commandHandler: async () => {
      throw new Error("command handler not expected");
    },
    detachPromotionTargetReferences: async () => ({ itemId: "cat_test", detached: [], unlinked: [] }),
    listCatalogItems: async () => ({ items: [], total: 0 }),
    getCatalogItemDetail: async () => null as never,
    getCatalogItemByGtin: async () => null,
    previewBulkPublish: async () => ({
      mode: "ids",
      item_ids: [],
      total: 0,
      ready_count: 0,
      blocked_count: 0,
      candidates: [],
    }),
    publishBulk: async () => ({
      item_ids: [],
      total: 0,
      published_count: 0,
      failed_count: 0,
      skipped_count: 0,
      candidates: [],
    }),
    previewBulkEdit: async () => ({
      mode: "ids",
      action: "assignCategory",
      item_ids: [],
      total: 0,
      ready_count: 0,
      blocked_count: 0,
      candidates: [],
    }),
    editBulk: async () => ({
      action: "assignCategory",
      item_ids: [],
      total: 0,
      succeeded_count: 0,
      skipped_count: 0,
      failed_count: 0,
      candidates: [],
    }),
    previewBulkRemoveDrafts: async () => ({
      mode: "ids",
      item_ids: [],
      total: 0,
      ready_count: 0,
      blocked_count: 0,
      candidates: [],
    }),
    removeDraftsBulk: async () => ({
      item_ids: [],
      total: 0,
      succeeded_count: 0,
      skipped_count: 0,
      failed_count: 0,
      candidates: [],
    }),
    processDisplayIdentityRecomputeBatch: async () => ({
      selected: 0,
      processed: 0,
      changed: 0,
      unchanged: 0,
      missing: 0,
      postponed: 0,
      failed: 0,
      newFailures: 0,
    }),
    getDisplayIdentityRecomputeHealth: async () => ({
      pending: 0,
      running: 0,
      completed: 0,
      pendingWithError: 0,
      oldestPendingAt: null,
      lastCompletedAt: null,
      latestFailureMessage: null,
    }),
    purgeCompletedDisplayIdentityRecomputeWork: async () => 0,
    bulkLifecycle: {
      preview: async () => ({
        mode: "ids",
        action: "archive",
        ids: [],
        total: 0,
        ready_count: 0,
        blocked_count: 0,
        candidates: [],
      }),
      resolveSelection: async (selection) => ({
        mode: "ids",
        ids: selection.mode === "ids" ? selection.ids : ["cat_1"],
      }),
      execute: async () => ({
        action: "archive",
        ids: [],
        total: 0,
        succeeded_count: 0,
        skipped_count: 0,
        failed_count: 0,
        candidates: [],
      }),
    },
    projectors: [],
    ...overrides,
  };
}

describe("catalog item routes", () => {
  it("passes source filters into the Catalog Item list query", async () => {
    const listCatalogItems = vi.fn(async () => ({ items: [], total: 0 }));
    const app = buildApp(createServices({ listCatalogItems }));

    const response = await app.fetch(
      new Request("http://catalog.test/items?status=draft&source=tcgplayer&language=en"),
    );

    expect(response.status).toBe(200);
    expect(listCatalogItems).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "draft",
        source: "tcgplayer",
        language: "en",
      }),
    );
  });

  it("renders an empty filtered list for an unknown source provider deep-link without erroring", async () => {
    const listCatalogItems = vi.fn(async () => ({ items: [], total: 0 }));
    const app = buildApp(createServices({ listCatalogItems }));

    const response = await app.fetch(new Request("http://catalog.test/items?source=not-a-real-provider"));

    expect(response.status).toBe(200);
    expect(listCatalogItems).toHaveBeenCalledWith(expect.objectContaining({ source: "not-a-real-provider" }));
    const body = (await response.json()) as { items: unknown[]; total: number; count: number };
    expect(body).toEqual({ items: [], total: 0, count: 0 });
  });

  it("passes workflow filters into the Catalog Item list query", async () => {
    const listCatalogItems = vi.fn(async () => ({ items: [], total: 0 }));
    const app = buildApp(createServices({ listCatalogItems }));

    const response = await app.fetch(
      new Request(
        "http://catalog.test/items?blueprintId=bp_1&tag=foil&blueprintState=assigned&hasImages=true&hasSourceReferences=false&missingRequiredFields=true",
      ),
    );

    expect(response.status).toBe(200);
    expect(listCatalogItems).toHaveBeenCalledWith(
      expect.objectContaining({
        blueprintId: "bp_1",
        tag: "foil",
        blueprintState: "assigned",
        hasImages: "true",
        hasSourceReferences: "false",
        missingRequiredFields: "true",
      }),
    );
  });

  it("previews filter-wide bulk publish against the requested filtered scope", async () => {
    const previewBulkPublish = vi.fn(async () => ({
      mode: "filter" as const,
      item_ids: ["cat_1"],
      total: 1,
      ready_count: 1,
      blocked_count: 0,
      candidates: [],
    }));
    const app = buildApp(createServices({ previewBulkPublish }));

    const response = await app.fetch(
      new Request("http://catalog.test/items/bulk-publish/preview", {
        method: "POST",
        body: JSON.stringify({
          selection: {
            mode: "filter",
            query: {
              status: "active",
              source: "tcgplayer",
              blueprintState: "assigned",
              hasImages: "true",
              hasSourceReferences: "true",
              missingRequiredFields: "false",
            },
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(previewBulkPublish).toHaveBeenCalledWith({
      mode: "filter",
      query: {
        search: undefined,
        status: "active",
        blueprintId: undefined,
        tag: undefined,
        language: undefined,
        source: "tcgplayer",
        blueprintState: "assigned",
        hasImages: "true",
        hasSourceReferences: "true",
        missingRequiredFields: "false",
      },
    });
  });

  it("confirms bulk publish against explicit previewed IDs", async () => {
    const enqueue = vi.fn(createJobServices().enqueue);
    const app = buildApp(createServices(), createJobServices({ enqueue }));

    const response = await app.fetch(
      new Request("http://catalog.test/items/bulk-publish/confirm", {
        method: "POST",
        body: JSON.stringify({ itemIds: ["cat_1", "cat_2"] }),
      }),
    );

    expect(response.status).toBe(202);
    expect(enqueue).toHaveBeenCalledWith({
      kind: "catalog.authoring.items.publish",
      action: "publish",
      itemIds: ["cat_1", "cat_2"],
      context,
    });
  });

  it("returns a bounded typed publication readiness error and preserves expectedVersion", async () => {
    const commandHandler = vi.fn(async () => {
      throw new CatalogItemPublicationError("outdated");
    });
    const app = buildApp(createServices({ commandHandler }));

    const response = await app.fetch(
      new Request("http://catalog.test/items/cat_1/publish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ blueprintIsActive: true, requiredFieldIds: ["fld_fake"], expectedVersion: 7 }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "display-identity-outdated",
        message: "Display identity is outdated. Recheck and retry publication.",
        readiness: "outdated",
        missingTokens: [],
      },
    });
    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedVersion: 7,
        command: { type: "PublishCatalogItem" },
      }),
    );
  });

  it("returns the server-owned publication precondition refusal", async () => {
    const commandHandler = vi.fn(async () => {
      throw new CatalogItemPublicationPreconditionError("Missing required field values: fld_name, fld_set.", [
        "fld_name",
        "fld_set",
      ]);
    });
    const app = buildApp(createServices({ commandHandler }));

    const response = await app.fetch(
      new Request("http://catalog.test/items/cat_1/publish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ blueprintIsActive: true, requiredFieldIds: ["fld_fake"] }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "publication-precondition",
        reason_code: "publication-precondition",
        message: "Missing required field values: fld_name, fld_set.",
        missingFieldIds: ["fld_name", "fld_set"],
      },
    });
    expect(commandHandler).toHaveBeenCalledWith(expect.objectContaining({ command: { type: "PublishCatalogItem" } }));
  });

  it("previews lifecycle actions against the filtered item scope", async () => {
    const preview = vi.fn(async () => ({
      mode: "filter" as const,
      action: "archive",
      ids: ["cat_1"],
      total: 1,
      ready_count: 1,
      blocked_count: 0,
      candidates: [],
    }));
    const app = buildApp(
      createServices({
        bulkLifecycle: {
          preview,
          resolveSelection: vi.fn(),
          execute: async () => ({
            action: "archive",
            ids: [],
            total: 0,
            succeeded_count: 0,
            skipped_count: 0,
            failed_count: 0,
            candidates: [],
          }),
        },
      }),
    );

    const response = await app.fetch(
      new Request("http://catalog.test/items/bulk-lifecycle/preview", {
        method: "POST",
        body: JSON.stringify({
          action: "archive",
          selection: {
            mode: "filter",
            query: {
              status: "active",
              blueprintId: "bp_1",
              tag: "foil",
              language: "en",
              source: "tcgdex",
              blueprintState: "assigned",
              hasImages: "true",
              hasSourceReferences: "true",
              missingRequiredFields: "false",
            },
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(preview).toHaveBeenCalledWith(
      {
        mode: "filter",
        query: {
          search: undefined,
          status: "active",
          blueprintId: "bp_1",
          tag: "foil",
          language: "en",
          source: "tcgdex",
          blueprintState: "assigned",
          hasImages: "true",
          hasSourceReferences: "true",
          missingRequiredFields: "false",
        },
      },
      "archive",
    );
  });

  it("previews shared bulk edits against the filtered item scope", async () => {
    const previewBulkEdit = vi.fn(async () => ({
      mode: "filter" as const,
      action: "assignCategory" as const,
      item_ids: ["cat_1"],
      total: 1,
      ready_count: 1,
      blocked_count: 0,
      candidates: [],
    }));
    const app = buildApp(createServices({ previewBulkEdit }));

    const response = await app.fetch(
      new Request("http://catalog.test/items/bulk-edit/preview", {
        method: "POST",
        body: JSON.stringify({
          operation: { action: "assignCategory", categoryId: "cat_pokemon" },
          selection: {
            mode: "filter",
            query: {
              status: "active",
              blueprintId: "bp_1",
              tag: "foil",
              language: "en",
              source: "tcgdex",
              hasSourceReferences: "true",
            },
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(previewBulkEdit).toHaveBeenCalledWith(
      {
        mode: "filter",
        query: {
          search: undefined,
          status: "active",
          blueprintId: "bp_1",
          tag: "foil",
          language: "en",
          source: "tcgdex",
          blueprintState: undefined,
          hasImages: undefined,
          hasSourceReferences: "true",
          missingRequiredFields: undefined,
        },
      },
      { action: "assignCategory", categoryId: "cat_pokemon" },
    );
  });

  it("confirms shared bulk tag edits against selected item IDs", async () => {
    const enqueue = vi.fn(createJobServices().enqueue);
    const app = buildApp(createServices(), createJobServices({ enqueue }));

    const response = await app.fetch(
      new Request("http://catalog.test/items/bulk-edit/confirm", {
        method: "POST",
        body: JSON.stringify({
          operation: { action: "mergeTags", tags: ["featured", "foil"] },
          selection: { mode: "ids", ids: ["cat_1", "cat_2"] },
        }),
      }),
    );

    expect(response.status).toBe(202);
    expect(enqueue).toHaveBeenCalledWith({
      kind: "catalog.authoring.items.edit",
      action: "mergeTags",
      selection: { mode: "ids", ids: ["cat_1", "cat_2"] },
      operation: { action: "mergeTags", tags: ["featured", "foil"] },
      context,
    });
  });

  it("previews and confirms bulk draft removal with the normalized selection", async () => {
    const previewBulkRemoveDrafts = vi.fn(async (selection: BulkSelection<CatalogItemListParams>) => ({
      mode: selection.mode,
      item_ids: ["cat_1", "cat_2"],
      total: 2,
      ready_count: 1,
      blocked_count: 1,
      candidates: [
        { catalog_item_id: "cat_1", title: "Draft", status: "draft", outcome: "ready" as const, reason: null },
        {
          catalog_item_id: "cat_2",
          title: "Active",
          status: "active",
          outcome: "blocked" as const,
          reason: "Only draft items can be removed.",
        },
      ],
    }));
    const enqueue = vi.fn(createJobServices().enqueue);
    const app = buildApp(createServices({ previewBulkRemoveDrafts }), createJobServices({ enqueue }));
    const selection = { mode: "ids" as const, ids: ["cat_1", "cat_2", "cat_1"] };

    const previewResponse = await app.fetch(
      new Request("http://catalog.test/items/bulk-remove-drafts/preview", {
        method: "POST",
        body: JSON.stringify({ selection }),
      }),
    );
    expect(previewResponse.status).toBe(200);

    const confirmResponse = await app.fetch(
      new Request("http://catalog.test/items/bulk-remove-drafts/confirm", {
        method: "POST",
        body: JSON.stringify({ selection }),
      }),
    );
    expect(confirmResponse.status).toBe(202);
    expect(enqueue).toHaveBeenCalledWith({
      kind: "catalog.authoring.items.remove-drafts",
      action: "remove-drafts",
      itemIds: ["cat_1", "cat_2"],
      context,
    });
  });

  it("T1: normalizes filter preview without browser pagination and passes through its body", async () => {
    const result = {
      mode: "filter" as const,
      item_ids: ["d1"],
      total: 1,
      ready_count: 1,
      blocked_count: 0,
      candidates: [],
    };
    const previewBulkRemoveDrafts = vi.fn().mockResolvedValue(result);
    const app = buildApp(createServices({ previewBulkRemoveDrafts }));
    const response = await app.fetch(
      new Request("http://catalog.test/items/bulk-remove-drafts/preview", {
        method: "POST",
        body: JSON.stringify({
          selection: {
            mode: "filter",
            query: { search: "  match  ", language: "en", status: "draft", source: "", page: 3, pageSize: 50 },
          },
        }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(previewBulkRemoveDrafts).toHaveBeenCalledWith({
      mode: "filter",
      query: {
        search: "match",
        status: "draft",
        language: "en",
        source: undefined,
        blueprintId: undefined,
        tag: undefined,
        blueprintState: undefined,
        hasImages: undefined,
        hasSourceReferences: undefined,
        missingRequiredFields: undefined,
      },
    });
  });

  it.each([
    { mode: "ids", ids: ["d1", "d2"] },
    { mode: "filter", query: { language: "en" } },
  ])("T2: confirm re-resolves $mode selection instead of trusting preview set A", async (selection) => {
    const previewBulkRemoveDrafts = vi
      .fn()
      .mockResolvedValueOnce({ item_ids: ["d1"] })
      .mockResolvedValueOnce({ item_ids: ["d2", "d3"] });
    const enqueue = vi.fn(createJobServices().enqueue);
    const app = buildApp(createServices({ previewBulkRemoveDrafts }), createJobServices({ enqueue }));
    const request = (phase: string) =>
      new Request(`http://catalog.test/items/bulk-remove-drafts/${phase}`, {
        method: "POST",
        body: JSON.stringify({ selection }),
      });
    expect((await app.fetch(request("preview"))).status).toBe(200);
    const response = await app.fetch(request("confirm"));
    expect(response.status).toBe(202);
    expect(previewBulkRemoveDrafts).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ itemIds: ["d2", "d3"], context, kind: "catalog.authoring.items.remove-drafts" }),
    );
    expect(await response.json()).toEqual(await enqueue.mock.results[0]!.value);
  });

  it("T3: route enqueue preserves aggregate authority after stale-draft publication", async () => {
    const h = createBulkRemoveDraftsHarness([{ id: "d1" }, { id: "d2" }]);
    await h.seed();
    const enqueue = vi.fn(createJobServices().enqueue);
    const app = buildApp(h.services, createJobServices({ enqueue }));
    const request = (phase: string) =>
      new Request(`http://catalog.test/items/bulk-remove-drafts/${phase}`, {
        method: "POST",
        body: JSON.stringify({ selection: { mode: "ids", ids: ["d2", "d1"] } }),
      });
    expect((await (await app.fetch(request("preview"))).json()).ready_count).toBe(2);
    await h.publish("d2");
    expect((await app.fetch(request("confirm"))).status).toBe(202);
    const input = enqueue.mock.calls[0]![0];
    expect(input.itemIds).toEqual(["d2", "d1"]);
    const result = await h.services.removeDraftsBulk(input.itemIds!, input.context);
    expect(result).toMatchObject({ succeeded_count: 1, failed_count: 1 });
    expect(result.candidates[0]).toMatchObject({ catalog_item_id: "d2", reason: "Only draft items can be removed." });
    expect(h.removalEvents("d2")).toHaveLength(0);
    expect(h.removalEvents("d1")).toHaveLength(1);
  });

  describe("releasing references", () => {
    const reference = { level: "item" as const, providerKey: "tcgplayer", externalKey: "product:45117" };
    const release = (detach: CatalogItemServices["detachPromotionTargetReferences"], body: unknown) => {
      const app = buildApp(createServices({ detachPromotionTargetReferences: detach }));
      app.onError(errorHandler);
      return app.fetch(
        new Request("http://catalog.test/items/cat_1/detach-promotion-target-references", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    };

    it("releases the references sent", async () => {
      const result = { itemId: "cat_1", detached: [reference], unlinked: [reference] };
      const detach = vi.fn(async () => result);

      const response = await release(detach, { references: [reference] });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(result);
      expect(detach).toHaveBeenCalledWith({ itemId: "cat_1", references: [reference], context });
    });

    it.each([
      ["promotion-target-detach-item-not-found", "This Catalog Item does not exist, so nothing was released."],
      [
        "promotion-target-detach-bound-elsewhere",
        "Imports count this reference as another Catalog Item's, so nothing was released. Use Unlink to take it off this item.",
      ],
      [
        "promotion-target-detach-execution-incomplete",
        "An import started writing this Catalog Item and did not finish, so nothing was released. Run that import again, then try again.",
      ],
    ])("answers %s as a refusal an operator can read", async (code, message) => {
      const refuse = async () => {
        throw new Error(code);
      };

      const response = await release(refuse, { references: [reference] });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: { message } });
    });

    it.each([
      ["no list", {}],
      ["too many", { references: Array.from({ length: 51 }, () => reference) }],
      ["an unknown level", { references: [{ ...reference, level: "set" }] }],
      ["a member", { references: [{ level: "member", observationId: "obs_1" }] }],
      ["no key", { references: [{ ...reference, externalKey: "" }] }],
    ])("refuses %s without asking for a release", async (_, body) => {
      const detach = vi.fn(async () => ({ itemId: "cat_1", detached: [], unlinked: [] }));

      expect((await release(detach, body)).status).toBe(400);
      expect(detach).not.toHaveBeenCalled();
    });

    it("does not present an unexpected failure as a refusal", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const fail = async () => {
        throw new Error("promotion-target-detach-incomplete-append");
      };

      expect((await release(fail, { references: [reference] })).status).toBe(500);
      log.mockRestore();
    });
  });

  it("removes a draft Catalog Item", async () => {
    const commandHandler = vi.fn(async () => ({
      version: 2,
      state: { status: "removed" },
    }));
    const app = buildApp(createServices({ commandHandler } as unknown as Partial<CatalogItemServices>));

    const response = await app.fetch(new Request("http://catalog.test/items/cat_1", { method: "DELETE" }));

    expect(response.status).toBe(200);
    expect(commandHandler).toHaveBeenCalledWith({
      streamId: "catalog.item-cat_1",
      command: { type: "RemoveDraftCatalogItem" },
      context,
    });
    await expect(response.json()).resolves.toMatchObject({ id: "cat_1", status: "removed" });
  });
});
