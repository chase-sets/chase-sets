import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { module as paymentsModule } from "@chase-sets/payments";
import type { McpIdempotencyStore } from "@chase-sets/platform-runtime/mcp";
import { createUcpEnvelope, UCP_VERSION } from "@chase-sets/platform-runtime/ucp";
import { buildPlatformApiApp } from "../src/app";

const clientSecret = "pi_3Synthetic_secret_4Synthetic";
const providerStep =
  "https://hooks.stripe.com/redirect/authenticate/src_1Synthetic?client_secret=src_client_secret_2Synthetic&source_redirect_slug=test_1";
const permissions = ["orders.view", "orders.manage"];
const buyer = {
  sessionId: "sess_1",
  sessionProvenance: "auth-session",
  tenantId: "tnt_1",
  userId: "usr_1",
  accountId: "acc_buyer",
  membershipId: "mem_1",
  roleKey: "owner",
  permissions,
} as ResolvedActor;
const agent = {
  ...buyer,
  sessionId: "ucp:grant_1",
  sessionProvenance: "linked-platform",
  agentGrant: {
    grantId: "grant_1",
    platformProfileUrl: "https://agent.example/.well-known/ucp",
    scopes: ["dev.ucp.shopping.checkout:manage", "dev.ucp.shopping.order:read"],
    rolePermissions: permissions,
  },
} as ResolvedActor;
const paymentId = "pay_01K0000000000000000000000A";
const payment = {
  payment_id: paymentId,
  buyer_account_id: "acc_buyer",
  order_ids: ["ord_1"],
  status: "pending-confirmation",
  processor_status: "requires_payment_method",
  processor_client_secret: clientSecret,
  processor_redirect_url: providerStep,
  buyer_action: { kind: "confirm-bank-deposits", url: "https://payments.stripe.com/microdeposit/synthetic" },
};
const toldToAgents = {
  ...payment,
  processor_client_secret: null,
  processor_redirect_url: null,
  buyer_action: { kind: "confirm-bank-deposits", url: null },
};

/** The API host with a payment that waits for its buyer. Answers are what the caller reads over the wire. */
function host(actor: ResolvedActor, idempotencyStore?: McpIdempotencyStore) {
  const services = {
    payments: {
      getAccountPayment: async () => payment,
      getPaymentMoneyTimeline: async () => null,
    },
  };
  const router = new Hono();
  router.get("/account/payments/:id", (c) => c.json(payment, 200, { "Cache-Control": "no-store" }));
  router.get("/account/setup", (c) => c.json({ session: [{ clientSecret: "embedded-secret" }], note: clientSecret }));
  const module = {
    ...paymentsModule,
    apiMounts: [{ mountPath: "/api/marketplace", kind: "primary" as const, requiresAuth: true }],
    buildApis: () => [{ mountPath: "/api/marketplace", contextMountOrdinal: 1, router }],
  };
  const app = buildPlatformApiApp(
    {
      mountedContexts: [
        { contextName: "payments", mountRole: "active", module, services, pool: {}, projectionHandlerSets: [] },
      ],
      mountedModules: [{ module, services }],
      services: { auth: {}, identity: { agentGrantRevocations: { isActiveGrant: async () => true } } },
      projectionGroups: [],
      subscriptionRunners: [],
    } as never,
    {
      resolveActor: async () => actor,
      ...(idempotencyStore ? { mcp: { idempotencyStore } } : {}),
      ucp: {
        profileResolver: async () => ({
          ok: true,
          profile: {
            ucp: {
              version: UCP_VERSION,
              services: {},
              payment_handlers: {},
              capabilities: { "dev.ucp.shopping.checkout": [{ version: UCP_VERSION }] },
            },
          },
        }),
        restHandlers: { get_checkout: async () => createUcpEnvelope("success", { id: "chk_1", payment }) },
      },
    },
  );
  const rpc = async (method: string, params: object) => {
    const response = await app.request("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return response.text();
  };
  return { app, rpc };
}

describe("answers to agents", () => {
  it.each([
    ["an agent", agent],
    ["a signed-in person", buyer],
  ])("reads a payment at /mcp for %s without its client secret", async (_name, actor) => {
    const { rpc } = host(actor);
    const answers = [
      await rpc("tools/call", { name: "payments.get-payment", arguments: { accountId: "acc_buyer", paymentId } }),
      await rpc("resources/read", { uri: `chase-sets://payments/acc_buyer/payments/${paymentId}` }),
    ];

    for (const answer of answers) {
      expect(answer).toContain(paymentId);
      expect(answer).not.toMatch(/stripe\.com|_secret_/);
    }
    const { result } = JSON.parse(answers[0]!) as {
      result: { structuredContent: { payment: object }; content: [{ text: string }] };
    };
    expect(result.structuredContent.payment).toEqual({
      ...toldToAgents,
      payment_page_url: `http://localhost/account/payments/${paymentId}`,
    });
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  });

  it("repeats an answer that was stored with a client secret without it", async () => {
    const structuredContent = { payment };
    const record = {
      key: "stored",
      requestHash: "stored",
      createdAt: "2026-01-01T00:00:00.000Z",
      status: "completed" as const,
      response: {
        jsonrpc: "2.0",
        id: null,
        result: { structuredContent, content: [{ type: "text", text: JSON.stringify(structuredContent) }] },
      },
    };
    const store = { reserve: vi.fn(() => ({ outcome: "completed", record })) } as unknown as McpIdempotencyStore;
    const seller = { ...buyer, permissions: ["payouts.setup"] } as ResolvedActor;
    const answer = await host(seller, store).rpc("tools/call", {
      name: "settlement.create-payout-onboarding-link",
      arguments: {
        accountId: "acc_buyer",
        returnUrl: "https://app.example/return",
        refreshUrl: "https://app.example/refresh",
        reason: "Set up payouts",
        confirmed: true,
        confirmationText: "Create Payout Onboarding Link.",
        idempotencyKey: "0b6f3f0e-6a52-4d8e-9a43-0f6f3c1c7d10",
      },
    });

    expect(answer).toContain(paymentId);
    expect(store.reserve).toHaveBeenCalledOnce();
    expect(answer).not.toMatch(/stripe\.com|_secret_/);
  });

  it("answers at /ucp without a client secret", async () => {
    const response = await host(agent).app.request("/ucp/v1/checkout-sessions/chk_1", {
      headers: { "UCP-Agent": 'profile="https://agent.example/.well-known/ucp"' },
    });
    const answer = await response.text();

    expect(answer).toContain(paymentId);
    expect(answer).not.toMatch(/stripe\.com|_secret_/);
  });

  it("gives an agent no client secret on the routes a buyer uses, and the buyer what the page needs", async () => {
    const read = async (actor: ResolvedActor, path: string) =>
      host(actor).app.request(`/api/marketplace/account/${path}`);

    const forAgent = await read(agent, `payments/${paymentId}`);
    expect(forAgent.status).toBe(200);
    expect(forAgent.headers.get("Cache-Control")).toBe("no-store");
    expect(await forAgent.json()).toEqual(toldToAgents);
    const setup = await (await read(agent, "setup")).text();
    expect(setup).toContain("clientSecret");
    expect(setup).not.toMatch(/embedded-secret|_secret_/);

    expect(await (await read(buyer, `payments/${paymentId}`)).json()).toEqual(payment);
    expect(await (await read(buyer, "setup")).text()).toContain("embedded-secret");
  });
});
