import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { CommandResponse, ListResponse } from "@chase-sets/http/responses";
import type { CatalogAuthoringClientTransport } from "../../../support/shell-support/api/authoring-client-transport";
import type {
  BulkLifecyclePreview,
  BulkLifecycleResult,
  BulkSelection,
} from "../../../support/runtime-support/bulk-lifecycle";
import type { BulkLifecycleProgressOptions } from "../../../support/shell-support/ui/bulk-lifecycle-actions";
import type { ReviseCategoryCommand } from "../domain/domain";
import type { CategoryDetail, CategoryListItem } from "./contracts";

type CategoryBody = Pick<ReviseCategoryCommand, "key" | "displayOrder"> &
  Readonly<{
    name: ReviseCategoryCommand["name"] | string;
    description?: ReviseCategoryCommand["description"] | string;
    parentCategoryId?: string | null;
  }>;

export function createCategoriesClient({
  categories,
  headers,
  queryFromString,
  parseJsonResponse,
  waitForBulkJobResult,
}: CatalogAuthoringClientTransport & { categories: HonoClientResource }) {
  return {
    async listCategories<T = ListResponse<CategoryListItem>>(query: string): Promise<T> {
      const response = await categories.$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getCategory<T = CategoryDetail>(id: string): Promise<T> {
      const response = await categories[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async createCategory<T = CommandResponse>(body: CategoryBody & { categoryId: string }): Promise<T> {
      const response = await categories.$post({
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reviseCategory<T = CommandResponse>(id: string, body: CategoryBody): Promise<T> {
      const response = await categories[":id"].$put({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async publishCategory<T = CommandResponse>(id: string): Promise<T> {
      const response = await categories[":id"].publish.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async deprecateCategory<T = CommandResponse>(id: string): Promise<T> {
      const response = await categories[":id"].deprecate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async archiveCategory<T = CommandResponse>(id: string): Promise<T> {
      const response = await categories[":id"].archive.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkCategoryLifecycle<T = BulkLifecyclePreview>(
      action: string,
      selection: BulkSelection<unknown>,
    ): Promise<T> {
      const response = await categories["bulk-lifecycle"].preview.$post({
        json: { action, selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkCategoryLifecycle<T = BulkLifecycleResult>(
      action: string,
      selection: BulkSelection<unknown>,
      options: BulkLifecycleProgressOptions = {},
    ): Promise<T> {
      const response = await categories["bulk-lifecycle"].confirm.$post({
        json: { action, selection },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
  };
}
