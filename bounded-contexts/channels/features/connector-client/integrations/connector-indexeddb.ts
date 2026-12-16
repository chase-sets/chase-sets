import { canonicalJson } from "../../outbound-sync/domain/validation";
import { RetentionError } from "../domain/raw-export-record";
import { assertHandoffTransition } from "../domain/order-pull-handoff";
import { assertLiveExportHandoffTransition } from "../domain/live-export-handoff";
import { assertStagedImportTimingTransition } from "../domain/staged-import-dispatch";
import {
  OperationProtocolError,
  assertTotalResult,
  journalLimit,
  parseOperationAttempt,
  parseOperationReservation,
  parseExecutorResult,
  canRetryAbandoned,
  refreshedPullMembership,
  unstartedStagedAdmission,
  type OperationAttempt,
  type OperationReservation,
} from "../domain/operation-protocol";

export const connectorDatabaseName = "connector-raw-exports";
// Older clients must not dispatch from just the active stores after compaction.
export const connectorDatabaseVersion = 5;
const previousStores = ["raw-exports", "operation-attempts", "reservations"] as const;
export const connectorStores = [...previousStores, "replay-receipts"] as const;
export const receiptLimit = 160_000;

// Timing metadata has no replay authority. Keep it independent of journal
// schema upgrades and commit each debit before the provider effect can start.
export async function changeProviderBudget<T>(
  indexedDB: IDBFactory,
  connectionId: string,
  change: (previous: unknown, otherRows?: unknown[]) => { next?: unknown; result: T },
  activate = false,
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("connector-provider-timing", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("budgets");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("budgets", "readwrite", { durability: "strict" });
      const store = tx.objectStore("budgets");
      const keys = activate ? store.getAllKeys() : undefined;
      const read = activate ? store.getAll() : store.get(connectionId);
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error ?? new Error("provider-budget-unavailable"));
      read.onsuccess = () => {
        try {
          const all = keys?.result;
          const previous = all ? read.result[all.indexOf(connectionId)] : read.result;
          const { next, result } = change(
            previous,
            all?.flatMap((key, i) => (key === connectionId ? [] : [read.result[i]])),
          );
          if (all) for (const key of all) if (key !== connectionId) store.delete(key);
          if (next) store.put(next, connectionId);
          value = result;
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
    });
  } finally {
    db.close();
  }
}

// Seller-local sign-in state has no replay authority either. One row, for the paired connection
// only: whether it was last seen signed out, or a recovery the server has not yet acknowledged.
// The hint is optional, so opening its database is bounded: a blocked or slow open is a storage
// failure, and a connection that opens after its caller gave up is closed at once.
const sellerSignInStore = "pairing";
const sellerSignInKey = "current";
const sellerSignInOpenMs = 1000;
function openSellerSignIn(indexedDB: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("connector-seller-sign-in", 1);
    let refused = false;
    const refuse = (error: unknown) => {
      clearTimeout(timer);
      if (refused) return;
      refused = true;
      reject(error);
    };
    const timer = setTimeout(() => refuse(new Error("seller-sign-in-unavailable")), sellerSignInOpenMs);
    open.onblocked = () => refuse(new Error("seller-sign-in-unavailable"));
    open.onerror = () => refuse(open.error);
    open.onupgradeneeded = () => {
      if (refused) open.transaction!.abort();
      else open.result.createObjectStore(sellerSignInStore);
    };
    open.onsuccess = () => {
      clearTimeout(timer);
      const db = open.result;
      db.onversionchange = () => db.close();
      if (refused) db.close();
      else resolve(db);
    };
  });
}

