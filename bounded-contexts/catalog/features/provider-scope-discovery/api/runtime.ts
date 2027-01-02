import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { RowLeaseLostError, RowLeaseWaitTimeoutError } from "@chase-sets/event-core-postgres/row-lease";
import type { TcgplayerSetNameObservationRecorder } from "../../operator-session/api/set-name-observations";
import { tcgplayerExtensionSealedProductUnitKeys } from "../../source-observations/api/providers/tcgplayer/adapter";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { isConcurrentChange } from "../../../support/runtime-support/concurrent-change";
import { recordEventsOnceKept } from "../../../support/runtime-support/kept-events";
import {
  providerScopeMappingStreamId,
  type ProviderScopeMappingCommand,
  type ProviderScopeMappingEvent,
  type ProviderScopeMappingState,
} from "../../provider-scope-mapping/domain/domain";
import type {
  ReferenceRecordCommand,
  ReferenceRecordEvent,
  ReferenceRecordState,
} from "../../reference-data/domain/domain";
import { CatalogIntegrationRolloutControlError } from "../../source-observations/api/governance/catalog-integration-rollout-controls";
import { parseCatalogIntegrationUnitKey } from "../../source-observations/api/integration-unit";
import {
  catalogProviderIntegrationProfileVersions,
  catalogProviderProfileVersionIngestionUnitKey,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "../../source-observations/api/provider-integration-profiles";
import type { CatalogProviderOptionQueryPage } from "../../source-observations/api/provider-option-query-cache";
import { listProviderScopeDiscoveryTargets, type ProviderScopeDiscoveryTarget } from "./discovery-targets";
import {
  acceptCanonicalScopeRecordProposal,
  type CanonicalScopeRecordProposalAcceptRequest,
  type CanonicalScopeRecordProposalAcceptResult,
} from "./proposal-acceptance";
import {
  createScopesFromProposals,
  withScopeCreationLease,
  type ScopeCreationItem,
  type ScopeCreationOutcome,
} from "./proposal-bulk-creation";
import type { TcgdexSetFactsReader } from "./proposal-set-facts";
import {
  getProviderRefreshCadence,
  PROVIDER_REFRESH_CADENCE_CONFIG,
  type ProviderRefreshCadenceConfig,
} from "./provider-refresh-cadence";
import {
  claimDueProviderRefreshes,
  getProviderRefreshSchedule,
  listProviderRefreshSchedules,
  listProviderScopeObservations,
  reconcileProviderRefreshSchedules,
  recordProviderRefreshRun,
  setProviderRefreshPaused,
  upsertProviderScopeObservations,
  type ProviderRefreshScheduleRecord,
  type ProviderScopeObservationInput,
  type ProviderScopeObservationRecord,
} from "./refresh-schedule-store";
import { listScopeRecordProposalPage, type ScopeRecordProposalPageInput } from "../read-model/proposal-queries";
import {
  classifyProviderScopeDiscoveryTarget,
  matchScopeObservationsToScopeRecords,
  resolveProviderScopeDiscoveryCascadeParent,
} from "./scope-observation-matcher";

export type ProviderScopeRefreshProviderResult = Readonly<{
  providerKey: string;
  status: "succeeded" | "failed" | "skipped-no-targets";
  observationCount: number;
  newObservationCount: number;
  mappingsProposed: number;
  errorMessage: string | null;
}>;

export type ProviderScopeRefreshSummary = Readonly<{
  scanId: string;
  providersDue: number;
  providers: readonly ProviderScopeRefreshProviderResult[];
  observationsRecorded: number;
  mappingsProposed: number;
  failures: number;
}>;

export type ProviderScopeDiscoveryPorts = Readonly<{
  providerScopeMappingCommandHandlerInTransaction?: (
    db: PgQueryable,
  ) => ProviderScopeDiscoveryPorts["providerScopeMappingCommandHandler"];
  listProfileVersions: () => Promise<readonly CatalogProviderIntegrationProfileVersionRecord[]>;
  queryIntegrationOptions: (input: {
    providerKey: string;
    profileKey?: string | null;
    ingestionUnitKey?: string | null;
    queryKind: string;
    languageCode?: string | null;
    parentValue?: string | null;
    cursor?: string | null;
    limit?: number | null;
    forceRefresh?: boolean | null;
    cacheOnly?: boolean | null;
  }) => Promise<CatalogProviderOptionQueryPage>;
  providerScopeMappingCommandHandler: CommandHandler<
    ProviderScopeMappingCommand,
    ProviderScopeMappingState,
    ProviderScopeMappingEvent
  >;
  /** Proposal acceptance authors Scope Records only through Reference Record commands. */
  referenceRecordCommandHandler: CommandHandler<ReferenceRecordCommand, ReferenceRecordState, ReferenceRecordEvent>;
  /** What TCGdex's set list leaves out, read from the set itself before several sets are created. */
  readTcgdexSetFacts: TcgdexSetFactsReader;
}>;

export class ExtensionScopeObservationError extends Error {
  constructor(public readonly code: "scope-observation-target-unavailable" | "scope-observations-unavailable") {
    super(code);
    this.name = "ExtensionScopeObservationError";
  }
}

export type ProviderScopeDiscoveryServices = Readonly<{
  recordExtensionScopeObservations: TcgplayerSetNameObservationRecorder;
  processScheduledRefresh: (input: {
    context: EventStoreContext;
    now?: Date;
    triggeredBy?: string;
  }) => Promise<ProviderScopeRefreshSummary>;
  runProviderRefreshNow: (input: {
    providerKey: string;
    context: EventStoreContext;
    triggeredBy?: string;
  }) => Promise<ProviderScopeRefreshProviderResult>;
  listRefreshSchedules: () => Promise<readonly ProviderRefreshScheduleRecord[]>;
  setRefreshPaused: (input: {
    providerKey: string;
    paused: boolean;
    actor: string;
    reason?: string | null;
  }) => Promise<ProviderRefreshScheduleRecord | null>;
  listScopeObservations: (
    input?: Readonly<{
      providerKey?: string | null;
      unitKey?: string | null;
      scopeKind?: ProviderScopeObservationRecord["scopeKind"] | null;
      limit?: number;
    }>,
  ) => Promise<readonly ProviderScopeObservationRecord[]>;
  listCanonicalScopeRecordProposals: (
    input?: ScopeRecordProposalPageInput,
  ) => ReturnType<typeof listScopeRecordProposalPage>;
  acceptCanonicalScopeRecordProposal: (input: {
    proposalId: string;
    request: CanonicalScopeRecordProposalAcceptRequest;
    actor: string;
    context: EventStoreContext;
  }) => Promise<CanonicalScopeRecordProposalAcceptResult>;
  createScopesFromProposals: (input: {
    items: readonly ScopeCreationItem[];
    actor: string;
    context: EventStoreContext;
  }) => Promise<Readonly<{ ok: true; items: readonly ScopeCreationOutcome[] }> | typeof scopeCreationBusy>;
}>;

const scopeCreationBusy = {
  ok: false,
  refusal: { status: 409, code: "scope_record_proposal_creation_busy", details: {} },
} as const satisfies CanonicalScopeRecordProposalAcceptResult;

const SCHEDULED_ACTOR = "system:scheduled-provider-scope-refresh";
const MAX_OPTION_PAGES_PER_TARGET = 25;
const OBSERVATIONS_PER_TRANSACTION = 25;
const OBSERVATION_WRITE_ATTEMPTS = 3;

export function createProviderScopeDiscoveryRuntime(
  deps: CatalogRuntimeDeps & Readonly<{ extensionObservationPool?: PgTransactionalPool }>,
  ports: ProviderScopeDiscoveryPorts,
  cadenceConfig: readonly ProviderRefreshCadenceConfig[] = PROVIDER_REFRESH_CADENCE_CONFIG,
): ProviderScopeDiscoveryServices {
  const db = deps.db;
  const acceptancePorts = {
    referenceRecordCommandHandler: ports.referenceRecordCommandHandler,
    providerScopeMappingCommandHandler: ports.providerScopeMappingCommandHandler,
  };

  async function answerWhenBusy<T>(work: () => Promise<T>): Promise<T | typeof scopeCreationBusy> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof RowLeaseWaitTimeoutError || error instanceof RowLeaseLostError) return scopeCreationBusy;
      throw error;
    }
  }

  /**
   * An observation is proposed only when it is new or changed, so it is written in the transaction
   * that writes its mapping: one kept without the other would never be proposed again.
   */
  async function writeObservations(input: {
    target: ProviderScopeDiscoveryTarget;
    observations: readonly ProviderScopeObservationInput[];
    scanned: readonly ProviderScopeObservationRecord[];
    scanId: string;
    scannedAt: Date;
    context: EventStoreContext;
  }) {
    async function write(transaction: PgQueryable, writePorts: ProviderScopeDiscoveryPorts) {
      const written = await upsertProviderScopeObservations(transaction, {
        scanId: input.scanId,
        scannedAt: input.scannedAt,
        observations: input.observations,
      });
      return {
        observationCount: written.length,
        newObservationCount: written.filter((record) => record.newlyObserved).length,
        mappingsProposed: await proposeMappingsForTarget({
          db: transaction,
          ports: writePorts,
          target: input.target,
          written,
          scanned: input.scanned,
          scanId: input.scanId,
          context: input.context,
        }),
      };
    }

    const handlerInTransaction = ports.providerScopeMappingCommandHandlerInTransaction;
    const pool = deps.extensionObservationPool;
    if (!pool || !handlerInTransaction) {
      return write(db, ports);
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await recordEventsOnceKept(
          (work) => withPgTransaction(pool, work),
          (transaction: PgQueryable) =>
            write(transaction, { ...ports, providerScopeMappingCommandHandler: handlerInTransaction(transaction) }),
        );
      } catch (error) {
        // The database kept nothing of this batch, so it is written again as if for the first time.
        if (attempt === OBSERVATION_WRITE_ATTEMPTS || !isConcurrentChange(error)) throw error;
      }
    }
  }

  async function refreshProvider(input: {
    providerKey: string;
    profileVersions: readonly CatalogProviderIntegrationProfileVersionRecord[];
    scanId: string;
    context: EventStoreContext;
    triggeredBy: string;
    now: Date;
  }): Promise<ProviderScopeRefreshProviderResult> {
    let observationCount = 0;
    let newObservationCount = 0;
    let mappingsProposed = 0;

    /** Batches written before a failure stay written, so a failed run counts them too. */
    async function finish(
      status: ProviderScopeRefreshProviderResult["status"],
      errorMessage: string | null = null,
    ): Promise<ProviderScopeRefreshProviderResult> {
      const { providerKey, triggeredBy, now: turn } = input;
      const result = { providerKey, status, observationCount, newObservationCount, mappingsProposed, errorMessage };
      try {
        await recordProviderRefreshRun(db, { providerKey, status, observationCount, errorMessage, triggeredBy, turn });
        return result;
      } catch (error) {
        // The other providers' turns are taken too, so their runs still go on.
        const reason = error instanceof Error ? error.message : "unknown reason";
        return { ...result, status: "failed", errorMessage: `The refresh could not be recorded: ${reason}` };
      }
    }

    // Read one provider at a time, so a profile that cannot be read fails its own provider only.
    let targets: readonly ProviderScopeDiscoveryTarget[];
    try {
      targets = listProviderScopeDiscoveryTargets(
        input.profileVersions.filter(
          (version) => version.providerKey.trim().toLowerCase() === input.providerKey.trim().toLowerCase(),
        ),
        classifyProviderScopeDiscoveryTarget,
      );
    } catch (error) {
      return finish(
        "failed",
        `An active provider profile could not be read: ${error instanceof Error ? error.message : "unknown reason"}`,
      );
    }

    if (targets.length === 0) {
      return finish("skipped-no-targets");
    }

    try {
      const currentScanObservations = new Map<string, ProviderScopeObservationRecord[]>();
      const pendingTargets: Array<
        Readonly<{
          target: ProviderScopeDiscoveryTarget;
          observations: readonly ProviderScopeObservationInput[];
        }>
      > = [];
      const durableObservationIdentities = new Set<string>();
      const stoppedUnits = new Map<string, string>();

      for (const target of targets) {
        if (stoppedUnits.has(target.ingestionUnitKey)) {
          continue;
        }
        let parentValue: string | null = null;
        if (target.parentRequired) {
          const parentObservations = target.parentScope
            ? (currentScanObservations.get(currentScanKey(target, target.parentScope)) ?? [])
            : [];
          const parent = await resolveProviderScopeDiscoveryCascadeParent(db, { target, parentObservations });
          if (!parent) {
            continue;
          }
          parentValue = parent.parentValue;
        }

        let options: readonly ProviderScopeObservationInput[];
        try {
          options = await collectTargetOptions(ports, target, parentValue);
        } catch (error) {
          // An operator stopped this unit. The provider's other units are still refreshed.
          if (!(error instanceof CatalogIntegrationRolloutControlError)) throw error;
          stoppedUnits.set(target.ingestionUnitKey, error.message);
          continue;
        }
        assertUniqueDurableObservationIdentities(options, durableObservationIdentities);
        pendingTargets.push({ target, observations: options });
        const scanKey = currentScanKey(target, target.providerScope);
        currentScanObservations.set(scanKey, [
          ...(currentScanObservations.get(scanKey) ?? []),
          ...options.map((option) => stagedObservationRecord(option, input.scanId, input.now)),
        ]);
      }

      for (const pending of pendingTargets) {
        for (const observations of observationBatches(pending.target, pending.observations)) {
          const written = await writeObservations({
            target: pending.target,
            observations,
            scanned: currentScanObservations.get(currentScanKey(pending.target, pending.target.providerScope)) ?? [],
            scanId: input.scanId,
            scannedAt: input.now,
            context: input.context,
          });
          observationCount += written.observationCount;
          newObservationCount += written.newObservationCount;
          mappingsProposed += written.mappingsProposed;
        }
      }

      if (stoppedUnits.size > 0) {
        const reasons = [...new Set(stoppedUnits.values())].join(" ");
        return finish("failed", `${reasons} Not refreshed: ${[...stoppedUnits.keys()].join(", ")}.`);
      }
      return finish("succeeded");
    } catch (error) {
      return finish("failed", error instanceof Error ? error.message : "Provider scope refresh failed.");
    }
  }

  return {
    // Operator-extension posts replace server discovery for TCGplayer set names: one complete
    // product-line list is one scan through the existing writer and proposal seam. Absent sets
    // are not deleted; inactive sets are not recorded.
    async recordExtensionScopeObservations(input, backend = deps.extensionObservationPool, existingTransaction) {
      const target = extensionSetNameTarget(input.unitKey);
      if (!target) {
        throw new ExtensionScopeObservationError("scope-observation-target-unavailable");
      }
      const sealedUnitKey = input.unitKey.replace(":single-card:", ":sealed-product:");
      const sealedTarget = tcgplayerExtensionSealedProductUnitKeys.some((key) => key === sealedUnitKey)
        ? extensionSetNameTarget(sealedUnitKey)
        : null;
      const targets = [target, ...(sealedTarget ? [sealedTarget] : [])];
      const scanId = createId("job");
      const now = new Date();
      const triggeredBy = `operator-extension-grant:${input.provenance.grantId}`;
      const parent = String(input.productLineId);
      const providerKey = target.providerKey;
      const observations = targets.flatMap((target) =>
        input.sets
          .filter((set) => set.active)
          .map(
            (set): ProviderScopeObservationInput => ({
              providerKey: target.providerKey,
              unitKey: target.ingestionUnitKey,
              scopeKind: target.scopeKind,
              sourceQueryKind: target.queryKind,
              languageCode: target.languageCode,
              externalId: set.cleanSetName,
              label: set.name,
              parents: [parent],
              imageUrl: null,
              metadata: {
                productLineId: parent,
                setNameId: String(set.setNameId),
                categoryId: String(set.categoryId),
                cleanSetName: set.cleanSetName,
                urlName: set.urlName,
                abbreviation: set.abbreviation,
                releaseDate: set.releaseDate,
                isSupplemental: String(set.isSupplemental),
                active: String(set.active),
                grantId: input.provenance.grantId,
                creatorUserId: input.provenance.creatorUserId,
                creatorMembershipId: input.provenance.creatorMembershipId,
              },
            }),
          ),
      );

      async function write(transaction: PgQueryable, writePorts: ProviderScopeDiscoveryPorts) {
        const written = await upsertProviderScopeObservations(transaction, {
          scanId,
          scannedAt: now,
          observations,
          preserveRawIdentity: true,
        });
        let mappingsProposed = 0;
        for (const target of targets) {
          mappingsProposed += await proposeMappingsForTarget({
            db: transaction,
            ports: writePorts,
            target,
            written: written.filter((observation) => observation.unitKey === target.ingestionUnitKey),
            scanId,
            context: input.context,
            actor: triggeredBy,
          });
        }
        await recordProviderRefreshRun(transaction, {
          providerKey,
          status: "succeeded",
          observationCount: written.length,
          triggeredBy,
        });
        return {
          observationCount: written.length,
          newObservationCount: written.filter((record) => record.newlyObserved).length,
          mappingsProposed,
        };
      }

      const providerCadence = cadenceConfig.filter((cadence) => cadence.providerKey === providerKey);
      // Every statement goes through `backend` or `existingTransaction`, never the Catalog pool:
      // under the operator-session write lock, `backend` is the lock transaction's one
      // connection, and a second checkout from the same pool would wait on it.
      // Issue: https://github.com/chase-sets/chase-sets/issues/12537
      function writeInTransaction(transaction: PgQueryable) {
        const handler = ports.providerScopeMappingCommandHandlerInTransaction?.(transaction);
        if (!handler) throw new ExtensionScopeObservationError("scope-observations-unavailable");
        return write(transaction, { ...ports, providerScopeMappingCommandHandler: handler });
      }

      if (existingTransaction) {
        await reconcileProviderRefreshSchedules(existingTransaction, providerCadence);
        return writeInTransaction(existingTransaction);
      }

      try {
        if (!backend) throw new ExtensionScopeObservationError("scope-observations-unavailable");
        await reconcileProviderRefreshSchedules(backend, providerCadence);
        return await recordEventsOnceKept((work) => withPgTransaction(backend, work), writeInTransaction);
      } catch {
        // The run record carries a fixed code, never a raw exception or provider text. A lock
        // transaction that a failed statement discarded refuses it, so it is best effort there.
        await recordProviderRefreshRun(backend ?? db, {
          providerKey: target.providerKey,
          status: "failed",
          observationCount: 0,
          errorMessage: "scope-observations-unavailable",
          triggeredBy,
        }).catch(() => undefined);
        throw new ExtensionScopeObservationError("scope-observations-unavailable");
      }
    },

    async processScheduledRefresh(input) {
      const now = input.now ?? new Date();
      const triggeredBy = input.triggeredBy ?? "schedule";
      const scanId = createId("job");

      await reconcileProviderRefreshSchedules(db, cadenceConfig);
      // Before any turn is taken: a claimed provider is not due again for its whole interval.
      const profileVersions = await ports.listProfileVersions();
      const due = await claimDueProviderRefreshes(db, { now });
      if (due.length === 0) {
        return {
          scanId,
          providersDue: 0,
          providers: [],
          observationsRecorded: 0,
          mappingsProposed: 0,
          failures: 0,
        };
      }

      const providers: ProviderScopeRefreshProviderResult[] = [];
      for (const schedule of due) {
        providers.push(
          await refreshProvider({
            providerKey: schedule.providerKey,
            profileVersions,
            scanId,
            context: input.context,
            triggeredBy,
            now,
          }),
        );
      }

      return {
        scanId,
        providersDue: due.length,
        providers,
        observationsRecorded: providers.reduce((sum, provider) => sum + provider.observationCount, 0),
        mappingsProposed: providers.reduce((sum, provider) => sum + provider.mappingsProposed, 0),
        failures: providers.filter((provider) => provider.status === "failed").length,
      };
    },

    async runProviderRefreshNow(input) {
      const providerKey = input.providerKey.trim().toLowerCase();
      const now = new Date();
      const scanId = createId("job");
      await reconcileProviderRefreshSchedules(db, cadenceConfig);
      const profileVersions = await ports.listProfileVersions();

      // A manual run takes the provider's turn, so an operator kicking a provider
      // does not cause a double pull while it runs or moments later.
      const cadence = getProviderRefreshCadence(providerKey, cadenceConfig);
      await db.query(
        `UPDATE catalog_provider_refresh_schedule
         SET next_run_at = $2::timestamptz + make_interval(secs => $3 / 1000.0),
             last_run_started_at = $2::timestamptz,
             updated_at = now()
         WHERE provider_key = $1`,
        [providerKey, now.toISOString(), cadence.intervalMs],
      );

      return refreshProvider({
        providerKey,
        profileVersions,
        scanId,
        context: input.context,
        triggeredBy: input.triggeredBy ?? "manual",
        now,
      });
    },

    listRefreshSchedules: async () => {
      await reconcileProviderRefreshSchedules(db, cadenceConfig);
      return listProviderRefreshSchedules(db);
    },

    setRefreshPaused: async (input) => {
      await reconcileProviderRefreshSchedules(db, cadenceConfig);
      const existing = await getProviderRefreshSchedule(db, input.providerKey);
      if (!existing) {
        return null;
      }
      return setProviderRefreshPaused(db, input);
    },

    listScopeObservations: (input = {}) => listProviderScopeObservations(db, input),
    listCanonicalScopeRecordProposals: (input = {}) => listScopeRecordProposalPage(db, input),
    acceptCanonicalScopeRecordProposal: (input) =>
      input.request.mode === "create"
        ? answerWhenBusy(() =>
            withScopeCreationLease(db, (lease) =>
              acceptCanonicalScopeRecordProposal(deps, acceptancePorts, {
                ...input,
                confirmCreationLease: lease.confirm,
              }),
            ),
          )
        : acceptCanonicalScopeRecordProposal(deps, acceptancePorts, input),
    createScopesFromProposals: (input) =>
      answerWhenBusy(async () => ({
        ok: true as const,
        items: await createScopesFromProposals(
          deps,
          { ...acceptancePorts, readTcgdexSetFacts: ports.readTcgdexSetFacts },
          input,
        ),
      })),
  };
}

