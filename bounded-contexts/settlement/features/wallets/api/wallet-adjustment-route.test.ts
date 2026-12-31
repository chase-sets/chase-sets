import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { SettlementApiEnv } from "../../../api";
import { createWalletAdjustmentRoutes } from "./wallet-adjustment-route";
import {
  StaleWalletBalanceError,
  WalletAdjustmentHaltedError,
  WalletAdjustmentLimitExceededError,
  WalletAdjustmentUnavailableError,
  type WalletAdjustmentServices,
} from "./wallet-adjustment-runtime";
import type { WalletServices } from "./runtime";
import {
  decideWalletAdjustment,
  evolveWalletAdjustment,
  initialWalletAdjustmentState,
  WALLET_ADJUSTMENT_CONTROLS_DEFAULT,
} from "../domain/wallet-adjustment";

const OPERATOR_PERMISSIONS = [
  "wallet-adjustments.view",
  "wallet-adjustments.create",
  "wallet-adjustments.approve",
  "wallet-adjustments.reverse",
];

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_operator" as never, forAccountId: "acc_operator" as never },
};

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    adjustment_id: "wad_1",
    status: "requested",
    target_account_id: "acc_target",
    direction: "credit",
    amount: "10.00",
    currency_code: "usd",
    reason_code: "goodwill-cash-credit",
    requested_by: "usr_operator",
    ...overrides,
  };
}

const DEFAULT_CONTROLS = {
  highValueCreditThresholdAmount: "500.00",
  highValueDebitThresholdAmount: "500.00",
  recentAuthMaxAgeMinutes: 15,
};

const DEFAULT_LIMITS = {
  haltNewActions: false,
  perAdjustmentMaxAmount: "1000000.00",
  perAccountWindowMaxAmount: "2000.00",
  perAccountWindowMaxCount: 5,
  perOperatorWindowMaxAmount: "10000.00",
  perOperatorWindowMaxCount: 20,
  windowHours: 24,
};

function createServices(overrides: Partial<WalletAdjustmentServices> = {}): WalletAdjustmentServices {
  return {
    deriveAdjustmentId: vi.fn(),
    resolveControls: vi.fn(async () => DEFAULT_CONTROLS as never),
    resolveLimits: vi.fn(async () => DEFAULT_LIMITS as never),
    preview: vi.fn(async () => ({ balance_revision: "wbr_abc", direction: "credit", amount: "10.00" }) as never),
    getAccountSummary: vi.fn(
      async () => ({ account_id: "acc_target", updated_at: "2026-07-13T00:00:00.000Z" }) as never,
    ),
    request: vi.fn(async () => snapshot() as never),
    approve: vi.fn(async () => snapshot({ status: "posted" }) as never),
    reject: vi.fn(async () => snapshot({ status: "rejected" }) as never),
    reverse: vi.fn(
      async () =>
        ({ original: snapshot({ status: "posted" }), reversal: snapshot({ adjustment_id: "wad_2" }) }) as never,
    ),
    getAdjustment: vi.fn(async () => snapshot({ status: "posted" }) as never),
    listAdjustments: vi.fn(async () => ({ items: [snapshot()], total: 1 }) as never),
    listIncompleteAdjustments: vi.fn(async () => [] as never),
    runReconciliation: vi.fn(async () => ({ findings: [], scanned: 0, hasMore: false }) as never),
    ...overrides,
  };
}

const walletsStub: Pick<WalletServices, "listWalletEntries"> = {
  listWalletEntries: vi.fn(async () => ({ items: [], total: 0 })),
};

function createApp(
  services: WalletAdjustmentServices,
  permissions: readonly string[] | null,
  options: Readonly<{ authenticatedAt?: string | null }> = {},
) {
  // Recently authenticated by default so every pre-existing authorization/
  // validation test below is exercising only what it names, not incidentally
  // tripping the recent-auth ("step-up") gate too -- see the dedicated
  // "recent authentication (step-up)" describe block for that gate's tests.
  const authenticatedAt = "authenticatedAt" in options ? options.authenticatedAt : new Date().toISOString();
  const app = new Hono<SettlementApiEnv>();
  app.use("*", async (c, next) => {
    c.set(
      "actor",
      permissions
        ? {
            sessionId: "ses_test",
            tenantId: "tnt_test",
            userId: "usr_operator",
            accountId: "acc_operator",
            membershipId: "mem_test",
            roleKey: "platform-admin",
            permissions,
            authenticatedAt,
          }
        : null,
    );
    c.set("context", permissions ? context : null);
    await next();
  });
  app.route("/", createWalletAdjustmentRoutes(services, walletsStub));
  return app;
}

