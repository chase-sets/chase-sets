import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryFunction, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createFakeMoneyMovementGateway } from "@chase-sets/money-movement/test-support";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { resolveApiHostMounts } from "@chase-sets/platform-runtime/api";
import type { IdentityServices } from "@chase-sets/identity/server";
import type { SettlementServices } from "@chase-sets/settlement/server";
import { createPlatformApiHost } from "../src/app";
import { apiContextRegistry } from "../src/context-registry";

const memory = vi.hoisted(() => ({ eventStore: undefined as unknown }));
vi.mock("@chase-sets/event-core-postgres", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/event-core-postgres")>()),
  createPostgresEventStore: () => memory.eventStore,
}));

const accountId = "acc_seller" as never;
const actor = (roleKey: string, permissions: string[]): ResolvedActor => ({
  sessionId: "ses_test",
  membershipId: "mbr_test",
  userId: "usr_test",
  accountId,
  tenantId: "tnt_test",
  roleKey,
  permissions,
  authenticatedAt: "2026-12-01T00:00:00.000Z",
});
const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: "acc_seller" },
} as unknown as EventStoreContext;

/** The composed API, whose only closed account is `acc_seller` and whose wallet pages are `wallets`. */
function host(wallets: readonly Record<string, unknown>[] = []) {
  const { eventStore } = createInMemoryEventStore();
  memory.eventStore = eventStore;
  const asked: { identity?: readonly unknown[]; closed?: readonly unknown[] } = {};
  const pool = (contextName: string): PgTransactionalPool => {
    const query: PgQueryFunction = async <Row>(sql: string, values?: readonly unknown[]) => {
      let rows: readonly Record<string, unknown>[] = [];
      if (contextName === "identity" && sql.includes("status = 'closed'")) {
        asked.identity = values;
        rows = [{ account_id: "acc_seller" }];
      }
      if (contextName === "settlement" && sql.includes("account_id = ANY($1::text[])")) {
        asked.closed = values;
        rows = wallets;
      }
      return { rows: rows as Row[] };
    };
    return { query, connect: async () => ({ query, release: () => {} }) };
  };
  const runtime = createPlatformApiHost({
    pools: Object.fromEntries(apiContextRegistry.map(({ contextName }) => [contextName, pool(contextName)])),
    runtimeProfile: "public",
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
      moneyMovementGateway: createFakeMoneyMovementGateway(),
    },
  });
  const request = (as: ResolvedActor, path: string, init?: RequestInit) => {
    const app = new Hono<{ Variables: { actor: ResolvedActor; context: EventStoreContext } }>();
    app.use("*", async (c, next) => {
      c.set("actor", as);
      c.set("context", context);
      await next();
    });
    for (const mounted of resolveApiHostMounts(runtime)) app.route(mounted.mountPath, mounted.router as Hono);
    return app.request(path, init);
  };
  return {
    asked,
    request,
    identity: runtime.services.identity as IdentityServices,
    settlement: runtime.services.settlement as SettlementServices,
  };
}

it("Identity asks Settlement's own wallet before it closes an account", async () => {
  const { identity, request, settlement } = host();
  const entry = {
    accountId,
    amount: "12.50",
    fundsStatus: "available",
    postedAt: "2026-12-01T00:00:00.000Z",
  } as const;
  await settlement.wallets.postEntry(
    { ...entry, ledgerEntryId: "led_1" as never, kind: "sale", direction: "credit" },
    context,
  );
  const refused = await request(actor("owner", ["accounts.manage"]), "/api/identity/accounts/acc_seller/close", {
    method: "POST",
  });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    error: {
      code: "account_close_wallet_not_empty",
      message: expect.stringContaining("The wallet has $12.50 from sales."),
    },
  });

  await settlement.wallets.postEntry(
    { ...entry, ledgerEntryId: "led_2" as never, kind: "payout", direction: "debit" },
    context,
  );
  expect(await identity.accounts.wallet?.read("acc_seller")).toEqual({
    currencyCode: "usd",
    available: "0.00",
    pending: "0.00",
    prepaid: "0.00",
    unfinished: false,
    payoutUnderWay: false,
  });
});

it("Money Health lists the wallets of the accounts Identity has closed", async () => {
  const wallet = { account_id: "acc_seller", currency_code: "usd", available_balance_amount: "12.50" };
  const { asked, request } = host([{ ...wallet, total: "1" }]);
  const response = await request(actor("platform-admin", ["payouts.platform.view"]), "/api/settlement/money-health");

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    closed_account_balances_status: "ok",
    closed_account_balances: [wallet],
    closed_account_balances_total: 1,
  });
  expect(asked).toEqual({ identity: ["", 1000], closed: [["acc_seller"], 25] });
});
