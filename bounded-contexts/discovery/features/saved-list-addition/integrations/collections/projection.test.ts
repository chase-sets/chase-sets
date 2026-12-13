import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable, PgQueryResult } from "@chase-sets/event-core-postgres";
import { buildDiscoverySavedListPickerProjectionHandlers } from "./projection";

function event(type: string, streamVersion: number, data: Record<string, unknown>) {
  return buildTransportEvent(type, data, {
    id: `evt_${streamVersion}`,
    streamId: "collections.saved-list-lst_1",
    streamVersion,
    globalPosition: String(streamVersion),
    tenantId: "tnt_1",
    audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
    timing: { occurredAt: "2026-07-14T00:00:00.000Z", recordedAt: "2026-07-14T00:00:00.000Z" },
  });
}

class RecordingDb implements PgQueryable {
  public readonly calls: Array<{ sql: string; values: readonly unknown[] }> = [];

  async query<Row = Record<string, unknown>>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    this.calls.push({ sql, values });
    return { rows: [], rowCount: 1 };
  }
}

describe("Discovery Saved List Addition Collections projection", () => {
  it("creates an account-owned local picker row from the Saved List created fact", async () => {
    const db = new RecordingDb();
    const handlers = buildDiscoverySavedListPickerProjectionHandlers(db);

    await handlers["collections.saved-list.created"]?.(
      event("collections.saved-list.created", 1, {
        ownerAccountId: "acc_1",
        title: "Trade targets",
        createdAt: "2026-07-14T00:00:00.000Z",
      }),
    );

    expect(db.calls[0]?.sql).toContain("INSERT INTO discovery_saved_list_picker");
    expect(db.calls[0]?.values).toEqual(["lst_1", "acc_1", "Trade targets", 1, "2026-07-14T00:00:00.000Z"]);
  });

  it("updates local picker counts without reading Collections at request time", async () => {
    const db = new RecordingDb();
    const handlers = buildDiscoverySavedListPickerProjectionHandlers(db);

    await handlers["collections.saved-list.line-added"]?.(
      event("collections.saved-list.line-added", 2, {
        lineId: "line_1",
        trackedQuantity: 3,
        addedAt: "2026-07-14T00:01:00.000Z",
      }),
    );

    expect(db.calls[0]?.sql).toContain("tracked_unit_count = tracked_unit_count + $2");
    expect(db.calls[0]?.values).toEqual(["lst_1", 3, "line_1", 2, "2026-07-14T00:01:00.000Z"]);
  });

  const binary = process.env.DISCOVERY_SAVED_LIST_PICKER_PROJECTION_PARITY_BINARY;

  it.skipIf(binary === undefined)("matches the Rust projection across the incumbent replay roster", async () => {
    if (!binary || !isAbsolute(binary)) throw new Error("Expected an absolute projection parity binary path.");

    const when = "2026-07-14T00:01:00.000Z";
    const facts: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["created", { ownerAccountId: "acc_owned", title: "Collector's list", createdAt: when }],
      ["line-added", { lineId: "line/1%+", trackedQuantity: 3, addedAt: when }],
      ["line-changed", { lineId: "line/1%+", trackedQuantity: 0, changedAt: when }],
      ["line-reordered", { changedAt: when }],
      ["line-removed", { lineId: "line/1%+", changedAt: when }],
      ["details-changed", { title: "Updated", changedAt: when }],
      ["visibility-changed", { changedAt: null }],
      ["cover-changed", {}],
      ["archived", { archivedAt: when }],
    ];
    const inputs = facts.map(([suffix, data], index) => event(`collections.saved-list.${suffix}`, index + 1, data));
    const compiled = JSON.parse(
      execFileSync(binary, [], {
        input: JSON.stringify([...inputs, event("collections.unrelated", 10, {})]),
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 128 * 1024,
      }),
    ) as Array<{ sql: string; values: unknown[] } | null>;
    expect(compiled).toHaveLength(inputs.length + 1);
    expect(compiled.at(-1)).toBeNull();

    const db = new RecordingDb();
    const handlers = buildDiscoverySavedListPickerProjectionHandlers(db);
    expect(Object.keys(handlers).sort()).toEqual(inputs.map((input) => input.type).sort());
    for (const [index, input] of inputs.entries()) {
      const incumbent = handlers[input.type];
      if (!incumbent) throw new Error("Missing incumbent projection handler.");
      await incumbent(input);
      const call = db.calls[index];
      if (!call) throw new Error("Incumbent projection did not issue a statement.");
      expect(compiled[index]?.sql.replace(/\s+/gu, " ").trim(), input.type).toBe(call.sql.replace(/\s+/gu, " ").trim());
      expect(compiled[index]?.values, input.type).toStrictEqual(call.values);
    }
    expect(db.calls).toHaveLength(inputs.length);
  });
});
