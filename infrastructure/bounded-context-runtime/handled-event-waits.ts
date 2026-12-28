import { gapSafeHeadSql, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  PROJECTION_GROUP_GENERATIONS_TABLE,
  PROJECTION_GROUP_REVISIONS_TABLE,
  SUBSCRIPTION_CHECKPOINTS_TABLE,
} from "./schema";

/** A subscription further behind than this keeps the checkpoint rule, so one scan reads at most this many events. */
export const HANDLED_EVENT_SCAN_MAX_POSITIONS = 1_000n;
/** Each of the rule's own queries ends here, and leaves the checkpoint rule. */
export const HANDLED_EVENT_QUERY_TIMEOUT_MS = 250;

/** How the code names contexts, projections and checkpoints: nothing that could end an SQL literal. */
const CODE_NAME = /^[A-Za-z0-9_.:-]+$/u;

/**
 * The checkpoints whose word can be taken for what their projection has applied: the group is at the
 * revision this process reads, no rebuild of it is open or failed, its rows survived the last crash
 * and none of its streams is blocked. The checkpoint comes from the same snapshot as that evidence.
 * The native API runs the same statement. `wanted` is a list of rows; see `queryWithinLimit` for why
 * they are not parameters.
 */
const healthyCheckpointsSql = (
  wanted: string,
) => `SELECT wanted.checkpoint_key, checkpoint.last_global_position::text AS checkpoint
FROM (VALUES ${wanted})
  AS wanted (checkpoint_key, target_context_name, projection_name, projection_revision)
JOIN ${SUBSCRIPTION_CHECKPOINTS_TABLE} AS checkpoint
  ON checkpoint.checkpoint_key = wanted.checkpoint_key
JOIN event_projection_recovery_markers AS recovery
  ON recovery.projection_kind = 'subscription'
  AND recovery.projection_key = wanted.checkpoint_key
  AND recovery.last_global_position >= checkpoint.last_global_position
JOIN ${PROJECTION_GROUP_REVISIONS_TABLE} AS revision
  ON revision.target_context_name = wanted.target_context_name
  AND revision.projection_name = wanted.projection_name
  AND revision.projection_revision = wanted.projection_revision
JOIN ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation
  ON generation.target_context_name = wanted.target_context_name
  AND generation.projection_name = wanted.projection_name
  AND generation.state = 'active'
  AND generation.rebuilding_generation IS NULL
WHERE NOT EXISTS (
    SELECT 1 FROM event_projection_blocked_streams AS blocked
    WHERE blocked.projection_key = wanted.checkpoint_key AND blocked.state IN ('blocked', 'retrying')
  )
  AND NOT EXISTS (
    SELECT 1 FROM event_projection_poison_events AS poison
    WHERE poison.projection_key = wanted.checkpoint_key AND poison.state IN ('blocked', 'retrying')
  )`;

/** What the wait knows of a subscription that has not reached the receipt's position. */
export type HandledEventCandidate = Readonly<{
  checkpointKey?: string;
  targetContextName: string;
  projectionName: string;
  projectionRevision?: number;
  /** The runner's own selection; see `matchesSubscriptionEvent`. */
  eventTypes?: readonly string[];
  streamPrefixes?: readonly string[];
  targetPool?: PgTransactionalPool;
  sourcePool?: PgTransactionalPool;
  receiptPosition: string;
}>;

export type HandledEventRequirement = Readonly<{
  receiptPosition: string;
  /** The checkpoint this was judged from. A lower one since then means a reset, and voids it. */
  judgedCheckpoint: string;
  /** The highest handled position at or below the receipt's, or `judgedCheckpoint` when there is none. */
  requiredPosition: string;
}>;

export type HandledEventWaits = Readonly<{
  /** Subscriptions that had nothing of the write to apply. */
  skipped: number;
  /** Subscriptions still held to their checkpoint. */
  keptCheckpointRule: number;
  queryFailed: boolean;
}>;

