import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** A place in a list that is ordered by a time and then by an id. The time is as PostgreSQL writes it. */
export type SupportSweepPosition = Readonly<{ at: string; id: string }>;

export type SupportSweepRow = Readonly<{ sweep_at: string; sweep_id: string }>;

export const supportSweepPositionSchemaSql = `
CREATE TABLE IF NOT EXISTS support_sweep_positions (
  sweep_name text PRIMARY KEY,
  after_at timestamptz NOT NULL,
  after_id text NOT NULL,
  updated_at timestamptz NOT NULL
);
`;

export async function readSupportSweepPosition(db: PgQueryable, sweep: string): Promise<SupportSweepPosition | null> {
  const result = await db.query<{ after_at: string; after_id: string }>(
    `SELECT after_at::text AS after_at, after_id
     FROM support_sweep_positions
     WHERE sweep_name = $1`,
    [sweep],
  );
  const row = result.rows[0];
  return row ? { at: row.after_at, id: row.after_id } : null;
}

async function saveSupportSweepPosition(
  db: PgQueryable,
  sweep: string,
  position: SupportSweepPosition | null,
  now: string,
): Promise<void> {
  if (!position) {
    await db.query(`DELETE FROM support_sweep_positions WHERE sweep_name = $1`, [sweep]);
    return;
  }
  await db.query(
    `INSERT INTO support_sweep_positions (sweep_name, after_at, after_id, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (sweep_name) DO UPDATE SET
       after_at = EXCLUDED.after_at,
       after_id = EXCLUDED.after_id,
       updated_at = EXCLUDED.updated_at`,
    [sweep, position.at, position.id, now],
  );
}

/**
 * Serves one page of a sweep's list. A full page saves where it ended and the next pass goes on from there, so rows
 * that stay on the list never keep a pass from the rows behind them. After the end of the list a pass starts from the
 * front again.
 */
export async function serveSupportSweepPage<Row extends SupportSweepRow>(
  db: PgQueryable,
  params: Readonly<{
    sweep: string;
    now: string;
    limit: number;
    list: (after: SupportSweepPosition | null) => Promise<readonly Row[]>;
    serve: (row: Row) => Promise<void>;
  }>,
): Promise<void> {
  const after = await readSupportSweepPosition(db, params.sweep);
  let rows = await params.list(after);
  if (after && rows.length === 0) rows = await params.list(null);
  for (const row of rows) await params.serve(row);
  const last = rows.length >= params.limit ? rows.at(-1) : undefined;
  if (last || after)
    await saveSupportSweepPosition(
      db,
      params.sweep,
      last ? { at: last.sweep_at, id: last.sweep_id } : null,
      params.now,
    );
}
