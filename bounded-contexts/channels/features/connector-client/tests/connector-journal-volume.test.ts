import { IDBIndex, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { coordinatorFixture } from "./coordinator-test-support";
import { liveExportFixture } from "./live-export-test-support";
import {
  createOperationJournal,
  openConnectorDatabase,
  receiptLimit,
  retainedTotalId,
} from "../integrations/connector-indexeddb";

afterEach(() => vi.restoreAllMocks());

/** Stores the kept total by hand, or removes it as in a journal from before it was kept. */
async function keepTotal(indexedDB: IDBFactory, connectionId: string, total?: number) {
  const db = await openConnectorDatabase(indexedDB);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("replay-receipts", "readwrite");
      const receipts = tx.objectStore("replay-receipts");
      if (total === undefined) receipts.delete([connectionId, retainedTotalId]);
      else receipts.put({ connectionId, reservationId: retainedTotalId, total });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** The total the journal keeps, and what the index really holds. */
async function totals(indexedDB: IDBFactory, connectionId: string) {
  const db = await openConnectorDatabase(indexedDB);
  try {
    return await new Promise<{ kept: number | undefined; indexed: number }>((resolve, reject) => {
      const tx = db.transaction("replay-receipts");
      const receipts = tx.objectStore("replay-receipts");
      const kept = receipts.get([connectionId, retainedTotalId]);
      const indexed = receipts.index("operation").count(IDBKeyRange.bound([connectionId], [connectionId, []]));
      tx.oncomplete = () => resolve({ kept: kept.result?.total, indexed: indexed.result });
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function batch() {
  const f = await coordinatorFixture("reservation");
  const operations = Array.from({ length: 100 }, (_, n) => ({
    ...f.claim.operations[0],
    operationId: `listed-${n}`,
    attemptId: `attempt-${n}`,
  }));
  f.claims[0] = { ...f.claim, operations };
  return { ...f, operations };
}

describe("connector journal at volume", () => {
  it.each(["active", "archived"])("a forward clock jump cannot erase the %s replay fence", async (kind) => {
    const f = await batch();
    if (kind === "active") f.claims[0] = { ...f.claim, operations: [f.operations[0]] };
    const start = f.now();
    expect((await f.coordinator().coordinate(f.input)).outcome).toBe("ok");
    expect((await f.journal.read(f.input.connectionId)).members).toHaveLength(kind === "active" ? 1 : 0);
    f.setNow(start + 86_400_001);
    for (const time of [null, "bad-clock", new Date(start + 30_000).toISOString()]) {
      f.request.mockResolvedValueOnce(
        Response.json(
          { reservation: null, pollWindowSeconds: 60 },
          {
            headers: time ? { "X-Channel-Server-Time": time } : {},
          },
        ),
      );
      await f.coordinator().coordinate(f.input);
    }
    f.setNow(start + 60_000);
    f.claims.push({
      ...f.claim,
      reservationId: "redelivery",
      reservedAt: new Date(f.now()).toISOString(),
      leaseExpiresAt: new Date(f.now() + 1_800_000).toISOString(),
      operations: [{ ...f.operations[0], attemptId: "next", claimGeneration: 2 }],
    });
    await f.coordinator().coordinate(f.input);
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
    expect(f.reports).toHaveLength(1);
  });

  it.each(["report", "heartbeat"])("rejects a %s time earlier than the server-issued reservation", async (source) => {
    const f = await coordinatorFixture();
    const platform = f.request.getMockImplementation()!;
    const skewed = { "X-Channel-Server-Time": new Date(f.now() - 120_000).toISOString() };
    f.request.mockImplementation(async (request) => {
      const response = await platform(request);
      response.headers.delete("X-Channel-Server-Time");
      if (source === "report" && request.url.endsWith("/report"))
        response.headers.set("X-Channel-Server-Time", skewed["X-Channel-Server-Time"]);
      return response;
    });
    await f.coordinator().coordinate(f.input);
    f.request.mockImplementation(platform);
    expect((await f.journal.read(f.input.connectionId)).reservations[0].phase).toBe("acked");
    if (source === "heartbeat") {
      f.request.mockResolvedValueOnce(Response.json({ reservation: null, pollWindowSeconds: 60 }, { headers: skewed }));
      await f.coordinator().coordinate(f.input);
    }
    f.setNow(f.now() + 86_400_000 - 60_000);
    f.claims.push({
      ...f.claim,
      reservationId: "new-lease",
      reservedAt: new Date(f.now()).toISOString(),
      leaseExpiresAt: new Date(f.now() + 1_800_000).toISOString(),
      operations: [{ ...f.claim.operations[0], attemptId: "again", claimGeneration: 2 }],
    });
    await f.coordinator().coordinate(f.input);
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
    expect((await f.journal.read(f.input.connectionId)).reservations[0].serverAckedAt).toBe(
      new Date(f.now()).toISOString(),
    );
  });

  it("retains headerless acknowledgements for a full day after the first timed heartbeat", async () => {
    const f = await coordinatorFixture();
    const platform = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (request) => {
      const response = await platform(request);
      response.headers.delete("X-Channel-Server-Time");
      return response;
    });
    await f.coordinator().coordinate(f.input);
    f.request.mockImplementation(platform);
    const read = () => f.journal.read(f.input.connectionId);
    expect((await read()).reservations[0].phase).toBe("acked");
    expect((await read()).reservations[0]).not.toHaveProperty("serverAckedAt");
    f.setNow(f.now() + 2 * 86_400_000);
    await f.coordinator().coordinate(f.input);
    expect((await read()).reservations[0].serverAckedAt).toBe(new Date(f.now()).toISOString());
    f.setNow(f.now() + 86_399_999);
    await f.coordinator().coordinate(f.input);
    expect((await read()).members).toHaveLength(1);
    f.setNow(f.now() + 1);
    await f.coordinator().coordinate(f.input);
    expect((await read()).members).toHaveLength(0);
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
  });

  it("advertises partial capacity even with only a singleton Live export executor", async () => {
    const f = await liveExportFixture();
    await keepTotal(f.indexedDB, f.input.connectionId, 159_998);
    await f.coordinator().coordinate(f.input);
    expect(f.platform.claimBodies).toEqual([{ capabilities: ["tcgplayer-live-export"], maxOperations: 2 }]);
  });

  it("indexes a day of minute batches, shipment updates and six-hour exports; backpressure ends at the first expiry", async () => {
    const f = await coordinatorFixture();
    const { connectionId } = f.input;
    const db = await openConnectorDatabase(f.indexedDB);
    const day = 86_400_000;
    // Load the durable receipt shape, not 24 hours of simulated provider traffic. The fake database spends
    // minutes sorting 160,000 keys, so each batch of 100 listings is stored as 10 and the limit drops by the rest.
    const journal = createOperationJournal(f.indexedDB, IDBKeyRange, receiptLimit - 1440 * 90);
    const seed = (fill: boolean) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction("replay-receipts", "readwrite");
        const store = tx.objectStore("replay-receipts");
        const add = (reservationId: string, count: number, minute: number) =>
          store.add({
            connectionId,
            reservationId,
            expiresAt: f.now() + day + minute * 60_000,
            operationKeys: Array.from({ length: count }, (_, n) => [connectionId, `${reservationId}-${n}`]),
          });
        if (fill) {
          // 14,400 listings + 1,440 shipment updates + 4 exports leave 14,556 of the 30,400 slots.
          for (let n = 0; n < 145; n++) add(`burst-${n}`, 100, 1439);
          add("last-burst", 56, 1439);
        } else {
          for (let minute = 0; minute < 1440; minute++) {
            add(`listing-${minute}`, 10, minute);
            add(`shipment-${minute}`, 1, minute);
            if (minute % 360 === 0) add(`export-${minute}`, 1, minute);
          }
        }
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    try {
      await seed(false);
      expect(await journal.capacity(connectionId)).toBe(4096);
      await seed(true);
      // Written past the journal, so its total is counted again, as after an update from before it was kept.
      await keepTotal(f.indexedDB, connectionId);
      await journal.expireReceipts(connectionId, f.now() + day - 1);
      expect(await journal.capacity(connectionId)).toBe(0);
      expect(await journal.capacity("another-seller")).toBe(4096);
      // From here every check and expiry uses the kept total.
      const count = vi.spyOn(IDBIndex.prototype, "count");
      await journal.expireReceipts(connectionId, f.now() + day);
      expect(await journal.capacity(connectionId)).toBe(12);
      await journal.expireReceipts(connectionId, f.now() + day);
      expect(await journal.capacity(connectionId)).toBe(12);
      expect(count).not.toHaveBeenCalled();
      expect(await totals(f.indexedDB, connectionId)).toEqual({ kept: 30_388, indexed: 30_388 });
    } finally {
      db.close();
    }
  });

  it("keeps the total with every archived batch and expiry, and leaves it when the write is interrupted", async () => {
    const f = await batch();
    const { connectionId } = f.input;
    expect((await f.coordinator().coordinate(f.input)).outcome).toBe("ok");
    expect(await totals(f.indexedDB, connectionId)).toEqual({ kept: 100, indexed: 100 });

    const next = f.operations.map((operation, n) => ({
      ...operation,
      operationId: `next-${n}`,
      attemptId: `next-${n}`,
    }));
    f.setNow(f.now() + 60_000);
    f.claims.push({
      ...f.claim,
      reservationId: "next-batch",
      reservedAt: new Date(f.now()).toISOString(),
      leaseExpiresAt: new Date(f.now() + 1_800_000).toISOString(),
      operations: next,
    });
    const original = IDBObjectStore.prototype.add;
    const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = original.apply(this, args);
      if (this.name === "replay-receipts") request.addEventListener("success", () => this.transaction.abort());
      return request;
    });
    expect((await f.coordinator().coordinate(f.input)).outcome).toBe("unknown");
    expect(await totals(f.indexedDB, connectionId)).toEqual({ kept: 100, indexed: 100 });
    add.mockRestore();
    expect((await f.coordinator().coordinate(f.input)).outcome).toBe("ok");
    expect(await totals(f.indexedDB, connectionId)).toEqual({ kept: 200, indexed: 200 });

    const journal = createOperationJournal(f.indexedDB, IDBKeyRange);
    await journal.expireReceipts(connectionId, f.now() + 86_400_000 - 1);
    expect(await totals(f.indexedDB, connectionId)).toEqual({ kept: 100, indexed: 100 });
    await journal.expireReceipts(connectionId, f.now() + 86_400_000);
    expect(await totals(f.indexedDB, connectionId)).toEqual({ kept: 0, indexed: 0 });
  });

  it.each([undefined, 50])("counts again when an expiry removes more than the kept total of %s", async (total) => {
    const f = await batch();
    const { connectionId } = f.input;
    await f.coordinator().coordinate(f.input);
    const next = f.operations.map((operation, n) => ({
      ...operation,
      operationId: `next-${n}`,
      attemptId: `next-${n}`,
    }));
    f.setNow(f.now() + 60_000);
    f.claims.push({
      ...f.claim,
      reservationId: "next-batch",
      reservedAt: new Date(f.now()).toISOString(),
      leaseExpiresAt: new Date(f.now() + 1_800_000).toISOString(),
      operations: next,
    });
    await f.coordinator().coordinate(f.input);
    const journal = createOperationJournal(f.indexedDB, IDBKeyRange);
    await keepTotal(f.indexedDB, connectionId, total);
    await journal.expireReceipts(connectionId, f.now() + 86_400_000 - 1);
    expect(await totals(f.indexedDB, connectionId)).toEqual({ kept: 100, indexed: 100 });
    // The last receipts leave nothing to count, and a wrong total must not outlive them.
    await keepTotal(f.indexedDB, connectionId, 50);
    await journal.expireReceipts(connectionId, f.now() + 86_400_000);
    expect(await totals(f.indexedDB, connectionId)).toEqual({ kept: 0, indexed: 0 });
  });

  it.each([undefined, -1, Number.NaN, 111])("counts again when the kept total is %s", async (total) => {
    const f = await batch();
    const { connectionId } = f.input;
    await f.coordinator().coordinate(f.input);
    await keepTotal(f.indexedDB, connectionId, total);
    const journal = createOperationJournal(f.indexedDB, IDBKeyRange, 110);
    expect(await journal.capacity(connectionId)).toBe(10);
    expect(await totals(f.indexedDB, connectionId)).toEqual({ kept: 100, indexed: 100 });
  });

  it("archives an acknowledged batch and fences both operation and reservation redelivery across restarts", async () => {
    const f = await batch();
    expect((await f.coordinator().coordinate(f.input)).outcome).toBe("ok");
    expect((await f.journal.read(f.input.connectionId)).members).toHaveLength(0);
    const db = await openConnectorDatabase(f.indexedDB);
    try {
      const store = db.transaction("replay-receipts").objectStore("replay-receipts");
      const receipt = await new Promise<unknown>((resolve, reject) => {
        const request = store.index("operation").get([f.input.connectionId, "listed-42"]);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      expect(receipt).toEqual({
        connectionId: f.input.connectionId,
        reservationId: f.claim.reservationId,
        expiresAt: f.now() + 86_400_000,
        operationKeys: f.operations.map((m) => [f.input.connectionId, m.operationId]).sort(),
      });
    } finally {
      db.close();
    }
    f.setNow(f.now() + 86_399_999);
    for (const [reservationId, operationId] of [
      ["new-reservation", "listed-42"],
      [f.claim.reservationId, "new-operation"],
    ]) {
      f.claims.push({
        ...f.claim,
        reservationId,
        reservedAt: new Date(f.now()).toISOString(),
        leaseExpiresAt: new Date(f.now() + 1_800_000).toISOString(),
        operations: [{ ...f.operations[0], operationId, attemptId: "next", claimGeneration: 2 }],
      });
      expect((await f.coordinator().coordinate(f.input)).outcome).not.toBe("ok");
    }
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
    expect(f.reports).toHaveLength(1);
  });

  it("an interrupted receipt write preserves the entire active journal and can be retried without dispatch", async () => {
    const f = await batch();
    const original = IDBObjectStore.prototype.add;
    const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = original.apply(this, args);
      if (this.name === "replay-receipts") this.transaction.abort();
      return request;
    });
    expect((await f.coordinator().coordinate(f.input)).outcome).toBe("unknown");
    const before = await f.journal.read(f.input.connectionId);
    expect(before.members).toHaveLength(100);
    expect(before.reservations[0].phase).toBe("acked");
    add.mockRestore();
    expect((await f.coordinator().coordinate(f.input)).outcome).toBe("ok");
    expect((await f.journal.read(f.input.connectionId)).members).toHaveLength(0);
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
  });

  it.each(["before-claim", "during-claim"])("a full receipt index fences stale work: %s", async (when) => {
    const f = await coordinatorFixture();
    const fill = () => keepTotal(f.indexedDB, f.input.connectionId, 160_000);
    if (when === "before-claim") await fill();
    else {
      // Another worker archives its work between this one's check and its admission.
      const platform = f.request.getMockImplementation()!;
      f.request.mockImplementationOnce(async (request) => {
        const response = await platform(request);
        await fill();
        return response;
      });
    }
    await f.coordinator().coordinate(f.input);
    const claim = await f.request.mock.calls[0][0].clone().json();
    if (when === "before-claim") expect(claim).toEqual({ maxOperations: 0 });
    else expect(claim).not.toHaveProperty("maxOperations");
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    expect((await f.journal.read(f.input.connectionId)).members).toHaveLength(0);
  });
});
