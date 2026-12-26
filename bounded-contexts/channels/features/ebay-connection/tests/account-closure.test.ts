import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createAccountClosure } from "../../account-closure/api/account-closure";
import { testContext } from "../../connections/tests/test-support";
import { createConnectionEpochs } from "../../connections/api/owner-epochs";
import { createEbayAccountClosure } from "../api/account-closure";

const closedAt = new Date("2026-12-25T08:00:00.000Z");

describe("eBay account closure", () => {
  it("refuses new authorizations before it looks for connections to end", async () => {
    const statements: string[] = [];
    const query = vi.fn(async (sql: string) => {
      statements.push(sql);
      return { rows: sql.includes("AS cleared") ? [{ cleared: false }] : [] };
    });
    const db = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as PgTransactionalPool;
    const ebay = createEbayAccountClosure({
      db,
      connectionEpochs: {
        source: vi.fn(),
        transaction: async (_keys: readonly string[], work: (db: PgTransactionalPool) => Promise<unknown>) => work(db),
      } as never,
      connectorFeed: { disconnectChannelConnectionInTransaction: vi.fn() },
      context: () => testContext,
    });
    await createAccountClosure({ db, parts: [ebay] })("acc_seller", closedAt);
    const order = [
      "pg_advisory_xact_lock",
      "INSERT INTO channels_ebay_closed_accounts",
      "DELETE FROM channels_ebay_oauth_attempts",
      "COMMIT",
      "SELECT binding_id,current_connection_id",
    ].map((text) => statements.findIndex((sql) => sql.includes(text)));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("eBay account closure with a store that must confirm it", () => {
  const consumer = { storeId: "marketplace", incarnation: "marketplace-1" };
  /** Closes against the real connection epochs, with this one consumer still to confirm. */
  async function close(route?: Error) {
    let digest = "0".repeat(64);
    const history = [
      { kind: "CREATED", sourceIncarnation: "channels-1", keyCreationEpoch: 0 },
      { kind: "REGISTERED", consumer },
      { kind: "CLOSING", epoch: 0, topologyRevision: 1 },
    ].map((record, index) => {
      digest = createHash("sha256").update(digest).update(JSON.stringify(record)).digest("hex");
      return { sequence: String(index + 1), record, digest };
    });
    const tables: Record<string, readonly Record<string, unknown>[]> = {
      channels_ebay_closed_accounts: [{ cleared: false }],
      channels_ebay_seller_bindings: [{ binding_id: "binding", current_connection_id: "chn_seller" }],
      event_configuration_store_identity: [{ store_id: "channels", incarnation: "channels-1" }],
      event_configuration_journal_heads: [{ sequence: String(history.length), digest }],
      event_configuration_guard_history: history,
      event_store_streams: [{ stream_id: "channels.connection-chn_seller" }],
    };
    const query = vi.fn(async (sql: string) => ({
      rows: Object.entries(tables).find(([table]) => sql.includes(`FROM ${table}`))?.[1] ?? [],
    }));
    const db = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as PgTransactionalPool;
    const disconnectChannelConnectionInTransaction = vi.fn();
    const ebay = createEbayAccountClosure({
      db,
      connectionEpochs: createConnectionEpochs(
        db,
        route ? [{ identity: consumer, pool: { query, connect: () => Promise.reject(route) } as never }] : [],
      ),
      connectorFeed: { disconnectChannelConnectionInTransaction },
      context: () => testContext,
    });
    const error = await createAccountClosure({ db, parts: [ebay] })("acc_seller", closedAt).catch(
      (caught: unknown) => caught,
    );
    expect(disconnectChannelConnectionInTransaction).not.toHaveBeenCalled();
    return error as Error;
  }

  it("blocks the account's stream when this release has no route to the store", async () => {
    const error = await close();
    expect(isTransientProjectionError(error)).toBe(false);
    expect(error.message).toContain("unavailable store marketplace");
  });

  it("asks for another delivery while the store is down, naming the cause", async () => {
    const error = await close(new Error("connection terminated unexpectedly"));
    expect(isTransientProjectionError(error)).toBe(true);
    expect(error.message).toContain("connection terminated unexpectedly");
  });
});