async function collectTargetOptions(
  ports: ProviderScopeDiscoveryPorts,
  target: ProviderScopeDiscoveryTarget,
  parentValue: string | null,
): Promise<readonly ProviderScopeObservationInput[]> {
  const observations: ProviderScopeObservationInput[] = [];
  let cursor: string | null = null;

  for (let pageIndex = 0; pageIndex < MAX_OPTION_PAGES_PER_TARGET; pageIndex += 1) {
    const forceRefresh = pageIndex === 0;
    const page = await ports.queryIntegrationOptions({
      providerKey: target.providerKey,
      profileKey: target.profileKey,
      ingestionUnitKey: target.ingestionUnitKey,
      queryKind: target.queryKind,
      languageCode: target.languageCode,
      parentValue,
      cursor,
      forceRefresh,
    });

    // A forced live query that fell back to cached options did not refresh the
    // provider, so the run must record the live failure rather than succeed.
    if (forceRefresh && page.cache.degraded && !page.cache.cacheOnly) {
      throw new Error(
        page.cache.diagnostics[0]?.message ?? "Provider option query fell back to cached options during refresh.",
      );
    }

    for (const item of page.items) {
      if (target.parentRequired && item.parentValue && item.parentValue !== parentValue) {
        continue;
      }
      observations.push({
        providerKey: target.providerKey,
        unitKey: target.ingestionUnitKey,
        scopeKind: target.scopeKind,
        sourceQueryKind: target.queryKind,
        languageCode: target.languageCode,
        externalId: item.value,
        label: item.label,
        parents: target.parentRequired && parentValue ? [parentValue] : item.parentValue ? [item.parentValue] : [],
        imageUrl: item.imageUrl,
        metadata: item.metadata,
      });
    }

    if (!page.page.hasMore || !page.page.nextCursor) {
      break;
    }
    cursor = page.page.nextCursor;
  }

  return observations;
}

