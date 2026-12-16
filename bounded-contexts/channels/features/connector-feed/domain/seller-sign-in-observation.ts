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

export function formatSellerSignIn(observation: SellerSignInObservation): string {
  return `${observation.state} ${new Date(Date.parse(observation.observedAt)).toISOString()}`;
}

/** `null` when absent; `"invalid"` for anything outside the closed grammar or from the future. */
export function parseSellerSignIn(
  value: string | null | undefined,
  nowMs: number,
): SellerSignInObservation | null | "invalid" {
  if (value === null || value === undefined) return null;
  const match = grammar.exec(value);
  if (!match) return "invalid";
  const [, state, observedAt] = match;
  const at = Date.parse(observedAt!);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== observedAt || at > nowMs + maxAheadMs) return "invalid";
  return { state: state as SellerSignInObservation["state"], observedAt: observedAt! };
}
