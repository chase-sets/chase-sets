import { changeSellerSignIn } from "../integrations/connector-indexeddb";

// Seller-local TCGplayer sign-in recovery, observed only from reads the connector
// already makes inside the shared provider budget. It keeps no credentials, cookies
// or response data: only whether the paired connection was last seen signed out, or
// a recovery the server has not yet acknowledged. That state survives a worker restart.
//
// The recovery is a hint, not proof. The server limits it per pairing and it only
// releases retry timing for sign-in holds, never request pacing.
type State = Readonly<{ state: "none" | "signed-out" }> | Readonly<{ state: "recovered"; recoveryId: string }>;
// The one row is the paired connection's state, or a teardown tombstone. Each has a fresh epoch.
type Row = Readonly<{ connectionId: string; epoch: string }> & State;
type Tombstone = Readonly<{ epoch: string; state: "forgotten" }>;

function parse(raw: unknown): Row | Tombstone | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const row = raw as Record<string, unknown>;
  if (typeof row.epoch !== "string" || !row.epoch) return undefined;
  if (row.state === "forgotten" && !("connectionId" in row)) return { epoch: row.epoch, state: "forgotten" };
  if (typeof row.connectionId !== "string") return undefined;
  const pairing = { connectionId: row.connectionId, epoch: row.epoch };
  if (row.state === "none" || row.state === "signed-out") return { ...pairing, state: row.state };
  if (row.state === "recovered" && typeof row.recoveryId === "string" && row.recoveryId)
    return { ...pairing, state: "recovered", recoveryId: row.recoveryId };
  return undefined;
}

/** One coordinator pass's view of the paired connection's sign-in state. */
export type SellerSignInSession = Readonly<{
  /** A TCGplayer read answered as signed out (false) or as the bound, signed-in seller (true). */
  observe(signedIn: boolean): Promise<void>;
  /** The server still holds work for sign-in. A recovery not yet acknowledged stays pending. */
  held(): Promise<void>;
  /** The recovery waiting for the server, if any. Reading it does not consume it. */
  pending(): Promise<string | null>;
  /** The server acknowledged it admitted this recovery. A newer one stays. */
  admitted(recoveryId: string): Promise<void>;
}>;

/** Storage that fails, or a pass that never joined a pairing, sends no recovery and never blocks. */
export const inertSellerSignIn: SellerSignInSession = {
  observe: async () => {},
  held: async () => {},
  pending: async () => null,
  admitted: async () => {},
};

export function createSellerSignIn(indexedDB: IDBFactory) {
  return {
    /**
     * Join the paired connection's state, reading only. The pass keeps the row's epoch when it is
     * this connection's, and otherwise writes its own row with a fresh epoch, but only while the row
     * is still the one it saw. So a different connection's state is replaced only when the paired
     * connection changed, and after teardown (a new tombstone) or a newer pairing, a late write from
     * this pass is dropped rather than resurrected.
     */
    async begin(connectionId: string): Promise<SellerSignInSession> {
      const seen = await changeSellerSignIn(indexedDB, (raw) => ({ result: parse(raw) ?? null })).catch(
        () => undefined,
      );
      if (seen === undefined) return inertSellerSignIn;
      const base = seen?.epoch ?? null;
      const own =
        seen && "connectionId" in seen && seen.connectionId === connectionId ? seen.epoch : crypto.randomUUID();
      const change = <T>(fn: (state: State) => { next?: State; result: T }, fallback: T): Promise<T> =>
        changeSellerSignIn(indexedDB, (raw) => {
          const row = parse(raw);
          const current = row?.epoch ?? null;
          if (current !== own && current !== base) return { result: fallback };
          const { next, result } = fn(current === own && row && "connectionId" in row ? row : { state: "none" });
          return { result, next: next && { ...next, connectionId, epoch: own } };
        }).catch(() => fallback);
      return {
        observe: (signedIn) =>
          change(
            (state) => ({
              result: undefined,
              next: !signedIn
                ? { state: "signed-out" }
                : state.state === "signed-out"
                  ? { state: "recovered", recoveryId: crypto.randomUUID() }
                  : undefined,
            }),
            undefined,
          ),
        held: () =>
          change(
            (state) => ({ result: undefined, next: state.state === "recovered" ? undefined : { state: "signed-out" } }),
            undefined,
          ),
        pending: () => change((state) => ({ result: state.state === "recovered" ? state.recoveryId : null }), null),
        admitted: (recoveryId) =>
          change(
            (state) => ({
              result: undefined,
              next: state.state === "recovered" && state.recoveryId === recoveryId ? { state: "none" } : undefined,
            }),
            undefined,
          ),
      };
    },
  };
}

/**
 * Pairing teardown: nothing seller-local carries over to a later pairing. A fresh tombstone fences
 * every pass that joined before it. Unlike the hint itself, this rejects when storage fails, so
 * the teardown that calls it retries.
 */
export function forgetSellerSignIn(indexedDB: IDBFactory): Promise<void> {
  const tombstone: Tombstone = { epoch: crypto.randomUUID(), state: "forgotten" };
  return changeSellerSignIn(indexedDB, () => ({ next: tombstone, result: undefined }));
}
