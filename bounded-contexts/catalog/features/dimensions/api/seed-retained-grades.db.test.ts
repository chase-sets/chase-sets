import { bootstrapContextDatabase, drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { companiesAwarding, gradesAwardedBy } from "@chase-sets/catalog-seed/ids";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { localizedTextMapFromEnglish } from "@chase-sets/localization";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DimensionId, OptionId } from "../../../ids";
import { module as catalogModule } from "../../../index";
import { createCatalogServices, type CatalogServices } from "../../../support/authoring-support/services";
import { seedContext } from "../../../support/seed-support/context";
import { enumerateProducts } from "../../product-measures/api/runtime";
import { optionApplicabilitySql } from "../../product-measures/read-model/queries";
import type { DimensionCommand } from "../domain/domain";
import { cardDimensionRules, seedDimensions } from "./seed";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for the retained grades database tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const { gradingCompany, grade } = catalogSeedIds.dimensions;
const companyStream = `catalog.dimension-${gradingCompany.dimensionId}`;
const gradeStream = `catalog.dimension-${grade.dimensionId}`;
const firstCompanies = companiesAwarding(grade.optionIds.pristine10);
const firstGrades = [...gradesAwardedBy(gradingCompany.optionIds.psa)!];
const firstLimit = [{ dimensionId: gradingCompany.dimensionId, optionIds: [...firstCompanies].sort() }];

type OptionRow = { option_id: string; code: string; label: string; status: string; applies_when: unknown };

