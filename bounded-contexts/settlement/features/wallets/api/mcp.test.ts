import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { McpRequestProtocolContext } from "@chase-sets/platform-runtime/mcp";
import { createSettlementWalletMcpHandlers } from "./mcp";
import type { WalletServices } from "./runtime";

const actor = {
  sessionId: "sess_1",
  tenantId: "tnt_1",
  userId: "usr_1",
  accountId: "acc_1",
  membershipId: "mem_1",
  roleKey: "manager",
  permissions: ["payouts.view"],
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

function walletRow(overrides: Record<string, unknown> = {}) {
  return {
    account_id: "acc_1",
    currency_code: "usd",
    pending_balance_amount: "10.00",
    available_balance_amount: "25.00",
    updated_at: "2026-07-08T00:00:00.000Z",
    ...overrides,
  };
}

function ledgerEntry(overrides: Record<string, unknown> = {}) {
  return {
    ledger_entry_id: "led_1",
    account_id: "acc_1",
    kind: "sale-proceeds",
    direction: "credit",
    amount: "25.00",
    currency_code: "usd",
    funds_status: "available",
    order_id: null,
    payment_id: null,
    payout_id: null,
    description: "Sale proceeds",
    posted_at: "2026-07-08T00:00:00.000Z",
    available_at: "2026-07-08T00:00:00.000Z",
    updated_at: "2026-07-08T00:00:00.000Z",
    ...overrides,
  };
}

function services(): WalletServices {
  return {
    getWallet: vi.fn(async (accountId) => walletRow({ account_id: accountId })),
    listWalletEntries: vi.fn(async () => ({ items: [ledgerEntry()], total: 1 })),
  } as unknown as WalletServices;
}

describe("settlement wallet MCP handlers", () => {
  it("reads wallet balance and ledger entries", async () => {
    const fakeServices = services();
    const handlers = createSettlementWalletMcpHandlers(fakeServices);

    const wallet = await handlers.toolHandlers["settlement.get-wallet"]?.(mcpRequest({ accountId: "acc_1" }));
    const entries = await handlers.toolHandlers["settlement.list-ledger-entries"]?.(
      mcpRequest({ accountId: "acc_1", limit: 10, offset: 5 }),
    );

    expect(wallet).toMatchObject({ accountId: "acc_1", wallet: { available_balance_amount: "25.00" } });
    expect(entries).toMatchObject({ accountId: "acc_1", total: 1, count: 1 });
    expect(fakeServices.getWallet).toHaveBeenCalledWith("acc_1");
    expect(fakeServices.listWalletEntries).toHaveBeenCalledWith({ accountId: "acc_1", limit: 10, offset: 5 });
  });

  it("gives an agent entries without an operator's explanation or the payout provider's words", async () => {
    const items = [
      ledgerEntry(),
      ledgerEntry({ ledger_entry_id: "led_2", kind: "adjustment", description: "Operator words" }),
      ledgerEntry({
        ledger_entry_id: "led_3",
        kind: "payout-reversal",
        payout_id: "pyo_1",
        description: "Provider words",
      }),
    ];
    const handlers = createSettlementWalletMcpHandlers({
      ...services(),
      listWalletEntries: vi.fn(async () => ({ items, total: 3 })),
    } as unknown as WalletServices);

    await expect(
      handlers.toolHandlers["settlement.list-ledger-entries"]?.(mcpRequest({ accountId: "acc_1" })),
    ).resolves.toMatchObject({
      items: [{ description: "Sale proceeds" }, { description: null }, { description: null }],
    });
  });

  it("reads wallet resources by URI", async () => {
    const handlers = createSettlementWalletMcpHandlers(services());

    const result = await handlers.resourceHandlers["chase-sets://settlement/{accountId}/wallet"]?.({
      actor,
      resource: null as never,
      uri: "chase-sets://settlement/acc_1/wallet",
      request: new Request("https://api.test/mcp"),
      protocol,
    });

    expect(result).toMatchObject({ account_id: "acc_1", available_balance_amount: "25.00" });
  });

  it("returns added funds beside the available balance, in the tool and the resource", async () => {
    const fakeServices = {
      getWallet: vi.fn(async (accountId) => walletRow({ account_id: accountId, prepaid_balance_amount: "12.50" })),
      listWalletEntries: vi.fn(async () => ({
        items: [
          ledgerEntry({
            ledger_entry_id: "led_wallet_funding_wfp_1",
            kind: "wallet-funding",
            amount: "12.50",
            funds_status: "prepaid",
            prepaid_amount: "12.50",
          }),
        ],
        total: 1,
      })),
    } as unknown as WalletServices;
    const handlers = createSettlementWalletMcpHandlers(fakeServices);

    expect(await handlers.toolHandlers["settlement.get-wallet"]?.(mcpRequest({ accountId: "acc_1" }))).toMatchObject({
      wallet: { available_balance_amount: "25.00", prepaid_balance_amount: "12.50" },
    });
    expect(
      await handlers.toolHandlers["settlement.list-ledger-entries"]?.(mcpRequest({ accountId: "acc_1" })),
    ).toMatchObject({ items: [{ kind: "wallet-funding", funds_status: "prepaid", prepaid_amount: "12.50" }] });
    expect(
      await handlers.resourceHandlers["chase-sets://settlement/{accountId}/wallet"]?.({
        actor,
        resource: null as never,
        uri: "chase-sets://settlement/acc_1/wallet",
        request: new Request("https://api.test/mcp"),
        protocol,
      }),
    ).toMatchObject({ available_balance_amount: "25.00", prepaid_balance_amount: "12.50" });
  });
});

describe("settlement kept Wallet Funding fact MCP tools", () => {
  const operator = {
    ...actor,
    userId: "usr_operator",
    accountId: "acc_platform",
    roleKey: "platform-admin",
    permissions: ["payouts.reconcile"],
  } satisfies ResolvedActor;
  const operatorContext = {
    tenantId: "tnt_1",
    audit: { performedByUserId: "usr_operator", forAccountId: "acc_platform" },
    trace: {},
  };
  const open = {
    items: [{ item_id: "prr_1" }],
    total: 4,
    kept_funding_fact_count: 2,
    held_funding_fact_count: 1,
    held_funding_facts: [{ event_id: "evt_held_1" }],
    failing_funding_fact_count: 1,
    failing_funding_facts: [{ event_id: "evt_failing_1" }],
    kept_funding_fact_action_count: 3,
    kept_funding_fact_actions: [{ action_id: "7" }],
  };

  function operatorServices() {
    return {
      listOpenPrepaidItems: vi.fn(async () => open),
      prepaidBalanceEnabled: vi.fn(() => true),
      setAsideKeptFundingFact: vi.fn(async () => ({
        outcome: "set-aside" as const,
        event_id: "evt_failing_1",
        account_id: "acc_other",
        funding_id: "wfp_8",
      })),
      returnKeptFundingFacts: vi.fn(async () => ({ outcome: "returned" as const, returned_fact_count: 2 })),
    };
  }

  function tools(fakeServices: ReturnType<typeof operatorServices>) {
    return createSettlementWalletMcpHandlers(fakeServices as unknown as WalletServices).toolHandlers;
  }

  it("answers the attention read with the body the API route answers with", async () => {
    const fakeServices = operatorServices();

    const result = await tools(fakeServices)["settlement.list-prepaid-attention"]?.(
      mcpRequest({ limit: 20, offset: 1, heldOffset: 40, failingOffset: 60, actionsOffset: 80 }, operator),
    );

    expect(fakeServices.listOpenPrepaidItems).toHaveBeenCalledWith({
      limit: 20,
      offset: 1,
      heldOffset: 40,
      failingOffset: 60,
      actionsOffset: 80,
    });
    expect(result).toEqual({
      prepaid_balance_enabled: true,
      kept_funding_fact_count: 2,
      held_funding_fact_count: 1,
      held_funding_facts: open.held_funding_facts,
      failing_funding_fact_count: 1,
      failing_funding_facts: open.failing_funding_facts,
      kept_funding_fact_action_count: 3,
      kept_funding_fact_actions: open.kept_funding_fact_actions,
      items: open.items,
      total: 4,
      count: 1,
    });
  });

  it("sets a kept fact aside and returns it through the services the API routes call, for the operator who asked", async () => {
    const fakeServices = operatorServices();
    const handlers = tools(fakeServices);

    const setAside = await handlers["settlement.set-aside-kept-funding-fact"]?.(
      mcpRequest({ eventId: "evt_failing_1", reason: "  Payments holds this funding for another amount.  " }, operator),
    );
    const returned = await handlers["settlement.return-kept-funding-facts"]?.(
      mcpRequest({ eventId: "evt_failing_1", reason: "The amount was corrected." }, operator),
    );

    expect(fakeServices.setAsideKeptFundingFact).toHaveBeenCalledWith(
      "evt_failing_1",
      { reason: "Payments holds this funding for another amount." },
      operatorContext,
    );
    expect(setAside).toEqual({
      outcome: "set-aside",
      event_id: "evt_failing_1",
      account_id: "acc_other",
      funding_id: "wfp_8",
    });
    expect(fakeServices.returnKeptFundingFacts).toHaveBeenCalledWith(
      "evt_failing_1",
      { reason: "The amount was corrected." },
      operatorContext,
    );
    expect(returned).toEqual({ outcome: "returned", returned_fact_count: 2 });
  });

  it("passes a refusal on as the answer, with its reason", async () => {
    const fakeServices = operatorServices();
    fakeServices.setAsideKeptFundingFact.mockResolvedValueOnce({
      outcome: "refused",
      reason: "being-applied",
      retry_at: "2026-12-02T03:02:00.000Z",
    } as never);

    await expect(
      tools(fakeServices)["settlement.set-aside-kept-funding-fact"]?.(
        mcpRequest({ eventId: "evt_failing_1", reason: "Asked by the account." }, operator),
      ),
    ).resolves.toEqual({ outcome: "refused", reason: "being-applied", retry_at: "2026-12-02T03:02:00.000Z" });
  });

  it.each([
    ["settlement.list-prepaid-attention", {}],
    ["settlement.set-aside-kept-funding-fact", { eventId: "evt_1", reason: "Asked by the account." }],
    ["settlement.return-kept-funding-facts", { eventId: "evt_1", reason: "Asked by the account." }],
  ])("keeps %s from an actor who cannot reconcile", async (name, args) => {
    const fakeServices = operatorServices();
    const handler = tools(fakeServices)[name];

    for (const permissions of [["payouts.view", "payouts.manage"], ["payouts.platform.view"], []]) {
      await expect(handler?.(mcpRequest(args, { ...operator, permissions }))).rejects.toThrow(
        "Missing required permission: payouts.reconcile.",
      );
    }
    expect(fakeServices.listOpenPrepaidItems).not.toHaveBeenCalled();
    expect(fakeServices.setAsideKeptFundingFact).not.toHaveBeenCalled();
    expect(fakeServices.returnKeptFundingFacts).not.toHaveBeenCalled();
  });

  it.each(["settlement.set-aside-kept-funding-fact", "settlement.return-kept-funding-facts"])(
    "refuses %s without a reason that can be kept, before anything is changed",
    async (name) => {
      const fakeServices = operatorServices();
      const handler = tools(fakeServices)[name];

      for (const reason of [undefined, "", "   ", 7, "x".repeat(501)]) {
        await expect(handler?.(mcpRequest({ eventId: "evt_1", reason }, operator))).rejects.toThrow();
      }
      await expect(handler?.(mcpRequest({ reason: "Asked by the account." }, operator))).rejects.toThrow();
      expect(fakeServices.setAsideKeptFundingFact).not.toHaveBeenCalled();
      expect(fakeServices.returnKeptFundingFacts).not.toHaveBeenCalled();
    },
  );
});