/** `next: null` deletes the row; `undefined` leaves it. */
export async function changeSellerSignIn<T>(
  indexedDB: IDBFactory,
  change: (previous: unknown) => { next?: unknown; result: T },
): Promise<T> {
  const db = await openSellerSignIn(indexedDB);
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(sellerSignInStore, "readwrite", { durability: "strict" });
      const store = tx.objectStore(sellerSignInStore);
      const read = store.get(sellerSignInKey);
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error ?? new Error("seller-sign-in-unavailable"));
      read.onsuccess = () => {
        try {
          const { next, result } = change(read.result);
          if (next === null) store.delete(sellerSignInKey);
          else if (next !== undefined) store.put(next, sellerSignInKey);
          value = result;
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
    });
  } finally {
    db.close();
  }
}

export function openConnectorDatabase(indexedDB: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(connectorDatabaseName, connectorDatabaseVersion);
    let refused = false;
    const refuse = () => {
      refused = true;
      clearTimeout(timer);
      reject(new RetentionError("cleanup-failed"));
    };
    const timer = setTimeout(refuse, 1000);
    request.onblocked = refuse;
    request.onerror = () => {
      clearTimeout(timer);
      reject(new RetentionError(request.error?.name === "VersionError" ? "upgrade-required" : "cleanup-failed"));
    };
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (
        refused ||
        (event.oldVersion === 1 &&
          (db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains("raw-exports"))) ||
        (event.oldVersion >= 2 &&
          (db.objectStoreNames.length !== previousStores.length ||
            previousStores.some((name) => !db.objectStoreNames.contains(name))))
      ) {
        request.transaction!.abort();
        return;
      }
      if (event.oldVersion === 0)
        db.createObjectStore("raw-exports", { keyPath: "rawExportId" }).createIndex("expiresAt", "expiresAt");
      if (event.oldVersion < 2) {
        db.createObjectStore("operation-attempts", { keyPath: ["connectionId", "operationId"] });
        db.createObjectStore("reservations", { keyPath: ["connectionId", "reservationId"] });
      }
      const receipts = db.createObjectStore("replay-receipts", { keyPath: ["connectionId", "reservationId"] });
      receipts.createIndex("operation", "operationKeys", { unique: true, multiEntry: true });
      receipts.createIndex("expires", ["connectionId", "expiresAt"]);
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      const db = request.result;
      db.onversionchange = () => db.close();
      if (refused) {
        db.close();
        return;
      }
      if (
        db.objectStoreNames.length !== connectorStores.length ||
        connectorStores.some((name) => !db.objectStoreNames.contains(name))
      ) {
        db.close();
        reject(new RetentionError("upgrade-required"));
      } else resolve(db);
    };
  });
}

export type OperationJournal = Readonly<{
  members: readonly OperationAttempt[];
  reservations: readonly OperationReservation[];
}>;
export function assertCompleteJournal(journal: OperationJournal): void {
  const members = new Map(journal.members.map((member) => [member.operationId, member]));
  const reservations = new Map(journal.reservations.map((reservation) => [reservation.reservationId, reservation]));
  if (members.size !== journal.members.length || reservations.size !== journal.reservations.length)
    throw new OperationProtocolError("incomplete-authority");
  for (const member of members.values()) {
    const reservation = reservations.get(member.reservationId);
    if (
      !reservation ||
      !reservation.memberOperationIds.includes(member.operationId) ||
      reservation.connectionId !== member.connectionId ||
      reservation.leaseExpiresAt !== member.leaseExpiresAt ||
      // Connection-subject pulls and exports are single-member reservations.
      (!("desiredStateSequence" in member) && reservation.memberOperationIds.length !== 1)
    )
      throw new OperationProtocolError("incomplete-authority");
    if (member.receipt) assertTotalResult(member.receipt, [member]);
    if (["reported", "acked"].includes(member.state) && member.state !== reservation.phase)
      throw new OperationProtocolError("incomplete-authority");
  }
  for (const reservation of reservations.values()) {
    const exact: OperationAttempt[] = [];
    for (const id of reservation.memberOperationIds) {
      const member = members.get(id);
      if (!member || member.reservationId !== reservation.reservationId)
        throw new OperationProtocolError("incomplete-authority");
      if (["reported", "acked"].includes(reservation.phase) && member.state !== reservation.phase)
        throw new OperationProtocolError("incomplete-authority");
      exact.push(member);
    }
    if (reservation.phase === "prepared" && exact.some((member) => member.state !== "prepared"))
      throw new OperationProtocolError("incomplete-authority");
    if (reservation.reportEnvelope) {
      const { outcomes, runSettlement } = reservation.reportEnvelope;
      assertTotalResult(parseExecutorResult({ outcomes, ...(runSettlement ? { runSettlement } : {}) }), exact);
      const ids = reservation.reportEnvelope.outcomes.map((outcome) => outcome.operationId);
      if (canonicalJson(ids) !== canonicalJson([...ids].sort()))
        throw new OperationProtocolError("incomplete-authority");
    }
  }
}

