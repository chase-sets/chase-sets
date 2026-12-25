import type { HonoClientResource } from "@chase-sets/http/hono-client";
import { parseJsonResponse } from "../../../support/request-support/transport";
import type { RepricingPolicyListingTrace } from "../domain/fact";
import type { RepricingActivityFilter } from "./activity";
import type { createRepricingActivityServices } from "./activity-route";
import type { RepricingDryRun, RepricingDryRunBody } from "./dry-run";

export type RepricingActivityPage = Awaited<ReturnType<ReturnType<typeof createRepricingActivityServices>["activity"]>>;
export type RepricingActivityQuery = Readonly<{ filter?: RepricingActivityFilter; after?: string; limit?: number }>;

export function createRepricingEngineClient(policies: HonoClientResource, headers: HeadersInit | undefined) {
  const dryRuns = policies["dry-runs"];
  return {
    async startRepricingDryRun(body: RepricingDryRunBody & { replacingPolicyId?: string }): Promise<RepricingDryRun> {
      return parseJsonResponse(await dryRuns.$post({ json: body, header: headers }));
    },
    async getRepricingDryRun(dryRunId: string): Promise<RepricingDryRun> {
      return parseJsonResponse(await dryRuns[":dryRunId"].$get({ param: { dryRunId }, header: headers }));
    },
    async listRepricingDryRunTraces(dryRunId: string, after?: string): Promise<readonly RepricingPolicyListingTrace[]> {
      return parseJsonResponse(
        await dryRuns[":dryRunId"].traces.$get({
          param: { dryRunId },
          query: { limit: "100", ...(after ? { after } : {}) },
          header: headers,
        }),
      );
    },
    async listRepricingDryRuns(limit = 5): Promise<readonly RepricingDryRun[]> {
      return parseJsonResponse(await dryRuns.$get({ query: { limit: String(limit) }, header: headers }));
    },
    async listRepricingActivity(policyId: string, query: RepricingActivityQuery = {}): Promise<RepricingActivityPage> {
      return parseJsonResponse(
        await policies[":policyId"].activity.$get({
          param: { policyId },
          query: {
            ...(query.filter ? { filter: query.filter } : {}),
            ...(query.after ? { after: query.after } : {}),
            ...(query.limit ? { limit: String(query.limit) } : {}),
          },
          header: headers,
        }),
      );
    },
  };
}
