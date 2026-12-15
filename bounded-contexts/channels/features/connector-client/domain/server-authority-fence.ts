// Local connector state says only what the connector last knew. Before each TCGplayer read
// the fence requires the server to have confirmed this connection active within a short
// bound; when the last confirmation is older it makes one lightweight server check and
// refuses on anything but an explicit active answer. It does not touch provider pacing:
// run it inside the request budget slot, just before the send.

/** The longest a server confirmation is trusted before another check. */
export const serverAuthorityMaxStaleMs = 30_000;

export class ServerAuthorityRefused extends Error {
  constructor() {
    super("server-authority-refused");
  }
}

export type ServerAuthorityFence = Readonly<{
  /** The server just confirmed this connection active, for example by issuing read work on a claim. */
  confirmed(connectionId: string): void;
  /**
   * Resolves when the server confirmed this connection within the bound, otherwise asks
   * `check` once. Throws ServerAuthorityRefused unless the server answers active.
   */
  assertFresh(connectionId: string, check: () => Promise<boolean>): Promise<void>;
}>;

export function createServerAuthorityFence(
  ports: Readonly<{ now(): number; maxStaleMs?: number }>,
): ServerAuthorityFence {
  const confirmedAt = new Map<string, number>();
  const maxStaleMs = ports.maxStaleMs ?? serverAuthorityMaxStaleMs;
  return {
    confirmed(connectionId) {
      confirmedAt.set(connectionId, ports.now());
    },
    async assertFresh(connectionId, check) {
      const at = confirmedAt.get(connectionId);
      if (at !== undefined && ports.now() - at <= maxStaleMs) return;
      confirmedAt.delete(connectionId);
      const started = ports.now();
      let active = false;
      try {
        active = await check();
      } catch {
        active = false;
      }
      if (!active) throw new ServerAuthorityRefused();
      confirmedAt.set(connectionId, started);
    },
  };
}
