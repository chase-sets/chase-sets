import type { PlatformApiContextName } from "../../src/config";
import type { Bench } from "./bench";
import { until } from "./collections-failures";
import { sides, type Side } from "./databases";

/**
 * Lets every COMMIT of an event of this kind take longer than a host waits for it, while `during` runs and until each
 * side has stored one more of them.
 */
export async function slowly(
  { databases }: Bench,
  context: PlatformApiContextName,
  kind: string,
  during: () => Promise<void>,
) {
  const on = (side: Side) => databases.on(side, context);
  const row = `FOR EACH ROW WHEN (NEW.event_type = '${kind}') EXECUTE FUNCTION slow_commit`;
  const stored = async (side: Side) => {
    const sql = "SELECT count(*)::int AS count FROM event_store_events WHERE event_type = $1";
    return (await on(side).query<{ count: number }>(sql, [kind])).rows[0]!.count;
  };
  const before = { typescript: await stored("typescript"), native: await stored("native") };
  // The server's own limit is as long as the host's. Without it only the host's is met.
  for (const side of sides)
    await on(side).query(`
      CREATE FUNCTION slow_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_ARGV[0] = 'commit' THEN PERFORM pg_sleep(6.5);
        ELSE PERFORM set_config('statement_timeout', '0', true);
        END IF;
        RETURN NULL;
      END $$;
      CREATE TRIGGER slow_commit_ahead AFTER INSERT ON event_store_events ${row}('event');
      CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT ON event_store_events
        DEFERRABLE INITIALLY DEFERRED ${row}('commit')`);
  try {
    await during();
    for (const side of sides)
      await until(`what ${side} stores slowly`, async () => (await stored(side)) === before[side] + 1);
  } finally {
    for (const side of sides) await on(side).query("DROP FUNCTION slow_commit() CASCADE");
  }
}
