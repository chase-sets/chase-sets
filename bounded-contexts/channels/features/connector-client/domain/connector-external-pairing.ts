import {
  connectorPairingFailures,
  type ConnectorExternalPairingReply,
  type ConnectorExternalSender,
  type ConnectorPairingFailure,
  type ConnectorStatus,
} from "./connector-background-contract";

/**
 * The one message a Chase Sets page may send the extension: finish the pairing request the signed-in
 * seller just opened for this connection. It carries no code, token or other secret, and the answer
 * carries none either.
 */
export const externalPairingMessageType = "pair-pending-request";

/** A page may start at most this many Pair attempts within the window. */
export const externalPairingAttempts = { limit: 5, windowMs: 300_000 } as const;

const connectionIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const pairedStates: readonly string[] = ["paired-idle", "paused"];
const refused = { outcome: "refused" } as const;
const notStarted = { outcome: "not-started" } as const;
const pairedElsewhere = { outcome: "paired-elsewhere" } as const;

function claims(message: unknown): message is object {
  return (
    typeof message === "object" &&
    message !== null &&
    !Array.isArray(message) &&
    Object.hasOwn(message, "type") &&
    Reflect.get(message, "type") === externalPairingMessageType
  );
}

/** The connection a well-formed request names, or null: exactly `type` and `connectionId`, nothing else. */
export function externalPairingConnection(message: unknown): string | null {
  if (!claims(message)) return null;
  if (Object.keys(message).length !== 2 || !Object.hasOwn(message, "connectionId")) return null;
  const connectionId: unknown = Reflect.get(message, "connectionId");
  return typeof connectionId === "string" && connectionIdPattern.test(connectionId) ? connectionId : null;
}

/**
 * Whether the sender is the connection's own page on the platform origin: a web page (not an
 * extension), the top-level document of a tab, active (not prerendered or cached), on exactly
 * `/account/channels/{connectionId}`.
 */
export function acceptsExternalPairingSender(
  sender: ConnectorExternalSender,
  platformOrigin: string,
  connectionId: string,
): boolean {
  if (sender.id !== undefined || sender.origin !== platformOrigin) return false;
  if (sender.hasTab !== true || sender.frameId !== 0) return false;
  if (sender.documentLifecycle !== undefined && sender.documentLifecycle !== "active") return false;
  if (typeof sender.url !== "string") return false;
  try {
    const url = new URL(sender.url);
    return (
      url.origin === platformOrigin &&
      !url.username &&
      !url.password &&
      url.pathname === `/account/channels/${connectionId}`
    );
  } catch {
    return false;
  }
}

/**
 * Receives external messages. `receive` answers null, at once, for a message that is not a pairing
 * request, so another receiver may take it. A pairing request is always answered: refused unless
 * its shape and sender are accepted, otherwise by running the same Pair the extension's own button
 * runs. One attempt runs at a time (a second request for the same connection gets the first one's
 * answer), and attempts are capped per window, as each may open the browser's sign-in window.
 *
 * Pair is told the connection, so a pairing to it that the platform refuses work is checked with
 * the platform first and replaced only if the platform has ended it. Any other pairing this
 * browser holds is left alone: one to this connection that works answers paired, and one to
 * another connection answers paired-elsewhere.
 */
export function createExternalPairing(
  ports: Readonly<{
    platformOrigin: string;
    /** The extension's own Pair: null when it finished or did nothing, else why it did not finish. */
    pair(connectionId: string): Promise<ConnectorPairingFailure | null>;
    status(): Promise<ConnectorStatus>;
    now(): number;
  }>,
) {
  let running: Readonly<{ connectionId: string; answer: Promise<ConnectorExternalPairingReply> }> | null = null;
  let started: number[] = [];

  async function attempt(connectionId: string): Promise<ConnectorExternalPairingReply> {
    try {
      const failure = await ports.pair(connectionId);
      if (failure !== null)
        return connectorPairingFailures.includes(failure) ? { outcome: "failed", reason: failure } : notStarted;
      const status = await ports.status();
      if (!pairedStates.includes(status.state)) return notStarted;
      if (status.connectionId !== connectionId) return pairedElsewhere;
      return status.workRefused === true ? notStarted : { outcome: "paired" };
    } catch {
      return notStarted;
    }
  }

  function receive(message: unknown, sender: ConnectorExternalSender): Promise<ConnectorExternalPairingReply> | null {
    if (!claims(message)) return null;
    const connectionId = externalPairingConnection(message);
    if (connectionId === null || !acceptsExternalPairingSender(sender, ports.platformOrigin, connectionId))
      return Promise.resolve(refused);
    if (running) return running.connectionId === connectionId ? running.answer : Promise.resolve(notStarted);
    const now = ports.now();
    started = started.filter((at) => now - at < externalPairingAttempts.windowMs && at <= now);
    if (started.length >= externalPairingAttempts.limit) return Promise.resolve(notStarted);
    started.push(now);
    const answer = attempt(connectionId).finally(() => {
      running = null;
    });
    running = { connectionId, answer };
    return answer;
  }

  return { receive };
}
