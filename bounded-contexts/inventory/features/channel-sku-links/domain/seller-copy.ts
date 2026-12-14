/**
 * Plain-language reasons a channel SKU is held out of stock, for surfaces that show text rather
 * than a localized review item (for example an import row's review message). Never internal states.
 */
const heldReasons: Readonly<Record<string, string>> = {
  "choose-condition": "Confirm this item's condition to stock it.",
  "choose-printing": "Confirm which printing this is to stock it.",
  "choose-language": "Confirm this item's language to stock it.",
  "choose-details": "Confirm this item's details to stock it.",
  "not-in-catalog": "This item isn't in the Chase Sets catalog yet, so it isn't stocked.",
  "language-not-in-catalog": "This language isn't in the Chase Sets catalog yet, so it isn't stocked.",
  "printing-not-in-catalog": "This printing isn't in the Chase Sets catalog yet, so it isn't stocked.",
  "condition-not-in-catalog": "This condition isn't in the Chase Sets catalog for this item, so it isn't stocked.",
  "not-found-on-channel": "TCGplayer no longer lists this item, so it isn't stocked.",
  ignored: "You chose to ignore this item, so it isn't stocked.",
};

export function channelSkuHeldMessage(reason: string): string {
  return heldReasons[reason] ?? heldReasons["not-in-catalog"]!;
}
