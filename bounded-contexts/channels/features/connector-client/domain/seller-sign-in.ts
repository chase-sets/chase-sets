// Seller-local TCGplayer sign-in recovery, observed only from reads the connector
// already makes inside the shared provider budget. It keeps no credentials, cookies
// or response data: only whether this connection was last seen signed out.
//
// The recovery is a hint, not proof. The server limits it per pairing and it only
// releases retry timing for sign-in holds, never request pacing.
export type SellerSignIn = Readonly<{
  /** A TCGplayer read answered as signed out (false) or as the signed-in seller (true). */
  observe(connectionId: string, signedIn: boolean): void;
  /** The server still holds work for sign-in. A recovery not yet sent stays pending. */
  held(connectionId: string): void;
  /** Whether a sign-in recovery was observed since the last call. Consumes it. */
  take(connectionId: string): boolean;
}>;

export function createSellerSignIn(): SellerSignIn {
  const state = new Map<string, "signed-out" | "recovered">();
  return {
    observe(connectionId, signedIn) {
      if (!signedIn) state.set(connectionId, "signed-out");
      else if (state.get(connectionId) === "signed-out") state.set(connectionId, "recovered");
    },
    held(connectionId) {
      if (state.get(connectionId) !== "recovered") state.set(connectionId, "signed-out");
    },
    take(connectionId) {
      if (state.get(connectionId) !== "recovered") return false;
      state.delete(connectionId);
      return true;
    },
  };
}
