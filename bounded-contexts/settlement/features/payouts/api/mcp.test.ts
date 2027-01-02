import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { McpRequestProtocolContext } from "@chase-sets/platform-runtime/mcp";
import { createSettlementPayoutMcpHandlers } from "./mcp";
import { PayoutDestinationUnavailableError } from "./payout-request-lifecycle";
import type { PayoutServices } from "./runtime";

const actor = {
  sessionId: "sess_1",
  tenantId: "tnt_1",
  userId: "usr_1",
  accountId: "acc_1",
  membershipId: "mem_1",
  roleKey: "manager",
  permissions: ["payouts.view", "payouts.request"],
} satisfies ResolvedActor;

const protocol = {
  protocolVersion: "2025-06-18",
  stateless: false,
  clientInfo: null,
  clientCapabilities: null,
} satisfies McpRequestProtocolContext;

function mcpRequest(arguments_: Record<string, unknown>, requestActor: ResolvedActor = actor) {
  return {
    actor: requestActor,
    tool: null as never,
    arguments: arguments_,
    request: new Request("https://api.test/mcp"),
    protocol,
  };
}

function payoutRow(overrides: Record<string, unknown> = {}) {
  return {
    payout_id: "pyo_1",
    account_id: "acc_1",
    amount: "25.00",
    requested_amount: "25.00",
    fee_amount: "0.32",
    net_amount: "24.68",
    currency_code: "usd",
    destination_reference: null,
    note: "Requested by agent",
    status: "in-transit",
    provider_transfer_reference: "tr_1",
    provider_payout_reference: "po_1",
    provider_status: "pending",
    provider_failure_code: null,
    provider_failure_message: null,
    requested_at: "2026-07-08T00:00:00.000Z",
    updated_at: "2026-07-08T00:00:00.000Z",
    sent_at: "2026-07-08T00:00:00.000Z",
    completed_at: null,
    failed_at: null,
    failure_reason: null,
    last_provider_event_at: null,
    last_reconciled_at: null,
    retry_count: 0,
    next_retry_at: null,
    retry_reason: null,
    ...overrides,
  };
}

function services(): PayoutServices {
  const summary = {
    completeness: { kind: "complete" as const, total: 1 },
    next_payout: null,
    blocked_payouts: [],
    availability: {
      can_request: true,
      unavailable_reasons: [],
      unavailable_reason_details: [],
    },
  };
  return {
    listPayouts: vi.fn(async () => ({ items: [payoutRow()], total: 1 })),
    getPayoutSummary: vi.fn(async ({ canRequestPayouts }: { canRequestPayouts: boolean }) => ({
      items: [payoutRow()],
      total: 1,
      count: 1,
      ...summary,
      availability: canRequestPayouts
        ? summary.availability
        : {
            can_request: false,
            unavailable_reasons: ["payout-request-permission-required"],
            unavailable_reason_details: [],
          },
    })),
    getPayout: vi.fn(async (payoutId, accountId) => payoutRow({ payout_id: payoutId, account_id: accountId })),
    requestPayout: vi.fn(async (params) => ({
      payoutId: "pyo_1" as never,
      version: 3,
      payout: payoutRow({ account_id: params.accountId, amount: params.amount }),
    })),
  } as unknown as PayoutServices;
}