type KnownCandidate = HandledEventCandidate &
  Readonly<{
    checkpointKey: string;
    projectionRevision: number;
    eventTypes: readonly string[];
    targetPool: PgTransactionalPool;
    sourcePool: PgTransactionalPool;
  }>;

/** An unknown or empty selection leaves nothing to judge by. */
function isKnown(candidate: HandledEventCandidate): candidate is KnownCandidate {
  return (
    candidate.checkpointKey !== undefined &&
    candidate.projectionRevision !== undefined &&
    candidate.targetPool !== undefined &&
    candidate.sourcePool !== undefined &&
    [candidate.checkpointKey, candidate.targetContextName, candidate.projectionName].every((name) =>
      CODE_NAME.test(name),
    ) &&
    Number.isSafeInteger(candidate.projectionRevision) &&
    (candidate.eventTypes?.length ?? 0) > 0 &&
    candidate.streamPrefixes?.length !== 0
  );
}

/**
 * Finds, for subscriptions behind a receipt, the last event each one still has to apply for it. The
 * checkpoint rule waits for a pass over events a projection does not select; this waits for the
 * selected ones only. A candidate missing from the result keeps the checkpoint rule.
 *
 * Nothing committed or in flight below the receipt is missed. An append takes the store's shared
 * append fence before its positions are assigned and holds it until commit, and the source head is
 * read behind the exclusive side of that fence. So once that head has reached the receipt, every
 * position up to the receipt is committed or abandoned, and the scan sent after it sees all of them.
 * One statement could not do both: its snapshot would be older than the fence it waited for.
 *
 * Each database is asked once, so a wait takes a source's fence at most once and no longer than the
 * limit. No connection is held while another is taken.
 */
export async function findHandledEventRequirements<Candidate extends HandledEventCandidate>(
  candidates: readonly Candidate[],
): Promise<
  Readonly<{ requirements: ReadonlyMap<Candidate, HandledEventRequirement>; skipped: number; queryFailed: boolean }>
> {
  const requirements = new Map<Candidate, HandledEventRequirement>();
  let skipped = 0;
  let queryFailed = false;
  const orFailed = async <T>(work: Promise<readonly T[] | null>): Promise<readonly T[] | null> => {
    try {
      return await work;
    } catch {
      // The checkpoint rule needs none of these queries.
      queryFailed = true;
      return null;
    }
  };

  const known = candidates.filter((candidate): candidate is Candidate & KnownCandidate => isKnown(candidate));
  const judged = (
    await Promise.all(
      [...groupBy(known, (candidate) => candidate.targetPool)].map(([pool, ofPool]) =>
        orFailed(readHealthyCheckpoints(pool, ofPool)),
      ),
    )
  ).flatMap((healthy) => healthy ?? []);
  const inReach = judged.filter(
    ({ candidate, checkpoint }) => BigInt(candidate.receiptPosition) - checkpoint <= HANDLED_EVENT_SCAN_MAX_POSITIONS,
  );

  await Promise.all(
    [...groupBy(inReach, ({ candidate }) => candidate.sourcePool)].map(async ([pool, ofPool]) => {
      const after = ofPool.reduce(
        (low, { checkpoint }) => (checkpoint < low ? checkpoint : low),
        ofPool[0]!.checkpoint,
      );
      const through = ofPool.reduce((high, { candidate }) => {
        const position = BigInt(candidate.receiptPosition);
        return position > high ? position : high;
      }, after);
      // Contexts that share one database can name positions far apart.
      if (through - after > HANDLED_EVENT_SCAN_MAX_POSITIONS) return;
      const events = await orFailed(readEvents(pool, after, through));
      if (!events) return;
      for (const { candidate, checkpoint } of ofPool) {
        const receiptPosition = BigInt(candidate.receiptPosition);
        const required = events.reduce(
          (highest, event) =>
            event.position > highest && event.position <= receiptPosition && selects(candidate, event)
              ? event.position
              : highest,
          checkpoint,
        );
        if (required === checkpoint) skipped += 1;
        requirements.set(candidate, {
          receiptPosition: candidate.receiptPosition,
          judgedCheckpoint: checkpoint.toString(),
          requiredPosition: required.toString(),
        });
      }
    }),
  );

  return { requirements, skipped, queryFailed };
}

