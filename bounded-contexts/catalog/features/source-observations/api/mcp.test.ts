import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { flattenAvailableMcpTools } from "@chase-sets/platform-runtime/mcp-contracts";
import { createSourceObservationsMcpHandlers } from "./mcp";

const operator = {
  sessionId: "sess_operator",
  tenantId: "tenant",
  userId: "user_operator",
  accountId: "account_operator",
  membershipId: "membership",
  roleKey: "platform-admin",
  permissions: ["catalog.view", "catalog.manage"],
} satisfies ResolvedActor;
const viewer = { ...operator, permissions: ["catalog.view"] } satisfies ResolvedActor;
const owner = { ...operator, roleKey: "owner" } satisfies ResolvedActor;
const listTool = "catalog.list-merge-candidate-bulk-jobs";
const cancelTool = "catalog.cancel-merge-candidate-bulk-job";

function harness(cancelled: unknown = { jobId: "job_1", status: "cancelled", cancellation: { done: 1, left: 2 } }) {
  const services = {
    listSourceObservations: vi.fn(),
    listActiveCatalogMergeCandidateBulkJobs: vi.fn(async () => [{ jobId: "job_running" }]),
    listFailedCatalogMergeCandidateBulkJobs: vi.fn(async () => [{ jobId: "job_cancelled" }]),
    cancelCatalogMergeCandidateBulkJob: vi.fn(async () => cancelled),
  };
  const handlers = createSourceObservationsMcpHandlers(
    services as unknown as Parameters<typeof createSourceObservationsMcpHandlers>[0],
  ).toolHandlers;
  const call = async (name: string, actor: ResolvedActor | null, args: Record<string, unknown>) =>
    handlers[name]!({ actor, arguments: args } as never);
  return { services, call };
}

const operatorContext = expect.objectContaining({
  audit: expect.objectContaining({ performedByUserId: "user_operator", forAccountId: "account_operator" }),
});

describe("merge candidate bulk job MCP handlers", () => {
  it("cancels a job as the calling operator", async () => {
    const h = harness();
    await expect(h.call(cancelTool, operator, { jobId: " job_1 " })).resolves.toMatchObject({
      status: "cancelled",
      cancellation: { done: 1, left: 2 },
    });
    expect(h.services.cancelCatalogMergeCandidateBulkJob).toHaveBeenCalledWith({
      jobId: "job_1",
      context: operatorContext,
    });
  });

  it("reports a missing job and one that already ended", async () => {
    await expect(harness(null).call(cancelTool, operator, { jobId: "job_1" })).rejects.toThrow("not found");
    await expect(
      harness({ jobId: "job_1", status: "completed" }).call(cancelTool, operator, { jobId: "job_1" }),
    ).rejects.toThrow("already ended as completed");
  });

  it("lists running and ended jobs of a scope", async () => {
    const h = harness();
    await expect(h.call(listTool, viewer, { scopeRecordId: "scope_1" })).resolves.toEqual({
      items: [{ jobId: "job_running" }, { jobId: "job_cancelled" }],
      count: 2,
    });
    expect(h.services.listActiveCatalogMergeCandidateBulkJobs).toHaveBeenCalledWith({
      scopeRecordId: "scope_1",
      context: operatorContext,
    });
  });

  it("needs the permission that starts a job to cancel one, and an operator for both", async () => {
    const h = harness();
    await expect(h.call(cancelTool, viewer, { jobId: "job_1" })).rejects.toThrow("catalog.manage");
    for (const actor of [owner, null]) {
      await expect(h.call(cancelTool, actor, { jobId: "job_1" })).rejects.toThrow("catalog.manage");
      await expect(h.call(listTool, actor, { scopeRecordId: "scope_1" })).rejects.toThrow("catalog.view");
    }
    await expect(h.call(cancelTool, operator, {})).rejects.toThrow("jobId is required");
    await expect(h.call(listTool, operator, { scopeRecordId: " " })).rejects.toThrow("scopeRecordId is required");
    expect(h.services.cancelCatalogMergeCandidateBulkJob).not.toHaveBeenCalled();
  });

  it("publishes both tools and says a batch cancel does not stop a promotion", () => {
    const tools = new Map(flattenAvailableMcpTools().map((tool) => [tool.name, tool]));
    expect(tools.has(listTool)).toBe(true);
    expect(tools.has(cancelTool)).toBe(true);
    expect(tools.get("catalog.cancel-scope-sync-batch")?.description).toContain(cancelTool);
  });
});
