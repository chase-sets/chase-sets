import {
  headersToRecord,
  type CatalogAuthoringClientTransport,
} from "../../../support/shell-support/api/authoring-client-transport";

export function createProviderScopeMappingClient({
  baseUrl,
  configuredFetch,
  headers,
  parseJsonResponse,
}: Pick<CatalogAuthoringClientTransport, "headers" | "parseJsonResponse"> & {
  baseUrl: string;
  configuredFetch: typeof globalThis.fetch;
}) {
  return {
    async getUnmappedScopeInbox<T>(options: { limit?: number; productDomain?: string } = {}): Promise<T> {
      const query = new URLSearchParams();
      if (options.limit) query.set("limit", String(options.limit));
      if (options.productDomain) query.set("productDomain", options.productDomain);
      const search = query.size > 0 ? `?${query.toString()}` : "";
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/provider-scope-mappings/inbox${search}`, {
        method: "GET",
        headers: headersToRecord(headers),
      });
      return parseJsonResponse<T>(response);
    },
    async getScopeCoverageMatrix<T>(scopeRecordId: string): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/provider-scope-mappings/coverage/${encodeURIComponent(scopeRecordId)}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async dispatchProviderScopeMappingReviewCommand<T>(input: {
      intent: "accept" | "reject" | "revoke";
      mappingIds: readonly string[];
      reason?: string;
    }): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/provider-scope-mappings/commands`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headersToRecord(headers),
        },
        body: JSON.stringify({
          intent: input.intent,
          mappingIds: input.mappingIds,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        }),
      });
      return parseJsonResponse<T>(response);
    },
    async proposeProviderScopeMapping<T>(input: {
      scopeRecordId: string;
      providerKey: string;
      unitKey: string;
      coordinates: {
        productLineId?: string | null;
        seriesId?: string | null;
        setId?: string | null;
        setName?: string | null;
      };
      confidence?: string;
      autoAccept?: boolean;
      reason?: string;
    }): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/provider-scope-mappings/propose`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headersToRecord(headers),
        },
        body: JSON.stringify(input),
      });
      return parseJsonResponse<T>(response);
    },
  };
}
