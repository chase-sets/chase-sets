import { coerceLocalizedTextMap, localizedTextMapFromEnglish } from "@chase-sets/localization";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { companiesAwarding, gradesAwardedBy } from "@chase-sets/catalog-seed/ids";
import type { CatalogServices } from "../../../support/authoring-support/services";
import type { OptionId, DimensionId } from "../../../ids";
import { seedContext, sendSeedCommand } from "../../../support/seed-support/context";
import { loadSeedAggregateState } from "../../../support/seed-support/aggregate-state";
import {
  decideDimension,
  evolveDimension,
  initialDimensionState,
  type DimensionCommand,
  type DimensionEvent,
  type DimensionOptionMatching,
  type DimensionState,
} from "../domain/domain";

type DimensionOptionDef = {
  optionId: OptionId;
  code: string;
  label: string;
  numericValue?: number;
  guideline?: Readonly<{
    summary: string;
    typicalCharacteristics?: readonly string[];
    possibleIssues?: readonly string[];
    verificationRequirements?: readonly string[];
  }>;
};

type DimensionDef = {
  key: string;
  dimensionId: DimensionId;
  name: string;
  description: string;
  valueKind: "unordered" | "ordered" | "numeric";
  optionMatching: DimensionOptionMatching;
  options: DimensionOptionDef[];
};

type DimensionSeedRun = Readonly<{
  states: Map<string, DimensionState>;
  /** Streams whose events already record an option matching choice; reconciliation leaves those alone. */
  optionMatchingRecorded: Set<string>;
  /** The version of each stream as this run read it, with what the run wrote since. */
  readVersions: Map<string, number>;
  /** Options that were ever limited to certain others. Lifting that since was somebody's choice. */
  everLimited: Set<string>;
}>;

