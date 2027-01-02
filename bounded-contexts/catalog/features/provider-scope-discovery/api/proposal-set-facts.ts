import type { JsonObject } from "@chase-sets/primitives/json";
import { catalogScopeUnqualifiedLanguageCode } from "../../scope-registry/domain/contract";
import { CatalogIntegrationRolloutControlError } from "../../source-observations/api/governance/catalog-integration-rollout-controls";
import { TcgdexSetNotFound, type TcgdexSetFacts } from "../../source-observations/api/providers/tcgdex-client";
import type { CreationProposal } from "../read-model/proposal-queries";
import type { CanonicalScopeRecordProposalAcceptRefusal } from "./proposal-acceptance";

export type TcgdexSetFactsReader = (
  input: Readonly<{ languageCode: string; setId: string }>,
) => Promise<TcgdexSetFacts>;

export type ProposalSetFacts =
  | Readonly<{ ok: true; officialSetCode: string | null; releaseDate: string | null; choice?: JsonObject }>
  | Readonly<{ ok: false; refusal: Pick<CanonicalScopeRecordProposalAcceptRefusal, "code" | "details"> }>;

const CONCURRENT_READS = 5;
/** TCGdex files the cards of the Pokemon TCG Pocket app here. They were never printed, so nobody can sell one. */
const TCGDEX_APP_ONLY_SERIES_ID = "tcgp";

/**
 * Asks TCGdex for what its set list left out of each proposal: the release date,
 * the set code, and whether the set was printed at all. A proposal TCGdex did
 * not observe, or one already accepted, is not asked about. No read starts
 * after `isLate`, and a proposal whose read never started is absent from the answer.
 */
export async function readProposalSetFacts(
  readTcgdexSetFacts: TcgdexSetFactsReader,
  proposals: readonly CreationProposal[],
  isLate: () => boolean,
): Promise<Readonly<{ asked: ReadonlySet<string>; facts: ReadonlyMap<string, ProposalSetFacts> }>> {
  const reads = proposals.flatMap((proposal) => {
    const set = proposal.reviewStatus === "proposed" ? tcgdexSet(proposal) : null;
    return set ? [{ proposal, set }] : [];
  });
  const facts = new Map<string, ProposalSetFacts>();
  const queue = [...reads];
  const readNext = async (): Promise<void> => {
    for (let read = queue.shift(); read && !isLate(); read = queue.shift()) {
      const { proposal, set } = read;
      let answer = await readOne(readTcgdexSetFacts, set);
      const newer = proposal.renamedSet;
      if (set.languageCode === "en" && newer?.languageCode === "en" && newer.previousId === set.setId) {
        // Scans can stop between two sets. A later scan is not proof that the first id disappeared.
        if (!answer.ok && answer.refusal.code === "scope_record_proposal_set_not_listed") {
          if (isLate()) continue;
          answer = await readOne(readTcgdexSetFacts, { languageCode: set.languageCode, setId: newer.setId });
          if (answer.ok) answer = { ...answer, choice: newer };
        } else if (answer.ok) {
          answer = { ...answer, choice: { ...set, unitKey: newer.unitKey, previousId: set.setId } };
        }
      }
      facts.set(proposal.proposalId, answer);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENT_READS }, readNext));
  return { asked: new Set(reads.map(({ proposal }) => proposal.proposalId)), facts };
}

async function readOne(
  readTcgdexSetFacts: TcgdexSetFactsReader,
  set: Readonly<{ languageCode: string; setId: string }>,
): Promise<ProposalSetFacts> {
  const details: JsonObject = { providerKey: "tcgdex", ...set };
  try {
    const { seriesId, officialSetCode, releaseDate } = await readTcgdexSetFacts(set);
    return seriesId === TCGDEX_APP_ONLY_SERIES_ID
      ? { ok: false, refusal: { code: "scope_record_proposal_never_printed", details } }
      : { ok: true, officialSetCode, releaseDate };
  } catch (error) {
    if (error instanceof TcgdexSetNotFound) {
      return { ok: false, refusal: { code: "scope_record_proposal_set_not_listed", details } };
    }
    if (error instanceof CatalogIntegrationRolloutControlError) {
      return { ok: false, refusal: { code: "scope_record_proposal_provider_stopped", details } };
    }
    console.warn("[catalog] TCGdex could not be asked about a proposed set", { ...set, error });
    return { ok: false, refusal: { code: "scope_record_proposal_provider_unavailable", details } };
  }
}

/** The TCGdex set this proposal is named after, or the only one it observed. */
function tcgdexSet(proposal: CreationProposal): Readonly<{ languageCode: string; setId: string }> | null {
  if (proposal.productDomain !== "pokemon" || proposal.scopeKind === "series") {
    return null;
  }
  const observed = new Map<string, Readonly<{ label: unknown; languageCode: string; setId: string }>>();
  for (const evidence of Object.values(proposal.evidence)) {
    if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) continue;
    const { providerKey, externalId, label, languageCode } = evidence as JsonObject;
    if (providerKey !== "tcgdex" || typeof externalId !== "string") continue;
    const language =
      typeof languageCode === "string" && languageCode ? languageCode : catalogScopeUnqualifiedLanguageCode;
    observed.set(JSON.stringify([language, externalId]), { label, languageCode: language, setId: externalId });
  }
  const sets = [...observed.values()];
  const own = sets.length === 1 ? sets : sets.filter((set) => set.label === proposal.name);
  if (own.length !== 1) return null;
  const { languageCode, setId } = own[0]!;
  return { languageCode, setId };
}
