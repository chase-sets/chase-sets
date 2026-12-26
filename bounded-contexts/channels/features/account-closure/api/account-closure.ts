import { isConfigurationEpochWait } from "@chase-sets/event-core/configuration-epoch";
import { createTransientProjectionError, isTransientProjectionError } from "@chase-sets/event-core/projector";
import {
  isPgRetryableTransientError,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { ChannelConnectionError } from "../../connections/domain/contracts";
import { assertOpaqueId } from "../../connections/domain/validation";

/** What closing an account does to one kind of connection. */
export type ConnectionClosure = Readonly<{
  /** Refuses new connections and late work for good. Runs in the caller's transaction. */
  refuse(db: PgQueryable, accountId: string, closedAt: Date): Promise<void>;
  /** Ends the connections and deletes what must not outlive the account. Can stop part way and run again. */
  clear(accountId: string): Promise<void>;
  /** True once the refusal is recorded and nothing is left to end or delete. */
  cleared(accountId: string): Promise<boolean>;
}>;

// Another change to the connection can hold its locks past the epoch step limit, or finish the shared closure first.
// A fault that needs repair blocks this account's stream instead, so other accounts' closures go on.
const isWaiting = (error: unknown): error is Error =>
  (error instanceof ChannelConnectionError && error.code === "connection-change-pending" && !error.permanent) ||
  isConfigurationEpochWait(error);
const endsByItself = (error: unknown) =>
  isWaiting(error) || isTransientProjectionError(error) || isPgRetryableTransientError(error);

/** Ends every channel connection of a closed Chase Sets account. It never calls a marketplace. */
export function createAccountClosure(deps: { db: PgTransactionalPool; parts: readonly ConnectionClosure[] }) {
  async function unfinished(accountId: string) {
    const parts: ConnectionClosure[] = [];
    for (const part of deps.parts) if (!(await part.cleared(accountId))) parts.push(part);
    return parts;
  }
  async function close(accountId: string, closedAt: Date, parts: readonly ConnectionClosure[]) {
    // Commits first, so whatever starts later is refused and whatever started earlier is found below.
    await withPgTransaction(deps.db, async (db) => {
      for (const part of parts) await part.refuse(db, accountId, closedAt);
    });
    const faults: unknown[] = [];
    for (const part of parts)
      try {
        await part.clear(accountId);
      } catch (error) {
        faults.push(error);
      }
    if (!faults.length) return;
    const fault = faults.find((error) => !endsByItself(error)) ?? faults[0];
    if (isWaiting(fault))
      // The runner records only this message, so it has to name the cause.
      throw createTransientProjectionError(`Account closure is waiting for a connection change: ${fault.message}`, {
        cause: fault,
      });
    throw fault;
  }

  return async function closeAccountConnections(accountId: string, closedAt: Date): Promise<void> {
    assertOpaqueId(accountId, "accountId");
    const parts = await unfinished(accountId);
    if (!parts.length) return;
    // The closure commits in steps and may notify other contexts' databases, so it cannot run inside the
    // transaction that delivers the event. It runs once that transaction ends, and the redelivery finds it done.
    if (deps.db.deferUntilBackendReleased?.(`account-closure:${accountId}`, () => close(accountId, closedAt, parts)))
      throw createTransientProjectionError("Account closure runs after this delivery ends.");
    await close(accountId, closedAt, parts);
  };
}
