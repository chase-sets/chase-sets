import { changeSellerSignIn } from "../integrations/connector-indexeddb";

// Seller-local TCGplayer sign-in recovery, observed only from reads the connector
// already makes inside the shared provider budget. It keeps no credentials, cookies
// or response data: only whether the paired connection was last seen signed out, or
// a recovery the server has not yet received. That state survives a worker restart.
//
// The recovery is a hint, not proof. The server limits it per pairing and it only
// releases retry timing for sign-in holds, never request pacing.
type State = Readonly<{ state: "signed-out" }> | Readonly<{ state: "recovered"; recoveryId: string }>;

function parse(raw: unknown): State | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const row = raw as Record<string, unknown>;
  if (row.state === "signed-out") return { state: "signed-out" };
  if (row.state === "recovered" && typeof row.recoveryId === "string" && row.recoveryId)
    return { state: "recovered", recoveryId: row.recoveryId };
  return undefined;
}

export type SellerSignIn = Readonly<{
  /** A TCGplayer read answered as signed out (false) or as the bound, signed-in seller (true). */
  observe(connectionId: string, signedIn: boolean): Promise<void>;
  /** The server still holds work for sign-in. A recovery not yet delivered stays pending. */
  held(connectionId: string): Promise<void>;
  /** The recovery waiting for delivery, if any. Reading it does not consume it. */
  pending(connectionId: string): Promise<string | null>;
  /** The server answered 2xx to a work claim that carried this recovery. A newer one stays. */
  delivered(connectionId: string, recoveryId: string): Promise<void>;
  /** The connection is being unpaired: nothing carries over to a later pairing. */
  forget(connectionId: string): Promise<void>;
}>;

// The hint is optional: storage that fails sends no recovery and never blocks a claim or a read.
export function createSellerSignIn(indexedDB: IDBFactory): SellerSignIn {
  const change = <T>(
    connectionId: string,
    fn: (state: State | undefined) => { next?: State | null; result: T | null },
  ): Promise<T | null> => changeSellerSignIn(indexedDB, connectionId, (raw) => fn(parse(raw))).catch(() => null);
  return {
    observe: async (connectionId, signedIn) =>
      void (await change(connectionId, (state) => ({
        result: undefined,
        next: !signedIn
          ? { state: "signed-out" }
          : state?.state === "signed-out"
            ? { state: "recovered", recoveryId: crypto.randomUUID() }
            : undefined,
      }))),
    held: async (connectionId) =>
      void (await change(connectionId, (state) => ({
        result: undefined,
        next: state?.state === "recovered" ? undefined : { state: "signed-out" },
      }))),
    pending: (connectionId) =>
      change(connectionId, (state) => ({ result: state?.state === "recovered" ? state.recoveryId : null })),
    delivered: async (connectionId, recoveryId) =>
      void (await change(connectionId, (state) => ({
        result: undefined,
        next: state?.state === "recovered" && state.recoveryId === recoveryId ? null : undefined,
      }))),
    forget: async (connectionId) => void (await change(connectionId, () => ({ result: undefined, next: null }))),
  };
}
