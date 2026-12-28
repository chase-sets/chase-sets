import {
  createCheckpointKey,
  createProjectionDependencyWaitError,
  hasProjectionAppliedEvent,
  localProjectionCheckpointKey,
} from "@chase-sets/bounded-context-runtime";
import { buildProductMeasurePublicationHandlers } from "@chase-sets/event-core-postgres";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { withPgTransaction } from "@chase-sets/event-core-postgres";
import {
  createProjectionHandlerSet,
  createTransientProjectionError,
  resolveProjectionDb,
  type ProjectionHandlerSet,
  type ProjectorHandler,
} from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  productMeasurePublicationCompleted,
  type ProductMeasureSnapshot,
  type ProductPhysicalFlag,
  type ProductMeasureStackBehavior,
  type ProductMeasureConfidence,
} from "@chase-sets/product-measures";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import {
  fieldValuesFromUnknown,
  listProductMeasureProfiles,
  listResolvedProductMeasures,
  optionApplicabilitySql,
} from "../read-model/queries";
import { nextProductMeasureSweep, saveProductMeasureSweep } from "../read-model/sweeps";
import {
  productMeasuresAreCurrent,
  productMeasuresStreamId,
  publishProductMeasures,
  readProductMeasureHistory,
  type StoredMeasureEvent,
} from "./publication";

export const catalogProductMeasureSubscription = {
  projectionName: "catalog-product-measures-projection",
  sourceContextName: "catalog",
  subscriptionVersion: 1,
} as const;
const measurePublicationCheckpointKey = createCheckpointKey(catalogProductMeasureSubscription);

const catalogItemStreamPrefix = "catalog.item-";
const catalogItemProjectionName = "catalog-item-projection";
const catalogItemProjectionCheckpointKey = localProjectionCheckpointKey("catalog", catalogItemProjectionName);

type ProductMeasureProfileInput = Readonly<{
  profileId: string;
  key: string;
  name: string;
  matchBlueprintId?: string | null;
  matchCategoryIds?: readonly string[];
  matchSelectedOptions?: readonly { dimensionId: string; optionId: string }[];
  matchFieldValues?: readonly { fieldId: string; value: string }[];
  precedence?: number;
  unitLengthInches: number;
  unitWidthInches: number;
  unitHeightInches: number;
  unitWeightOunces: number;
  physicalFlags: readonly ProductPhysicalFlag[];
  stackBehavior: ProductMeasureStackBehavior;
  confidence: ProductMeasureConfidence;
}>;

type CatalogProductRow = Readonly<{
  catalog_item_id: string;
  blueprint_id: string | null;
  category_ids: unknown;
  field_values: unknown;
  dimension_rules: unknown;
  canonical_dimension_order: unknown;
  option_applicability: unknown;
}>;

type ApplicabilityClauses = readonly Readonly<{
  dimensionId?: string;
  optionIds?: readonly string[];
}>[];

type OptionApplicability = Readonly<{ dimensionId: string; optionId: string; appliesWhen: ApplicabilityClauses }>;

type ProductSchema = Readonly<{
  canonicalDimensionOrder?: readonly string[];
  dimensions?: readonly Readonly<{
    dimensionId?: string;
    required?: boolean;
    allowedOptions?: readonly Readonly<{ optionId?: string }>[];
    allowedOptionIds?: readonly string[];
    appliesWhen?: ApplicabilityClauses;
  }>[];
  optionApplicability: readonly OptionApplicability[];
}>;

type ProductDimension = NonNullable<ProductSchema["dimensions"]>[number];

