import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { assert } from "../../../support/runtime-support/common";
import {
  decideProductMeasureProfile,
  evolveProductMeasureProfile,
  initialProductMeasureProfileState,
  normalizeProfile,
  type ProductMeasureProfile,
  type ProductMeasureProfileCommand,
  type ProductMeasureProfileEvent,
  type ProductMeasureProfileInput,
  type ProductMeasureProfileState,
} from "../domain/profile";
import { readProductMeasureProfileImpact, type ProductMeasureProfileImpact } from "../read-model/profile-impact";
import { saveProductMeasureProfile } from "../read-model/profile-rows";
import { listProductMeasureProfiles } from "../read-model/queries";

const streamPrefix = "catalog.product-measure-profile-";

export type ProductMeasureProfileChange = Readonly<{
  profileId: string;
  command: ProductMeasureProfileCommand;
  /** The other profiles that may give items to this one or take them from it. */
  acceptedProfileIds?: readonly string[];
}>;

export type ProductMeasureProfileResult = Readonly<{
  version: number;
  state: ProductMeasureProfileState;
  impact: ProductMeasureProfileImpact;
}>;

export type ProductMeasureProfileServices = Readonly<{
  listProfiles: () => ReturnType<typeof listProductMeasureProfiles>;
  /** What `changeProfile` would do. It saves nothing. */
  previewProfile: (change: ProductMeasureProfileChange) => Promise<ProductMeasureProfileResult>;
  changeProfile: (
    change: ProductMeasureProfileChange,
    context: EventStoreContext,
  ) => Promise<ProductMeasureProfileResult>;
  /** Creates the profiles that never existed. Those that did belong to the operators, archived ones too. */
  seedProfiles: (profiles: readonly ProductMeasureProfileInput[], context: EventStoreContext) => Promise<void>;
}>;

/**
 * Commits a profile's events and its row together, one change at a time, so that nothing has to catch up and a change
 * is judged against every other profile. The `catalog.product-measure-sweep` job publishes the new sizes.
 */
export function createProductMeasureProfileRuntime(deps: CatalogRuntimeDeps): ProductMeasureProfileServices {
  async function change<T>(work: (db: PgQueryable) => Promise<T>): Promise<T> {
    return withPgTransaction(deps.db as PgTransactionalPool, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('catalog.product-measure-profiles', 0))");
      return work(db);
    });
  }

  async function plan(db: PgQueryable, { profileId, command }: ProductMeasureProfileChange) {
    const loaded = await profileCommands(deps, db).repository.load(streamPrefix + profileId);
    const state = decideProductMeasureProfile(loaded.state, command).reduce(evolveProductMeasureProfile, loaded.state);
    const profile = state.profile!;
    assert(profile.profileId === profileId, "Product Measure Profile id does not match its command.");
    const before = await listProductMeasureProfiles(db);
    const holder = before.find((row) => row.key === profile.key && row.profile_id !== profileId);
    assert(
      !holder,
      `Product Measure Profile key "${profile.key}" belongs to "${holder?.name}" (${holder?.profile_id}).`,
    );
    if (command.type !== "ArchiveProductMeasureProfile") {
      await assertMatchesExist(db, profile, loaded.state.profile);
    }
    await saveProductMeasureProfile(db, profile, state.measureRevision, state.status === "archived");
    const impact = await readProductMeasureProfileImpact(db, profileId, before, await listProductMeasureProfiles(db));
    return { version: loaded.version, state, impact };
  }

  return {
    listProfiles: () => listProductMeasureProfiles(deps.db),
    async previewProfile(input) {
      const undo = new Error("Preview.");
      let preview: ProductMeasureProfileResult | undefined;
      await change(async (db) => {
        preview = await plan(db, input);
        throw undo;
      }).catch((error: unknown) => {
        if (error !== undo) throw error;
      });
      return preview!;
    },
    changeProfile: (input, context) =>
      change(async (db) => {
        const { state, impact } = await plan(db, input);
        const unexpected = impact.moves.filter(({ from, to }) => {
          const other = from.profileId === input.profileId ? to : from;
          return !input.acceptedProfileIds?.includes(other.profileId);
        });
        assert(
          unexpected.length === 0,
          `This change would move items between Product Measure Profiles: ${unexpected
            .map(
              ({ from, to, items }) =>
                `${items} from "${from.name}" (${from.profileId}) to "${to.name}" (${to.profileId})`,
            )
            .join("; ")}. Change the precedence, or repeat the command with the other profiles in acceptedProfileIds.`,
        );
        const { version } = await profileCommands(deps, db).commandHandler({
          streamId: streamPrefix + input.profileId,
          command: input.command,
          context,
        });
        return { version, state, impact };
      }),
    seedProfiles: (profiles, context) =>
      change(async (db) => {
        const { commandHandler, repository } = profileCommands(deps, db);
        const taken = new Map((await listProductMeasureProfiles(db)).map((row) => [row.key, row.profile_id]));
        for (const input of profiles) {
          const profile = normalizeProfile(input);
          const streamId = streamPrefix + profile.profileId;
          const { state } = await repository.load(streamId);
          if (state.status !== "none" || (taken.get(profile.key) ?? profile.profileId) !== profile.profileId) continue;
          await commandHandler({ streamId, command: { type: "CreateProductMeasureProfile", profile }, context });
        }
        // An older release that ran since then wrote its own values over the seeded rows. The events have the right ones.
        const streams = await db.query<{ stream_id: string }>(
          `SELECT DISTINCT stream_id FROM event_store_events
           WHERE event_type = 'catalog.product-measure-profile.created' ORDER BY stream_id`,
        );
        for (const { stream_id: streamId } of streams.rows) {
          const { state } = await repository.load(streamId);
          await saveProductMeasureProfile(db, state.profile!, state.measureRevision, state.status === "archived");
        }
      }),
  };
}

