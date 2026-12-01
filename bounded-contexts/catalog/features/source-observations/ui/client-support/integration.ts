import { attachResponseMetadata } from "@chase-sets/http/responses";
import { ApiError } from "../../../../support/shell-support/api/api-error";
import { headersToRecord } from "../../../../support/shell-support/api/authoring-client-transport";
import {
  streamJobEvents,
  type CatalogBulkActionProgress,
  type CatalogBulkActionProgressOptions,
} from "../../../../support/shell-support/api/job-event-stream";
import type { CatalogIntegrationJob } from "../client-contracts";
import type { SourceObservationClientTransport } from "./transport";

export function createSourceObservationIntegrationClient({
  baseUrl,
  configuredFetch,
  headers,
  parseJsonResponse,
}: SourceObservationClientTransport) {
  async function sourceObservationIntegrationJobLifecycleCommand<T>(input: {
    baseUrl: string;
    fetch: typeof globalThis.fetch;
    headers?: HeadersInit;
    jobId: string;
    command: "retry" | "resume" | "cancel";
  }): Promise<T> {
    const response = await input.fetch(
      `${input.baseUrl.replace(/\/$/, "")}/source-observations/integration-jobs/${encodeURIComponent(input.jobId)}/${
        input.command
      }`,
      {
        method: "POST",
        headers: headersToRecord(input.headers),
      },
    );
    return parseJsonResponse<T>(response);
  }

  return {
    async enqueueSourceObservationIntegrationJob<T>(
      action: "import" | "reapply",
      scope: unknown,
      options: { reapplyProfileMode?: "original-source-profile" | "current-active-profile" | null } = {},
    ): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/source-observations/integration-jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headersToRecord(headers),
        },
        body: JSON.stringify({
          action,
          scope,
          ...(action === "reapply" && options.reapplyProfileMode !== undefined
            ? { reapplyProfileMode: options.reapplyProfileMode }
            : {}),
        }),
      });
      return parseJsonResponse<T>(response);
    },
    async previewSourceObservationIntegrationImport<T>(scope: unknown): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/integration-jobs/preview`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify({
            action: "import",
            scope,
          }),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async previewCatalogSyncScope<T>(scope: unknown): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/catalog-sync-scope/preview`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify({ scope }),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async enqueueCatalogSyncRun<T>(scope: unknown): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/catalog-sync-scope/runs`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify({ scope }),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async getCatalogSyncRun<T>(syncRunId: string): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/catalog-sync-scope/runs/${encodeURIComponent(syncRunId)}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async getCatalogSyncScopeState<T>(scope: unknown): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/catalog-sync-scope/state`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify({ scope }),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async retrySourceObservationIntegrationJob<T>(jobId: string): Promise<T> {
      return sourceObservationIntegrationJobLifecycleCommand<T>({
        baseUrl,
        fetch: configuredFetch,
        headers,
        jobId,
        command: "retry",
      });
    },
    async resumeSourceObservationIntegrationJob<T>(jobId: string): Promise<T> {
      return sourceObservationIntegrationJobLifecycleCommand<T>({
        baseUrl,
        fetch: configuredFetch,
        headers,
        jobId,
        command: "resume",
      });
    },
    async cancelSourceObservationIntegrationJob<T>(jobId: string): Promise<T> {
      return sourceObservationIntegrationJobLifecycleCommand<T>({
        baseUrl,
        fetch: configuredFetch,
        headers,
        jobId,
        command: "cancel",
      });
    },
    async listActiveSourceObservationIntegrationJobs<T>(): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/integration-jobs/active`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async watchSourceObservationIntegrationJob<T>(
      jobId: string,
      options: CatalogBulkActionProgressOptions = {},
    ): Promise<T> {
      return streamIntegrationJob<T>({
        baseUrl,
        fetch: configuredFetch,
        headers,
        jobId,
        onProgress: options.onProgress ?? (() => {}),
        signal: options.signal,
        errorMessage: "Source Observation integration job failed.",
      });
    },
  };
}

export async function startIntegrationJob<T>(input: {
  baseUrl: string;
  fetch: typeof globalThis.fetch;
  headers?: HeadersInit;
  action: "import" | "reapply";
  scope: unknown;
  reapplyProfileMode?: "original-source-profile" | "current-active-profile" | null;
}): Promise<CatalogIntegrationJob<T>> {
  const response = await input.fetch(`${input.baseUrl.replace(/\/$/, "")}/source-observations/integration-jobs`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headersToRecord(input.headers),
    },
    body: JSON.stringify({
      action: input.action,
      scope: input.scope,
      ...(input.reapplyProfileMode !== undefined ? { reapplyProfileMode: input.reapplyProfileMode } : {}),
    }),
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    throw new ApiError(response.status, errorBody);
  }

  return attachResponseMetadata(await response.json(), response) as CatalogIntegrationJob<T>;
}

export async function streamIntegrationJob<T>(input: {
  baseUrl: string;
  fetch: typeof globalThis.fetch;
  headers?: HeadersInit;
  jobId: string;
  onProgress: (progress: CatalogBulkActionProgress) => void;
  signal?: AbortSignal;
  errorMessage: string;
}): Promise<T> {
  return streamJobEvents<CatalogIntegrationJob<T>, T>({
    ...input,
    url: `${input.baseUrl.replace(/\/$/, "")}/source-observations/integration-jobs/${encodeURIComponent(input.jobId)}/events`,
  });
}
