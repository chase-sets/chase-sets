import { describe, expect, it, vi } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { resolveCatalogItemDisplayIdentity } from "../../catalog-items/read-model/display-identity";
import { tcgdexPokemonTcgProviderProfile } from "../../source-observations/api/providers/tcgdex/profiles";
import {
  createSyntheticDisplayIdentityQueryable,
  type SyntheticDisplayTemplate,
} from "../../source-observations/api/seeding/synthetic-display-identity-queryable";
import { deriveRequiredFieldKeys } from "../domain/domain";
import { areDisplayTemplateSeedProjectionsCurrent, seedDisplayTemplates } from "./seed";

describe("seedDisplayTemplates", () => {
  it("does not emit commands on a no-op seed rerun", async () => {
    const commandHandler = vi.fn(async () => undefined);
    const db = seedDb(matchingSeedRows());

    await seedDisplayTemplates({ db, displayTemplates: { commandHandler } } as never);

    expect(commandHandler).not.toHaveBeenCalled();
    expect(db.queueTouched).toBe(false);
  });

  it("revises changed seed templates by stable seed identity", async () => {
    const commandHandler = vi.fn(async () => undefined);
    const rows = matchingSeedRows({
      [catalogSeedIds.displayTemplates.pokemonSingleCardDefault]: {
        title_template: "{field.card-name}",
      },
    });
    const db = seedDb(rows);

    await seedDisplayTemplates({ db, displayTemplates: { commandHandler } } as never);

    expect(commandHandler).toHaveBeenCalledTimes(1);
    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: `catalog.display-template-${catalogSeedIds.displayTemplates.pokemonSingleCardDefault}`,
        command: expect.objectContaining({
          type: "ReviseDisplayTemplate",
          titleTemplate: "{field.card-name} {field.card-number}[/{reference.expansion.attributes.printed-card-count}]",
        }),
      }),
    );
    expect(db.queuedFor).toEqual([[catalogSeedIds.blueprints.pokemonCardSingle]]);
  });

  it("queues the items a template was for before as well when its target changes", async () => {
    const db = seedDb(
      matchingSeedRows({
        [catalogSeedIds.displayTemplates.pokemonSealedProduct]: { target_id: "bpr_before" },
      }),
    );

    await seedDisplayTemplates({ db, displayTemplates: { commandHandler: vi.fn(async () => undefined) } } as never);

    expect(db.queuedFor).toEqual([["bpr_before", catalogSeedIds.blueprints.pokemonSealedProduct]]);
  });

  it("queues every item when a changed template was for all of them", async () => {
    const db = seedDb(
      matchingSeedRows({
        [catalogSeedIds.displayTemplates.pokemonSealedProduct]: { target_kind: "global", target_id: null },
      }),
    );

    await seedDisplayTemplates({ db, displayTemplates: { commandHandler: vi.fn(async () => undefined) } } as never);

    expect(db.queuedFor).toEqual(["every item"]);
  });

  it("creates and publishes missing seed templates even when other template rows exist", async () => {
    const commandHandler = vi.fn(async () => undefined);
    const rows = matchingSeedRows().filter(
      (row) => row.display_template_id !== catalogSeedIds.displayTemplates.pokemonSealedProduct,
    );
    const db = seedDb(rows);

    await seedDisplayTemplates({ db, displayTemplates: { commandHandler } } as never);

    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: `catalog.display-template-${catalogSeedIds.displayTemplates.pokemonSealedProduct}`,
        command: expect.objectContaining({
          type: "CreateDisplayTemplate",
          displayTemplateId: catalogSeedIds.displayTemplates.pokemonSealedProduct,
        }),
      }),
    );
    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: `catalog.display-template-${catalogSeedIds.displayTemplates.pokemonSealedProduct}`,
        command: { type: "PublishDisplayTemplate" },
      }),
    );
    expect(db.queuedFor).toEqual([[catalogSeedIds.blueprints.pokemonSealedProduct]]);
  });

  it("creates One Piece templates with product-line naming and shared set references", async () => {
    const commandHandler = vi.fn(async () => undefined);
    const rows = matchingSeedRows().filter(
      (row) => row.display_template_id !== catalogSeedIds.displayTemplates.onePieceCardPrintDefault,
    );
    const db = seedDb(rows);

    await seedDisplayTemplates({ db, displayTemplates: { commandHandler } } as never);

    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: `catalog.display-template-${catalogSeedIds.displayTemplates.onePieceCardPrintDefault}`,
        command: expect.objectContaining({
          type: "CreateDisplayTemplate",
          key: "one-piece-card-print-default",
          name: { defaultLocale: "en", values: { en: "One Piece card print" } },
          target: { kind: "blueprint", id: catalogSeedIds.blueprints.onePieceCardPrint },
          titleTemplate: "{field.card-name} {field.card-number}",
          subtitleTemplate: "{reference.set.name} [{field.card-variant} ]{field.rarity}",
        }),
      }),
    );
    expect(db.queueTouched).toBe(true);
  });

  it("creates Lorcana templates with card variant and sealed form display copy", async () => {
    const commandHandler = vi.fn(async () => undefined);
    const rows = matchingSeedRows().filter(
      (row) => row.display_template_id !== catalogSeedIds.displayTemplates.lorcanaCardPrintDefault,
    );
    const db = seedDb(rows);

    await seedDisplayTemplates({ db, displayTemplates: { commandHandler } } as never);

    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: `catalog.display-template-${catalogSeedIds.displayTemplates.lorcanaCardPrintDefault}`,
        command: expect.objectContaining({
          type: "CreateDisplayTemplate",
          key: "lorcana-card-print-default",
          name: { defaultLocale: "en", values: { en: "Lorcana card print" } },
          target: { kind: "blueprint", id: catalogSeedIds.blueprints.lorcanaCardPrint },
          titleTemplate: "{field.card-name} {field.card-number}",
          subtitleTemplate: "{reference.set.name} [{field.card-variant} ]{field.ink-color} {field.rarity}",
        }),
      }),
    );
    expect(db.queueTouched).toBe(true);
  });

  it("publishes existing draft seed templates", async () => {
    const commandHandler = vi.fn(async () => undefined);
    const db = seedDb(
      matchingSeedRows({
        [catalogSeedIds.displayTemplates.pokemonSingleCardDefault]: {
          status: "draft",
        },
      }),
    );

    await seedDisplayTemplates({ db, displayTemplates: { commandHandler } } as never);

    expect(commandHandler).toHaveBeenCalledTimes(1);
    expect(commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        streamId: `catalog.display-template-${catalogSeedIds.displayTemplates.pokemonSingleCardDefault}`,
        command: { type: "PublishDisplayTemplate" },
      }),
    );
    expect(db.queueTouched).toBe(true);
  });

  it("does not publish when a stale projection says draft but the stream is active", async () => {
    const commandHandler = vi.fn(async () => undefined);
    const db = seedDb(matchingSeedRows());

    await seedDisplayTemplates({ db, displayTemplates: { commandHandler } } as never);

    expect(commandHandler).not.toHaveBeenCalled();
    expect(db.queueTouched).toBe(false);
  });

  it("detects stale Display Template projections when retained aggregate state is current", async () => {
    const retainedAggregateRows = matchingSeedRows();
    const staleProjectionRows = matchingSeedRows({
      [catalogSeedIds.displayTemplates.pokemonSingleCardDefault]: {
        required_field_keys: ["card-name", "card-number", "expansion", "rarity"],
      },
    });

    expect(await areDisplayTemplateSeedProjectionsCurrent(seedDb(retainedAggregateRows) as never)).toBe(true);
    expect(
      await areDisplayTemplateSeedProjectionsCurrent(seedDb(retainedAggregateRows, staleProjectionRows) as never),
    ).toBe(false);
  });
});

