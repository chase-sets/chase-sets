import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import {
  connectorDatabaseVersion,
  createOperationJournal,
  openConnectorDatabase,
} from "../integrations/connector-indexeddb";
import { parseOperationAttempt } from "../domain/operation-protocol";
import { coordinatorFixture } from "./coordinator-test-support";
import { liveExportFixture } from "./live-export-test-support";
import { newerDatabaseVersion, openDatabase } from "./raw-retention-test-support";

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

describe("connector-journal-upgrade", () => {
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
  it("preserves the no-listing-sequence connection arm", async () => {
    const f = await liveExportFixture();
    f.platform.claims.push(await f.claim());
    await f.coordinator().coordinate(f.input);
    const member = (await f.journal.read(f.input.connectionId)).members[0];
    expect(member).not.toHaveProperty("desiredStateSequence");
    expect(() => parseOperationAttempt({ ...member, desiredStateSequence: 1 })).toThrow();
  });
});
