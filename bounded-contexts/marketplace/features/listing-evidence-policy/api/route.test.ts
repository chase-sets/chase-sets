import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { MarketplaceApiEnv } from "../../../api";
import { ListingEvidencePolicyError } from "../domain/policy";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type { ListingEvidencePolicyRuntime } from "./runtime";
import { createListingEvidencePolicyRoutes } from "./route";

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_admin" as never, forAccountId: "acc_admin" as never },
};

function createApp(runtime: Partial<ListingEvidencePolicyRuntime>, permissions: readonly string[]) {
  const app = new Hono<MarketplaceApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_test",
      tenantId: "tnt_test",
      userId: "usr_admin",
      accountId: "acc_admin",
      membershipId: "mem_test",
      roleKey: "platform-admin",
      permissions,
    });
    c.set("context", context);
    await next();
  });
  app.route("/", createListingEvidencePolicyRoutes(runtime as ListingEvidencePolicyRuntime));
  return app;
}

describe("Listing Evidence Policy API", () => {
  it("never answers a change as refused when nobody knows whether it was stored", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const lost = async () => {
      throw await lostCommitAnswer();
    };
    const app = createApp({ createDraft: lost, rejectDraft: lost, activateDraft: lost, createRollbackDraft: lost }, [
      "listing-evidence-policy.draft",
      "listing-evidence-policy.activate",
    ]);
    app.onError(errorHandler);
    for (const path of [
      "/drafts",
      "/drafts/pol_1/reject",
      "/drafts/pol_1/activate",
      "/documents/pol_1/rollback-draft",
    ]) {
      const response = await app.request(path, { method: "POST", body: "{}" });
      expect(response.status, path).toBe(500);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "internal_error" } });
    }
    vi.restoreAllMocks();
  });

  it("keeps view, draft, validate, and activate permissions distinct", async () => {
    const runtime = {
      getOverview: vi.fn(),
      createDraft: vi.fn(),
      validateDraft: vi.fn(),
      activateDraft: vi.fn(),
    };
    const app = createApp(runtime, ["listing-evidence-policy.view"]);

    expect((await app.request("/")).status).toBe(200);
    expect((await app.request("/drafts", { method: "POST" })).status).toBe(403);
    expect((await app.request("/drafts/pol_1/validate", { method: "POST" })).status).toBe(403);
    expect((await app.request("/drafts/pol_1/activate", { method: "POST" })).status).toBe(403);
    expect(runtime.createDraft).not.toHaveBeenCalled();
  });

  it("reads what a rule can name by a search and by every id given", async () => {
    const loadSelectorCatalog = vi.fn();
    const app = createApp({ loadSelectorCatalog }, ["listing-evidence-policy.view"]);

    expect((await app.request("/selectors")).status).toBe(200);
    await app.request("/selectors?search=Jungle%20%232&catalogItemId=cat_1&catalogItemId=cat_2&productId=cat_1%3A%3A");

    expect(loadSelectorCatalog.mock.calls).toEqual([
      [{ search: undefined, catalogItemIds: undefined, productIds: undefined }],
      [{ search: "Jungle #2", catalogItemIds: ["cat_1", "cat_2"], productIds: ["cat_1::"] }],
    ]);
  });

  it("returns the committed draft snapshot", async () => {
    const createDraft = vi.fn(async () => ({ documentId: "pol_draft", version: 1 }));
    const app = createApp({ createDraft }, ["listing-evidence-policy.draft"]);

    const response = await app.request("/drafts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policyName: "July policy", rules: [] }),
    });

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ policyId: "pol_draft", version: 1, lifecycle: "draft" });
    expect(createDraft).toHaveBeenCalledWith(
      { policyName: "July policy", rules: [], actorUserId: "usr_admin" },
      context,
    );
  });

  it("returns validation diagnostics and impact as an unprocessable result", async () => {
    const validateDraft = vi.fn(async () => ({
      documentId: "pol_draft",
      version: 1,
      valid: false,
      diagnostics: [{ code: "invalid_reference", path: "optionIds", message: "Missing option" }],
      policyHash: "sha256:policy",
      semanticDiff: { addedRuleIds: [], changedRuleIds: [], removedRuleIds: [] },
      impactPreview: { impactedListingCount: 0, sample: [], previewHash: "sha256:impact" },
    }));
    const app = createApp({ validateDraft }, ["listing-evidence-policy.validate"]);

    const response = await app.request("/drafts/pol_draft/validate", { method: "POST" });

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({ valid: false, policyHash: "sha256:policy" });
  });

  it("answers a refused validation as 400 and an unexpected failure as a server error", async () => {
    const refused = createApp(
      {
        validateDraft: vi.fn(async () => {
          throw new ListingEvidencePolicyError("Only an inactive Listing Evidence Policy draft can be validated.");
        }),
      },
      ["listing-evidence-policy.validate"],
    );
    const refusal = await refused.request("/drafts/pol_draft/validate", { method: "POST" });
    expect(refusal.status).toBe(400);
    await expect(refusal.json()).resolves.toEqual({
      error: {
        code: "validation_failed",
        message: "Only an inactive Listing Evidence Policy draft can be validated.",
      },
    });

    const broken = createApp(
      {
        validateDraft: vi.fn(async () => {
          throw new Error("column listing.catalog_item_id does not exist");
        }),
      },
      ["listing-evidence-policy.validate"],
    );
    const failure = await broken.request("/drafts/pol_draft/validate", { method: "POST" });
    expect(failure.status).toBe(500);
    expect(await failure.text()).not.toContain("catalog_item_id");
  });

  it("requires an explicit effective time and current impact acknowledgment to activate", async () => {
    const activateDraft = vi.fn(async () => {
      throw new Error("An explicit effective time is required before activation.");
    });
    const app = createApp({ activateDraft }, ["listing-evidence-policy.activate"]);

    const response = await app.request("/drafts/pol_draft/activate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ impactAcknowledgmentHash: "sha256:impact" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "activation_rejected" } });
    expect(activateDraft).toHaveBeenCalledWith(
      "pol_draft",
      expect.objectContaining({ effectiveFrom: "", impactAcknowledgmentHash: "sha256:impact" }),
      context,
    );
  });
});
