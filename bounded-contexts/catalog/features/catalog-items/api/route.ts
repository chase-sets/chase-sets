import { t } from "../ui/localization/translator";
import { Hono } from "hono";
import { parseTypedIdArrayBoundary, parseTypedIdBoundary } from "@chase-sets/http/typed-id";
import {
  CatalogItemPublicationError,
  CatalogItemPublicationPreconditionError,
  type BulkEditCatalogItemOperation,
  type BulkPublishSelection,
  type CatalogItemServices,
} from "./runtime";
import type { ExpectedStreamVersion } from "@chase-sets/event-core/storage";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { parseTextListBoundary } from "../../../support/authoring-support/authored-input-boundary";
import { commandSnapshotResponse } from "../../../support/authoring-support/api-command-response";
import type { CatalogAuthoringBulkJobServices } from "../../../support/authoring-support/bulk-authoring-jobs";
import { CatalogDomainError, type LocalizedTextMap } from "../../../support/runtime-support/common";
import type { CatalogItemImageFallback } from "../domain/domain";
import {
  normalizeBulkSelection,
  toOptionalString as optionalStringFromBulk,
} from "../../../support/runtime-support/bulk-lifecycle";
import { promotionTargetKeySchema } from "../../source-observations/api/promotion/promotion-target-identity";

/** What an operator reads when references cannot be released, by the code the promotion boundary throws. */
const DETACH_REFUSALS: ReadonlyMap<string, string> = new Map([
  ["promotion-target-detach-item-not-found", "This Catalog Item does not exist, so nothing was released."],
  [
    "promotion-target-detach-bound-elsewhere",
    "Imports count this reference as another Catalog Item's, so nothing was released. Use Unlink to take it off this item.",
  ],
  [
    "promotion-target-detach-execution-incomplete",
    "An import started writing this Catalog Item and did not finish, so nothing was released. Run that import again, then try again.",
  ],
]);