const dimensionDefs: DimensionDef[] = [
  {
    key: "form",
    dimensionId: catalogSeedIds.dimensions.form.dimensionId as DimensionId,
    name: "Form",
    description: "How the card is offered as a sellable Product",
    valueKind: "unordered",
    optionMatching: "exact",
    options: [
      {
        optionId: catalogSeedIds.dimensions.form.optionIds.raw as OptionId,
        code: "raw",
        label: "Raw",
      },
      {
        optionId: catalogSeedIds.dimensions.form.optionIds.graded as OptionId,
        code: "graded",
        label: "Graded",
      },
    ],
  },
  {
    key: "condition",
    dimensionId: catalogSeedIds.dimensions.condition.dimensionId as DimensionId,
    name: "Condition",
    description: "Conditioning guideline for a raw, ungraded card",
    valueKind: "ordered",
    optionMatching: "or-better",
    options: [
      {
        optionId: catalogSeedIds.dimensions.condition.optionIds.pristine as OptionId,
        code: "pristine",
        label: "Pristine",
        numericValue: 7,
        guideline: {
          summary:
            "No visible flaws to the naked eye under normal inspection. Card remains flawless when tilted under strong light. No noticeable centering issues.",
          typicalCharacteristics: [
            "Perfect corners and edges",
            "No scratches, dents, or whitening",
            "Centering within roughly 55/45 or better",
          ],
          verificationRequirements: [
            "Front straight on photo required",
            "Back straight on photo required",
            "Front under light photo required",
            "Back under light photo required",
          ],
        },
      },
      {
        optionId: catalogSeedIds.dimensions.condition.optionIds.mint as OptionId,
        code: "mint",
        label: "Mint",
        numericValue: 6,
        guideline: {
          summary:
            "Card appears flawless under normal viewing conditions. Extremely minor imperfections may exist but require deliberate angled lighting to detect.",
          possibleIssues: [
            "One faint hairline surface scratch under tilted light",
            "Tiny corner speck or edge nick",
            "Slight centering imperfection 60/40 or better",
          ],
          verificationRequirements: ["Front straight on photo required", "Back straight on photo required"],
        },
      },
      {
        optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint as OptionId,
        code: "near-mint",
        label: "Near Mint",
        numericValue: 5,
        guideline: {
          summary:
            "Card appears clean and well preserved at first glance. Minor imperfections may be visible on close inspection.",
          possibleIssues: [
            "Small corner whitening",
            "Minor edge wear",
            "Light surface scratches or print lines",
            "Slight centering imbalance 70/30 or better",
            "Often equivalent to pack-fresh condition.",
          ],
        },
      },
      {
        optionId: catalogSeedIds.dimensions.condition.optionIds.excellent as OptionId,
        code: "excellent",
        label: "Excellent",
        numericValue: 4,
        guideline: {
          summary: "Noticeable wear but the card still presents well overall.",
          possibleIssues: [
            "Multiple small edge chips",
            "Moderate corner wear",
            "Surface scratching visible under normal light",
            "Minor surface scuffing",
            "Card still looks good in a binder or display.",
          ],
        },
      },
      {
        optionId: catalogSeedIds.dimensions.condition.optionIds.good as OptionId,
        code: "good",
        label: "Good",
        numericValue: 3,
        guideline: {
          summary:
            "Clear wear is visible across multiple areas of the card but the card remains visually complete and structurally intact.",
          possibleIssues: [
            "Heavier corner rounding",
            "Edge wear across multiple sides",
            "Surface scratches or scuffing",
            "Minor indentations or pressure marks",
            "Still fully intact and collectible.",
          ],
        },
      },
      {
        optionId: catalogSeedIds.dimensions.condition.optionIds.poor as OptionId,
        code: "poor",
        label: "Poor",
        numericValue: 2,
        guideline: {
          summary: "Significant visible wear across much of the card, though the card remains structurally intact.",
          possibleIssues: [
            "Heavy corner rounding",
            "Major edge wear",
            "Surface scuffs or scratches across large areas",
            "Multiple dents or impressions",
            "Card remains identifiable and collectible but clearly worn.",
          ],
        },
      },
      {
        optionId: catalogSeedIds.dimensions.condition.optionIds.damaged as OptionId,
        code: "damaged",
        label: "Damaged",
        numericValue: 1,
        guideline: {
          summary: "Card has structural damage but remains identifiable and authentic.",
          possibleIssues: ["Creases or folds", "Tears", "Water damage or staining", "Peeling layers or severe dents"],
          verificationRequirements: ["Front straight on photo required", "Back straight on photo required"],
        },
      },
    ],
  },
  {
    key: "grading-company",
    dimensionId: catalogSeedIds.dimensions.gradingCompany.dimensionId as DimensionId,
    name: "Grading Company",
    description: "Professional grading service that authenticated and graded the card",
    valueKind: "unordered",
    optionMatching: "exact",
    options: [
      {
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.psa as OptionId,
        code: "psa",
        label: "PSA",
      },
      {
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.bgs as OptionId,
        code: "bgs",
        label: "BGS",
      },
      {
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.cgc as OptionId,
        code: "cgc",
        label: "CGC",
      },
      {
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.sgc as OptionId,
        code: "sgc",
        label: "SGC",
      },
      {
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.ace as OptionId,
        code: "ace",
        label: "ACE",
      },
      {
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.tag as OptionId,
        code: "tag",
        label: "TAG",
      },
      {
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.rcg as OptionId,
        code: "rcg",
        label: "RCG",
      },
      {
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.bccg as OptionId,
        code: "bccg",
        label: "BCCG",
      },
      {
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.ags as OptionId,
        code: "ags",
        label: "AGS",
      },
      {
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.fcg as OptionId,
        code: "fcg",
        label: "FCG",
      },
    ],
  },
  {
    key: "grade",
    dimensionId: catalogSeedIds.dimensions.grade.dimensionId as DimensionId,
    name: "Grade",
    description: "Numeric grade assigned by a professional grading company",
    valueKind: "numeric",
    optionMatching: "or-better",
    options: [
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.pristine10 as OptionId,
        code: "pristine-10",
        label: "Pristine 10",
        numericValue: 10.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.gemMint10 as OptionId,
        code: "gem-mint-10",
        label: "Gem Mint 10",
        numericValue: 10,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.mint95 as OptionId,
        code: "mint-9.5",
        label: "Mint 9.5",
        numericValue: 9.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.mint9 as OptionId,
        code: "mint-9",
        label: "Mint 9",
        numericValue: 9,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.nmMt85 as OptionId,
        code: "nm-mt-8.5",
        label: "NM-MT 8.5",
        numericValue: 8.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.nmMt8 as OptionId,
        code: "nm-mt-8",
        label: "NM-MT 8",
        numericValue: 8,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.nm7 as OptionId,
        code: "nm-7",
        label: "NM 7",
        numericValue: 7,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.ex6 as OptionId,
        code: "ex-6",
        label: "EX 6",
        numericValue: 6,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.ex5 as OptionId,
        code: "ex-5",
        label: "EX 5",
        numericValue: 5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.vg4 as OptionId,
        code: "vg-4",
        label: "VG 4",
        numericValue: 4,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.good3 as OptionId,
        code: "good-3",
        label: "Good 3",
        numericValue: 3,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.good2 as OptionId,
        code: "good-2",
        label: "Good 2",
        numericValue: 2,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.poor1 as OptionId,
        code: "poor-1",
        label: "Poor 1",
        numericValue: 1,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.crownJewel10 as OptionId,
        code: "crown-jewel-10",
        label: "Crown Jewel 10",
        numericValue: 10.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.legendary10 as OptionId,
        code: "legendary-10",
        label: "Legendary 10",
        numericValue: 10.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number10 as OptionId,
        code: "10",
        label: "10",
        numericValue: 10,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number95 as OptionId,
        code: "9.5",
        label: "9.5",
        numericValue: 9.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number9 as OptionId,
        code: "9",
        label: "9",
        numericValue: 9,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number85 as OptionId,
        code: "8.5",
        label: "8.5",
        numericValue: 8.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number8 as OptionId,
        code: "8",
        label: "8",
        numericValue: 8,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number75 as OptionId,
        code: "7.5",
        label: "7.5",
        numericValue: 7.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number7 as OptionId,
        code: "7",
        label: "7",
        numericValue: 7,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number65 as OptionId,
        code: "6.5",
        label: "6.5",
        numericValue: 6.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number6 as OptionId,
        code: "6",
        label: "6",
        numericValue: 6,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number55 as OptionId,
        code: "5.5",
        label: "5.5",
        numericValue: 5.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number5 as OptionId,
        code: "5",
        label: "5",
        numericValue: 5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number45 as OptionId,
        code: "4.5",
        label: "4.5",
        numericValue: 4.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number4 as OptionId,
        code: "4",
        label: "4",
        numericValue: 4,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number35 as OptionId,
        code: "3.5",
        label: "3.5",
        numericValue: 3.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number3 as OptionId,
        code: "3",
        label: "3",
        numericValue: 3,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number25 as OptionId,
        code: "2.5",
        label: "2.5",
        numericValue: 2.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number2 as OptionId,
        code: "2",
        label: "2",
        numericValue: 2,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number15 as OptionId,
        code: "1.5",
        label: "1.5",
        numericValue: 1.5,
      },
      {
        optionId: catalogSeedIds.dimensions.grade.optionIds.number1 as OptionId,
        code: "1",
        label: "1",
        numericValue: 1,
      },
    ],
  },
];

