import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import type { IdentityApiEnv } from "../../../api";
import type { AccountServices } from "./runtime";
import type { AccountManagementServices } from "../../account-management/api/runtime";
import { AccountProfileFieldError } from "../domain/errors";
import { decideAccount, evolveAccount, initialAccountState } from "../domain/domain";
import { accountRoutes } from "./route";

const actor: ResolvedActor = {
  sessionId: "ses_1",
  tenantId: "tnt_identity",
  userId: "usr_1",
  accountId: "acc_1",
  membershipId: "mbr_1",
  roleKey: "owner",
  permissions: ["accounts.manage", "accounts.view"],
};

const platformAdminActor: ResolvedActor = {
  ...actor,
  accountId: "acc_platform",
  membershipId: "mbr_platform",
  roleKey: "platform-admin",
};

function buildApp(
  services: AccountServices,
  resolvedActor: ResolvedActor = actor,
  management?: AccountManagementServices,
) {
  const app = new Hono<IdentityApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", resolvedActor);
    c.set("context", {
      tenantId: "tnt_identity" as never,
      audit: {
        performedByUserId: resolvedActor.userId as never,
        forAccountId: resolvedActor.accountId as never,
      },
      trace: {},
    } as EventStoreContext);
    await next();
  });
  app.route("/accounts", accountRoutes(services, management));
  return app;
}

const emptyWallet = {
  currencyCode: "usd",
  available: "0.00",
  pending: "0.00",
  prepaid: "0.00",
  unfinished: false,
  payoutUnderWay: false,
};

function buildServices(overrides: Partial<AccountServices> = {}) {
  return {
    commandHandler: vi.fn(async () => ({
      state: { status: "active", badges: ["founding-account"] },
      version: 2,
    })),
    listAccounts: vi.fn(async () => ({ items: [], total: 0 })),
    getAccount: vi.fn(async () => null),
    getAccountForRead: vi.fn(async () => null),
    getAccountState: vi.fn(async () => null),
    wallet: { read: vi.fn(async () => emptyWallet) },
    projectors: [],
    ...overrides,
  } as AccountServices;
}

function buildAppWithoutActor(services: AccountServices, missingActor: null | undefined) {
  const app = new Hono<IdentityApiEnv>();
  app.use("*", async (c, next) => {
    if (missingActor === null) c.set("actor", null);
    // Anonymous requests still carry a well-formed bootstrap context; authority must come from the actor.
    c.set("context", {
      tenantId: "tnt_identity" as never,
      audit: {
        performedByUserId: "usr_bootstrap" as never,
        forAccountId: "acc_bootstrap" as never,
      },
      trace: {},
    } as EventStoreContext);
    await next();
  });
  app.route("/accounts", accountRoutes(services));
  return app;
}

it.each([
  { resolvedActor: actor, status: 403 },
  { resolvedActor: platformAdminActor, status: 201 },
])("requires platform-admin to create an account ($status)", async ({ resolvedActor, status }) => {
  const services = buildServices();
  const response = await buildApp(services, resolvedActor).request("/accounts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId: "acc_synthetic_new", name: "Synthetic Account", accountType: "personal" }),
  });
  expect(response.status).toBe(status);
  expect(services.commandHandler).toHaveBeenCalledTimes(status === 201 ? 1 : 0);
});

