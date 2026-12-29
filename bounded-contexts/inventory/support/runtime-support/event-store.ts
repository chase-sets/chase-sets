import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream, type CompleteStreamReader } from "@chase-sets/event-core/complete-stream";
import type { AggregateEvolver, DomainEvent } from "@chase-sets/event-core/domain";
import {
  createPostgresEventStore,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import { createInventoryStockReservations } from "../../features/inventory-items/api/stock-reservations";

export type InventoryEventReader = Pick<PostgresEventStore, "readStream" | "readAll" | "readStreamInTransaction">;

function reader(store: PostgresEventStore): InventoryEventReader {
  return {
    readStream: (input) => store.readStream(input),
    readAll: (input) => store.readAll(input),
    readStreamInTransaction: (db, input) => store.readStreamInTransaction(db, input),
  };
}

export function createInventoryEventReader(pool: PgTransactionalPool): InventoryEventReader {
  return reader(createPostgresEventStore({ pool }));
}

/**
 * The one place Inventory builds a store that writes. It keeps that store to itself: callers read, or append through
 * the stock reservations, which first close what others reserved on the stock.
 */
export function createInventoryEventStore(pool: PgTransactionalPool, consumerPool?: PgTransactionalPool) {
  const store = createPostgresEventStore({
    pool,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "inventory" }),
  });
  return { events: reader(store), stockReservations: createInventoryStockReservations(pool, store, consumerPool) };
}

/** Folds a complete stream for code that only reads, so it needs no command handler. */
export async function foldStream<State, Event extends DomainEvent>(
  events: CompleteStreamReader,
  streamId: string,
  initialState: State,
  evolve: AggregateEvolver<State, Event>,
) {
  const codec = createPassthroughDomainEventCodec<Event>();
  const stored = await readCompleteStream(events, { streamId });
  return {
    state: stored.reduce((state, event) => evolve(state, codec.decode(event)), initialState),
    version: stored.at(-1)?.streamVersion ?? 0,
  };
}
