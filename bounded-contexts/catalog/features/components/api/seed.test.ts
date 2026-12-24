import { describe, expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { seedLorcanaComponents, seedOnePieceComponents, seedYugiohComponents } from "./seed";

describe("component seed", () => {
  it("seeds One Piece card and sealed components from shared card product dimensions", async () => {
    const commands: Array<{ streamId: string; command: { type: string } & Record<string, unknown> }> = [];
    const services = {
      db: { query: async <T>() => ({ rows: [] as T[] }) },
      components: {
        commandHandler: async (input: { streamId: string; command: { type: string } & Record<string, unknown> }) => {
          commands.push({ streamId: input.streamId, command: input.command });
        },
      },
    };

    const ids = await seedOnePieceComponents(services as never, dimensions() as never, keyBackedIds("fld") as never);

    expect(ids["one-piece-card-print-identity"]).toBe(catalogSeedIds.components.onePieceCardPrintIdentity);
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.component-${catalogSeedIds.components.onePieceCardPrintIdentity}`,
        command: expect.objectContaining({
          type: "AddFieldRuleToComponent",
          fieldId: "fld_set",
          required: true,
        }),
      }),
    );
    // Scrydex One Piece duplicate prevention matches on card type, so the print identity declares it.
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.component-${catalogSeedIds.components.onePieceCardPrintIdentity}`,
        command: expect.objectContaining({
          type: "AddFieldRuleToComponent",
          fieldId: "fld_card-type",
          required: false,
        }),
      }),
    );
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.component-${catalogSeedIds.components.onePieceCardProductResolution}`,
        command: expect.objectContaining({
          type: "AddDimensionRuleToComponent",
          dimensionId: "dim_condition",
          required: true,
          appliesWhen: [{ dimensionId: "dim_form", optionIds: ["chc_raw"] }],
        }),
      }),
    );
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.component-${catalogSeedIds.components.onePieceSealedProductIdentity}`,
        command: expect.objectContaining({
          type: "AddFieldRuleToComponent",
          fieldId: "fld_pack-count",
          required: false,
        }),
      }),
    );
  });

  it("seeds Lorcana card fields and sealed product form from the existing component model", async () => {
    const commands: Array<{ streamId: string; command: { type: string } & Record<string, unknown> }> = [];
    const services = {
      db: { query: async <T>() => ({ rows: [] as T[] }) },
      components: {
        commandHandler: async (input: { streamId: string; command: { type: string } & Record<string, unknown> }) => {
          commands.push({ streamId: input.streamId, command: input.command });
        },
      },
    };

    const ids = await seedLorcanaComponents(services as never, dimensions() as never, keyBackedIds("fld") as never);

    expect(ids["lorcana-card-print-identity"]).toBe(catalogSeedIds.components.lorcanaCardPrintIdentity);
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.component-${catalogSeedIds.components.lorcanaCardPrintIdentity}`,
        command: expect.objectContaining({
          type: "AddFieldRuleToComponent",
          fieldId: "fld_ink-color",
          required: false,
        }),
      }),
    );
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.component-${catalogSeedIds.components.lorcanaCardPrintIdentity}`,
        command: expect.objectContaining({
          type: "AddFieldRuleToComponent",
          fieldId: "fld_card-classifications",
          required: false,
        }),
      }),
    );
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.component-${catalogSeedIds.components.lorcanaCardProductResolution}`,
        command: expect.objectContaining({
          type: "AddDimensionRuleToComponent",
          dimensionId: "dim_condition",
          required: true,
          appliesWhen: [{ dimensionId: "dim_form", optionIds: ["chc_raw"] }],
        }),
      }),
    );
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.component-${catalogSeedIds.components.lorcanaSealedProductIdentity}`,
        command: expect.objectContaining({
          type: "AddFieldRuleToComponent",
          fieldId: "fld_sealed-product-form",
          required: true,
        }),
      }),
    );
  });

  it("seeds Yu-Gi-Oh! card print, raw/graded resolution and sealed components", async () => {
    const commands: Array<{ streamId: string; command: { type: string } & Record<string, unknown> }> = [];
    const services = {
      db: { query: async <T>() => ({ rows: [] as T[] }) },
      components: {
        commandHandler: async (input: { streamId: string; command: { type: string } & Record<string, unknown> }) => {
          commands.push({ streamId: input.streamId, command: input.command });
        },
      },
    };

    const ids = await seedYugiohComponents(services as never, dimensions() as never, keyBackedIds("fld") as never);

    expect(ids).toEqual({
      "yugioh-card-print-identity": catalogSeedIds.components.yugiohCardPrintIdentity,
      "yugioh-card-product-resolution": catalogSeedIds.components.yugiohCardProductResolution,
      "yugioh-sealed-product-identity": catalogSeedIds.components.yugiohSealedProductIdentity,
    });
    const fieldRules = (componentId: string) =>
      commands
        .filter(
          ({ streamId, command }) =>
            streamId === `catalog.component-${componentId}` && command.type === "AddFieldRuleToComponent",
        )
        .map(({ command }) => [command.fieldId, command.required]);
    expect(fieldRules(catalogSeedIds.components.yugiohCardPrintIdentity)).toEqual([
      ["fld_card-number", true],
      ["fld_card-name", true],
      ["fld_set", true],
      ["fld_rarity", false],
      ["fld_card-type", false],
      ["fld_release-year", false],
    ]);
    expect(fieldRules(catalogSeedIds.components.yugiohSealedProductIdentity)).toEqual([
      ["fld_set", true],
      ["fld_sealed-product-form", true],
      ["fld_pack-count", false],
      ["fld_release-year", false],
    ]);
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.component-${catalogSeedIds.components.yugiohCardProductResolution}`,
        command: expect.objectContaining({
          type: "AddDimensionRuleToComponent",
          dimensionId: "dim_condition",
          required: true,
          appliesWhen: [{ dimensionId: "dim_form", optionIds: ["chc_raw"] }],
        }),
      }),
    );
  });
});

function dimensions() {
  return {
    form: {
      dimensionId: "dim_form",
      optionIds: { raw: "chc_raw", graded: "chc_graded" },
      orderedOptionIds: ["chc_raw", "chc_graded"],
    },
    condition: {
      dimensionId: "dim_condition",
      optionIds: {},
      orderedOptionIds: ["chc_near_mint"],
    },
    "grading-company": {
      dimensionId: "dim_grading_company",
      optionIds: {},
      orderedOptionIds: ["chc_psa"],
    },
    grade: {
      dimensionId: "dim_grade",
      optionIds: {},
      orderedOptionIds: ["chc_gem_mint_10"],
    },
  };
}

function keyBackedIds(prefix: string): Record<string, string> {
  return new Proxy(
    {},
    {
      get: (_target, property) => `${prefix}_${String(property)}`,
    },
  ) as Record<string, string>;
}
