import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { CatalogProviderIntegrationProfileVersionReader } from "../../source-observations/api/source-observation-runtime-contracts";
import { catalogProviderProfileVersionIngestionUnitKey } from "../../source-observations/api/provider-integration-profiles";
import { isActiveProviderOptionQueryProfileVersion } from "../../source-observations/api/governance/catalog-integration-control-plane-readiness";
import { createCatalogIntegrationRolloutControlPolicyFromEnv } from "../../source-observations/api/governance/catalog-integration-rollout-controls";
import {
  acquireScrydexPageOneCount,
  readScrydexCountSource,
  scrydexCountQuery,
  type ScrydexOnePieceProviderAdapterOptions,
} from "../../source-observations/api/providers/scrydex/adapter";
import {
  runCatalogProviderWork,
  runProviderSendRequest,
} from "../../source-observations/api/providers/provider-send-admission";
import type { CatalogProviderSendRuntime } from "../../source-observations/api/providers/provider-send-runtime";
import { createPgCatalogProviderOptionQueryCacheStore } from "../../source-observations/api/providers/provider-option-query-cache";
import {
  CountAcquisitionRefused,
  CountPeriodCapRefused,
  countFingerprint,
  countQueryKey,
  type CountAdmission,
  type CountPeriodAuthority,
  type CountPreparationView,
  type CountQuote,
  type CountTarget,
} from "../domain/count-acquisition";
import { scrydexPeriodReserveSchema } from "../domain/scrydex-billing-period";
import { ScopeSyncBatchOverlapError, type ScopeSyncBatchSelection } from "../domain/batch";
import { createCountStore, lockCountHeadroom } from "../read-model/count-store";
import { createScopeSyncBatchStore, type ScopeSyncBatchSnapshot } from "../read-model/store";
import { createCountAcquisition } from "./count-acquisition";
import { resolveScopeSyncCountMembership } from "./planner";

/**
 * Resolves a staging acquisition's period gate before anything is read or sent.
 * Anything but a well-formed reserve is unknown U and refuses.
 */
function stagingPeriod(authority: CountPeriodAuthority | undefined) {
  const reserve = authority ? scrydexPeriodReserveSchema.safeParse(authority.reserve) : null;
  if (!reserve?.success) throw new CountPeriodCapRefused(null);
  return { reserve: reserve.data, runId: reserve.data.runId };
}

