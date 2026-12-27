import { describe, expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  hashProviderScopeObservation,
  upsertProviderScopeObservations,
  type ProviderScopeObservationInput,
} from "./refresh-schedule-store";

const observation: ProviderScopeObservationInput = {
  providerKey: "TCGDEX",
  unitKey: "Pokemon/Card/Import",
  scopeKind: "expansion",
  sourceQueryKind: "expansions",
  languageCode: "EN",
  externalId: "sv04.5",
  label: "Paldean Fates",
  parents: ["sv"],
  imageUrl: null,
  metadata: {
    abbreviation: "PAF",
    releaseDate: "2024-01-26",
    provider: { source: "sets", revision: 1 },
  },
};

describe("Provider Scope Observation hash", () => {
  it("is stable across key and parent ordering differences", () => {
    expect(hashProviderScopeObservation(observation)).toBe(
      hashProviderScopeObservation({
        ...observation,
        parents: ["sv", "sv"],
        metadata: {
          releaseDate: "2024-01-26",
          abbreviation: "PAF",
          provider: { revision: 1, source: "sets" },
        },
      }),
    );
  });

  it("changes when provider evidence changes", () => {
    expect(hashProviderScopeObservation(observation)).not.toBe(
      hashProviderScopeObservation({
        ...observation,
        metadata: { ...observation.metadata, releaseDate: "2024-02-09" },
      }),
    );
  });
});

describe("Provider Scope Observation hash of a set listed in a versioned provider file", () => {
  const mtgjson: ProviderScopeObservationInput = {
    ...observation,
    providerKey: "mtgjson",
    metadata: { setCode: "FDN", totalSetSize: 301, mtgjsonVersion: "5.3.0+20260605" },
  };
  const lorcanajson: ProviderScopeObservationInput = {
    ...observation,
    providerKey: "lorcanajson",
    metadata: { setCode: "1", cardCount: 204, formatVersion: "2.3.2", generatedOn: "2026-05-26T19:11:58" },
  };

  it("stays the same when only the file is newer", () => {
    expect(
      hashProviderScopeObservation({
        ...mtgjson,
        metadata: { ...mtgjson.metadata, mtgjsonVersion: "5.3.0+20260606" },
      }),
    ).toBe(hashProviderScopeObservation(mtgjson));
    expect(
      hashProviderScopeObservation({
        ...lorcanajson,
        metadata: { ...lorcanajson.metadata, formatVersion: "2.4.0", generatedOn: "2026-10-16T16:43:42" },
      }),
    ).toBe(hashProviderScopeObservation(lorcanajson));
  });

  it("changes when the newer file says something else about the set", () => {
    expect(
      hashProviderScopeObservation({
        ...mtgjson,
        metadata: { ...mtgjson.metadata, totalSetSize: 302, mtgjsonVersion: "5.3.0+20260606" },
      }),
    ).not.toBe(hashProviderScopeObservation(mtgjson));
    expect(
      hashProviderScopeObservation({
        ...lorcanajson,
        metadata: { ...lorcanajson.metadata, cardCount: 205, generatedOn: "2026-10-16T16:43:42" },
      }),
    ).not.toBe(hashProviderScopeObservation(lorcanajson));
  });

  it("keeps the file version in the stored evidence", async () => {
    const { params } = await writeObservation(mtgjson);
    expect(JSON.parse(params[9] as string)).toEqual(mtgjson.metadata);
  });
});

async function writeObservation(input: ProviderScopeObservationInput, preserveRawIdentity?: boolean) {
  const inserts: (readonly unknown[])[] = [];
  const db = {
    async query(_sql: string, params: readonly unknown[] = []) {
      inserts.push(params);
      return { rows: [{ first_observed_at: new Date(0), inserted: true, changed: true }] };
    },
  } as unknown as PgQueryable;
  const [record] = await upsertProviderScopeObservations(db, {
    scanId: "job_writer_identity",
    scannedAt: new Date(0),
    observations: [input],
    ...(preserveRawIdentity === undefined ? {} : { preserveRawIdentity }),
  });
  return { record: record!, params: inserts[0]! };
}

describe("Provider Scope Observation writer identity", () => {
  const padded: ProviderScopeObservationInput = {
    ...observation,
    externalId: "﻿ sv04.5 ",
    label: " Paldean Fates ",
    parents: [" sv ", "sv", ""],
    imageUrl: " https://images.example.test/paf.png ",
  };

  const write = (preserveRawIdentity?: boolean) => writeObservation(padded, preserveRawIdentity);

  it("keeps default normalization for existing producers", async () => {
    for (const { record, params } of [await write(), await write(false)]) {
      expect(record).toMatchObject({
        providerKey: "tcgdex",
        unitKey: "pokemon/card/import",
        languageCode: "en",
        externalId: "sv04.5",
        label: "Paldean Fates",
        parents: ["sv"],
        imageUrl: "https://images.example.test/paf.png",
      });
      expect(params.slice(5, 9)).toEqual(["sv04.5", "Paldean Fates", '["sv"]', "https://images.example.test/paf.png"]);
      expect(record.observationHash).toBe(hashProviderScopeObservation(padded));
    }
  });

  it("writes provider text unchanged only when raw identity is requested", async () => {
    const { record, params } = await write(true);
    expect(record).toMatchObject({
      providerKey: "tcgdex",
      unitKey: "pokemon/card/import",
      languageCode: "en",
      externalId: "﻿ sv04.5 ",
      label: " Paldean Fates ",
      parents: [" sv ", "sv", ""],
      imageUrl: " https://images.example.test/paf.png ",
    });
    expect(params.slice(5, 9)).toEqual([
      "﻿ sv04.5 ",
      " Paldean Fates ",
      '[" sv ","sv",""]',
      " https://images.example.test/paf.png ",
    ]);
    expect(record.observationHash).not.toBe(hashProviderScopeObservation(padded));
  });
});
