import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { ListResponse } from "@chase-sets/http/responses";
import type { commandSnapshotResponse } from "../../../support/authoring-support/api-command-response";
import type { BulkLifecyclePreview, BulkLifecycleResult } from "../../../support/runtime-support/bulk-lifecycle";
import type { CatalogAuthoringClientTransport } from "../../../support/shell-support/api/authoring-client-transport";
import type { BulkLifecycleProgressOptions } from "../../../support/shell-support/ui/bulk-lifecycle-actions";
import type {
  BulkEditCatalogItemPreview,
  BulkEditCatalogItemResult,
  BulkPublishPreview,
  BulkPublishResult,
  BulkRemoveDraftPreview,
  BulkRemoveDraftResult,
  CatalogItemDetailWithPublicationReadiness,
  CatalogItemServices,
} from "../api/runtime";
import type { CatalogItemState } from "../domain/domain";

type ItemListResponse = ListResponse<Awaited<ReturnType<CatalogItemServices["listCatalogItems"]>>["items"][number]>;
type ItemCommandResponse = ReturnType<typeof commandSnapshotResponse<CatalogItemState>>;

export function createCatalogItemsClient({
  items,
  headers,
  queryFromString,
  parseJsonResponse,
  waitForBulkJobResult,
}: CatalogAuthoringClientTransport & { items: HonoClientResource }) {
  return {
    async listCatalogItems<T = ItemListResponse>(query: string): Promise<T> {
      const response = await items.$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getCatalogItem<T = CatalogItemDetailWithPublicationReadiness>(id: string): Promise<T> {
      const response = await items[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async createCatalogItem<T = ItemCommandResponse>(body: unknown): Promise<T> {
      const response = await items.$post({
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async assignBlueprint<T = ItemCommandResponse>(id: string, blueprintId: string): Promise<T> {
      const response = await items[":id"].blueprint.$post({
        param: { id },
        json: { blueprintId },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async setFieldValue<T = ItemCommandResponse>(id: string, fieldId: string, value: unknown): Promise<T> {
      const response = await items[":id"].fields[":fieldId"].$put({
        param: { id, fieldId },
        json: { value },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async clearFieldValue<T = ItemCommandResponse>(id: string, fieldId: string): Promise<T> {
      const response = await items[":id"].fields[":fieldId"].$delete({
        param: { id, fieldId },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async assignCategory<T = ItemCommandResponse>(id: string, categoryId: string): Promise<T> {
      const response = await items[":id"].categories[":categoryId"].$post({
        param: { id, categoryId },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async removeCategory<T = ItemCommandResponse>(id: string, categoryId: string): Promise<T> {
      const response = await items[":id"].categories[":categoryId"].$delete({
        param: { id, categoryId },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async publishCatalogItem<T = ItemCommandResponse>(id: string): Promise<T> {
      const response = await items[":id"].publish.$post({
        param: { id },
        json: {},
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkPublishCatalogItems<T = BulkPublishPreview>(selection: unknown): Promise<T> {
      const response = await items["bulk-publish"].preview.$post({
        json: { selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkPublishCatalogItems<T = BulkPublishResult>(
      itemIds: readonly string[],
      options: BulkLifecycleProgressOptions = {},
    ): Promise<T> {
      const response = await items["bulk-publish"].confirm.$post({
        json: { itemIds },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
    async reviseMetadata<T = ItemCommandResponse>(id: string, body: unknown): Promise<T> {
      const response = await items[":id"].metadata.$put({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async archiveCatalogItem<T = ItemCommandResponse>(id: string): Promise<T> {
      const response = await items[":id"].archive.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async removeDraftCatalogItem<T = ItemCommandResponse>(id: string): Promise<T> {
      const response = await items[":id"].$delete({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkCatalogItemLifecycle<T = BulkLifecyclePreview>(action: string, selection: unknown): Promise<T> {
      const response = await items["bulk-lifecycle"].preview.$post({
        json: { action, selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkCatalogItemLifecycle<T = BulkLifecycleResult>(
      action: string,
      selection: unknown,
      options: BulkLifecycleProgressOptions = {},
    ): Promise<T> {
      const response = await items["bulk-lifecycle"].confirm.$post({
        json: { action, selection },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
    async previewBulkCatalogItemEdit<T = BulkEditCatalogItemPreview>(
      operation: unknown,
      selection: unknown,
    ): Promise<T> {
      const response = await items["bulk-edit"].preview.$post({
        json: { operation, selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkCatalogItemEdit<T = BulkEditCatalogItemResult>(
      operation: unknown,
      selection: unknown,
      options: BulkLifecycleProgressOptions = {},
    ): Promise<T> {
      const response = await items["bulk-edit"].confirm.$post({
        json: { operation, selection },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
    async previewBulkRemoveDrafts<T = BulkRemoveDraftPreview>(selection: unknown): Promise<T> {
      const response = await items["bulk-remove-drafts"].preview.$post({
        json: { selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkRemoveDrafts<T = BulkRemoveDraftResult>(
      selection: unknown,
      options: BulkLifecycleProgressOptions = {},
    ): Promise<T> {
      const response = await items["bulk-remove-drafts"].confirm.$post({
        json: { selection },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
    async setTags<T = ItemCommandResponse>(id: string, tags: string[]): Promise<T> {
      const response = await items[":id"].tags.$put({
        param: { id },
        json: { tags },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async setImageUrls<T = ItemCommandResponse>(id: string, imageUrls: string[]): Promise<T> {
      const response = await items[":id"]["image-urls"].$put({
        param: { id },
        json: { imageUrls },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async setImageFallback<T = ItemCommandResponse>(id: string, imageFallback: unknown): Promise<T> {
      const response = await items[":id"]["image-fallback"].$put({
        param: { id },
        json: { imageFallback },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async clearImageFallback<T = ItemCommandResponse>(id: string): Promise<T> {
      const response = await items[":id"]["image-fallback"].$delete({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async linkExternalProductReference<T = ItemCommandResponse>(
      id: string,
      providerKey: string,
      externalKey: string,
      selectedOptions: unknown,
    ): Promise<T> {
      const response = await items[":id"]["external-product-references"][":providerKey"][":externalKey"].$put({
        param: { id, providerKey, externalKey },
        json: { selectedOptions },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async unlinkExternalProductReference<T = ItemCommandResponse>(
      id: string,
      providerKey: string,
      externalKey: string,
    ): Promise<T> {
      const response = await items[":id"]["external-product-references"][":providerKey"][":externalKey"].$delete({
        param: { id, providerKey, externalKey },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async linkExternalCatalogItemReference<T = ItemCommandResponse>(
      id: string,
      providerKey: string,
      externalKey: string,
    ): Promise<T> {
      const response = await items[":id"]["external-catalog-item-references"][":providerKey"][":externalKey"].$put({
        param: { id, providerKey, externalKey },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async unlinkExternalCatalogItemReference<T = ItemCommandResponse>(
      id: string,
      providerKey: string,
      externalKey: string,
    ): Promise<T> {
      const response = await items[":id"]["external-catalog-item-references"][":providerKey"][":externalKey"].$delete({
        param: { id, providerKey, externalKey },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
  };
}