/** Bounded, so one transaction stays short. A product line is matched against its whole list, which stays together. */
function observationBatches(
  target: ProviderScopeDiscoveryTarget,
  observations: readonly ProviderScopeObservationInput[],
): readonly (readonly ProviderScopeObservationInput[])[] {
  if (target.providerScope === "product-line/category") {
    return [observations];
  }
  const batches: (readonly ProviderScopeObservationInput[])[] = [];
  for (let start = 0; start < observations.length; start += OBSERVATIONS_PER_TRANSACTION) {
    batches.push(observations.slice(start, start + OBSERVATIONS_PER_TRANSACTION));
  }
  return batches;
}

function assertUniqueDurableObservationIdentities(
  observations: readonly ProviderScopeObservationInput[],
  seenIdentities: Set<string>,
): void {
  for (const observation of observations) {
    const identity = durableObservationIdentity(observation);
    if (seenIdentities.has(identity)) {
      throw new Error(`Duplicate Provider Scope Observation identity '${identity}'.`);
    }
    seenIdentities.add(identity);
  }
}

function durableObservationIdentity(observation: ProviderScopeObservationInput): string {
  return JSON.stringify(normalizedDurableObservationIdentity(observation));
}

function normalizedDurableObservationIdentity(
  observation: ProviderScopeObservationInput,
): readonly [string, string, ProviderScopeObservationInput["scopeKind"], string, string] {
  return [
    observation.providerKey.trim().toLowerCase(),
    observation.unitKey.trim().toLowerCase(),
    observation.scopeKind,
    observation.languageCode.trim().toLowerCase(),
    observation.externalId.trim(),
  ];
}