async function post(app: Hono<SettlementApiEnv>, path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/**
 * An `approve` that runs the real `ApproveWalletAdjustment` decision for
 * the route's input against a requested adjustment, so the route maps the
 * decider's own refusal rather than a hand-built error.
 */
function approveWithDecider(requested: Readonly<{ amount: string; selfBenefiting: boolean }>) {
  return vi.fn(async (input: Parameters<WalletAdjustmentServices["approve"]>[0]) => {
    const state = decideWalletAdjustment(initialWalletAdjustmentState, {
      type: "RequestWalletAdjustment",
      adjustmentId: input.adjustmentId,
      targetAccountId: "acc_target" as never,
      direction: "credit",
      amount: requested.amount,
      currencyCode: "usd",
      reasonCode: "goodwill-cash-credit",
      explanation: null,
      evidenceReferences: [],
      requestedBy: "usr_requester" as never,
      requestedAt: "2026-07-10T00:00:00.000Z",
      selfBenefiting: requested.selfBenefiting,
    }).reduce(evolveWalletAdjustment, initialWalletAdjustmentState);
    decideWalletAdjustment(state, {
      type: "ApproveWalletAdjustment",
      approvedBy: input.approvedBy,
      approvedAt: "2026-07-10T01:00:00.000Z",
      controls: WALLET_ADJUSTMENT_CONTROLS_DEFAULT,
      createsOrIncreasesNegativeBalance: false,
      reversalAfterFundsSettled: false,
      approverBenefits: input.approverBenefits,
    });
    return snapshot({ status: "posted" }) as never;
  });
}

describe("wallet adjustment routes: authorization", () => {
  it("rejects an unauthenticated caller with 401", async () => {
    const response = await createApp(createServices(), null).request("/wallet-adjustments");
    expect(response.status).toBe(401);
  });

  it("forbids an ordinary account operator holding only payout permissions", async () => {
    const app = createApp(createServices(), ["payouts.view", "payouts.manage"]);
    expect((await app.request("/wallet-adjustments")).status).toBe(403);
    expect((await post(app, "/wallet-adjustments/preview", { targetAccountId: "acc_target" })).status).toBe(403);
    expect(
      (
        await post(app, "/wallet-adjustments", {
          targetAccountId: "acc_target",
          direction: "credit",
          amount: "1.00",
          reasonCode: "goodwill-cash-credit",
        })
      ).status,
    ).toBe(403);
  });
});

describe("wallet adjustment routes: preview", () => {
  it("previews a proposed adjustment for an authorized operator", async () => {
    const services = createServices();
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments/preview", {
      targetAccountId: "acc_target",
      direction: "credit",
      amount: "10.00",
      reasonCode: "goodwill-cash-credit",
    });
    expect(response.status).toBe(200);
    expect(services.preview).toHaveBeenCalledWith(
      expect.objectContaining({ targetAccountId: "acc_target", direction: "credit", amount: "10.00" }),
    );
  });

  it("rejects an unsupported currency with a coded 400", async () => {
    const response = await post(createApp(createServices(), OPERATOR_PERMISSIONS), "/wallet-adjustments/preview", {
      targetAccountId: "acc_target",
      direction: "credit",
      amount: "10.00",
      currencyCode: "eur",
      reasonCode: "goodwill-cash-credit",
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { details?: { code: string }[] } };
    expect(body.error.details?.[0]?.code).toBe("unsupported_currency");
  });

  it("rejects an unknown reason code", async () => {
    const response = await post(createApp(createServices(), OPERATOR_PERMISSIONS), "/wallet-adjustments/preview", {
      targetAccountId: "acc_target",
      direction: "credit",
      amount: "10.00",
      reasonCode: "made-up-reason",
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { details?: { code: string }[] } };
    expect(body.error.details?.[0]?.code).toBe("invalid_reason_code");
  });

  it("rejects a malformed account identifier", async () => {
    const response = await post(createApp(createServices(), OPERATOR_PERMISSIONS), "/wallet-adjustments/preview", {
      targetAccountId: "not-an-account",
      direction: "credit",
      amount: "10.00",
      reasonCode: "goodwill-cash-credit",
    });
    expect(response.status).toBe(400);
  });
});

describe("wallet adjustment routes: request", () => {
  const validBody = {
    targetAccountId: "acc_target",
    direction: "credit",
    amount: "10.00",
    reasonCode: "goodwill-cash-credit",
  };

  it("requests an adjustment and returns the command-owned snapshot", async () => {
    const services = createServices();
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments", validBody);
    expect(response.status).toBe(201);
    expect(services.request).toHaveBeenCalledTimes(1);
  });

  it("derives a stable server-side idempotency key so retries reuse the adjustment", async () => {
    const services = createServices();
    const app = createApp(services, OPERATOR_PERMISSIONS);
    await post(app, "/wallet-adjustments", validBody);
    await post(app, "/wallet-adjustments", validBody);
    const calls = (services.request as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][0].idempotencyKey).toBe(calls[1][0].idempotencyKey);
    expect(calls[0][0].requestedBy).toBe("usr_operator");
  });

  it("scopes the idempotency key by a standards-based Idempotency-Key header", async () => {
    const services = createServices();
    const app = createApp(services, OPERATOR_PERMISSIONS);
    await post(app, "/wallet-adjustments", validBody, { "Idempotency-Key": "op-123" });
    await post(app, "/wallet-adjustments", validBody);
    const calls = (services.request as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][0].idempotencyKey).not.toBe(calls[1][0].idempotencyKey);
  });

  it("returns 409 when the previewed balance is stale rather than posting against unseen state", async () => {
    const services = createServices({
      request: vi.fn(async () => {
        throw new StaleWalletBalanceError("wbr_old", "wbr_new");
      }),
    });
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments", {
      ...validBody,
      expectedBalanceRevision: "wbr_old",
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: { code: string; details?: { code: string }[] } };
    expect(body.error.code).toBe("conflict");
    expect(body.error.details?.[0]?.code).toBe("stale_balance_revision");
  });

  it("rejects an amount over the permitted bound", async () => {
    const response = await post(createApp(createServices(), OPERATOR_PERMISSIONS), "/wallet-adjustments", {
      ...validBody,
      amount: "9999999.00",
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { details?: { code: string }[] } };
    expect(body.error.details?.[0]?.code).toBe("amount_out_of_bounds");
  });

  it("rejects too many evidence references", async () => {
    const response = await post(createApp(createServices(), OPERATOR_PERMISSIONS), "/wallet-adjustments", {
      ...validBody,
      evidenceReferences: Array.from({ length: 25 }, (_, index) => `ref-${index}`),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { details?: { code: string }[] } };
    expect(body.error.details?.[0]?.code).toBe("too_many_evidence_references");
  });
});

