import { createHash, randomUUID } from "node:crypto";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventRecordToStore, EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { isStoreConflict } from "@chase-sets/platform-runtime/commit-outcome";
import { pickSorts, type PickCount, type PickSelection, type PickSort, type ChannelPickList } from "./pick-contract";
import type { createChannelPickReader } from "../read-model/pick-orders";
import type { PickAccess } from "../read-model/pick-queue";

const prefix = "fulfillment.channel-pick-session-";
const updated = "fulfillment.channel-pick-session.counted";
const linked = "fulfillment.channel-pick-session.joined";
const part = "fulfillment.channel-pick-session.count-part";
const sorted = "fulfillment.channel-pick-sort.chosen";
// A saved list's first order in canonical order holds its counts and names its orders
// (`records`). Each other order of the list names that first order (`first`).
type Payload = {
  batch: string;
  size: number;
  first?: string;
  records?: string[];
  parts?: number;
  counts?: PickCount[];
};
type Head = { id: string; version: number; record_version: number; payload: Payload | null };
type Store = EventStore;
type Reader = ReturnType<typeof createChannelPickReader>;

function revision(heads: readonly Head[]) {
  const sorted = [...heads].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return createHash("sha256")
    .update(JSON.stringify(sorted.map((h) => [h.id, h.version, h.record_version])))
    .digest("hex");
}