export type DimensionIds = Record<
  string,
  { dimensionId: DimensionId; optionIds: Record<string, OptionId>; orderedOptionIds: OptionId[] }
>;

/** A grade can be chosen only beside a company that awards it. */
const awardedBy = (gradeId: OptionId) => [
  {
    dimensionId: catalogSeedIds.dimensions.gradingCompany.dimensionId as DimensionId,
    optionIds: companiesAwarding(gradeId) as OptionId[],
  },
];

// The order also determines the canonical identity of a card variant.
export function cardDimensionRules(dimensions: DimensionIds) {
  const { form } = dimensions;
  const when = (dimension: DimensionIds[string], option: "raw" | "graded") => ({
    dimensionId: dimension.dimensionId,
    required: true,
    allowedOptionIds: dimension.orderedOptionIds,
    appliesWhen: [{ dimensionId: form.dimensionId, optionIds: [form.optionIds[option]] }],
  });

  return [
    { dimensionId: form.dimensionId, required: true, allowedOptionIds: form.orderedOptionIds },
    when(dimensions.condition, "raw"),
    when(dimensions["grading-company"], "graded"),
    when(dimensions.grade, "graded"),
  ];
}

export const dimensionSeedRequirements = dimensionDefs.map((def) => ({
  aggregateName: "Dimension",
  id: def.dimensionId,
  key: def.key,
  streamId: `catalog.dimension-${def.dimensionId}`,
})) as readonly Readonly<{ aggregateName: "Dimension"; id: DimensionId; key: string; streamId: string }>[];

