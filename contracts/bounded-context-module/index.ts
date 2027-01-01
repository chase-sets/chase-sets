import type {
  EventPayloadMap,
  ProjectionHandlerSet,
  ProjectionErrorPolicy,
  ProjectionRunContext,
  ProjectorHandlerContext,
  ProjectorHandlerMap,
  ProjectorRunResult,
} from "@chase-sets/event-core/projector";
import type { LinkParameterSchema } from "./link-intents";
import type { TransportEvent, TypedTransportEvent } from "@chase-sets/event-core/transport";
export type * from "./link-intents";

export type WorkerRunner<TProjectionStatus = never> = Readonly<{
  name: string;
  kind: "projector" | "projection-group" | "subscription" | "job";
  /**
   * Overrides the single-flight lease identity for this runner. Defaults to
   * `${kind}:${name}`. Use this when two runners that share a `name` (for
   * stable observability/metrics) must NOT share one platform-wide lease
   * because they cover different work scopes. The projection wake lane runners
   * set this to their hosted-context cohort so a lane held by a worker that
   * does not host a given target context can never starve that context's
   * intents platform-wide (see `createProjectionWakeSchedulerRunners`).
   */
  leaseName?: string;
  runOnce: (context?: ProjectionRunContext) => Promise<ProjectorRunResult>;
  priority?: () => bigint | number;
  /** The time in epoch milliseconds before which the loop does not choose this runner. */
  notBefore?: () => number;
  rescheduleOnCompletion?: (result: ProjectorRunResult) => boolean;
  /**
   * Reserved-capacity runners belong to the loop's critical class: only they
   * may occupy the loop's reserved slots (`reservedRunnerSlots`), which fill
   * before the shared slots on every scheduling pass. Beyond the reservation
   * they compete fairly in the shared rotation. Hot-lane wake runners use
   * this so critical read-after-write wakes are not starved by standard/bulk
   * passes.
   */
  reservedCapacity?: boolean;
  /**
   * Refreshes this runner's cached backlog so a subsequent `priority()` call
   * reflects the live source head. The loop invokes this on idle runners whose
   * cached `priority()` reads 0 so a group that fell behind WITHOUT running
   * (e.g. backlog appended during a wake-relay outage, which leaves no wake
   * intent and no runner pass to update the cache) surfaces a positive
   * priority and re-enters the fair rotation instead of starving behind an
   * always-positive high-backlog group (the discovery cascade). Read-only: it
   * must never process events, acquire the run lease, or advance a checkpoint,
   * so exactly-once and the idle-lease yield stay intact.
   */
  refreshPriority?: () => Promise<void>;
  /**
   * Asks cheaply whether a run would find work. A loop asks once a poll while the runner is idle,
   * and on a yes starts it ahead of the round, at most once between two of its own turns. So a
   * yes that a run cannot act on takes no turns away from the others, and a no, a slow answer or
   * a failure only leaves the runner to its own turn.
   */
  hasWork?: () => Promise<boolean>;
  projectionStatusSnapshot?: () => TProjectionStatus;
  /**
   * See BcProjectionGroupDeclaration.independentSources. A pass that ends because an event
   * waits for another projection keeps such a runner away no longer each time.
   */
  independentSources?: boolean;
}>;

export type ScheduledJobDeclaration = Readonly<{
  id: string;
  runnerExport: string;
  group: "jobs" | "inventory-jobs" | "dispatch" | "scheduled";
  order: number;
  runtimeProfiles: readonly ("landing" | "proof" | "public")[];
  schedule: Readonly<
    | { kind: "interval"; intervalMs: number }
    | { kind: "configured-interval"; configKey: string }
    | { kind: "durable"; laneCount: number | string }
    | { kind: "dispatch" }
  >;
  lockScope: string;
}>;

export type ScheduledJobManifestDeclaration = Omit<ScheduledJobDeclaration, "group" | "runtimeProfiles" | "schedule"> &
  Readonly<{
    group: string;
    runtimeProfiles: readonly string[];
    schedule: Readonly<{ kind: string; intervalMs?: number; configKey?: string; laneCount?: string | number }>;
  }>;

export function normalizeScheduledJobs(
  contextName: string,
  jobs: readonly ScheduledJobManifestDeclaration[],
): readonly ScheduledJobDeclaration[] {
  return jobs.map((job) => {
    const label = `${contextName}/${job.id}`;
    if (
      typeof job.id !== "string" ||
      !job.id.trim() ||
      typeof job.runnerExport !== "string" ||
      !job.runnerExport.trim() ||
      !Number.isFinite(job.order) ||
      typeof job.lockScope !== "string" ||
      !job.lockScope.trim() ||
      !["jobs", "inventory-jobs", "dispatch", "scheduled"].includes(job.group) ||
      !Array.isArray(job.runtimeProfiles) ||
      !job.runtimeProfiles.length ||
      job.runtimeProfiles.some((profile) => !["landing", "proof", "public"].includes(profile))
    ) {
      throw new Error(`${label}: invalid scheduled job declaration`);
    }
    const schedule = job.schedule;
    if (
      !schedule ||
      !(
        schedule.kind === "dispatch" ||
        (schedule.kind === "interval" &&
          typeof schedule.intervalMs === "number" &&
          Number.isFinite(schedule.intervalMs) &&
          schedule.intervalMs > 0) ||
        (schedule.kind === "configured-interval" &&
          typeof schedule.configKey === "string" &&
          schedule.configKey.length > 0) ||
        (schedule.kind === "durable" &&
          ((typeof schedule.laneCount === "string" && schedule.laneCount.trim().length > 0) ||
            (typeof schedule.laneCount === "number" && Number.isInteger(schedule.laneCount) && schedule.laneCount > 0)))
      )
    ) {
      throw new Error(`${label}: invalid schedule`);
    }
    return job as ScheduledJobDeclaration;
  });
}

/**
 * Framework-agnostic contract for a bounded-context module.
 *
 * Context packages expose either a `module` constant or a module factory for
 * cases that require runtime configuration.
 */
export type BcProjectionHandlerSet = ProjectionHandlerSet;

export type BcEventPayload = TransportEvent["data"];

export type BcEventSubscriptionHandlerEvent<
  TPayload extends BcEventPayload = BcEventPayload,
  TEventType extends string = string,
> = Readonly<TypedTransportEvent<TPayload, TEventType>>;

export type BcEventSubscriptionHandler<
  TPayload extends BcEventPayload = BcEventPayload,
  TEventType extends string = string,
> = {
  handle(
    event: BcEventSubscriptionHandlerEvent<TPayload, TEventType>,
    context?: ProjectorHandlerContext,
  ): Promise<void>;
}["handle"];

export type BcEventSubscriptionHandlerMap<TEventPayloads extends EventPayloadMap = EventPayloadMap> = Readonly<{
  [TEventType in keyof TEventPayloads & string]?: BcEventSubscriptionHandler<TEventPayloads[TEventType], TEventType>;
}>;

export function defineEventSubscriptionHandlers<TEventPayloads extends EventPayloadMap>(
  handlers: BcEventSubscriptionHandlerMap<TEventPayloads>,
): BcEventSubscriptionHandlerMap<TEventPayloads> {
  return handlers;
}

export function defineEventReactionHandlers<TEventPayloads extends EventPayloadMap>(
  handlers: BcEventSubscriptionHandlerMap<TEventPayloads>,
): BcEventSubscriptionHandlerMap<TEventPayloads> {
  return handlers;
}

export type BcRouteType = "route" | "index";
export type BcRoutePlacement = "root" | "layout";

