import type { HonoClientResource } from "@chase-sets/http/hono-client";
import { parseJsonResponse, pricingWriteHeaders } from "../../../support/request-support/transport";
import type { BulkRepriceJobStatus } from "./runtime";

export function createBulkRepriceClient(bulkReprice: HonoClientResource, headers: HeadersInit | undefined) {
  return {
    /** With an attempt key, an identical resend returns the first job and changed rows are refused (409). */
    async createBulkRepriceJob(
      body: Readonly<{ csvText?: string; sourceFilename?: string | null }>,
      idempotencyKey?: string,
    ): Promise<BulkRepriceJobStatus> {
      return parseJsonResponse(
        await bulkReprice.$post({
          json: body,
          header: idempotencyKey ? pricingWriteHeaders(headers, idempotencyKey) : headers,
        }),
      );
    },
    /** Whether Pricing has bulk reprice on (its route tree answers 404 while it is off). */
    async isBulkRepriceAvailable(): Promise<boolean> {
      const response = await bulkReprice.$get({ header: headers });
      if (response.status === 404) {
        await response.body?.cancel();
        return false;
      }
      await parseJsonResponse(response);
      return true;
    },
    async getBulkRepriceJob(jobId: string): Promise<BulkRepriceJobStatus> {
      return parseJsonResponse(await bulkReprice.jobs[":jobId"].$get({ param: { jobId }, header: headers }));
    },
    async cancelBulkRepriceJob(jobId: string): Promise<BulkRepriceJobStatus> {
      return parseJsonResponse(
        await bulkReprice.jobs[":jobId"].cancel.$post({ param: { jobId }, json: {}, header: headers }),
      );
    },
  };
}
