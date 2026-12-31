import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedActor } from "@chase-sets/auth-context";
import type { MarketplaceApiEnv } from "../../../api";
import { offerAccessCases } from "../../offers/tests/offer-access-cases";
import { marketplaceMutationKindSchema, type MarketplaceMutationKind } from "../domain/contracts";
import { createMarketplaceMutationRecoveryRoutes } from "./route";

function fixture(access: Partial<ResolvedActor>) {
  const lookup = vi.fn(async () => ({ ownerStatus: "not-observed" }));
  const app = new Hono<MarketplaceApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_1",
      tenantId: "tnt_identity",
      userId: "usr_1",
      accountId: "acc_one",
      membershipId: "mbr_1",
      roleKey: "owner",
      permissions: [],
      ...access,
    });
    await next();
  });
  app.route("/", createMarketplaceMutationRecoveryRoutes(lookup as never));
  const ask = (kind: MarketplaceMutationKind, more: Record<string, string> = {}) =>
    app.request(
      `/mutation-attempts/lookup_attempt_identity_01?${new URLSearchParams({
        kind,
        target: "acc_one",
        requestHash: "a".repeat(64),
        ...more,
      })}`,
    );
  return { ask, lookup };
}

describe("Marketplace mutation recovery route", () => {
  it.each(offerAccessCases)("$who: asks about the Offer commands they may send", async ({ access, writes }) => {
    const { ask, lookup } = fixture(access);
    const guest = access.roleKey === "guest-buyer";
    const unverified = (access.withheldPermissions ?? []).length > 0;
    // Accepting and declining an Offer need the permission itself, which an unverified owner does not hold yet.
    const allowed: Partial<Record<MarketplaceMutationKind, boolean>> = {
      "offer.submit": !guest && (!access.agentGrant || writes),
      "offer.update-price": writes,
      "offer-policy.command": writes,
      "offer-payment-authorization.command": writes,
      "offer.accept": writes && !unverified,
      "offer.decline": writes && !unverified,
    };
    expect(Object.keys(allowed).sort()).toEqual(
      marketplaceMutationKindSchema.options.filter((kind) => kind.startsWith("offer")).sort(),
    );

    for (const [kind, may] of Object.entries(allowed)) {
      lookup.mockClear();
      const response = await ask(kind as MarketplaceMutationKind);
      expect(response.status, kind).toBe(may ? 200 : 403);
      expect(lookup, kind).toHaveBeenCalledTimes(may ? 1 : 0);
      if (!may) {
        await expect(response.json()).resolves.toMatchObject({
          error: {
            code: guest && kind === "offer.submit" ? "account_registration_required" : "authorization_forbidden",
          },
        });
      }
    }
  });

  it("passes on the Listing id that a create asked for, and no other command's", async () => {
    const { ask, lookup } = fixture({});
    expect((await ask("listing.create", { listingId: " lst_asked_for " })).status).toBe(200);
    expect(lookup).toHaveBeenLastCalledWith(expect.objectContaining({ listingId: "lst_asked_for" }));
    for (const [kind, listingId] of [
      ["listing.create", " "],
      ["listing.publish", "lst_asked_for"],
    ] as const) {
      expect((await ask(kind, { listingId })).status).toBe(200);
      expect(lookup).toHaveBeenLastCalledWith(expect.not.objectContaining({ listingId: expect.anything() }));
    }
    expect((await ask("listing.create", { listingId: "l".repeat(1025) })).status).toBe(400);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("answers about other commands as before", async () => {
    const { ask, lookup } = fixture({ permissions: [] });
    for (const kind of ["listing.report", "review.submit", "listing.publish"] as const) {
      expect((await ask(kind)).status, kind).toBe(200);
    }
    expect(lookup).toHaveBeenCalledTimes(3);
  });
});
