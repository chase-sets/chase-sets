import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { readShippingEvidencePage } from "../../market-trades/read-model/shipping-evidence";
import { REPRICING_ENGINE_LAUNCH_POLICY_VALUE } from "../../repricing-engine/domain/policy";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { LoadedAggregate } from "@chase-sets/event-core/aggregate-repository";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { PgPoolClient, PgQueryable, PostgresEventStore } from "@chase-sets/event-core-postgres";
import { runWithRuntimeLifecycleTimeout } from "@chase-sets/platform-runtime/runtime-lifecycle";
import type { RepricingConfigurationWriter } from "./configuration";
import {
  RepricingConfigurationConflict,
  repricingPolicyConfigurationKey,
  repricingHaltConfigurationKey,
} from "./configuration";
import type {
  RepricingPolicyReceipt,
  RepricingHaltReceipt,
  RepricingConfigurationStatus,
} from "../domain/configuration-receipt";
import { parseRepricingPolicyState, parseRepricingHaltState } from "../domain/configuration-state";
import { canonicalJson } from "../../repricing-engine/api/dry-run";
import {
  decideRepricingPolicy,
  evolveRepricingPolicy,
  initialRepricingPolicyState,
  type RepricingPolicyCommand,
  type RepricingPolicyEvent,
  type RepricingPolicyState,
} from "../domain/domain";
import { buildRepricingPolicyProjectionHandlers, repricingPolicyStreamId } from "../read-model/projection";
import {
  getInventoryAcquisitionCostAmount,
  getAccountRepricingPolicy,
  getRepricingPolicyAssignmentForListing,
  listAccountRepricingPolicies,
  listRepricingPolicyAssignments,
  type RepricingPolicyAssignmentRow,
  type RepricingPolicyRecord,
} from "../read-model/queries";
import {
  decideRepricingHalt,
  evolveRepricingHalt,
  initialRepricingHaltState,
  repricingHaltStreamId,
  type RepricingHaltState,
  type RepricingHaltEvent,
} from "../domain/halt";
import { buildRepricingHaltProjectionHandlers } from "../read-model/halt-projection";
import type { GoalAdoption } from "../../forecast-ledger/domain/adoption-gate";
import { repricingEditorDefaults, repricingPresetControls } from "../domain/authoring-intent";
import {
  labelCategories,
  type CatalogCategoryAncestryReader,
  type CatalogCategoryNode,
} from "../domain/category-labels";
import {
  getRepricingAuthoringFacts,
  getRepricingBudget,
  listRepricingCategories,
  previewRepricingScope,
  type RepricingAuthoringPrerequisites,
  type RepricingCategory,
} from "../read-model/controls";

type RepricingPolicyRuntimeDeps = Readonly<{
  shippingHistoryDays?: () => Promise<number | undefined>;
  eventStore: EventStore & Pick<PostgresEventStore, "readStreamInTransaction">;
  db: PgQueryable;
  /** The Adoption Gate over the registered goal versions, owned by the Forecast Ledger. */
  goalAdoptions: () => Promise<readonly GoalAdoption[]>;
  configuration: RepricingConfigurationWriter;
  catalogCategoryAncestry?: CatalogCategoryAncestryReader;
}>;

export class PolicyControlValidationError extends Error {}

/** How long the category list waits for Catalog to say where each category is. */
const CATEGORY_ANCESTRY_TIMEOUT_MS = 2_000;