export function createOperationJournal(indexedDB: IDBFactory, ranges: typeof IDBKeyRange) {
  const connectionRange = (connectionId: string) => ranges.bound([connectionId], [connectionId, []]);

  async function expireReceipts(connectionId: string, serverTime: number) {
    const db = await openConnectorDatabase(indexedDB);
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("replay-receipts", "readwrite");
        const receipts = tx.objectStore("replay-receipts");
        const expired = receipts
          .index("expires")
          .getAllKeys(ranges.bound([connectionId], [connectionId, serverTime]), 256);
        expired.onsuccess = () => {
          for (const key of expired.result) receipts.delete(key);
        };
        tx.onabort = tx.onerror = () => reject(new OperationProtocolError("incomplete-authority"));
        tx.oncomplete = () => resolve();
      });
    } finally {
      db.close();
    }
  }

  async function capacity(connectionId: string) {
    const db = await openConnectorDatabase(indexedDB);
    try {
      return await new Promise<number>((resolve, reject) => {
        const tx = db.transaction(["operation-attempts", "replay-receipts"], "readonly");
        const receipts = tx.objectStore("replay-receipts");
        const active = tx.objectStore("operation-attempts").count(connectionRange(connectionId));
        const count = receipts.index("operation").count(connectionRange(connectionId));
        tx.onabort = tx.onerror = () => reject(new OperationProtocolError("incomplete-authority"));
        tx.oncomplete = () =>
          resolve(Math.max(0, Math.min(journalLimit - active.result, receiptLimit - count.result - active.result)));
      });
    } finally {
      db.close();
    }
  }

  async function transaction(
    connectionId: string,
    expected?: OperationJournal,
    replacement?: OperationJournal,
    archive = false,
  ): Promise<OperationJournal> {
    const db = await openConnectorDatabase(indexedDB);
    try {
      return await new Promise<OperationJournal>((resolve, reject) => {
        const tx = db.transaction(
          ["operation-attempts", "reservations", "replay-receipts"],
          expected ? "readwrite" : "readonly",
        );
        let failure: unknown;
        let result: OperationJournal;
        const abort = (error: unknown) => {
          failure = error;
          tx.abort();
        };
        tx.onabort = tx.onerror = () => reject(failure ?? new OperationProtocolError("incomplete-authority"));
        tx.oncomplete = () => resolve(result);
        const rows: unknown[][] = [[], []];
        const counts: number[] = [];
        let finished = 0;
        const complete = () => {
          if (++finished !== 4) return;
          try {
            if (rows.some((values, index) => counts[index] !== values.length))
              throw new OperationProtocolError("incomplete-authority");
            try {
              result = {
                members: rows[0].map(parseOperationAttempt),
                reservations: rows[1].map(parseOperationReservation),
              };
            } catch (error) {
              if (error instanceof OperationProtocolError && error.code === "upgrade-required") throw error;
              throw new OperationProtocolError("incomplete-authority");
            }
            assertCompleteJournal(result);
            if (!expected || !replacement) return;
            if (canonicalJson(expected) !== canonicalJson(result)) throw new OperationProtocolError("stale-fence");
            if (replacement.members.length > journalLimit || replacement.reservations.length > journalLimit)
              throw new OperationProtocolError("incomplete-authority");
            replacement.members.forEach(parseOperationAttempt);
            replacement.reservations.forEach(parseOperationReservation);
            assertCompleteJournal(replacement);
            const receipts = tx.objectStore("replay-receipts");
            // Admission races with other workers and compaction. Recheck room and
            // both identities inside the same transaction as the prepared intent.
            if (replacement.members.length > result.members.length) {
              const count = receipts.index("operation").count(connectionRange(connectionId));
              count.onsuccess = () => {
                if (count.result + replacement.members.length > receiptLimit)
                  abort(new OperationProtocolError("incomplete-authority"));
              };
            }
            for (const [index, name] of ["operation-attempts", "reservations"].entries()) {
              const store = tx.objectStore(name);
              const before = index === 0 ? result.members : result.reservations;
              const after = index === 0 ? replacement.members : replacement.reservations;
              const id = (row: OperationAttempt | OperationReservation) =>
                "operationId" in row ? row.operationId : row.reservationId;
              const old = new Map(before.map((row) => [id(row), row]));
              for (const row of after) {
                if (row.connectionId !== connectionId) throw new OperationProtocolError("incomplete-authority");
                const prior = old.get(id(row));
                if (!prior) {
                  const key = [connectionId, id(row)];
                  const retained = index === 0 ? receipts.index("operation").getKey(key) : receipts.getKey(key);
                  retained.onsuccess = () => {
                    if (retained.result !== undefined) abort(new OperationProtocolError("stale-fence"));
                  };
                }
                if (prior && "executorKey" in prior && prior.stagedImport) {
                  if (!("executorKey" in row)) throw new OperationProtocolError("stale-fence");
                  if (
                    prior.stagedImport.owner !== row.stagedImport?.owner &&
                    (prior.phase !== "prepared" || row.phase !== "prepared")
                  )
                    throw new OperationProtocolError("stale-fence");
                  assertStagedImportTimingTransition(prior.stagedImport, row.stagedImport);
                }
                if (prior && "operationKind" in prior && prior.operationKind === "tcgplayer-order-pull") {
                  if (
                    !("operationKind" in row) ||
                    row.operationKind !== "tcgplayer-order-pull" ||
                    prior.scheduleGeneration !== row.scheduleGeneration
                  )
                    throw new OperationProtocolError("stale-fence");
                  if (
                    prior.payloadDigest !== row.payloadDigest ||
                    canonicalJson(prior.payload) !== canonicalJson(row.payload)
                  ) {
                    const reservation = result.reservations.find(
                      (entry) => entry.reservationId === prior.reservationId,
                    );
                    if (
                      row.state !== "prepared" ||
                      row.handoff ||
                      row.reservationId === prior.reservationId ||
                      !canRetryAbandoned(prior, row, reservation) ||
                      !refreshedPullMembership(prior, row)
                    )
                      throw new OperationProtocolError("stale-fence");
                  }
                  if (prior.handoff) {
                    if (!row.handoff) throw new OperationProtocolError("stale-fence");
                    assertHandoffTransition(prior.handoff, row.handoff);
                  } else if (
                    row.handoff &&
                    (row.handoff.usage.posts !== 0 ||
                      row.handoff.usage.providerCalls !== 0 ||
                      row.handoff.progress.postedReferences.length !== 0 ||
                      row.handoff.bundles.some((bundle) => bundle.posts?.some((post) => post.state !== "planned")) ||
                      (row.handoff.summary && row.handoff.summary.state !== "planned"))
                  ) {
                    throw new OperationProtocolError("stale-fence");
                  }
                }
                if (prior && "operationKind" in prior && prior.operationKind === "tcgplayer-live-export") {
                  if (
                    !("operationKind" in row) ||
                    row.operationKind !== "tcgplayer-live-export" ||
                    prior.payloadDigest !== row.payloadDigest ||
                    canonicalJson(prior.payload) !== canonicalJson(row.payload) ||
                    prior.scheduleGeneration !== row.scheduleGeneration
                  )
                    throw new OperationProtocolError("stale-fence");
                  if (prior.handoff) {
                    if (!row.handoff) throw new OperationProtocolError("stale-fence");
                    try {
                      assertLiveExportHandoffTransition(prior.handoff, row.handoff);
                    } catch {
                      throw new OperationProtocolError("stale-fence");
                    }
                  } else if (row.handoff && row.handoff.post.state !== "planned")
                    throw new OperationProtocolError("stale-fence");
                }
                if (prior && canonicalJson(prior) === canonicalJson(row)) {
                  old.delete(id(row));
                  continue;
                }
                if (prior ? row.revision !== prior.revision + 1 : row.revision !== 0)
                  throw new OperationProtocolError("stale-fence");
                store.put(row);
                old.delete(id(row));
              }
              for (const [key, row] of old) {
                if (
                  "executorKey" in row &&
                  row.stagedImport &&
                  !unstartedStagedAdmission(row, result.members) &&
                  (row.phase !== "acked" || row.stagedImport.state !== "released")
                )
                  throw new OperationProtocolError("stale-fence");
                if (archive && "executorKey" in row) {
                  if (row.phase !== "acked" || !row.serverAckedAt) throw new OperationProtocolError("stale-fence");
                  receipts.add({
                    connectionId,
                    reservationId: row.reservationId,
                    expiresAt: Date.parse(row.serverAckedAt) + 86_400_000,
                    operationKeys: row.memberOperationIds.map((operationId) => [connectionId, operationId]),
                  });
                }
                store.delete([connectionId, key]);
              }
            }
            result = replacement;
          } catch (error) {
            abort(error);
          }
        };
        for (const [index, name] of ["operation-attempts", "reservations"].entries()) {
          const store = tx.objectStore(name);
          const range = ranges.bound([connectionId], [connectionId, []]);
          const count = store.count(range);
          count.onsuccess = () => {
            if (!Number.isSafeInteger(count.result) || count.result > journalLimit) {
              abort(new OperationProtocolError("incomplete-authority"));
              return;
            }
            counts[index] = count.result;
            complete();
          };
          let previous: IDBValidKey | undefined;
          const request = store.openCursor(range);
          request.onsuccess = () => {
            try {
              const cursor = request.result;
              if (!cursor) {
                complete();
                return;
              }
              const value = cursor.value as Record<string, unknown>;
              const identity = [connectionId, value[index === 0 ? "operationId" : "reservationId"]];
              if (
                rows[index].length >= journalLimit ||
                (previous !== undefined && indexedDB.cmp(previous, cursor.key) >= 0) ||
                canonicalJson(cursor.key) !== canonicalJson(identity)
              )
                throw new OperationProtocolError("incomplete-authority");
              rows[index].push(value);
              previous = cursor.key;
              cursor.continue();
            } catch (error) {
              abort(error);
            }
          };
        }
      });
    } finally {
      db.close();
    }
  }
  return {
    capacity,
    expireReceipts,
    archive: (connectionId: string, expected: OperationJournal, reservationIds: ReadonlySet<string>) =>
      transaction(
        connectionId,
        expected,
        {
          members: expected.members.filter((row) => !reservationIds.has(row.reservationId)),
          reservations: expected.reservations.filter((row) => !reservationIds.has(row.reservationId)),
        },
        true,
      ),
    read: (connectionId: string) => transaction(connectionId),
    change: (connectionId: string, expected: OperationJournal, replacement: OperationJournal) =>
      transaction(connectionId, expected, replacement),
  };
}
