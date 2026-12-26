import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { CommandResponse, ListResponse } from "@chase-sets/http/responses";
import type {
  BulkLifecyclePreview,
  BulkLifecycleResult,
  BulkSelection,
} from "../../../support/runtime-support/bulk-lifecycle";
import type { CatalogBulkActionProgressOptions } from "../../../support/shell-support/api/authoring-client-transport";
import type { ReviseDimensionCommand, ReviseOptionCommand } from "../domain/domain";
import type { Dimension, DimensionDetail } from "./contracts";

// The route parses wire IDs and normalizes text before handing these fields to the domain.
type DimensionBody = Pick<ReviseDimensionCommand, "key"> &
  Readonly<{
    name: ReviseDimensionCommand["name"] | string;
    description?: ReviseDimensionCommand["description"] | string;
    valueKind?: string;
    optionMatching?: string;
  }>;

type OptionBody = Pick<ReviseOptionCommand, "code" | "numericValue"> &
  Readonly<{
    label: ReviseOptionCommand["label"] | string | readonly Readonly<{ locale: string; value: string }>[];
    appliesWhen?: readonly Readonly<{ dimensionId: string; optionIds: readonly string[] }>[];
  }>;

interface DimensionsClientTransport {
  dimensions: HonoClientResource;
  headers?: HeadersInit;
  queryFromString: (query: string) => Record<string, string>;
  parseJsonResponse: <T>(response: Response) => Promise<T>;
  waitForBulkJobResult: <T>(response: Response, options: CatalogBulkActionProgressOptions) => Promise<T>;
}

export function createDimensionsClient({
  dimensions,
  headers,
  queryFromString,
  parseJsonResponse,
  waitForBulkJobResult,
}: DimensionsClientTransport) {
  return {
    async listDimensions<T = ListResponse<Dimension>>(query: string): Promise<T> {
      const response = await dimensions.$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getDimension<T = DimensionDetail>(id: string): Promise<T> {
      const response = await dimensions[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async createDimension<T = CommandResponse>(body: DimensionBody & { dimensionId: string }): Promise<T> {
      const response = await dimensions.$post({
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reviseDimension<T = CommandResponse>(id: string, body: DimensionBody): Promise<T> {
      const response = await dimensions[":id"].$put({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async activateDimension<T = CommandResponse>(id: string): Promise<T> {
      const response = await dimensions[":id"].activate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async deprecateDimension<T = CommandResponse>(id: string): Promise<T> {
      const response = await dimensions[":id"].deprecate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async archiveDimension<T = CommandResponse>(id: string): Promise<T> {
      const response = await dimensions[":id"].archive.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkDimensionLifecycle<T = BulkLifecyclePreview>(
      action: string,
      selection: BulkSelection<unknown>,
    ): Promise<T> {
      const response = await dimensions["bulk-lifecycle"].preview.$post({
        json: { action, selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkDimensionLifecycle<T = BulkLifecycleResult>(
      action: string,
      selection: BulkSelection<unknown>,
      options: CatalogBulkActionProgressOptions = {},
    ): Promise<T> {
      const response = await dimensions["bulk-lifecycle"].confirm.$post({
        json: { action, selection },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
    async addOption<T = CommandResponse>(dimensionId: string, body: OptionBody & { optionId: string }): Promise<T> {
      const response = await dimensions[":id"].options.$post({
        param: { id: dimensionId },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reviseOption<T = CommandResponse>(dimensionId: string, optionId: string, body: OptionBody): Promise<T> {
      const response = await dimensions[":id"].options[":optionId"].$put({
        param: { id: dimensionId, optionId },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async deprecateOption<T = CommandResponse>(dimensionId: string, optionId: string): Promise<T> {
      const response = await dimensions[":id"].options[":optionId"].deprecate.$post({
        param: { id: dimensionId, optionId },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reactivateOption<T = CommandResponse>(dimensionId: string, optionId: string): Promise<T> {
      const response = await dimensions[":id"].options[":optionId"].reactivate.$post({
        param: { id: dimensionId, optionId },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reorderOptions<T = CommandResponse>(dimensionId: string, optionIds: readonly string[]): Promise<T> {
      const response = await dimensions[":id"].options.order.$put({
        param: { id: dimensionId },
        json: { optionIds },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
  };
}