export async function seedDimensions(services: CatalogServices): Promise<DimensionIds> {
  console.log("Seeding dimensions...");
  const result: DimensionIds = {};
  const run: DimensionSeedRun = {
    states: new Map(),
    optionMatchingRecorded: new Set(),
    readVersions: new Map(),
    everLimited: new Set(),
  };

  for (const def of dimensionDefs) {
    const streamId = `catalog.dimension-${def.dimensionId}`;
    const optionIds: Record<string, OptionId> = {};
    const orderedOptionIds: OptionId[] = [];

    await sendDimensionSeedCommand(services, run, streamId, {
      type: "CreateDimension",
      dimensionId: def.dimensionId,
      key: def.key,
      name: localizedTextMapFromEnglish(def.name),
      description: localizedTextMapFromEnglish(def.description),
      valueKind: def.valueKind,
      optionMatching: def.optionMatching,
    });
    await reconcileDimensionOptionMatching(services, run, streamId, def);

    for (const option of def.options) {
      optionIds[option.code] = option.optionId;
      orderedOptionIds.push(option.optionId);

      await sendDimensionSeedCommand(services, run, streamId, addOptionCommand(def, option));
    }

    await sendDimensionSeedCommand(services, run, streamId, {
      type: "ActivateDimension",
    });

    result[def.key] = { dimensionId: def.dimensionId, optionIds, orderedOptionIds };
    console.log(`  Dimension "${def.name}" created with ${def.options.length} options`);
  }
  await extendRetainedGrades(services, run);

  return result;
}

/**
 * The seed gives Options only to a Dimension it makes, so an environment from before RCG, BCCG, AGS and FCG has neither
 * these companies nor their grades. Add them once, and limit each of the first grades to the first six companies, which
 * alone use its words. Cards keep the Products they have: a Blueprint allows the new Options only when an operator adds
 * them to its rules. Whatever somebody changed stays as it is, and the log says so.
 */
async function extendRetainedGrades(services: CatalogServices, run: DimensionSeedRun): Promise<void> {
  const companies = retainedDimension(run, "grading-company");
  const grades = retainedDimension(run, "grade");
  const { psa } = catalogSeedIds.dimensions.gradingCompany.optionIds;
  const firstGrades = gradesAwardedBy(psa) ?? new Set<string>();
  const firstCompanies = new Set<string>([...firstGrades].flatMap((grade) => companiesAwarding(grade)));

  for (const [{ def, state }, first] of [
    [companies, firstCompanies],
    [grades, firstGrades],
  ] as const) {
    const differs = def.options.find((option) => {
      const byId = state.options.find(({ id }) => id === option.optionId);
      const byCode = state.options.find(({ code }) => code === option.code);
      return byId !== byCode || (byId === undefined && first.has(option.optionId));
    });
    if (state.status !== "active" || state.valueKind !== def.valueKind || differs) {
      const because = differs
        ? `its Option "${differs.code}" is missing or another one`
        : `it is ${state.status} and ${state.valueKind}`;
      console.log(`  Grading companies and grades stay as they are: in "${def.name}", ${because}`);
      return;
    }
  }

  for (const { def, state, streamId } of [companies, grades]) {
    const missing = def.options.filter((option) => !state.options.some(({ id }) => id === option.optionId));
    for (const option of missing) {
      await sendRetainedDimensionCommand(services, run, streamId, addOptionCommand(def, option));
    }
    if (missing.length > 0) console.log(`  Dimension "${def.name}" received ${missing.length} Options`);
  }

  const unlimited = grades.state.options.filter(
    (option) => firstGrades.has(option.id) && option.appliesWhen.length === 0,
  );
  const otherCompany = companies.state.options.find(({ id }) => gradesAwardedBy(id) === null);
  if (otherCompany && unlimited.length > 0) {
    console.log(`  The first grades stay open to every company: "${otherCompany.code}" is not one of the seed's`);
    return;
  }
  for (const { id, code, label, numericValue, status } of unlimited) {
    const seeded = grades.def.options.find((option) => option.optionId === id);
    const isAsSeeded =
      seeded !== undefined &&
      isEnglishText(label, seeded.label) &&
      numericValue === (seeded.numericValue ?? null) &&
      status === "active" &&
      !run.everLimited.has(id);
    if (!isAsSeeded) {
      console.log(`  Grade "${code}" stays open to every company: it was changed since it was seeded`);
      continue;
    }
    await sendRetainedDimensionCommand(services, run, grades.streamId, {
      type: "ReviseOption",
      optionId: id,
      code,
      label: localizedTextMapFromEnglish(seeded.label),
      numericValue,
      appliesWhen: awardedBy(id),
    });
    console.log(`  Grade "${code}" limited to the companies that award it`);
  }
}

