import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { CommandResponse, ListResponse } from "@chase-sets/http/responses";
import type { CatalogAuthoringClientTransport } from "../../../support/shell-support/api/authoring-client-transport";
import type { DisplayTemplate, DisplayTemplateDetail, DisplayTemplateInput } from "./contracts";

export function createDisplayTemplatesClient({
  displayTemplates,
  headers,
  queryFromString,
  parseJsonResponse,
}: Omit<CatalogAuthoringClientTransport, "waitForBulkJobResult"> & { displayTemplates: HonoClientResource }) {
  return {
    async listDisplayTemplates<T = ListResponse<DisplayTemplate>>(query: string): Promise<T> {
      const response = await displayTemplates.$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getDisplayTemplate<T = DisplayTemplateDetail>(id: string): Promise<T> {
      const response = await displayTemplates[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async createDisplayTemplate<T = CommandResponse>(
      body: DisplayTemplateInput & { displayTemplateId: string },
    ): Promise<T> {
      const response = await displayTemplates.$post({
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reviseDisplayTemplate<T = CommandResponse>(id: string, body: DisplayTemplateInput): Promise<T> {
      const response = await displayTemplates[":id"].$put({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async publishDisplayTemplate<T = CommandResponse>(id: string): Promise<T> {
      const response = await displayTemplates[":id"].publish.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async deprecateDisplayTemplate<T = CommandResponse>(id: string): Promise<T> {
      const response = await displayTemplates[":id"].deprecate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async archiveDisplayTemplate<T = CommandResponse>(id: string): Promise<T> {
      const response = await displayTemplates[":id"].archive.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
  };
}
