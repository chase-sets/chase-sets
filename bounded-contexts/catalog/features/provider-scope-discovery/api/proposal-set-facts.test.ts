import { describe, expect, it, vi } from "vitest";
import { TcgdexSetNotFound } from "../../source-observations/api/providers/tcgdex-client";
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
  it("looks up the one newer id in the same language, and tells a missing set from a failed read", async () => {
    const name = "Brilliant Stars Trainer Gallery";
    const old = proposal("gallery", name, [{ externalId: "swsh9.5tg", label: name }]);
    const renamedSet = {
      previousId: "swsh9.5tg",
      setId: "swsh9tg",
      languageCode: "en",
      unitKey: "cards",
      observationHash: "hash",
      parents: [],
    };
    const read = vi.fn<TcgdexSetFactsReader>(async ({ setId }) => {
      if (setId === renamedSet.previousId) throw new TcgdexSetNotFound(setId);
      return FACTS;
    });
    const { facts } = await readProposalSetFacts(
      read,
      [
        { ...old, renamedSet },
        { ...old, proposalId: "other", renamedSet: { ...renamedSet, languageCode: "ja" } },
      ],
      () => false,
    );
    expect(read.mock.calls).toEqual([
      [{ languageCode: "en", setId: "swsh9.5tg" }],
      [{ languageCode: "en", setId: "swsh9.5tg" }],
      [{ languageCode: "en", setId: "swsh9tg" }],
    ]);
    expect(facts.get("gallery")).toMatchObject({ ok: true, officialSetCode: "JU", choice: renamedSet });
    expect(facts.get("other")).toMatchObject({
      ok: false,
      refusal: { code: "scope_record_proposal_set_not_listed", details: { setId: "swsh9.5tg" } },
    });
    read.mockReset().mockResolvedValue(FACTS);
    const valid = await readProposalSetFacts(read, [{ ...old, renamedSet }], () => false);
    expect(read.mock.calls).toEqual([[{ languageCode: "en", setId: "swsh9.5tg" }]]);
    expect(valid.facts.get("gallery")).toMatchObject({ ok: true, choice: { setId: "swsh9.5tg" } });
    read.mockClear().mockResolvedValue({ ...FACTS, seriesId: "tcgp" });
    const app = await readProposalSetFacts(read, [{ ...old, renamedSet }], () => false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(app.facts.get("gallery")).toMatchObject({ refusal: { code: "scope_record_proposal_never_printed" } });
    let late = false;
    read.mockClear().mockImplementation(async ({ setId }) => {
      late = true;
      throw new TcgdexSetNotFound(setId);
    });
    const expired = await readProposalSetFacts(read, [{ ...old, renamedSet }], () => late);
    expect(read).toHaveBeenCalledTimes(1);
    expect(expired.facts.size).toBe(0);
  });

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
