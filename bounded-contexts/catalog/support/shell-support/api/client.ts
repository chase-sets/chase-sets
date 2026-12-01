import { hc } from "hono/client";
import { honoClientResource } from "@chase-sets/http/hono-client";
import { attachResponseMetadata } from "@chase-sets/http/responses";
import type { buildCatalogAuthoringApi } from "../../authoring-support/api";
import type { CatalogAuthoringClientTransport } from "./authoring-client-transport";
import { createFieldsClient } from "../../../features/fields/ui/client";
import { createDisplayTemplatesClient } from "../../../features/display-templates/ui/client";
import { createComponentsClient } from "../../../features/components/ui/client";
import { createBlueprintsClient } from "../../../features/blueprints/ui/client";
import { createCategoriesClient } from "../../../features/categories/ui/client";
import { createReferenceDataClient } from "../../../features/reference-data/ui/client";
import { createDimensionsClient } from "../../../features/dimensions/ui/client";
import { createScopeRegistryClient } from "../../../features/scope-registry/ui/client";
import { createScopeSyncBatchesClient } from "../../../features/scope-sync-batches/ui/client";
import { createCatalogItemsClient } from "../../../features/catalog-items/ui/client";
import { catalogItemPublicationApiError } from "../../../features/catalog-items/ui/publication-api-error";
import { createProductContentsClient } from "../../../features/product-contents/ui/client";
import { createSourceObservationsClient } from "../../../features/source-observations/ui/client";
import { ApiError } from "./api-error";
import {
  streamJobEvents,
  type CatalogBulkActionProgress,
  type CatalogBulkActionProgressOptions,
} from "./job-event-stream";
import { headersToRecord } from "./authoring-client-transport";

export { ApiError } from "./api-error";
export type { CatalogBulkActionProgress, CatalogBulkActionProgressOptions } from "./job-event-stream";
export type {
  CatalogBulkReviewJob,
  CatalogIntegrationJob,
  CatalogPromotionActionOptions,
  CatalogPromotionConfirmation,
  CatalogPromotionPreviewOptions,
} from "../../../features/source-observations/ui/client-contracts";
export {
  CatalogItemPublicationApiError,
  type CatalogItemPublicationApiErrorCode,
} from "../../../features/catalog-items/ui/publication-api-error";

type CatalogAuthoringApiApp = ReturnType<typeof buildCatalogAuthoringApi>;

const DEFAULT_BASE_URL = "/api/catalog";

export interface CatalogApiClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  headers?: HeadersInit | (() => HeadersInit);
  credentials?: RequestCredentials;
}

export type CatalogAuthoringBulkJob<T = unknown> = Readonly<{
  jobId: string;
  kind: string;
  action: string;
  status: "queued" | "running" | "completed" | "failed";
  progress: CatalogBulkActionProgress;
  result: T | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}>;

function queryFromString(query: string) {
  return Object.fromEntries(new URLSearchParams(query).entries());
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    const publicationError = catalogItemPublicationApiError(response.status, errorBody);
    if (publicationError) {
      throw publicationError;
    }
    throw new ApiError(response.status, errorBody);
  }

  return attachResponseMetadata(await response.json(), response) as T;
}

function resolveHeaders(headers?: HeadersInit | (() => HeadersInit)) {
  return typeof headers === "function" ? headers() : headers;
}