export type BcRouteModule = Readonly<{
  readonly routeId: string;
  readonly routePath: string;
  readonly fileExport: string;
  readonly routeType: BcRouteType;
  readonly sourceContext: string;
  readonly linkParameters?: LinkParameterSchema;
  readonly placement?: BcRoutePlacement;
  readonly section?: string;
}>;

/**
 * A contributed route's metadata without a route module, for a host that
 * serves the route outside TypeScript. Owners keep publishing its path,
 * authorization and canonical-link metadata.
 */
export type BcRouteMetadata = Readonly<
  Omit<BcRouteModule, "fileExport"> & {
    readonly fileExport?: never;
  }
>;

export type BcContributedRoute = BcRouteModule | BcRouteMetadata;

export type RouteDelivery = "portable" | "web-resource-only" | "server-only";

export type RouteAuthorization = Readonly<
  | {
      readonly kind: "public";
    }
  | {
      readonly kind: "authenticated";
      readonly requiredPermissions: readonly string[];
    }
>;

export type RouteCanonicalLinkIntent = Readonly<
  | {
      readonly kind: "route-derived";
    }
  | {
      readonly kind: "not-applicable";
      readonly reason: string;
    }
>;

export type RouteAvailability = Readonly<{
  readonly web: true;
  readonly mobile: boolean;
}>;

export type PortableDataOperations = Readonly<{
  readonly load: true;
  readonly mutation: boolean;
}>;

export type UnsupportedMobileRoute = Readonly<{
  readonly owner: string;
  readonly followUp: string;
  readonly reason: string;
}>;

export type BcPortableRouteModule = BcRouteMetadata &
  Readonly<{
    readonly delivery: "portable";
    readonly authorization: RouteAuthorization;
    readonly canonicalLink: RouteCanonicalLinkIntent;
    readonly availability: Readonly<{ web: true; mobile: true }>;
    readonly pageComponentExport?: never;
    readonly portableDataOperations: PortableDataOperations;
    readonly unsupportedMobile?: never;
  }>;

export type BcServerOnlyRouteModule = BcRouteMetadata &
  Readonly<{
    readonly delivery: "server-only";
    readonly authorization: RouteAuthorization;
    readonly canonicalLink: RouteCanonicalLinkIntent;
    readonly availability: Readonly<{ web: true; mobile: false }>;
    readonly pageComponentExport?: never;
    readonly portableDataOperations?: never;
    readonly unsupportedMobile: UnsupportedMobileRoute;
  }>;

export type BcWebResourceOnlyRouteModule = BcRouteMetadata &
  Readonly<{
    readonly delivery: "web-resource-only";
    readonly authorization: RouteAuthorization;
    readonly canonicalLink: RouteCanonicalLinkIntent;
    readonly availability: Readonly<{ web: true; mobile: false }>;
    readonly pageComponentExport?: never;
    readonly portableDataOperations?: never;
    readonly unsupportedMobile: UnsupportedMobileRoute;
  }>;

export type BcUnsupportedRouteModule = Readonly<BcServerOnlyRouteModule | BcWebResourceOnlyRouteModule>;

export type BcMarketplaceRouteModule = Readonly<BcPortableRouteModule | BcUnsupportedRouteModule>;

export type PortableRouteInput = Readonly<{
  readonly url: URL;
  readonly params: Readonly<Record<string, string | undefined>>;
}>;

export type PortableRouteMutationInput = PortableRouteInput &
  Readonly<{
    readonly formData: FormData;
  }>;

export type PortableRouteOutcome<TData = unknown, TValidationError = unknown> = Readonly<
  | { kind: "data"; data: TData }
  | { kind: "validation-error"; error: TValidationError }
  | { kind: "navigate"; to: string; replace?: boolean }
  | { kind: "unauthorized" }
  | { kind: "forbidden"; requiredPermissions: readonly string[] }
  | { kind: "not-found" }
  | { kind: "transient-error"; retryAfterMs?: number }
  | { kind: "client-upgrade-required"; minimumContractVersion: number; destination: string }
>;

export type PortableRouteOperationContext<TFetch> = Readonly<{
  readonly apiOrigin: string;
  readonly fetch: TFetch;
}>;

export type PortableRouteLoadOperation<TFetch, TData = unknown> = (
  input: PortableRouteInput,
  context: PortableRouteOperationContext<TFetch>,
) => Promise<PortableRouteOutcome<TData>>;

export type PortableRouteMutationOperation<TFetch, TData = unknown, TValidationError = unknown> = (
  input: PortableRouteMutationInput,
  context: PortableRouteOperationContext<TFetch>,
) => Promise<PortableRouteOutcome<TData, TValidationError>>;

export type PortableRouteModule<
  TFetch,
  TPageComponent = unknown,
  TData = unknown,
  TMutationData = unknown,
  TValidationError = unknown,
> = Readonly<{
  readonly routeId: string;
  readonly pageComponent: TPageComponent;
  readonly load: PortableRouteLoadOperation<TFetch, TData>;
  readonly mutate?: PortableRouteMutationOperation<TFetch, TMutationData, TValidationError>;
}>;

export type PortableContextRegistryEntry<
  TFetch,
  TPortableRoutes extends readonly PortableRouteModule<TFetch>[] = readonly PortableRouteModule<TFetch>[],
> = Readonly<{
  readonly contextName: string;
  readonly manifest: Readonly<{
    readonly deployableContributions?: readonly BcDeployableContribution[];
  }>;
  readonly portableRoutes: TPortableRoutes;
}>;

export type BcDeployableContribution = Readonly<{
  readonly deployable: string;
  readonly routes: readonly BcContributedRoute[];
}>;

export type BcShellContributionSlot = "primary-nav" | "top-nav" | "bottom-nav" | "account-menu";
export type BcShellContributionVisibility = "always" | "signed-in" | "signed-out";

export type BcShellContributionItemBase = Readonly<{
  readonly key: string;
  readonly label: string;
  readonly labelKey?: string;
  readonly icon: string;
  readonly order: number;
  readonly visibility: BcShellContributionVisibility;
  readonly requiredPermissions: readonly string[];
  /** Defaults to all; an empty permission list passes in either mode. */
  readonly requiredPermissionsMatch?: "all" | "any";
  readonly parentKey?: string;
  readonly placement?: "primary" | "utility";
  readonly packingPriority?: number;
  readonly excludedRoleKeys?: readonly string[];
  readonly badge?: Readonly<{
    valueKey: string;
    max: number;
    hideWhenEmptyForSignedOut: boolean;
  }>;
}>;

export type BcShellContributionItem = BcShellContributionItemBase &
  Readonly<
    | {
        readonly activation: "action";
        readonly href?: never;
        readonly children?: never;
        readonly activePathPatterns?: never;
      }
    | {
        readonly activation: "route";
        readonly href: string;
        readonly children?: never;
        readonly activePathPatterns?: readonly string[];
      }
    | {
        readonly activation?: undefined;
        readonly activePathPatterns?: readonly string[];
        readonly href: string;
        readonly children?: readonly BcShellContributionItem[];
      }
    | {
        readonly activation?: undefined;
        readonly activePathPatterns?: readonly string[];
        readonly href?: string;
        readonly children: readonly BcShellContributionItem[];
      }
  >;

export type BcShellContribution = BcShellContributionItem &
  Readonly<{
    readonly deployable: string;
    readonly slot: BcShellContributionSlot;
    readonly placements?: readonly BcShellContributionSlot[];
    readonly section?: string;
  }>;

export type BcHostPort = Readonly<{
  readonly portName: string;
}>;

export type BcApiMountKind = "primary" | "additional";

