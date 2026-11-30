import type { HonoClientResource } from "@chase-sets/http/hono-client";
import {
  headersToRecord,
  type CatalogAuthoringClientTransport,
} from "../../../support/shell-support/api/authoring-client-transport";

export function createScopeRegistryClient({
  scopeRecords,
  baseUrl,
  configuredFetch,
  headers,
  queryFromString,
  parseJsonResponse,
}: Pick<CatalogAuthoringClientTransport, "headers" | "queryFromString" | "parseJsonResponse"> & {
  scopeRecords: HonoClientResource;
  baseUrl: string;
  configuredFetch: typeof globalThis.fetch;
}) {
  return {
    async getCatalogScopeRecord<T>(id: string): Promise<T> {
      const response = await scopeRecords[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getCatalogScopeJourney<T>(id: string): Promise<T> {
      const response = await scopeRecords[":id"].journey.$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async listCatalogScopeRecords<T>(query = ""): Promise<T> {
      const search = query ? `?${new URLSearchParams(queryFromString(query)).toString()}` : "";
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/scope-records${search}`, {
        method: "GET",
        headers: headersToRecord(headers),
      });
      return parseJsonResponse<T>(response);
    },
  };
}
