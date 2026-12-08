import type { WorkerHostRuntime } from "@chase-sets/platform-runtime/worker";
import { describe, expect, it, vi } from "vitest";
import type { AgentGrantRevocations, RevocationState } from "@chase-sets/identity/server";
import { bindAgentGrantPaymentInstrumentRevocation, type PaymentServices } from "@chase-sets/payments/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createAgentWebhookDispatchRunners } from "@chase-sets/auth/server";

describe("agent webhook worker runners", () => {
  it("recovery-isolation completes healthy work after a throwing operation", async () => {
    const context: EventStoreContext = {
      tenantId: "tnt_identity",
      audit: { performedByUserId: "usr_a", forAccountId: "acc_a" },
    };
    const states: RevocationState[] = ["poison", "healthy"].map((grantId) => ({
      operationId: "eea0342d-079b-460e-9dfe-06c42a0a8a70",
      accountId: "acc_a",
      grantId,
      revokedAt: "2026-10-12T00:00:00.000Z",
      phase: "identity-terminal",
      version: 2,
      effectContext: context,
      reason: "account_consent_revoked",
      provenance: "session",
    }));
    const phases = ["admitted", "identity-terminal", "payments-terminal", "webhook-excluded", "completed"] as const;
    const owner: Pick<AgentGrantRevocations, "pending" | "advance"> = {
      pending: async () => states.map((state) => ({ state, context })),
      advance: async (state) => {
        const next = { ...state, phase: phases[state.version], version: state.version + 1 };
        states[states.findIndex((item) => item.grantId === state.grantId)] = next;
        return next;
      },
    };
    const pool = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) };
    const runtime = {
      mountedContexts: [
        { contextName: "auth", pool },
        { contextName: "identity", pool },
      ],
      services: {
        identity: { agentGrantRevocations: owner },
        payments: {
          payments: {
            revokeSavedCheckoutInstrumentsForAgentGrant: async (input: { agentGrantId: string }) => {
              if (input.agentGrantId === "poison") throw new Error("synthetic-private-error");
              return { detached: 0, alreadyRemoved: 0, instrumentIds: [] };
            },
          },
        },
      },
    } as unknown as WorkerHostRuntime;
    const recovery = createAgentWebhookDispatchRunners({
      runtime,
      ports: { revokeAgentGrantPaymentInstruments: bindAgentGrantPaymentInstrumentRevocation(runtime.services) },
      config: { workerId: "worker_1" },
    }).find((runner) => runner.name === "auth.agent-grant-revocation-recovery")!;
    await expect(recovery.runOnce()).rejects.toThrow("agent_grant_revocation_recovery_pending");
    expect(states[0].phase).toBe("identity-terminal");
    expect(states[1].phase).toBe("completed");
  });
  it("agent-grant-revocation-floor restarts the composed missing-effect runner without reopening authority", async () => {
    const context: EventStoreContext = {
      tenantId: "tnt_identity",
      audit: { performedByUserId: "usr_a", forAccountId: "acc_a" },
    };
    let state: RevocationState = {
      operationId: "eea0342d-079b-460e-9dfe-06c42a0a8a70",
      accountId: "acc_a",
      grantId: "grant_a",
      revokedAt: "2026-10-12T00:00:00.000Z",
      phase: "identity-terminal",
      reason: "account_consent_revoked",
      provenance: "session",
      version: 2,
      effectContext: context,
    };
    const phases = ["admitted", "identity-terminal", "payments-terminal", "webhook-excluded", "completed"] as const;
    const owner: Pick<AgentGrantRevocations, "pending" | "advance"> = {
      pending: async () => (state.phase === "completed" ? [] : [{ state, context }]),
      advance: async () => (state = { ...state, phase: phases[state.version], version: state.version + 1 }),
    };
    const cleanup = vi
      .fn<PaymentServices["revokeSavedCheckoutInstrumentsForAgentGrant"]>()
      .mockRejectedValueOnce(new Error("synthetic_cleanup_loss"))
      .mockResolvedValue({ detached: 0, alreadyRemoved: 0, instrumentIds: [] });
    const paymentService = { revokeSavedCheckoutInstrumentsForAgentGrant: cleanup };
    const pool = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) };
    const runtime = {
      mountedContexts: [
        { contextName: "auth", pool },
        { contextName: "identity", pool },
      ],
      services: {
        identity: { agentGrantRevocations: owner },
        payments: { payments: paymentService },
      },
    } as unknown as WorkerHostRuntime;
    const recovery = () =>
      createAgentWebhookDispatchRunners({
        runtime,
        ports: { revokeAgentGrantPaymentInstruments: bindAgentGrantPaymentInstrumentRevocation(runtime.services) },
        config: { workerId: "worker_1" },
      }).find((runner) => runner.name === "auth.agent-grant-revocation-recovery")!;
    await expect(recovery().runOnce()).rejects.toThrow("agent_grant_revocation_recovery_pending");
    expect(state.phase).toBe("identity-terminal");
    expect(await recovery().runOnce()).toMatchObject({ processed: 1 });
    expect(state.phase).toBe("completed");
    expect(await recovery().runOnce()).toMatchObject({ processed: 0 });
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(cleanup.mock.contexts[0]).toBe(paymentService);
    expect(cleanup.mock.contexts[1]).toBe(paymentService);
    expect(cleanup).toHaveBeenLastCalledWith(
      { accountId: "acc_a", agentGrantId: "grant_a", revokedAt: state.revokedAt, operationId: state.operationId },
      context,
    );
  });
  it.each([
    ["unmounted Payments", {}],
    ["no nested Payments service", { payments: {} }],
    ["no revocation capability", { payments: { payments: {} } }],
  ])("keeps dispatch without recovery for %s", (_description, serviceEntries) => {
    const runtime: WorkerHostRuntime = {
      ...createRuntimeWithAuth(),
      services: { ...serviceEntries, identity: { agentGrantRevocations: { pending: vi.fn() } } },
    };
    const revokeAgentGrantPaymentInstruments = bindAgentGrantPaymentInstrumentRevocation(runtime.services);
    expect(revokeAgentGrantPaymentInstruments).toBeUndefined();
    const runners = createAgentWebhookDispatchRunners({
      runtime,
      ports: { revokeAgentGrantPaymentInstruments },
      config: { workerId: "worker_1" },
    });
    expect(runners.map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: "auth.agent-webhook-dispatcher", kind: "job" },
    ]);
  });
  it("registers the Auth agent webhook dispatcher as a platform-worker job", () => {
    const runners = createAgentWebhookDispatchRunners({
      runtime: createRuntimeWithAuth(),
      config: { workerId: "worker_1" },
    });

    expect(runners).toHaveLength(1);
    expect(runners[0]).toMatchObject({
      name: "auth.agent-webhook-dispatcher",
      kind: "job",
    });
  });

  it("does not register the dispatcher when Auth is not mounted", () => {
    const runtime = {
      mountedContexts: [],
      services: {},
      projectionGroups: [],
      subscriptionRunners: [],
    } as unknown as WorkerHostRuntime;

    expect(createAgentWebhookDispatchRunners({ runtime: runtime, config: { workerId: "worker_1" } })).toEqual([]);
  });
});

function createRuntimeWithAuth(): WorkerHostRuntime {
  const fail = () => {
    throw new Error("agent webhook runner registration test must not query the database");
  };

  return {
    mountedContexts: [
      {
        contextName: "auth",
        services: {},
        module: {} as never,
        pool: {
          query: fail,
          connect: fail,
        } as never,
        projectionHandlerSets: [],
      },
    ],
    services: {},
    projectionGroups: [],
    subscriptionRunners: [],
  } as unknown as WorkerHostRuntime;
}