export type BcReadFreshnessDependency = Readonly<
  | {
      projectionName: string;
      readModelTable?: never;
      targetContextName?: string;
    }
  | {
      readModelTable: string;
      projectionName?: never;
      targetContextName?: string;
    }
>;

export type BcReadFreshnessRoute = Readonly<{
  readonly routePath: string;
  readonly methods?: readonly ("GET" | "HEAD")[];
  /** A hint cannot select a different context's checkpoints on this literal route. */
  readonly useServingContext?: true;
  readonly dependencies: readonly BcReadFreshnessDependency[];
}>;

export type BcApiMount = Readonly<{
  readonly mountPath: string;
  readonly kind: BcApiMountKind;
  readonly requiresAuth: boolean;
  readonly readFreshnessRoutes?: readonly BcReadFreshnessRoute[];
}>;

export type BcMcpToolDeclaration = Readonly<{
  readonly name: string;
  readonly ownerSlice?: string;
}>;

export type BcMcpResourceDeclaration = Readonly<{
  readonly uriTemplate: string;
  readonly ownerSlice?: string;
}>;

export type BcMcpCapabilities = Readonly<{
  readonly tools?: readonly BcMcpToolDeclaration[];
  readonly resources?: readonly BcMcpResourceDeclaration[];
}>;

export type BcAgentCoverageExemptionCode =
  | "sign-in-flow"
  | "navigation-only"
  | "human-presence-required"
  | "file-upload";

/**
 * How operators reach one admin-web route through MCP: the tools that cover
 * it (at least one), a closed exemption code with its note, or the `#N` issue
 * that owns the gap. The admin-web Agent Coverage guard enforces the shape.
 */
export type BcAgentCoverageDeclaration = Readonly<
  | { readonly tools: readonly string[] }
  | { readonly exempt: BcAgentCoverageExemptionCode; readonly note: string; readonly tools: readonly string[] }
  | { readonly pending: string }
>;

/** Keyed by the `routeId` of each admin-web route this context contributes. */
export type BcAgentCoverage = Readonly<Record<string, BcAgentCoverageDeclaration>>;

export type BcMcpHandlers<TToolHandler = unknown, TResourceHandler = unknown> = Readonly<{
  readonly toolHandlers?: Readonly<Record<string, TToolHandler>>;
  readonly resourceHandlers?: Readonly<Record<string, TResourceHandler>>;
}>;

type BcAccountCapabilityDeclarationBase = Readonly<{
  readonly key: string;
  readonly description: string;
}>;

export type BcBooleanAccountCapabilityDeclaration = BcAccountCapabilityDeclarationBase &
  Readonly<{
    readonly kind: "boolean";
    readonly defaultValue: boolean;
  }>;

export type BcLimitAccountCapabilityDeclaration = BcAccountCapabilityDeclarationBase &
  Readonly<{
    readonly kind: "limit";
    readonly defaultValue: number;
  }>;

export type BcTierAccountCapabilityDeclaration = BcAccountCapabilityDeclarationBase &
  Readonly<{
    readonly kind: "tier";
    readonly allowedValues: readonly string[];
    readonly defaultValue: string;
  }>;

export type BcAccountCapabilityDeclaration = Readonly<
  BcBooleanAccountCapabilityDeclaration | BcLimitAccountCapabilityDeclaration | BcTierAccountCapabilityDeclaration
>;

export type BcAnonymousRoute = Readonly<{
  readonly routePath: string;
  readonly methods: readonly string[];
  readonly match?: "exact" | "prefix";
}>;

export type BcEventSubscriptionDeclaration = Readonly<{
  /** Defer the whole non-required projection group when this declared host port is absent. */
  readonly deferUntilHostPort?: string;
  readonly sourceContextName: string;
  readonly projectionName: string;
  readonly subscriptionVersion: number;
  readonly subscriptionName?: string;
  readonly filterToEventTypes?: boolean;
  readonly projectionHandlerSetNames: readonly string[];
  readonly sourceContextMount?: BcSourceContextMount;
  readonly eventTypes?: readonly string[];
  readonly streamPrefixes?: readonly string[];
  readonly errorPolicy?: ProjectionErrorPolicy;
  readonly batchSize?: number;
  readonly checkpointBatchSize?: number;
  readonly projectionTransactionTimeoutMs?: number;
  readonly projectionStatementTimeoutMs?: number;
  /**
   * How long a single event may stay stuck (failing to apply) before the runtime
   * quarantines it as poison so the checkpoint can advance. Guards against an
   * event whose projection work can never fit its transaction budget silently
   * stalling the whole projection forever. `0`/omitted uses the runtime default.
   */
  readonly projectionTransactionBudgetEscalationMs?: number;
  /**
   * Maximum number of dependent rows this projection's cascade may refresh in one
   * event transaction before the runtime commits the chunk and resumes the same
   * event on a later pass. Bounds fan-out so a structural event cannot exceed its
   * transaction budget. Omitted/`0` uses the runtime default. When both this
   * setting and `checkpointBatchSize > 1` are explicit, the runtime tries a
   * batch first and retries in per-event transactions if a cascade cannot fit.
   */
  readonly projectionCascadeChunkSize?: number;
  readonly order?: number;
  /**
   * Applied only by the native projection host. The context registers no
   * TypeScript handlers for it (its registration returns an empty map), and the
   * runtime refuses to apply, retry or reset it; it still reads its status.
   */
  readonly nativeHost?: boolean;
}>;

export const BC_SOURCE_CONTEXT_MOUNTS = ["required", "when-mounted", "when-all-sources-mounted"] as const;
export type BcSourceContextMount = (typeof BC_SOURCE_CONTEXT_MOUNTS)[number];

export type BcSubscriptionHandlerKind = "projection" | "reaction";

/**
 * A reaction declares which facts it consumes and which handler set runs. It
 * carries no retry or idempotency setting; its only failure setting is the
 * optional `errorPolicy` it shares with projections.
 *
 * - Failure follows the subscription `errorPolicy`, which defaults to
 *   `strict-per-stream`: the first poison (non-transient) event blocks its
 *   stream, later events on that stream are deferred, other streams keep
 *   draining, and a retry replays the blocked stream from its first blocked
 *   version. A transient failure halts the reaction at that event, which is
 *   retried on the next pass.
 * - The applied ledger skips already-applied events on redelivery.
 * - The handler author owns idempotency of the dispatched command.
 */
export type BcEventReactionDeclaration = Readonly<{
  readonly sourceContextName: string;
  readonly reactionName: string;
  readonly subscriptionVersion: number;
  readonly subscriptionName?: string;
  readonly filterToEventTypes?: boolean;
  readonly reactionHandlerSetNames: readonly string[];
  readonly sourceContextMount?: BcSourceContextMount;
  readonly eventTypes?: readonly string[];
  readonly streamPrefixes?: readonly string[];
  readonly errorPolicy?: ProjectionErrorPolicy;
  readonly order?: number;
}>;

export const BC_PROJECTION_GROUP_RESET_STRATEGIES = [
  "replay-only",
  "append-only-no-reset",
  "truncate-owned-tables",
  "generation-cutover",
] as const;
export type BcProjectionGroupResetStrategy = (typeof BC_PROJECTION_GROUP_RESET_STRATEGIES)[number];

export type BcProjectionGroupDeclaration = Readonly<{
  readonly projectionName: string;
  readonly handlerKind?: BcSubscriptionHandlerKind;
  readonly projectionRevision?: number;
  readonly sourceContextNames: readonly string[];
  readonly sourceContextMount?: BcSourceContextMount;
  readonly optionalSourceContextNames?: readonly string[];
  readonly ownedTables: readonly string[];
  readonly sideEffectOnly?: boolean;
  /**
   * The sources do not build on each other: each handler waits for what it reads itself. One
   * that cannot go on, because an event waits for another projection or has blocked its
   * stream, does not hold back those after it. Without it a pass ends there.
   */
  readonly independentSources?: boolean;
  readonly resetStrategy?: BcProjectionGroupResetStrategy;
  readonly requiredDuringBootstrap?: boolean;
}>;