describe("settlement payout MCP handlers", () => {
  it("lists and reads account payouts by natural key", async () => {
    const fakeServices = services();
    const handlers = createSettlementPayoutMcpHandlers(fakeServices);

    const list = await handlers.toolHandlers["settlement.list-payouts"]?.(
      mcpRequest({ accountId: "acc_1", limit: 10, offset: 5 }),
    );
    const get = await handlers.toolHandlers["settlement.get-payout"]?.(
      mcpRequest({ accountId: "acc_1", payoutId: "pyo_1" }),
    );

    expect(list).toMatchObject({ accountId: "acc_1", total: 1, count: 1 });
    expect(get).toMatchObject({
      accountId: "acc_1",
      payout: { payout_id: "pyo_1", requested_amount: "25.00", fee_amount: "0.32", net_amount: "24.68" },
    });
    expect(fakeServices.listPayouts).toHaveBeenCalledWith({ accountId: "acc_1", limit: 10, offset: 5 });
    expect(fakeServices.getPayoutSummary).toHaveBeenCalledWith({ accountId: "acc_1", canRequestPayouts: true });
    expect(fakeServices.getPayout).toHaveBeenCalledWith("pyo_1", "acc_1");
  });

  it("returns the additive summary contract without granting request authority", async () => {
    const fakeServices = services();
    const handlers = createSettlementPayoutMcpHandlers(fakeServices);
    const result = await handlers.toolHandlers["settlement.list-payouts"]?.(
      mcpRequest({ accountId: "acc_1" }, { ...actor, permissions: ["payouts.view"] }),
    );
    expect(result).toMatchObject({
      completeness: { kind: "complete" },
      availability: { can_request: false, unavailable_reasons: ["payout-request-permission-required"] },
    });
    expect(fakeServices.getPayoutSummary).toHaveBeenCalledWith({ accountId: "acc_1", canRequestPayouts: false });
  });

  it("requests payouts through Settlement and returns an MCP write receipt", async () => {
    const fakeServices = services();
    const handlers = createSettlementPayoutMcpHandlers(fakeServices);

    const result = await handlers.toolHandlers["settlement.request-payout"]?.(
      mcpRequest({
        accountId: "acc_1",
        amount: "25.00",
        reason: "Agent requested payout.",
        idempotencyKey: "idem_1",
      }),
    );

    expect(result).toMatchObject({
      accountId: "acc_1",
      id: "pyo_1",
      payoutId: "pyo_1",
      version: 3,
      status: "in-transit",
      resourceUri: "chase-sets://settlement/acc_1/payouts/pyo_1",
      payout: { requested_amount: "25.00", fee_amount: "0.32", net_amount: "24.68" },
    });
    expect(fakeServices.requestPayout).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_1",
        amount: "25.00",
        note: "Agent requested payout.",
        actorUserId: "usr_1",
        idempotencyKey: "idem_1",
      }),
      expect.objectContaining({
        audit: {
          performedByUserId: "usr_1",
          forAccountId: "acc_1",
        },
      }),
    );
  });

  it("gives an agent the seller's reason for a failure, not the provider's code or words", async () => {
    const failed = payoutRow({
      status: "failed",
      provider_failure_code: "account_closed",
      provider_failure_message: "Provider words for acct_123.",
      failure_reason: "Provider words for acct_123.",
    });
    const handlers = createSettlementPayoutMcpHandlers({
      ...services(),
      listPayouts: vi.fn(async () => ({ items: [failed], total: 1 })),
      getPayout: vi.fn(async () => failed),
      requestPayout: vi.fn(async () => ({ payoutId: "pyo_1", version: 3, payout: failed })),
    } as unknown as PayoutServices);
    const shown = {
      provider_failure_code: null,
      provider_failure_message: null,
      failure_reason: "The bank account is closed.",
    };

    await expect(
      handlers.toolHandlers["settlement.list-payouts"]?.(mcpRequest({ accountId: "acc_1" })),
    ).resolves.toMatchObject({ items: [shown] });
    await expect(
      handlers.toolHandlers["settlement.get-payout"]?.(mcpRequest({ accountId: "acc_1", payoutId: "pyo_1" })),
    ).resolves.toMatchObject({ payout: shown });
    await expect(
      handlers.toolHandlers["settlement.request-payout"]?.(
        mcpRequest({ accountId: "acc_1", amount: "25.00", idempotencyKey: "idem_1" }),
      ),
    ).resolves.toMatchObject({ payout: shown });
    await expect(
      handlers.resourceHandlers["chase-sets://settlement/{accountId}/payouts/{payoutId}"]?.({
        actor,
        resource: null as never,
        uri: "chase-sets://settlement/acc_1/payouts/pyo_1",
        request: new Request("https://api.test/mcp"),
        protocol,
      }),
    ).resolves.toMatchObject(shown);
  });

  it("asks an agent for a new key when the payout destination can't be read, because the refusal is kept", async () => {
    const requestPayout = vi.fn(async () => {
      throw new PayoutDestinationUnavailableError();
    });
    await expect(
      createSettlementPayoutMcpHandlers({ ...services(), requestPayout }).toolHandlers["settlement.request-payout"]?.(
        mcpRequest({ accountId: "acc_1", amount: "25.00", idempotencyKey: "idem_1" }),
      ),
    ).rejects.toThrow("Use a new idempotencyKey: this one repeats this answer.");
  });

  it("rejects account mismatches before requesting payouts", async () => {
    const fakeServices = services();
    const handlers = createSettlementPayoutMcpHandlers(fakeServices);

    await expect(
      handlers.toolHandlers["settlement.request-payout"]?.(
        mcpRequest({ accountId: "acc_other", amount: "25.00", reason: "Wrong account" }),
      ),
    ).rejects.toThrow("accountId must match the authenticated actor account.");
    expect(fakeServices.requestPayout).not.toHaveBeenCalled();
  });

  it("reads payout resources by URI", async () => {
    const handlers = createSettlementPayoutMcpHandlers(services());

    const result = await handlers.resourceHandlers["chase-sets://settlement/{accountId}/payouts/{payoutId}"]?.({
      actor,
      resource: null as never,
      uri: "chase-sets://settlement/acc_1/payouts/pyo_1",
      request: new Request("https://api.test/mcp"),
      protocol,
    });

    expect(result).toMatchObject({
      payout_id: "pyo_1",
      account_id: "acc_1",
      requested_amount: "25.00",
      fee_amount: "0.32",
      net_amount: "24.68",
    });
  });
});
