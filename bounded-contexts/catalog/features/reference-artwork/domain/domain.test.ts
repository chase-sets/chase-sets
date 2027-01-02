import { describe, expect, it } from "vitest";
import type { ReferenceRecordId } from "../../../ids";
import {
  decideReferenceArtwork,
  evolveReferenceArtwork,
  initialReferenceArtworkState,
  type ReferenceArtwork,
  type ReferencePicture,
  type SetReferenceArtworkCommand,
} from "./domain";

const referenceRecordId = "ref_01JZ0000000000000000000001" as ReferenceRecordId;

function picture(name: string): ReferencePicture {
  return {
    url: `https://assets.example/${name}.webp`,
    width: 317,
    height: 140,
    sourceUrl: `https://images.scrydex.com/pokemon/${name}-logo/logo`,
    sourceHash: name,
  };
}

function set(state: ReferenceArtwork, change: Omit<SetReferenceArtworkCommand, "type" | "referenceRecordId">) {
  const events = decideReferenceArtwork(state, { type: "SetReferenceArtwork", referenceRecordId, ...change });
  return { events, state: events.reduce(evolveReferenceArtwork, state) };
}

describe("the artwork of a Reference Record", () => {
  it("records both pictures in every event", () => {
    const first = set(initialReferenceArtworkState, { logo: picture("sv8") });
    expect(first.events).toEqual([
      { type: "catalog.reference-artwork.set", data: { referenceRecordId, logo: picture("sv8"), symbol: null } },
    ]);

    const second = set(first.state, { symbol: picture("sign") });
    expect(second.events[0]?.data).toEqual({ referenceRecordId, logo: picture("sv8"), symbol: picture("sign") });
  });

  it("takes a picture away only when it is told to", () => {
    const { state } = set(initialReferenceArtworkState, { logo: picture("sv8"), symbol: picture("sign") });
    expect(set(state, { logo: null }).state).toEqual({ logo: null, symbol: picture("sign") });
  });

  it("records nothing when nothing changes", () => {
    const { state } = set(initialReferenceArtworkState, { logo: picture("sv8") });
    expect(set(state, { logo: { ...picture("sv8") } }).events).toEqual([]);
    expect(set(state, {}).events).toEqual([]);
    expect(set(state, { symbol: null }).events).toEqual([]);
    expect(set(state, { logo: { ...picture("sv8"), sourceHash: "another" } }).events).toHaveLength(1);
  });

  it("refuses a picture without a size", () => {
    expect(() => set(initialReferenceArtworkState, { logo: { ...picture("sv8"), width: 0 } })).toThrow(
      "needs its size",
    );
  });
});