export const BC_RUNTIME_PROFILES = ["landing", "proof", "public"] as const;
export type BcRuntimeProfile = (typeof BC_RUNTIME_PROFILES)[number];
export type BcApiRuntimeProfile = BcRuntimeProfile;
export type BcWorkerRuntimeProfile = BcRuntimeProfile;

type BcEventSubscriptionManifestDeclaration = Omit<BcEventSubscriptionDeclaration, "sourceContextMount"> &
  Readonly<{
    readonly sourceContextMount?: string;
  }>;

type BcEventReactionManifestDeclaration = Omit<BcEventReactionDeclaration, "sourceContextMount"> &
  Readonly<{
    readonly sourceContextMount?: string;
  }>;

type BcProjectionGroupManifestDeclaration = Omit<BcProjectionGroupDeclaration, "sourceContextMount" | "resetStrategy"> &
  Readonly<{
    readonly sourceContextMount?: string;
    readonly resetStrategy?: string;
  }>;

export type BcEventSubscription = Readonly<{
  readonly subscriptionName: string;
  readonly handlerKind?: BcSubscriptionHandlerKind;
  readonly sourceContextName: string;
  readonly sourceContextMount?: BcSourceContextMount;
  readonly projectionName: string;
  readonly reactionName?: string;
  readonly subscriptionVersion: number;
  readonly handlers: ProjectorHandlerMap;
  /** Runtime-derived from the matching local projection handler set. */
  readonly inlineApply?: boolean;
  readonly eventTypes?: readonly string[] | undefined;
  readonly streamPrefixes?: readonly string[] | undefined;
  readonly errorPolicy?: ProjectionErrorPolicy | undefined;
  readonly batchSize?: number | undefined;
  readonly checkpointBatchSize?: number | undefined;
  readonly projectionTransactionTimeoutMs?: number | undefined;
  readonly projectionStatementTimeoutMs?: number | undefined;
  readonly projectionTransactionBudgetEscalationMs?: number | undefined;
  readonly projectionCascadeChunkSize?: number | undefined;
  readonly order?: number | undefined;
  /** See BcEventSubscriptionDeclaration.nativeHost. */
  readonly nativeHost?: boolean;
}>;

export type BcContextManifest = Readonly<{
  readonly contextName: string;
  readonly hostPorts?: readonly BcHostPort[];
  readonly scheduledJobs?: readonly ScheduledJobDeclaration[];
  readonly apiBasePath: string;
  readonly streamPrefix: string;
  readonly apiMounts?: readonly BcApiMount[];
  readonly anonymousRoutes?: readonly BcAnonymousRoute[];
  readonly mcpCapabilities?: BcMcpCapabilities;
  readonly agentCoverage?: BcAgentCoverage;
  readonly accountCapabilities?: readonly BcAccountCapabilityDeclaration[];
  readonly eventSubscriptions?: readonly BcEventSubscriptionDeclaration[];
  readonly eventReactions?: readonly BcEventReactionDeclaration[];
  readonly projectionGroups?: readonly BcProjectionGroupDeclaration[];
  readonly apiRuntimeProfiles?: readonly BcApiRuntimeProfile[];
  readonly workerRuntimeProfiles?: readonly BcWorkerRuntimeProfile[];
}>;

export type BcContextManifestInput = Omit<
  BcContextManifest,
  | "apiMounts"
  | "anonymousRoutes"
  | "accountCapabilities"
  | "eventSubscriptions"
  | "eventReactions"
  | "projectionGroups"
  | "apiRuntimeProfiles"
  | "workerRuntimeProfiles"
  | "scheduledJobs"
> &
  Readonly<{
    readonly apiMounts?: readonly unknown[];
    readonly anonymousRoutes?: readonly unknown[];
    readonly accountCapabilities?: readonly unknown[];
    readonly eventSubscriptions?: readonly BcEventSubscriptionManifestDeclaration[];
    readonly eventReactions?: readonly BcEventReactionManifestDeclaration[];
    readonly projectionGroups?: readonly BcProjectionGroupManifestDeclaration[];
    readonly apiRuntimeProfiles?: readonly string[];
    readonly workerRuntimeProfiles?: readonly string[];
    readonly scheduledJobs?: readonly ScheduledJobManifestDeclaration[];
  }>;

export function defineBoundedContextManifest(manifest: BcContextManifestInput): BcContextManifest {
  return normalizeContextManifest(manifest);
}

export type BcEventSubscriptionHandlerMapBuilder<TEventPayloads extends EventPayloadMap = EventPayloadMap> = (
  declaration: BcEventSubscriptionDeclaration,
) => ProjectorHandlerMap | BcEventSubscriptionHandlerMap<TEventPayloads>;

export type BcEventSubscriptionHandlerRegistration<TEventPayloads extends EventPayloadMap = EventPayloadMap> =
  BcEventSubscriptionHandlerMapBuilder<TEventPayloads>;

export type BcEventSubscriptionHandlerRegistrations<TEventPayloads extends EventPayloadMap = EventPayloadMap> =
  Readonly<Record<string, BcEventSubscriptionHandlerRegistration<TEventPayloads>>>;

export type BuildEventSubscriptionsFromManifestInput<TEventPayloads extends EventPayloadMap = EventPayloadMap> =
  Readonly<{
    contextName: string;
    manifest: Pick<BcContextManifestInput, "eventSubscriptions">;
    handlers: BcEventSubscriptionHandlerRegistrations<TEventPayloads>;
  }>;

export function buildEventSubscriptionsFromManifest<TEventPayloads extends EventPayloadMap = EventPayloadMap>({
  contextName,
  manifest,
  handlers,
}: BuildEventSubscriptionsFromManifestInput<TEventPayloads>): readonly BcEventSubscription[] {
  const declarations = manifest.eventSubscriptions ?? [];

  return Object.entries(handlers).map(([subscriptionKey, registration]) => {
    const { sourceContextName, projectionName } = parseEventSubscriptionKey(subscriptionKey);
    const declaration = declarations.find(
      (entry) => entry.sourceContextName === sourceContextName && entry.projectionName === projectionName,
    );

    if (!declaration) {
      throw new Error(
        `Context '${contextName}' is missing an eventSubscriptions declaration for '${sourceContextName}' -> '${projectionName}'.`,
      );
    }

    const normalizedDeclaration = normalizeEventSubscriptionDeclaration(contextName, declaration);
    const handlerMap = coerceProjectorHandlerMap(registration(normalizedDeclaration));
    const nativeHost = normalizedDeclaration.nativeHost === true;
    if (nativeHost && Object.keys(handlerMap).length > 0) {
      throw new Error(
        `Context '${contextName}' registers TypeScript handlers for '${sourceContextName}' -> '${projectionName}', which only the native projection host applies.`,
      );
    }

    return {
      subscriptionName: normalizedDeclaration.subscriptionName ?? defaultSubscriptionName(contextName, projectionName),
      handlerKind: "projection",
      sourceContextName: normalizedDeclaration.sourceContextName,
      ...(normalizedDeclaration.sourceContextMount
        ? { sourceContextMount: normalizedDeclaration.sourceContextMount }
        : {}),
      projectionName: normalizedDeclaration.projectionName,
      subscriptionVersion: normalizedDeclaration.subscriptionVersion,
      handlers:
        (normalizedDeclaration.filterToEventTypes ?? false)
          ? selectEventSubscriptionHandlers(handlerMap, normalizedDeclaration.eventTypes)
          : handlerMap,
      eventTypes: normalizedDeclaration.eventTypes,
      streamPrefixes: normalizedDeclaration.streamPrefixes,
      errorPolicy: normalizedDeclaration.errorPolicy,
      batchSize: normalizedDeclaration.batchSize,
      checkpointBatchSize: normalizedDeclaration.checkpointBatchSize,
      projectionTransactionTimeoutMs: normalizedDeclaration.projectionTransactionTimeoutMs,
      projectionStatementTimeoutMs: normalizedDeclaration.projectionStatementTimeoutMs,
      projectionTransactionBudgetEscalationMs: normalizedDeclaration.projectionTransactionBudgetEscalationMs,
      projectionCascadeChunkSize: normalizedDeclaration.projectionCascadeChunkSize,
      order: normalizedDeclaration.order,
      ...(nativeHost ? { nativeHost: true } : {}),
    };
  });
}

