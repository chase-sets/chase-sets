import years from "./championship-decks.json" with { type: "json" };

/**
 * Wizards printed the decks of 40 players of the Magic World Championships of 1996 to 2004, each sold as a deck of its
 * own. Scryfall keeps the decks of a year in one set and starts a card's number with letters for the player: `jk352`
 * is Janosch Kühn's, `js122sb` is from Jakub Šlemr's sideboard. Here each deck is a set of its own.
 *
 * Players and deck names are those of MTGJSON's deck lists, which come from
 * https://github.com/taw/magic-preconstructed-decks-data. The decks of 1996 have no names, so theirs say how far the
 * player came. Scryfall calls that year "Pro Tour Collector Set".
 */
export type ChampionshipDeck = Readonly<{
  /** With a hyphen, which no set code of Scryfall has. */
  code: string;
  name: string;
  /** The set that has its cards at Scryfall. */
  scryfallSet: string;
}>;

const decksOfYears = new Map(
  years.map((year) => [
    year.set,
    year.decks.map(
      ({ prefix, player, deck }): ChampionshipDeck => ({
        code: `${year.set}-${prefix}`,
        name: `${year.name}: ${player}, ${deck}`,
        scryfallSet: year.set,
      }),
    ),
  ]),
);
const decksByCode = new Map([...decksOfYears.values()].flat().map((deck) => [deck.code, deck]));

/** The decks in one of Scryfall's nine sets of them; none for any other set. */
export function championshipDecksOf(scryfallSet: string | undefined): readonly ChampionshipDeck[] {
  return decksOfYears.get(scryfallSet ?? "") ?? [];
}

export function championshipDeck(setCode: string): ChampionshipDeck | undefined {
  return decksByCode.get(setCode.toLowerCase());
}

/**
 * The deck a card of one of the nine sets is from. None for a player's bio (`jk0a`), a printed deck list (`jk0b`), a
 * blank card (`00`) and an advert (`0`).
 */
export function championshipDeckOfCard(
  scryfallSet: string | undefined,
  collectorNumber: string | undefined,
): ChampionshipDeck | undefined {
  const prefix = /^([a-z]+)[1-9]/.exec(collectorNumber ?? "")?.[1];
  return prefix ? championshipDeck(`${scryfallSet}-${prefix}`) : undefined;
}

/**
 * Why no set is imported by this code. It goes into a search, so anything but a code could ask for more than one set, or
 * for a year of decks by another spelling.
 */
export function setCodeRefusal(setCode: string): string | undefined {
  if (championshipDeck(setCode)) return undefined;
  if (/^[a-z0-9]+$/i.test(setCode)) return wholeChampionshipRefusal(setCode);
  return `'${setCode}' is not a Scryfall set code. Accept the set that provider discovery found, or enter its code.`;
}

/** Why one of the nine sets is not imported whole. */
export function wholeChampionshipRefusal(setCode: string): string | undefined {
  const year = years.find((candidate) => candidate.set === setCode.toLowerCase());
  if (!year) return undefined;
  const codes = championshipDecksOf(year.set).map((deck) => deck.code);
  return `${year.name} (${year.set}) is imported one deck at a time, because each deck is a set of its own. Choose one of ${codes.join(", ")}.`;
}

/** Why MTGJSON's cards are not imported by the code of one of the nine sets, which it has too, or of one of their decks. */
export function mtgjsonCardsRefusal(setCode: string): string | undefined {
  const set = championshipDeck(setCode)?.scryfallSet ?? setCode.toLowerCase();
  const year = years.find((candidate) => candidate.set === set);
  if (!year) return undefined;
  const codes = championshipDecksOf(set).map((deck) => deck.code);
  return `MTGJSON keeps ${year.name} (${set}) in one set, but here each deck is a set of its own. Import its decks from Scryfall: ${codes.join(", ")}.`;
}