export function createCatalogApiClient({
  baseUrl = DEFAULT_BASE_URL,
  fetch: providedFetch,
  headers: initialHeaders,
  credentials = "include",
}: CatalogApiClientOptions = {}) {
  const fetchImpl: typeof globalThis.fetch = (input, init) => (providedFetch ?? globalThis.fetch)(input, init);
  const configuredFetch: typeof globalThis.fetch = (input, init = {}) =>
    fetchImpl(input, {
      ...init,
      credentials: init.credentials ?? credentials,
    });
  const client = honoClientResource(
    hc<CatalogAuthoringApiApp>(baseUrl, {
      fetch: configuredFetch,
    }),
  );
  const headers = resolveHeaders(initialHeaders);

  const authoringTransport: CatalogAuthoringClientTransport = {
    headers,
    queryFromString,
    parseJsonResponse,
    waitForBulkJobResult: async <T>(response: Response, options: CatalogBulkActionProgressOptions) =>
      waitForAuthoringBulkJobResult<T>({
        baseUrl,
        fetch: configuredFetch,
        headers,
        onProgress: options.onProgress,
        signal: options.signal,
        job: await parseJsonResponse<CatalogAuthoringBulkJob<T>>(response),
      }),
  };

  const { listCatalogItems, getCatalogItem, ...catalogItemCommands } = createCatalogItemsClient({
    ...authoringTransport,
    items: client.items,
  });

  return {
    ...createDimensionsClient({ ...authoringTransport, dimensions: client.dimensions }),
    ...createFieldsClient({ ...authoringTransport, fields: client.fields }),
    ...createDisplayTemplatesClient({ ...authoringTransport, displayTemplates: client["display-templates"] }),
    ...createComponentsClient({ ...authoringTransport, components: client.components }),
    ...createBlueprintsClient({ ...authoringTransport, blueprints: client.blueprints }),
    ...createCategoriesClient({ ...authoringTransport, categories: client.categories }),
    ...createReferenceDataClient({
      ...authoringTransport,
      referenceTypes: client["reference-types"],
      referenceRecords: client["reference-records"],
    }),

    // Keep the existing Items read / Product Contents / Items command order.
    listCatalogItems,
    getCatalogItem,
    ...createProductContentsClient({ baseUrl, configuredFetch, headers, parseJsonResponse }),
    ...catalogItemCommands,

    ...createSourceObservationsClient({
      sourceObservations: client["source-observations"],
      baseUrl,
      configuredFetch,
      headers,
      queryFromString,
      parseJsonResponse,
    }),
    ...createScopeRegistryClient({
      scopeRecords: client["scope-records"],
      baseUrl,
      configuredFetch,
      headers,
      queryFromString,
      parseJsonResponse,
    }),
    ...createScopeSyncBatchesClient({ baseUrl, configuredFetch, headers, parseJsonResponse }),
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
    async getCatalogAttentionQueueReadModel<T>(query = ""): Promise<T> {
      const search = query ? `?${query}` : "";
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/attention-queue${search}`, {
        method: "GET",
        headers: headersToRecord(headers),
      });
      return parseJsonResponse<T>(response);
    },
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
    async dispatchCatalogAttentionQueueCommand<T>(input: {
      intent: "dismiss" | "defer" | "restore";
      itemKey: string;
      kind?: string;
      reason?: string;
      deferredUntil?: string;
      deferHours?: number;
    }): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/attention-queue/commands`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headersToRecord(headers),
        },
        body: JSON.stringify({
          intent: input.intent,
          itemKey: input.itemKey,
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          ...(input.deferredUntil !== undefined ? { deferredUntil: input.deferredUntil } : {}),
          ...(input.deferHours !== undefined ? { deferHours: input.deferHours } : {}),
        }),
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
    async listCatalogProviderRefreshSchedules<T>(): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/provider-scope-discovery/refresh-schedule`,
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
    async setCatalogProviderRefreshPaused<T>(input: {
      providerKey: string;
      paused: boolean;
      reason?: string | null;
    }): Promise<T> {
      const command = input.paused ? "pause" : "resume";
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/provider-scope-discovery/refresh-schedule/${encodeURIComponent(
          input.providerKey,
        )}/${command}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify(input.reason ? { reason: input.reason } : {}),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async runCatalogProviderRefreshNow<T>(providerKey: string): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/provider-scope-discovery/refresh-schedule/${encodeURIComponent(
          providerKey,
        )}/run`,
        {
          method: "POST",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
  };
}

export const api = createCatalogApiClient();

async function waitForAuthoringBulkJobResult<T>(input: {
  baseUrl: string;
  fetch: typeof globalThis.fetch;
  headers?: HeadersInit;
  job: CatalogAuthoringBulkJob<T>;
  onProgress?: (progress: CatalogBulkActionProgress) => void;
  signal?: AbortSignal;
}): Promise<T> {
  input.onProgress?.(input.job.progress);

  if (input.job.status === "completed" && input.job.result) {
    return input.job.result;
  }

  if (input.job.status === "failed") {
    throw new Error(input.job.errorMessage ?? "Catalog authoring bulk job failed.");
  }

  return streamJobEvents<CatalogAuthoringBulkJob<T>, T>({
    url: `${input.baseUrl.replace(/\/$/, "")}/bulk-authoring-jobs/${encodeURIComponent(input.job.jobId)}/events`,
    fetch: input.fetch,
    headers: input.headers,
    onProgress: input.onProgress ?? (() => {}),
    signal: input.signal,
    errorMessage: "Catalog authoring bulk job failed.",
  });
}
