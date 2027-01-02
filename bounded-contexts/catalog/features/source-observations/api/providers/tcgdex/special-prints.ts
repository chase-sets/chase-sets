import { catalogSpecialPrintCardVariantPrefix } from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import type { CatalogProviderVariantRule } from "../profile-types";

/**
 * The prints of a card that did not come in a booster pack and are an Item of their own, by the stamps and the
 * foil TCGdex has for them (`specialPrint` in card-corrections.ts). A stamp tells which event, shop or product a
 * print is from. A foil alone does not.
 *
 * Left out on purpose: World Championship decks, which have another back and can't be played, oversized cards,
 * unconfirmed misprints, and prize cards of a single place.
 */
const specialPrints: Readonly<Record<string, string>> = {
  "foil:cosmos": "Cosmos Foil",
  "foil:cracked-ice": "Cracked Ice Foil",
  "foil:galaxy": "Galaxy Foil",
  "foil:league": "League Foil",
  "foil:tinsel": "Tinsel Foil",
  "10th-anniversary": "10th Anniversary Stamp",
  "25th-celebration": "25th Anniversary Stamp",
  "ace-trainer": "Ace Trainer Stamp",
  "build-a-bear": "Build-A-Bear Workshop Stamp",
  "city-championships": "City Championships Stamp",
  "city-championships+staff": "City Championships Staff Stamp",
  "comic-con": "Comic-Con Stamp",
  "comic-con+staff": "Comic-Con Staff Stamp",
  "countdown-calendar": "Countdown Calendar Stamp",
  "eb-games": "EB Games Stamp",
  "eb-games+foil:cosmos": "EB Games Stamp, Cosmos Foil",
  "game-on": "Game On Stamp",
  gamestop: "GameStop Stamp",
  "gamestop+foil:cosmos": "GameStop Stamp, Cosmos Foil",
  "gamestop+foil:galaxy": "GameStop Stamp, Galaxy Foil",
  "gen-con": "Gen Con Stamp",
  "gym-challenge": "Gym Challenge Stamp",
  horizons: "Pokemon Horizons Stamp",
  "master-ball-league": "Master Ball League Stamp",
  "national-championships": "National Championships Stamp",
  "national-championships+staff": "National Championships Staff Stamp",
  "pikachu-tail": "Pikachu Tail Stamp",
  platinum: "Platinum Stamp",
  "player-rewards-program": "Player Rewards Program Stamp",
  "player-rewards-program+foil:cosmos": "Player Rewards Program Stamp, Cosmos Foil",
  "poke-ball-league": "Poke Ball League Stamp",
  "pokemon-center": "Pokemon Center Stamp",
  "pokemon-center+foil:cosmos": "Pokemon Center Stamp, Cosmos Foil",
  "pokemon-center-ny": "Pokemon Center New York Stamp",
  "pokemon-day": "Pokemon Day Stamp",
  "pokemon-together": "Pokemon Together Stamp",
  "pre-release": "Prerelease Stamp",
  "pre-release+foil:cosmos": "Prerelease Stamp, Cosmos Foil",
  "pre-release+staff": "Prerelease Staff Stamp",
  "professor-program": "Professor Program Stamp",
  "professor-program+foil:cosmos": "Professor Program Stamp, Cosmos Foil",
  "regional-championships": "Regional Championships Stamp",
  "regional-championships+staff": "Regional Championships Staff Stamp",
  "set-logo": "Set Logo Stamp",
  "set-logo+foil:cosmos": "Set Logo Stamp, Cosmos Foil",
  "set-logo+foil:galaxy": "Set Logo Stamp, Galaxy Foil",
  "set-logo+staff": "Set Logo Staff Stamp",
  snowflake: "Snowflake Stamp",
  "snowflake+foil:cosmos": "Snowflake Stamp, Cosmos Foil",
  "stadium-challenge": "Stadium Challenge Stamp",
  staff: "Staff Stamp",
  "staff+foil:league": "Staff Stamp, League Foil",
  "staff+state-championships": "State Championships Staff Stamp",
  "state-championships": "State Championships Stamp",
  "thank-you": "Thank You Stamp",
  "toys-r-us": "Toys R Us Stamp",
  "trick-or-trade": "Trick or Trade Stamp",
  "ultra-ball-league": "Ultra Ball League Stamp",
  winner: "Winner Stamp",
  "winner+foil:cosmos": "Winner Stamp, Cosmos Foil",
  wotc: "W Stamp",
};

export const specialPrintRules: readonly CatalogProviderVariantRule[] = Object.entries(specialPrints).map(
  ([print, name], index) => ({
    variantKey: `special-${print.replace("foil:", "").replaceAll("+", "-")}`,
    sourceKeys: [`special:${print}`],
    displayName: `${catalogSpecialPrintCardVariantPrefix}${name}`,
    sortOrder: 110 + index,
    parallelSet: false,
  }),
);

/** See Catalog's pokemon-error-cards.md for the checked prints. Shadowless Red Cheeks already has a key. */
const errorPrints: Readonly<Record<string, string>> = {
  "no-symbol": "No Symbol",
  "red-cheeks-1st-edition": "Red Cheeks (1st Edition)",
  "holo-cutout": "Holo Cutout",
  "no-holo": "No Holo",
};

export const errorPrintRules: readonly CatalogProviderVariantRule[] = Object.entries(errorPrints).map(
  ([print, name], index) => ({
    variantKey: `error-${print}`,
    sourceKeys: [`special:error-${print}`],
    displayName: `Error - ${name}`,
    sortOrder: 200 + index,
    parallelSet: false,
  }),
);
