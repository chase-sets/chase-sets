import { describe, expect, it } from "vitest";
import {
  accountOwner,
  actor,
  anonymousOwner,
  context,
  createShippingTestHarness,
  initialize,
  jsonRequest,
  setup,
} from "./test-support";

const moved = { ...setup, origin: { ...setup.origin, line1: "2 Main St" } };
const revoke = { ...initialize, action: "revoke", labelPreference: "prepaid-label", operationId: "revoke" };

function sellerHarness(status = "active") {
  const h = createShippingTestHarness();
  h.accounts.set(accountOwner.accountId, status);
  return h;
}

describe("shipping that turns on when a seller saves a setup", () => {
  it("turns both label choices on with the save and names the system, not the seller, as the actor", async () => {
    const h = sellerHarness();
    const saved = await h.services.saveSetup(accountOwner, setup, context);
    expect(saved).toMatchObject({ supportStatus: "enabled", revision: 2, setup: { origin: setup.origin } });
    expect(h.events.map((event) => event.eventType)).toEqual([
      "fulfillment.seller-shipping.setup-recorded.v1",
      "fulfillment.seller-shipping.support-recorded.v1",
    ]);
    expect(h.events[0]!.performedByUserId).toBe(context.audit.performedByUserId);
    expect(h.events[1]).toMatchObject({
      performedByUserId: "usr_fulfillment_system",
      forAccountId: "acc_fulfillment_system",
    });
    // Exactly the fields and values a release before this one decodes.
    const after = {
      launchPolicyId: "fulfillment.seller-shipping-support.launch.v1",
      "prepaid-label": "enabled",
      "seller-label-later": "enabled",
    };
    const said = {
      userId: "usr_fulfillment_system",
      membershipId: "system",
      reason: "The seller saved a shipping setup and their account is active.",
      operationId: expect.stringMatching(/^system_[0-9a-f]{64}$/),
    };
    expect(h.events[1]!.payload).toEqual({
      state: { owner: accountOwner, revision: 2, setup: saved.setup, support: after, mergedIntoAccountId: null },
      operation: { kind: "support", owner: accountOwner, action: "initialize", labelPreference: null, ...said },
      audit: { owner: accountOwner, before: null, after, revision: 2, ...said },
    });
    expect(await h.services.readSupport(actor, accountOwner.accountId)).toEqual({
      labelPreference: "prepaid-label",
      support: { "prepaid-label": "enabled", "seller-label-later": "enabled" },
    });
  });

  it("writes nothing when the same setup is saved again and keeps shipping on for a changed one", async () => {
    const h = sellerHarness();
    const saved = await h.services.saveSetup(accountOwner, setup, context);
    expect(await h.services.saveSetup(accountOwner, setup, context)).toEqual(saved);
    expect(h.events).toHaveLength(2);
    expect(await h.services.saveSetup(accountOwner, moved, context)).toMatchObject({
      supportStatus: "enabled",
      revision: 3,
    });
    expect(h.events).toHaveLength(3);
  });

  it("never turns back on what an admin turned off", async () => {
    const h = sellerHarness();
    await h.services.saveSetup(accountOwner, setup, context);
    await h.services.changeSupport(actor, revoke, context);
    for (const input of [setup, moved])
      expect((await h.services.saveSetup(accountOwner, input, context)).supportStatus).toBe("revoked");
    expect((await h.services.readSetup(accountOwner)).supportStatus).toBe("revoked");
    const resolved = await h.services.resolveOrigin(accountOwner, moved);
    if (resolved.status !== "accepted") throw new Error("Expected the saved setup");
    expect((await h.services.readReadiness(resolved.key)).label).toMatchObject({ fact: "unavailable" });
    expect(h.events).toHaveLength(4);
  });

  it("keeps an admin's choice made before the first setup", async () => {
    const h = sellerHarness();
    await h.services.changeSupport(actor, initialize, context);
    await h.services.changeSupport(actor, revoke, context);
    expect((await h.services.saveSetup(accountOwner, setup, context)).supportStatus).toBe("revoked");
    expect(h.events).toHaveLength(3);
  });

  it.each(["suspended", "closed", "unknown"])("stays off for an account that is %s", async (status) => {
    const h = sellerHarness(status);
    if (status === "unknown") h.accounts.clear();
    expect((await h.services.saveSetup(accountOwner, setup, context)).supportStatus).toBe("missing");
    expect((await h.services.readSetup(accountOwner)).supportStatus).toBe("missing");
    expect((await h.services.resolveOrigin(accountOwner, setup)).status).toBe("accepted");
    expect(h.events).toHaveLength(1);
    // Reactivated, or known at last: the seller does not save again.
    h.accounts.set(accountOwner.accountId, "active");
    expect((await h.services.readSetup(accountOwner)).supportStatus).toBe("enabled");
  });

  it("turns on for an account that saved earlier when its setup is read, once", async () => {
    const h = createShippingTestHarness();
    const saved = await h.services.saveSetup(accountOwner, setup, context);
    h.accounts.set(accountOwner.accountId, "active");
    const read = await h.services.readSetup(accountOwner);
    expect(read).toMatchObject({ setup: saved.setup, supportStatus: "enabled", revision: 2 });
    expect(await h.makeServices().readSetup(accountOwner)).toEqual(read);
    expect(h.events).toHaveLength(2);
    expect(h.events[1]!.performedByUserId).toBe("usr_fulfillment_system");
  });

  it("turns on for an account that saved earlier when checkout resolves it, at the revision it then reads", async () => {
    const h = createShippingTestHarness();
    await h.services.saveSetup(accountOwner, setup, context);
    h.accounts.set(accountOwner.accountId, "active");
    const resolved = await h.services.resolveOrigin(accountOwner, setup);
    if (resolved.status !== "accepted") throw new Error("Expected the saved setup");
    expect(await h.services.readReadiness(resolved.key)).toMatchObject({
      label: { status: "ready" },
      provider: { status: "ready" },
      sourceRevision: resolved.sourceRevision,
      sourceTimestamp: resolved.sourceTimestamp,
    });
    expect(h.events).toHaveLength(2);
  });

  it("writes nothing when an admin reads the account", async () => {
    const h = createShippingTestHarness();
    await h.services.saveSetup(accountOwner, setup, context);
    h.accounts.set(accountOwner.accountId, "active");
    expect((await h.services.readSupport(actor, accountOwner.accountId)).support).toBeNull();
    expect(h.events).toHaveLength(1);
  });

  it("stays off for a guest and turns on once the account they sign in to saves its own setup", async () => {
    const h = sellerHarness();
    h.setActor(null);
    const guest = await jsonRequest(h.app, "/guest/seller-shipping-setup", setup, "PUT", {
      "x-checkout-anonymous-sell-list-id": anonymousOwner.anonymousSellListId,
    });
    expect(await guest.json()).toMatchObject({ supportStatus: "missing", revision: 1 });
    await h.services.invalidateAnonymousOwner(
      { owner: anonymousOwner, targetAccountId: accountOwner.accountId },
      context,
    );
    expect(await h.services.readSetup(accountOwner)).toMatchObject({ setup: null, supportStatus: "missing" });
    expect(h.events).toHaveLength(2);
    expect((await h.services.saveSetup(accountOwner, setup, context)).supportStatus).toBe("enabled");
  });
});