describe("wallet adjustment routes: approve, reject, reverse", () => {
  it("approves and posts an existing adjustment", async () => {
    const services = createServices();
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments/wad_1/approve", {});
    expect(response.status).toBe(200);
    expect(services.approve).toHaveBeenCalledWith(
      { adjustmentId: "wad_1", approvedBy: "usr_operator", approverBenefits: false },
      expect.anything(),
    );
  });

  it("returns 404 approving a non-existent adjustment", async () => {
    const services = createServices({ getAdjustment: vi.fn(async () => null) });
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments/wad_1/approve", {});
    expect(response.status).toBe(404);
  });

  it("maps a separation-of-duties violation to 409", async () => {
    const services = createServices({
      approve: vi.fn(async () => {
        throw new (await import("../../../support/runtime-support/common")).SettlementDomainError(
          "A Wallet Adjustment cannot be approved by its requester.",
        );
      }),
    });
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments/wad_1/approve", {});
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: { code: "conflict", message: "A Wallet Adjustment cannot be approved by its requester." },
    });
  });

  it("asks about the account itself when its id was sent with spaces around it", async () => {
    const services = createServices();
    await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments", {
      targetAccountId: " acc_operator ",
      direction: "credit",
      amount: "10.00",
      reasonCode: "goodwill-cash-credit",
    });
    expect(services.request).toHaveBeenCalledWith(
      expect.objectContaining({ targetAccountId: "acc_operator", selfBenefiting: true }),
      expect.anything(),
    );
  });

  it("refuses an approver whose own account the adjustment is on", async () => {
    const services = createServices({
      getAdjustment: vi.fn(async () => snapshot({ target_account_id: "acc_operator" }) as never),
      approve: approveWithDecider({ amount: "10.00", selfBenefiting: false }),
    });
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments/wad_1/approve", {});
    expect(response.status).toBe(409);
    const message = "You can't approve a Wallet Adjustment on your own account.";
    expect(await response.json()).toEqual({
      error: { code: "conflict", message, details: [{ code: "approver_account_blocked", message }] },
    });
  });

  it("refuses a self-benefiting adjustment with a 409 conflict carrying the self_benefiting_blocked detail", async () => {
    const services = createServices({ approve: approveWithDecider({ amount: "10.00", selfBenefiting: true }) });
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments/wad_1/approve", {});
    expect(response.status).toBe(409);
    const message = "A self-benefiting Wallet Adjustment is blocked outright and cannot be approved.";
    expect(await response.json()).toEqual({
      error: { code: "conflict", message, details: [{ code: "self_benefiting_blocked", message }] },
    });
  });

  it.each(["approve", "reverse", "request"] as const)(
    "refuses to %s with an approver named in the body",
    async (command) => {
      const services = createServices();
      const app = createApp(services, OPERATOR_PERMISSIONS);
      const path = command === "request" ? "/wallet-adjustments" : `/wallet-adjustments/wad_1/${command}`;
      const request = {
        targetAccountId: "acc_target",
        direction: "credit",
        amount: "10.00",
        reasonCode: "goodwill-cash-credit",
      };
      for (const field of ["approvedByUserId", "elevationApprovedByUserId"]) {
        const response = await post(app, path, { ...request, [field]: "usr_colleague" });
        expect(response.status).toBe(400);
        const body = (await response.json()) as { error: { details?: { field: string; code: string }[] } };
        expect(body.error.details?.[0]).toMatchObject({ field, code: "approver_not_accepted" });
      }
      expect(services[command]).not.toHaveBeenCalled();
    },
  );

  it("requires the approval permission of the person who asks", async () => {
    const services = createServices();
    const app = createApp(services, ["wallet-adjustments.view", "wallet-adjustments.create"]);
    expect((await post(app, "/wallet-adjustments/wad_1/approve", {})).status).toBe(403);
    expect(services.approve).not.toHaveBeenCalled();
  });

  it("asks for a reversal as the signed-in person", async () => {
    const services = createServices();
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments/wad_1/reverse", {
      explanation: "Wrong account",
    });
    expect(response.status).toBe(201);
    expect(services.reverse).toHaveBeenCalledWith(
      { adjustmentId: "wad_1", requestedBy: "usr_operator", selfBenefiting: false, explanation: "Wrong account" },
      expect.anything(),
    );
  });
});

