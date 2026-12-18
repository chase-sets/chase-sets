import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PgQueryResult, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { AdmittedConnectorInboundEvent } from "../../connector-feed/read-model/inbound";
import { parseTcgplayerFullExport } from "../../tcgplayer-csv/domain/csv";
import { tcgplayerLiveExportHeader } from "../../tcgplayer-csv/domain/profile";
import { createTcgplayerLiveExportSnapshotRuntime, liveExportSnapshotId } from "../api/runtime";
import type { LiveExportShadowImport } from "../domain/shadow-import";

const steps: string[] = [];

vi.mock("@chase-sets/event-core-postgres", () => ({
  withPgTransaction: async (db: unknown, run: (db: unknown) => Promise<unknown>) => run(db),
}));
vi.mock("../../tcgplayer-csv/api/runtime", () => ({
  persistTcgplayerExportSnapshot: async (_db: unknown, input: { snapshotId: string }) => {
    steps.push(`persist ${input.snapshotId}`);
    return { snapshotId: input.snapshotId };
  },
}));

const connectionId = "synthetic-connection";

/** Answers the consumer's own statements and records when its cursor moves. */
function consumerDb(): PgTransactionalPool & { cursor: string | null } {
  const state = { cursor: null as string | null };
  const result = <Row>(rows: Row[]): PgQueryResult<Row> => ({ rows, rowCount: rows.length });
  const query = async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes("FROM channel_connections")) return result([{ account_id: "acc_synthetic" }]);
    if (sql.startsWith("SELECT cursor FROM channel_live_export_consumer")) return result([{ cursor: state.cursor }]);
    if (sql.includes("INSERT INTO channel_live_export_consumer"))
      return result([{ revision: "1", cursor: state.cursor }]);
    if (sql.includes("FOR UPDATE")) return result([{ "?column?": 1 }]);
    if (sql.includes("SET cursor=$4")) {
      steps.push("cursor");
      state.cursor = String(values[3]);
      return result([]);
    }
    if (sql.includes("SET owner=NULL")) return result([]);
    throw new Error(`unexpected query: ${sql}`);
  };
  return Object.assign(state, { query, connect: async () => ({ query, release: () => undefined }) }) as never;
}

function exportEvent(sequence: string, quantities: readonly string[]): AdmittedConnectorInboundEvent {
  const lines = quantities.map((quantity, index) => {
    const values: Record<string, string> = {
      "TCGplayer Id": String(7_001_001 + index),
      "Product Name": "Eevee ex",
      "Total Quantity": quantity,
      "Add to Quantity": "1",
      "TCG Marketplace Price": "1.25",
      Condition: "Near Mint",
    };
    return tcgplayerLiveExportHeader.map((column) => values[column] ?? "").join(",");
  });
  const csv = [tcgplayerLiveExportHeader.join(","), ...lines].join("\n");
  const parsed = parseTcgplayerFullExport({ surface: "live", csv }, { maxRecords: 10 });
  if (parsed.kind !== "parsed") throw new Error("invalid fixture");
  return {
    sequence,
    providerEventId: `event-${sequence}`,
    content: {
      state: "available",
      payload: {
        parsed,
        fileSha256: createHash("sha256").update(csv).digest("hex"),
        capturedAt: `2026-12-16T1${sequence}:00:00.000Z`,
      },
    },
  } as unknown as AdmittedConnectorInboundEvent;
}

function runtime(
  db: PgTransactionalPool,
  events: readonly AdmittedConnectorInboundEvent[],
  shadowImport?: (input: LiveExportShadowImport) => Promise<unknown>,
) {
  return createTcgplayerLiveExportSnapshotRuntime({
    db,
    readAdmittedConnectorInboundEvents: (async () => ({
      completeness: { kind: "complete" },
      events,
      nextCursor: null,
      horizon: events.at(-1)?.sequence ?? "0",
    })) as never,
    resolveConnectorPolicy: async () => ({ maxIngestBytes: 1_000_000, maxIngestRecords: 100 }),
    ...(shadowImport ? { shadowImport } : {}),
  });
}

describe("live export shadow import (issue 12490 criterion 4)", () => {
  it("hands Inventory the newest export of the pass, with its Live columns, before the cursor moves", async () => {
    steps.length = 0;
    const db = consumerDb();
    const seen: LiveExportShadowImport[] = [];
    const shadowImport = vi.fn(async (input: LiveExportShadowImport) => {
      steps.push(`shadow ${input.snapshotId}`);
      seen.push(input);
    });

    expect(
      await runtime(db, [exportEvent("1", ["2"]), exportEvent("2", ["3", "0"])], shadowImport).consumeConnection(
        connectionId,
      ),
    ).toBe(2);

    const newest = liveExportSnapshotId("event-2");
    expect(steps).toEqual([
      `persist ${liveExportSnapshotId("event-1")}`,
      `persist ${newest}`,
      `shadow ${newest}`,
      "cursor",
    ]);
    expect(shadowImport).toHaveBeenCalledTimes(1);
    expect(seen[0]).toMatchObject({
      accountId: "acc_synthetic",
      connectionId,
      snapshotId: newest,
      exportSequence: "2",
      capturedAt: "2026-12-16T12:00:00.000Z",
    });
    expect(seen[0]!.contentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(seen[0]!.rows).toEqual([
      expect.objectContaining({
        rowNumber: 2,
        values: expect.objectContaining({
          "TCGplayer Id": "7001001",
          "Total Quantity": "3",
          "Add to Quantity": "1",
          "TCG Marketplace Price": "1.25",
          Condition: "Near Mint",
        }),
      }),
      expect.objectContaining({ rowNumber: 3, values: expect.objectContaining({ "Total Quantity": "0" }) }),
    ]);
    expect(Object.keys(seen[0]!.rows[0]!.values).sort()).toEqual([...tcgplayerLiveExportHeader].sort());
  });

  it("keeps the cursor when Inventory fails, so the next pass offers the same export again", async () => {
    steps.length = 0;
    const db = consumerDb();
    const failing = vi.fn(async () => {
      throw new Error("inventory unavailable");
    });
    await expect(runtime(db, [exportEvent("1", ["2"])], failing).consumeConnection(connectionId)).rejects.toThrow(
      "inventory unavailable",
    );
    expect(steps).not.toContain("cursor");
    expect(db.cursor).toBeNull();

    const recovered = vi.fn(async () => undefined);
    expect(await runtime(db, [exportEvent("1", ["2"])], recovered).consumeConnection(connectionId)).toBe(1);
    expect(recovered).toHaveBeenCalledWith(expect.objectContaining({ snapshotId: liveExportSnapshotId("event-1") }));
    expect(steps.at(-1)).toBe("cursor");
  });

  it("asks nothing of Inventory when the pass holds no readable export, and persists as before without the port", async () => {
    steps.length = 0;
    const shadowImport = vi.fn(async () => undefined);
    const expired = { sequence: "1", providerEventId: "event-1", content: { state: "expired" } } as never;
    expect(await runtime(consumerDb(), [expired], shadowImport).consumeConnection(connectionId)).toBe(0);
    expect(shadowImport).not.toHaveBeenCalled();

    steps.length = 0;
    expect(await runtime(consumerDb(), [exportEvent("1", ["2"])]).consumeConnection(connectionId)).toBe(1);
    expect(steps).toEqual([`persist ${liveExportSnapshotId("event-1")}`, "cursor"]);
  });
});