/** The position a subscription has to reach for this receipt. */
export function requiredPositionFor(
  requirement: HandledEventRequirement | undefined,
  receiptPosition: string,
  lastGlobalPosition: string,
): string {
  return requirement?.receiptPosition === receiptPosition &&
    BigInt(lastGlobalPosition) >= BigInt(requirement.judgedCheckpoint)
    ? requirement.requiredPosition
    : receiptPosition;
}

async function readHealthyCheckpoints<Candidate extends KnownCandidate>(
  pool: PgTransactionalPool,
  candidates: readonly Candidate[],
): Promise<readonly Readonly<{ candidate: Candidate; checkpoint: bigint }>[]> {
  const wanted = candidates.map(
    ({ checkpointKey, targetContextName, projectionName, projectionRevision }) =>
      `('${checkpointKey}', '${targetContextName}', '${projectionName}', ${projectionRevision})`,
  );
  const rows = await queryWithinLimit<Readonly<{ checkpoint_key: string; checkpoint: string }>>(
    pool,
    healthyCheckpointsSql(wanted.join(", ")),
  );
  const checkpoints = new Map(rows.map((row) => [row.checkpoint_key, BigInt(row.checkpoint)]));
  return candidates.flatMap((candidate) => {
    const checkpoint = checkpoints.get(candidate.checkpointKey);
    return checkpoint === undefined ? [] : [{ candidate, checkpoint }];
  });
}

type SourceEvent = Readonly<{ position: bigint; eventType: string; streamId: string }>;

/**
 * Every event of a short range, whatever its type: the range alone bounds the work, and only the
 * index on `global_position` can serve it. Null when the source's events end before the range does:
 * then the receipt does not name what is there.
 */
async function readEvents(
  pool: PgTransactionalPool,
  after: bigint,
  through: bigint,
): Promise<readonly SourceEvent[] | null> {
  const [end] = await queryWithinLimit<Readonly<{ head: string }>>(pool, gapSafeHeadSql("event_store_events"));
  if (BigInt(end!.head) < through) return null;
  const rows = await queryWithinLimit<Readonly<{ position: string; event_type: string; stream_id: string }>>(
    pool,
    `SELECT global_position::text AS position, event_type, stream_id FROM event_store_events WHERE global_position > ${after} AND global_position <= ${through}`,
  );
  return rows.map((row) => ({
    position: BigInt(row.position),
    eventType: row.event_type,
    streamId: row.stream_id,
  }));
}

/**
 * The limit and the query travel as one simple-protocol message, which is one implicit transaction:
 * the limit covers the query and ends with it, in one round trip on one connection. That protocol
 * binds no parameters, so `sql` may hold integers and a `CODE_NAME` and nothing else that varies.
 */
async function queryWithinLimit<Row>(pool: PgTransactionalPool, sql: string): Promise<readonly Row[]> {
  const results: unknown = await pool.query(`SET LOCAL statement_timeout = ${HANDLED_EVENT_QUERY_TIMEOUT_MS}; ${sql}`);
  const rows = Array.isArray(results) && results.length === 2 ? (results[1]?.rows as unknown) : undefined;
  if (!Array.isArray(rows)) throw new Error("The database did not answer a query about handled events.");
  return rows;
}

function selects(candidate: KnownCandidate, event: SourceEvent): boolean {
  return (
    candidate.eventTypes.includes(event.eventType) &&
    (!candidate.streamPrefixes || candidate.streamPrefixes.some((prefix) => event.streamId.startsWith(prefix)))
  );
}

function groupBy<Key, Item>(items: readonly Item[], keyOf: (item: Item) => Key): ReadonlyMap<Key, readonly Item[]> {
  const groups = new Map<Key, Item[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}