function retainedDimension(run: DimensionSeedRun, key: string) {
  const def = dimensionDefs.find((candidate) => candidate.key === key);
  const streamId = `catalog.dimension-${def?.dimensionId}`;
  const state = run.states.get(streamId);
  if (!def || !state) throw new Error(`Catalog integration bootstrap has not read Dimension '${key}'.`);
  return { def, streamId, state };
}

function isEnglishText(text: Parameters<typeof coerceLocalizedTextMap>[0], english: string): boolean {
  const values = Object.entries(coerceLocalizedTextMap(text).values);
  return values.length === 1 && values[0]![0] === "en" && values[0]![1] === english;
}

function addOptionCommand(def: DimensionDef, option: DimensionOptionDef): DimensionCommand {
  return {
    type: "AddOption",
    optionId: option.optionId,
    code: option.code,
    label: localizedTextMapFromEnglish(option.label),
    numericValue: option.numericValue ?? null,
    ...(def.key === "grade" ? { appliesWhen: awardedBy(option.optionId) } : {}),
  };
}

/** Fails when somebody else wrote to the Dimension since this run read it. The next run starts from what is there. */
async function sendRetainedDimensionCommand(
  services: CatalogServices,
  run: DimensionSeedRun,
  streamId: string,
  command: DimensionCommand,
): Promise<void> {
  const expectedVersion = run.readVersions.get(streamId) ?? 0;
  await services.dimensions.commandHandler({ streamId, command, context: seedContext, expectedVersion });
  recordDimensionCommand(run, streamId, command);
}

function recordDimensionCommand(run: DimensionSeedRun, streamId: string, command: DimensionCommand): void {
  const state = run.states.get(streamId) ?? initialDimensionState;
  const events = decideDimension(state, command);
  run.states.set(streamId, events.reduce(evolveDimension, state));
  run.readVersions.set(streamId, (run.readVersions.get(streamId) ?? 0) + events.length);
}

/**
 * A Dimension seeded before option matching existed records no choice, so it folds to `exact`.
 * Give it the seeded choice once, keeping every other value it holds. A stream that already
 * records a choice is an operator's or an earlier reconciliation's and is left alone.
 */
