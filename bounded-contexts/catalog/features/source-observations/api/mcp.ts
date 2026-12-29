import type { ResolvedActor } from "@chase-sets/auth-context";
import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import type { McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import type { CatalogMergeCandidateBulkJobServices, SourceObservationReadServices } from "./runtime";
import { sourceObservationListParamsFromRecord } from "./route-modules/source-observation-review-routes";

export type SourceObservationsMcpHandlers = Readonly<{ toolHandlers: Readonly<Record<string, McpToolHandler>> }>;
function operator(actor: ResolvedActor | null, permission = "catalog.view"): ResolvedActor {
  if (!actor || actor.roleKey !== "platform-admin" || !actor.permissions.includes(permission)) {
    throw new Error(`Missing required operator permission: ${permission}.`);
  }
  return actor;
}
function required(args: Readonly<Record<string, unknown>>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required.`);
  return value.trim();
}
export function createSourceObservationsMcpHandlers(
  services: SourceObservationReadServices &
    Pick<
      CatalogMergeCandidateBulkJobServices,
      | "cancelCatalogMergeCandidateBulkJob"
      | "listActiveCatalogMergeCandidateBulkJobs"
      | "listFailedCatalogMergeCandidateBulkJobs"
    >,
): SourceObservationsMcpHandlers {
  const list: McpToolHandler = async ({ actor, arguments: args }) => {
    operator(actor);
    const result = await services.listSourceObservations(sourceObservationListParamsFromRecord(args));
    const items = result.items.map((item) => ({ ...item, syncRunId: item.sync_run_id }));
    return { items, total: result.total, count: items.length };
  };
  const listJobs: McpToolHandler = async ({ actor, arguments: args }) => {
    const context = createActorEventStoreContext(operator(actor));
    const scopeRecordId = required(args, "scopeRecordId");
    const active = await services.listActiveCatalogMergeCandidateBulkJobs({ context, scopeRecordId });
    const ended = await services.listFailedCatalogMergeCandidateBulkJobs({ context, scopeRecordId });
    const items = [...active, ...ended];
    return { items, count: items.length };
  };
  const cancelJob: McpToolHandler = async ({ actor, arguments: args }) => {
    const context = createActorEventStoreContext(operator(actor, "catalog.manage"));
    const job = await services.cancelCatalogMergeCandidateBulkJob({ jobId: required(args, "jobId"), context });
    if (!job) throw new Error("Candidate review job not found.");
    if (job.status !== "cancelled") throw new Error(`Candidate review job already ended as ${job.status}.`);
    return job;
  };
  return {
    toolHandlers: {
      "catalog.list-source-observations": list,
      "catalog.list-merge-candidate-bulk-jobs": listJobs,
      "catalog.cancel-merge-candidate-bulk-job": cancelJob,
    },
  };
}
