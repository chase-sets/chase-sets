import { loggableFailure } from "./internal-failure";

/** How long a reservation may still be a call in progress. After that its outcome is unknown. */
export const IDEMPOTENCY_IN_PROGRESS_MS = 2 * 60 * 1000;

export type PlatformIdempotencyRecordStatus = "pending" | "completed";

export type PlatformIdempotencyRecord<TResponse = unknown> = Readonly<{
  key: string;
  requestHash: string;
  response: TResponse | null;
  status: PlatformIdempotencyRecordStatus;
  createdAt: string;
  expiresAt?: string | null;
}>;

/**
 * What a key stands for when a call arrives with it. Only `reserved` lets the call run.
 *
 * - `pending`: the first call was reserved less than two minutes ago.
 * - `completed`: its answer is kept and is given again.
 * - `conflict`: the key was used with other arguments.
 * - `unknown`: the first call never recorded an answer, so it may or may not have taken effect.
 * - `expired`: the first call finished longer ago than answers are kept.
 */
export type PlatformIdempotencyReservation<TResponse = unknown> =
  | Readonly<{ outcome: "reserved"; record: PlatformIdempotencyRecord<TResponse> }>
  | Readonly<{ outcome: "pending"; record: PlatformIdempotencyRecord<TResponse> }>
  | Readonly<{ outcome: "completed"; record: PlatformIdempotencyRecord<TResponse> }>
  | Readonly<{ outcome: "conflict"; record: PlatformIdempotencyRecord<TResponse> }>
  | Readonly<{ outcome: "unknown"; record: PlatformIdempotencyRecord<TResponse> }>
  | Readonly<{ outcome: "expired"; record: PlatformIdempotencyRecord<TResponse> }>;

export type PlatformIdempotencyStore<TResponse = unknown> = Readonly<{
  get: (
    key: string,
  ) => Promise<PlatformIdempotencyRecord<TResponse> | null> | PlatformIdempotencyRecord<TResponse> | null;
  reserve: (input: {
    key: string;
    requestHash: string;
    createdAt: string;
  }) => Promise<PlatformIdempotencyReservation<TResponse>> | PlatformIdempotencyReservation<TResponse>;
  complete: (record: PlatformIdempotencyRecord<TResponse> & Readonly<{ response: TResponse }>) => Promise<void> | void;
  /** Frees a key whose call was refused before it did anything. */
  abandon: (input: { key: string; requestHash: string }) => Promise<void> | void;
  put: (record: PlatformIdempotencyRecord<TResponse> & Readonly<{ response: TResponse }>) => Promise<void> | void;
}>;

export const IDEMPOTENCY_OUTCOME_UNKNOWN =
  "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.";
export const IDEMPOTENCY_KEY_TOO_OLD =
  "This idempotency key was used before and its answer is no longer kept. Look up what that call did. The key will not run it again.";

/** What an existing key says about a repeat. Ages are how long ago it was reserved or, once completed, finished. */
export function repeatedKeyOutcome(
  record: Readonly<{
    requestHash: string;
    status: PlatformIdempotencyRecordStatus;
    hasResponse: boolean;
    ageMs: number;
  }>,
  requestHash: string,
  limits: Readonly<{ inProgressMs: number; retentionMs?: number }>,
): Exclude<PlatformIdempotencyReservation["outcome"], "reserved"> {
  if (record.requestHash !== requestHash) return "conflict";
  if (record.status === "pending") return record.ageMs < limits.inProgressMs ? "pending" : "unknown";
  if (limits.retentionMs !== undefined && record.ageMs >= limits.retentionMs) return "expired";
  return record.hasResponse ? "completed" : "unknown";
}

/**
 * Records the answer of a call that ran. When that fails the key stays reserved: the caller still gets this
 * answer, and a repeat learns that the outcome is unknown instead of running the call again.
 */
export async function keepFinishedAnswer<TResponse>(
  store: Pick<PlatformIdempotencyStore<TResponse>, "complete">,
  record: PlatformIdempotencyRecord<TResponse> & Readonly<{ response: TResponse }>,
  subject: string,
): Promise<void> {
  try {
    await store.complete(record);
  } catch (error) {
    console.error(`The answer of ${subject} could not be kept for repeats:`, loggableFailure(error));
  }
}

export function createMemoryPlatformIdempotencyStore<TResponse = unknown>(
  options: Readonly<{ retentionMs?: number; now?: () => number }> = {},
): PlatformIdempotencyStore<TResponse> {
  const now = options.now ?? Date.now;
  const records = new Map<string, Readonly<{ record: PlatformIdempotencyRecord<TResponse>; since: number }>>();
  const finish = (record: PlatformIdempotencyRecord<TResponse>) => {
    records.set(record.key, { record: { ...record, status: "completed" }, since: now() });
  };
  return {
    get: (key) => records.get(key)?.record ?? null,
    reserve: (input) => {
      const existing = records.get(input.key);
      if (existing) {
        const { record, since } = existing;
        const outcome = repeatedKeyOutcome(
          {
            requestHash: record.requestHash,
            status: record.status,
            hasResponse: record.response !== null,
            ageMs: now() - since,
          },
          input.requestHash,
          { inProgressMs: IDEMPOTENCY_IN_PROGRESS_MS, retentionMs: options.retentionMs },
        );
        return { outcome, record };
      }

      const record: PlatformIdempotencyRecord<TResponse> = {
        key: input.key,
        requestHash: input.requestHash,
        response: null,
        status: "pending",
        createdAt: input.createdAt,
      };
      records.set(input.key, { record, since: now() });
      return { outcome: "reserved", record };
    },
    complete: finish,
    abandon: (input) => {
      const record = records.get(input.key)?.record;
      if (record?.status === "pending" && record.requestHash === input.requestHash) {
        records.delete(input.key);
      }
    },
    put: finish,
  };
}