async function reconcileDimensionOptionMatching(
  services: CatalogServices,
  run: DimensionSeedRun,
  streamId: string,
  def: DimensionDef,
): Promise<void> {
  const state = run.states.get(streamId);
  const readVersion = run.readVersions.get(streamId);
  if (!state || state.key === null || state.name === null || state.optionMatching === def.optionMatching) {
    return;
  }
  const keptBecause = run.optionMatchingRecorded.has(streamId)
    ? "its stream already records a choice"
    : state.valueKind === "unordered"
      ? "it is unordered"
      : null;
  if (keptBecause !== null || readVersion === undefined) {
    console.log(`  Dimension "${def.name}" keeps ${state.optionMatching} option matching: ${keptBecause}`);
    return;
  }

  // A stream may hold the name or description as a plain string. The projection coerces it; the revision would reject it.
  const command: DimensionCommand = {
    type: "ReviseDimension",
    key: state.key,
    name: coerceLocalizedTextMap(state.name),
    description: coerceLocalizedTextMap(state.description),
    valueKind: state.valueKind,
    optionMatching: def.optionMatching,
  };
  // The revision repeats values read above, so it must not land on top of a revision made since that read.
  await sendRetainedDimensionCommand(services, run, streamId, command);
  run.optionMatchingRecorded.add(streamId);
  console.log(`  Dimension "${def.name}" reconciled to ${def.optionMatching} option matching`);
}

function recordsOptionMatching(event: DimensionEvent): boolean {
  return (
    (event.type === "catalog.dimension.created" || event.type === "catalog.dimension.revised") &&
    event.data.optionMatching !== undefined
  );
}

async function sendDimensionSeedCommand(
  services: CatalogServices,
  run: DimensionSeedRun,
  streamId: string,
  command: DimensionCommand,
): Promise<void> {
  const { states } = run;
  const expectedId =
    command.type === "CreateDimension"
      ? command.dimensionId
      : (dimensionDefs.find((def) => `catalog.dimension-${def.dimensionId}` === streamId)?.dimensionId ??
        (() => {
          throw new Error(`Unknown Catalog integration Dimension stream '${streamId}'.`);
        })());
  const def = dimensionDefs.find((candidate) => candidate.dimensionId === expectedId);
  if (!def) {
    throw new Error(`Unknown Catalog integration Dimension '${expectedId}'.`);
  }
  const persisted = states.has(streamId)
    ? undefined
    : await loadSeedAggregateState({
        db: services.db,
        aggregateName: "Dimension",
        streamId,
        createdEventType: "catalog.dimension.created",
        createdIdField: "dimensionId",
        expectedId: def.dimensionId,
        expectedKey: def.key,
        initialState: initialDimensionState,
        evolve: evolveDimension,
      });
  const state = states.get(streamId) ?? persisted?.state ?? initialDimensionState;
  const kind = persisted?.kind ?? (state.id === null ? "absent" : state.status === "active" ? "active" : "draft");
  states.set(streamId, state);
  if (persisted) {
    // Stream versions are gapless from 1, so the event count is the version this read saw.
    run.readVersions.set(streamId, persisted.events.length);
    if (persisted.events.some(recordsOptionMatching)) {
      run.optionMatchingRecorded.add(streamId);
    }
    for (const { type, data } of persisted.events) {
      if (type !== "catalog.dimension.option-added" && type !== "catalog.dimension.option-revised") continue;
      if ((data.appliesWhen ?? []).length > 0) run.everLimited.add(data.optionId);
    }
  }

  if (kind === "active") {
    return;
  }
  if (command.type === "CreateDimension") {
    if (kind === "draft") {
      return;
    }
  } else if (kind === "absent") {
    throw new Error(`Catalog integration bootstrap Dimension '${def.key}' must be created before '${command.type}'.`);
  }

  if (command.type === "AddOption") {
    const sameId = state.options.find((option) => option.id === command.optionId);
    const sameCode = state.options.find((option) => option.code === command.code);
    if (sameId && sameCode && sameId.id === sameCode.id) {
      return;
    }
    if (sameId || sameCode) {
      const found = sameId ?? sameCode;
      throw new Error(
        `Catalog integration bootstrap Dimension '${def.key}' expected Option id '${command.optionId}' and code '${command.code}', but found id '${found?.id ?? "null"}' and code '${found?.code ?? "null"}'.`,
      );
    }
  }

  await sendSeedCommand(services.dimensions.commandHandler, streamId, command);
  recordDimensionCommand(run, streamId, command);
  if (command.type === "CreateDimension") {
    run.optionMatchingRecorded.add(streamId);
  }
}