describe("seeded Pokemon card display identity", () => {
  it("resolves a printing without rarity from set, number, name and variant without inventing a rarity", async () => {
    const template = await seededPokemonSingleCardTemplate();

    const identity = await resolveCatalogItemDisplayIdentity(
      pokemonDisplayDb([template]),
      pokemonItem({ name: "ピカチュウ", number: "025", variant: "Holofoil", rarity: null }),
    );

    expect(identity).toMatchObject({
      title: "ピカチュウ 025/078",
      subtitle: "トリプレットビート Holofoil",
      templateKey: "pokemon-single-card-default",
      resolutionStatus: "resolved",
      missingTokens: [],
    });
  });

  it("keeps every printing that has a rarity on the identical display identity and hash", async () => {
    const seeded = await seededPokemonSingleCardTemplate();
    const previous: SyntheticDisplayTemplate = {
      ...seeded,
      subtitle_template: "{reference.expansion.name} [{field.card-variant} ]{field.rarity}",
      required_field_keys: ["card-name", "card-number", "expansion", "rarity"],
    };

    for (const variant of ["Holofoil", null]) {
      const item = pokemonItem({ name: "ピカチュウ", number: "025", variant, rarity: "RR" });
      const before = await resolveCatalogItemDisplayIdentity(pokemonDisplayDb([previous]), item);
      const after = await resolveCatalogItemDisplayIdentity(pokemonDisplayDb([seeded]), item);

      expect(after).toEqual(before);
      expect(after.subtitle).toBe(variant ? "トリプレットビート Holofoil RR" : "トリプレットビート RR");
    }
  });

  it("only drops rarity from tokens that Pokemon duplicate prevention already treats as one printing", async () => {
    const template = await seededPokemonSingleCardTemplate();
    const duplicateRule = tcgdexPokemonTcgProviderProfile.duplicatePreventionMapping.rules.find(
      (rule) => rule.matchKind === "deterministic-pokemon-card-field-match",
    );
    expect(duplicateRule).toBeDefined();
    const fieldKeys = tcgdexPokemonTcgProviderProfile.catalogFieldMapping.fieldKeys as Readonly<Record<string, string>>;
    const duplicateIdentityFields = new Set([
      ...(duplicateRule as { fieldMatches: readonly { fieldKey: string }[] }).fieldMatches.map(
        (match) => fieldKeys[match.fieldKey],
      ),
      (duplicateRule as { referenceRecord: { targetFieldKey: string } }).referenceRecord.targetFieldKey,
    ]);

    // Two Catalog Items that render the same title and subtitle without a rarity share every
    // duplicate-prevention field, so promotion reuses the existing item or refuses with
    // ambiguous-duplicate-candidates instead of creating a second item with the same display.
    const displayTokensWithoutRarity = [template.title_template, template.subtitle_template ?? ""]
      .flatMap((text) => [...text.matchAll(/\{(field|reference)\.([^.{}]+)[^{}]*\}/g)].map((match) => match[2]!))
      .filter((key) => key !== "rarity");
    expect(new Set(displayTokensWithoutRarity)).toEqual(duplicateIdentityFields);
    expect(duplicateIdentityFields.has("rarity")).toBe(false);
  });
});

