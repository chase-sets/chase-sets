import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import {
  evolveBlueprint,
  extendsBlueprint,
  initialBlueprintState,
  sameImportLine,
  type BlueprintEvent,
} from "../domain/domain";

async function blueprint(store: EventStore, id: string) {
  const history = await readCompleteStream(store, { streamId: `catalog.blueprint-${id}` });
  const codec = createPassthroughDomainEventCodec<BlueprintEvent>();
  return history.reduce((state, stored) => evolveBlueprint(state, codec.decode(stored)), initialBlueprintState);
}

/** Use the streams, not projected rules that might still lack an option the item already has. */
export async function canExtendBlueprint(store: EventStore, from: string, to: string) {
  if (from === to) return false;
  const current = await blueprint(store, from);
  const next = await blueprint(store, to);
  return current.id === from && next.id === to && extendsBlueprint(current, next);
}

export async function acceptsImportBlueprint(store: EventStore, expected: string, actual: string | null) {
  if (actual === expected) return true;
  if (!actual) return false;
  const current = await blueprint(store, expected);
  const next = await blueprint(store, actual);
  return current.id === expected && next.id === actual && sameImportLine(current, next);
}