// Only the first order in canonical order stores the counts. The other private streams
// point at the same batch, so changing a selection never restores partial or double picks.
// Limit event sizes even for 50,000 distinct SKUs and maximum safe integer quantities.
export function countEvents(batch: string, records: readonly string[], counts: readonly PickCount[]) {
  const events: EventRecordToStore[] = [];
  const chunk = 300;
  for (let start = 0; start + chunk < counts.length; start += chunk)
    events.push({ eventType: part, payload: { batch, counts: counts.slice(start, start + chunk) } });
  events.push({
    eventType: updated,
    payload: {
      batch,
      size: records.length,
      records: [...records],
      parts: events.length,
      counts: counts.slice(events.length * chunk),
    },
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

const sortStream = (accountId: string, userId: string) => `fulfillment.channel-pick-sort-${accountId}-${userId}`;

/** How this person last chose to sort this seller's pick lists. */
export async function readPickSort(
  db: PgQueryable,
  access: PickAccess,
  context: EventStoreContext,
): Promise<PickSort | undefined> {
  const { rows } = await db.query<{ sort: unknown }>(
    `SELECT e.payload->>'sort' AS sort FROM event_store_streams stream
      JOIN event_store_events e ON e.stream_id=stream.stream_id AND e.stream_version=stream.current_version
     WHERE stream.stream_id=$1 AND e.for_account_id=$2 AND e.tenant_id=$3
       AND e.event_type='fulfillment.channel-pick-sort.chosen'`,
    [sortStream(access.accountId, context.audit.performedByUserId), access.accountId, context.tenantId],
  );
  return pickSorts.find((sort) => sort === rows[0]?.sort);
}

export function createPickSession(db: PgQueryable, store: Store, reader: Reader) {
  async function read(ids: readonly string[], access: PickAccess, context: EventStoreContext) {
    if (!ids.length) return [];
    const { rows } = await db.query<Head>(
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
    return rows;
  }
  return async function session(
    access: PickAccess,
    context: EventStoreContext,
    input: PickSelection,
    expected?: string,
    replace = false,
  ) {
    const stale = { error: "selection_unavailable" } as const;
    if (context.audit.forAccountId !== access.accountId) return stale;
    const ids = [...input.recordIds].sort();
    const heads = await read(ids, access, context);
    if (heads.length !== ids.length || heads.some((head, i) => head.id !== ids[i] || (head.version && !head.payload)))
      return stale;
    const first = heads[0]!;
    const previous = first.payload;
    const same = previous?.size === ids.length && heads.every((h) => h.payload?.batch === previous.batch);
    const saved = same ? await restore(store, first) : [];
    if (!saved) return stale;
    // The saved lists these orders would leave are part of this list's revision, so a save made
    // without seeing a change to one of them is refused rather than splitting that list.
    const known = new Map(heads.map((head) => [head.id, head]));
    const add = async (wanted: readonly string[]) => {
      const missing = [...new Set(wanted)].filter((id) => !known.has(id)).sort();
      for (const head of await read(missing, access, context)) known.set(head.id, head);
    };
    await add(same ? [] : heads.flatMap((h) => (h.payload?.first ? [h.payload.first] : [])));
    // A list counts only while its current batch still holds the selected order: an order left
    // behind when its list was replaced without it belongs to no saved list.
    const owners = same
      ? []
      : [
          ...new Set(
            heads.flatMap((head) => {
              const id = head.payload?.first ?? head.id;
              const owner = known.get(id)?.payload;
              return owner?.records &&
                owner.first === undefined &&
                owner.batch === head.payload?.batch &&
                owner.records.includes(head.id)
                ? [id]
                : [];
            }),
          ),
        ];
    const members = [...new Set(owners.flatMap((id) => known.get(id)?.payload?.records?.slice(0, 100) ?? []))];
    await add(members);
    const replaces = owners.some((id) => {
      const owner = known.get(id)!.payload!;
      return (
        owner.records!.length === owner.size &&
        owner.records!.every((member) => known.get(member)?.payload?.batch === owner.batch)
      );
    });
    const involved = [...new Set([...ids, ...owners, ...members])].flatMap((id) => known.get(id) ?? []);
    const current = revision(involved);
    const writing = expected !== undefined;
    const kept = await readPickSort(db, access, context);
    const list = await reader.select(
      access,
      { recordIds: ids, counts: writing ? (input.counts ?? []) : [], sort: input.sort ?? kept },
      saved,
      writing,
    );
    if (!list || "error" in list) return list;
    // Only how this person sees their lists, so the last choice wins and no count depends on it.
    if (input.sort && input.sort !== (kept ?? "set"))
      await store.appendToStream({
        streamId: sortStream(access.accountId, context.audit.performedByUserId),
        expectedVersion: "any",
        context,
        events: [{ eventType: sorted, payload: { sort: input.sort } }],
      });
    const result = (token: string, replacing = replaces) => ({
      ...list,
      revision: token,
      recordIds: ids,
      ...(replacing ? { replacesSaved: true } : {}),
    });
    if (!writing) return result(current);
    const counts = progress(list);
    // Searching or changing the view of a list still at its defaults leaves nothing to resume.
    if (!same && list.rows.every((row) => !row.pickedQuantity && row.shortageQuantity === row.refusedQuantity))
      return result(current);
    // A retry after an uncertain response is harmless. Never replace another device's edit. The rows
    // may be sorted another way than when they were saved, so each is compared by its id.
    const before = new Map(saved.map((count) => [count.rowId, count]));
    if (
      same &&
      counts.length === saved.length &&
      counts.every(
        (c) =>
          c.pickedQuantity === before.get(c.rowId)?.pickedQuantity &&
          c.shortageQuantity === before.get(c.rowId)?.shortageQuantity,
      )
    )
      return result(current);
    if (expected !== current) return { error: "progress_changed" } as const;
    // Taking orders from another saved list replaces it. Only a picker who was told may do that.
    if (replaces && !replace) return { error: "selection_in_use" } as const;
    if (!store.appendToStreams) return null;
    const batch = same ? previous.batch : randomUUID();
    const changes = heads.map(({ id, version }, index) => ({
      streamId: prefix + id,
      expectedVersion: version || ("no_stream" as const),
      context,
      wakeSourceContextName: "fulfillment",
      events:
        index === 0
          ? countEvents(batch, ids, counts)
          : same
            ? []
            : [{ eventType: linked, payload: { batch, size: ids.length, first: ids[0] } }],
    }));
    try {
      // Recheck every accepted stream version, every assignment these orders leave and every
      // record in the same transaction. An intervening cancellation, overlap or second picker
      // invalidates the entire write.
      await store.appendToStreams([
        ...changes,
        ...involved
          .filter((head) => head.version && !ids.includes(head.id))
          .map((head) => ({ streamId: prefix + head.id, expectedVersion: head.version, events: [], context })),
        ...heads.map((head) => ({
          streamId: "fulfillment.channel-fulfillment-record-" + head.id,
          expectedVersion: head.record_version,
          events: [],
          context,
        })),
      ]);
    } catch (error) {
      if (isStoreConflict(error)) return { error: "progress_changed" } as const;
      throw error;
    }
    // Saved as one list now: its revision covers exactly its own orders, as a fresh read's does.
    return result(revision(heads.map((h, i) => ({ ...h, version: h.version + changes[i]!.events.length }))), false);
  };
}
