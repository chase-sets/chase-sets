import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import { assert } from "../../../support/runtime-support/common";
import type { ReferenceRecordId } from "../../../ids";

/** One picture in Catalog's own storage, and what it was made from. */
export type ReferencePicture = Readonly<{
  url: string;
  width: number;
  height: number;
  sourceUrl: string;
  /** SHA-256 of the file as its source sent it. */
  sourceHash: string;
}>;

/** The pictures that identify a Reference Record, such as a set or a game. */
export type ReferenceArtwork = Readonly<{
  logo: ReferencePicture | null;
  symbol: ReferencePicture | null;
}>;

export type ReferenceArtworkKind = keyof ReferenceArtwork;

export const REFERENCE_ARTWORK_KINDS = ["logo", "symbol"] as const satisfies readonly ReferenceArtworkKind[];

export const initialReferenceArtworkState: ReferenceArtwork = { logo: null, symbol: null };

/** A picture left out stays as it is, and null takes it away. */
export type SetReferenceArtworkCommand = Readonly<{
  type: "SetReferenceArtwork";
  referenceRecordId: ReferenceRecordId;
}> &
  Partial<ReferenceArtwork>;

/**
 * Always holds both pictures. It has a stream of its own, because any event of a Reference Record makes search
 * write every card of that set again.
 */
export type ReferenceArtworkSetEvent = DomainEvent<
  "catalog.reference-artwork.set",
  Readonly<{ referenceRecordId: ReferenceRecordId }> & ReferenceArtwork
>;

export function referenceArtworkStreamId(referenceRecordId: ReferenceRecordId): string {
  return `catalog.reference-artwork-${referenceRecordId}`;
}

export const decideReferenceArtwork: AggregateDecider<
  ReferenceArtwork,
  SetReferenceArtworkCommand,
  ReferenceArtworkSetEvent
> = (state, command) => {
  const logo = command.logo === undefined ? state.logo : command.logo;
  const symbol = command.symbol === undefined ? state.symbol : command.symbol;
  for (const picture of [logo, symbol]) {
    assert(!picture || (picture.width > 0 && picture.height > 0), "A picture of a Reference Record needs its size.");
  }
  if (isSamePicture(state.logo, logo) && isSamePicture(state.symbol, symbol)) return [];
  return [
    {
      type: "catalog.reference-artwork.set",
      data: { referenceRecordId: command.referenceRecordId, logo, symbol },
    },
  ];
};

export const evolveReferenceArtwork: AggregateEvolver<ReferenceArtwork, ReferenceArtworkSetEvent> = (
  _state,
  event,
) => ({
  logo: event.data.logo,
  symbol: event.data.symbol,
});

function isSamePicture(left: ReferencePicture | null, right: ReferencePicture | null): boolean {
  if (!left || !right) return left === right;
  return (
    left.url === right.url &&
    left.width === right.width &&
    left.height === right.height &&
    left.sourceUrl === right.sourceUrl &&
    left.sourceHash === right.sourceHash
  );
}
