import { requireCatalogProviderSourceObservation } from "../../promotion/provider-source-observation-normalizer";
import { requireCatalogProviderSourceObservationMappingContract } from "../../provider-integration-profiles";
import { fetchTcgdexSetObservationPayloads } from "../tcgdex-client";
import { tcgdexPokemonTcgProviderProfile as profile } from "./profiles";

const marks = { firstEdition: false, holo: false, normal: true, reverse: false, wPromo: false };
const print = { type: "normal", size: "standard", variantId: "endfynwn4n10gzq" };
const unlimited = { type: "normal", subtype: "unlimited", size: "standard", variantId: "3a83wf50tz7q114spsx7dw6v5" };
const thirdParty = { cardmarket: 784485, tcgplayer: 613042, cardtrader: 137985 };
const stamped = (stamp: string, variantId: string) => ({ type: "normal", size: "standard", stamp: [stamp], variantId });
const set = (id: string, name: string, official: number, total: number) => ({
  id,
  name,
  cardCount: { official, total },
});

/** Japanese cards as TCGdex recorded them on 2027-01-01, without what the import does not read here. */
export const japaneseCards = {
  "E1-001": {
    name: "Koffing",
    set: set("E1", "\u57fa\u672c\u62e1\u5f35\u30d1\u30c3\u30af", 128, 128),
    variants: marks,
    variants_detailed: [stamped("1st edition", "2fnyg4g532wu18r396n1ly75loy"), unlimited],
  },
  "E5-001": {
    name: "\u96d1\u8349",
    set: set("E5", "\u795e\u79d8\u306a\u308b\u5c71", 88, 91),
    variants: marks,
    variants_detailed: [print, stamped("1st Edition", "2fnyg4g532wu1466u4mbwpu2o1e")],
  },
  "ADV1-001": {
    name: "\u30c9\u30ac\u30fc\u30b9",
    set: set("ADV1", "\u62e1\u5f35\u30d1\u30c3\u30af", 55, 55),
    variants: { ...marks, firstEdition: true },
    variants_detailed: [
      { ...stamped("1st-edition", "2fnyg4g532wu2uft0spaa3eefrz"), thirdParty },
      { ...unlimited, thirdParty },
    ],
  },
  /** TCGdex lists both prints twice. */
  "E2-010": {
    name: "\u30db\u30c3\u30d4\u30c3\u30d7",
    set: set("E2", "\u5730\u56f3\u306b\u306a\u3044\u753a", 92, 92),
    variants: marks,
    variants_detailed: [
      print,
      print,
      stamped("1st edition", "2fnyg4g532wu18r396n1ly75loy"),
      stamped("1st edition", "2fnyg4g532wu18r396n1ly75loy"),
    ],
  },
  /** TCGdex lists no stamped print of this one. */
  "E2-003": {
    name: "\u30b0\u30ea\u30de\u30fc",
    set: set("E2", "\u5730\u56f3\u306b\u306a\u3044\u753a", 92, 92),
    variants: marks,
    variants_detailed: [{ type: "normal", size: "standard", variantId: "generated" }],
  },
} as const;

/** What an import of the card's set records of it. */
export async function importJapaneseCard(id: keyof typeof japaneseCards) {
  const source = japaneseCards[id];
  const localId = id.split("-")[1]!;
  const card = { id, localId, category: "Pokemon", rarity: "Common", ...source };
  const answers: Readonly<Record<string, unknown>> = {
    [`https://api.tcgdex.net/v2/ja/sets/${source.set.id.toLowerCase()}`]: {
      ...source.set,
      cards: [{ id, localId, name: source.name }],
    },
    [`https://api.tcgdex.net/v2/ja/cards/${id}`]: card,
  };
  const payloads = await fetchTcgdexSetObservationPayloads({
    profile,
    languageCode: "ja",
    setId: source.set.id,
    fetch: async (url) => {
      const answer = answers[String(url)];
      return answer ? new Response(JSON.stringify(answer)) : new Response(null, { status: 404 });
    },
  });
  const contract = requireCatalogProviderSourceObservationMappingContract("tcgdex");
  return payloads.map(({ observedAt, payload }) =>
    requireCatalogProviderSourceObservation({ contract, payload, observedAt }),
  );
}