export type ProductMeasureServices = Readonly<{
  upsertProfile: (profile: ProductMeasureProfileInput) => Promise<void>;
  resolveCatalogItemMeasures: (catalogItemId: string, context?: EventStoreContext) => Promise<void>;
  sweepProductMeasures: (
    context: EventStoreContext,
    options?: ProductMeasureSweepOptions,
  ) => Promise<ProductMeasureSweepResult>;
  resolveMeasuresForCatalogItemEvent: ProjectorHandler;
  listProductMeasureProfiles: () => ReturnType<typeof listProductMeasureProfiles>;
  listResolvedProductMeasures: (catalogItemId?: string | null) => ReturnType<typeof listResolvedProductMeasures>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createProductMeasureRuntime(deps: CatalogRuntimeDeps): ProductMeasureServices {
  return {
    upsertProfile: (profile) => upsertProfile(deps.db, profile),
    resolveCatalogItemMeasures: (catalogItemId, context) => resolveCatalogItemMeasures(deps, catalogItemId, context),
    sweepProductMeasures: (context, options) => sweepProductMeasures(deps, context, options),
    resolveMeasuresForCatalogItemEvent: (event, context) => resolveMeasuresForCatalogItemEvent(deps, event, context),
    listProductMeasureProfiles: () => listProductMeasureProfiles(deps.db),
    listResolvedProductMeasures: (catalogItemId) => listResolvedProductMeasures(deps.db, catalogItemId),
    projectors: [
      createProjectionHandlerSet({
        projectionName: catalogProductMeasureSubscription.projectionName,
        handlers: {
          ...buildProductMeasurePublicationHandlers(
            deps.db,
            measurePublicationCheckpointKey,
            async (event, context) => {
              const data = event.data as { catalogItemId: string; products: ProductMeasureSnapshot[] };
              await replaceResolvedProductMeasures(
                resolveProjectionDb(context, deps.db),
                data.catalogItemId,
                data.products,
              );
            },
          ),
        },
      }),
    ],
  };
}

/**
 * The status of a profile that matches Field values. Releases before that match existed ignore the values, and
 * would size every sealed product by such a profile's Blueprint; they skip every status but `active`. An older
 * worker reads these rows while a release replaces it and after a rollback.
 */
const activeByFieldStatus = "active-by-field";

async function upsertProfile(db: PgQueryable, profile: ProductMeasureProfileInput) {
  const measure: Omit<ProductMeasureSnapshot, "catalogItemId" | "productId" | "selectedOptions"> = {
    measureVersion: `${profile.key}:v1`,
    unitLengthInches: profile.unitLengthInches,
    unitWidthInches: profile.unitWidthInches,
    unitHeightInches: profile.unitHeightInches,
    unitWeightOunces: profile.unitWeightOunces,
    physicalFlags: [...profile.physicalFlags],
    stackBehavior: profile.stackBehavior,
    source: "profile",
    confidence: profile.confidence,
  };

  await db.query(
    `INSERT INTO catalog_product_measure_profiles (
       profile_id,
       key,
       name,
       status,
       match_blueprint_id,
       match_category_ids,
       match_selected_options,
       measure_snapshot,
       precedence,
       match_field_values,
       updated_at
     ) VALUES ($1, $2, $3, $10, $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (profile_id) DO UPDATE SET
       key = EXCLUDED.key,
       name = EXCLUDED.name,
       status = EXCLUDED.status,
       match_blueprint_id = EXCLUDED.match_blueprint_id,
       match_category_ids = EXCLUDED.match_category_ids,
       match_selected_options = EXCLUDED.match_selected_options,
       measure_snapshot = EXCLUDED.measure_snapshot,
       precedence = EXCLUDED.precedence,
       match_field_values = EXCLUDED.match_field_values,
       updated_at = EXCLUDED.updated_at`,
    [
      profile.profileId,
      profile.key,
      profile.name,
      profile.matchBlueprintId ?? null,
      JSON.stringify(profile.matchCategoryIds ?? []),
      JSON.stringify(profile.matchSelectedOptions ?? []),
      JSON.stringify(measure),
      profile.precedence ?? 100,
      JSON.stringify(profile.matchFieldValues ?? []),
      profile.matchFieldValues?.length ? activeByFieldStatus : "active",
    ],
  );
}

const sweepPageSize = 50;

export type ProductMeasureSweepOptions = Readonly<{
  maxDurationMs?: number;
  sourcesAreCurrent?: () => Promise<boolean>;
}>;

export type ProductMeasureSweepResult = Readonly<{
  checked: number;
  resolved: number;
  failed: number;
  lastError: string | null;
}>;

/**
 * Publishes the measures that a changed Blueprint, a changed profile or a change to when an Option applies gives to
 * items that are already published. No event does that: one Blueprint can cover every single of a game. The worker's `catalog.product-measure-sweep` job
 * runs this in short passes, and the scenario seed runs it to the end. There is no native version of the job.
 *
 * It notices the change by itself and saves its position after every page, so a pass goes on where the last one
 * stopped and costs one read when nothing changed. It reads the items and their newest publications a page at a time;
 * only an item whose newest publication is not current is resolved on its own. An item that fails is counted and does
 * not hold up the others.
 */
async function sweepProductMeasures(
  deps: CatalogRuntimeDeps,
  context: EventStoreContext,
  options: ProductMeasureSweepOptions = {},
): Promise<ProductMeasureSweepResult> {
  const deadline = Date.now() + (options.maxDurationMs ?? Number.POSITIVE_INFINITY);
  const result = { checked: 0, resolved: 0, failed: 0, lastError: null as string | null };
  do {
    if (options.sourcesAreCurrent && !(await options.sourcesAreCurrent())) break;
    const profiles = await listProductMeasureProfiles(deps.db);
    // The reaction waits for a first profile too: without one, every item would lose its measures.
    const sweep = profiles.length > 0 ? await nextProductMeasureSweep(deps.db, profiles) : null;
    if (!sweep) break;
    const page = await deps.db.query<CatalogProductRow>(
      `${catalogProductRowSql}
     WHERE item.blueprint_id = $1 AND item.status = 'active' AND item.catalog_item_id > $2
     ORDER BY item.catalog_item_id ASC
     LIMIT $3`,
      [sweep.blueprintId, sweep.afterItemId, sweepPageSize],
    );
    const publications = await loadNewestPublications(
      deps.db,
      page.rows.map((item) => item.catalog_item_id),
    );
    let { afterItemId, failedItems, lastError } = sweep;
    for (const item of page.rows) {
      const catalogItemId = item.catalog_item_id;
      try {
        const products = resolveProductMeasures(item, enumerateProducts(item), profiles);
        const newest = publications.get(productMeasuresStreamId(catalogItemId)) ?? [];
        if (!(await productMeasuresAreCurrent(newest, catalogItemId, products))) {
          await resolveCatalogItemMeasuresPastRaces(deps, catalogItemId, context);
          result.resolved += 1;
        }
      } catch (error) {
        failedItems += 1;
        lastError = `${catalogItemId}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
        result.failed += 1;
        result.lastError = lastError;
      }
      result.checked += 1;
      afterItemId = catalogItemId;
      if (Date.now() >= deadline) break;
    }
    const completed =
      page.rows.length < sweepPageSize && afterItemId === (page.rows.at(-1)?.catalog_item_id ?? sweep.afterItemId);
    await saveProductMeasureSweep(deps.db, { ...sweep, afterItemId, failedItems, lastError }, completed);
  } while (Date.now() < deadline);
  return result;
}

/** The writer that published first may have read older rows, so an append that lost to it is decided again. */
async function resolveCatalogItemMeasuresPastRaces(
  deps: CatalogRuntimeDeps,
  catalogItemId: string,
  context: EventStoreContext,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await resolveCatalogItemMeasures(deps, catalogItemId, context);
    } catch (error) {
      if (attempt === 3 || !isConcurrencyConflict(error)) throw error;
    }
  }
}

/** Each stream's newest event, with the parts before it when that event completes a publication in parts. */
async function loadNewestPublications(
  db: PgQueryable,
  catalogItemIds: readonly string[],
): Promise<ReadonlyMap<string, readonly StoredMeasureEvent[]>> {
  const result = await db.query<StoredMeasureEvent>(
    `SELECT event.stream_id AS "streamId",
       event.stream_version::int AS "streamVersion",
       event.event_type AS "eventType",
       event.payload
     FROM unnest($1::text[]) AS wanted (stream_id)
     CROSS JOIN LATERAL (
       SELECT stream_version,
         CASE WHEN event_type = $2 AND jsonb_typeof(payload -> 'partCount') = 'number'
           THEN LEAST(GREATEST((payload ->> 'partCount')::numeric, 0), stream_version)::bigint
           ELSE 0 END AS part_count
       FROM event_store_events
       WHERE stream_id = wanted.stream_id
       ORDER BY stream_version DESC
       LIMIT 1
     ) AS newest
     JOIN event_store_events AS event
       ON event.stream_id = wanted.stream_id
       AND event.stream_version >= newest.stream_version - newest.part_count
     ORDER BY event.stream_id, event.stream_version`,
    [catalogItemIds.map(productMeasuresStreamId), productMeasurePublicationCompleted],
  );
  const publications = new Map<string, StoredMeasureEvent[]>();
  for (const event of result.rows) {
    const events = publications.get(event.streamId);
    if (events) events.push(event);
    else publications.set(event.streamId, [event]);
  }
  return publications;
}

async function resolveCatalogItemMeasures(
  deps: CatalogRuntimeDeps,
  catalogItemId: string,
  context?: EventStoreContext,
) {
  const db = deps.db;
  // Read before the rows. When another writer publishes from newer rows meanwhile, this append then conflicts and is
  // decided again; read after them, it would replace that publication with older measures.
  const history = context ? await readProductMeasureHistory(deps.eventStore, catalogItemId) : [];
  const item = await loadCatalogProductRow(db, catalogItemId);
  if (!item) {
    return;
  }

  const profiles = await listProductMeasureProfiles(db);
  const products = enumerateProducts(item);
  const resolvedProducts = resolveProductMeasures(item, products, profiles);

  if (context) {
    await publishProductMeasures(deps.eventStore, catalogItemId, history, resolvedProducts, context);
    return;
  }

  await replaceResolvedProductMeasuresAtomically(db, catalogItemId, resolvedProducts);
}

type CatalogItemResolutionState = Readonly<{
  status: string;
  blueprint_id: string | null;
  blueprint_status: string | null;
  has_product_measure_profiles: boolean;
}>;

/**
 * Publishes one Catalog Item's Resolved Product Measures when the item is
 * published or its Categories or Field values change. The resolver reads
 * tables that other Catalog projections and the profile seed write, and those
 * run independently of this reaction. So it first waits, as a dependency wait
 * the subscription retries, until the Catalog Item projection has applied the
 * event, the item's Blueprint is projected past draft, and a Product Measure
 * Profile exists; resolving earlier would publish from a row that is behind or
 * from tables a crash emptied. An item that was removed or is not active needs
 * no publication and never holds the checkpoint.
 */
async function resolveMeasuresForCatalogItemEvent(
  deps: CatalogRuntimeDeps,
  event: Parameters<ProjectorHandler>[0],
  context: Parameters<ProjectorHandler>[1],
): Promise<void> {
  const db = resolveProjectionDb(context, deps.db);
  const eventId = String(event.id);
  const applied = await hasProjectionAppliedEvent(db, catalogItemProjectionCheckpointKey, {
    id: eventId,
    streamId: event.streamId,
    globalPosition: String(event.globalPosition),
  });
  if (!applied) {
    throw createProjectionDependencyWaitError(
      `${catalogItemProjectionName} has not applied ${event.type} ${eventId} yet.`,
      eventId,
    );
  }

  const catalogItemId = catalogItemIdFromStreamId(event.streamId);
  const item = await loadCatalogItemResolutionState(db, catalogItemId);
  if (!item || item.status !== "active" || item.blueprint_id === null) {
    return;
  }
  if (item.blueprint_status === null || item.blueprint_status === "draft") {
    throw createProjectionDependencyWaitError(
      `Blueprint ${item.blueprint_id} of Catalog Item ${catalogItemId} is not projected as published yet.`,
      eventId,
    );
  }
  if (!item.has_product_measure_profiles) {
    throw createProjectionDependencyWaitError(
      `No Product Measure Profile exists yet to resolve Catalog Item ${catalogItemId}.`,
      eventId,
    );
  }

  try {
    await resolveCatalogItemMeasures(deps, catalogItemId, subscriptionEventContext(event));
  } catch (error) {
    // Another writer published this item's measures first. A plain conflict
    // would be recorded as poison; the retry reads the winner's publication.
    if (isConcurrencyConflict(error)) {
      throw createTransientProjectionError(
        `Product Measure Publication for Catalog Item ${catalogItemId} lost an append race.`,
        { cause: error },
      );
    }
    throw error;
  }
}

function subscriptionEventContext(event: Pick<EventStoreContext, "tenantId" | "audit" | "trace">): EventStoreContext {
  return {
    tenantId: event.tenantId,
    audit: event.audit,
    trace: event.trace,
  };
}

function catalogItemIdFromStreamId(streamId: string): string {
  if (!streamId.startsWith(catalogItemStreamPrefix)) {
    throw new Error(`Stream ID "${streamId}" does not start with prefix "${catalogItemStreamPrefix}".`);
  }
  return streamId.slice(catalogItemStreamPrefix.length);
}

function isConcurrencyConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict";
}

async function loadCatalogItemResolutionState(
  db: PgQueryable,
  catalogItemId: string,
): Promise<CatalogItemResolutionState | null> {
  const result = await db.query<CatalogItemResolutionState>(
    `SELECT item.status,
       item.blueprint_id,
       blueprint.status AS blueprint_status,
       EXISTS (SELECT 1 FROM catalog_product_measure_profiles) AS has_product_measure_profiles
     FROM catalog_items AS item
     LEFT JOIN catalog_blueprints AS blueprint
       ON blueprint.blueprint_id = item.blueprint_id
     WHERE item.catalog_item_id = $1`,
    [catalogItemId],
  );
  return result.rows[0] ?? null;
}

async function replaceResolvedProductMeasuresAtomically(
  db: PgQueryable,
  catalogItemId: string,
  resolvedProducts: readonly ProductMeasureSnapshot[],
): Promise<void> {
  if (isPgTransactionalPool(db)) {
    await withPgTransaction(db, (client) => replaceResolvedProductMeasures(client, catalogItemId, resolvedProducts));
    return;
  }

  await replaceResolvedProductMeasures(db, catalogItemId, resolvedProducts);
}

function isPgTransactionalPool(db: PgQueryable): db is PgTransactionalPool {
  return typeof (db as { connect?: unknown }).connect === "function";
}

function resolveProductMeasures(
  item: CatalogProductRow,
  products: readonly Readonly<{
    productId: string;
    selectedOptions: readonly { dimensionId: string; optionId: string }[];
  }>[],
  profiles: Awaited<ReturnType<typeof listProductMeasureProfiles>>,
): ProductMeasureSnapshot[] {
  return products.flatMap((product) => {
    const profile = profiles.find((candidate) => profileMatches(candidate, item, product.selectedOptions));
    return profile
      ? [
          {
            ...profile.measure_snapshot,
            catalogItemId: item.catalog_item_id,
            productId: product.productId,
            selectedOptions: product.selectedOptions,
          },
        ]
      : [];
  });
}

async function replaceResolvedProductMeasures(
  db: PgQueryable,
  catalogItemId: string,
  resolvedProducts: readonly ProductMeasureSnapshot[],
): Promise<void> {
  await db.query(`DELETE FROM catalog_resolved_product_measures WHERE catalog_item_id = $1`, [catalogItemId]);
  for (const measure of resolvedProducts) {
    await db.query(
      `INSERT INTO catalog_resolved_product_measures (
         product_id,
         catalog_item_id,
         selected_options,
         measure_snapshot,
         missing_reason,
         updated_at
       ) VALUES ($1, $2, $3, $4, NULL, now())
       ON CONFLICT (product_id) DO UPDATE SET
         catalog_item_id = EXCLUDED.catalog_item_id,
         selected_options = EXCLUDED.selected_options,
         measure_snapshot = EXCLUDED.measure_snapshot,
         missing_reason = EXCLUDED.missing_reason,
         updated_at = EXCLUDED.updated_at`,
      [measure.productId, catalogItemId, JSON.stringify(measure.selectedOptions), JSON.stringify(measure)],
    );
  }
}

const catalogProductRowSql = `SELECT item.catalog_item_id,
       item.blueprint_id,
       item.category_ids,
       item.field_values,
       COALESCE(blueprint.dimension_rules, '[]'::jsonb) AS dimension_rules,
       COALESCE(blueprint.canonical_dimension_order, '[]'::jsonb) AS canonical_dimension_order,
       ${optionApplicabilitySql}
     FROM catalog_items AS item
     LEFT JOIN catalog_blueprints AS blueprint
       ON blueprint.blueprint_id = item.blueprint_id`;

async function loadCatalogProductRow(db: PgQueryable, catalogItemId: string): Promise<CatalogProductRow | null> {
  const result = await db.query<CatalogProductRow>(
    `${catalogProductRowSql}
     WHERE item.catalog_item_id = $1`,
    [catalogItemId],
  );
  return result.rows[0] ?? null;
}

function enumerateProducts(item: CatalogProductRow) {
  const schema = productSchemaFromCatalogProduct(item);
  if (!schema?.dimensions || schema.dimensions.length === 0) {
    return [
      {
        productId: `${item.catalog_item_id}::`,
        selectedOptions: [] as { dimensionId: string; optionId: string }[],
      },
    ];
  }

  const dimensions = schema.dimensions
    .map((dimension) => ({
      dimensionId: String(dimension.dimensionId ?? ""),
      required: Boolean(dimension.required),
      optionIds: (dimension.allowedOptions ?? [])
        .map((option) => String(option.optionId ?? ""))
        .filter((optionId) => optionId.length > 0)
        .concat((dimension.allowedOptionIds ?? []).map(String)),
      appliesWhen: applicabilityClauses(dimension.appliesWhen),
    }))
    .filter((dimension) => dimension.dimensionId.length > 0);
  const restrictedOptions = schema.optionApplicability.map((option) => ({
    ...option,
    appliesWhen: applicabilityClauses(option.appliesWhen),
  }));
  const order = (schema.canonicalDimensionOrder ?? dimensions.map((dimension) => dimension.dimensionId)).map(String);
  const products: Array<{
    productId: string;
    selectedOptions: { dimensionId: string; optionId: string }[];
  }> = [];

  const visit = (index: number, selectedOptions: { dimensionId: string; optionId: string }[]) => {
    if (index >= order.length) {
      const selectedByDimension = new Map(selectedOptions.map((entry) => [entry.dimensionId, entry.optionId]));
      products.push({
        productId: `${item.catalog_item_id}::${order
          .map((dimensionId) => `${dimensionId}:${selectedByDimension.get(dimensionId) ?? "-"}`)
          .join("|")}`,
        selectedOptions: order
          .map((dimensionId) => {
            const optionId = selectedByDimension.get(dimensionId);
            return optionId ? { dimensionId, optionId } : null;
          })
          .filter((entry): entry is { dimensionId: string; optionId: string } => entry !== null),
      });
      return;
    }

    const dimensionId = order[index];
    const dimension = dimensions.find((candidate) => candidate.dimensionId === dimensionId);
    if (!dimension || !everyClauseHolds(dimension.appliesWhen, selectedOptions)) {
      visit(index + 1, selectedOptions);
      return;
    }
    for (const optionId of [...new Set(dimension.optionIds)]) {
      visit(index + 1, [...selectedOptions, { dimensionId, optionId }]);
    }
    // An optional dimension may also be left out, as Product resolution allows
    // (`dimension:-` in the key), so that Product needs its measures too.
    if (!dimension.required) {
      visit(index + 1, selectedOptions);
    }
  };

  visit(0, []);
  // An Option's clauses can name a Dimension that comes after its own, so they are read against whole selections.
  return products.filter(({ selectedOptions }) =>
    restrictedOptions.every(
      (option) =>
        !selectedOptions.some(
          (selected) => selected.dimensionId === option.dimensionId && selected.optionId === option.optionId,
        ) || everyClauseHolds(option.appliesWhen, selectedOptions),
    ),
  );
}

function productSchemaFromCatalogProduct(item: CatalogProductRow): ProductSchema {
  return {
    canonicalDimensionOrder: Array.isArray(item.canonical_dimension_order)
      ? item.canonical_dimension_order.map(String)
      : [],
    dimensions: Array.isArray(item.dimension_rules)
      ? item.dimension_rules.map((dimension) =>
          typeof dimension === "object" && dimension !== null
            ? (dimension as ProductDimension)
            : ({} as ProductDimension),
        )
      : [],
    optionApplicability: Array.isArray(item.option_applicability)
      ? (item.option_applicability as OptionApplicability[])
      : [],
  };
}

function applicabilityClauses(clauses: ApplicabilityClauses | undefined) {
  return (clauses ?? []).map((clause) => ({
    dimensionId: String(clause.dimensionId ?? ""),
    optionIds: (clause.optionIds ?? []).map(String),
  }));
}

function everyClauseHolds(
  clauses: ReturnType<typeof applicabilityClauses>,
  selectedOptions: readonly { dimensionId: string; optionId: string }[],
) {
  return clauses.every((clause) => {
    const selectedOptionId = selectedOptions.find((entry) => entry.dimensionId === clause.dimensionId)?.optionId;
    return selectedOptionId ? clause.optionIds.includes(selectedOptionId) : false;
  });
}

function profileMatches(
  profile: Awaited<ReturnType<typeof listProductMeasureProfiles>>[number],
  item: CatalogProductRow,
  selectedOptions: readonly { dimensionId: string; optionId: string }[],
) {
  if (profile.status !== "active" && profile.status !== activeByFieldStatus) {
    return false;
  }
  if (profile.match_blueprint_id && profile.match_blueprint_id !== item.blueprint_id) {
    return false;
  }
  const categoryIds = Array.isArray(item.category_ids) ? item.category_ids.map(String) : [];
  if (
    profile.match_category_ids.length > 0 &&
    !profile.match_category_ids.every((categoryId) => categoryIds.includes(categoryId))
  ) {
    return false;
  }
  const fieldValues = profile.match_field_values.length > 0 ? fieldValuesFromUnknown(item.field_values) : [];
  if (
    !profile.match_field_values.every((required) =>
      fieldValues.some((stored) => stored.fieldId === required.fieldId && stored.value === required.value),
    )
  ) {
    return false;
  }
  return profile.match_selected_options.every((required) =>
    selectedOptions.some(
      (selected) => selected.dimensionId === required.dimensionId && selected.optionId === required.optionId,
    ),
  );
}
