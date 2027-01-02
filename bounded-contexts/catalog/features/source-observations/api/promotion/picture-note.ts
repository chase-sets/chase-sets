import type { StoredEvent } from "@chase-sets/event-core/storage";
import type { LocalizedTextMap } from "../../../../support/runtime-support/common";
import type { ProductAssetSet } from "../../../../support/runtime-support/product-assets";
import type { CatalogItemCommand, CatalogItemState } from "../../../catalog-items/domain/domain";
import type { SourceObservationState } from "../../domain/domain";
import { tcgdexPictureFile } from "../providers/tcgdex/card-corrections";
import { isMadeFrom } from "../seeding/product-asset-normalization";

type Normalized = SourceObservationState["normalized"];
type PicturedCard = Extract<NonNullable<Normalized>, { kind: "pokemon-card" }> & { imageBaseUrl: string };

/** The size Catalog asks TCGdex for, as in its provider profile. */
export const tcgdexPictureSize = "high.webp";

/** The whole sentences TCGdex records carry (`buildImageDisclaimer`). Words before or after make them somebody's own. */
const notes = [
  /^There is no image of this print\. This Catalog Item represents the .+ variant, and the image shows the print most like it\.$/,
  /^(?:TCGDex|Pokemon TCG Data) provides one image for this card number\. This Catalog Item represents the .+ variant, so the image may not show the exact foil or pattern\.$/,
];

/**
 * The description a promotion writes for a Pokemon card: the note that its picture shows another print, if it does.
 * `null` leaves the Item's own, because somebody wrote or emptied it or this promotion chose no picture. `undefined`
 * is for every other product.
 */
export function plannedPictureNote(
  records: readonly Normalized[],
  item: Pick<CatalogItemState, "description">,
  history: readonly Pick<StoredEvent, "payload">[],
  { planned, isOperators }: Readonly<{ planned: ProductAssetSet | null; isOperators: boolean }>,
): string | null | undefined {
  if (!records.some((record) => record?.kind === "pokemon-card")) return undefined;
  if (!mayDescribe(item, history)) return null;
  if (planned) return recordOf(planned, records)?.imageDisclaimer ?? "";
  return isOperators ? "" : null;
}

/**
 * Makes the note of an Item that was promoted before fit the picture it has now. Someone's own description stays, and
 * so does one they emptied. An emptied note comes back, because the picture still shows another print. Nothing is said about a picture that none of the records names.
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
  const note = shown.imageDisclaimer ?? "";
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
  return words.length > 1 || (words.length === 1 && !notes.some((note) => note.test(english)));
}

/** What a description says, in every language it is written in. */
function wordsOf(description: LocalizedTextMap | null | undefined): readonly string[] {
  return Object.values(description?.values ?? {}).filter((words) => words.trim() !== "");
}
