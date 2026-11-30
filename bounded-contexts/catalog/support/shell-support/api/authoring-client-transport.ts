import type { BulkLifecycleProgressOptions } from "../ui/bulk-lifecycle-actions";

export interface CatalogAuthoringClientTransport {
  headers?: HeadersInit;
  queryFromString: (query: string) => Record<string, string>;
  parseJsonResponse: <T>(response: Response) => Promise<T>;
  waitForBulkJobResult: <T>(response: Response, options: BulkLifecycleProgressOptions) => Promise<T>;
}

export function headersToRecord(headers?: HeadersInit): Record<string, string> {
  if (!headers) {
    return {};
  }

  if (headers instanceof Headers) {
    return Object.fromEntries(headers.entries());
  }

  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }

  return headers;
}