describe("seeded collectible card display identity", () => {
  it.each([
    [
      "a sticker",
      {
        "card-name": "Pikachu",
        "card-number": "25",
        publisher: "Merlin",
        "set-name": "Pokémon Stickers",
        "release-year": 1998,
        "product-kind": "Sticker",
      },
      "Pikachu 25",
      "1998 Merlin Pokémon Stickers, Sticker",
    ],
    [
      "a playing card",
      {
        "card-name": "Queen of Hearts",
        "card-variant": "Green back",
        publisher: "Nintendo",
        "set-name": "Pokémon Playing Cards",
        "release-year": 1996,
        "product-kind": "Playing card",
      },
      "Queen of Hearts",
      "1996 Nintendo Pokémon Playing Cards Green back, Playing card",
    ],
    [
      "an Old Maid card whose maker and year are not known",
      { "card-name": "Steve Stunt", "set-name": "Old Maid", "product-kind": "Card game card" },
      "Steve Stunt",
      "Old Maid, Card game card",
    ],
  ])("names %s by what is known of it", async (_what, values, title, subtitle) => {
    const template = await seededTemplate("collectible-card-default", catalogSeedIds.blueprints.collectibleCard);
    const fields = Object.entries(values);

    const identity = await resolveCatalogItemDisplayIdentity(
      createSyntheticDisplayIdentityQueryable({
        fields: fields.map(([key]) => ({ field_id: `fld_${key}`, key })),
        templates: [template],
        referenceRecords: [],
      }),
      {
        catalog_item_id: "cat_collectible",
        language_code: "en",
        title: "As the operator typed it",
        subtitle: null,
        blueprint_id: catalogSeedIds.blueprints.collectibleCard,
        category_ids: [catalogSeedIds.categories.collectibleCards],
        field_values: fields.map(([key, value]) => ({ fieldId: `fld_${key}`, value })),
      },
    );

    expect(identity).toMatchObject({ title, subtitle, resolutionStatus: "resolved", missingTokens: [] });
  });
});

function seededPokemonSingleCardTemplate() {
  return seededTemplate("pokemon-single-card-default", catalogSeedIds.blueprints.pokemonCardSingle);
}