export function createScopeSyncCountRuntime(deps: {
  pool: PgTransactionalPool;
  store: ReturnType<typeof createCountStore>;
  environment: string;
  accountRevision: string;
  profiles: CatalogProviderIntegrationProfileVersionReader;
  adapterOptions: ScrydexOnePieceProviderAdapterOptions;
  providerSendRuntime?: CatalogProviderSendRuntime | null;
  now?: () => string;
}) {
  const policy = createCatalogIntegrationRolloutControlPolicyFromEnv();
  async function resolve(selection: unknown) {
    const membership = await resolveScopeSyncCountMembership(deps.pool, selection as ScopeSyncBatchSelection);
    const versions = await deps.profiles.listProfileVersions("scrydex");
    const targets = new Map<string, CountTarget>();
    const mappingsByScope = new Map<string, (typeof membership.mappings)[number][]>();
    // A no-equivalent disposition carries no provider coordinates and has nothing
    // to count. It stays in the membership fingerprint, so recording or removing
    // one still stales a quote.
    for (const mapping of membership.mappings.filter(
      (mapping) => mapping.provider_key === "scrydex" && mapping.disposition !== "no-equivalent",
    )) {
      const entries = mappingsByScope.get(mapping.scope_record_id) ?? [];
      entries.push(mapping);
      mappingsByScope.set(mapping.scope_record_id, entries);
    }
    for (const record of membership.records) {
      const mappings = mappingsByScope.get(record.scope_record_id) ?? [];
      for (const mapping of mappings) {
        const kind = mapping.unit_key.includes(":single-card:")
          ? "cards"
          : mapping.unit_key.includes(":sealed-product:")
            ? "sealed"
            : null;
        if (!kind) continue;
        if (record.product_domain !== "one-piece" && record.product_domain !== "lorcana")
          throw new CountAcquisitionRefused("unsupported-product-domain");
        if (kind === "sealed" && record.product_domain === "lorcana")
          throw new CountAcquisitionRefused("unsupported-product-form");
        if (
          mapping.unit_key !==
          `scrydex:${record.product_domain}:${kind === "cards" ? "single-card" : "sealed-product"}:source-observation-import`
        )
          throw new CountAcquisitionRefused("unexpected-unit-key");
        const matches = versions.filter(
          (version) =>
            isActiveProviderOptionQueryProfileVersion(version) &&
            catalogProviderProfileVersionIngestionUnitKey(version) === mapping.unit_key,
        );
        const [version, duplicate] = matches;
        if (!version) throw new CountAcquisitionRefused("active-option-query-profile-missing");
        if (duplicate) throw new CountAcquisitionRefused("active-option-query-profile-ambiguous");
        if (
          !version.profile.optionQueries.some(
            (entry) => entry.queryKind === (kind === "sealed" ? "sealed-products" : "cards"),
          )
        )
          throw new CountAcquisitionRefused("profile-option-query-missing");
        const setId = mapping.set_id?.trim();
        const setName = version.profile.supportedScopes.includes("set-name") ? mapping.set_name?.trim() : null;
        const parentValue = setId || setName;
        if (!parentValue || parentValue === "." || parentValue === ".." || (!setId && /[\\"]/.test(parentValue)))
          throw new CountAcquisitionRefused("provider-set-id-missing");
        if (!["set", "expansion"].includes(record.scope_kind))
          throw new CountAcquisitionRefused("unsupported-scope-kind");
        for (const capability of ["provider-transport", "provider-option-query", "import"] as const) {
          policy.assertAllowed({
            capability,
            providerKey: "scrydex",
            unitKey: mapping.unit_key,
            profileKey: version.profileKey,
            profileVersion: version.profileVersion,
          });
        }
        const query = scrydexCountQuery({
          environment: deps.environment,
          accountRevision: deps.accountRevision,
          productDomain: record.product_domain,
          profileKey: version.profileKey,
          profileVersion: version.profileVersion,
          unitKey: mapping.unit_key,
          kind,
          languageCode:
            (membership.selection.mode === "matching-scope" ? membership.selection.query.languageCode : null) ?? "en",
          parentValue,
        });
        const source = await readScrydexCountSource(query, { ...deps.adapterOptions, countReader: deps.store });
        const blocked = !source && (await deps.store.blocked(query));
        targets.set(`${record.scope_record_id}:${countQueryKey(query)}`, {
          scopeRecordId: record.scope_record_id,
          query,
          source,
          blocked,
        });
      }
    }
    return {
      membershipFingerprint: countFingerprint({
        selection: membership.selection,
        records: membership.records,
        mappings: membership.mappings,
        profiles: versions.map((version) => ({
          key: version.profileKey,
          version: version.profileVersion,
          lifecycle: version.lifecycle,
          active: version.active,
        })),
      }),
      targets: [...targets.values()].sort(
        (a, b) => a.scopeRecordId.localeCompare(b.scopeRecordId) || a.query.kind.localeCompare(b.query.kind),
      ),
    };
  }
  const engine = createCountAcquisition({
    ledger: {
      ...deps.store,
      admit: (quote, owner, authority, period) => deps.store.admit(deps.pool, quote, owner, authority, period),
      admitPeriod: (quote, owner, period) => deps.store.admitPeriod(deps.pool, quote, owner, period),
      approve: (id, fingerprint, owner) => deps.store.approve(deps.pool, id, fingerprint, owner),
      claim: (quote, target, owner, authority, executionId, period) =>
        deps.store.claim(deps.pool, quote, target, owner, authority, executionId, period),
      end: (quoteId, executionId, owner, state) => deps.store.end(deps.pool, quoteId, executionId, owner, state),
    },
    resolve,
    now: deps.now,
    allowed: () => Boolean(deps.adapterOptions.credentials?.apiKey && deps.adapterOptions.credentials?.teamId),
    send: (query) => {
      const send = () =>
        runProviderSendRequest(
          {
            provider: "scrydex",
            category: "card-force",
            unitKey: query.unitKey,
            coordinate: query.parentValue,
            language: query.languageCode,
          },
          () => acquireScrydexPageOneCount(query, deps.adapterOptions),
        );
      return deps.providerSendRuntime ? runCatalogProviderWork(deps.providerSendRuntime.admission, send) : send();
    },
  });
  type Batches = ReturnType<typeof createScopeSyncBatchStore>;
  /** Called under the headroom lock, which is held until commit, so of two batches at the same moment one sees the other. */
  async function refuseOverlap(batches: Batches, batchId: string, scopeRecordId?: string) {
    const holder = await batches.findPaidOverlap(batchId, scopeRecordId);
    if (holder) throw new ScopeSyncBatchOverlapError(holder);
  }
  /** Under the same lock as a new batch and the start of a paid import, so each sees what the other stored. */
  function inBatchTurn<T>(work: (batches: Batches) => Promise<T>): Promise<T> {
    return withPgTransaction(deps.pool, async (tx) => {
      await lockCountHeadroom(tx, deps.store.slot);
      return work(createScopeSyncBatchStore(tx));
    });
  }
  function reopenBatch(
    reopen: (batches: Batches) => Promise<ScopeSyncBatchSnapshot | null>,
    scopeRecordId?: string,
  ): Promise<ScopeSyncBatchSnapshot | null> {
    return inBatchTurn(async (batches) => {
      const batch = await reopen(batches);
      if (batch) await refuseOverlap(batches, batch.batchId, scopeRecordId);
      return batch;
    });
  }
  const owner = (context: EventStoreContext) =>
    countFingerprint({
      tenantId: context.tenantId,
      account: context.audit.forAccountId,
      user: context.audit.performedByUserId,
    });
  return {
    quoteCounts: (input: { selection: ScopeSyncBatchSelection; cap?: number; context: EventStoreContext }) =>
      engine.quote({ ...input, owner: owner(input.context) }),
    acquireCounts: async ({
      periodAuthority,
      ...input
    }: {
      quoteId: string;
      fingerprint: string;
      admission?: CountAdmission;
      periodAuthority?: CountPeriodAuthority;
      context: EventStoreContext;
    }) => {
      // Whole-quote admission exists for staging count preparation only.
      if (input.admission && deps.environment !== "staging") throw new CountAcquisitionRefused();
      // Outside staging nothing is period-gated, and a period reserve is refused.
      if (deps.environment !== "staging") {
        if (periodAuthority?.kind === "reserve") throw new CountAcquisitionRefused();
        return engine.acquire({ ...input, owner: owner(input.context) });
      }
      return engine.acquire({ ...input, owner: owner(input.context), period: stagingPeriod(periodAuthority) });
    },
    getCountQuote: async (input: {
      quoteId: string;
      view?: "preparation";
      context: EventStoreContext;
    }): Promise<CountQuote | CountPreparationView> => {
      // The preparation read serves staging count preparation only.
      if (input.view === "preparation" && deps.environment !== "staging") throw new CountAcquisitionRefused();
      const quote = await deps.store.loadQuote(input.quoteId, owner(input.context));
      return input.view === "preparation" ? deps.store.preparationView(quote) : deps.store.retainedQuote(quote);
    },
    countSpend: (input: { before?: string; limit?: number }) => deps.store.history(input.limit, input.before),
    cancelBatch: (batchId: string, context: EventStoreContext) =>
      inBatchTurn(async (batches) => {
        const batch = await batches.cancel(batchId, context);
        // Read in the same turn: an import that a resume starts afterwards is not one of them.
        return { batch, paidImports: batch ? await batches.listActivePaidImports(batchId) : [] };
      }),
    recordTerminal: (input: Parameters<Batches["repository"]["recordTerminal"]>[0]) =>
      withPgTransaction(deps.pool, (tx) => createScopeSyncBatchStore(tx).repository.recordTerminal(input)),
    resumeBatch: (batchId: string, context: EventStoreContext) =>
      reopenBatch((batches) => batches.resume(batchId, context)),
    retryBatchUnit: (batchId: string, scopeRecordId: string, context: EventStoreContext) =>
      reopenBatch((batches) => batches.retryUnit(batchId, scopeRecordId, context), scopeRecordId),
    reserveBatch: (input: Parameters<ReturnType<typeof createScopeSyncBatchStore>["create"]>[0]) =>
      withPgTransaction(deps.pool, async (tx) => {
        const batches = createScopeSyncBatchStore(tx);
        const { planFingerprint, confirmedPreviewAt } = input.preview;
        if (confirmedPreviewAt) {
          // Held until commit, and looked up again under it, so confirms at the same moment cannot each start a batch.
          await batches.lockImportingAgain(planFingerprint, input.context);
          const started = await batches.findImportingAgain({
            planFingerprint,
            previewedAt: confirmedPreviewAt,
            context: input.context,
          });
          if (started) return started;
        }
        await lockCountHeadroom(tx, deps.store.slot);
        if (!confirmedPreviewAt) {
          const started = await batches.findUnderWay(planFingerprint, input.context);
          if (started) return started;
        }
        if (await deps.store.allocationConflict(tx)) throw new CountAcquisitionRefused();
        const cacheStore = deps.adapterOptions.cacheStore ? createPgCatalogProviderOptionQueryCacheStore(tx) : null;
        for (const plan of input.plans)
          for (const unit of plan.participationPreview.units.filter(
            (unit) => unit.selected && unit.providerKey === "scrydex",
          )) {
            const original = unit.estimate.countSource;
            if (original) {
              const current = await readScrydexCountSource(original.query, {
                ...deps.adapterOptions,
                cacheStore,
                countReader: { read: (query) => deps.store.read(query, tx) },
              });
              if (!current || countFingerprint(current) !== countFingerprint(original))
                throw new CountAcquisitionRefused();
            }
          }
        const batch = await batches.create(input);
        await refuseOverlap(batches, batch.batchId);
        return batch;
      }),
  };
}
