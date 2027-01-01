import { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { attachWriteConsistencyMiddleware } from "@chase-sets/bounded-context-runtime";
import { closeMultiContextTestPools } from "@chase-sets/bounded-context-runtime/test-support";
import { createPgPool } from "@chase-sets/event-core-postgres";
import { CHASE_SETS_COMMIT_RECEIPT_HEADER, decodeCommitReceipt } from "@chase-sets/http/responses";
import type { ChannelsApiEnv } from "../../../api";
import { fixture, context, owner } from "./db-support";
import { createEbayConnectionRoutes } from "../api/route";
import { createEbaySellerSetupRuntime } from "../api/setup-runtime";
import { ebaySellerSetupSchemaSql } from "../read-model/schema";
import { choice, location, policy, setupRead } from "./setup-fixtures";
import { readSetupSelection, resolveEbaySetupPolicy } from "../read-model/setup-selection";
import { materialFingerprint, parsePolicyItem } from "../domain/setup-material";
import type { SetupRead } from "../api/setup-listing";
import type { SetupWrite } from "../api/setup-location";
import type { ChannelStorageLocationAuthorityResolver } from "../../connections/domain/contracts";
import { createChannelConnectionRuntime, loadOwned } from "../../connections/api/runtime";
import { ebaySetupDeclaration } from "../domain/configuration";
import { payload } from "../../credentials/tests/fixtures";

const f = fixture("setup_selection");
beforeAll(async () => {
  await f.db().query(ebaySellerSetupSchemaSql);
});
beforeEach(async () => {
  await f.db().query("TRUNCATE channels_ebay_seller_setup");
});
async function setup() {
  const r = f.runtime({ now: () => new Date("2026-11-16T00:00:00Z") });
  vi.mocked(r.provider.exchange).mockResolvedValue({
    ...payload,
    accessExpiresAt: "2030-01-01T00:00:00Z",
    refresh: { kind: "present", token: "synthetic-refresh", expiresAt: "2030-01-01T00:00:00Z" },
  });
  const { connectionId } = await f.connect(r);
  const target = { accountId: owner, connectionId };
  const authority: ChannelStorageLocationAuthorityResolver = {
    resolve: vi.fn(async ({ accountId, storageLocationId }) => ({
      accountId,
      storageLocationId,
      revision: 1,
      status: "active" as const,
    })),
    shipFrom: vi.fn(async () => ({ name: "Main shelf", postalCode: "78701", country: "US" })),
  };
  const runtime = (
    read: SetupRead = setupRead,
    write?: SetupWrite,
    health?: Parameters<typeof createEbaySellerSetupRuntime>[0]["health"],
  ) =>
    createEbaySellerSetupRuntime({
      db: f.db(),
      eventStore: r.eventStore,
      ebayConnection: r.service,
      storageLocationAuthority: authority,
      read,
      write,
      health,
      now: () => new Date("2026-11-16T00:00:00Z"),
    });
  const snapshot = async () => ({
    selection: await readSetupSelection(f.db(), owner, connectionId),
    events: (
      await f
        .db()
        .query(
          "SELECT event_type,payload FROM event_store_events WHERE stream_id IN ($1,$2) ORDER BY global_position",
          [`channels.connection-${connectionId}`, `channels.ebay-seller-setup-${connectionId}`],
        )
    ).rows,
  });
  return { r, target, authority, runtime, snapshot };
}
describe("ebay-sandbox-setup-selection", () => {
  it("replaces atomically and fences concurrent initial selection and reselection", async () => {
    const s = await setup();
    const results = await Promise.allSettled([
      s.runtime().select(s.target, choice(), context()),
      s.runtime().select(s.target, choice(), context()),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "generation-conflict" },
    });
    expect((await s.snapshot()).selection?.setupGeneration).toBe(1);
    const reselections = await Promise.allSettled([
      s.runtime().select(s.target, choice(1), context()),
      s.runtime().select(s.target, choice(1), context()),
    ]);
    expect(reselections.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(reselections.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "generation-conflict" },
    });
    await expect(s.runtime().select(s.target, choice(1), context())).rejects.toMatchObject({
      code: "generation-conflict",
    });
    expect((await s.snapshot()).selection?.setupGeneration).toBe(2);
    const replacement = {
      ...choice(2),
      locationPairs: [{ storageLocationId: "storage-2", merchantLocationKey: "warehouse-1" }],
    };
    await s.runtime().select(s.target, replacement, context());
    expect((await loadOwned(s.r.eventStore, owner, s.target.connectionId)).state.bindings).toEqual([
      { storageLocationId: "storage-2", revision: 1 },
    ]);
  });
  it("rejects every invalid selection without changing its baseline or event stream", async () => {
    const s = await setup();
    await s.runtime().select(s.target, choice(), context());
    const before = await s.snapshot();
    const invalid = [
      { ...choice(1), policies: [] },
      { ...choice(1), locationPairs: [] },
      { ...choice(1), locationPairs: [...choice(1).locationPairs, ...choice(1).locationPairs] },
      { ...choice(1), policies: choice().policies.map((p) => ({ ...p, policyId: "unknown" })) },
      { ...choice(1), locationPairs: [{ storageLocationId: "storage-1", merchantLocationKey: "unknown" }] },
    ];
    for (const value of invalid) {
      await expect(s.runtime().select(s.target, value, context())).rejects.toMatchObject({ code: "invalid-selection" });
      expect(await s.snapshot()).toEqual(before);
    }
    for (const status of ["foreign", "retired"] as const) {
      vi.mocked(s.authority.resolve).mockResolvedValue({
        accountId: status === "foreign" ? "acc_other" : owner,
        storageLocationId: "storage-1",
        revision: 1,
        status: status === "retired" ? "retired" : "active",
      });
      await expect(s.runtime().select(s.target, choice(1), context())).rejects.toMatchObject({
        code: "invalid-selection",
      });
      expect(await s.snapshot()).toEqual(before);
    }
    const incomplete: SetupRead = async () => {
      throw new Error("synthetic-failure");
    };
    await expect(s.runtime(incomplete).select(s.target, choice(1), context())).rejects.toMatchObject({
      code: "incomplete",
    });
    expect(await s.snapshot()).toEqual(before);
    await expect(
      s.runtime().select({ ...s.target, accountId: "acc_other" }, choice(1), context("acc_other")),
    ).rejects.toThrow();
    expect(await s.snapshot()).toEqual(before);
  });
  it("stops waiting for eBay before the database ends the transaction that is saving the choice", async () => {
    const s = await setup();
    const before = await s.snapshot();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      // The database ends a transaction that is idle for 15 seconds; a longer wait never ends here.
      if (ms < 15_000) setTimeout(() => controller.abort(), 50);
      return controller.signal;
    });
    const silent: SetupRead = (_url, _token, signal) =>
      new Promise((_resolve, reject) => {
        if (signal.aborted) reject(new Error("aborted"));
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    try {
      await expect(s.runtime(silent).select(s.target, choice(), context())).rejects.toMatchObject({
        code: "incomplete",
      });
    } finally {
      deadline.mockRestore();
    }
    expect(await s.snapshot()).toEqual(before);
  });
  it("names the activation in its answer only once the save is committed", async () => {
    const s = await setup();
    const save = (setupRuntime: ReturnType<typeof s.runtime>) => {
      const app = new Hono<ChannelsApiEnv>();
      attachWriteConsistencyMiddleware(app, [{ mountPath: "/api/channels" }]);
      app.use("*", async (c, next) => {
        c.set("actor", { accountId: owner } as ChannelsApiEnv["Variables"]["actor"]);
        c.set("context", context());
        await next();
      });
      app.route("/api/channels/ebay", createEbayConnectionRoutes(s.r.service, setupRuntime));
      return app.request(`/api/channels/ebay/connections/${s.target.connectionId}/setup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(choice()),
      });
    };
    const before = await s.snapshot();
    // It is asked after the connection was activated in the same transaction.
    const readConnectionHealth = vi.fn(async () => {
      throw new Error("synthetic-failure");
    });
    const failed = await save(s.runtime(setupRead, undefined, { readConnectionHealth, submitObservation: vi.fn() }));
    expect([failed.status, await failed.json()]).toEqual([409, { error: { code: "unavailable" } }]);
    expect(readConnectionHealth).toHaveBeenCalledOnce();
    expect(await s.snapshot()).toEqual(before);
    expect([...failed.headers.keys()].filter((name) => name.startsWith("chase-sets-"))).toEqual([]);

    const saved = await save(s.runtime());
    expect([saved.status, await saved.json()]).toMatchObject([200, { status: "active" }]);
    const { rows } = await f
      .db()
      .query(
        `SELECT event_id::text AS id, global_position::text AS position FROM event_store_events
         WHERE stream_id=$1 AND event_type='channels.connection.activated'`,
        [`channels.connection-${s.target.connectionId}`],
      );
    expect(rows).toHaveLength(1);
    expect(decodeCommitReceipt(saved.headers.get(CHASE_SETS_COMMIT_RECEIPT_HEADER))).toEqual([
      { sourceContextName: "channels", maxGlobalPosition: rows[0]!.position, eventIds: [rows[0]!.id] },
    ]);
  });
  it("rolls selection and selected event back if the shipped activation guard refuses", async () => {
    const s = await setup();
    const before = await s.snapshot();
    vi.mocked(s.authority.resolve)
      .mockResolvedValueOnce({ accountId: owner, storageLocationId: "storage-1", revision: 1, status: "active" })
      .mockResolvedValue(null);
    await expect(s.runtime().select(s.target, choice(), context())).rejects.toMatchObject({
      code: "binding-not-current",
    });
    expect(await s.snapshot()).toEqual(before);
  });
});
describe("eBay location created during setup", () => {
  const requested = (generation = 0) => ({
    ...choice(generation),
    locationPairs: [{ storageLocationId: "storage-1", merchantLocationKey: null }],
  });
  // An eBay account whose locations are exactly the ones created on it.
  function account(answer: (key: string) => boolean = () => true) {
    const keys = new Set<string>();
    const read: SetupRead = async (url, token, signal) =>
      url.includes("/location")
        ? { total: keys.size, limit: 100, ...(keys.size ? { locations: [...keys].map((key) => location(key)) } : {}) }
        : setupRead(url, token, signal);
    const write = vi.fn<SetupWrite>(async (url) => {
      const key = url.split("/").at(-1)!;
      if (answer(key)) keys.add(key);
      return "answered";
    });
    return { keys, read, write };
  }
  const allow = (connectionId: string) =>
    f
      .db()
      .query("UPDATE channels_ebay_seller_bindings SET capabilities=$2 WHERE current_connection_id=$1", [
        connectionId,
        JSON.stringify(["connection", "sellerSetup", "inventoryPublication", "listingCensus"]),
      ]);

  it("creates it once, activates with it, and finds it again when setup is saved again", async () => {
    const s = await setup();
    await allow(s.target.connectionId);
    const ebay = account();
    const runtime = s.runtime(ebay.read, ebay.write);
    expect((await runtime.load(s.target)).canCreateLocations).toBe(true);
    const first = await runtime.select(s.target, requested(), context());
    expect(first.status).toBe("active");
    const [key] = [...ebay.keys];
    expect(first.selection.locationPairs).toEqual([
      expect.objectContaining({ storageLocationId: "storage-1", merchantLocationKey: key }),
    ]);
    const second = await runtime.select(s.target, requested(1), context());
    expect(second.selection.locationPairs).toEqual(first.selection.locationPairs);
    expect(ebay.write).toHaveBeenCalledTimes(1);
  });

  it("saves nothing while eBay does not show it, and finishes on the next save without a second one", async () => {
    const s = await setup();
    await allow(s.target.connectionId);
    const before = await s.snapshot();
    const slow = account(() => false);
    await expect(s.runtime(slow.read, slow.write).select(s.target, requested(), context())).rejects.toMatchObject({
      code: "location-unconfirmed",
    });
    expect(await s.snapshot()).toEqual(before);
    slow.keys.add(slow.write.mock.calls[0]![0].split("/").at(-1)!);
    expect((await s.runtime(slow.read, slow.write).select(s.target, requested(), context())).status).toBe("active");
    expect(slow.write).toHaveBeenCalledTimes(1);
  });

  it("holds no transaction open while eBay creates it", async () => {
    const s = await setup();
    await allow(s.target.connectionId);
    const ebay = account();
    // A connection of its own: asking through the pool under test would wait on the transaction it looks for.
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = `/${(await f.db().query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name}`;
    const observer = createPgPool(url.toString(), { max: 1, connectionTimeoutMillis: 10_000 });
    const open = async () =>
      (
        await observer.query<{
          open: number;
        }>(
          "SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction'",
        )
      ).rows[0]!.open;
    const during: Record<"read" | "write", number[]> = { read: [], write: [] };
    const read: SetupRead = async (...input) => {
      if (input[0].includes("/location")) during.read.push(await open());
      return ebay.read(...input);
    };
    const write: SetupWrite = async (...input) => {
      during.write.push(await open());
      return ebay.write(...input);
    };
    try {
      expect((await s.runtime(read, write).select(s.target, requested(), context())).status).toBe("active");
    } finally {
      await closeMultiContextTestPools({ channels: observer });
    }
    expect(during.write).toEqual([0]);
    // Only the save itself reads eBay inside its transaction.
    expect(during.read).toEqual([0, expect.any(Number)]);
    expect(during.read[1]).toBeGreaterThan(0);
  });

  it("refuses the save when the storage location changed after its eBay location was made", async () => {
    const s = await setup();
    await allow(s.target.connectionId);
    const before = await s.snapshot();
    const ebay = account();
    const at = (revision: number) => ({
      accountId: owner,
      storageLocationId: "storage-1",
      revision,
      status: "active" as const,
    });
    vi.mocked(s.authority.resolve).mockResolvedValueOnce(at(1)).mockResolvedValue(at(2));
    const runtime = s.runtime(ebay.read, ebay.write);
    await expect(runtime.select(s.target, requested(), context())).rejects.toMatchObject({ code: "invalid-selection" });
    expect(await s.snapshot()).toEqual(before);
    expect((await runtime.select(s.target, requested(), context())).status).toBe("active");
    expect(ebay.write).toHaveBeenCalledTimes(1);
  });

  it("turns its own location back on when the seller disabled it, and never activates with it off", async () => {
    const s = await setup();
    await allow(s.target.connectionId);
    const ebay = account();
    const first = await s.runtime(ebay.read, ebay.write).select(s.target, requested(), context());
    const [key] = [...ebay.keys];
    let enabled = false;
    let answers = false;
    const read: SetupRead = async (url, token, signal) =>
      url.includes("/location")
        ? {
            total: 1,
            limit: 100,
            locations: [{ ...location(key), merchantLocationStatus: enabled ? "ENABLED" : "DISABLED" }],
          }
        : setupRead(url, token, signal);
    const write = vi.fn<SetupWrite>(async (url) => {
      expect(url.endsWith(`/${key}/enable`)).toBe(true);
      enabled = answers;
      return "answered";
    });
    const before = await s.snapshot();
    await expect(s.runtime(read, write).select(s.target, requested(1), context())).rejects.toMatchObject({
      code: "location-unconfirmed",
    });
    expect(await s.snapshot()).toEqual(before);
    answers = true;
    const second = await s.runtime(read, write).select(s.target, requested(1), context());
    expect(second.selection.locationPairs).toEqual(first.selection.locationPairs);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("sends eBay nothing when the choice could not be saved anyway", async () => {
    const s = await setup();
    const ebay = account();
    const runtime = s.runtime(ebay.read, ebay.write);
    await f
      .db()
      .query("UPDATE channels_ebay_seller_bindings SET capabilities=$2 WHERE current_connection_id=$1", [
        s.target.connectionId,
        JSON.stringify(["connection", "sellerSetup"]),
      ]);
    expect((await runtime.load(s.target)).canCreateLocations).toBe(false);
    await expect(runtime.select(s.target, requested(), context())).rejects.toMatchObject({
      code: "location-permission",
    });
    await allow(s.target.connectionId);
    await expect(runtime.select(s.target, requested(4), context())).rejects.toMatchObject({
      code: "generation-conflict",
    });
    const unknownPolicy = {
      ...requested(),
      policies: choice().policies.map((item) => ({ ...item, policyId: "gone" })),
    };
    await expect(runtime.select(s.target, unknownPolicy, context())).rejects.toMatchObject({
      code: "invalid-selection",
    });
    const unknownLocation = {
      ...requested(),
      locationPairs: [...requested().locationPairs, { storageLocationId: "storage-2", merchantLocationKey: "gone" }],
    };
    await expect(runtime.select(s.target, unknownLocation, context())).rejects.toMatchObject({
      code: "invalid-selection",
    });
    s.authority.shipFrom = async () => null;
    await expect(runtime.select(s.target, requested(), context())).rejects.toMatchObject({ code: "location-address" });
    vi.mocked(s.authority.resolve).mockResolvedValue(null);
    await expect(runtime.select(s.target, requested(), context())).rejects.toMatchObject({ code: "invalid-selection" });
    expect(ebay.write).not.toHaveBeenCalled();
    expect((await s.snapshot()).selection).toBeNull();
  });
});
describe("ebay-sandbox-setup-activation", () => {
  it("requires all selected policies and a current credential through the shipped guard", async () => {
    const s = await setup();
    const connections = createChannelConnectionRuntime(
      { eventStore: s.r.eventStore, db: f.db() },
      {
        setupResolver: { resolve: async () => ebaySetupDeclaration("sandbox") },
        storageLocationAuthority: s.authority,
        policyAuthority: { resolve: (input) => resolveEbaySetupPolicy(f.db(), input) },
        credentialAuthority: {
          resolve: async () => ({
            accountId: owner,
            providerKey: "ebay",
            environment: "sandbox",
            generation: 1,
            status: "current",
          }),
        },
      },
    );
    const envelope = (await f.envelopes())[0];
    await expect(
      connections.activateChannelConnection(
        {
          ...s.target,
          credentialReference: envelope.row_id,
          bindings: [{ storageLocationId: "storage-1", revision: 1 }],
        },
        context(),
      ),
    ).rejects.toMatchObject({ code: "required-policy-incomplete" });
    const result = await s.runtime().select(s.target, choice(), context());
    expect(result.status).toBe("active");
    const loaded = await loadOwned(s.r.eventStore, owner, s.target.connectionId);
    expect(loaded.state).toMatchObject({
      status: "active",
      credentialReference: envelope.row_id,
      bindings: [{ storageLocationId: "storage-1", revision: 1 }],
    });
    await f.db().query("DELETE FROM channels_connection_credentials WHERE connection_id=$1", [s.target.connectionId]);
    const before = await s.snapshot();
    await expect(s.runtime().select(s.target, choice(1), context())).rejects.toThrow();
    expect(await s.snapshot()).toEqual(before);
  });
  it("refuses an expired access token without provider traffic or writes", async () => {
    const s = await setup();
    const expired = f.runtime({ now: () => new Date("2031-01-01T00:00:00Z") });
    const read = vi.fn(setupRead);
    const runtime = createEbaySellerSetupRuntime({
      db: f.db(),
      eventStore: s.r.eventStore,
      ebayConnection: expired.service,
      storageLocationAuthority: s.authority,
      read,
    });
    await expect(runtime.select(s.target, choice(), context())).rejects.toMatchObject({
      code: "credential-not-current",
    });
    expect(read).not.toHaveBeenCalled();
    expect((await s.snapshot()).selection).toBeNull();
  });
});
describe("ebay-sandbox-setup-material-baseline", () => {
  it("persists and publishes command-read material, same-id changes and paging-invariant fingerprints", async () => {
    const s = await setup();
    await s.runtime().load(s.target);
    expect((await s.snapshot()).selection).toBeNull();
    const changed: SetupRead = async (url, token, signal) =>
      url.includes("fulfillment_policy")
        ? { total: 1, fulfillmentPolicies: [policy("fulfillment", "Changed after page load")] }
        : setupRead(url, token, signal);
    const first = await s.runtime(changed).select(s.target, choice(), context());
    expect(first.selection.policies[0].materialFingerprint).toBe(
      materialFingerprint(parsePolicyItem("fulfillment", policy("fulfillment", "Changed after page load"))),
    );
    const event = (
      await s.r.eventStore.readStream({ streamId: `channels.ebay-seller-setup-${s.target.connectionId}` })
    )[0];
    expect(event).toMatchObject({
      eventType: "channels.ebay-seller-setup.selected",
      payload: first.selection,
      occurredAt: "2026-11-16T00:00:00.000Z",
    });
    expect((await s.snapshot()).selection).toEqual(first.selection);
    const second = await s.runtime().select(s.target, choice(1), context());
    expect(second.selection.policies[0].materialFingerprint).not.toBe(first.selection.policies[0].materialFingerprint);
    const paging: SetupRead = async (url, token, signal) =>
      url.includes("/location")
        ? {
            href: url,
            offset: 0,
            total: 1,
            limit: 100,
            locations: [Object.fromEntries(Object.entries(location()).reverse())],
          }
        : setupRead(url, token, signal);
    const third = await s.runtime(paging).select(s.target, choice(2), context());
    expect(third.selection.locationPairs[0].materialFingerprint).toBe(
      second.selection.locationPairs[0].materialFingerprint,
    );
  });
});
