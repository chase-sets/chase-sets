import { expect, it } from "vitest";
import type { JsonValue } from "@chase-sets/primitives/json";
import { describeDb, useOperatorSessionDatabase } from "../../../../operator-session/tests/db-fixture";
import { resolveCatalogProviderDuplicatePrevention } from "../../promotion/provider-duplicate-prevention-resolver";
import { importJapaneseCard } from "./first-edition.test-support";
import { tcgdexPokemonTcgProviderProfile as profile } from "./profiles";

type Input = Parameters<typeof resolveCatalogProviderDuplicatePrevention>[0];

const expansion = { typeKey: "expansion", referenceRecordId: "ref_e1" } as NonNullable<Input["resolvedReference"]>;
const catalog = {
  blueprintId: "bp_card",
  categoryId: "cat_singles",
  fieldIds: {
    cardNumber: "fld_number",
    cardName: "fld_name",
    cardVariant: "fld_variant",
    expansion: "fld_expansion",
  },
} as unknown as Input["catalog"];

describeDb("a hand-made Item of a Japanese 1st Edition card", () => {
  const db = useOperatorSessionDatabase("japanese_first_edition");

  /** An active Item without any marketplace or provider reference. */
  const author = async (id: string, facts: Readonly<{ number?: string; name?: string; variant?: string }>) => {
    const fields: readonly (readonly [string, JsonValue | undefined])[] = [
      ["fld_number", facts.number ?? "1"],
      ["fld_name", { defaultLocale: "en", values: { en: facts.name ?? "Koffing" } }],
      ["fld_variant", facts.variant],
      ["fld_expansion", { referenceId: expansion.referenceRecordId }],
    ];
    const values = fields.flatMap(([fieldId, value]) => (value === undefined ? [] : [{ fieldId, value }]));
    await db().query(
      `INSERT INTO catalog_items (catalog_item_id, language_code, status, field_values)
       VALUES ($1, 'ja', 'active', $2::jsonb)`,
      [id, JSON.stringify(values)],
    );
  };
  /** The Item each print of E1-001 would be added to, or null for one of its own. */
  const targets = async () => {
    const found: (string | null)[] = [];
    for (const { externalKey, normalized } of await importJapaneseCard("E1-001")) {
      const result = await resolveCatalogProviderDuplicatePrevention({
        db: db(),
        profile,
        providerKey: "tcgdex",
        externalKey,
        normalized,
        catalog,
        resolvedReference: expansion,
      });
      found.push(result.status === "matched" ? result.catalogItemId : null);
      expect(["matched", "none"]).toContain(result.status);
    }
    return found;
  };

  it("takes the imported print, and the ordinary Item beside it takes the ordinary one", async () => {
    await author("cat_first", { variant: "1st Edition" });
    expect(await targets()).toEqual([null, "cat_first"]);
    await author("cat_ordinary", { variant: "Standard Set" });
    expect(await targets()).toEqual(["cat_ordinary", "cat_first"]);
  });

  it("takes an ordinary Item that is called Unlimited already", async () => {
    await author("cat_ordinary", { variant: "Unlimited" });
    expect(await targets()).toEqual(["cat_ordinary", null]);
  });

  it.each([
    ["variant is written another way", { variant: "First Edition" }],
    ["variant is missing", {}],
    ["number has leading zeros", { variant: "1st Edition", number: "001" }],
    ["name is not the one TCGdex records", { variant: "1st Edition", name: "\u30c9\u30ac\u30fc\u30b9" }],
  ])("is not recognized when its %s", async (_why, facts) => {
    await author("cat_first", facts);
    expect(await targets()).toEqual([null, null]);
  });
});
