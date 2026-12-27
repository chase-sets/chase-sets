import { describe, expect, it, vi } from "vitest";
import { readProposalSetFacts, type TcgdexSetFactsReader } from "./proposal-set-facts";
import type { CanonicalScopeRecordProposalRecord } from "./scope-record-proposal-store";

const FACTS = { seriesId: "base", officialSetCode: "JU", releaseDate: "1999-06-16" };

function proposal(
  proposalId: string,
  name: string,
  observed: readonly Readonly<{ externalId: string; label: string }>[],
): CanonicalScopeRecordProposalRecord {
  return {
    proposalId,
    scopeRecordId: `scp_${proposalId}`,
    productDomain: "pokemon",
    scopeKind: "expansion",
    name,
    normalizedName: name.toLowerCase(),
    officialSetCode: null,
    releaseDate: null,
    languageEditions: ["en"],
    parentExternalIds: [],
    evidence: Object.fromEntries(
      observed.map((set) => [set.externalId, { providerKey: "tcgdex", languageCode: "en", ...set }]),
    ),
    reviewStatus: "proposed",
    acceptedScopeRecordId: null,
    firstProposedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

describe("reading what TCGdex knows about proposed sets", () => {
  it("asks about the set a proposal is named after, and not when several could be it", async () => {
    const read = vi.fn<TcgdexSetFactsReader>(async () => FACTS);
    const named = proposal("named", "Jungle", [
      { externalId: "base2", label: "Jungle" },
      { externalId: "base2-1st", label: "Jungle (1st Edition)" },
    ]);
    const unclear = proposal("unclear", "Promos", [
      { externalId: "basep", label: "Wizards Black Star Promos" },
      { externalId: "np", label: "Nintendo Black Star Promos" },
    ]);

    const { asked, facts } = await readProposalSetFacts(read, [named, unclear], () => false);

    expect(read.mock.calls).toEqual([[{ languageCode: "en", setId: "base2" }]]);
    expect([...asked]).toEqual(["named"]);
    expect([...facts.keys()]).toEqual(["named"]);
  });

  it("starts no read once it is late, and leaves those proposals without an answer", async () => {
    let late = false;
    const proposals = Array.from({ length: 7 }, (_, at) =>
      proposal(`p${at}`, `Set ${at}`, [{ externalId: `s${at}`, label: `Set ${at}` }]),
    );
    const read = vi.fn<TcgdexSetFactsReader>(async () => {
      late = true;
      return FACTS;
    });

    const { asked, facts } = await readProposalSetFacts(read, proposals, () => late);

    expect(asked.size).toBe(7);
    expect(facts.size).toBe(read.mock.calls.length);
    expect(facts.size).toBeLessThan(7);
  });
});