export type BcEventReactionHandlerMapBuilder<TEventPayloads extends EventPayloadMap = EventPayloadMap> = (
  declaration: BcEventReactionDeclaration,
) => ProjectorHandlerMap | BcEventSubscriptionHandlerMap<TEventPayloads>;

export type BcEventReactionHandlerRegistration<TEventPayloads extends EventPayloadMap = EventPayloadMap> =
  BcEventReactionHandlerMapBuilder<TEventPayloads>;

export type BcEventReactionHandlerRegistrations<TEventPayloads extends EventPayloadMap = EventPayloadMap> = Readonly<
  Record<string, BcEventReactionHandlerRegistration<TEventPayloads>>
>;

export type BuildEventReactionsFromManifestInput<TEventPayloads extends EventPayloadMap = EventPayloadMap> = Readonly<{
  contextName: string;
  manifest: Pick<BcContextManifestInput, "eventReactions">;
  handlers: BcEventReactionHandlerRegistrations<TEventPayloads>;
}>;

export function buildEventReactionsFromManifest<TEventPayloads extends EventPayloadMap = EventPayloadMap>({
  contextName,
  manifest,
  handlers,
}: BuildEventReactionsFromManifestInput<TEventPayloads>): readonly BcEventSubscription[] {
  const declarations = manifest.eventReactions ?? [];

  return Object.entries(handlers).map(([reactionKey, registration]) => {
    const { sourceContextName, reactionName } = parseEventReactionKey(reactionKey);
    const declaration = declarations.find(
      (entry) => entry.sourceContextName === sourceContextName && entry.reactionName === reactionName,
    );

    if (!declaration) {
      throw new Error(
        `Context '${contextName}' is missing an eventReactions declaration for '${sourceContextName}' -> '${reactionName}'.`,
      );
    }

    const normalizedDeclaration = normalizeEventReactionDeclaration(contextName, declaration);
    const handlerMap = coerceProjectorHandlerMap(registration(normalizedDeclaration));

    return {
      subscriptionName: normalizedDeclaration.subscriptionName ?? defaultSubscriptionName(contextName, reactionName),
      handlerKind: "reaction",
      sourceContextName: normalizedDeclaration.sourceContextName,
      ...(normalizedDeclaration.sourceContextMount
        ? { sourceContextMount: normalizedDeclaration.sourceContextMount }
        : {}),
      projectionName: normalizedDeclaration.reactionName,
      reactionName: normalizedDeclaration.reactionName,
      subscriptionVersion: normalizedDeclaration.subscriptionVersion,
      handlers:
        (normalizedDeclaration.filterToEventTypes ?? false)
          ? selectEventSubscriptionHandlers(handlerMap, normalizedDeclaration.eventTypes)
          : handlerMap,
      eventTypes: normalizedDeclaration.eventTypes,
      streamPrefixes: normalizedDeclaration.streamPrefixes,
      errorPolicy: normalizedDeclaration.errorPolicy,
      order: normalizedDeclaration.order,
    };
  });
}

export function selectEventSubscriptionHandlers(
  handlers: ProjectorHandlerMap,
  eventTypes: readonly string[] | undefined,
): ProjectorHandlerMap {
  if (!eventTypes) {
    return handlers;
  }

  return Object.fromEntries(
    eventTypes.flatMap((eventType) => (handlers[eventType] ? [[eventType, handlers[eventType]]] : [])),
  );
}

const bcProjectionGroupResetBrand: unique symbol = Symbol("bc-projection-group-reset");

export type BcProjectionGroupReset = Readonly<{
  readonly [bcProjectionGroupResetBrand]: true;
  readonly databaseBoundary: "supplied-transaction";
  readonly execute: (database: unknown, context?: ProjectionRunContext) => Promise<void>;
}>;

/**
 * Binds a context-owned projection reset to the transaction supplied by the
 * projection runtime. The conditional parameter rejects zero-argument (or
 * entirely optional-argument) callbacks that could silently open and commit a
 * second transaction.
 */
export function defineBcProjectionGroupReset<TOperation extends (...args: never[]) => Promise<void>>(
  operation: [] extends Parameters<TOperation> ? never : TOperation,
): BcProjectionGroupReset {
  return {
    [bcProjectionGroupResetBrand]: true,
    databaseBoundary: "supplied-transaction",
    execute: (database, context) =>
      (operation as unknown as (database: unknown, context?: ProjectionRunContext) => Promise<void>)(database, context),
  };
}

export type BcProjectionGroup = BcProjectionGroupDeclaration &
  Readonly<{
    readonly reset?: BcProjectionGroupReset;
  }>;

export const ENVIRONMENT_DATA_PROFILES = [
  "critical-bootstrap",
  "catalog-integration-bootstrap",
  "scenario-seed",
  "representative-commerce-state",
  "admin-qa-actor-fixtures",
  "representative-catalog",
] as const;

export type EnvironmentDataProfile = (typeof ENVIRONMENT_DATA_PROFILES)[number];

/**
 * The client a schema migration's `dataStep` receives: one parameterized
 * `query`, shaped so `PgQueryable` helpers accept it without a cast.
 */
export type BcSchemaMigrationClient = Readonly<{
  query<Row = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<Readonly<{ rows: Row[]; rowCount?: number | null }>>;
  /** Optional event-store append bound to the migration transaction. */
  readonly appendToStreamsInTransaction?: (
    inputs: readonly import("@chase-sets/event-core/storage").AppendToStreamInput[],
  ) => Promise<readonly import("@chase-sets/event-core/event-store").AppendToStreamsResult[]>;
}>;

export type BcSchemaMigration = Readonly<{
  readonly migrationId: string;
  readonly description: string;
  readonly statements: readonly string[];
  /**
   * TypeScript data work for the migration. The runner applies it, then
   * `statements`, then the ledger row in one transaction it owns; any error
   * rolls all three back and the next bootstrap retries. The step issues no
   * `BEGIN`, `COMMIT` or `ROLLBACK` (savepoints are allowed), and neither it
   * nor `statements` may use `CONCURRENTLY`.
   */
  readonly dataStep?: (db: BcSchemaMigrationClient) => Promise<void>;
  /**
   * What leaves an empty database, one without any event or applied migration, as `dataStep` would: the
   * same schema and the same rows. A bootstrap that cannot run TypeScript applies these there, and refuses
   * the migration in any other database. Every migration with a `dataStep` names them, if only as none.
   */
  readonly emptyDatabaseStatements?: readonly string[];
}>;

/**
 * A context-owned declaration consumed by the platform worker's shared
 * retention-sweep runner. `predicateSql` is evaluated against the `candidate`
 * table alias and must be a trusted, parameter-free SQL expression.
 */
