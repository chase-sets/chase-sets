import { createHash, randomUUID } from "node:crypto";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventRecordToStore, EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PickCount, PickSelection, ChannelPickList } from "./pick-contract";
import type { createChannelPickReader } from "../read-model/pick-orders";
import type { PickAccess } from "../read-model/pick-queue";

const prefix = "fulfillment.channel-pick-session-";
const updated = "fulfillment.channel-pick-session.counted";
const linked = "fulfillment.channel-pick-session.joined";
const part = "fulfillment.channel-pick-session.count-part";
type Head = {
  id: string;
  version: number;
  record_version: number;
  payload: { batch: string; size: number; parts?: number; counts?: PickCount[] } | null;
};
type Store = Pick<EventStore, "readStream" | "appendToStreams">;
type Reader = ReturnType<typeof createChannelPickReader>;

function revision(heads: readonly Head[]) {
  return createHash("sha256")
    .update(JSON.stringify(heads.map((h) => [h.id, h.version, h.record_version])))
    .digest("hex");
}

// Only the first order in canonical order stores the counts. The other private streams
// point at the same batch, so changing a selection never restores partial or double picks.
// Limit event sizes even for 50,000 distinct SKUs and maximum safe integer quantities.
export function countEvents(batch: string, size: number, counts: readonly PickCount[]): EventRecordToStore[] {
  const events: EventRecordToStore[] = [];
  const chunk = 300;
  for (let start = 0; start + chunk < counts.length; start += chunk)
    events.push({ eventType: part, payload: { batch, counts: counts.slice(start, start + chunk) } });
  events.push({
    eventType: updated,
    payload: { batch, size, parts: events.length, counts: counts.slice(events.length * chunk) },
  });
  return events;
}

async function restore(store: Store, head: Head) {
  const { parts, counts, batch } = head.payload!;
  if (parts === undefined || !counts || parts < 0 || parts > 166) return null;
  if (!parts) return counts;
  const chunks = await store.readStream({
    streamId: prefix + head.id,
    fromVersion: head.version - parts,
    limit: parts,
  });
  if (
    chunks.length !== parts ||
    chunks.some(
      (event, index) =>
        event.eventType !== part ||
        event.payload.batch !== batch ||
        event.streamVersion !== head.version - parts + index ||
        !Array.isArray(event.payload.counts),
    )
  )
    return null;
  return [...chunks.flatMap((event) => event.payload.counts as PickCount[]), ...counts];
}

function progress(list: ChannelPickList) {
  return list.rows.map(({ rowId, pickedQuantity, shortageQuantity }) => ({ rowId, pickedQuantity, shortageQuantity }));
}

export function createPickSession(db: PgQueryable, store: Store, reader: Reader) {
  return async function session(
    access: PickAccess,
    context: EventStoreContext,
    input: PickSelection,
    expected?: string,
  ) {
    const stale = { error: "selection_unavailable" } as const;
    if (context.audit.forAccountId !== access.accountId) return stale;
    const ids = [...input.recordIds].sort();
    const { rows: heads } = await db.query<Head>(
      `SELECT selected.id,coalesce(pick.current_version,0)::int AS version,
           record.current_version::int AS record_version, e.payload
      FROM unnest($1::text[]) AS selected(id)
      JOIN event_store_streams record ON record.stream_id='fulfillment.channel-fulfillment-record-' || selected.id
      LEFT JOIN event_store_streams pick ON pick.stream_id='fulfillment.channel-pick-session-' || selected.id
      LEFT JOIN event_store_events e ON e.stream_id=pick.stream_id AND e.stream_version=pick.current_version
       AND e.for_account_id=$2 AND e.tenant_id=$3 AND e.event_type IN ('fulfillment.channel-pick-session.counted','fulfillment.channel-pick-session.joined')
      ORDER BY selected.id COLLATE "C"`,
      [ids, access.accountId, context.tenantId],
    );
    if (heads.length !== ids.length || heads.some((head, i) => head.id !== ids[i] || (head.version && !head.payload)))
      return stale;
    const first = heads[0]!;
    const previous = first.payload;
    const same = previous?.size === ids.length && heads.every((h) => h.payload?.batch === previous.batch);
    const saved = same ? await restore(store, first) : [];
    if (!saved) return stale;
    const current = revision(heads);
    const writing = expected !== undefined;
    const list = await reader.select(access, { ...input, counts: writing ? (input.counts ?? []) : saved });
    if (!list || "error" in list) return list;
    const result = (token: string) => ({ ...list, revision: token, recordIds: ids });
    if (!writing) return result(current);
    const counts = progress(list);
    if (counts.length !== input.counts?.length) return { error: "invalid_counts" } as const;
    // Searching or changing the view of an untouched list leaves nothing to resume.
    if (!same && counts.every((c) => !c.pickedQuantity && !c.shortageQuantity)) return result(current);
    // A retry after an uncertain response is harmless. Never replace another device's edit.
    if (
      same &&
      counts.length === saved.length &&
      counts.every(
        (c, i) =>
          c.rowId === saved[i]?.rowId &&
          c.pickedQuantity === saved[i]?.pickedQuantity &&
          c.shortageQuantity === saved[i]?.shortageQuantity,
      )
    )
      return result(current);
    if (expected !== current) return { error: "progress_changed" } as const;
    if (!store.appendToStreams) return null;
    const batch = same ? previous.batch : randomUUID();
    const changes = heads.map(({ id, version }, index) => ({
      streamId: prefix + id,
      expectedVersion: version || ("no_stream" as const),
      context,
      wakeSourceContextName: "fulfillment",
      events:
        index === 0
          ? countEvents(batch, ids.length, counts)
          : same
            ? []
            : [{ eventType: linked, payload: { batch, size: ids.length } }],
    }));
    try {
      // Recheck accepted stream versions and every assignment in the same transaction. An
      // intervening cancellation, overlap or second picker invalidates the entire write.
      await store.appendToStreams([
        ...changes,
        ...heads.map((head) => ({
          streamId: "fulfillment.channel-fulfillment-record-" + head.id,
          expectedVersion: head.record_version,
          events: [],
          context,
        })),
      ]);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "concurrency_conflict")
        return { error: "progress_changed" } as const;
      throw error;
    }
    return result(revision(heads.map((h, i) => ({ ...h, version: h.version + changes[i]!.events.length }))));
  };
}
