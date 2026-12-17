// Local connector state says only what the connector last knew. Before each TCGplayer read
// the fence requires the server to have confirmed this connection active within a short
// bound. The network check (a heartbeat) runs before the read asks for its request budget
// slot, so the budget never charges its time to provider spacing. Inside the slot, directly
// before the send, only a local freshness check runs: a confirmation that went stale while
// the read waited for its slot sends nothing, confirms again and asks for a new slot.

/** The longest a server confirmation is trusted before another check. */
export const serverAuthorityMaxStaleMs = 30_000;
/** Confirm again before a slot when less than this is left, about one budget interval of waiting. */
export const serverAuthorityHeadroomMs = 10_000;
/** Slots one read may ask for before it gives up because each opened after its confirmation went stale. */
export const serverAuthorityMaxAttempts = 3;

/** The server did not answer active. Stop every remaining read for this claim. */
export class ServerAuthorityRefused extends Error {
  constructor() {
    super("server-authority-refused");
  }
}
/** The confirmation was too old when the slot opened. Nothing was sent. */
export class ServerAuthorityStale extends Error {
  constructor() {
    super("server-authority-stale");
  }
}

/** A moment on the wall clock and, when there is one, the monotonic clock. */
export type ServerAuthorityMark = Readonly<{ wall: number; monotonic?: number | undefined }>;

export type ServerAuthorityFence = Readonly<{
  /**
   * The server confirmed this connection active, for example by issuing read work on a claim.
   * `at` is when the confirming request was started (default now): a reply that took long to
   * arrive is only as fresh as its request.
   */
  confirmed(connectionId: string, at?: ServerAuthorityMark): void;
  /**
   * Runs one provider read. First asks `check` (a heartbeat) when the confirmation is missing or
   * within the headroom of the bound, and throws ServerAuthorityRefused unless it answers active.
   * Then calls `slot` with `fresh`, which the caller runs inside its budget slot guard after its
   * local checks, directly before the send. `fresh` makes no request: it throws
   * ServerAuthorityStale when the confirmation went stale while the read waited for the slot,
   * and the read starts again from the check, at most serverAuthorityMaxAttempts times.
   */
  run<T>(
    connectionId: string,
    check: () => Promise<boolean>,
    slot: (fresh: () => Promise<void>) => Promise<T>,
  ): Promise<T>;
}>;

/**
 * `now` is the wall clock and `monotonic` the browser's monotonic clock, when it has one. A
 * confirmation's age is the longer of the two since it, so neither a monotonic clock paused while
 * the browser was suspended nor a wall clock set back can make an old confirmation look fresh.
 */
export function createServerAuthorityFence(
  ports: Readonly<{ now(): number; monotonic?: () => number; maxStaleMs?: number; headroomMs?: number }>,
): ServerAuthorityFence {
  const confirmedAt = new Map<string, ServerAuthorityMark>();
  const maxStaleMs = ports.maxStaleMs ?? serverAuthorityMaxStaleMs;
  const headroomMs = Math.min(ports.headroomMs ?? serverAuthorityHeadroomMs, maxStaleMs);
  const mark = (): ServerAuthorityMark => ({ wall: ports.now(), monotonic: ports.monotonic?.() });
  const since = (at: ServerAuthorityMark) =>
    Math.max(
      ports.now() - at.wall,
      at.monotonic === undefined || !ports.monotonic ? 0 : ports.monotonic() - at.monotonic,
    );
  const age = (connectionId: string) => {
    const at = confirmedAt.get(connectionId);
    return at === undefined ? Infinity : since(at);
  };
  async function ensure(connectionId: string, check: () => Promise<boolean>) {
    if (age(connectionId) <= maxStaleMs - headroomMs) return;
    confirmedAt.delete(connectionId);
    const started = mark();
    let active = false;
    try {
      active = await check();
    } catch {
      active = false;
    }
    if (!active) throw new ServerAuthorityRefused();
    confirmedAt.set(connectionId, started);
  }
  return {
    confirmed(connectionId, at = mark()) {
      // Never moves a confirmation backwards: keep whichever is younger.
      const known = confirmedAt.get(connectionId);
      if (!known || since(at) < since(known)) confirmedAt.set(connectionId, at);
    },
    async run(connectionId, check, slot) {
      for (let attempt = 1; ; attempt++) {
        await ensure(connectionId, check);
        try {
          return await slot(async () => {
            if (age(connectionId) > maxStaleMs) throw new ServerAuthorityStale();
          });
        } catch (error) {
          if (!(error instanceof ServerAuthorityStale) || attempt >= serverAuthorityMaxAttempts) throw error;
        }
      }
    },
  };
}