describe("wallet adjustment routes: recent authentication (step-up)", () => {
  const requestBody = {
    targetAccountId: "acc_target",
    direction: "credit",
    amount: "10.00",
    reasonCode: "goodwill-cash-credit",
  };

  it("rejects posting a request with a specific step-up-required response when the actor has no authentication moment", async () => {
    const services = createServices();
    const app = createApp(services, OPERATOR_PERMISSIONS, { authenticatedAt: null });
    const response = await post(app, "/wallet-adjustments", requestBody);
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("step_up_required");
    expect(services.request).not.toHaveBeenCalled();
  });

  it("rejects posting a request when the actor authenticated outside the policy's recent-auth window", async () => {
    const services = createServices();
    const stale = new Date(Date.now() - 16 * 60_000).toISOString();
    const app = createApp(services, OPERATOR_PERMISSIONS, { authenticatedAt: stale });
    const response = await post(app, "/wallet-adjustments", requestBody);
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("step_up_required");
    expect(services.request).not.toHaveBeenCalled();
  });

  it("allows posting a request when the actor authenticated within the policy's recent-auth window", async () => {
    const services = createServices();
    const fresh = new Date(Date.now() - 5 * 60_000).toISOString();
    const app = createApp(services, OPERATOR_PERMISSIONS, { authenticatedAt: fresh });
    const response = await post(app, "/wallet-adjustments", requestBody);
    expect(response.status).toBe(201);
    expect(services.request).toHaveBeenCalledTimes(1);
  });

  it("rejects approval with step-up-required when the session is not recently authenticated", async () => {
    const services = createServices();
    const app = createApp(services, OPERATOR_PERMISSIONS, { authenticatedAt: null });
    const response = await post(app, "/wallet-adjustments/wad_1/approve", {});
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("step_up_required");
    expect(services.approve).not.toHaveBeenCalled();
  });

  it("rejects reversal with step-up-required when the session is not recently authenticated", async () => {
    const services = createServices();
    const app = createApp(services, OPERATOR_PERMISSIONS, { authenticatedAt: null });
    const response = await post(app, "/wallet-adjustments/wad_1/reverse", {});
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("step_up_required");
    expect(services.reverse).not.toHaveBeenCalled();
  });

  it("does not require recent authentication to preview, reject, or read", async () => {
    const services = createServices();
    const app = createApp(services, OPERATOR_PERMISSIONS, { authenticatedAt: null });

    expect((await post(app, "/wallet-adjustments/preview", requestBody)).status).toBe(200);
    expect((await post(app, "/wallet-adjustments/wad_1/reject", {})).status).toBe(200);
    expect((await app.request("/wallet-adjustments")).status).toBe(200);
  });

  it("resolves the recent-auth window from the live policy, not a hardcoded value", async () => {
    const services = createServices({
      resolveControls: vi.fn(async () => ({
        highValueCreditThresholdAmount: "500.00",
        highValueDebitThresholdAmount: "500.00",
        recentAuthMaxAgeMinutes: 60,
      })) as never,
    });
    // 30 minutes old: stale under the ADR compiled default (15 min) but
    // fresh under this policy's revised 60-minute window.
    const authenticatedAt = new Date(Date.now() - 30 * 60_000).toISOString();
    const app = createApp(services, OPERATOR_PERMISSIONS, { authenticatedAt });
    const response = await post(app, "/wallet-adjustments", requestBody);
    expect(response.status).toBe(201);
    expect(services.request).toHaveBeenCalledTimes(1);
  });
});