export type BcRetentionSweep = Readonly<{
  readonly name: string;
  readonly tableName: string;
  readonly predicateSql: string;
  readonly orderBySql: string;
  readonly intervalMs: number;
  readonly batchLimit: number;
}>;

export type BcRetentionExemption = Readonly<{
  readonly tableName: string;
  readonly owner: string;
  readonly reason: string;
}>;

export type BcSeedOptions = Readonly<{
  enabledDataProfiles: readonly EnvironmentDataProfile[];
  environmentName?: string | null;
  signal?: AbortSignal;
}>;

/**
 * How a seed's re-author decision resolved for one base aggregate, folded from
 * the context's own `event_store_events` streams rather than from a read-model
 * projection.
 *
 * - `absent` nothing authored on the stream yet.
 * - `draft`  committed but incomplete; the seed resumes the remaining commands.
 * - `active` complete; the seed appends nothing.
 */
export type BcSeedAggregateStateKind = "absent" | "draft" | "active";

export type BcSeedAggregateStateReport = Readonly<{
  readonly contextName: string;
  readonly aggregateName: string;
  readonly id: string;
  readonly key: string;
  readonly streamId: string;
  readonly kind: BcSeedAggregateStateKind;
  /** Derived aggregate status, or `null` when the stream carries no events. */
  readonly status: string | null;
  readonly eventCount: number;
}>;

export type BcCreateServicesOptions<TPool = unknown> = Readonly<{
  notificationWaiterPool?: TPool;
}>;

export type BcApiEntry<TRouter = unknown> = Readonly<{
  mountPath: string;
  contextMountOrdinal: number;
  router: TRouter;
}>;

export interface BcApiModule<
  TServices = unknown,
  TPool = unknown,
  THostPorts = unknown,
  TRouter = unknown,
  TProjectionHandlerSet extends BcProjectionHandlerSet = BcProjectionHandlerSet,
> {
  readonly contextName: string;
  readonly hostPorts?: readonly BcHostPort[];
  hasHostPort?(services: TServices, portName: string): boolean;
  readonly routePrefix: string;
  readonly streamPrefix: string;
  readonly schemaSql: string;
  readonly schemaMigrations?: readonly BcSchemaMigration[];
  readonly retentionSweeps?: readonly BcRetentionSweep[];
  readonly retentionExemptions?: readonly BcRetentionExemption[];
  readonly apiMounts: readonly BcApiMount[];
  readonly anonymousRoutes?: readonly BcAnonymousRoute[];
  readonly mcpCapabilities?: BcMcpCapabilities;
  readonly accountCapabilities?: readonly BcAccountCapabilityDeclaration[];
  readonly eventSubscriptions?: readonly BcEventSubscriptionDeclaration[];
  readonly eventReactions?: readonly BcEventReactionDeclaration[];
  readonly projectionGroups?: readonly BcProjectionGroupDeclaration[];
  createServices(pool: TPool, ports: THostPorts, options?: BcCreateServicesOptions<TPool>): TServices;
  buildApis(services: TServices): readonly BcApiEntry<TRouter>[];
  buildMcpHandlers?(services: TServices): BcMcpHandlers;
  projectionHandlerSets?(services: TServices): readonly TProjectionHandlerSet[];
  buildSubscriptions?(services: TServices): readonly BcEventSubscription[];
  buildProjectionGroups?(services: TServices): readonly BcProjectionGroup[];
  seedProfiles?: readonly EnvironmentDataProfile[];
  seed?(pool: TPool, services?: TServices, options?: BcSeedOptions): Promise<void>;
  /**
   * Reports, from the context's authoritative event streams, the state every
   * base aggregate this context's `seed` authors is currently in. Hosts and
   * tests enumerate seed coverage from the runtime mount list through this
   * capability, so a context that seeds without declaring it is visible as an
   * omission rather than silently trusted.
   *
   * Fails closed for the same reasons the seed does: conflicting retained
   * identity or an unexpected terminal status throws instead of reporting a
   * state.
   */
  inspectSeedState?(pool: TPool, options?: BcSeedOptions): Promise<readonly BcSeedAggregateStateReport[]>;
  /**
   * Context-owned, idempotent reconciliation for required bootstrap state.
   * Platform hosts may invoke this after waiting for another bootstrap that
   * failed, once local projections have drained. It must not replay scenario
   * or other non-idempotent seed behavior.
   */
  reconcileBootstrapState?(pool: TPool, services?: TServices, options?: BcSeedOptions): Promise<void>;
}

export type DefineBoundedContextModuleInput<
  TServices,
  TPool,
  THostPorts,
  TRouter = unknown,
  TProjectionHandlerSet extends BcProjectionHandlerSet = BcProjectionHandlerSet,
> = Readonly<{
  manifest: BcContextManifestInput;
  schemaSql: string;
  hasHostPort?: BcApiModule<TServices, TPool, THostPorts, TRouter, TProjectionHandlerSet>["hasHostPort"];
  schemaMigrations?: readonly BcSchemaMigration[];
  retentionSweeps?: readonly BcRetentionSweep[];
  retentionExemptions?: readonly BcRetentionExemption[];
  createServices: BcApiModule<TServices, TPool, THostPorts, TRouter, TProjectionHandlerSet>["createServices"];
  buildApis: BcApiModule<TServices, TPool, THostPorts, TRouter, TProjectionHandlerSet>["buildApis"];
  buildMcpHandlers?: BcApiModule<TServices, TPool, THostPorts, TRouter, TProjectionHandlerSet>["buildMcpHandlers"];
  projectionHandlerSets?: BcApiModule<
    TServices,
    TPool,
    THostPorts,
    TRouter,
    TProjectionHandlerSet
  >["projectionHandlerSets"];
  buildSubscriptions?: BcApiModule<TServices, TPool, THostPorts, TRouter, TProjectionHandlerSet>["buildSubscriptions"];
  buildProjectionGroups?: BcApiModule<
    TServices,
    TPool,
    THostPorts,
    TRouter,
    TProjectionHandlerSet
  >["buildProjectionGroups"];
  seedProfiles?: readonly EnvironmentDataProfile[];
  seed?: BcApiModule<TServices, TPool, THostPorts, TRouter, TProjectionHandlerSet>["seed"];
  inspectSeedState?: BcApiModule<TServices, TPool, THostPorts, TRouter, TProjectionHandlerSet>["inspectSeedState"];
  reconcileBootstrapState?: BcApiModule<
    TServices,
    TPool,
    THostPorts,
    TRouter,
    TProjectionHandlerSet
  >["reconcileBootstrapState"];
}>;

export function defineBoundedContextModule<
  TServices,
  TPool,
  THostPorts,
  TRouter = unknown,
  TProjectionHandlerSet extends BcProjectionHandlerSet = BcProjectionHandlerSet,
