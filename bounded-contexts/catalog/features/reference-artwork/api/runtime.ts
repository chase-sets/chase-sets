import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ReferenceRecordId } from "../../../ids";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import {
  REFERENCE_ARTWORK_KINDS,
  decideReferenceArtwork,
  evolveReferenceArtwork,
  initialReferenceArtworkState,
  referenceArtworkStreamId,
  type ReferenceArtwork,
  type ReferenceArtworkKind,
  type ReferenceArtworkSetEvent,
  type ReferencePicture,
} from "../domain/domain";
import { assertReferencePictureAddress, prepareReferencePicture, storeReferencePicture } from "./artwork-picture";

/** Where each picture is taken from. One left out stays as it is, and null takes it away. */
export type ReferenceArtworkSources = Readonly<Partial<Record<ReferenceArtworkKind, string | null>>>;

export type SetReferenceArtworkInput = Readonly<{
  referenceRecordId: ReferenceRecordId;
  sources: ReferenceArtworkSources;
  context: EventStoreContext;
}>;

export type ReferenceArtworkServices = Readonly<{
  /** Null when there is no such Reference Record. */
  setReferenceArtwork: (
    input: SetReferenceArtworkInput,
  ) => Promise<Readonly<{ version: number; state: ReferenceArtwork }> | null>;
}>;

export function createReferenceArtworkRuntime(
  deps: Pick<CatalogRuntimeDeps, "eventStore" | "assetStorage">,
  options: Readonly<{ fetcher?: typeof globalThis.fetch }> = {},
): ReferenceArtworkServices {
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<ReferenceArtworkSetEvent>(),
    initialState: () => initialReferenceArtworkState,
    evolve: evolveReferenceArtwork,
    decide: decideReferenceArtwork,
  });

  return {
    async setReferenceArtwork({ referenceRecordId, sources, context }) {
      const named = REFERENCE_ARTWORK_KINDS.flatMap((kind) => {
        const url = sources[kind];
        return typeof url === "string" ? [{ kind, url }] : [];
      });
      for (const { kind, url } of named) assertReferencePictureAddress(kind, url);
      const [created] = await deps.eventStore.readStream({
        streamId: `catalog.reference-record-${referenceRecordId}`,
        limit: 1,
      });
      if (!created) return null;

      // Both are checked before either is stored, so a refusal changes nothing.
      const fetcher = options.fetcher ?? globalThis.fetch;
      const prepared = [];
      for (const { kind, url } of named) prepared.push(await prepareReferencePicture({ kind, url, fetcher }));
      const pictures: Partial<Record<ReferenceArtworkKind, ReferencePicture | null>> = {};
      for (const kind of REFERENCE_ARTWORK_KINDS) if (sources[kind] === null) pictures[kind] = null;
      const streamId = referenceArtworkStreamId(referenceRecordId);
      const { state: current } = await repository.load(streamId);
      for (const picture of prepared) {
        const kept = current[picture.kind];
        if (kept?.sourceHash === picture.sourceHash) {
          pictures[picture.kind] = { ...kept, sourceUrl: picture.sourceUrl };
          continue;
        }
        if (!deps.assetStorage)
          throw new Error("Catalog asset storage is required to keep a Reference Record's picture.");
        pictures[picture.kind] = await storeReferencePicture(deps.assetStorage, referenceRecordId, picture);
      }

      return commandHandler({
        streamId,
        command: { type: "SetReferenceArtwork", referenceRecordId, ...pictures },
        context,
      });
    },
  };
}