describe("wallet adjustment routes: admin queries", () => {
  it("lists adjustments with a bounded limit", async () => {
    const services = createServices();
    const response = await createApp(services, OPERATOR_PERMISSIONS).request("/wallet-adjustments?limit=999");
    expect(response.status).toBe(200);
    expect((services.listAdjustments as ReturnType<typeof vi.fn>).mock.calls[0][0].limit).toBe(100);
  });

  it("rejects an invalid status filter", async () => {
    const response = await createApp(createServices(), OPERATOR_PERMISSIONS).request(
      "/wallet-adjustments?status=bogus",
    );
    expect(response.status).toBe(400);
  });

  it("returns 404 for an account with no wallet", async () => {
    const services = createServices({
      getAccountSummary: vi.fn(async () => ({ account_id: "acc_target", opened_at: null, updated_at: null }) as never),
    });
    const response = await createApp(services, OPERATOR_PERMISSIONS).request(
      "/wallet-adjustments/accounts/acc_target/summary",
    );
    expect(response.status).toBe(404);
  });

  it("returns 404 fetching an unknown adjustment", async () => {
    const services = createServices({ getAdjustment: vi.fn(async () => null) });
    const response = await createApp(services, OPERATOR_PERMISSIONS).request("/wallet-adjustments/wad_missing");
    expect(response.status).toBe(404);
  });
});

