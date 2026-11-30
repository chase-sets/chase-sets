import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { CommandResponse, ListResponse } from "@chase-sets/http/responses";
import type { CatalogAuthoringClientTransport } from "../../../support/shell-support/api/authoring-client-transport";
import type {
  BulkLifecyclePreview,
  BulkLifecycleResult,
  BulkSelection,
} from "../../../support/runtime-support/bulk-lifecycle";
import type { BulkLifecycleProgressOptions } from "../../../support/shell-support/ui/bulk-lifecycle-actions";
import type {
  AddDimensionRuleToComponentCommand,
  AddFieldRuleToComponentCommand,
  ReviseComponentCommand,
} from "../domain/domain";
import type { Component, ComponentDetail } from "./contracts";

type ComponentBody = Pick<ReviseComponentCommand, "key"> &
  Readonly<{
    name: ReviseComponentCommand["name"] | string;
    description?: ReviseComponentCommand["description"] | string;
  }>;

type FieldRuleBody = Pick<AddFieldRuleToComponentCommand, "required"> & Readonly<{ fieldId: string }>;

type DimensionRuleBody = Pick<AddDimensionRuleToComponentCommand, "required"> &
  Readonly<{
    dimensionId: string;
    allowedOptionIds?: readonly string[];
    appliesWhen?: readonly Readonly<{ dimensionId: string; optionIds: readonly string[] }>[];
  }>;

export function createComponentsClient({
  components,
  headers,
  queryFromString,
  parseJsonResponse,
  waitForBulkJobResult,
}: CatalogAuthoringClientTransport & { components: HonoClientResource }) {
  return {
    async listComponents<T = ListResponse<Component>>(query: string): Promise<T> {
      const response = await components.$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getComponent<T = ComponentDetail>(id: string): Promise<T> {
      const response = await components[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async createComponent<T = CommandResponse>(body: ComponentBody & { componentId: string }): Promise<T> {
      const response = await components.$post({
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reviseComponent<T = CommandResponse>(id: string, body: ComponentBody): Promise<T> {
      const response = await components[":id"].$put({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async addFieldRule<T = CommandResponse>(id: string, body: FieldRuleBody): Promise<T> {
      const response = await components[":id"]["field-rules"].$post({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async removeFieldRule<T = CommandResponse>(id: string, fieldId: string): Promise<T> {
      const response = await components[":id"]["field-rules"][":fieldId"].$delete({
        param: { id, fieldId },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async addDimensionRule<T = CommandResponse>(id: string, body: DimensionRuleBody): Promise<T> {
      const response = await components[":id"]["dimension-rules"].$post({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async removeDimensionRule<T = CommandResponse>(id: string, dimensionId: string): Promise<T> {
      const response = await components[":id"]["dimension-rules"][":dimensionId"].$delete({
        param: { id, dimensionId },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async activateComponent<T = CommandResponse>(id: string): Promise<T> {
      const response = await components[":id"].activate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async deprecateComponent<T = CommandResponse>(id: string): Promise<T> {
      const response = await components[":id"].deprecate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async archiveComponent<T = CommandResponse>(id: string): Promise<T> {
      const response = await components[":id"].archive.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkComponentLifecycle<T = BulkLifecyclePreview>(
      action: string,
      selection: BulkSelection<unknown>,
    ): Promise<T> {
      const response = await components["bulk-lifecycle"].preview.$post({
        json: { action, selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkComponentLifecycle<T = BulkLifecycleResult>(
      action: string,
      selection: BulkSelection<unknown>,
      options: BulkLifecycleProgressOptions = {},
    ): Promise<T> {
      const response = await components["bulk-lifecycle"].confirm.$post({
        json: { action, selection },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
  };
}
