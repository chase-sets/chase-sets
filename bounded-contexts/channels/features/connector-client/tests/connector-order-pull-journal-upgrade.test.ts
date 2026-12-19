import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import {
  connectorDatabaseVersion,
  createOperationJournal,
  openConnectorDatabase,
} from "../integrations/connector-indexeddb";
import { parseOperationAttempt } from "../domain/operation-protocol";
import { coordinatorFixture } from "./coordinator-test-support";
import { pullFixture } from "./connector-order-pull-test-support";
import { newerDatabaseVersion, openDatabase } from "./raw-retention-test-support";
import { parseOrderPullHandoff } from "../domain/order-pull-handoff";
import { resolveOrderPullBudget } from "../../outbound-sync/domain/order-pull-codec";

async function seedV2() {
  const f = await coordinatorFixture();
  await f.coordinator().coordinate(f.input);
  const snapshot = await f.journal.read(f.input.connectionId);
  const indexedDB = new IDBFactory();
  const db = await openDatabase(indexedDB, 2, (db) => {
    db.createObjectStore("raw-exports", { keyPath: "rawExportId" }).createIndex("expiresAt", "expiresAt");
    const attempts = db.createObjectStore("operation-attempts", { keyPath: ["connectionId", "operationId"] });
    const reservations = db.createObjectStore("reservations", { keyPath: ["connectionId", "reservationId"] });
    snapshot.members.forEach((row) => attempts.add(row));
    snapshot.reservations.forEach((row) => reservations.add(row));
  });
  db.close();
  return { indexedDB, snapshot, connectionId: f.input.connectionId };
}