function profileCommands(deps: CatalogRuntimeDeps, db: PgQueryable) {
  const store = deps.eventStore as PostgresEventStore;
  return createAggregateCommandHandler<
    ProductMeasureProfileState,
    ProductMeasureProfileCommand,
    ProductMeasureProfileEvent
  >({
    eventStore: {
      ...store,
      readStream: (read) => store.readStreamInTransaction(db, read),
      appendToStream: (append) => store.appendToStreamInTransaction(db, append),
    },
    codec: createPassthroughDomainEventCodec<ProductMeasureProfileEvent>(),
    initialState: () => initialProductMeasureProfileState,
    evolve: evolveProductMeasureProfile,
    decide: decideProductMeasureProfile,
  });
}

/** Checks what the change names for the first time. A profile stays editable after a Category it names was archived. */
async function assertMatchesExist(
  db: PgQueryable,
  profile: ProductMeasureProfile,
  current: ProductMeasureProfile | null,
): Promise<void> {
  const added = <T>(next: readonly T[], previous: readonly T[] = []) =>
    next.filter((entry) => !previous.some((known) => JSON.stringify(known) === JSON.stringify(entry)));
  const options = added(profile.matchSelectedOptions, current?.matchSelectedOptions);
  const missing = await db.query<{ named: string }>(
    `SELECT 'Blueprint ' || id AS named FROM unnest($1::text[]) AS id
     WHERE NOT EXISTS (SELECT 1 FROM catalog_blueprints WHERE blueprint_id = id AND status <> 'archived')
     UNION ALL
     SELECT 'Category ' || id FROM unnest($2::text[]) AS id
     WHERE NOT EXISTS (SELECT 1 FROM catalog_categories WHERE category_id = id AND status <> 'archived')
     UNION ALL
     SELECT 'Field ' || id FROM unnest($3::text[]) AS id
     WHERE NOT EXISTS (SELECT 1 FROM catalog_fields WHERE field_id = id AND status <> 'archived')
     UNION ALL
     SELECT 'Option ' || named.option_id || ' of Dimension ' || named.dimension_id
     FROM unnest($4::text[], $5::text[]) AS named (dimension_id, option_id)
     WHERE NOT EXISTS (
       SELECT 1 FROM catalog_dimension_options AS option
       JOIN catalog_dimensions AS dimension ON dimension.dimension_id = option.dimension_id
       WHERE option.dimension_id = named.dimension_id AND option.option_id = named.option_id
         AND dimension.status <> 'archived'
     )`,
    [
      added([profile.matchBlueprintId], [current?.matchBlueprintId ?? null]).filter((id) => id !== null),
      added(profile.matchCategoryIds, current?.matchCategoryIds),
      added(profile.matchFieldValues, current?.matchFieldValues).map(({ fieldId }) => fieldId),
      options.map(({ dimensionId }) => dimensionId),
      options.map(({ optionId }) => optionId),
    ],
  );
  assert(
    missing.rows.length === 0,
    `Product Measure Profile names records that do not exist or are archived: ${missing.rows.map(({ named }) => named).join(", ")}.`,
  );
}
