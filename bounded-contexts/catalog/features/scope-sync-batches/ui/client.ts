import {
  headersToRecord,
  type CatalogAuthoringClientTransport,
} from "../../../support/shell-support/api/authoring-client-transport";
import type { CountCaptureLifecycle } from "../api/count-capture-lifecycle";

function captureHeaders(headers?: HeadersInit): Record<string, string> {
  return { ...headersToRecord(headers), "x-catalog-count-capture": "1" };
}

export function createScopeSyncBatchesClient({
  baseUrl,
  configuredFetch,
  headers,
  parseJsonResponse,
}: Pick<CatalogAuthoringClientTransport, "headers" | "parseJsonResponse"> & {
  baseUrl: string;
  configuredFetch: typeof globalThis.fetch;
}) {
  async function scopeSyncBatchRequest<T>(requestHeaders: HeadersInit | undefined, path: string, body?: unknown) {
    const multipart = body instanceof FormData;
    const response = await configuredFetch(`${baseUrl.replace(/\/$/, "")}/scope-sync-batches${path}`, {
      method: "POST",
      headers: { ...(multipart ? {} : { "content-type": "application/json" }), ...headersToRecord(requestHeaders) },
      ...(body === undefined ? {} : { body: multipart ? body : JSON.stringify(body) }),
    });
    return parseJsonResponse<T>(response);
  }

  return {
    async previewScopeSyncBatch<T>(input: unknown): Promise<T> {
      return scopeSyncBatchRequest<T>(headers, "/preview", input);
    },
    async quoteScopeSyncCounts<T>(input: unknown): Promise<T> {
      return scopeSyncBatchRequest<T>(headers, "/counts/quote", input);
    },
    async acquireScopeSyncCounts<T>(input: unknown): Promise<T> {
      return scopeSyncBatchRequest<T>(headers, "/counts/acquire", input);
    },
    // Staging count-capture steps, each sent with the explicit capture marker.
    async captureScopeSyncCountBaseline(
      input: Readonly<{ scopeRecordId: string; authority: unknown }>,
    ): Promise<Awaited<ReturnType<CountCaptureLifecycle["baseline"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/count-capture/baseline", input);
    },
    async captureScopeSyncCountInitialNotice(): Promise<Awaited<ReturnType<CountCaptureLifecycle["initialNotice"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/count-capture/initial-notice", {});
    },
    async captureScopeSyncCountUsage(): Promise<Awaited<ReturnType<CountCaptureLifecycle["usage"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/count-capture/usage", {});
    },
    async quoteScopeSyncCaptureCounts(
      input: Parameters<CountCaptureLifecycle["quote"]>[1],
    ): Promise<Awaited<ReturnType<CountCaptureLifecycle["quote"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/counts/quote", input);
    },
    async readBackScopeSyncCaptureQuote(): Promise<Awaited<ReturnType<CountCaptureLifecycle["quoteReadback"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/count-capture/quote-readback", {});
    },
    async recordScopeSyncCaptureFinalNotice(): Promise<Awaited<ReturnType<CountCaptureLifecycle["finalNotice"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/count-capture/final-notice", {});
    },
    async acquireScopeSyncCaptureCounts(
      input: Parameters<CountCaptureLifecycle["acquire"]>[1],
    ): Promise<Awaited<ReturnType<CountCaptureLifecycle["acquire"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/counts/acquire", input);
    },
    async previewScopeSyncCountCapture(
      input: Parameters<CountCaptureLifecycle["preview"]>[1],
    ): Promise<Awaited<ReturnType<CountCaptureLifecycle["preview"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/preview", input);
    },
    async preConfirmScopeSyncCountCapture(
      input: Parameters<CountCaptureLifecycle["preConfirm"]>[1],
    ): Promise<Awaited<ReturnType<CountCaptureLifecycle["preConfirm"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/count-capture/pre-confirm", input);
    },
    async freezeScopeSyncCountCapture(
      input: Parameters<CountCaptureLifecycle["freeze"]>[1],
    ): Promise<Awaited<ReturnType<CountCaptureLifecycle["freeze"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/count-capture/freeze", input);
    },
    async completeScopeSyncCountCapture(
      input: Parameters<CountCaptureLifecycle["complete"]>[1],
    ): Promise<Awaited<ReturnType<CountCaptureLifecycle["complete"]>>> {
      return scopeSyncBatchRequest(captureHeaders(headers), "/count-capture/complete", input);
    },
    async getScopeSyncCountQuote<T>(quoteId: string): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/scope-sync-batches/counts/quote/${encodeURIComponent(quoteId)}`,
        { method: "GET", headers: headersToRecord(headers) },
      );
      return parseJsonResponse<T>(response);
    },
    async resolveHeldSetExport<T>(file: File): Promise<T> {
      const formData = new FormData();
      formData.set("file", file);
      return scopeSyncBatchRequest<T>(headers, "/resolve-held-sets", formData);
    },
    async confirmScopeSyncBatch<T>(input: unknown): Promise<T> {
      return scopeSyncBatchRequest<T>(headers, "/confirm", input);
    },
    async getScopeSyncBatch<T>(batchId: string): Promise<T> {
      const response = await configuredFetch(
        `${baseUrl.replace(/\/$/, "")}/scope-sync-batches/${encodeURIComponent(batchId)}`,
        { method: "GET", headers: headersToRecord(headers) },
      );
      return parseJsonResponse<T>(response);
    },
    async cancelScopeSyncBatch<T>(batchId: string): Promise<T> {
      return scopeSyncBatchRequest<T>(headers, `/${encodeURIComponent(batchId)}/cancel`);
    },
    async resumeScopeSyncBatch<T>(batchId: string): Promise<T> {
      return scopeSyncBatchRequest<T>(headers, `/${encodeURIComponent(batchId)}/resume`);
    },
    async retryScopeSyncBatchUnit<T>(batchId: string, scopeRecordId: string): Promise<T> {
      return scopeSyncBatchRequest<T>(
        headers,
        `/${encodeURIComponent(batchId)}/units/${encodeURIComponent(scopeRecordId)}/retry`,
      );
    },
  };
}
