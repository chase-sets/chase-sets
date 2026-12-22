import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ChannelsApiEnv } from "../../../api";
import { createChannelDriftRoutes } from "../api/route";
import {
  ChannelDriftError,
  type ChannelReconciliationServices,
  type ListingDifferences,
  type SettledListingDifferences,
} from "../domain/contracts";
import { listingDifferenceKey, parseListingDifferenceKey } from "../domain/differences";
import { openListingDifferenceKeeper, retainDriftGeneration, type DriftGenerationMember } from "../domain/generation";

const identity = {
  channelListingId: "chl_01.with.dots",
  decisionRevision: 12,
  observedFingerprint: "a".repeat(64),
  expectedMaterialFingerprint: "b".repeat(64),
};
const key = listingDifferenceKey(identity);

describe("listing difference keys", () => {
  it("name the exact difference the seller saw", () => {
    expect(parseListingDifferenceKey(key)).toEqual(identity);
  });

  it.each([
    ["not text", 7],
    ["empty", ""],
    ["no listing", key.replace("chl_01.with.dots", "")],
    ["a listing with a space", key.replace("chl_01", "chl 01")],
    ["a negative revision", `-${key}`],
    ["a revision with a leading zero", `0${key}`],
    ["a short fingerprint", key.replace("a".repeat(64), "a".repeat(63))],
    ["a fingerprint with a scheme", key.replace("a".repeat(64), `v1:${"a".repeat(64)}`)],
  ])("refuses %s", (_name, value) => {
    expect(() => parseListingDifferenceKey(value)).toThrow(ChannelDriftError);
  });
});

describe("open listing differences a run keeps", () => {
  const open = (identity: string): DriftGenerationMember => ({
    identity,
    kind: "foreign-edit",
    expectedFingerprint: "a".repeat(64),
    observedFingerprint: "b".repeat(64),
    settlement: "open",
    decisionRevision: 0,
    recoveryRequested: false,
  });
  const kept = (previous: readonly DriftGenerationMember[], found: readonly string[], limit: number) =>
    found.filter(openListingDifferenceKeeper(retainDriftGeneration(null, previous, false, true), limit));

  it("takes new ones only while they fit", () => {
    expect(kept([], ["listing:1", "listing:2", "listing:3"], 2)).toEqual(["listing:1", "listing:2"]);
  });

  it("never drops one the seller already has for a new one found first", () => {
    expect(
      kept([open("listing:8"), open("listing:9")], ["listing:1", "listing:2", "listing:8", "listing:9"], 3),
    ).toEqual(["listing:1", "listing:8", "listing:9"]);
  });

  it("does not count findings that are not listing differences", () => {
    expect(kept([open("finding:sale-1")], ["listing:1", "listing:2"], 1)).toEqual(["listing:1"]);
  });
});

describe("listing difference routes", () => {
  const differences: ListingDifferences = {
    providerKey: "tcgplayer",
    comparedAt: "2026-12-22T12:00:00.000Z",
    total: 0,
    otherCount: 0,
    incomplete: false,
    rows: [],
  };

  function app(contextAccount = "acc_seller") {
    const services = {
      readListingDifferences: vi.fn<ChannelReconciliationServices["readListingDifferences"]>(async () => differences),
      settleListingDifferences: vi.fn<ChannelReconciliationServices["settleListingDifferences"]>(
        async (): Promise<SettledListingDifferences> => ({ settled: 1, changed: 0 }),
      ),
    };
    const api = new Hono<ChannelsApiEnv>();
    api.use("*", async (c, next) => {
      c.set("actor", { accountId: "acc_seller", permissions: ["channels.view", "channels.manage"] });
      c.set("context", { tenantId: "tnt", audit: { performedByUserId: "usr", forAccountId: contextAccount } } as never);
      await next();
    });
    api.route("/", createChannelDriftRoutes(services as unknown as ChannelReconciliationServices));
    const settle = (body: unknown) =>
      api.request("/chn_1/listing-differences", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    return { api, services, settle };
  }

  it("read the signed-in seller's differences and hide a connection that is not theirs", async () => {
    const { api, services } = app();
    const found = await api.request("/chn_1/listing-differences");
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual(differences);
    expect(services.readListingDifferences).toHaveBeenCalledWith({ accountId: "acc_seller", connectionId: "chn_1" });
    services.readListingDifferences.mockResolvedValueOnce(null);
    expect((await api.request("/chn_1/listing-differences")).status).toBe(404);
  });

  it("settle the listed differences with the seller's one answer", async () => {
    const { services, settle } = app();
    const response = await settle({ decision: "restore", keys: [key] });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ settled: 1, changed: 0 });
    expect(services.settleListingDifferences.mock.calls[0]![0]).toEqual({
      connectionId: "chn_1",
      decision: "restore",
      keys: [key],
    });
  });

  it.each([
    ["no answer", { keys: [key] }],
    ["an unknown answer", { decision: "delete", keys: [key] }],
    ["keys that are not a list", { decision: "keep", keys: key }],
    ["a key that is not text", { decision: "keep", keys: [{ key }] }],
    ["an extra field", { decision: "keep", keys: [key], accountId: "acc_other" }],
    ["a list instead of an answer", [key]],
  ])("refuse %s before anything is settled", async (_name, body) => {
    const { services, settle } = app();
    expect((await settle(body)).status).toBe(400);
    expect(services.settleListingDifferences).not.toHaveBeenCalled();
  });

  it("refuse a request made for another account", async () => {
    const { services, settle } = app("acc_other");
    expect((await settle({ decision: "keep", keys: [key] })).status).toBe(403);
    expect(services.settleListingDifferences).not.toHaveBeenCalled();
  });
});
