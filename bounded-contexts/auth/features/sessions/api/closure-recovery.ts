import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { sessionEndingEventTypes, type AuthSessionEpochs } from "./owner-epochs";

const PAGE_KEYS = 2_000;
const PASS_PAGES = 10;
const PASS_FAILURES = 5;

/**
 * Closes what consumers still hold for Sessions that have ended, when the write that ended them could not. A pass
 * walks part of the closure journal and the next one goes on from there, so a key that keeps failing holds back no
 * other. It stops early after a few failures, because an unreachable store fails them all.
 */
export function createSessionClosureRecovery(
  pool: Pick<PgTransactionalPool, "query">,
  epochs: Pick<AuthSessionEpochs, "closeEndedSession">,
): () => Promise<number> {
  let after = "";

  async function readPage() {
    const { rows } = await pool.query<{ key: string; open: boolean }>(
      `SELECT heads.key,
              history.record->>'kind' IN ('CLOSING', 'RECEIPT', 'BLOCKED')
                AND EXISTS (SELECT 1 FROM event_store_events AS events
                  WHERE events.stream_id = 'auth.session-' || substr(heads.key, 9)
                    AND events.event_type = ANY($2::text[])) AS open
       FROM event_configuration_journal_heads AS heads
       JOIN event_configuration_guard_history AS history USING (role, key, sequence)
       WHERE heads.role = 'source' AND heads.key > $1 AND heads.key LIKE 'session/%'
       ORDER BY heads.key
       LIMIT $3`,
      [after, sessionEndingEventTypes, PAGE_KEYS],
    );
    return rows;
  }

  return async () => {
    let closed = 0;
    let failures = 0;
    for (let page = 0; page < PASS_PAGES && failures < PASS_FAILURES; page += 1) {
      const rows = await readPage();
      for (const { key, open } of rows) {
        if (failures >= PASS_FAILURES) break;
        after = key;
        if (!open) continue;
        if (await epochs.closeEndedSession(key).catch(() => false)) closed += 1;
        else failures += 1;
      }
      if (rows.length < PAGE_KEYS && failures < PASS_FAILURES) {
        after = "";
        break;
      }
    }
    if (failures) throw new Error("session_closure_recovery_pending");
    return closed;
  };
}
