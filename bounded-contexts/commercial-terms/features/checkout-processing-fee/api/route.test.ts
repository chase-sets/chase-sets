import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type { CommercialTermsPolicyRuntime } from "../../../support/runtime-support/policy-runtime";
import type { CommercialTermsApiEnv } from "../../../api";
import { createCheckoutProcessingFeeRoutes } from "./route";

const context = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_admin" as never,
    forAccountId: "acc_admin" as never,
  },
};

function createApp(policies: Partial<CommercialTermsPolicyRuntime>, permissions: readonly string[]) {
  const app = new Hono<CommercialTermsApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_test",
      tenantId: "tnt_test",
      userId: "usr_admin",
      accountId: "acc_admin",
      membershipId: "mem_test",
      roleKey: "admin",
      permissions,
    });
    c.set("context", context);
    await next();
  });
  app.route("/", createCheckoutProcessingFeeRoutes(policies as CommercialTermsPolicyRuntime));
  return app;
}

const samplePolicyValue = {
  enabledJurisdictions: ["US"],
  base: { percentageBps: 290, fixedAmount: "0.30" },
  methodAdjustments: [{ paymentMethodCategory: "card", percentageBpsDelta: 0, fixedAmountDelta: "0.00" }],
};

describe("commercial terms checkout processing-fee routes", () => {
  it("returns the resolved current policy for viewers", async () => {
    const resolvePolicy = vi.fn(async () => ({
      policyKey: "commercial-terms.checkout-processing-fee",
      value: samplePolicyValue,
      source: "policy" as const,
      documentId: "pol_1",
      effectiveFrom: "2026-05-03T00:00:00.000Z",
      effectiveUntil: null,
      resolvedAt: "2026-05-03T00:00:01.000Z",
    }));
    const getPolicyDocument = vi.fn(async () => ({
      document_id: "pol_1",
      policy_key: "commercial-terms.checkout-processing-fee",
      context_name: "commercial-terms",
      schema_summary: "test",
      status: "active",
      value: samplePolicyValue,
      effective_from: "2026-05-03T00:00:00.000Z",
      effective_until: null,
      created_at: "2026-05-03T00:00:00.000Z",
      updated_at: "2026-05-03T00:00:00.000Z",
      history: [],
    }));
    const app = createApp(
      { resolvePolicy: resolvePolicy as CommercialTermsPolicyRuntime["resolvePolicy"], getPolicyDocument },
      ["commercial-terms.view"],
    );

    const response = await app.request("/");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      policy_key: "commercial-terms.checkout-processing-fee",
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

  it("returns a command snapshot when creating the checkout processing-fee policy", async () => {
    const createPolicyDocument = vi.fn(async () => ({ documentId: "pol_1", version: 1 }));
    const app = createApp({ createPolicyDocument }, ["commercial-terms.manage"]);

    const response = await app.request("/", {
      method: "POST",
      body: JSON.stringify({
        enabledJurisdictions: ["US"],
        base: { percentageBps: 290, fixedAmount: "0.30" },
        methodAdjustments: [{ paymentMethodCategory: "card", percentageBpsDelta: 0, fixedAmountDelta: "0.00" }],
        status: "active",
        effectiveFrom: "2026-05-03T00:00:00.000Z",
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ id: "pol_1", version: 1 });
    expect(createPolicyDocument).toHaveBeenCalledWith(
      expect.objectContaining({ policyKey: "commercial-terms.checkout-processing-fee" }),
      expect.objectContaining({
        value: expect.objectContaining({ base: { percentageBps: 290, fixedAmount: "0.30" } }),
        status: "active",
        actorUserId: "usr_admin",
      }),
      context,
    );
  });

  it("requires manage permission for policy revisions", async () => {
    const revisePolicyDocument = vi.fn();
    const app = createApp({ revisePolicyDocument }, ["commercial-terms.view"]);

    const response = await app.request("/pol_1", {
      method: "PUT",
      body: JSON.stringify({}),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(403);
    expect(revisePolicyDocument).not.toHaveBeenCalled();
  });

  it("revises the checkout processing-fee policy through the admin API", async () => {
    const revisePolicyDocument = vi.fn(async () => ({ documentId: "pol_1", version: 2 }));
    const app = createApp({ revisePolicyDocument }, ["commercial-terms.manage"]);

    const response = await app.request("/pol_1", {
      method: "PUT",
      body: JSON.stringify({
        enabledJurisdictions: ["US"],
        base: { percentageBps: 350, fixedAmount: "0.35" },
        methodAdjustments: [],
        status: "active",
        effectiveFrom: "2026-08-01T00:00:00.000Z",
        effectiveUntil: null,
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: "pol_1", version: 2 });
    expect(revisePolicyDocument).toHaveBeenCalledWith(
      expect.objectContaining({ policyKey: "commercial-terms.checkout-processing-fee" }),
      "pol_1",
      expect.objectContaining({
        value: expect.objectContaining({ base: { percentageBps: 350, fixedAmount: "0.35" } }),
        actorUserId: "usr_admin",
      }),
      context,
    );
  });

  it("rejects policy revisions that omit the base fee percentage", async () => {
    const revisePolicyDocument = vi.fn();
    const app = createApp({ revisePolicyDocument }, ["commercial-terms.manage"]);

    const response = await app.request("/pol_1", {
      method: "PUT",
      body: JSON.stringify({
        enabledJurisdictions: ["US"],
        base: { fixedAmount: "0.35" },
        methodAdjustments: [],
        status: "active",
        effectiveFrom: "2026-08-01T00:00:00.000Z",
      }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(400);
    expect(revisePolicyDocument).not.toHaveBeenCalled();
  });

  it("returns 404 for a document id that does not belong to this policy", async () => {
    const getPolicyDocument = vi.fn(async () => ({
      document_id: "sch_other",
      policy_key: "some-other.policy",
      context_name: "commercial-terms",
      schema_summary: "test",
      status: "active",
      value: {},
      effective_from: "2026-01-01T00:00:00.000Z",
      effective_until: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      history: [],
    }));
    const app = createApp({ getPolicyDocument }, ["commercial-terms.view"]);

    const response = await app.request("/sch_other");

    expect(response.status).toBe(404);
  });

  it.each([
    ["createPolicyDocument", "POST", "/"],
    ["revisePolicyDocument", "PUT", "/pol_1"],
  ] as const)("does not call a change invalid that may be stored: %s", async (service, method, path) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing = vi.fn().mockRejectedValue(await lostCommitAnswer());
      const response = await createApp({ [service]: failing }, ["commercial-terms.manage"]).request(path, {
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