async function seededTemplate(key: string, blueprintId: string): Promise<SyntheticDisplayTemplate> {
  const commandHandler = vi.fn(async (_input: { command: Record<string, unknown> }) => undefined);
  const db = seedDb(matchingSeedRows().filter((row) => row.key !== key));
  await seedDisplayTemplates({ db, displayTemplates: { commandHandler } } as never);
  const created = commandHandler.mock.calls
    .map(([input]) => input.command)
    .find((command) => command.type === "CreateDisplayTemplate" && command.key === key);
  if (!created) throw new Error(`The display template ${key} was not seeded.`);
  const titleTemplate = created.titleTemplate as string;
  const subtitleTemplate = created.subtitleTemplate as string;
  return {
    key,
    target_kind: "blueprint",
    target_id: blueprintId,
    priority: 10,
    title_template: titleTemplate,
    subtitle_template: subtitleTemplate,
    required_field_keys: deriveRequiredFieldKeys(titleTemplate, subtitleTemplate),
  };
}

function pokemonDisplayDb(templates: readonly SyntheticDisplayTemplate[]) {
  return createSyntheticDisplayIdentityQueryable({
    fields: [
      { field_id: "fld_name", key: "card-name" },
      { field_id: "fld_number", key: "card-number" },
      { field_id: "fld_expansion", key: "expansion" },
      { field_id: "fld_variant", key: "card-variant" },
      { field_id: "fld_rarity", key: "rarity" },
    ],
    templates,
    referenceRecords: [
      {
        reference_record_id: "ref_tcgdex_expansion_sv1a",
        type_key: "expansion",
        key: "sv1a",
        name: "トリプレットビート",
        attributes: { "printed-card-count": "078" },
        relationships: [],
        status: "active",
      },
    ],
  });
}

function pokemonItem(input: { name: string; number: string; variant: string | null; rarity: string | null }) {
  return {
    catalog_item_id: "cat_sv1a_025",
    language_code: "ja",
    title: input.name,
    subtitle: null,
    blueprint_id: catalogSeedIds.blueprints.pokemonCardSingle,
    category_ids: [],
    field_values: [
      { fieldId: "fld_name", value: input.name },
      { fieldId: "fld_number", value: input.number },
      { fieldId: "fld_expansion", value: { referenceId: "ref_tcgdex_expansion_sv1a" } },
      ...(input.variant ? [{ fieldId: "fld_variant", value: input.variant }] : []),
      ...(input.rarity ? [{ fieldId: "fld_rarity", value: input.rarity }] : []),
    ],
  };
}
type SeedRow = Readonly<{
  display_template_id: string;
  key: string;
  target_kind: string;
  target_id: string | null;
  priority: number;
  title_template: string;
  subtitle_template: string | null;
  required_field_keys: string[];
  status: string;
}>;