export function catalogItemRoutes(services: CatalogItemServices, authoringBulkJobs: CatalogAuthoringBulkJobServices) {
  const app = new Hono<CatalogAuthoringEnv>();

  app.post("/", async (c) => {
    const body = await c.req.json();
    const context = c.get("context");
    const itemId = parseTypedIdBoundary(body.itemId, "cat", "itemId");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "CreateCatalogItem",
        itemId,
        languageCode: body.languageCode,
        title: toLocalizedTextMap(body.title, "title"),
        subtitle: body.subtitle ? toLocalizedTextMap(body.subtitle, "subtitle") : null,
        description: toLocalizedTextMap(body.description, "description"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result), 201);
  });

  app.post("/bulk-publish/preview", async (c) => {
    const body = await c.req.json();
    const result = await services.previewBulkPublish(toBulkPublishSelection(body.selection));
    return c.json(result);
  });

  app.post("/bulk-publish/confirm", async (c) => {
    const body = await c.req.json();
    const result = await authoringBulkJobs.enqueue({
      kind: "catalog.authoring.items.publish",
      action: "publish",
      itemIds: toStringArray(body.itemIds),
      context: c.get("context"),
    });
    return c.json(result, 202);
  });

  app.post("/bulk-lifecycle/preview", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await services.bulkLifecycle.preview(
      normalizeBulkSelection(body.selection, catalogItemListQueryFromRecord),
      String(body.action ?? ""),
    );

    return c.json(result);
  });

  app.post("/bulk-lifecycle/confirm", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const action = String(body.action ?? "");
    const result = await authoringBulkJobs.enqueue({
      kind: "catalog.authoring.items.lifecycle",
      action,
      selection: await services.bulkLifecycle.resolveSelection(
        normalizeBulkSelection(body.selection, catalogItemListQueryFromRecord),
      ),
      context: c.get("context"),
    });

    return c.json(result, 202);
  });

  app.post("/bulk-edit/preview", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await services.previewBulkEdit(
      normalizeBulkSelection(body.selection, catalogItemListQueryFromRecord),
      toBulkEditOperation(body.operation),
    );

    return c.json(result);
  });

  app.post("/bulk-edit/confirm", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const operation = toBulkEditOperation(body.operation);
    const result = await authoringBulkJobs.enqueue({
      kind: "catalog.authoring.items.edit",
      action: operation.action,
      selection: await services.bulkLifecycle.resolveSelection(
        normalizeBulkSelection(body.selection, catalogItemListQueryFromRecord),
      ),
      operation,
      context: c.get("context"),
    });

    return c.json(result, 202);
  });

  app.post("/bulk-remove-drafts/preview", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const result = await services.previewBulkRemoveDrafts(
      normalizeBulkSelection(body.selection, catalogItemListQueryFromRecord),
    );
    return c.json(result);
  });

  app.post("/bulk-remove-drafts/confirm", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const preview = await services.previewBulkRemoveDrafts(
      normalizeBulkSelection(body.selection, catalogItemListQueryFromRecord),
    );
    const result = await authoringBulkJobs.enqueue({
      kind: "catalog.authoring.items.remove-drafts",
      action: "remove-drafts",
      itemIds: preview.item_ids,
      context: c.get("context"),
    });
    return c.json(result, 202);
  });

  app.post("/:id/blueprint", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json();
    const context = c.get("context");
    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "AssignBlueprintToCatalogItem",
        blueprintId: parseTypedIdBoundary(body.blueprintId, "bpr", "blueprintId"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.put("/:id/fields/:fieldId", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json();
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "SetCatalogItemFieldValue",
        fieldId: parseTypedIdBoundary(c.req.param("fieldId"), "fld", "fieldId"),
        value: body.value,
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.delete("/:id/fields/:fieldId", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json().catch(() => ({}));
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "ClearCatalogItemFieldValue",
        fieldId: parseTypedIdBoundary(c.req.param("fieldId"), "fld", "fieldId"),
        requiredFieldIds:
          body.requiredFieldIds === undefined
            ? undefined
            : parseTypedIdArrayBoundary(body.requiredFieldIds, "fld", "requiredFieldIds"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.post("/:id/categories/:categoryId", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "AssignCatalogItemToCategory",
        categoryId: parseTypedIdBoundary(c.req.param("categoryId"), "ctg", "categoryId"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result), 201);
  });

  app.delete("/:id/categories/:categoryId", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "RemoveCatalogItemFromCategory",
        categoryId: parseTypedIdBoundary(c.req.param("categoryId"), "ctg", "categoryId"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.post("/:id/publish", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json();
    const context = c.get("context");
    const expectedVersion = toExpectedVersion(body.expectedVersion);

    let result: Awaited<ReturnType<CatalogItemServices["commandHandler"]>>;
    try {
      result = await services.commandHandler({
        streamId: `catalog.item-${itemId}`,
        command: {
          type: "PublishCatalogItem",
        },
        context,
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      });
    } catch (error) {
      if (error instanceof CatalogItemPublicationError) {
        return c.json(
          {
            error: {
              code: error.code,
              message: error.message,
              readiness: error.readiness,
              missingTokens: error.missingTokens,
            },
          },
          409,
        );
      }
      if (error instanceof CatalogItemPublicationPreconditionError) {
        return c.json(
          {
            error: {
              code: error.code,
              reason_code: error.code,
              message: error.message,
              missingFieldIds: error.missingFieldIds,
            },
          },
          409,
        );
      }
      throw error;
    }

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.put("/:id/metadata", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json();
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "ReviseCatalogItemMetadata",
        languageCode: body.languageCode,
        title: toLocalizedTextMap(body.title, "title"),
        subtitle: body.subtitle ? toLocalizedTextMap(body.subtitle, "subtitle") : null,
        description: body.description === undefined ? undefined : toLocalizedTextMap(body.description, "description"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.put("/:id/tags", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json();
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "SetCatalogItemTags",
        tags: parseTextListBoundary(body.tags, "tags"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.put("/:id/image-urls", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json();
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "SetCatalogItemImageUrls",
        imageUrls: parseTextListBoundary(body.imageUrls, "imageUrls"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.put("/:id/image-fallback", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json();
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "SetCatalogItemImageFallback",
        imageFallback: toImageFallback(body.imageFallback ?? body),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.delete("/:id/image-fallback", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "ClearCatalogItemImageFallback",
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.put("/:id/external-product-references/:providerKey/:externalKey", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json().catch(() => ({}));
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "LinkExternalProductReference",
        providerKey: c.req.param("providerKey"),
        externalKey: c.req.param("externalKey"),
        selectedOptions: Array.isArray(body.selectedOptions) ? body.selectedOptions : [],
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.put("/:id/external-catalog-item-references/:providerKey/:externalKey", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "LinkExternalCatalogItemReference",
        providerKey: c.req.param("providerKey"),
        externalKey: c.req.param("externalKey"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.delete("/:id/external-product-references/:providerKey/:externalKey", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "UnlinkExternalProductReference",
        providerKey: c.req.param("providerKey"),
        externalKey: c.req.param("externalKey"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.delete("/:id/external-catalog-item-references/:providerKey/:externalKey", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "UnlinkExternalCatalogItemReference",
        providerKey: c.req.param("providerKey"),
        externalKey: c.req.param("externalKey"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.post("/:id/detach-promotion-target-references", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json().catch(() => ({}));
    if (!body || !Array.isArray(body.references) || body.references.length > 50)
      throw new CatalogDomainError("Send a list of at most 50 references to release.");
    const references = body.references.map((reference: unknown) => {
      const parsed = promotionTargetKeySchema.safeParse(reference);
      if (!parsed.success || parsed.data.level === "member")
        throw new CatalogDomainError(
          "A reference needs a level of item or product, a provider key and an external key.",
        );
      return parsed.data;
    });
    try {
      return c.json(await services.detachPromotionTargetReferences({ itemId, references, context: c.get("context") }));
    } catch (error) {
      const refusal = error instanceof Error ? DETACH_REFUSALS.get(error.message) : undefined;
      if (refusal) throw new CatalogDomainError(refusal);
      throw error;
    }
  });

  app.put("/:id/gtins/:gtin", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const body = await c.req.json().catch(() => ({}));
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "LinkCatalogItemGtin",
        gtin: c.req.param("gtin"),
        productForm: typeof body.productForm === "string" ? body.productForm : null,
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.delete("/:id/gtins/:gtin", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: {
        type: "UnlinkCatalogItemGtin",
        gtin: c.req.param("gtin"),
      },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.post("/:id/archive", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: { type: "ArchiveCatalogItem" },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.delete("/:id", async (c) => {
    const itemId = parseTypedIdBoundary(c.req.param("id"), "cat", "itemId");
    const context = c.get("context");

    const result = await services.commandHandler({
      streamId: `catalog.item-${itemId}`,
      command: { type: "RemoveDraftCatalogItem" },
      context,
    });

    return c.json(commandSnapshotResponse(itemId, result));
  });

  app.get("/", async (c) => {
    const {
      search,
      status,
      limit,
      offset,
      blueprintId,
      tag,
      language,
      source,
      blueprintState,
      hasImages,
      hasSourceReferences,
      missingRequiredFields,
    } = c.req.query();
    const result = await services.listCatalogItems({
      search,
      status,
      limit: Number(limit) || undefined,
      offset: Number(offset) || undefined,
      blueprintId,
      tag,
      language,
      source,
      blueprintState,
      hasImages,
      hasSourceReferences,
      missingRequiredFields,
    });
    return c.json({ items: result.items, total: result.total, count: result.items.length });
  });

  app.get("/gtin-lookup/:gtin", async (c) => {
    const result = await services.getCatalogItemByGtin(c.req.param("gtin"));

    if (!result) {
      return c.json(
        { error: { code: "not_found", message: t("catalog.features.catalogItems.api.route.gtin.was.not.found") } },
        404,
      );
    }

    return c.json(result);
  });

  app.get("/:id", async (c) => {
    const item = await services.getCatalogItemDetail(c.req.param("id"));

    if (!item) {
      return c.json(
        { error: { code: "not_found", message: t("catalog.features.catalogItems.api.route.catalog.item.not.found") } },
        404,
      );
    }

    return c.json(item);
  });

  return app;
}

export function toExpectedVersion(value: unknown): ExpectedStreamVersion | undefined {
  if (value === undefined || value === "any" || value === "no_stream") {
    return value;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  throw new CatalogDomainError("expectedVersion must be a non-negative integer, any, or no_stream.");
}

export function catalogItemListQueryFromRecord(record: Record<string, unknown>) {
  return {
    search: optionalStringFromBulk(record.search),
    status: optionalStringFromBulk(record.status),
    blueprintId: optionalStringFromBulk(record.blueprintId),
    tag: optionalStringFromBulk(record.tag),
    language: optionalStringFromBulk(record.language),
    source: optionalStringFromBulk(record.source),
    blueprintState: optionalStringFromBulk(record.blueprintState),
    hasImages: optionalStringFromBulk(record.hasImages),
    hasSourceReferences: optionalStringFromBulk(record.hasSourceReferences),
    missingRequiredFields: optionalStringFromBulk(record.missingRequiredFields),
  };
}

function toBulkPublishSelection(value: unknown): BulkPublishSelection {
  if (!value || typeof value !== "object") {
    return { mode: "ids", ids: [] };
  }

  const selection = value as { mode?: unknown; ids?: unknown; query?: unknown };

  if (selection.mode === "filter") {
    const query =
      selection.query && typeof selection.query === "object" ? (selection.query as Record<string, unknown>) : {};

    return {
      mode: "filter",
      query: {
        search: toOptionalString(query.search),
        status: toOptionalString(query.status),
        blueprintId: toOptionalString(query.blueprintId),
        tag: toOptionalString(query.tag),
        language: toOptionalString(query.language),
        source: toOptionalString(query.source),
        blueprintState: toOptionalString(query.blueprintState),
        hasImages: toOptionalString(query.hasImages),
        hasSourceReferences: toOptionalString(query.hasSourceReferences),
        missingRequiredFields: toOptionalString(query.missingRequiredFields),
      },
    };
  }

  return { mode: "ids", ids: toStringArray(selection.ids) };
}

function toBulkEditOperation(value: unknown): BulkEditCatalogItemOperation {
  const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const action = String(record.action ?? "");

  switch (action) {
    case "assignBlueprint":
      return {
        action,
        blueprintId: toOptionalString(record.blueprintId) ?? "",
      };
    case "assignCategory":
    case "removeCategory":
      return {
        action,
        categoryId: toOptionalString(record.categoryId) ?? "",
      };
    case "setTags":
    case "mergeTags":
      return {
        action,
        tags: toStringArray(record.tags),
      };
    case "clearTags":
      return { action };
    default:
      throw new CatalogDomainError("Unknown Catalog Item bulk edit action.");
  }
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function toOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** The text a request sends as `name`: a text is the English one, and nothing is a blank one. */
function toLocalizedTextMap(value: unknown, name: string): LocalizedTextMap {
  if (value && typeof value === "object" && "defaultLocale" in value && "values" in value) {
    const { values } = value;
    if (
      !values ||
      typeof values !== "object" ||
      Array.isArray(values) ||
      !Object.values(values).every((text) => typeof text === "string")
    ) {
      throw new CatalogDomainError(`${name}.values must hold a text for each locale.`);
    }
    return value as LocalizedTextMap;
  }
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw new CatalogDomainError(`${name} must be text, or a defaultLocale with values.`);
  }

  return { defaultLocale: "en", values: { en: value ?? "" } };
}

export function toImageFallback(value: unknown): CatalogItemImageFallback {
  const fallback = value && typeof value === "object" ? (value as Record<string, unknown>) : {};

  return {
    url: String(fallback.url ?? ""),
    alt: String(fallback.alt ?? ""),
    usage: fallback.usage === "loading-only" ? "loading-only" : "permanent",
    variants: toImageFallbackVariants(fallback.variants),
  };
}

function toImageFallbackVariants(value: unknown): CatalogItemImageFallback["variants"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([size, density]) => {
      const entry =
        density && typeof density === "object" && !Array.isArray(density) ? (density as Record<string, unknown>) : {};

      return [
        size,
        {
          oneX: typeof entry.oneX === "string" ? entry.oneX : undefined,
          twoX: typeof entry.twoX === "string" ? entry.twoX : undefined,
        },
      ];
    }),
  );
}