describeDb("grading companies and grades of an environment that has its Dimensions", () => {
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  let log: string[];

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["catalog"], "catalog_retained_grades");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pool = createMultiContextTestPools(urls).catalog;
  });

  beforeEach(async () => {
    log = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void log.push(String(line)));
    await resetMultiContextTestSchemas({ catalog: pool });
    await bootstrapContextDatabase(catalogModule, pool);
    services = createCatalogServices(pool);
    await storeAsAnEarlierReleaseDid();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await closeMultiContextTestPools({ catalog: pool });
  });

  const send = (streamId: string, command: DimensionCommand) =>
    services.dimensions.commandHandler({ streamId, command, context: seedContext });
  const drain = () => drainLocalProjectionHandlerSets("catalog", pool, services.projectors);
  const eventCount = async () =>
    Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM event_store_events")).rows[0]!.n);

  /** What the seed stored before this release: no Option that came later, and no grade limited to companies. */
  async function storeAsAnEarlierReleaseDid() {
    const first: readonly string[] = [...firstCompanies, ...firstGrades];
    const { commandHandler } = services.dimensions;
    const earlier = (async (input: Parameters<typeof commandHandler>[0]) => {
      const { command, streamId } = input;
      if (command.type !== "AddOption" || (streamId !== companyStream && streamId !== gradeStream)) {
        return commandHandler(input);
      }
      if (!first.includes(command.optionId)) return undefined;
      return commandHandler({ ...input, command: { ...command, appliesWhen: [] } });
    }) as typeof commandHandler;
    await seedDimensions({ ...services, dimensions: { ...services.dimensions, commandHandler: earlier } });
  }

  async function options(dimensionId: string): Promise<OptionRow[]> {
    await drain();
    const rows = await pool.query<OptionRow>(
      `SELECT option_id, code, label, status, applies_when FROM catalog_dimension_options
       WHERE dimension_id = $1 ORDER BY display_order`,
      [dimensionId],
    );
    return rows.rows;
  }

  const limits = async () =>
    new Map((await options(grade.dimensionId)).map(({ option_id, applies_when }) => [option_id, applies_when]));

  /** The products of a card whose published Blueprint still lists the first forms, companies and grades. */
  async function productsOfACard(): Promise<string[]> {
    await drain();
    const { form, condition } = catalogSeedIds.dimensions;
    const ids = (dimension: { dimensionId: string; optionIds: object }, listed?: readonly string[]) => ({
      dimensionId: dimension.dimensionId as DimensionId,
      optionIds: dimension.optionIds as unknown as Record<string, OptionId>,
      orderedOptionIds: (listed ?? Object.values(dimension.optionIds)) as OptionId[],
    });
    const rules = cardDimensionRules({
      form: ids(form, [form.optionIds.raw, form.optionIds.graded]),
      condition: ids(condition),
      "grading-company": ids(gradingCompany, firstCompanies),
      grade: ids(grade, firstGrades),
    });
    const read = await pool.query<{ option_applicability: unknown[] }>(
      `SELECT ${optionApplicabilitySql} FROM (SELECT $1::jsonb AS dimension_rules) AS blueprint`,
      [JSON.stringify(rules)],
    );
    const products = enumerateProducts({
      catalog_item_id: "itm_card",
      blueprint_id: "bpr_card",
      category_ids: [],
      field_values: [],
      dimension_rules: rules,
      canonical_dimension_order: rules.map(({ dimensionId }) => dimensionId),
      option_applicability: read.rows[0]!.option_applicability,
    } as unknown as Parameters<typeof enumerateProducts>[0]);
    return products.map(({ productId }) => productId);
  }

  it("adds the new companies and grades once, limits the first grades, and keeps every product", async () => {
    const before = await productsOfACard();
    expect(before).toHaveLength(85);
    expect((await options(gradingCompany.dimensionId)).map(({ option_id }) => option_id)).toEqual([...firstCompanies]);

    await seedDimensions(services);

    expect((await options(gradingCompany.dimensionId)).map(({ code }) => code)).toEqual([
      "psa",
      "bgs",
      "cgc",
      "sgc",
      "ace",
      "tag",
      "rcg",
      "bccg",
      "ags",
      "fcg",
    ]);
    const grades = await options(grade.dimensionId);
    expect(grades.map(({ option_id }) => option_id)).toEqual(Object.values(grade.optionIds));
    for (const { option_id, applies_when } of grades) {
      expect(applies_when, option_id).toEqual([
        { dimensionId: gradingCompany.dimensionId, optionIds: [...companiesAwarding(option_id)].sort() },
      ]);
    }
    expect(await productsOfACard()).toEqual(before);

    const stored = await eventCount();
    await seedDimensions(services);
    expect(await eventCount()).toBe(stored);
  });

  it("keeps a grade that an operator changed, and says so", async () => {
    await send(gradeStream, {
      type: "ReviseOption",
      optionId: grade.optionIds.mint9 as OptionId,
      code: "mint-9",
      label: localizedTextMapFromEnglish("Mint Nine"),
      numericValue: 9,
    });
    await send(gradeStream, { type: "DeprecateOption", optionId: grade.optionIds.poor1 as OptionId });

    await seedDimensions(services);

    const limited = await limits();
    expect(limited.get(grade.optionIds.mint9)).toEqual([]);
    expect(limited.get(grade.optionIds.poor1)).toEqual([]);
    expect(limited.get(grade.optionIds.gemMint10)).toEqual(firstLimit);
    expect((await options(grade.dimensionId)).find(({ code }) => code === "mint-9")?.label).toBe("Mint Nine");
    expect(log.filter((line) => line.includes("stays open"))).toEqual([
      expect.stringContaining('"mint-9"'),
      expect.stringContaining('"poor-1"'),
    ]);
  });

  it("does not limit a grade again once an operator opened it to every company", async () => {
    await seedDimensions(services);
    await send(gradeStream, {
      type: "ReviseOption",
      optionId: grade.optionIds.mint9 as OptionId,
      code: "mint-9",
      label: localizedTextMapFromEnglish("Mint 9"),
      numericValue: 9,
      appliesWhen: [],
    });

    await seedDimensions(services);

    expect((await limits()).get(grade.optionIds.mint9)).toEqual([]);
  });

  it("leaves the first grades open where an operator added another company", async () => {
    await send(companyStream, {
      type: "AddOption",
      optionId: "chc_another" as OptionId,
      code: "another",
      label: localizedTextMapFromEnglish("Another"),
    });

    await seedDimensions(services);

    const limited = await limits();
    expect(limited.size).toBe(Object.keys(grade.optionIds).length);
    for (const id of firstGrades) expect(limited.get(id), id).toEqual([]);
    expect(log).toContainEqual(expect.stringContaining('"another" is not one of the seed\'s'));
  });

  it("changes nothing where a new company's code is another Option's already", async () => {
    await send(companyStream, {
      type: "AddOption",
      optionId: "chc_operator_rcg" as OptionId,
      code: "rcg",
      label: localizedTextMapFromEnglish("RCG"),
    });
    const stored = await eventCount();

    await seedDimensions(services);

    expect(await eventCount()).toBe(stored);
    expect(log).toContainEqual(expect.stringContaining('Option "rcg" is missing or another one'));
  });

  it("changes nothing where an operator gave the companies numbers", async () => {
    for (const [index, { option_id, code, label }] of (await options(gradingCompany.dimensionId)).entries()) {
      await send(companyStream, {
        type: "ReviseOption",
        optionId: option_id as OptionId,
        code,
        label: localizedTextMapFromEnglish(label),
        numericValue: index,
      });
    }
    await send(companyStream, {
      type: "ReviseDimension",
      key: "grading-company",
      name: localizedTextMapFromEnglish("Grading Company"),
      valueKind: "numeric",
    });
    const stored = await eventCount();

    await seedDimensions(services);

    expect(await eventCount()).toBe(stored);
    expect(log).toContainEqual(expect.stringContaining("it is active and numeric"));
  });

  it("finishes what a run that stopped had begun, and two at once store nothing twice", async () => {
    await send(companyStream, {
      type: "AddOption",
      optionId: gradingCompany.optionIds.rcg as OptionId,
      code: "rcg",
      label: localizedTextMapFromEnglish("RCG"),
    });

    const runs = await Promise.allSettled([seedDimensions(services), seedDimensions(createCatalogServices(pool))]);
    for (const run of runs) {
      if (run.status === "rejected") expect(String(run.reason)).toMatch(/stream version|already exists/);
    }
    // One that lost starts over, as the bootstrap Job does.
    await seedDimensions(services);

    const added = await pool.query<{ id: string; n: number }>(
      `SELECT payload ->> 'optionId' AS id, count(*)::int AS n FROM event_store_events
       WHERE stream_id = ANY($1) AND event_type <> 'catalog.dimension.activated' AND payload ? 'optionId'
         AND (event_type = 'catalog.dimension.option-revised' OR NOT payload ->> 'optionId' = ANY($2))
       GROUP BY 1`,
      [
        [companyStream, gradeStream],
        [...firstCompanies, ...firstGrades],
      ],
    );
    expect(added.rows).toHaveLength(4 + 21 + 13);
    expect(added.rows.filter(({ n }) => n !== 1)).toEqual([]);
  });
});
