import { describe, expect, it, vi } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { endWorkOfDisconnectedConnections } from "../api/ended-connections";
import { payloadDigest } from "../api/payload-digest";

const at = "2026-12-25T08:00:00.000Z";
const payload = {
  kind: "ship-without-tracking" as const,
  version: 1 as const,
  connectionId: "chn_ended",
  packageId: "pkg_1",
  recordId: "record_1",
  externalOrderReference: "TCG-1",
  providerKey: "tcgplayer" as const,
  labelReference: "label_1",
  attemptKey: "attempt_1",
  shippedMessage: null,
};
const writeBack = {
  operation_id: "op_tracking",
  connection_id: "chn_ended",
  external_order_reference: "TCG-1",
  record_id: "record_1",
  package_id: "pkg_1",
  operation_kind: "tcgplayer-ship-without-tracking",
  payload,
  payload_digest: payloadDigest(payload),
  status: "failed",
  outcome: { kind: "rejected", reason: "not-connected" },
  claimed_until: null,
  enqueued_at: new Date("2026-12-24T08:00:00.000Z"),
};

function fixture(input: Readonly<{ listings?: number; writeBacks?: readonly Record<string, unknown>[] }> = {}) {
  const statements: string[] = [];
  const query = vi.fn(async (sql: string) => {
    statements.push(sql);
    if (sql.startsWith("UPDATE channel_outbound_operations")) return { rows: [], rowCount: input.listings ?? 0 };
    if (sql.startsWith("UPDATE channel_tracking_writeback_operations")) return { rows: input.writeBacks ?? [] };
    return { rows: [] };
  });
  const db = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as PgTransactionalPool;
  return { db, statements };
}

describe("work waiting on a disconnected connection", () => {
  it("ends without claiming a result, and tells Fulfillment the order was not marked shipped", async () => {
    const f = fixture({ listings: 3, writeBacks: [writeBack] });
    const recordTrackingWriteBackOutcome = vi.fn(async () => undefined);
    await expect(endWorkOfDisconnectedConnections({ db: f.db, recordTrackingWriteBackOutcome }, at)).resolves.toBe(4);
    expect(recordTrackingWriteBackOutcome.mock.calls).toEqual([
      [
        expect.anything(),
        expect.objectContaining({ operationId: "op_tracking", connectionId: "chn_ended" }),
        { outcome: { kind: "rejected", reason: "not-connected" } },
        at,
      ],
    ]);
    expect(f.statements.at(-1)).toBe("COMMIT");
  });

  it("leaves work an extension already holds to its lease", async () => {
    const f = fixture();
    await expect(endWorkOfDisconnectedConnections({ db: f.db }, at)).resolves.toBe(0);
    const updates = f.statements.filter((sql) => sql.startsWith("UPDATE"));
    expect(updates).toHaveLength(2);
    for (const sql of updates) {
      expect(sql).toContain("waiting.status='pending'");
      expect(sql).toContain("connection.status='disconnected'");
    }
  });

  it("keeps the work waiting when its report cannot be stored", async () => {
    const f = fixture({ writeBacks: [writeBack] });
    await expect(
      endWorkOfDisconnectedConnections(
        { db: f.db, recordTrackingWriteBackOutcome: vi.fn().mockRejectedValue(new Error("not stored")) },
        at,
      ),
    ).rejects.toThrow("not stored");
    expect(f.statements).toContain("ROLLBACK");
    expect(f.statements).not.toContain("COMMIT");
  });
});
