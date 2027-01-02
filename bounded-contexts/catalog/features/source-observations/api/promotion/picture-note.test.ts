import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { ProductAssetSet } from "../../../../support/runtime-support/product-assets";
import { initialCatalogItemState, type CatalogItemState } from "../../../catalog-items/domain/domain";
import type { SourceObservationState } from "../../domain/domain";
import { catalogProviderIntegrationProfileVersions } from "../providers/registry";
import { pictureNoteCommand, plannedPictureNote, tcgdexPictureSize } from "./picture-note";

type Normalized = SourceObservationState["normalized"];
const shared = "https://assets.tcgdex.net/en/base/base1/4";
const own = "https://images.scrydex.com/pokemon/base1-4s/large";
const note = "The picture shows another print of this card.";
const earlierNote =
  "TCGDex provides one image for this card number. This Catalog Item represents the Reverse Holofoil variant, so the image may not show the exact foil or pattern.";
const earlierPrintNote =
  "There is no image of this print. This Catalog Item represents the 1st Edition variant, and the image shows the print most like it.";
const card = (imageBaseUrl: string | null, imageDisclaimer: string | null = null) =>
  ({ kind: "pokemon-card", imageBaseUrl, imageDisclaimer }) as unknown as Normalized;
const text = (en: string) => ({ defaultLocale: "en" as const, values: { en } });
const pictureOf = (file: string) =>
  ({ sourcePolicy: { sourceUrlHash: createHash("sha256").update(file).digest("hex") } }) as unknown as ProductAssetSet;
const item = (description: string, file = `${shared}/high.webp`): CatalogItemState => ({
  ...initialCatalogItemState,
  title: text("Charizard"),
  subtitle: text("Base Set #4"),
  description: text(description),
  productAssetSets: [pictureOf(file)],
});
const written = (command: ReturnType<typeof pictureNoteCommand>) =>
  command && "description" in command ? command.description : command;

it("names the size the TCGdex profile asks for", () => {
  const connectors = catalogProviderIntegrationProfileVersions
    .filter(({ providerKey }) => providerKey === "tcgdex")
    .map(({ profile }) => profile.connector);
  expect(connectors.length).toBeGreaterThan(0);
  for (const connector of connectors) expect(connector).toMatchObject({ highQualityAssetVariant: tcgdexPictureSize });
});

describe("the note of a planned promotion", () => {
  const planned = { planned: pictureOf(`${shared}/high.webp`), isOperators: false };

  it("is the one of the record that names the picture", () => {
    expect(
      plannedPictureNote([card(null), card("https://refused.example/4"), card(shared, note)], item(""), [], planned),
    ).toBe(note);
    expect(plannedPictureNote([card(shared)], item(note), [], planned)).toBe("");
  });

  it.each([earlierNote, earlierPrintNote])("takes the place of an earlier one: %s", (earlier) => {
    // The record can be older than today's words too.
    for (const said of [note, earlier])
      expect(plannedPictureNote([card(shared, said)], item(earlier), [], planned)).toBe(note);
    expect(plannedPictureNote([card(shared)], item(earlier), [], planned)).toBe("");
    expect(plannedPictureNote([card(shared, note)], item(earlier), [], { planned: null, isOperators: true })).toBe("");
  });

  it("is the one of the first picture Catalog may ask for, also when the stored one names another address", () => {
    const stored = { ...planned, planned: pictureOf(`${own}.webp`) };
    expect(plannedPictureNote([card("https://refused.example/4"), card(shared, note)], item(""), [], stored)).toBe(
      note,
    );
  });

  it("says the same in today's words when the picture stays, and is not kept beside an operator's", () => {
    const stays = { planned: null, isOperators: false };
    expect(plannedPictureNote([card(shared, note)], item(""), [], stays)).toBeNull();
    for (const said of [note, earlierNote])
      expect(plannedPictureNote([card(shared, note)], item(said), [], stays)).toBe(note);
    expect(plannedPictureNote([card(shared, note)], item(note), [], { planned: null, isOperators: true })).toBe("");
  });

  it.each([
    ["words of their own", item("Signed by the artist."), []],
    ["words after the note", item(`${note} Signed by the artist.`), []],
    ["words in another language", { description: { defaultLocale: "en", values: { ja: "Signed" } } } as const, []],
    ["nothing in place of words", item(""), [{ payload: { description: text("Words") } }]],
  ])("is not written over somebody's description: %s", (_case, described, history) => {
    for (const isOperators of [false, true])
      expect(
        plannedPictureNote([card(shared, note)], described, history, {
          planned: isOperators ? null : planned.planned,
          isOperators,
        }),
      ).toBeNull();
  });

  it("is not for other products", () => {
    const other = { kind: "magic-card-print" } as unknown as Normalized;
    expect(plannedPictureNote([other, null], item("Words"), [], planned)).toBeUndefined();
  });
});

describe("the note of an Item promoted before", () => {
  it("is added beside the Item's own title and subtitle", () => {
    expect(pictureNoteCommand(item(""), [], [card(shared, note)], true)).toEqual({
      type: "ReviseCatalogItemMetadata",
      languageCode: initialCatalogItemState.languageCode,
      title: text("Charizard"),
      subtitle: text("Base Set #4"),
      description: text(note),
    });
  });

  it.each([
    ["the picture is the print's own", note, own, card(own), ""],
    ["the picture is the print's own, after an earlier note", earlierNote, own, card(own), ""],
    ["the note is an earlier one", earlierNote, `${shared}/high.webp`, card(shared, note), note],
    ["the note is the other earlier one", earlierPrintNote, own, card(own, earlierPrintNote), note],
    ["our note went before and the picture is another print's again", "", own, card(own, note), note],
  ])("changes when %s", (_case, before, file, record, after) => {
    const history = [{ payload: { description: text(note) } }, { payload: { description: text(before) } }];
    expect(written(pictureNoteCommand(item(before, file), history, [record], true))).toEqual(text(after));
  });

  it.each([
    ["someone described the Item", item("Signed by the artist."), [], card(shared, note), true],
    ["someone added to our note", item(`${note} Signed by the artist.`, own), [], card(own), true],
    [
      "someone described it in another language only",
      { ...item(""), description: { defaultLocale: "en" as const, values: { ja: "Signed" } } },
      [],
      card(shared, note),
      true,
    ],
    ["someone emptied it", item(""), [{ payload: { description: text("Words") } }], card(shared, note), true],
    ["the Item was only linked", item(""), [], card(shared, note), false],
    ["someone added to an earlier note", item(`${earlierNote} Signed.`), [], card(shared, note), true],
    ["the record names another picture", item(""), [], card(own, note), true],
    ["it is right already", item(note), [], card(shared, note), true],
    ["the Item has no picture", { ...item(""), productAssetSets: [] }, [], card(shared, note), true],
  ])("stays as it is when %s", (_case, state, history, record, mayAdd) => {
    expect(pictureNoteCommand(state, history, [record], mayAdd)).toBeNull();
  });
});