export type RepricingPolicyServices = Readonly<{
  commandHandler: CommandHandler<RepricingPolicyCommand, RepricingPolicyState, RepricingPolicyEvent>;
  getAccountRepricingPolicy: (
    params: Readonly<{ accountId: string; policyId: string }>,
  ) => Promise<RepricingPolicyRecord | null>;
  loadOwnedRepricingPolicy: (
    policyId: string,
    accountId: string,
  ) => Promise<LoadedAggregate<RepricingPolicyState, RepricingPolicyEvent> | null>;
  executeOwnedRepricingPolicy: (
    input: Readonly<{
      policyId: string;
      accountId: string;
      command: Exclude<RepricingPolicyCommand, { type: "CreateRepricingPolicy" }>;
      context: EventStoreContext;
      requestKey?: string;
      requestFingerprint?: string;
      expectedPolicyVersion?: number;
      /** The installed revision that the seller's read told, as `getPolicyConfigurationStatus` counts it. */
      expectedInstalledRevision?: number;
      requireReleasedHalt?: boolean;
    }>,
  ) => Promise<RepricingPolicyReceipt | null>;
  getHalt: (accountId: string) => Promise<RepricingHaltState>;
  setHalt: (
    accountId: string,
    engaged: boolean,
    context: EventStoreContext,
    requestKey?: string,
  ) => Promise<RepricingHaltReceipt>;
  getPolicyConfigurationStatus: (
    accountId: string,
    policyId: string,
  ) => Promise<RepricingConfigurationStatus<RepricingPolicyState>>;
  getHaltConfigurationStatus: (accountId: string) => Promise<RepricingConfigurationStatus<RepricingHaltState>>;
  retryPolicyConfiguration: (
    accountId: string,
    policyId: string,
    requestKey: string,
    fingerprint: string,
  ) => Promise<RepricingPolicyReceipt | null>;
  listConfigurationRequests: RepricingConfigurationWriter["list"];
  getBudget: (accountId: string, day: string) => ReturnType<typeof getRepricingBudget>;
  listCategories: (accountId: string) => Promise<readonly RepricingCategory[]>;
  shippingCoverage: (seller: string, currencies: string[]) => ReturnType<typeof readShippingEvidencePage>;
  getAuthoringPrerequisites: (accountId: string) => Promise<RepricingAuthoringPrerequisites>;
  previewScope: (input: Parameters<typeof previewRepricingScope>[1]) => ReturnType<typeof previewRepricingScope>;
  listAccountRepricingPolicies: (
    params: Readonly<{ accountId: string; includeDeleted?: boolean }>,
  ) => Promise<readonly RepricingPolicyRecord[]>;
  listRepricingPolicyAssignments: (
    params: Readonly<{ accountId?: string; policyId?: string }>,
  ) => Promise<readonly RepricingPolicyAssignmentRow[]>;
  getRepricingPolicyAssignmentForListing: (listingId: string) => Promise<RepricingPolicyAssignmentRow | null>;
  getInventoryAcquisitionCostAmount: (
    params: Readonly<{ sellerAccountId: string; catalogItemId: string; productId: string }>,
  ) => Promise<string | null>;
  streamIdForPolicy: (policyId: string) => string;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createRepricingPolicyRuntime(deps: RepricingPolicyRuntimeDeps): RepricingPolicyServices {
  const policyAggregate = (eventStore: EventStore) =>
    createAggregateCommandHandler({
      eventStore,
      codec: createPassthroughDomainEventCodec<RepricingPolicyEvent>(),
      initialState: () => initialRepricingPolicyState,
      evolve: evolveRepricingPolicy,
      decide: decideRepricingPolicy,
    });
  const haltAggregate = (eventStore: EventStore) =>
    createAggregateCommandHandler({
      eventStore,
      codec: createPassthroughDomainEventCodec<RepricingHaltEvent>(),
      initialState: () => initialRepricingHaltState,
      evolve: evolveRepricingHalt,
      decide: decideRepricingHalt,
    });
  const policy = policyAggregate(deps.eventStore);
  const halt = haltAggregate(deps.eventStore);
  const transactionalStore = (client: PgPoolClient): EventStore => ({
    ...deps.eventStore,
    readStream: (input) => deps.eventStore.readStreamInTransaction(client, input),
  });
  const loadOwnedRepricingPolicy = async (policyId: string, accountId: string, client?: PgPoolClient) => {
    const { repository } = client ? policyAggregate(transactionalStore(client)) : policy;
    const loaded = await repository.load(repricingPolicyStreamId(policyId));
    return loaded.state.accountId === accountId ? loaded : null;
  };
  const loadHalt = (accountId: string, client?: PgPoolClient) => {
    const { repository } = client ? haltAggregate(transactionalStore(client)) : halt;
    return repository.load(repricingHaltStreamId(accountId));
  };
  const requireHaltReleased = (accountId: string) => ({
    key: repricingHaltConfigurationKey(accountId),
    allowsInstallation: async (client: PgPoolClient) => !(await loadHalt(accountId, client)).state.engaged,
  });
  // Only the labels need Catalog, so the list still answers, with bare names, when Catalog does not in time.
  const readCategoryAncestry = async (
    categoryIds: readonly string[],
  ): Promise<readonly CatalogCategoryNode[] | null> => {
    const read = deps.catalogCategoryAncestry;
    if (!read) return null;
    if (categoryIds.length === 0) return [];
    const result = await runWithRuntimeLifecycleTimeout(
      "pricing.repricing-categories.ancestry-read",
      () => read(categoryIds),
      { timeoutMs: CATEGORY_ANCESTRY_TIMEOUT_MS },
    );
    if (result.status === "stopped" && result.value) return result.value;
    const { name, code } = ((result.status === "failed" && result.error) || {}) as { name?: unknown; code?: unknown };
    console.warn("pricing.repricing-categories.ancestry-read-failed", { status: result.status, name, code });
    return null;
  };

  return {
    commandHandler: policy.commandHandler,
    listConfigurationRequests: deps.configuration.list.bind(deps.configuration),
    getAccountRepricingPolicy: (params) => getAccountRepricingPolicy(deps.db, params),
    loadOwnedRepricingPolicy: (policyId, accountId) => loadOwnedRepricingPolicy(policyId, accountId),
    executeOwnedRepricingPolicy: async ({
      policyId,
      accountId,
      command,
      context,
      requestKey,
      requestFingerprint,
      expectedPolicyVersion,
      expectedInstalledRevision,
      requireReleasedHalt,
    }) => {
      const {
        pausedAt: _paused,
        resumedAt: _resumed,
        deletedAt: _deleted,
        revisedAt: _revised,
        ...semantic
      } = {
        pausedAt: undefined,
        resumedAt: undefined,
        deletedAt: undefined,
        revisedAt: undefined,
        ...command,
      };
      return deps.configuration.request({
        key: repricingPolicyConfigurationKey(accountId, policyId),
        accountId,
        requestKey,
        fingerprint: requestFingerprint ?? canonicalJson(semantic),
        parseState: parseRepricingPolicyState,
        installationGuard: requireReleasedHalt ? requireHaltReleased(accountId) : undefined,
        prepare: async (client, current) => {
          const loaded = await loadOwnedRepricingPolicy(policyId, accountId, client);
          if (!loaded) return null;
          const installedRevision = current?.installed_revision ?? loaded.version;
          if (
            (expectedPolicyVersion !== undefined && loaded.version !== expectedPolicyVersion) ||
            (expectedInstalledRevision !== undefined && installedRevision !== expectedInstalledRevision)
          )
            throw new RepricingConfigurationConflict("Installed policy changed before request acceptance.");
          let events: readonly RepricingPolicyEvent[];
          try {
            events = decideRepricingPolicy(loaded.state, command);
          } catch (error) {
            throw new PolicyControlValidationError("Invalid policy command.", { cause: error });
          }
          return {
            append: {
              streamId: repricingPolicyStreamId(policyId),
              context,
              expectedVersion: loaded.version,
              wakeSourceContextName: "pricing",
              events: events.map(createPassthroughDomainEventCodec<RepricingPolicyEvent>().encode),
            },
            state: events.reduce(evolveRepricingPolicy, loaded.state),
          };
        },
      });
    },
    getHalt: async (accountId) => (await loadHalt(accountId)).state,
    setHalt: async (accountId, engaged, context, requestKey) => {
      const result = await deps.configuration.request({
        key: repricingHaltConfigurationKey(accountId),
        accountId,
        requestKey,
        fingerprint: JSON.stringify({ engaged }),
        parseState: parseRepricingHaltState,
        prepare: async (client) => {
          const loaded = await loadHalt(accountId, client);
          const events = decideRepricingHalt(loaded.state, { engaged, changedAt: new Date().toISOString() });
          return {
            append: {
              streamId: repricingHaltStreamId(accountId),
              context,
              expectedVersion: loaded.version,
              wakeSourceContextName: "pricing",
              events: events.map(createPassthroughDomainEventCodec<RepricingHaltEvent>().encode),
            },
            state: events.reduce(evolveRepricingHalt, loaded.state),
          };
        },
      });
      if (!result) throw new Error("Repricing Halt request was not recorded.");
      return result;
    },
    getPolicyConfigurationStatus: async (accountId, policyId) => {
      const installed = await loadOwnedRepricingPolicy(policyId, accountId);
      const status = await deps.configuration.status(
        repricingPolicyConfigurationKey(accountId, policyId),
        parseRepricingPolicyState,
      );
      if (status.request) return { ...status, installedState: status.installedState ?? installed?.state ?? null };
      return {
        ...status,
        installedState: installed?.state ?? null,
        installedRevision: installed?.version ?? 0,
        requestedRevision: installed?.version ?? 0,
      };
    },
    getHaltConfigurationStatus: async (accountId) => {
      const installed = await loadHalt(accountId);
      const status = await deps.configuration.status(repricingHaltConfigurationKey(accountId), parseRepricingHaltState);
      if (status.request) return { ...status, installedState: status.installedState ?? installed.state };
      return {
        ...status,
        installedState: installed.state,
        installedRevision: installed.version,
        requestedRevision: installed.version,
      };
    },
    retryPolicyConfiguration: (accountId, policyId, requestKey, fingerprint) =>
      deps.configuration.retry(
        repricingPolicyConfigurationKey(accountId, policyId),
        accountId,
        requestKey,
        fingerprint,
        parseRepricingPolicyState,
        requireHaltReleased(accountId),
      ),
    getBudget: (accountId, day) => getRepricingBudget(deps.db, accountId, day),
    listCategories: async (accountId) => {
      const categories = await listRepricingCategories(deps.db, accountId);
      return labelCategories(categories, await readCategoryAncestry(categories.map(({ id }) => id)));
    },
    shippingCoverage: async (seller, currencies) =>
      readShippingEvidencePage(
        deps.db,
        currencies.map((currency) => ({ seller, currency })),
        (await deps.shippingHistoryDays?.()) ?? REPRICING_ENGINE_LAUNCH_POLICY_VALUE.shippingBasketHistoryDays,
      ),
    getAuthoringPrerequisites: async (accountId) => {
      const [facts, adoptions] = await Promise.all([
        getRepricingAuthoringFacts(deps.db, accountId),
        deps.goalAdoptions(),
      ]);
      return {
        ...facts,
        goalAdoption: adoptions.map(({ grades: _grades, ...adoption }) => adoption),
        presets: repricingPresetControls(),
        editorDefaults: repricingEditorDefaults(facts),
      };
    },
    previewScope: (input) => previewRepricingScope(deps.db, input),
    listAccountRepricingPolicies: (params) => listAccountRepricingPolicies(deps.db, params),
    listRepricingPolicyAssignments: (params) => listRepricingPolicyAssignments(deps.db, params),
    getRepricingPolicyAssignmentForListing: (listingId) => getRepricingPolicyAssignmentForListing(deps.db, listingId),
    getInventoryAcquisitionCostAmount: (params) => getInventoryAcquisitionCostAmount(deps.db, params),
    streamIdForPolicy: repricingPolicyStreamId,
    projectors: [
      createProjectionHandlerSet({
        projectionName: "pricing-repricing-policy-projection",
        handlers: buildRepricingPolicyProjectionHandlers(deps.db),
      }),
      createProjectionHandlerSet({
        projectionName: "pricing-repricing-halt-projection",
        handlers: buildRepricingHaltProjectionHandlers(deps.db),
      }),
    ],
  };
}