function matchingSeedRows(overrides: Record<string, Partial<SeedRow>> = {}): SeedRow[] {
  const rows: SeedRow[] = [
    {
      display_template_id: catalogSeedIds.displayTemplates.pokemonSingleCardDefault,
      key: "pokemon-single-card-default",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.pokemonCardSingle,
      priority: 10,
      title_template: "{field.card-name} {field.card-number}[/{reference.expansion.attributes.printed-card-count}]",
      subtitle_template: "{reference.expansion.name} [{field.card-variant} ][{field.rarity}]",
      required_field_keys: ["card-name", "card-number", "expansion"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.pokemonPromoCard,
      key: "pokemon-promo-card",
      target_kind: "reference-record",
      target_id: catalogSeedIds.referenceRecords.expansions.wizardsBlackStarPromos,
      priority: 100,
      title_template: "{field.card-name} {field.card-number}",
      subtitle_template: "{reference.expansion.name} [{field.card-variant} ][{field.rarity}]",
      required_field_keys: ["card-name", "card-number", "expansion"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.pokemonSealedProduct,
      key: "pokemon-sealed-product",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.pokemonSealedProduct,
      priority: 10,
      title_template: "{item.title}",
      subtitle_template: "{reference.expansion.name} sealed product",
      required_field_keys: ["expansion"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.magicCardPrintDefault,
      key: "magic-card-print-default",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.magicCardPrint,
      priority: 10,
      title_template: "{field.card-name} {field.card-number}",
      subtitle_template: "{reference.set.name} [{field.card-variant} ]{field.rarity}",
      required_field_keys: ["card-name", "card-number", "rarity", "set"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.magicSealedProduct,
      key: "magic-sealed-product",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.magicSealedProduct,
      priority: 10,
      title_template: "{item.title}",
      subtitle_template: "{reference.set.name} sealed product",
      required_field_keys: ["set"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.onePieceCardPrintDefault,
      key: "one-piece-card-print-default",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.onePieceCardPrint,
      priority: 10,
      title_template: "{field.card-name} {field.card-number}",
      subtitle_template: "{reference.set.name} [{field.card-variant} ]{field.rarity}",
      required_field_keys: ["card-name", "card-number", "rarity", "set"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.onePieceSealedProduct,
      key: "one-piece-sealed-product",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.onePieceSealedProduct,
      priority: 10,
      title_template: "{item.title}",
      subtitle_template: "{reference.set.name} sealed product",
      required_field_keys: ["set"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.lorcanaCardPrintDefault,
      key: "lorcana-card-print-default",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.lorcanaCardPrint,
      priority: 10,
      title_template: "{field.card-name} {field.card-number}",
      subtitle_template: "{reference.set.name} [{field.card-variant} ]{field.ink-color} {field.rarity}",
      required_field_keys: ["card-name", "card-number", "ink-color", "rarity", "set"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.lorcanaSealedProduct,
      key: "lorcana-sealed-product",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.lorcanaSealedProduct,
      priority: 10,
      title_template: "{item.title}",
      subtitle_template: "{reference.set.name} {field.sealed-product-form}",
      required_field_keys: ["set", "sealed-product-form"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.yugiohCardPrintDefault,
      key: "yugioh-card-print-default",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.yugiohCardPrint,
      priority: 10,
      title_template: "{field.card-name} {field.card-number}",
      subtitle_template: "{reference.set.name}[ {field.rarity}]",
      required_field_keys: ["card-name", "card-number", "set"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.yugiohSealedProduct,
      key: "yugioh-sealed-product",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.yugiohSealedProduct,
      priority: 10,
      title_template: "{item.title}",
      subtitle_template: "{reference.set.name} {field.sealed-product-form}",
      required_field_keys: ["set", "sealed-product-form"],
      status: "active",
    },
    {
      display_template_id: catalogSeedIds.displayTemplates.collectibleCardDefault,
      key: "collectible-card-default",
      target_kind: "blueprint",
      target_id: catalogSeedIds.blueprints.collectibleCard,
      priority: 10,
      title_template: "{field.card-name}[ {field.card-number}]",
      subtitle_template:
        "[{field.release-year} ][{field.publisher} ]{field.set-name}[ {field.card-variant}], {field.product-kind}",
      required_field_keys: ["card-name", "product-kind", "set-name"],
      status: "active",
    },
  ];

  return rows.map((row) => ({ ...row, ...(overrides[row.display_template_id] ?? {}) }));
}

function seedDb(rows: SeedRow[], projectionRows: SeedRow[] = rows) {
  return {
    queueTouched: false,
    queuedFor: [] as unknown[],
    async query<T>(sql: string, values: readonly unknown[] = []): Promise<{ rows: T[] }> {
      if (sql.includes("FROM event_store_events")) {
        const streamId = String(values[0]);
        const row = rows.find((candidate) => streamId === `catalog.display-template-${candidate.display_template_id}`);
        if (!row) {
          return { rows: [] };
        }
        const events = [
          {
            event_type: "catalog.display-template.created",
            payload: {
              displayTemplateId: row.display_template_id,
              key: row.key,
              name: { defaultLocale: "en", values: { en: row.key } },
              description: { defaultLocale: "en", values: {} },
              target: { kind: row.target_kind, ...(row.target_id === null ? {} : { id: row.target_id }) },
              priority: row.priority,
              titleTemplate: row.title_template,
              subtitleTemplate: row.subtitle_template,
              requiredFieldKeys: row.required_field_keys,
            },
          },
          ...(row.status === "active" ? [{ event_type: "catalog.display-template.published", payload: {} }] : []),
        ];
        return {
          rows: events.map((event, index) => ({
            ...event,
            stream_id: streamId,
            stream_version: index + 1,
          })) as T[],
        };
      }

      if (sql.includes("FROM catalog_display_templates")) {
        return { rows: projectionRows as T[] };
      }

      if (sql.includes("FROM catalog_items")) {
        this.queueTouched = true;
        this.queuedFor.push(values[0] ?? "every item");
        return { rows: [] };
      }

      if (sql.includes("catalog_item_display_identity_recompute_work")) {
        this.queueTouched = true;
      }

      return { rows: [] };
    },
  };
}
