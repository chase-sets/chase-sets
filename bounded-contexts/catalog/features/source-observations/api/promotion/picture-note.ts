import type { StoredEvent } from "@chase-sets/event-core/storage";
import type { LocalizedTextMap } from "../../../../support/runtime-support/common";
import type { ProductAssetSet } from "../../../../support/runtime-support/product-assets";
import type { CatalogItemCommand, CatalogItemState } from "../../../catalog-items/domain/domain";
import type { SourceObservationState } from "../../domain/domain";
import { isKnownPictureUrl } from "../providers/picture-hosts";
import { tcgdexPictureFile } from "../providers/tcgdex/card-corrections";
import { otherPrintNote } from "../providers/tcgdex/other-print-note";
import { isMadeFrom } from "../seeding/product-asset-normalization";

type Normalized = SourceObservationState["normalized"];
type PicturedCard = Extract<NonNullable<Normalized>, { kind: "pokemon-card" }> & { imageBaseUrl: string };

/** The size Catalog asks TCGdex for, as in its provider profile. */
export const tcgdexPictureSize = "high.webp";

/** The note, and the whole sentences records carried before it. Words before or after make them somebody's own. */
const earlierNotes = [
  /^There is no image of this print\. This Catalog Item represents the .+ variant, and the image shows the print most like it\.$/,
  /^(?:TCGDex|Pokemon TCG Data) provides one image for this card number\. This Catalog Item represents the .+ variant, so the image may not show the exact foil or pattern\.$/,
];

/** What a card's record says about its picture, in today's words also when it was imported with earlier ones. */
export function pictureNoteOf({ imageDisclaimer }: Readonly<{ imageDisclaimer?: string | null }>): string {
  return imageDisclaimer ? otherPrintNote : "";
}

/**
 * The description a promotion writes for a Pokemon card: the note that its picture shows another print, if it does.
 * `null` leaves the Item's own, because somebody wrote or emptied it. `undefined` is for every other product.
 */
export function plannedPictureNote(
  records: readonly Normalized[],
  item: Pick<CatalogItemState, "description">,
  history: readonly Pick<StoredEvent, "payload">[],
  { planned, isOperators }: Readonly<{ planned: ProductAssetSet | null; isOperators: boolean }>,
): string | null | undefined {
  if (!records.some((record) => record?.kind === "pokemon-card")) return undefined;
  // Catalog asks for the first picture it may. A stored one with the same bytes can name another address.
  const shown = records.filter(isPicturedCard).find(({ imageBaseUrl }) => isKnownPictureUrl("tcgdex", imageBaseUrl));
  return refreshedPictureNote(shown ?? {}, item, history, {
    shows: planned ? "records" : isOperators ? "operators" : "same",
  });
}

/**
 * The description a refresh gives an Item, by what the Item shows after it: the picture of this record, one an
 * operator chose, the same as before, or none. `null` leaves the one it has.
 */
export function refreshedPictureNote(
  record: Readonly<{ imageDisclaimer?: string | null }>,
  item: Pick<CatalogItemState, "description"> | undefined,
  history: readonly Pick<StoredEvent, "payload">[],
  { shows }: Readonly<{ shows: "records" | "operators" | "same" | "none" }>,
): string | null {
  if (item && !mayDescribe(item, history)) return null;
  if (shows === "records") return pictureNoteOf(record);
  if (shows !== "same") return "";
  // Our note stays true, in today's words.
  return item && wordsOf(item.description).length > 0 ? otherPrintNote : null;
}

/**
 * Makes the note of an Item that was promoted before fit the picture it has now. Someone's own description stays, and
 * so does one they emptied. An emptied note comes back, because the picture still shows another print. Nothing is
 * said about a picture that none of the records names.
 */
export function pictureNoteCommand(
  item: CatalogItemState,
  history: readonly Pick<StoredEvent, "payload">[],
  records: readonly Normalized[],
  mayAdd: boolean,
): CatalogItemCommand | null {
  const [written = ""] = wordsOf(item.description);
  if (!mayDescribe(item, history) || (written === "" && !mayAdd)) return null;
  const [picture, ...others] = item.productAssetSets;
  if (!item.title || !picture || others.length > 0) return null;
  const shown = recordOf(picture, records);
  if (!shown) return null;
  const note = pictureNoteOf(shown);
  if (note === written) return null;
  return {
    type: "ReviseCatalogItemMetadata",
    languageCode: item.languageCode,
    title: item.title,
    subtitle: item.subtitle,
    description: { defaultLocale: "en", values: { en: note } },
  };
}

function isPicturedCard(record: Normalized): record is PicturedCard {
  return record?.kind === "pokemon-card" && Boolean(record.imageBaseUrl);
}

/** The record whose file the picture was made from. */
function recordOf(picture: ProductAssetSet, records: readonly Normalized[]): PicturedCard | undefined {
  return records
    .filter(isPicturedCard)
    .find(({ imageBaseUrl }) => isMadeFrom(picture, tcgdexPictureFile(imageBaseUrl, tcgdexPictureSize)));
}

/** Whether the description is a promotion's: our note, or empty and never anything but our note. */
function mayDescribe(
  { description }: Pick<CatalogItemState, "description">,
  history: readonly Pick<StoredEvent, "payload">[],
): boolean {
  if (wordsOf(description).length > 0) return !isSomebodys(description);
  return !history.some(({ payload }) =>
    isSomebodys((payload as { description?: LocalizedTextMap | null }).description),
  );
}

function isSomebodys(description: LocalizedTextMap | null | undefined): boolean {
  const words = wordsOf(description);
  const english = description?.values.en ?? "";
  return words.length > 1 || (words.length === 1 && !isNote(english));
}

function isNote(words: string): boolean {
  return words === otherPrintNote || earlierNotes.some((earlier) => earlier.test(words));
}

/** What a description says, in every language it is written in. */
function wordsOf(description: LocalizedTextMap | null | undefined): readonly string[] {
  return Object.values(description?.values ?? {}).filter((words) => words.trim() !== "");
}
