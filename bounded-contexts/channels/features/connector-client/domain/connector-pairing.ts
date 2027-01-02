import type { ConnectorPairingFailure } from "./connector-background-contract";
import { closedRecord, connectorValue } from "./extension-records";
import { TCGPLAYER_CONNECTOR_REDIRECT_URI } from "./identity";

export const pairingSessionKey = "channel-connector-pairing";
/** Session only: the connection whose pairing the platform last refused a claim or report. */
export const workRefusedSessionKey = "channel-connector-work-refused";
/** Session only: the kind and time of the last failure, and the connection it belongs to. */
export const lastFailureSessionKey = "channel-connector-last-failure";
/** Session only: when a token refresh that got no answer is asked for again, and the wait that was. */
export const refreshWaitSessionKey = "channel-connector-refresh-wait";
export const defaultPollWindowSeconds = 60;
export function pollWindow(value: number = defaultPollWindowSeconds) {
  if (!Number.isInteger(value) || value < 1 || value > 3600) throw new Error("invalid-poll-window");
  return { seconds: Math.max(30, value), clamped: value < 30 };
}
function randomValue() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}
export async function createPairingSession(now: number) {
  const verifier = randomValue();
  const challenge = btoa(
    String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  return { verifier, challenge, state: randomValue(), expiresAt: now + 600_000 };
}
export function pairingCode(
  callback: string,
  session: Awaited<ReturnType<typeof createPairingSession>>,
  now: number,
  redirectUri = TCGPLAYER_CONNECTOR_REDIRECT_URI,
) {
  const url = new URL(callback);
  if (callback.split("?")[0] !== redirectUri || url.hash || now >= session.expiresAt)
    throw new Error("pairing-refused");
  const query = url.searchParams;
  if (query.getAll("state").length !== 1 || query.get("state") !== session.state) throw new Error("pairing-refused");
  if ([...query.keys()].some((key) => !["code", "state"].includes(key)) || query.getAll("code").length !== 1)
    throw new Error("pairing-refused");
  return connectorValue(query.get("code"));
}
/** The platform's `error_description` values on a refused authorization, as the seller should read them. */
const refusals: Readonly<Record<string, ConnectorPairingFailure>> = {
  authorization_refused: "sign-in-needed",
  pairing_code_missing: "pairing-code-missing",
  pairing_code_ambiguous: "pairing-code-ambiguous",
};
/**
 * The reason the platform refused this session's authorization, read from its callback: null
 * unless the callback is the redirect URI carrying `error=access_denied` and this session's state.
 * An unknown description is a refusal without a more specific reason.
 */
export function pairingRefusal(
  callback: string,
  session: Readonly<{ state: string }>,
  redirectUri = TCGPLAYER_CONNECTOR_REDIRECT_URI,
): ConnectorPairingFailure | null {
  let query: URLSearchParams;
  try {
    if (callback.split("?")[0] !== redirectUri) return null;
    query = new URL(callback).searchParams;
  } catch {
    return null;
  }
  if (query.getAll("error").length !== 1 || query.get("error") !== "access_denied") return null;
  if (query.getAll("state").length !== 1 || query.get("state") !== session.state) return null;
  const description = query.getAll("error_description");
  return (
    (description.length === 1 && Object.hasOwn(refusals, description[0]!) && refusals[description[0]!]) || "refused"
  );
}
/**
 * Why the browser's authorization window ended without a callback. Chromium reports an unreachable
 * page as "could not be loaded"; anything else, such as a closed window, is the seller cancelling.
 */
export function authorizationFlowFailure(error: unknown): ConnectorPairingFailure {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /could not be loaded|network|offline|ERR_[A-Z_]+/i.test(message) ? "network" : "cancelled";
}
export function parsePairingSession(value: unknown) {
  const row = closedRecord(value, ["verifier", "challenge", "state", "expiresAt"]);
  if (typeof row.expiresAt !== "number" || !Number.isSafeInteger(row.expiresAt)) throw new Error("pairing-refused");
  return {
    verifier: connectorValue(row.verifier),
    challenge: connectorValue(row.challenge),
    state: connectorValue(row.state),
    expiresAt: row.expiresAt,
  };
}