function stagedObservationRecord(
  observation: ProviderScopeObservationInput,
  scanId: string,
  scannedAt: Date,
): ProviderScopeObservationRecord {
  const [providerKey, unitKey, scopeKind, languageCode, externalId] = normalizedDurableObservationIdentity(observation);
  const timestamp = scannedAt.toISOString();
  return {
    ...observation,
    providerKey,
    unitKey,
    scopeKind,
    languageCode,
    externalId,
    scanId,
    scannedAt: timestamp,
    firstObservedAt: timestamp,
    observationHash: "unpersisted-current-scan-observation",
    newlyObserved: false,
    changed: false,
  };
}

function currentScanKey(
  target: Pick<ProviderScopeDiscoveryTarget, "providerKey" | "ingestionUnitKey">,
  providerScope: ProviderScopeDiscoveryTarget["providerScope"],
): string {
  return `${target.providerKey}:${target.ingestionUnitKey}:${providerScope}`;
}

function extensionSetNameTarget(unitKey: string): ProviderScopeDiscoveryTarget | null {
  const providerKey = "tcgplayer";
  const providerScope = "set-name";
  let productDomain: string;
  try {
    productDomain = parseCatalogIntegrationUnitKey(unitKey).productDomain;
  } catch {
    return null;
  }
  const classification = classifyProviderScopeDiscoveryTarget({ productDomain, providerScope });
  const profile = catalogProviderIntegrationProfileVersions.find(
    (version) =>
      version.providerKey === providerKey &&
      version.active &&
      version.lifecycle === "active" &&
      catalogProviderProfileVersionIngestionUnitKey(version) === unitKey,
  );
  if (!classification || !profile) {
    return null;
  }
  return {
    providerKey,
    profileKey: profile.profileKey,
    ingestionUnitKey: unitKey,
    productDomain: classification.productDomain,
    queryKind: "set-names",
    providerScope,
    parentScope: "product-line/category",
    parentRequired: true,
    scopeKind: classification.scopeKind,
    languageCode: "en",
  };
}

async function proposeMappingsForTarget(input: {
  db: CatalogRuntimeDeps["db"];
  ports: ProviderScopeDiscoveryPorts;
  target: ProviderScopeDiscoveryTarget;
  written: readonly ProviderScopeObservationRecord[];
  scanned?: readonly ProviderScopeObservationRecord[];
  scanId: string;
  context: EventStoreContext;
  actor?: string;
}): Promise<number> {
  const candidates = await matchScopeObservationsToScopeRecords(input.db, {
    target: input.target,
    observations: input.written,
    scanned: input.scanned,
    scanId: input.scanId,
  });

  let proposed = 0;
  for (const { candidate } of candidates) {
    const result = await input.ports.providerScopeMappingCommandHandler({
      streamId: providerScopeMappingStreamId(candidate),
      command: { type: "ProposeProviderScopeMapping", candidate, actor: input.actor ?? SCHEDULED_ACTOR },
      context: input.context,
    });
    proposed += result.newEvents.length;
  }
  return proposed;
}
