import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { CommandResponse, ListResponse } from "@chase-sets/http/responses";
import type { CatalogAuthoringClientTransport } from "../../../support/shell-support/api/authoring-client-transport";
import type {
  BulkLifecyclePreview,
  BulkLifecycleResult,
  BulkSelection,
} from "../../../support/runtime-support/bulk-lifecycle";
import type { BulkLifecycleProgressOptions } from "../../../support/shell-support/ui/bulk-lifecycle-actions";
import type { BlueprintDimensionRule, BlueprintFieldRule, ReviseBlueprintCommand } from "../domain/domain";
import type { Blueprint, BlueprintDetail } from "./contracts";

type BlueprintBody = Pick<ReviseBlueprintCommand, "key"> &
  Readonly<{
    name: ReviseBlueprintCommand["name"] | string;
    description?: ReviseBlueprintCommand["description"] | string;
  }>;

type FieldRuleBody = Pick<BlueprintFieldRule, "required"> & Readonly<{ fieldId: string }>;

type DimensionRuleBody = Pick<BlueprintDimensionRule, "required"> &
  Readonly<{
    dimensionId: string;
    allowedOptionIds: readonly string[];
    appliesWhen?: readonly Readonly<{ dimensionId: string; optionIds: readonly string[] }>[];
  }>;

export function createBlueprintsClient({
  blueprints,
  headers,
  queryFromString,
  parseJsonResponse,
  waitForBulkJobResult,
}: CatalogAuthoringClientTransport & { blueprints: HonoClientResource }) {
  return {
    async listBlueprints<T = ListResponse<Blueprint>>(query: string): Promise<T> {
      const response = await blueprints.$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getBlueprint<T = BlueprintDetail>(id: string): Promise<T> {
      const response = await blueprints[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async createBlueprint<T = CommandResponse>(body: BlueprintBody & { blueprintId: string }): Promise<T> {
      const response = await blueprints.$post({
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reviseBlueprint<T = CommandResponse>(id: string, body: BlueprintBody): Promise<T> {
      const response = await blueprints[":id"].$put({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async attachComponent<T = CommandResponse>(id: string, componentId: string): Promise<T> {
      const response = await blueprints[":id"].components[":componentId"].$post({
        param: { id, componentId },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async detachComponent<T = CommandResponse>(id: string, componentId: string): Promise<T> {
      const response = await blueprints[":id"].components[":componentId"].$delete({
        param: { id, componentId },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async setBlueprintFields<T = CommandResponse>(id: string, fieldRules: readonly FieldRuleBody[]): Promise<T> {
      const response = await blueprints[":id"].fields.$put({
        param: { id },
        json: { fieldRules },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async setBlueprintDimensions<T = CommandResponse>(
      id: string,
      dimensionRules: readonly DimensionRuleBody[],
    ): Promise<T> {
      const response = await blueprints[":id"].dimensions.$put({
        param: { id },
        json: { dimensionRules },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async setBlueprintProductResolutionRules<T = CommandResponse>(
      id: string,
      canonicalDimensionOrder: readonly string[],
    ): Promise<T> {
      const response = await blueprints[":id"]["product-resolution-rules"].$put({
        param: { id },
        json: { canonicalDimensionOrder },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async publishBlueprint<T = CommandResponse>(id: string): Promise<T> {
      const response = await blueprints[":id"].publish.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async deprecateBlueprint<T = CommandResponse>(id: string): Promise<T> {
      const response = await blueprints[":id"].deprecate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async archiveBlueprint<T = CommandResponse>(id: string): Promise<T> {
      const response = await blueprints[":id"].archive.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkBlueprintLifecycle<T = BulkLifecyclePreview>(
      action: string,
      selection: BulkSelection<unknown>,
    ): Promise<T> {
      const response = await blueprints["bulk-lifecycle"].preview.$post({
        json: { action, selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkBlueprintLifecycle<T = BulkLifecycleResult>(
      action: string,
      selection: BulkSelection<unknown>,
      options: BulkLifecycleProgressOptions = {},
    ): Promise<T> {
      const response = await blueprints["bulk-lifecycle"].confirm.$post({
        json: { action, selection },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
  };
}
