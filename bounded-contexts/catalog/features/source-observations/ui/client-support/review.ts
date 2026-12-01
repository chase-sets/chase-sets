import { attachResponseMetadata } from "@chase-sets/http/responses";
import { ApiError } from "../../../../support/shell-support/api/api-error";
import { headersToRecord } from "../../../../support/shell-support/api/authoring-client-transport";
import {
  streamJobEvents,
  type CatalogBulkActionProgress,
  type CatalogBulkActionProgressOptions,
} from "../../../../support/shell-support/api/job-event-stream";
import type {
  CatalogBulkReviewJob,
  CatalogPromotionActionOptions,
  CatalogPromotionConfirmation,
  CatalogPromotionPreviewOptions,
} from "../client-contracts";
import { startIntegrationJob, streamIntegrationJob } from "./integration";
import type { SourceObservationClientTransport } from "./transport";

export function createSourceObservationReviewClient({
  sourceObservations,
  baseUrl,
  configuredFetch,
  headers,
  queryFromString,
  parseJsonResponse,
}: SourceObservationClientTransport) {
  async function dispatchCatalogMergeCandidateAction<T>(input: {
    baseUrl: string;
    fetch: typeof globalThis.fetch;
    headers?: HeadersInit;
    candidateId: string;
    action: "promote" | "split" | "update" | "ignore" | "defer";
    body: unknown;
  }): Promise<T> {
    const response = await input.fetch(
      `${input.baseUrl.replace(/\/$/, "")}/source-observations/admin/merge-candidates/${encodeURIComponent(
        input.candidateId,
      )}/${input.action}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headersToRecord(input.headers),
        },
        body: JSON.stringify(input.body),
      },
    );
    return parseJsonResponse<T>(response);
  }

  return {
    async listCatalogMergeCandidates<T>(query = ""): Promise<T> {
      const search = query ? `?${new URLSearchParams(queryFromString(query)).toString()}` : "";
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/merge-candidates${search}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async generateCatalogMergeCandidates<T>(body: unknown): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/merge-candidates/generate`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify(body),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async promoteCatalogMergeCandidate<T>(candidateId: string, body: unknown): Promise<T> {
      return dispatchCatalogMergeCandidateAction<T>({
        baseUrl,
        fetch: configuredFetch,
        headers,
        candidateId,
        action: "promote",
        body,
      });
    },
    async splitCatalogMergeCandidate<T>(candidateId: string, body: unknown): Promise<T> {
      return dispatchCatalogMergeCandidateAction<T>({
        baseUrl,
        fetch: configuredFetch,
        headers,
        candidateId,
        action: "split",
        body,
      });
    },
    async updateCatalogMergeCandidate<T>(candidateId: string, body: unknown): Promise<T> {
      return dispatchCatalogMergeCandidateAction<T>({
        baseUrl,
        fetch: configuredFetch,
        headers,
        candidateId,
        action: "update",
        body,
      });
    },
    async ignoreCatalogMergeCandidate<T>(candidateId: string, body: unknown): Promise<T> {
      return dispatchCatalogMergeCandidateAction<T>({
        baseUrl,
        fetch: configuredFetch,
        headers,
        candidateId,
        action: "ignore",
        body,
      });
    },
    async deferCatalogMergeCandidate<T>(candidateId: string, body: unknown): Promise<T> {
      return dispatchCatalogMergeCandidateAction<T>({
        baseUrl,
        fetch: configuredFetch,
        headers,
        candidateId,
        action: "defer",
        body,
      });
    },
    async bulkPromoteSourceObservations<T>(
      observationIds: string[],
      options: CatalogPromotionActionOptions = {},
    ): Promise<T> {
      const promoteAsDraft = options.promoteAsDraft === true;
      const previewToken = options.previewToken ?? null;
      const confirmation = options.confirmation ?? null;
      if (options.onProgress) {
        const job = await startBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          path: "/source-observations/bulk-promote/jobs",
          body: { observationIds, promoteAsDraft, previewToken, confirmation },
          errorMessage: "Bulk Source Observation promotion failed.",
        });
        return streamBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          jobId: job.jobId,
          onProgress: options.onProgress,
          signal: options.signal,
          errorMessage: "Bulk Source Observation promotion failed.",
        });
      }

      const response = await sourceObservations["bulk-promote"].$post({
        json: { observationIds, promoteAsDraft, previewToken, confirmation },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkPromoteSourceObservations<T>(
      scope: unknown,
      options: CatalogPromotionPreviewOptions = {},
    ): Promise<T> {
      const response = await sourceObservations["bulk-promote"].preview.$post({
        json: { scope, ...promotionPreviewBody(options) },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkPromoteSourceObservationIds<T>(
      observationIds: string[],
      options: CatalogPromotionPreviewOptions = {},
    ): Promise<T> {
      const response = await sourceObservations["bulk-promote"].preview.$post({
        json: { observationIds, ...promotionPreviewBody(options) },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async bulkPromoteSourceObservationsByScope<T>(
      scope: unknown,
      options: CatalogPromotionActionOptions = {},
    ): Promise<T> {
      const promoteAsDraft = options.promoteAsDraft === true;
      const previewToken = options.previewToken ?? null;
      const confirmation = options.confirmation ?? null;
      if (options.onProgress) {
        const job = await startBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          path: "/source-observations/bulk-promote/jobs",
          body: { scope, promoteAsDraft, previewToken, confirmation },
          errorMessage: "Bulk Source Observation promotion failed.",
        });
        return streamBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          jobId: job.jobId,
          onProgress: options.onProgress,
          signal: options.signal,
          errorMessage: "Bulk Source Observation promotion failed.",
        });
      }

      const response = await sourceObservations["bulk-promote"].$post({
        json: { scope, promoteAsDraft, previewToken, confirmation },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewReapplySourceObservations<T>(scope: unknown): Promise<T> {
      const response = await sourceObservations.reapply.preview.$post({
        json: { scope },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reapplySourceObservations<T>(
      observationIds: string[],
      options: CatalogBulkActionProgressOptions = {},
    ): Promise<T> {
      if (options.onProgress) {
        const job = await startBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          path: "/source-observations/reapply",
          body: { observationIds },
          errorMessage: "Source Observation reapply failed.",
        });
        return streamBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          jobId: job.jobId,
          onProgress: options.onProgress,
          signal: options.signal,
          errorMessage: "Source Observation reapply failed.",
        });
      }

      const response = await sourceObservations.reapply.$post({
        json: { observationIds },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async replaySourceObservations<T>(
      observationIds: string[],
      options: CatalogBulkActionProgressOptions = {},
    ): Promise<T> {
      const body = { observationIds, reapplyProfileMode: "original-source-profile" };
      if (options.onProgress) {
        const job = await startBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          path: "/source-observations/reapply",
          body,
          errorMessage: "Source Observation replay failed.",
        });
        return streamBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          jobId: job.jobId,
          onProgress: options.onProgress,
          signal: options.signal,
          errorMessage: "Source Observation replay failed.",
        });
      }

      const response = await sourceObservations.reapply.$post({
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reapplySourceObservationsByScope<T>(
      scope: unknown,
      options: CatalogBulkActionProgressOptions = {},
    ): Promise<T> {
      if (options.onProgress) {
        const job = await startIntegrationJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          action: "reapply",
          scope,
        });
        return streamIntegrationJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          jobId: job.jobId,
          onProgress: options.onProgress,
          signal: options.signal,
          errorMessage: "Source Observation reapply failed.",
        });
      }

      const response = await sourceObservations.reapply.$post({
        json: { scope },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async replaySourceObservationsByScope<T>(
      scope: unknown,
      options: CatalogBulkActionProgressOptions = {},
    ): Promise<T> {
      if (options.onProgress) {
        const job = await startIntegrationJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          action: "reapply",
          scope,
          reapplyProfileMode: "original-source-profile",
        });
        return streamIntegrationJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          jobId: job.jobId,
          onProgress: options.onProgress,
          signal: options.signal,
          errorMessage: "Source Observation replay failed.",
        });
      }

      const response = await sourceObservations.reapply.$post({
        json: { scope, reapplyProfileMode: "original-source-profile" },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async promoteSourceObservation<T>(id: string, options: Readonly<{ promoteAsDraft?: boolean }> = {}): Promise<T> {
      const response = await sourceObservations[":id"].promote.$post({
        param: { id },
        json: { promoteAsDraft: options.promoteAsDraft === true },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async rejectSourceObservation<T>(id: string, reason: string): Promise<T> {
      const response = await sourceObservations[":id"].reject.$post({
        param: { id },
        json: { reason },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async bulkRejectSourceObservations<T>(
      observationIds: string[],
      reason: string,
      options: CatalogBulkActionProgressOptions = {},
    ): Promise<T> {
      if (options.onProgress) {
        const job = await startBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          path: "/source-observations/bulk-reject/jobs",
          body: { observationIds, reason },
          errorMessage: "Bulk Source Observation rejection failed.",
        });
        return streamBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          jobId: job.jobId,
          onProgress: options.onProgress,
          signal: options.signal,
          errorMessage: "Bulk Source Observation rejection failed.",
        });
      }

      const response = await sourceObservations["bulk-reject"].$post({
        json: { observationIds, reason },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async bulkRejectSourceObservationsByScope<T>(
      scope: unknown,
      reason: string,
      options: CatalogBulkActionProgressOptions = {},
    ): Promise<T> {
      if (options.onProgress) {
        const job = await startBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          path: "/source-observations/bulk-reject/jobs",
          body: { scope, reason },
          errorMessage: "Bulk Source Observation rejection failed.",
        });
        return streamBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          jobId: job.jobId,
          onProgress: options.onProgress,
          signal: options.signal,
          errorMessage: "Bulk Source Observation rejection failed.",
        });
      }

      const response = await sourceObservations["bulk-reject"].$post({
        json: { scope, reason },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async deferSourceObservations<T>(
      observationIds: string[],
      reason: string,
      options: CatalogBulkActionProgressOptions = {},
    ): Promise<T> {
      if (options.onProgress) {
        const job = await startBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          path: "/source-observations/bulk-defer/jobs",
          body: { observationIds, reason },
          errorMessage: "Bulk Source Observation deferral failed.",
        });
        return streamBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          jobId: job.jobId,
          onProgress: options.onProgress,
          signal: options.signal,
          errorMessage: "Bulk Source Observation deferral failed.",
        });
      }

      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/source-observations/bulk-defer/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headersToRecord(headers),
        },
        body: JSON.stringify({ observationIds, reason }),
      });
      return parseJsonResponse<T>(response);
    },
    async deferSourceObservationsByScope<T>(
      scope: unknown,
      reason: string,
      options: CatalogBulkActionProgressOptions = {},
    ): Promise<T> {
      if (options.onProgress) {
        const job = await startBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          path: "/source-observations/bulk-defer/jobs",
          body: { scope, reason },
          errorMessage: "Bulk Source Observation deferral failed.",
        });
        return streamBulkJob<T>({
          baseUrl,
          fetch: configuredFetch,
          headers,
          jobId: job.jobId,
          onProgress: options.onProgress,
          signal: options.signal,
          errorMessage: "Bulk Source Observation deferral failed.",
        });
      }

      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/source-observations/bulk-defer/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headersToRecord(headers),
        },
        body: JSON.stringify({ scope, reason }),
      });
      return parseJsonResponse<T>(response);
    },
    async listActiveSourceObservationBulkJobs<T>(): Promise<T> {
      const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/source-observations/bulk-jobs/active`, {
        method: "GET",
        headers: headersToRecord(headers),
      });
      return parseJsonResponse<T>(response);
    },
    async enqueueCatalogMergeCandidateBulkJob<T>(
      kind: "merge-candidate-promote" | "merge-candidate-defer",
      scopeRecordId: string,
      reason: string | null,
    ): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/merge-candidate-bulk-jobs`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headersToRecord(headers),
          },
          body: JSON.stringify({ kind, scopeRecordId, reason }),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async listCatalogMergeCandidateBulkJobs<T>(input: {
      scopeRecordId: string;
      status: "active" | "completed";
      cursor?: string | null;
    }): Promise<T> {
      const query = new URLSearchParams({ scopeRecordId: input.scopeRecordId });
      if (input.status === "completed") {
        query.set("status", "completed");
      }
      if (input.cursor) {
        query.set("cursor", input.cursor);
      }
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/bulk-jobs/active?${query.toString()}`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
    async listFailedCatalogMergeCandidateBulkJobs<T>(scopeRecordId: string): Promise<T> {
      const query = new URLSearchParams({ scopeRecordId });
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/merge-candidate-bulk-jobs/failed?${query.toString()}`,
        { method: "GET", headers: headersToRecord(headers) },
      );
      return parseJsonResponse<T>(response);
    },
    async getSourceObservationPromotionOutcome<T>(jobId: string): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/source-observations/bulk-jobs/${encodeURIComponent(jobId)}/outcome`,
        {
          method: "GET",
          headers: headersToRecord(headers),
        },
      );
      return parseJsonResponse<T>(response);
    },
  };
}

function promotionPreviewBody(options: CatalogPromotionPreviewOptions): {
  promoteAsDraft: boolean;
  validationAfter: string | null;
  confirmation: CatalogPromotionConfirmation | null;
} {
  return {
    promoteAsDraft: options.promoteAsDraft === true,
    validationAfter: options.validationAfter ?? null,
    confirmation: options.confirmation ?? null,
  };
}

async function startBulkJob<T>(input: {
  baseUrl: string;
  path: string;
  fetch: typeof globalThis.fetch;
  headers?: HeadersInit;
  body: unknown;
  errorMessage: string;
}): Promise<CatalogBulkReviewJob<T>> {
  const response = await input.fetch(`${input.baseUrl.replace(/\/$/, "")}${input.path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headersToRecord(input.headers),
    },
    body: JSON.stringify(input.body),
  });

  if (!response.ok) {
    const errorBody = await response.json().catch(() => null);
    throw new ApiError(response.status, errorBody);
  }

  return attachResponseMetadata(await response.json(), response) as CatalogBulkReviewJob<T>;
}

async function streamBulkJob<T>(input: {
  baseUrl: string;
  fetch: typeof globalThis.fetch;
  headers?: HeadersInit;
  jobId: string;
  onProgress: (progress: CatalogBulkActionProgress) => void;
  signal?: AbortSignal;
  errorMessage: string;
}): Promise<T> {
  return streamJobEvents<CatalogBulkReviewJob<T>, T>({
    ...input,
    url: `${input.baseUrl.replace(/\/$/, "")}/source-observations/bulk-jobs/${encodeURIComponent(input.jobId)}/events`,
  });
}
