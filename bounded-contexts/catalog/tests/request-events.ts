import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** Runs `work` as one request and compares the events its answer would name with the ones the database kept. */
export async function requestEvents<T>(db: PgQueryable, work: () => Promise<T> | T) {
  const stored = async () =>
    (await db.query<{ event_id: string }>("SELECT event_id FROM event_store_events")).rows.map((row) => row.event_id);
  const before = new Set(await stored());
  const { result, named } = await runWithEventCommitMetadata(async () => {
    const result = await work();
    return { result, named: [...getEventCommitMetadata().eventIds].sort() };
  });
  return { result, named, kept: (await stored()).filter((id) => !before.has(id)).sort() };
}