>(
  input: DefineBoundedContextModuleInput<TServices, TPool, THostPorts, TRouter, TProjectionHandlerSet>,
): BcApiModule<TServices, TPool, THostPorts, TRouter, TProjectionHandlerSet> {
  const manifest = normalizeContextManifest(input.manifest);

  if (
    manifest.eventSubscriptions?.some((declaration) => declaration.deferUntilHostPort !== undefined) &&
    typeof input.hasHostPort !== "function"
  ) {
    throw new Error(`Context '${manifest.contextName}' declares deferUntilHostPort but has no hasHostPort resolver.`);
  }

  return {
    contextName: manifest.contextName,
    ...(manifest.hostPorts ? { hostPorts: manifest.hostPorts } : {}),
    ...(input.hasHostPort ? { hasHostPort: input.hasHostPort } : {}),
    routePrefix: manifest.apiBasePath,
    streamPrefix: manifest.streamPrefix,
    schemaSql: input.schemaSql,
    ...(input.schemaMigrations ? { schemaMigrations: input.schemaMigrations } : {}),
    ...(input.retentionSweeps ? { retentionSweeps: input.retentionSweeps } : {}),
    ...(input.retentionExemptions ? { retentionExemptions: input.retentionExemptions } : {}),
    apiMounts: manifest.apiMounts ?? [],
    anonymousRoutes: manifest.anonymousRoutes ?? [],
    ...(manifest.mcpCapabilities ? { mcpCapabilities: manifest.mcpCapabilities } : {}),
    ...(manifest.accountCapabilities ? { accountCapabilities: manifest.accountCapabilities } : {}),
    ...(manifest.eventSubscriptions ? { eventSubscriptions: manifest.eventSubscriptions } : {}),
    ...(manifest.eventReactions ? { eventReactions: manifest.eventReactions } : {}),
    ...(manifest.projectionGroups ? { projectionGroups: manifest.projectionGroups } : {}),
    createServices: input.createServices,
    buildApis: input.buildApis,
    ...(input.buildMcpHandlers ? { buildMcpHandlers: input.buildMcpHandlers } : {}),
    ...(input.projectionHandlerSets ? { projectionHandlerSets: input.projectionHandlerSets } : {}),
    ...(input.buildSubscriptions ? { buildSubscriptions: input.buildSubscriptions } : {}),
    ...(input.buildProjectionGroups ? { buildProjectionGroups: input.buildProjectionGroups } : {}),
    ...(input.seedProfiles ? { seedProfiles: input.seedProfiles } : {}),
    ...(input.seed ? { seed: input.seed } : {}),
    ...(input.inspectSeedState ? { inspectSeedState: input.inspectSeedState } : {}),
    ...(input.reconcileBootstrapState ? { reconcileBootstrapState: input.reconcileBootstrapState } : {}),
  };
}

export function normalizeContextManifest(manifest: BcContextManifestInput): BcContextManifest {
  const eventSubscriptions = manifest.eventSubscriptions?.map((declaration) => {
    const normalized = normalizeEventSubscriptionDeclaration(manifest.contextName, declaration);
    const portName = normalized.deferUntilHostPort;
    if (portName !== undefined && !manifest.hostPorts?.some((port) => port.portName === portName)) {
      throw new Error(`Context '${manifest.contextName}' declares unknown deferUntilHostPort '${portName}'.`);
    }
    return normalized;
  });
  return {
    contextName: manifest.contextName,
    ...(manifest.hostPorts ? { hostPorts: manifest.hostPorts } : {}),
    ...(manifest.scheduledJobs
      ? { scheduledJobs: normalizeScheduledJobs(manifest.contextName, manifest.scheduledJobs) }
      : {}),
    apiBasePath: manifest.apiBasePath,
    streamPrefix: manifest.streamPrefix,
    ...(manifest.apiMounts ? { apiMounts: manifest.apiMounts as readonly BcApiMount[] } : {}),
    ...(manifest.anonymousRoutes ? { anonymousRoutes: manifest.anonymousRoutes as readonly BcAnonymousRoute[] } : {}),
    ...(manifest.mcpCapabilities ? { mcpCapabilities: manifest.mcpCapabilities } : {}),
    ...(manifest.agentCoverage ? { agentCoverage: manifest.agentCoverage } : {}),
    ...(manifest.accountCapabilities
      ? {
          accountCapabilities: normalizeAccountCapabilityDeclarations(
            manifest.contextName,
            manifest.accountCapabilities,
          ),
        }
      : {}),
    ...(eventSubscriptions ? { eventSubscriptions } : {}),
    ...(manifest.eventReactions
      ? {
          eventReactions: manifest.eventReactions.map((declaration) =>
            normalizeEventReactionDeclaration(manifest.contextName, declaration),
          ),
        }
      : {}),
    ...(manifest.projectionGroups
      ? {
          projectionGroups: manifest.projectionGroups.map((declaration) =>
            normalizeProjectionGroupDeclaration(manifest.contextName, declaration),
          ),
        }
      : {}),
    ...(manifest.apiRuntimeProfiles
      ? {
          apiRuntimeProfiles: normalizeRuntimeProfiles(
            manifest.contextName,
            "apiRuntimeProfiles",
            manifest.apiRuntimeProfiles,
          ),
        }
      : {}),
    ...(manifest.workerRuntimeProfiles
      ? {
          workerRuntimeProfiles: normalizeRuntimeProfiles(
            manifest.contextName,
            "workerRuntimeProfiles",
            manifest.workerRuntimeProfiles,
          ),
        }
      : {}),
  };
}

export function normalizeAccountCapabilityDeclaration(
  owningContext: string,
  declaration: unknown,
): BcAccountCapabilityDeclaration {
  assertAccountCapabilityDeclaration(owningContext, declaration);
  return declaration;
}

function normalizeAccountCapabilityDeclarations(
  owningContext: string,
  declarations: readonly unknown[],
): readonly BcAccountCapabilityDeclaration[] {
  if (!Array.isArray(declarations)) {
    throw new Error(`Context '${owningContext}' accountCapabilities must be an array.`);
  }

  return declarations.map((declaration) => normalizeAccountCapabilityDeclaration(owningContext, declaration));
}

function assertAccountCapabilityDeclaration(
  owningContext: string,
  declaration: unknown,
): asserts declaration is BcAccountCapabilityDeclaration {
  if (!isUnknownRecord(declaration)) {
    throw new Error(`Context '${owningContext}' account capability declaration must be an object.`);
  }

  const key = typeof declaration.key === "string" ? declaration.key : "<unknown>";
  const subject = `Context '${owningContext}' account capability '${key}'`;

  if (typeof declaration.key !== "string" || !ACCOUNT_CAPABILITY_KEY_PATTERN.test(declaration.key)) {
    throw new Error(
      `${subject} has an invalid key. Expected lower-case dot-separated segments with optional internal hyphens.`,
    );
  }
  if (typeof declaration.description !== "string" || declaration.description.trim().length === 0) {
    throw new Error(`${subject} must declare a non-empty description.`);
  }

  switch (declaration.kind) {
    case "boolean":
      assertOnlyAccountCapabilityFields(subject, declaration, BOOLEAN_ACCOUNT_CAPABILITY_FIELDS);
      if (typeof declaration.defaultValue !== "boolean") {
        throw new Error(`${subject} of kind 'boolean' must declare a boolean defaultValue.`);
      }
      return;
    case "limit":
      assertOnlyAccountCapabilityFields(subject, declaration, LIMIT_ACCOUNT_CAPABILITY_FIELDS);
      if (
        typeof declaration.defaultValue !== "number" ||
        !Number.isFinite(declaration.defaultValue) ||
        declaration.defaultValue < 0
      ) {
        throw new Error(`${subject} of kind 'limit' must declare a finite non-negative defaultValue.`);
      }
      return;
    case "tier": {
      assertOnlyAccountCapabilityFields(subject, declaration, TIER_ACCOUNT_CAPABILITY_FIELDS);
      if (!Array.isArray(declaration.allowedValues) || declaration.allowedValues.length === 0) {
        throw new Error(`${subject} of kind 'tier' must declare a non-empty allowedValues array.`);
      }
      const allowedValues = declaration.allowedValues;
      if (!allowedValues.every((value): value is string => typeof value === "string" && value.trim().length > 0)) {
        throw new Error(`${subject} of kind 'tier' must contain only non-empty allowedValues.`);
      }
      if (new Set(allowedValues).size !== allowedValues.length) {
        throw new Error(`${subject} of kind 'tier' must not declare duplicate allowedValues.`);
      }
      if (typeof declaration.defaultValue !== "string" || !allowedValues.includes(declaration.defaultValue)) {
        throw new Error(`${subject} of kind 'tier' must declare a defaultValue included in allowedValues.`);
      }
      return;
    }
    default:
      throw new Error(`${subject} declares unsupported kind '${String(declaration.kind)}'.`);
  }
}

