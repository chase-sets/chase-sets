const passingStatuses: ReadonlySet<number> = new Set([429, 502, 503, 504, 520, 521, 522, 523, 524]);
const pausesMs = [1_000, 4_000, 15_000] as const;
/** A provider that asks for a longer pause is not asked again. */
const longestRequestedPauseMs = 30_000;
/** All pauses of one import target or one list of them together, so that a provider that is down for long fails it. */
const longestWaitMs = 120_000;
/** While it waits, an import says that often that it is still there and learns that it was stopped. */
const stillThereMs = 2_000;

export type ProviderReadPatience = {
  waitLeftMs: number;
  /** Throws where the work was stopped. */
  readonly stillThere: () => Promise<void>;
};

/** For all reads of one import target, or for one list of them. */
export function createProviderReadPatience(stillThere: () => void | Promise<void> = () => {}): ProviderReadPatience {
  return { waitLeftMs: longestWaitMs, stillThere: async () => stillThere() };
}

export type ProviderRead<T> = Readonly<{ response: Response; body: T | null }>;

/**
 * Reads again, at most three times, where the provider could not answer just now or the connection dropped. Each try
 * is a request of its own to the send admission. Any other answer or error is the caller's at once, and so is the last.
 */
export async function readProviderPatiently<T>(
  read: () => Promise<ProviderRead<T>>,
  patience: ProviderReadPatience,
): Promise<ProviderRead<T>> {
  for (const pauseMs of pausesMs) {
    let waitMs: number = pauseMs;
    let settle: () => ProviderRead<T>;
    try {
      const answer = await read();
      if (!passingStatuses.has(answer.response.status)) return answer;
      waitMs = Math.max(pauseMs, requestedPauseMs(answer.response.headers.get("retry-after")));
      if (waitMs > longestRequestedPauseMs) return answer;
      settle = () => answer;
    } catch (error) {
      // Fetch reports a refused or dropped connection as a TypeError, also while the body is read.
      if (!(error instanceof TypeError)) throw error;
      settle = () => {
        throw error;
      };
    }
    if (waitMs > patience.waitLeftMs) return settle();
    patience.waitLeftMs -= waitMs;
    await pause(waitMs, patience.stillThere);
  }
  return read();
}

async function pause(waitMs: number, stillThere: () => Promise<void>): Promise<void> {
  await stillThere();
  for (let leftMs = waitMs; leftMs > 0; leftMs -= stillThereMs) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(leftMs, stillThereMs)));
    await stillThere();
  }
}

/** `Retry-After` is a number of seconds or a date. */
function requestedPauseMs(retryAfter: string | null): number {
  const text = retryAfter?.trim() ?? "";
  const requested = /^\d+$/.test(text) ? Number(text) * 1_000 : Date.parse(text) - Date.now();
  return Number.isFinite(requested) ? Math.max(0, requested) : 0;
}
