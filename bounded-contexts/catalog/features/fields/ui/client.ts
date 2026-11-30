import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { CommandResponse, ListResponse } from "@chase-sets/http/responses";
import type { CatalogAuthoringClientTransport } from "../../../support/shell-support/api/authoring-client-transport";
import type {
  BulkLifecyclePreview,
  BulkLifecycleResult,
  BulkSelection,
} from "../../../support/runtime-support/bulk-lifecycle";
import type { BulkLifecycleProgressOptions } from "../../../support/shell-support/ui/bulk-lifecycle-actions";
import type { ConfigureFieldCommand } from "../domain/domain";
import type { Field } from "./contracts";

type FieldBody = Pick<ConfigureFieldCommand, "key" | "behavior"> &
  Readonly<{
    name: ConfigureFieldCommand["name"] | string;
    description?: ConfigureFieldCommand["description"] | string;
    valueType: string;
  }>;

export function createFieldsClient({
  fields,
  headers,
  queryFromString,
  parseJsonResponse,
  waitForBulkJobResult,
}: CatalogAuthoringClientTransport & { fields: HonoClientResource }) {
  return {
    async listFields<T = ListResponse<Field>>(query: string): Promise<T> {
      const response = await fields.$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getField<T = Field>(id: string): Promise<T> {
      const response = await fields[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async createField<T = CommandResponse>(body: FieldBody & { fieldId: string }): Promise<T> {
      const response = await fields.$post({
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reviseField<T = CommandResponse>(id: string, body: FieldBody): Promise<T> {
      const response = await fields[":id"].$put({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async activateField<T = CommandResponse>(id: string): Promise<T> {
      const response = await fields[":id"].activate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async deprecateField<T = CommandResponse>(id: string): Promise<T> {
      const response = await fields[":id"].deprecate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async archiveField<T = CommandResponse>(id: string): Promise<T> {
      const response = await fields[":id"].archive.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkFieldLifecycle<T = BulkLifecyclePreview>(
      action: string,
      selection: BulkSelection<unknown>,
    ): Promise<T> {
      const response = await fields["bulk-lifecycle"].preview.$post({
        json: { action, selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkFieldLifecycle<T = BulkLifecycleResult>(
      action: string,
      selection: BulkSelection<unknown>,
      options: BulkLifecycleProgressOptions = {},
    ): Promise<T> {
      const response = await fields["bulk-lifecycle"].confirm.$post({
        json: { action, selection },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
  };
}
