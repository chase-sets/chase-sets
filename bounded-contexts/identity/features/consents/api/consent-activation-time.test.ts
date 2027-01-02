import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { createId } from "@chase-sets/primitives/typed-ids";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type { IdentityApiEnv } from "../../../api";
import { identityConsentPolicyPublications } from "../domain/consent-bundle";
import { consentActivationRoutes } from "./consent-activation-route";

const instant = "2027-01-03T06:00:00.000Z";

async function activate(
  effectiveAt: string | null,
  now: Date,
  activateConsentPolicyVersion = vi.fn().mockResolvedValue({ isActive: true }),
) {
  const tenantId = createId("tnt");
  const userId = createId("usr");
  const accountId = createId("acc");
  const app = new Hono<IdentityApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      tenantId,
      userId,
      accountId,
      sessionId: "test-session",
      membershipId: "test-member",
      roleKey: "platform-admin",
      permissions: ["platform-policy.manage"],
      authenticatedAt: now.toISOString(),
    });
    c.set("context", { tenantId, audit: { performedByUserId: userId, forAccountId: accountId } });
    await next();
  });
  const record = { ...identityConsentPolicyPublications["terms-of-service"], effectiveAt };
  app.route(
    "/",
    consentActivationRoutes(
      {
        activateConsentPolicyVersion,
        consentActivation: {
          streamIdFor: vi.fn(),
          read: vi.fn(),
          register: vi.fn(),
          activate: vi.fn(),
          deactivate: vi.fn(),
          guardAppendInput: vi.fn(),
        },
      },
      { publications: { ...identityConsentPolicyPublications, "terms-of-service": record }, now: () => now },
    ),
  );
  const response = await app.request("/terms-of-service/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      version: record.version,
      documentId: "doc_test",
      contentFingerprint: record.contentFingerprint,
    }),
  });
  return { response, activateConsentPolicyVersion };
}

it.each([
  [instant, -1, "publication_not_yet_effective"],
  [instant, 0, null],
  [instant, 1, null],
  [null, 0, "publication_not_activatable"],
  ["not-a-date", 0, "publication_not_activatable"],
  ["2026-02-30T00:00:00.000Z", 0, "publication_not_activatable"],
] as const)("activation with effectiveAt %s and clock offset %i", async (effectiveAt, offset, refusal) => {
  const { response, activateConsentPolicyVersion } = await activate(
    effectiveAt,
    new Date(Date.parse(instant) + offset),
  );
  expect(activateConsentPolicyVersion).toHaveBeenCalledTimes(refusal ? 0 : 1);
  expect(response.status).toBe(refusal ? 409 : 200);
  expect(await response.json()).toEqual(refusal ? { error: { code: refusal } } : { isActive: true });
});

it("does not call it a conflict when nobody knows if the activation was stored", async () => {
  const lost = vi.fn().mockRejectedValue(await lostCommitAnswer());
  const { response } = await activate(instant, new Date(instant), lost);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: { code: "activation_unavailable" } });
});
