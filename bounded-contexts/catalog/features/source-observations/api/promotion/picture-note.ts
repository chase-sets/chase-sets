import type { StoredEvent } from "@chase-sets/event-core/storage";
import { resolveLocalizedTextMap, type LocalizedTextMap } from "../../../../support/runtime-support/common";
import type { ProductAssetSet } from "../../../../support/runtime-support/product-assets";
import {
  resolveCatalogItemDescription,
  type CatalogItemCommand,
  type CatalogItemState,
} from "../../../catalog-items/domain/domain";
import type { SourceObservationState } from "../../domain/domain";
import { tcgdexPictureFile } from "../providers/tcgdex/card-corrections";
import { isMadeFrom } from "../seeding/product-asset-normalization";

type Normalized = SourceObservationState["normalized"];
type PicturedCard = Extract<NonNullable<Normalized>, { kind: "pokemon-card" }> & { imageBaseUrl: string };

/** The size Catalog asks TCGdex for, as in its provider profile. */
export const tcgdexPictureSize = "high.webp";

/** What both planners and older imports wrote: whichever provider has the picture, it names the variant the Item is. */
const noteWords = /\bThis Catalog Item represents the .+ variant, /;

/**
 * The description a promotion writes for a Pokemon card: the note that its picture shows another print, if it does.
 * `null` leaves the Item's own, because this promotion chose no picture. `undefined` is for every other product.
 */
export function plannedPictureNote(
  records: readonly Normalized[],
  picture: Readonly<{ isPlanned: boolean; isOperators: boolean }>,
): string | null | undefined {
  if (!records.some((record) => record?.kind === "pokemon-card")) return undefined;
  if (picture.isPlanned) return records.find(isPicturedCard)?.imageDisclaimer ?? "";
  return picture.isOperators ? "" : null;
}

/**
 * Makes the note of an Item that was promoted before fit the picture it has now. Someone's own description stays, and
 * so does an empty one that had words before. Nothing is said about a picture that none of the records names.
 */
export function pictureNoteCommand(
  item: CatalogItemState,
  history: readonly Pick<StoredEvent, "payload">[],
  records: readonly Normalized[],
  mayAdd: boolean,
): CatalogItemCommand | null {
  const written = resolveCatalogItemDescription(item);
  if (!noteWords.test(written) && (written !== "" || !mayAdd || history.some(describes))) return null;
  const [picture, ...others] = item.productAssetSets;
  if (!item.title || !picture || others.length > 0) return null;
  const shown = records.filter(isPicturedCard).find((card) => isPictureOf(picture, card));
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

function isPictureOf(picture: ProductAssetSet, { imageBaseUrl }: PicturedCard): boolean {
  return isMadeFrom(picture, tcgdexPictureFile(imageBaseUrl, tcgdexPictureSize));
}

function describes({ payload }: Pick<StoredEvent, "payload">): boolean {
  const { description } = payload as { description?: LocalizedTextMap | null };
  return Boolean(description && resolveLocalizedTextMap(description, "en"));
}