describe("connector-order-pull-journal-upgrade", () => {
  it("uses the producer's captured status vocabulary for follow-up descriptors, not arbitrary strings", async () => {
    const f = await pullFixture();
    const budget = resolveOrderPullBudget(f.handoff.authority, { listReads: 0, intakeReads: 0, followUpReads: 1 });
    if (budget.kind !== "fits") throw new Error("fixture drift");
    const payload = { ...f.payload, bounds: budget.bounds, followUpReferences: ["SYNTHETIC-ORDER-1"] };
    const post = {
      kind: "fulfillment" as const,
      externalReference: `tcf.v1:${"a".repeat(64)}`,
      digest: "a".repeat(64),
      variant: "status-only" as const,
      state: "planned" as const,
      status: { surface: "detail" as const, value: "Ready to Ship" },
    };
    const handoff = {
      ...f.handoff,
      summary: null,
      progress: { ...f.handoff.progress, pages: [] },
      bundles: [{ reference: "SYNTHETIC-ORDER-1", source: "follow-up" as const, posts: [post] }],
    };
    expect(parseOrderPullHandoff(handoff, payload)).toEqual(handoff);
    for (const change of [
      { externalReference: "SYNTHETIC_PII_SENTINEL" },
      { status: { surface: "detail", value: "SYNTHETIC_PII_SENTINEL" } },
    ]) {
      expect(() =>
        parseOrderPullHandoff(
          { ...handoff, bundles: [{ ...handoff.bundles[0], posts: [{ ...post, ...change }] }] },
          payload,
        ),
      ).toThrow();
    }
  });
  it("upgrades v2 twice without rewriting either existing journal store", async () => {
    const f = await seedV2();
    const journal = createOperationJournal(f.indexedDB, IDBKeyRange);
    for (let boot = 0; boot < 2; boot++) {
      expect(await journal.read(f.connectionId)).toEqual(f.snapshot);
      const db = await openConnectorDatabase(f.indexedDB);
      expect(db.version).toBe(connectorDatabaseVersion);
      expect([...db.objectStoreNames]).toEqual([
        "operation-attempts",
        "raw-exports",
        "replay-receipts",
        "reservations",
        "scheduler-state",
      ]);
      db.close();
    }
  });
  it("aborting the current upgrade leaves v2 and every retained row byte-identical", async () => {
    const f = await seedV2();
    const open = f.indexedDB.open.bind(f.indexedDB);
    const spy = vi.spyOn(f.indexedDB, "open").mockImplementationOnce((...args) => {
      const request = open(...args);
      request.addEventListener("upgradeneeded", () => request.transaction!.abort());
      return request;
    });
    await expect(openConnectorDatabase(f.indexedDB)).rejects.toThrow("cleanup-failed");
    spy.mockRestore();
    const db = await openDatabase(f.indexedDB, 2);
    expect(db.version).toBe(2);
    db.close();
    expect(await createOperationJournal(f.indexedDB, IDBKeyRange).read(f.connectionId)).toEqual(f.snapshot);
  });
  it("refuses newer ownership without changing either store", async () => {
    const f = await seedV2();
    const db = await openDatabase(f.indexedDB, newerDatabaseVersion);
    db.close();
    await expect(createOperationJournal(f.indexedDB, IDBKeyRange).read(f.connectionId)).rejects.toThrow(
      "upgrade-required",
    );
    const owner = await openDatabase(f.indexedDB, newerDatabaseVersion);
    for (const [store, rows] of [
      ["operation-attempts", f.snapshot.members],
      ["reservations", f.snapshot.reservations],
    ] as const) {
      const values = await new Promise<unknown[]>((resolve, reject) => {
        const request = owner.transaction(store).objectStore(store).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      expect(values).toEqual(rows);
    }
    owner.close();
  });
  it.each([
    "sale-pii",
    "descriptor-pii",
    "progress-extra",
    "authority-extra",
    "date-only",
    "invalid-calendar",
    "wrong-arm",
  ])("rejects %s before any stored effect", async (fault) => {
    const f = await pullFixture();
    f.dispatch.mockImplementation(async (_u, _s, pull) => {
      const handoff = structuredClone(f.handoff);
      if (fault === "sale-pii") {
        const post = handoff.bundles[0].posts![0];
        if (post.kind !== "sale") throw new Error("synthetic fixture drift");
        const value = JSON.parse(post.bytes);
        value.payload.records[0].shipTo = { name: "SYNTHETIC_PII_SENTINEL" };
        Object.assign(post, { bytes: JSON.stringify(value) });
      } else if (fault === "descriptor-pii")
        Object.assign(handoff.bundles[0].posts![0], { shipTo: "SYNTHETIC_PII_SENTINEL" });
      else if (fault === "progress-extra")
        Object.assign(handoff.progress.pages[0], { rawDetail: "SYNTHETIC_PII_SENTINEL" });
      else if (fault === "authority-extra")
        Object.assign(handoff.authority.selector, { session: "SYNTHETIC_PII_SENTINEL" });
      else if (fault === "date-only") Object.assign(handoff.usage, { providerNotBefore: "2026-10-09" });
      else if (fault === "invalid-calendar")
        Object.assign(handoff.usage, { providerNotBefore: "2026-10-32T00:00:00.000Z" });
      else Object.assign(handoff.bundles[0].posts![0], { kind: "raw-detail" });
      await expect(pull!.save(handoff)).rejects.toThrow();
      return pull!.result("completeness-unproven");
    });
    await f.coordinator().coordinate(f.input);
    expect(f.posts).toEqual([]);
    expect(JSON.stringify(await f.journal.read(f.input.connectionId))).not.toContain("SYNTHETIC_PII_SENTINEL");
    expect(f.reports.join()).not.toContain("SYNTHETIC_PII_SENTINEL");
  });
  it("preserves the no-listing-sequence connection arm", async () => {
    const f = await pullFixture();
    await f.coordinator().coordinate(f.input);
    const member = (await f.journal.read(f.input.connectionId)).members[0];
    expect(member).not.toHaveProperty("desiredStateSequence");
    expect(() => parseOperationAttempt({ ...member, desiredStateSequence: 1 })).toThrow();
  });
});
