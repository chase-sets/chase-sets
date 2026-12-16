import {
  formatSellerSignIn,
  sellerSignInHeader,
  type SellerSignInObservation,
} from "../../connector-feed/domain/seller-sign-in-observation";

// Seller-local TCGplayer sign-in, observed only from reads the connector already makes inside the
// shared provider budget. It keeps no credentials, cookies or response data, and nothing persists:
// only the latest observation for the current pairing, in memory, stamped with the server-issued
// time of the claim or reservation its read ran under. A restart or a new pairing starts empty.
//
// The report is level-triggered: every ordinary work claim carries the latest observation and
// nothing is cleared on the response. The server releases a sign-in hold only for a signed-in
// observation newer than the hold, so a resend is harmless and a skipped claim loses nothing.
export function createSellerSignIn() {
  let epoch = 0;
  let pairing: string | undefined;
  let latest: SellerSignInObservation | undefined;
  return {
    /**
     * One coordinator pass for this connection and pairing. A different pairing (or connection)
     * forgets the latest observation, and a pass from before that can no longer record one.
     */
    begin(connectionId: string, pairingNumber = 0) {
      const key = JSON.stringify([connectionId, pairingNumber]);
      if (key !== pairing) {
        pairing = key;
        epoch += 1;
        latest = undefined;
      }
      const started = epoch;
      return {
        /** `observedAt` must be the server-issued time of the claim or reservation the read ran under. */
        observe(signedIn: boolean, observedAt: string) {
          if (epoch === started) latest = { state: signedIn ? "signed-in" : "signed-out", observedAt };
        },
        /** The header for an ordinary work claim, or none until this pairing has observed something. */
        header(): Readonly<Record<string, string>> {
          return latest && epoch === started ? { [sellerSignInHeader]: formatSellerSignIn(latest) } : {};
        },
      };
    },
  };
}
export type SellerSignInPass = ReturnType<ReturnType<typeof createSellerSignIn>["begin"]>;
