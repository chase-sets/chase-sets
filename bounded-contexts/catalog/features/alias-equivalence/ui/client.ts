import {
  headersToRecord,
  type CatalogAuthoringClientTransport,
} from "../../../support/shell-support/api/authoring-client-transport";

export function createAliasEquivalenceClient({
  baseUrl,
  configuredFetch,
  headers,
  queryFromString,
  parseJsonResponse,
}: Pick<CatalogAuthoringClientTransport, "headers" | "queryFromString" | "parseJsonResponse"> & {
  baseUrl: string;
  configuredFetch: typeof globalThis.fetch;
}) {
  return {
    async getCatalogAliasReviewReadModel<T>(query = ""): Promise<T> {
      const search = query ? `?${new URLSearchParams(queryFromString(query)).toString()}` : "";
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/alias-review${search}`, {
        method: "GET",
        headers: headersToRecord(headers),
      });
      return parseJsonResponse<T>(response);
    },
    async dispatchCatalogAliasReviewCommand<T>(input: {
      intent: "accept" | "reject" | "revoke";
      aliasHashes: readonly string[];
      reason?: string;
      /** Accept only the named candidates Catalog marks auto-accept eligible. */
      eligibleOnly?: boolean;
    }): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/alias-review/commands`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headersToRecord(headers),
        },
        body: JSON.stringify({
          intent: input.intent,
          aliasHashes: input.aliasHashes.join(","),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          ...(input.eligibleOnly ? { eligibleOnly: true } : {}),
        }),
      });
      return parseJsonResponse<T>(response);
    },
  };
}
