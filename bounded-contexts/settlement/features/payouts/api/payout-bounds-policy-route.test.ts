import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type { SettlementApiEnv } from "../../../api";
import { createPayoutBoundsPolicyRoutes } from "./payout-bounds-policy-route";

const context = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_admin" as never,
    forAccountId: "acc_admin" as never,
  },
};

function createApp(policies: Partial<PolicyRuntime>, permissions: readonly string[], roleKey = "platform-admin") {
  const app = new Hono<SettlementApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_test",
      tenantId: "tnt_test",
      userId: "usr_admin",
      accountId: "acc_admin",
      membershipId: "mem_test",
      roleKey,
      permissions,
    });
    c.set("context", context);
    await next();
  });
  app.route("/", createPayoutBoundsPolicyRoutes(policies as PolicyRuntime));
  return app;
}

const samplePolicyValue = {
  currencyCode: "usd",
  minimumAmount: "5.00",
  maximumAmount: "10000.00",
};

describe("settlement payout-bounds policy routes", () => {
  it.each([
    ["GET", "/"],
    ["GET", "/pol_1"],
  ])("denies an account owner on %s %s before touching policy data", async (method, path) => {
    const resolvePolicy = vi.fn();
    const getPolicyDocument = vi.fn();
    const createPolicyDocument = vi.fn();
    const revisePolicyDocument = vi.fn();
    const services = { resolvePolicy, getPolicyDocument, createPolicyDocument, revisePolicyDocument };
    const app = createApp(services, ["payouts.view"], "owner");
    expect((await app.request(path, { method })).status).toBe(403);
    for (const operation of Object.values(services)) expect(operation).not.toHaveBeenCalled();
  });

  it("returns the resolved current policy for viewers", async () => {
    const resolvePolicy = vi.fn(async () => ({
      policyKey: "settlement.payout-bounds",
      value: samplePolicyValue,
      source: "policy" as const,
      documentId: "pol_1",
      effectiveFrom: "2026-05-03T00:00:00.000Z",
      effectiveUntil: null,
      resolvedAt: "2026-05-03T00:00:01.000Z",
    }));
    const getPolicyDocument = vi.fn(async () => ({
      document_id: "pol_1",
      policy_key: "settlement.payout-bounds",
      context_name: "settlement",
      schema_summary: "test",
      status: "active",
      value: samplePolicyValue,
      effective_from: "2026-05-03T00:00:00.000Z",
      effective_until: null,
      created_at: "2026-05-03T00:00:00.000Z",
      updated_at: "2026-05-03T00:00:00.000Z",
      history: [],
    }));
    const app = createApp({ resolvePolicy: resolvePolicy as PolicyRuntime["resolvePolicy"], getPolicyDocument }, [
      "payouts.platform.view",
    ]);

    const response = await app.request("/");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      policy_key: "settlement.payout-bounds",
      source: "policy",
      document_id: "pol_1",
      value: samplePolicyValue,
    });
  });

  it("requires view permission to read the current policy", async () => {
    const resolvePolicy = vi.fn();
    const app = createApp({ resolvePolicy }, []);

    const response = await app.request("/");

    expect(response.status).toBe(403);
    expect(resolvePolicy).not.toHaveBeenCalled();
  });

  it("returns a command snapshot when creating the payout-bounds policy", async () => {
    const createPolicyDocument = vi.fn(async () => ({ documentId: "pol_1", version: 1 }));
    const app = createApp({ createPolicyDocument }, ["payouts.manage"]);

    const response = await app.request("/", {
      method: "POST",
      body: JSON.stringify({
        minimumAmount: "5.00",
        maximumAmount: "10000.00",
        status: "active",
        effectiveFrom: "2026-05-03T00:00:00.000Z",
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ id: "pol_1", version: 1 });
    expect(createPolicyDocument).toHaveBeenCalledWith(
      expect.objectContaining({ policyKey: "settlement.payout-bounds" }),
      expect.objectContaining({
        value: samplePolicyValue,
        status: "active",
        actorUserId: "usr_admin",
      }),
      context,
    );
  });

  it("requires manage permission for policy revisions", async () => {
    const revisePolicyDocument = vi.fn();
    const app = createApp({ revisePolicyDocument }, ["payouts.platform.view"]);

    const response = await app.request("/pol_1", {
      method: "PUT",
      body: JSON.stringify({}),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(403);
    expect(revisePolicyDocument).not.toHaveBeenCalled();
  });

  it("revises the payout-bounds policy through the admin API", async () => {
    const revisePolicyDocument = vi.fn(async () => ({ documentId: "pol_1", version: 2 }));
    const app = createApp({ revisePolicyDocument }, ["payouts.manage"]);

    const response = await app.request("/pol_1", {
      method: "PUT",
      body: JSON.stringify({
        minimumAmount: "10.00",
        maximumAmount: "5000.00",
        status: "active",
        effectiveFrom: "2026-08-01T00:00:00.000Z",
        effectiveUntil: null,
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: "pol_1", version: 2 });
    expect(revisePolicyDocument).toHaveBeenCalledWith(
      expect.objectContaining({ policyKey: "settlement.payout-bounds" }),
      "pol_1",
      expect.objectContaining({
        value: { currencyCode: "usd", minimumAmount: "10.00", maximumAmount: "5000.00" },
        actorUserId: "usr_admin",
      }),
      context,
    );
  });

  it.each([
    ["settlement.payout-bounds", 200],
    ["some-other.policy", 404],
  ])(
    "serves a policy document to platform admins only when it belongs to this policy (%s)",
    async (policyKey, status) => {
      const getPolicyDocument = vi.fn(async () => ({
        document_id: "pol_other",
        policy_key: policyKey,
        context_name: "settlement",
        schema_summary: "test",
        status: "active",
        value: {},
        effective_from: "2026-01-01T00:00:00.000Z",
        effective_until: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        history: [],
      }));
      const app = createApp({ getPolicyDocument }, ["payouts.platform.view"]);

      const response = await app.request("/pol_other");

      expect(response.status).toBe(status);
    },
  );

  it.each([
    ["createPolicyDocument", "POST", "/"],
    ["revisePolicyDocument", "PUT", "/pol_1"],
  ] as const)("does not call a change invalid that may be stored: %s", async (service, method, path) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing = vi.fn().mockRejectedValue(await lostCommitAnswer());
      const response = await createApp({ [service]: failing }, ["payouts.manage"]).request(path, {
        method,
        body: JSON.stringify({ ...samplePolicyValue, status: "active", effectiveFrom: "2026-05-03T00:00:00.000Z" }),
        headers: { "Content-Type": "application/json" },
      });
      expect(failing).toHaveBeenCalledOnce();
      expect(response.status).toBe(500);
    } finally {
      logged.mockRestore();
    }
  });
});
