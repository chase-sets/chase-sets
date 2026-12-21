import { describe, expect, it, vi } from "vitest";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createConnectorFeedRuntime } from "../api/runtime";
import { createSellerConnectorRoutes } from "../api/routes";
import { decodeConnectorPairingDetail } from "../domain/codecs";
import { ConnectorPairingError } from "../domain/contracts";

const actor = {
  userId: "usr_test",
  accountId: "acc_test",
  permissions: ["channels.manage"],
  sessionId: "ses_test",
  tenantId: "tnt_test",
  membershipId: "mem_test",
  roleKey: "seller",
};
const issued = { pairingId: "pair_test", revision: 1, code: "c".repeat(43), expiresAt: "2026-12-21T15:10:00.000Z" };

function harness() {
  const db: PgTransactionalPool = {
    async query() {
      throw new Error("Route contract test must not query");
    },
    async connect() {
      throw new Error("Route contract test must not transact");
    },
  };
  const service = createConnectorFeedRuntime({ db, eventStore: createPostgresEventStore({ pool: db }) });
  vi.spyOn(service, "resolveSeller").mockResolvedValue(actor);
  const create = vi.spyOn(service, "createPairingCode").mockResolvedValue(issued);
  const app = createSellerConnectorRoutes(service);
  const post = (body: string) =>
    app.request("http://localhost/connection_test/connector-pairing/code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
  const detail = vi.spyOn(service, "detail");
  const read = () => app.request("http://localhost/connection_test/connector-pairing");
  return { create, post, detail, read };
}

describe("seller connector pairing code route", () => {
  it("replaces any pairing for an empty object and keeps a live one only when asked", async () => {
    const h = harness();
    const target = { accountId: actor.accountId, connectionId: "connection_test" };
    expect((await h.post("{}")).status).toBe(200);
    expect(h.create).toHaveBeenLastCalledWith(target, actor, expect.any(Function), { keepPaired: false });
    const kept = await h.post(JSON.stringify({ keepPaired: true }));
    expect(kept.status).toBe(200);
    expect(await kept.json()).toEqual(issued);
    expect(h.create).toHaveBeenLastCalledWith(target, actor, expect.any(Function), { keepPaired: true });
  });

  it.each([
    JSON.stringify({ keepPaired: false }),
    JSON.stringify({ keepPaired: "true" }),
    JSON.stringify({ other: 1 }),
  ])("refuses %s before asking", async (body) => {
    const h = harness();
    const response = await h.post(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid-request" });
    expect(h.create).not.toHaveBeenCalled();
  });

  it("answers the pairing with whether its grantor is still on the account", async () => {
    const h = harness();
    const orphaned = {
      state: "paired",
      pairingId: "pair_test",
      revision: 2,
      codeExpiresAt: "2026-12-21T15:10:00.000Z",
      lastSeenAt: "2026-12-21T15:30:00.000Z",
      grantorActive: false,
    } as const;
    h.detail.mockResolvedValue(orphaned);
    const response = await h.read();
    expect(response.status).toBe(200);
    expect(decodeConnectorPairingDetail(await response.json())).toEqual(orphaned);
    expect(h.detail).toHaveBeenLastCalledWith(
      { accountId: actor.accountId, connectionId: "connection_test" },
      expect.any(Function),
    );
  });

  it("answers a kept live pairing with 409 and no code", async () => {
    const h = harness();
    h.create.mockRejectedValue(new ConnectorPairingError("conflict"));
    const response = await h.post(JSON.stringify({ keepPaired: true }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "conflict" });
  });
});
