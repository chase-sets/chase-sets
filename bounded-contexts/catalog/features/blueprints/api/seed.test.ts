import { describe, expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { CatalogServices } from "../../../support/authoring-support/services";
import type { DimensionIds } from "../../dimensions/api/seed";
import type { FieldIds } from "../../fields/api/seed";
import type { ComponentCommand } from "../../components/domain/domain";
import {
  decideBlueprint,
  evolveBlueprint,
  extendsBlueprint,
  type BlueprintState,
  initialBlueprintState,
  type BlueprintCommand,
  type BlueprintEvent,
} from "../domain/domain";
import { seedComponents, type ComponentIds } from "../../components/api/seed";
import { seedBlueprints, seedLorcanaBlueprints, seedOnePieceBlueprints, seedYugiohBlueprints } from "./seed";

function seedFixture() {
  const commands: Array<{ streamId: string; command: ComponentCommand | BlueprintCommand }> = [];
  const commandHandler = async ({ streamId, command }: (typeof commands)[number]) => {
    commands.push({ streamId, command });
  };
  const services = {
    db: { query: async <T>() => ({ rows: [] as T[] }) },
    components: { commandHandler },
    blueprints: { commandHandler },
  };
  return {
    commands,
    services: services as unknown as CatalogServices,
    fields: keyBackedIds("fld") as FieldIds,
    dims: dimensions() as DimensionIds,
  };
}

describe("blueprint seed", () => {
  it("limits the Pokemon promo extension to the original wrapper, independent of unrelated card blueprints", async () => {
    const { commands, services, dims, fields } = seedFixture();
    const components = await seedComponents(services, dims, fields);
    await seedBlueprints(services, components, dims, fields);
    const { pokemonCardSingle, pokemonWrappedPromo } = catalogSeedIds.blueprints;
    const wrapped = catalogSeedIds.dimensions.form.optionIds.wrapped;
    const blueprints = new Map<string, BlueprintState>();
    for (const { streamId, command } of commands) {
      if (!streamId.startsWith("catalog.blueprint-")) continue;
      const id = streamId.slice("catalog.blueprint-".length);
      const state = blueprints.get(id) ?? initialBlueprintState;
      blueprints.set(id, decideBlueprint(state, command as BlueprintCommand).reduce(evolveBlueprint, state));
    }
    const ordinary = blueprints.get(pokemonCardSingle)!;
    const rules = ordinary.dimensionRules.map((rule) =>
      rule.dimensionId === dims.form.dimensionId
        ? { ...rule, allowedOptionIds: [...rule.allowedOptionIds, wrapped] }
        : rule,
    );
    // This installation does not create the second Blueprint. Exercise the proposed pair, and
    // check the real one instead when it becomes part of the bootstrap.
    const promo = blueprints.get(pokemonWrappedPromo) ?? {
      ...ordinary,
      id: pokemonWrappedPromo,
      dimensionRules: rules,
    };
    expect(extendsBlueprint(ordinary, promo)).toBe(true);
    expect(promo.dimensionRules).toEqual(rules);
    const before = ordinary.dimensionRules.find((rule) => rule.dimensionId === dims.form.dimensionId)!.allowedOptionIds;
    expect(before).not.toContain(wrapped);
    expect([...before, wrapped].sort()[0]).toBe(before[0]);
  });
  it("keeps raw and graded resolution identical across card components and blueprints, never sealed stock", async () => {
    const { commands, services, dims, fields } = seedFixture();
    const components = await seedComponents(services, dims, fields);
    const blueprints = await seedBlueprints(services, components, dims, fields);

    const rules = [
      { dimensionId: "dim_form", required: true, allowedOptionIds: ["chc_raw", "chc_graded"] },
      {
        dimensionId: "dim_condition",
        required: true,
        allowedOptionIds: ["chc_near_mint"],
        appliesWhen: [{ dimensionId: "dim_form", optionIds: ["chc_raw"] }],
      },
      {
        dimensionId: "dim_grading_company",
        required: true,
        allowedOptionIds: ["chc_psa"],
        appliesWhen: [{ dimensionId: "dim_form", optionIds: ["chc_graded"] }],
      },
      {
        dimensionId: "dim_grade",
        required: true,
        allowedOptionIds: ["chc_gem_mint_10"],
        appliesWhen: [{ dimensionId: "dim_form", optionIds: ["chc_graded"] }],
      },
    ];
    const resolutionCommands = (stream: string) =>
      commands
        .filter(({ streamId }) => streamId === stream)
        .map(({ command }) => command)
        .filter(
          ({ type }) =>
            type === "AddDimensionRuleToComponent" ||
            type === "SetBlueprintDimensions" ||
            type === "SetBlueprintProductResolutionRules",
        );

    for (const [component, card, sealed] of [
      ["single-card-product-resolution", "pokemon-card-single", "pokemon-sealed-product"],
      ["magic-card-product-resolution", "magic-card-print", "magic-sealed-product"],
      ["one-piece-card-product-resolution", "one-piece-card-print", "one-piece-sealed-product"],
      ["lorcana-card-product-resolution", "lorcana-card-print", "lorcana-sealed-product"],
      ["yugioh-card-product-resolution", "yugioh-card-print", "yugioh-sealed-product"],
    ]) {
      expect(resolutionCommands(`catalog.component-${components[component]}`)).toEqual(
        rules.map((rule) => ({ type: "AddDimensionRuleToComponent", ...rule })),
      );
      expect(resolutionCommands(`catalog.blueprint-${blueprints[card]}`)).toEqual([
        { type: "SetBlueprintDimensions", dimensionRules: rules },
        {
          type: "SetBlueprintProductResolutionRules",
          canonicalDimensionOrder: ["dim_form", "dim_condition", "dim_grading_company", "dim_grade"],
        },
      ]);
      expect(blueprints[sealed]).toBeDefined();
      expect(resolutionCommands(`catalog.blueprint-${blueprints[sealed]}`)).toEqual([]);
    }
  });

  it("seeds One Piece card and sealed blueprints with deterministic product resolution", async () => {
    const { commands, services, dims, fields } = seedFixture();
    const ids = await seedOnePieceBlueprints(services, keyBackedIds("cmp") as ComponentIds, dims, fields);

    expect(ids["one-piece-card-print"]).toBe(catalogSeedIds.blueprints.onePieceCardPrint);
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.blueprint-${catalogSeedIds.blueprints.onePieceCardPrint}`,
        command: expect.objectContaining({
          type: "SetBlueprintProductResolutionRules",
          canonicalDimensionOrder: ["dim_form", "dim_condition", "dim_grading_company", "dim_grade"],
        }),
      }),
    );
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.blueprint-${catalogSeedIds.blueprints.onePieceCardPrint}`,
        command: expect.objectContaining({
          type: "SetBlueprintFields",
          fieldRules: expect.arrayContaining([
            { fieldId: "fld_card-number", required: true },
            { fieldId: "fld_card-name", required: true },
            { fieldId: "fld_set", required: true },
            { fieldId: "fld_card-variant", required: false },
            { fieldId: "fld_card-type", required: false },
          ]),
        }),
      }),
    );
    expect(
      commands.some(
        ({ streamId, command }) =>
          streamId === `catalog.blueprint-${catalogSeedIds.blueprints.onePieceSealedProduct}` &&
          command.type === "SetBlueprintProductResolutionRules",
      ),
    ).toBe(false);
  });

  it("seeds Lorcana card and sealed blueprints without schema changes", async () => {
    const { commands, services, dims, fields } = seedFixture();
    const ids = await seedLorcanaBlueprints(services, keyBackedIds("cmp") as ComponentIds, dims, fields);

    expect(ids["lorcana-card-print"]).toBe(catalogSeedIds.blueprints.lorcanaCardPrint);
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.blueprint-${catalogSeedIds.blueprints.lorcanaCardPrint}`,
        command: expect.objectContaining({
          type: "SetBlueprintProductResolutionRules",
          canonicalDimensionOrder: ["dim_form", "dim_condition", "dim_grading_company", "dim_grade"],
        }),
      }),
    );
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.blueprint-${catalogSeedIds.blueprints.lorcanaCardPrint}`,
        command: expect.objectContaining({
          type: "SetBlueprintFields",
          fieldRules: expect.arrayContaining([
            { fieldId: "fld_card-number", required: true },
            { fieldId: "fld_card-name", required: true },
            { fieldId: "fld_set", required: true },
            { fieldId: "fld_card-variant", required: false },
            { fieldId: "fld_ink-color", required: false },
            { fieldId: "fld_card-type", required: false },
            { fieldId: "fld_card-classifications", required: false },
            { fieldId: "fld_card-properties", required: false },
            { fieldId: "fld_card-illustrator", required: false },
          ]),
        }),
      }),
    );
    expect(commands).toContainEqual(
      expect.objectContaining({
        streamId: `catalog.blueprint-${catalogSeedIds.blueprints.lorcanaSealedProduct}`,
        command: expect.objectContaining({
          type: "SetBlueprintFields",
          fieldRules: expect.arrayContaining([
            { fieldId: "fld_set", required: true },
            { fieldId: "fld_sealed-product-form", required: true },
            { fieldId: "fld_pack-count", required: false },
          ]),
        }),
      }),
    );
    expect(
      commands.some(
        ({ streamId, command }) =>
          streamId === `catalog.blueprint-${catalogSeedIds.blueprints.lorcanaSealedProduct}` &&
          command.type === "SetBlueprintProductResolutionRules",
      ),
    ).toBe(false);
  });

  it("seeds the Yu-Gi-Oh! card print and sealed blueprints the provider profiles map to", async () => {
    const { commands, services, dims, fields } = seedFixture();
    const ids = await seedYugiohBlueprints(services, keyBackedIds("cmp") as ComponentIds, dims, fields);

    expect(ids).toEqual({
      "yugioh-card-print": catalogSeedIds.blueprints.yugiohCardPrint,
      "yugioh-sealed-product": catalogSeedIds.blueprints.yugiohSealedProduct,
    });
    const streamCommands = (blueprintId: string) =>
      commands.filter(({ streamId }) => streamId === `catalog.blueprint-${blueprintId}`).map(({ command }) => command);
    const card = streamCommands(catalogSeedIds.blueprints.yugiohCardPrint);
    expect(card[0]).toMatchObject({ type: "CreateBlueprint", key: "yugioh-card-print" });
    expect(card).toContainEqual({
      type: "SetBlueprintFields",
      fieldRules: [
        { fieldId: "fld_card-number", required: true },
        { fieldId: "fld_card-name", required: true },
        { fieldId: "fld_set", required: true },
        { fieldId: "fld_rarity", required: false },
        { fieldId: "fld_card-type", required: false },
        { fieldId: "fld_release-year", required: false },
      ],
    });
    expect(card).toContainEqual({
      type: "SetBlueprintProductResolutionRules",
      canonicalDimensionOrder: ["dim_form", "dim_condition", "dim_grading_company", "dim_grade"],
    });
    expect(card.at(-1)).toEqual({ type: "PublishBlueprint" });

    const sealed = streamCommands(catalogSeedIds.blueprints.yugiohSealedProduct);
    expect(sealed[0]).toMatchObject({ type: "CreateBlueprint", key: "yugioh-sealed-product" });
    expect(sealed).toContainEqual({
      type: "SetBlueprintFields",
      fieldRules: [
        { fieldId: "fld_set", required: true },
        { fieldId: "fld_sealed-product-form", required: true },
        { fieldId: "fld_pack-count", required: false },
        { fieldId: "fld_release-year", required: false },
      ],
    });
    expect(sealed.some(({ type }) => type === "SetBlueprintProductResolutionRules")).toBe(false);
    expect(sealed.at(-1)).toEqual({ type: "PublishBlueprint" });
  });

  it("only relaxes the pack count on sealed blueprints an environment already published, and only once", async () => {
    const { commands, services, dims, fields } = seedFixture();
    const components = await seedComponents(services, dims, fields);
    await seedBlueprints(services, components, dims, fields);

    const required = { fieldId: "fld_pack-count" as never, required: true };
    const stored = new Map<string, BlueprintEvent[]>();
    const append = (streamId: string, command: BlueprintCommand) => {
      const events = stored.get(streamId) ?? [];
      const state = events.reduce(evolveBlueprint, initialBlueprintState);
      stored.set(streamId, [...events, ...decideBlueprint(state, command)]);
    };
    const sealed = [
      catalogSeedIds.blueprints.pokemonSealedProduct,
      catalogSeedIds.blueprints.magicSealedProduct,
      catalogSeedIds.blueprints.onePieceSealedProduct,
    ].map((id) => `catalog.blueprint-${id}`);
    for (const { streamId, command } of commands.filter(({ streamId }) => streamId.startsWith("catalog.blueprint-"))) {
      append(
        streamId,
        command.type === "SetBlueprintFields" && sealed.includes(streamId)
          ? {
              ...command,
              fieldRules: command.fieldRules.map((rule) => (rule.fieldId === required.fieldId ? required : rule)),
            }
          : (command as BlueprintCommand),
      );
    }

    const reseed = async () => {
      const sent: Array<{ streamId: string; command: BlueprintCommand }> = [];
      const existing = {
        db: {
          query: async (_sql: string, [streamId]: [string]) => ({
            rows: (stored.get(streamId) ?? []).map(({ type, data }, index) => ({
              stream_id: streamId,
              stream_version: index + 1,
              event_type: type,
              payload: data,
            })),
          }),
        },
        blueprints: {
          commandHandler: async ({ streamId, command }: (typeof sent)[number]) => {
            sent.push({ streamId, command });
            append(streamId, command);
          },
        },
      };
      await seedBlueprints(existing as unknown as CatalogServices, components, dims, fields);
      return sent;
    };

    const first = await reseed();
    expect(first.map(({ streamId, command }) => [streamId, command.type])).toEqual(
      sealed.map((streamId) => [streamId, "SetBlueprintFields"]),
    );
    for (const { command } of first) {
      expect(command).toMatchObject({
        fieldRules: expect.arrayContaining([{ fieldId: "fld_pack-count", required: false }]),
      });
    }
    expect(await reseed()).toEqual([]);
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