describe("wallet adjustment routes: reconciliation", () => {
  it("returns the bounded reconciliation report for an authorized viewer", async () => {
    const services = createServices({
      runReconciliation: vi.fn(
        async () =>
          ({
            findings: [
              {
                code: "approved-not-posted",
                severity: "high",
                adjustmentId: "wad_1",
                targetAccountId: "acc_target",
                message: "Approved but not posted.",
                remediation: "Resume posting.",
              },
            ],
            scanned: 1,
            hasMore: false,
          }) as never,
      ),
    });
    const response = await createApp(services, OPERATOR_PERMISSIONS).request(
      "/wallet-adjustments/reconciliation?limit=50&offset=0",
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { findings: { code: string }[]; scanned: number };
    expect(body.findings[0]?.code).toBe("approved-not-posted");
    expect(body.scanned).toBe(1);
    expect(services.runReconciliation).toHaveBeenCalledWith(expect.objectContaining({ limit: 50, offset: 0 }));
  });

  it("is not shadowed by the /:adjustmentId route -- the static reconciliation path wins", async () => {
    const services = createServices();
    const response = await createApp(services, OPERATOR_PERMISSIONS).request("/wallet-adjustments/reconciliation");
    expect(response.status).toBe(200);
    expect(services.getAdjustment).not.toHaveBeenCalled();
    expect(services.runReconciliation).toHaveBeenCalledOnce();
  });

  it("forbids a caller without the view permission", async () => {
    const response = await createApp(createServices(), ["payouts.manage"]).request(
      "/wallet-adjustments/reconciliation",
    );
    expect(response.status).toBe(403);
  });
});

describe("wallet adjustment routes: money-operations kill switch", () => {
  it("maps WalletAdjustmentHaltedError to a 503 on request", async () => {
    const services = createServices({
      request: vi.fn(async () => {
        throw new WalletAdjustmentHaltedError();
      }),
    });
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments", {
      targetAccountId: "acc_target",
      direction: "credit",
      amount: "10.00",
      reasonCode: "goodwill-cash-credit",
    });
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("wallet_adjustments_halted");
  });

  it("maps WalletAdjustmentHaltedError to a 503 on approve", async () => {
    const services = createServices({
      approve: vi.fn(async () => {
        throw new WalletAdjustmentHaltedError();
      }),
    });
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments/wad_1/approve", {});
    expect(response.status).toBe(503);
  });

  it("answers 503 on every command while the operator's accounts cannot be told", async () => {
    const unavailable = vi.fn(async () => {
      throw new WalletAdjustmentUnavailableError("operator_accounts_unavailable", "Try again in a few minutes.");
    });
    const app = createApp(
      createServices({ request: unavailable, approve: unavailable, reject: unavailable, reverse: unavailable }),
      OPERATOR_PERMISSIONS,
    );
    const request = {
      targetAccountId: "acc_target",
      direction: "credit",
      amount: "10.00",
      reasonCode: "goodwill-cash-credit",
    };
    for (const [path, body] of [
      ["/wallet-adjustments", request],
      ["/wallet-adjustments/wad_1/approve", {}],
      ["/wallet-adjustments/wad_1/reject", {}],
      ["/wallet-adjustments/wad_1/reverse", {}],
    ] as const) {
      const response = await post(app, path, body);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: { code: "operator_accounts_unavailable", message: "Try again in a few minutes." },
      });
    }
  });

  it("still allows reject while a WalletAdjustmentHaltedError would apply to other actions", async () => {
    const services = createServices();
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments/wad_1/reject", {});
    expect(response.status).toBe(200);
    expect(services.reject).toHaveBeenCalledOnce();
  });
});

describe("wallet adjustment routes: limits", () => {
  it("maps WalletAdjustmentLimitExceededError to a 429 with every violated limit", async () => {
    const services = createServices({
      request: vi.fn(async () => {
        throw new WalletAdjustmentLimitExceededError([
          { code: "per-adjustment-max-amount", message: "Amount exceeds the per-adjustment maximum." },
          { code: "per-account-window-max-count", message: "Target account would exceed the window count." },
        ]);
      }),
    });
    const response = await post(createApp(services, OPERATOR_PERMISSIONS), "/wallet-adjustments", {
      targetAccountId: "acc_target",
      direction: "credit",
      amount: "10.00",
      reasonCode: "goodwill-cash-credit",
    });
    expect(response.status).toBe(429);
    const body = (await response.json()) as { error: { code: string; details?: { code: string }[] } };
    expect(body.error.code).toBe("wallet_adjustment_limit_exceeded");
    expect(body.error.details?.map((d) => d.code)).toEqual([
      "per-adjustment-max-amount",
      "per-account-window-max-count",
    ]);
  });
});