it("refuses to create an account whose id other contexts could not read", async () => {
  const services = buildServices();
  for (const accountId of ["acc_", "acc_two words", "acc_a:b", `acc_${"a".repeat(129)}`]) {
    const response = await buildApp(services, platformAdminActor).request("/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId, name: "Synthetic Account", accountType: "personal" }),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "validation_failed" } });
  }
  expect(services.commandHandler).not.toHaveBeenCalled();
});

describe.each([null, undefined])("account API without an actor (%s)", (missingActor) => {
  it("create account fails closed without an actor", async () => {
    const services = buildServices();
    const response = await buildAppWithoutActor(services, missingActor).request("/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountId: "acc_1", name: "Test Account", accountType: "personal" }),
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "authentication_required" } });
    expect(services.commandHandler).not.toHaveBeenCalled();
    expect(services.getAccountForRead).not.toHaveBeenCalled();
  });

  it.each([
    { method: "GET", path: "/accounts/acc_1", key: undefined },
    { method: "PUT", path: "/accounts/acc_1", key: undefined },
    { method: "PUT", path: "/accounts/acc_1", key: "c626f8c0-f697-4e78-82cf-ef162634f998" },
    { method: "POST", path: "/accounts/acc_1/suspend", key: undefined },
    { method: "POST", path: "/accounts/acc_1/reactivate", key: undefined },
    { method: "POST", path: "/accounts/acc_1/close", key: undefined },
  ])("manage account fails closed without an actor: $method $path ($key)", async ({ method, path, key }) => {
    const services = buildServices();
    const response = await buildAppWithoutActor(services, missingActor).request(path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      ...(method === "PUT" ? { body: JSON.stringify({ name: "Updated Account" }) } : {}),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "authorization_forbidden" } });
    expect(services.getAccountForRead).not.toHaveBeenCalled();
    expect(services.commandHandler).not.toHaveBeenCalled();
  });
});

