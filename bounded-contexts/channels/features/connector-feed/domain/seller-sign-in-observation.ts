// The paired connector's latest seller-local TCGplayer sign-in observation, reported on every
// ordinary work claim. `observedAt` is the server-issued time of the claim (or reservation) the
// observing budgeted read ran under, never a connector clock. The report is level-triggered: the
// connector resends its latest observation until a newer one replaces it, so the server must be
// idempotent and only an observation newer than a hold may release it.
export const sellerSignInHeader = "X-Channel-Seller-Sign-In";
export type SellerSignInObservation = Readonly<{ state: "signed-in" | "signed-out"; observedAt: string }>;

const grammar = /^(signed-in|signed-out) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;
/** A server-issued time can be at most this far ahead of the server's clock. */
const maxAheadMs = 60_000;
/** No server-issued time predates this; earlier values are malformed. */
const earliestMs = Date.parse("2020-01-01T00:00:00.000Z");
/**
 * The observation's time, the hold's time and the pairing's time are stamped by different pods'
 * JavaScript clocks (claim and reservation routes, the settlement and the pairing), not one database
 * clock. An observation releases only what it postdates by at least this allowance, so a read
 * that ran before a hold cannot release it under ordinary clock skew. A read inside the allowance
 * simply waits for the next observation.
 */
export const signInClockAllowanceMs = 5_000;

/** The cut-off a signed-in observation received at `receivedAt` may release holds and pairings before. */
export function signInReleaseBefore(observation: SellerSignInObservation, receivedAt: string): string {
  const observedAt = Math.min(Date.parse(observation.observedAt), Date.parse(receivedAt));
  return new Date(observedAt - signInClockAllowanceMs).toISOString();
}

export function formatSellerSignIn(observation: SellerSignInObservation): string {
  return `${observation.state} ${new Date(Date.parse(observation.observedAt)).toISOString()}`;
}

/** `null` when absent; `"invalid"` for anything outside the closed grammar, before 2020 or from the future. */
export function parseSellerSignIn(
  value: string | null | undefined,
  nowMs: number,
): SellerSignInObservation | null | "invalid" {
  if (value === null || value === undefined) return null;
  const match = grammar.exec(value);
  if (!match) return "invalid";
  const [, state, observedAt] = match;
  const at = Date.parse(observedAt!);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== observedAt || at < earliestMs || at > nowMs + maxAheadMs)
    return "invalid";
  return { state: state as SellerSignInObservation["state"], observedAt: observedAt! };
}
