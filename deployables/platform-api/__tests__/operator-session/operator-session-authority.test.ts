import catalogManifest from "@chase-sets/catalog/context";
import { afterEach, expect, it, vi } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { admin, adminPath, base, deniedOrigins, mounted, operator } from "./fixture";

afterEach(() => vi.useRealTimers());

function refusedPool(): PgTransactionalPool {
  return {
    connect: async () => {
      throw new Error("synthetic-custody-refusal");
    },
    query: async () => {
      throw new Error("unexpected unbound query");
    },
  };
}

it("denies independent admin authority dimensions before the retained grant backend", async () => {
  const pool = refusedPool();
  for (const [actor, status] of [
    [null, 401],
    [operator({ roleKey: "account-admin" }), 403],
    [operator({ permissions: [] }), 403],
    [operator({ authenticatedAt: null }), 400],
  ] as const) {
    const response = await admin(mounted(catalogManifest, pool, { actor }), "POST", adminPath + "/grant");
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  const app = mounted(catalogManifest, pool);
  for (const headers of deniedOrigins)
    expect((await admin(app, "POST", adminPath + "/grant", headers)).status).toBe(403);
  expect((await admin(app)).status).toBe(503);
});

it("applies the fixed global rate limit to known grants before it takes a connection for them", async () => {
  let connections = 0;
  const pool: PgTransactionalPool = {
    connect: async () => {
      connections++;
      throw new Error("synthetic-custody-refusal");
    },
    query: async <Row>() => ({ rows: [{ id: "grant_1" } as Row] }),
  };
  const app = mounted(catalogManifest, pool, { actor: null });
  const unpair = async (bearer: string) =>
    (
      await app.request(base + "/api/public/catalog/operator-session/grant", {
        method: "DELETE",
        headers: { authorization: "Bearer " + bearer },
      })
    ).status;
  // What is no grant at all is refused without using up the limit.
  for (let i = 0; i < 120; i++) expect(await unpair("invalid-" + i)).toBe(401);
  for (let i = 0; i < 120; i++) expect(await unpair("x".repeat(43))).toBe(503);
  expect(connections).toBe(120);
  expect(await unpair("x".repeat(43))).toBe(429);
  expect(connections).toBe(120);
});