describe("account API route", () => {
  it.each([
    ["POST", "/accounts"],
    ["PUT", "/accounts/acc_1"],
  ])("account-profile-marker-scan: %s returns only the rejection code and writes no event", async (method, path) => {
    const accountId = "acc_01ARYZ6S41TSV4RRFFQ69G5FAV";
    const current = decideAccount(initialAccountState, {
      type: "CreateAccount",
      accountId,
      accountType: "personal",
      name: "Old",
    }).reduce(evolveAccount, initialAccountState);
    const append = vi.fn();
    const commandHandler: AccountServices["commandHandler"] = async ({ command }) => {
      append(decideAccount(method === "POST" ? initialAccountState : current, command));
      throw new Error("Unexpected success");
    };
    const requestActor = method === "POST" ? platformAdminActor : actor;
    const response = await buildApp(buildServices({ commandHandler }), requestActor).request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accountId,
        accountType: "personal",
        name: "Legal",
        displayName: "account-profile-marker-scan http://test.example",
      }),
    });
    expect(response.status).toBe(400);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ error: { code: "text_unsafe_link" } });
    expect(body).not.toContain("account-profile-marker-scan");
    expect(append).not.toHaveBeenCalled();
  });

  it("account-profile-marker-scan: preserves a keyed display-name rejection code", async () => {
    const management: AccountManagementServices = {
      submit: vi.fn<AccountManagementServices["submit"]>(async () => ({
        outcome: "not-recorded",
        code: "text_unsafe_link",
      })),
      lookup: vi.fn(),
    };
    const response = await buildApp(buildServices(), actor, management).request("/accounts/acc_1", {
      method: "PUT",
      headers: { "content-type": "application/json", "Idempotency-Key": "c626f8c0-f697-4e78-82cf-ef162634f998" },
      body: JSON.stringify({ name: "Legal", displayName: "account-profile-marker-scan http://test.example" }),
    });
    expect(response.status).toBe(400);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ error: { code: "text_unsafe_link" } });
    expect(body).not.toContain("account-profile-marker-scan");
  });
  it("refuses a direct profile update's blank name with the field that is blank", async () => {
    const services = buildServices({
      commandHandler: vi.fn(async () => {
        throw new AccountProfileFieldError("displayName");
      }) as never,
    });
    const response = await buildApp(services).request("/accounts/acc_1", {
      method: "PUT",
      body: JSON.stringify({ name: "Store", displayName: " " }),
      headers: { "Content-Type": "application/json" },
    });
    const message = "Marketplace name is required.";
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "validation_failed", message, details: [{ field: "displayName", code: "required", message }] },
    });
  });

  it("answers a keyed profile update's blank name as the field that is blank", async () => {
    const accountManagement = {
      submit: vi.fn(async () => ({ outcome: "not-recorded", code: "validation-failed", accountProfileField: "name" })),
      lookup: vi.fn(),
    } as unknown as AccountManagementServices;
    const app = new Hono<IdentityApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      c.set("context", {
        tenantId: "tnt_identity" as never,
        audit: { performedByUserId: actor.userId as never, forAccountId: actor.accountId as never },
        trace: {},
      } as EventStoreContext);
      await next();
    });
    app.route("/accounts", accountRoutes(buildServices(), accountManagement));
    const response = await app.request("/accounts/acc_1", {
      method: "PUT",
      body: JSON.stringify({ name: " ", displayName: "Store" }),
      headers: { "Content-Type": "application/json", "Idempotency-Key": "c626f8c0-f697-4e78-82cf-ef162634f998" },
    });
    const message = "Legal name is required.";
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: { code: "validation_failed", message, details: [{ field: "name", code: "required", message }] },
    });
  });

  it.each([
    ["suspend", "SuspendAccount", "/accounts/acc_1/suspend"],
    ["reactivate", "ReactivateAccount", "/accounts/acc_1/reactivate"],
    ["close", "CloseAccount", "/accounts/acc_1/close"],
  ])("keeps no-body and empty-object %s requests compatible", async (_action, commandType, path) => {
    for (const init of [
      { method: "POST" },
      { method: "POST", body: "" },
      { method: "POST", body: "{}" },
      { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } },
    ]) {
      const services = buildServices();
      const response = await buildApp(services).request(path, init);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: "acc_1", version: 2, status: "active" });
      expect(services.commandHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          command: {
            type: commandType,
            enforcement: {
              version: 1,
              enforcementActionId: expect.stringMatching(/^enf_[0-9A-HJKMNP-TV-Z]{26}$/),
              reason: "operator-other",
              reference: null,
            },
          },
        }),
      );
    }
  });

  it.each([
    ["suspend", "/accounts/acc_1/suspend", "policy-violation"],
    ["reactivate", "/accounts/acc_1/reactivate", "appeal-upheld"],
    ["close", "/accounts/acc_1/close", "seller-requested"],
  ])("forwards complete structured %s provenance", async (_action, path, reason) => {
    const services = buildServices();
    const body = {
      reason,
      reference: {
        kind: "support-request",
        supportRequestId: "sup_01ARYZ6S41TSV4RRFFQ69G5FAV",
      },
    };
    const response = await buildApp(services).request(path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    expect(services.commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          enforcement: expect.objectContaining(body),
        }),
      }),
    );
  });

  it.each([
    ["suspend", "a request opened for a released hold", "sup_9f86d081884c7d659a2feaa0c5"],
    ["reactivate", "a seeded request", "sup_seed_active_product_not_received"],
    ["close", "a request opened for a released hold", "sup_9f86d081884c7d659a2feaa0c5"],
  ])("records a %s that cites %s", async (action, _case, supportRequestId) => {
    const services = buildServices();
    const reference = { kind: "support-request", supportRequestId };
    const response = await buildApp(services).request(`/accounts/acc_1/${action}`, {
      method: "POST",
      body: JSON.stringify({ reason: "operator-other", reference }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    expect(services.commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({ enforcement: expect.objectContaining({ reference }) }),
      }),
    );
  });

  it.each([
    ["partial", "/accounts/acc_1/suspend", { reason: "policy-violation" }],
    ["wrong suspend union", "/accounts/acc_1/suspend", { reason: "appeal-upheld", reference: null }],
    ["wrong reversal union", "/accounts/acc_1/reactivate", { reason: "payment-risk", reference: null }],
    ["unknown member", "/accounts/acc_1/close", { reason: "operator-other", reference: null, note: "x" }],
    [
      "reference in capital hex",
      "/accounts/acc_1/close",
      {
        reason: "operator-other",
        reference: { kind: "support-request", supportRequestId: "sup_9F86D081884C7D659A2FEAA0C5" },
      },
    ],
    [
      "reference one character short",
      "/accounts/acc_1/close",
      {
        reason: "operator-other",
        reference: { kind: "support-request", supportRequestId: "sup_9f86d081884c7d659a2feaa0c" },
      },
    ],
    [
      "reference with an unknown name",
      "/accounts/acc_1/close",
      { reason: "operator-other", reference: { kind: "support-request", supportRequestId: "sup_case_1" } },
    ],
    [
      "malformed reference",
      "/accounts/acc_1/close",
      { reason: "operator-other", reference: { kind: "support-request", supportRequestId: "sup_" } },
    ],
  ])("returns 400 for a %s enforcement request", async (_case, path, body) => {
    const services = buildServices();
    const response = await buildApp(services).request(path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "validation_failed" } });
    expect(services.commandHandler).not.toHaveBeenCalled();
  });

  it.each(["suspend", "reactivate", "close"])(
    "preserves %s authorization before reading operator provenance",
    async (action) => {
      const services = buildServices();
      const unrelatedActor = { ...actor, accountId: "acc_other" };
      const response = await buildApp(services, unrelatedActor).request(`/accounts/acc_1/${action}`, {
        method: "POST",
        body: "not-json",
      });

      expect(response.status).toBe(403);
      expect(services.commandHandler).not.toHaveBeenCalled();
    },
  );

  describe("closing an account whose wallet is not empty", () => {
    const holding = (wallet: Partial<typeof emptyWallet>) => ({
      read: vi.fn(async () => ({ ...emptyWallet, ...wallet })),
    });
    const close = (services: AccountServices, resolvedActor: ResolvedActor, reason?: string) =>
      buildApp(services, resolvedActor).request("/accounts/acc_1/close", {
        method: "POST",
        ...(reason ? { body: JSON.stringify({ reason, reference: null }) } : {}),
      });
    const enforcement = ["policy-violation", "fulfillment-failure", "payment-risk", "identity-verification"];
    const waiting = "This account can't be closed yet.";

    it.each([
      [
        { available: "12.50" },
        "The wallet has $12.50 from sales. Withdraw it from the Money page, or contact support if it is too small to withdraw.",
      ],
      [{ pending: "3.00" }, "$3.00 from sales isn't available to withdraw yet."],
      [{ prepaid: "20.00" }, "$20.00 was added by card. Withdraw it to the card from the Money page, or spend it."],
      [{ available: "-4.00" }, "The wallet owes $4.00. Contact support to settle it."],
      [{ unfinished: true }, "A payment, refund or dispute isn't finished yet."],
      [
        { payoutUnderWay: true },
        "A payout is still on its way to the bank. The account can be closed once it has arrived.",
      ],
      [
        { available: "-4.00", prepaid: "20.00" },
        "The wallet owes $4.00. Contact support to settle it. $20.00 was added by card. Withdraw it to the card from the Money page, or spend it.",
      ],
    ])("tells its own member what is in the way: %j", async (wallet, message) => {
      const services = buildServices({ wallet: holding(wallet) });
      const response = await close(services, actor);

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: { code: "account_close_wallet_not_empty", message: `${waiting} ${message}` },
      });
      expect(services.wallet?.read).toHaveBeenCalledExactlyOnceWith("acc_1");
      expect(services.commandHandler).not.toHaveBeenCalled();
    });

    it.each([undefined, "seller-requested", "operator-other", ...enforcement])(
      "refuses its own member whatever the reason: %s",
      async (reason) => {
        const services = buildServices({ wallet: holding({ available: "0.01" }) });
        expect((await close(services, actor, reason)).status).toBe(409);
        expect(services.commandHandler).not.toHaveBeenCalled();
      },
    );

    it.each([undefined, "seller-requested", "operator-other"])(
      "refuses an operator who gives no enforcement reason: %s",
      async (reason) => {
        const services = buildServices({ wallet: holding({ pending: "3.00" }) });
        const response = await close(services, platformAdminActor, reason);

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toMatchObject({
          error: {
            code: "account_close_wallet_not_empty",
            message: `${waiting} $3.00 from sales isn't available to withdraw yet. To close it for enforcement, choose the reason that applies. Money left in the wallet then shows in Money Health.`,
          },
        });
        expect(services.commandHandler).not.toHaveBeenCalled();
      },
    );

    it.each(enforcement)("lets an operator close it for %s, even when the wallet can't be read", async (reason) => {
      const read = vi.fn(async () => {
        throw new Error("settlement is down");
      });
      for (const wallet of [holding({ available: "12.50" }), { read }, undefined]) {
        const services = buildServices({ wallet });
        expect((await close(services, platformAdminActor, reason)).status).toBe(200);
        expect(services.commandHandler).toHaveBeenCalledOnce();
      }
    });

    it("closes nothing when the wallet can't be read", async () => {
      const read = vi.fn(async () => {
        throw new Error("settlement is down");
      });
      for (const wallet of [{ read }, undefined]) {
        for (const resolvedActor of [actor, platformAdminActor]) {
          const services = buildServices({ wallet });
          const response = await close(services, resolvedActor);
          expect(response.status).toBe(503);
          expect(await response.json()).toEqual({
            error: {
              code: "account_close_wallet_unavailable",
              message: "We couldn't check this account's wallet, so the account wasn't closed. Try again.",
            },
          });
          expect(services.commandHandler).not.toHaveBeenCalled();
        }
      }
    });

    it("closes an account whose wallet is empty, and suspends one whose wallet is not", async () => {
      const empty = buildServices();
      expect((await close(empty, actor)).status).toBe(200);
      expect(empty.commandHandler).toHaveBeenCalledOnce();

      const services = buildServices({ wallet: holding({ available: "12.50" }) });
      const response = await buildApp(services).request("/accounts/acc_1/suspend", { method: "POST" });
      expect(response.status).toBe(200);
      expect(services.wallet?.read).not.toHaveBeenCalled();
    });
  });

  it("returns 400 for malformed nonempty JSON", async () => {
    const services = buildServices();
    const response = await buildApp(services).request("/accounts/acc_1/suspend", {
      method: "POST",
      body: "not-json",
    });

    expect(response.status).toBe(400);
    expect(services.commandHandler).not.toHaveBeenCalled();
  });

  it.each([
    ["assign", "/accounts/acc_1/badges", { method: "POST", body: JSON.stringify({ badgeKey: "trusted-seller" }) }],
    ["remove", "/accounts/acc_1/badges/manual-payout-review", { method: "DELETE" }],
  ])("rejects an account owner attempting to %s a badge on their own account", async (_action, path, init) => {
    const services = buildServices();

    const response = await buildApp(services).request(path, {
      ...init,
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "authorization_forbidden" },
    });
    expect(services.commandHandler).not.toHaveBeenCalled();
  });

  it("allows a platform admin to assign an account badge", async () => {
    const services = buildServices({
      commandHandler: vi.fn(async () => ({
        state: { status: "active", badges: ["trusted-seller"] },
        version: 2,
      })) as never,
    });

    const response = await buildApp(services, platformAdminActor).request("/accounts/acc_1/badges", {
      method: "POST",
      body: JSON.stringify({ badgeKey: "trusted-seller" }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: "acc_1",
      badges: ["trusted-seller"],
    });
    expect(services.commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: {
          type: "AssignAccountBadge",
          badgeKey: "trusted-seller",
        },
        streamId: "identity.account-acc_1",
      }),
    );
  });

  it("rejects unsupported account badge keys", async () => {
    const services = buildServices();

    const response = await buildApp(services, platformAdminActor).request("/accounts/acc_1/badges", {
      method: "POST",
      body: JSON.stringify({ badgeKey: "vip" }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(400);
    expect(services.commandHandler).not.toHaveBeenCalled();
  });

  it("rejects a platform admin attempting to remove the retired manual payout review badge", async () => {
    const services = buildServices({
      commandHandler: vi.fn(async () => ({
        state: { status: "active", badges: [] },
        version: 3,
      })) as never,
    });

    const response = await buildApp(services, platformAdminActor).request(
      "/accounts/acc_1/badges/manual-payout-review",
      { method: "DELETE" },
    );

    expect(response.status).toBe(400);
    expect(services.commandHandler).not.toHaveBeenCalled();
  });

  it("returns the command-side account when the account projection is not available", async () => {
    const services = buildServices({
      getAccountForRead: vi.fn(async () => ({
        account_id: "acc_1",
        account_type: "personal",
        badges: [],
        founder_number: null,
        founders_window_started_at: null,
        founders_window_ends_at: null,
        display_name: "Fresh Seller",
        name: "Fresh Seller",
        status: "active",
        updated_at: "",
      })),
    });

    const response = await buildApp(services).request("/accounts/acc_1");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      account_id: "acc_1",
      display_name: "Fresh Seller",
      status: "active",
    });
    expect(services.getAccountForRead).toHaveBeenCalledWith("acc_1");
  });
});
