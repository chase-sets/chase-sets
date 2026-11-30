import type { BulkLifecycleProgressOptions } from "../ui/bulk-lifecycle-actions";

export interface CatalogAuthoringClientTransport {
  headers?: HeadersInit;
  queryFromString: (query: string) => Record<string, string>;
  parseJsonResponse: <T>(response: Response) => Promise<T>;
  waitForBulkJobResult: <T>(response: Response, options: BulkLifecycleProgressOptions) => Promise<T>;
}