const ACCOUNT_CAPABILITY_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;
const BOOLEAN_ACCOUNT_CAPABILITY_FIELDS = new Set(["key", "description", "kind", "defaultValue"]);
const LIMIT_ACCOUNT_CAPABILITY_FIELDS = BOOLEAN_ACCOUNT_CAPABILITY_FIELDS;
const TIER_ACCOUNT_CAPABILITY_FIELDS = new Set(["key", "description", "kind", "allowedValues", "defaultValue"]);

function assertOnlyAccountCapabilityFields(
  subject: string,
  declaration: Readonly<Record<string, unknown>>,
  allowedFields: ReadonlySet<string>,
): void {
  const unknownFields = Object.keys(declaration).filter((field) => !allowedFields.has(field));
  if (unknownFields.length > 0) {
    throw new Error(`${subject} declares unsupported field(s): ${unknownFields.join(", ")}.`);
  }
}

function isUnknownRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeEventSubscriptionDeclaration(
  contextName: string,
  declaration: BcEventSubscriptionManifestDeclaration,
): BcEventSubscriptionDeclaration {
  const portName = declaration.deferUntilHostPort;
  if (portName !== undefined && (typeof portName !== "string" || !portName || portName !== portName.trim())) {
    throw new Error(`Context '${contextName}' declares an invalid deferUntilHostPort.`);
  }
  if (declaration.nativeHost !== undefined) {
    if (typeof declaration.nativeHost !== "boolean") {
      throw new Error(`Context '${contextName}' declares an invalid nativeHost for '${declaration.projectionName}'.`);
    }
    // The host applies exactly the declared event types, so the declaration must list them.
    if (declaration.nativeHost && !declaration.eventTypes?.length) {
      throw new Error(
        `Context '${contextName}' declares '${declaration.projectionName}' for the native projection host without eventTypes.`,
      );
    }
  }
  const { sourceContextMount: rawSourceContextMount, ...rest } = declaration;
  const sourceContextMount = normalizeOptionalSourceContextMount(
    contextName,
    declaration.projectionName,
    rawSourceContextMount,
  );

  return {
    ...rest,
    ...(sourceContextMount ? { sourceContextMount } : {}),
  };
}

function normalizeEventReactionDeclaration(
  contextName: string,
  declaration: BcEventReactionManifestDeclaration,
): BcEventReactionDeclaration {
  const { sourceContextMount: rawSourceContextMount, ...rest } = declaration;
  const sourceContextMount = normalizeOptionalSourceContextMount(
    contextName,
    declaration.reactionName,
    rawSourceContextMount,
  );

  return {
    ...rest,
    ...(sourceContextMount ? { sourceContextMount } : {}),
  };
}

function normalizeProjectionGroupDeclaration(
  contextName: string,
  declaration: BcProjectionGroupManifestDeclaration,
): BcProjectionGroupDeclaration {
  const {
    sourceContextMount: rawSourceContextMount,
    resetStrategy: rawResetStrategy,
    projectionName,
    ...rest
  } = declaration;
  const sourceContextMount = normalizeOptionalSourceContextMount(contextName, projectionName, rawSourceContextMount);
  const resetStrategy = normalizeOptionalProjectionGroupResetStrategy(contextName, projectionName, rawResetStrategy);

  return {
    ...rest,
    projectionName,
    ...(sourceContextMount ? { sourceContextMount } : {}),
    ...(resetStrategy ? { resetStrategy } : {}),
  };
}

function normalizeOptionalSourceContextMount(
  contextName: string,
  projectionName: string,
  value: string | undefined,
): BcSourceContextMount | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (isSourceContextMount(value)) {
    return value;
  }

  throw new Error(
    `Context '${contextName}' projection '${projectionName}' declares unsupported sourceContextMount '${value}'. Expected one of: ${BC_SOURCE_CONTEXT_MOUNTS.join(", ")}.`,
  );
}

function normalizeOptionalProjectionGroupResetStrategy(
  contextName: string,
  projectionName: string,
  value: string | undefined,
): BcProjectionGroupResetStrategy | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (isProjectionGroupResetStrategy(value)) {
    return value;
  }

  throw new Error(
    `Context '${contextName}' projection group '${projectionName}' declares unsupported resetStrategy '${value}'. Expected one of: ${BC_PROJECTION_GROUP_RESET_STRATEGIES.join(", ")}.`,
  );
}

function normalizeRuntimeProfiles(
  contextName: string,
  propertyName: "apiRuntimeProfiles" | "workerRuntimeProfiles",
  values: readonly string[],
): readonly BcRuntimeProfile[] {
  return values.map((value) => {
    if (isRuntimeProfile(value)) {
      return value;
    }

    throw new Error(
      `Context '${contextName}' declares unsupported ${propertyName} entry '${value}'. Expected one of: ${BC_RUNTIME_PROFILES.join(", ")}.`,
    );
  });
}

function isSourceContextMount(value: string): value is BcSourceContextMount {
  return includesString(BC_SOURCE_CONTEXT_MOUNTS, value);
}

function isProjectionGroupResetStrategy(value: string): value is BcProjectionGroupResetStrategy {
  return includesString(BC_PROJECTION_GROUP_RESET_STRATEGIES, value);
}

function isRuntimeProfile(value: string): value is BcRuntimeProfile {
  return includesString(BC_RUNTIME_PROFILES, value);
}

function parseEventSubscriptionKey(
  subscriptionKey: string,
): Readonly<{ sourceContextName: string; projectionName: string }> {
  const separatorIndex = subscriptionKey.indexOf(".");
  if (separatorIndex <= 0 || separatorIndex === subscriptionKey.length - 1) {
    throw new Error(`Invalid event subscription key '${subscriptionKey}'. Use '<sourceContextName>.<projectionName>'.`);
  }

  return {
    sourceContextName: subscriptionKey.slice(0, separatorIndex),
    projectionName: subscriptionKey.slice(separatorIndex + 1),
  };
}

function parseEventReactionKey(reactionKey: string): Readonly<{ sourceContextName: string; reactionName: string }> {
  const separatorIndex = reactionKey.indexOf(".");
  if (separatorIndex <= 0 || separatorIndex === reactionKey.length - 1) {
    throw new Error(`Invalid event reaction key '${reactionKey}'. Use '<sourceContextName>.<reactionName>'.`);
  }

  return {
    sourceContextName: reactionKey.slice(0, separatorIndex),
    reactionName: reactionKey.slice(separatorIndex + 1),
  };
}

function defaultSubscriptionName(contextName: string, projectionName: string): string {
  const contextPrefix = `${contextName}-`;
  return projectionName.startsWith(contextPrefix)
    ? `${contextName}.${projectionName.slice(contextPrefix.length)}`
    : `${contextName}.${projectionName}`;
}

function coerceProjectorHandlerMap(handlers: ProjectorHandlerMap | BcEventSubscriptionHandlerMap): ProjectorHandlerMap {
  return handlers as ProjectorHandlerMap;
}

function includesString<const TValues extends readonly string[]>(
  values: TValues,
  value: string,
): value is TValues[number] {
  return (values as readonly string[]).includes(value);
}
