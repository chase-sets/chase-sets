import { createHash } from "node:crypto";
import type { BcApiEntry, BcApiModule, BcApiMount } from "@chase-sets/bounded-context-module";
import { getEventCommitMetadata, runWithEventCommitMetadata, type EventCommitMetadata } from "@chase-sets/event-core";
import { checkOptionalParameter, getPattern, mergePath, splitRoutingPath } from "hono/utils/url";
import {
  CHASE_SETS_COMMIT_RECEIPT_HEADER,
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  CHASE_SETS_READ_TARGET_CONTEXT_HEADER,
  decodeCommitReceipt,
  decodeFreshWriteReceipt,
  encodeCommitEventIds,
  encodeCommitReceipt,
  mergeCommitEventIds,
  type FreshWriteReceipt,
  type SourceCommitPosition,
} from "@chase-sets/http/responses";
import {
  applyCommittedProjectionEventsInline,
  projectionInlineApplyEnabled,
  type ProjectionInlineApplyOutcomeSignal,
} from "./inline-apply";
import type { ContextProjectionGroup } from "./projection-groups";
import { readLastCommittedGlobalPosition } from "./subscription-store";
import {
  findHandledEventRequirements,
  requiredPositionFor,
  type HandledEventCandidate,
  type HandledEventRequirement,
  type HandledEventWaits,
} from "./handled-event-waits";

export type ResolvedApiMount<TRouter = unknown> = BcApiMount &
  Readonly<{
    contextName: string;
    contextMountOrdinal: number;
    router: TRouter;
  }>;

export type ApiMountBindingErrorDetails = Readonly<{
  contextName: string;
  position?: number;
  declaredMountCount?: number;
  providedEntryCount?: number;
  declaredMountPath?: string;
  providedMountPath?: string;
  expectedContextMountOrdinal?: number;
  providedContextMountOrdinal?: number;
}>;

export class ApiMountBindingError extends Error {
  public readonly details: ApiMountBindingErrorDetails;

  public constructor(message: string, details: ApiMountBindingErrorDetails) {
    super(message);
    this.name = "ApiMountBindingError";
    this.details = details;
  }
}

export type ReadConsistencyDependencyDeclaration = Readonly<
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

export type ReadConsistencyRouteDependency = NonNullable<BcApiMount["readFreshnessRoutes"]>[number];

type ReadConsistencySubscriptionRunner = Readonly<{
  sourceContextName: string;
  checkpointKey?: string;
  inlineApply?: boolean;
  errorPolicy?: string;
  eventTypes?: readonly string[];
  streamPrefixes?: readonly string[];
  getSourcePool?: () => HandledEventCandidate["sourcePool"];
  areReceiptEventsApplied?: (eventIds: readonly string[]) => Promise<boolean>;
  readReceiptApplicationOutputs?: ContextProjectionGroup["subscriptionRunners"][number]["readReceiptApplicationOutputs"];
  readOutputApplicationStatus?: ContextProjectionGroup["subscriptionRunners"][number]["readOutputApplicationStatus"];
  refreshStatus: (options: Readonly<{ sourceHead: false }>) => Promise<
    Readonly<{
      lastGlobalPosition: string;
      state: string;
      lastError?: string | null;
    }>
  >;
}>;

export type ReadConsistencyWakeRequest = Readonly<{
  sourceContextName: string;
  targetContextName: string;
  projectionName: string;
  checkpointKey: string;
  requiredPosition: string;
}>;

export type ReadConsistencyWorkSignalGateway = Readonly<{
  requestWake?: (
    input: Readonly<{
      requests: readonly ReadConsistencyWakeRequest[];
      metadata?: Readonly<Record<string, unknown>>;
    }>,
  ) => Promise<number>;
  registerWaiters?: (
    input: Readonly<{
      requests: readonly ReadConsistencyWakeRequest[];
      timeoutMs: number;
      metadata?: Readonly<Record<string, unknown>>;
    }>,
  ) => Promise<void>;
  waitForReadiness?: (
    input: Readonly<{
      requests: readonly ReadConsistencyWakeRequest[];
      timeoutMs: number;
      metadata?: Readonly<Record<string, unknown>>;
    }>,
  ) => Promise<"notified" | "timeout" | "aborted" | "listener-unavailable">;
}>;

export type ReadConsistencyWaitOutcome = Readonly<{
  wakeRequestCount: number;
  workSignalErrorPresent: boolean;
  handledEventWaits?: HandledEventWaits;
}>;

const WAKE_REQUEST_RACE_BUDGET_MS = 250;
const MAX_WAKE_REQUESTS_PER_WAIT = 16;

function collectWakeRequests(
  pending: readonly Readonly<{
    sourceContextName: string;
    targetContextName: string;
    projectionName: string;
    checkpointKey: string | null;
    requiredGlobalPosition: string;
  }>[],
): readonly ReadConsistencyWakeRequest[] {
  const requestsByCheckpoint = new Map<string, ReadConsistencyWakeRequest>();
  for (const item of pending) {
    if (!item.checkpointKey) {
      continue;
    }

    const requiredPosition = item.requiredGlobalPosition;
    const dedupeKey = `${item.checkpointKey}:${item.sourceContextName}`;
    const existing = requestsByCheckpoint.get(dedupeKey);
    if (existing && BigInt(existing.requiredPosition) >= BigInt(requiredPosition)) {
      continue;
    }

    requestsByCheckpoint.set(dedupeKey, {
      sourceContextName: item.sourceContextName,
      targetContextName: item.targetContextName,
      projectionName: item.projectionName,
      checkpointKey: item.checkpointKey,
      requiredPosition,
    });
  }

  return [...requestsByCheckpoint.values()].slice(0, MAX_WAKE_REQUESTS_PER_WAIT);
}

/**
 * Receipts are unauthenticated request input: lowers a receipt's position past the source's last
 * committed one to that one, so a forged receipt cannot poison the shared coalesced wake intent with
 * an unreachable position. Every other position comes from a database. `committed` keeps the answer
 * by source: one look per wait is enough, because a real receipt's position is already committed.
 * A source whose look fails joins `unanswered` and gets no request for the rest of the wait.
 */
async function lowerReceiptPositions(
  requests: readonly ReadConsistencyWakeRequest[],
  receipt: FreshWriteReceipt,
  projectionGroups: readonly ReadConsistencyProjectionGroup[],
  committed: Map<string, Promise<string | null>>,
  unanswered: Set<string>,
): Promise<readonly ReadConsistencyWakeRequest[]> {
  const lowered: ReadConsistencyWakeRequest[] = [];
  for (const request of requests) {
    const { sourceContextName, requiredPosition } = request;
    const isReceipts = receipt.sources.some(
      (source) => source.sourceContextName === sourceContextName && source.maxGlobalPosition === requiredPosition,
    );
    if (!isReceipts) {
      lowered.push(request);
      continue;
    }
    const look = committed.get(sourceContextName) ?? readLastCommitted(sourceContextName, projectionGroups);
    committed.set(sourceContextName, look);
    try {
      const last = await look;
      lowered.push(
        last !== null && BigInt(last) < BigInt(requiredPosition) ? { ...request, requiredPosition: last } : request,
      );
    } catch {
      unanswered.add(sourceContextName);
    }
  }
  return lowered.filter((request) => !unanswered.has(request.sourceContextName));
}

/** Null when no subscription of the source knows its database. */
async function readLastCommitted(
  sourceContextName: string,
  projectionGroups: readonly ReadConsistencyProjectionGroup[],
): Promise<string | null> {
  for (const group of projectionGroups) {
    for (const runner of group.subscriptionRunners) {
      const pool = runner.sourceContextName === sourceContextName ? runner.getSourcePool?.() : undefined;
      if (pool) return readLastCommittedGlobalPosition(pool);
    }
  }
  return null;
}

export type ReadConsistencyProjectionGroup = Readonly<{
  targetContextName: string;
  projectionName: string;
  handlerKind?: string;
  sideEffectOnly?: boolean;
  ownedTables?: readonly string[];
  projectionRevision?: number;
  targetPool?: HandledEventCandidate["targetPool"];
  subscriptionRunners: readonly ReadConsistencySubscriptionRunner[];
}>;

export type ResolvedReadConsistencyDependency = Readonly<{
  targetContextName: string;
  projectionName: string;
}>;

type ReadConsistencyWaitMode = "target-context" | "exact-dependency";

export type ReadConsistencyExactDependencyMode = "enabled" | "target-context";

export type ReadConsistencyRouteTuning = Readonly<{
  mountPath: string;
  routePath: string;
  targetContextName?: string;
  methods?: readonly ("GET" | "HEAD")[];
  timeoutMs?: number;
  pollIntervalMs?: number;
  exactDependencyMode?: ReadConsistencyExactDependencyMode;
}>;

type ReadConsistencyAuditOutcome = "missing-receipt" | "fresh" | "timeout" | "failed";

export type ReadConsistencyAuditRecord = Readonly<{
  type: "read-after-write.freshness";
  outcome: ReadConsistencyAuditOutcome;
  method: string;
  mountPath: string;
  routePaths: readonly string[];
  readAfterWriteHeaderPresent: boolean;
  readTargetContextHeaderPresent: boolean;
  readTargetContextHeaderValid: boolean;
  requestedTargetContextName: string | null;
  targetContextNames: readonly string[];
  waitMode: ReadConsistencyWaitMode;
  durationMs: number;
  receiptSourceContextNames: readonly string[];
  receiptSourceCount: number;
  receiptEventCount: number;
  dependencies: readonly ResolvedReadConsistencyDependency[];
  wakeRequestCount: number;
  workSignalError: "present" | null;
  /** Whether the read was to wait by handled events: the setting, not what came of it. */
  handledEventsOnly: boolean;
  /** Present when it was, and something was behind at the first look. */
  handledEventWaits?: HandledEventWaits;
  pending: readonly Readonly<{
    targetContextName: string;
    projectionName: string;
    sourceContextName: string;
    checkpointKey: string | null;
    requiredGlobalPosition: string;
    lastGlobalPosition: string;
    globalPositionLag: string;
    state: string;
    lastError: "present" | null;
  }>[];
}>;

export type ReadConsistencyMiddlewareOptions = Readonly<{
  timeoutMs?: number;
  pollIntervalMs?: number;
  exactDependencyMode?: ReadConsistencyExactDependencyMode;
  routeTuning?: readonly ReadConsistencyRouteTuning[];
  /** Wait only for events a projection selects; see `findHandledEventRequirements`. Off by default. */
  handledEventsOnly?: boolean;
  workSignalGateway?: ReadConsistencyWorkSignalGateway;
  recordReadConsistencyAudit?: (record: ReadConsistencyAuditRecord) => void;
  nowMs?: () => number;
}>;

type ProjectionFreshnessTimeoutDetails = Readonly<{
  targetContextNames: readonly string[];
  pending: readonly Readonly<{
    targetContextName: string;
    projectionName: string;
    sourceContextName: string;
    checkpointKey: string | null;
    requiredGlobalPosition: string;
    lastGlobalPosition: string;
    state: string;
    lastError: string | null;
  }>[];
  waitMode: ReadConsistencyWaitMode;
  dependencies: readonly ResolvedReadConsistencyDependency[];
  wakeRequestCount: number;
  workSignalErrorPresent: boolean;
  handledEventWaits?: HandledEventWaits;
}>;

export class ProjectionFreshnessTimeoutError extends Error {
  public readonly details: ProjectionFreshnessTimeoutDetails;

  public constructor(details: ProjectionFreshnessTimeoutDetails) {
    super("Projection read model did not catch up to the requested write receipt before the freshness timeout.");
    this.name = "ProjectionFreshnessTimeoutError";
    this.details = details;
  }
}

class ProjectionFreshnessFailedError extends Error {
  public readonly details: ProjectionFreshnessTimeoutDetails;

  public constructor(details: ProjectionFreshnessTimeoutDetails) {
    super("A required event application failed.");
    this.name = "ProjectionFreshnessFailedError";
    this.details = details;
  }
}

export function createResolvedApiMount<TRouter>(
  contextName: string,
  mount: Readonly<{
    mountPath: string;
    kind: string;
    requiresAuth: boolean;
    readFreshnessRoutes?: BcApiMount["readFreshnessRoutes"];
  }>,
  router: TRouter,
  contextMountOrdinal = 1,
): ResolvedApiMount<TRouter> {
  const kind = mount.kind;
  if (kind !== "primary" && kind !== "additional") {
    throw new Error(`Invalid API mount kind '${kind}' for context '${contextName}'.`);
  }

  return {
    contextName,
    contextMountOrdinal,
    mountPath: mount.mountPath,
    kind,
    requiresAuth: mount.requiresAuth,
    readFreshnessRoutes: mount.readFreshnessRoutes,
    router,
  };
}

export function resolveContextApiMounts<TRouter>(
  contextName: string,
  mounts: readonly Readonly<{
    mountPath: string;
    kind: string;
    requiresAuth: boolean;
  }>[],
  entries: readonly BcApiEntry<TRouter>[],
): readonly ResolvedApiMount<TRouter>[] {
  if (mounts.length !== entries.length) {
    throw new ApiMountBindingError(
      `Context '${contextName}' declared ${mounts.length} API mounts but provided ${entries.length} API entries.`,
      {
        contextName,
        declaredMountCount: mounts.length,
        providedEntryCount: entries.length,
      },
    );
  }

  return mounts.map((mount, index) => {
    const position = index + 1;
    const entry = entries[index];
    if (entry.mountPath !== mount.mountPath) {
      throw new ApiMountBindingError(
        `Context '${contextName}' API entry at position ${position} declares mountPath '${entry.mountPath}' but the manifest declares '${mount.mountPath}'.`,
        {
          contextName,
          position,
          declaredMountPath: mount.mountPath,
          providedMountPath: entry.mountPath,
        },
      );
    }
    if (entry.contextMountOrdinal !== position) {
      throw new ApiMountBindingError(
        `Context '${contextName}' API entry at position ${position} declares contextMountOrdinal ${entry.contextMountOrdinal} but expected ${position}.`,
        {
          contextName,
          position,
          expectedContextMountOrdinal: position,
          providedContextMountOrdinal: entry.contextMountOrdinal,
        },
      );
    }

    return createResolvedApiMount(contextName, mount, entry.router, entry.contextMountOrdinal);
  });
}

export function resolveModuleApiMounts<TServices, TPool, TPorts, TRouter>(
  module: Pick<BcApiModule<TServices, TPool, TPorts, TRouter>, "contextName" | "apiMounts" | "buildApis">,
  services: TServices,
): readonly ResolvedApiMount<TRouter>[] {
  return resolveContextApiMounts(module.contextName, module.apiMounts, module.buildApis(services));
}

function normalizeMountWildcard(mountPath: string) {
  return mountPath.endsWith("/*") ? mountPath : `${mountPath}/*`;
}

function uniqueMountPaths(paths: readonly string[]) {
  return [...new Set(paths)];
}

export function attachApiMountMiddleware(
  app: Readonly<{
    use(path: string, middleware: unknown): unknown;
  }>,
  mountPaths: readonly string[],
  middleware: unknown,
): void {
  for (const mountPath of uniqueMountPaths(mountPaths)) {
    app.use(normalizeMountWildcard(mountPath), middleware);
  }
}

export function attachWriteConsistencyMiddleware(
  app: Readonly<{
    use(path: string, middleware: (context: unknown, next: () => Promise<void>) => Promise<void>): unknown;
  }>,
  mounts: readonly Pick<ResolvedApiMount, "mountPath">[],
  projectionGroups: readonly ContextProjectionGroup[] = [],
  options: Readonly<{
    enabled?: boolean;
    env?: NodeJS.ProcessEnv;
    budgetMs?: number;
    recordInlineApplyOutcome?: (signal: ProjectionInlineApplyOutcomeSignal) => void;
  }> = {},
): void {
  for (const mountPath of uniqueMountPaths(mounts.map((mount) => mount.mountPath))) {
    app.use(normalizeMountWildcard(mountPath), async (context: unknown, next) => {
      const req = (context as { req?: { method?: string } }).req;
      const method = req?.method?.toUpperCase() ?? "GET";
      if (method === "GET" || method === "HEAD") {
        await next();
        return;
      }

      await runWithEventCommitMetadata(async () => {
        await next();

        const metadata = getEventCommitMetadata();
        if (metadata.eventIds.length === 0) {
          return;
        }

        if (options.enabled ?? projectionInlineApplyEnabled(options.env)) {
          await applyCommittedProjectionEventsInline({
            committedEvents: metadata.committedEvents,
            commitSources: metadata.sources,
            projectionGroups,
            budgetMs: options.budgetMs,
            recordOutcome: options.recordInlineApplyOutcome,
          });
        }

        setResponseHeaders(context, writeConsistencyHeaders(metadata, currentResponseHeaders(context)));
      });
    });
  }
}

function maxCommitPosition(left: string | undefined, right: string | undefined) {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  return BigInt(right) > BigInt(left) ? right : left;
}

function mergeSourceCommitPositions(sources: readonly SourceCommitPosition[]) {
  const byContext = new Map<string, SourceCommitPosition>();

  for (const source of sources) {
    const current = byContext.get(source.sourceContextName);
    if (!current) {
      byContext.set(source.sourceContextName, source);
      continue;
    }

    byContext.set(source.sourceContextName, {
      sourceContextName: source.sourceContextName,
      maxGlobalPosition:
        maxCommitPosition(current.maxGlobalPosition, source.maxGlobalPosition) ?? source.maxGlobalPosition,
      eventIds: mergeCommitEventIds(current.eventIds, source.eventIds),
    });
  }

  return [...byContext.values()].sort((left, right) => left.sourceContextName.localeCompare(right.sourceContextName));
}

function commaSeparatedHeaderValues(value: string | null | undefined) {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function writeConsistencyHeaders(
  metadata: EventCommitMetadata,
  existingHeaders?: Headers | null,
): readonly [string, string][] {
  const headers: [string, string][] = [["Chase-Sets-Consistency", "eventual"]];
  const commitPosition = maxCommitPosition(
    existingHeaders?.get("Chase-Sets-Commit-Position") ?? undefined,
    metadata.maxGlobalPosition,
  );
  if (commitPosition) {
    headers.push(["Chase-Sets-Commit-Position", commitPosition]);
  }

  const commitPositions = mergeSourceCommitPositions([
    ...decodeCommitReceipt(existingHeaders?.get(CHASE_SETS_COMMIT_RECEIPT_HEADER)),
    ...metadata.sources,
  ]);
  if (commitPositions.length > 0) {
    headers.push([CHASE_SETS_COMMIT_RECEIPT_HEADER, encodeCommitReceipt(commitPositions)]);
  }

  const commitEventIds = encodeCommitEventIds([
    ...commaSeparatedHeaderValues(existingHeaders?.get("Chase-Sets-Commit-Event-Ids")),
    ...metadata.eventIds,
  ]);
  if (commitEventIds) {
    headers.push(["Chase-Sets-Commit-Event-Ids", commitEventIds]);
  }

  return headers;
}

function currentResponseHeaders(context: unknown): Headers | null {
  return (context as { res?: Response }).res?.headers ?? null;
}

function setResponseHeaders(context: unknown, headers: readonly [string, string][]) {
  const honoContext = context as {
    header?: (name: string, value: string) => void;
    res?: Response;
  };

  for (const [name, value] of headers) {
    honoContext.header?.(name, value);
  }

  if (!honoContext.res) {
    return;
  }

  const response = new Response(honoContext.res.body, honoContext.res);
  for (const [name, value] of headers) {
    response.headers.set(name, value);
  }
  honoContext.res = response;
}

export async function waitForProjectionFreshness(
  input: Readonly<{
    projectionGroups: readonly ReadConsistencyProjectionGroup[];
    targetContextNames: readonly string[];
    receipt: FreshWriteReceipt;
    dependencies?: readonly ResolvedReadConsistencyDependency[];
    timeoutMs?: number;
    pollIntervalMs?: number;
    handledEventsOnly?: boolean;
    workSignalGateway?: ReadConsistencyWorkSignalGateway;
    workSignalMetadata?: Readonly<Record<string, unknown>>;
    nowMs?: () => number;
  }>,
): Promise<ReadConsistencyWaitOutcome> {
  const timeoutMs = input.timeoutMs ?? 2_500;
  const pollIntervalMs = input.pollIntervalMs ?? 75;
  const nowMs = input.nowMs ?? Date.now;
  const startedAt = nowMs();
  const targetContextNames = [...new Set(input.targetContextNames)];
  let wakeRequestCount = 0;
  let workSignalErrorPresent = false;
  let wakeBatches = 0;
  let wakeBudgetUsedMs = 0;
  const wokenCheckpoints = new Set<string>();
  const reactionOutputs = new Map<ReadConsistencySubscriptionRunner, readonly string[]>();
  const destinationTargets = new Map<ReadConsistencySubscriptionRunner, string | null>();
  const unlistedOutputEnds = new Map<string, string | null>();
  const committedPositions = new Map<string, Promise<string | null>>();
  const unansweredSources = new Set<string>();
  const handledEventRequirements = new Map<ReadConsistencySubscriptionRunner, HandledEventRequirement>();
  let handledEventWaits: HandledEventWaits | undefined;
  const findPending = () =>
    findPendingProjectionFreshness({
      projectionGroups: input.projectionGroups,
      targetContextNames,
      receipt: input.receipt,
      dependencies: input.dependencies,
      reactionOutputs,
      destinationTargets,
      unlistedOutputEnds,
      handledEventRequirements,
    });

  while (true) {
    const found = await findPending();
    const { failed } = found;
    let { pending } = found;

    if (input.handledEventsOnly && !handledEventWaits && failed.length === 0 && pending.length > 0) {
      const { requirements, skipped, queryFailed } = await findHandledEventRequirements(found.candidates);
      handledEventWaits = { skipped, keptCheckpointRule: pending.length - requirements.size, queryFailed };
      for (const [candidate, requirement] of requirements) {
        handledEventRequirements.set(candidate.runner, requirement);
      }
      pending = pending.flatMap((item) => {
        const candidate = found.candidates.find((one) => one.item === item);
        const requirement = candidate && requirements.get(candidate);
        if (!requirement) return [item];
        const { judgedCheckpoint, requiredPosition } = requirement;
        return BigInt(judgedCheckpoint) >= BigInt(requiredPosition)
          ? []
          : [{ ...item, lastGlobalPosition: judgedCheckpoint, requiredGlobalPosition: requiredPosition }];
      });
    }

    if (failed.length > 0) {
      throw new ProjectionFreshnessFailedError({
        targetContextNames,
        pending: failed,
        waitMode: "exact-dependency",
        dependencies: input.dependencies ?? [],
        wakeRequestCount,
        workSignalErrorPresent,
        ...(handledEventWaits ? { handledEventWaits } : {}),
      });
    }

    if (pending.length === 0) {
      return { wakeRequestCount, workSignalErrorPresent, ...(handledEventWaits ? { handledEventWaits } : {}) };
    }

    // Check, then wake: only durable evidence of lagging checkpoints triggers
    // one initial wake/waiter batch and one newly pending destination batch. The
    // bounded durable poll below remains the unconditional fallback, so a
    // wake landing between the check and the registration cannot strand the
    // request.
    const requests = input.workSignalGateway ? collectWakeRequests(pending) : [];

    const newlyPendingRequests = requests
      .filter((request) => !wokenCheckpoints.has(request.checkpointKey))
      .slice(0, MAX_WAKE_REQUESTS_PER_WAIT - wokenCheckpoints.size);
    if (wakeBatches < 2 && input.workSignalGateway && newlyPendingRequests.length > 0) {
      // The second batch is only for destinations discovered after reaction application.
      const eligible =
        wakeBatches === 0
          ? newlyPendingRequests
          : newlyPendingRequests.filter((request) =>
              input.projectionGroups.some(
                (group) =>
                  group.handlerKind !== "reaction" &&
                  group.subscriptionRunners.some(
                    (runner) => runner.checkpointKey === request.checkpointKey && destinationTargets.has(runner),
                  ),
              ),
            );
      if (eligible.length > 0) {
        wakeBatches += 1;
        for (const request of eligible) wokenCheckpoints.add(request.checkpointKey);
        const wakeStartedAt = nowMs();
        const gateway = input.workSignalGateway;
        const gatewayWork = (async () => {
          const checked = await lowerReceiptPositions(
            eligible,
            input.receipt,
            input.projectionGroups,
            committedPositions,
            unansweredSources,
          );
          if (unansweredSources.size > 0) workSignalErrorPresent = true;
          if (checked.length === 0) return;
          wakeRequestCount +=
            (await gateway.requestWake?.({ requests: checked, metadata: input.workSignalMetadata })) ?? 0;
          await gateway.registerWaiters?.({
            requests: checked,
            timeoutMs,
            metadata: input.workSignalMetadata,
          });
        })().catch(() => {
          // Wake acceleration is best-effort; the durable poll continues.
          workSignalErrorPresent = true;
        });

        // Bound the request-path cost: a slow control or source database must
        // never hold a freshness wait past its own budget. A batch that loses
        // the race keeps completing in the background.
        const raceBudgetMs = Math.min(
          Math.max(0, WAKE_REQUEST_RACE_BUDGET_MS - wakeBudgetUsedMs),
          Math.max(0, timeoutMs - (nowMs() - startedAt)),
        );
        const settledInBudget = await Promise.race([
          gatewayWork.then(() => true),
          delay(raceBudgetMs).then(() => false),
        ]);
        if (!settledInBudget) {
          workSignalErrorPresent = true;
        }
        wakeBudgetUsedMs += Math.max(0, nowMs() - wakeStartedAt);
      }
    }

    const elapsedMs = nowMs() - startedAt;
    if (elapsedMs >= timeoutMs) {
      throw new ProjectionFreshnessTimeoutError({
        targetContextNames,
        pending,
        waitMode: input.dependencies ? "exact-dependency" : "target-context",
        dependencies: input.dependencies ?? [],
        wakeRequestCount,
        workSignalErrorPresent,
        ...(handledEventWaits ? { handledEventWaits } : {}),
      });
    }

    const waitMs = Math.min(pollIntervalMs, Math.max(0, timeoutMs - elapsedMs));
    // Matched in this process only and never stored, so these positions need no check.
    await waitForNextFreshnessCheck({
      gateway: input.workSignalGateway,
      requests,
      timeoutMs: waitMs,
      metadata: input.workSignalMetadata,
      onError: () => {
        workSignalErrorPresent = true;
      },
    });
  }
}

async function waitForNextFreshnessCheck(
  input: Readonly<{
    gateway?: ReadConsistencyWorkSignalGateway;
    requests: readonly ReadConsistencyWakeRequest[];
    timeoutMs: number;
    metadata?: Readonly<Record<string, unknown>>;
    onError: () => void;
  }>,
): Promise<void> {
  if (!input.gateway?.waitForReadiness || input.requests.length === 0) {
    await delay(input.timeoutMs);
    return;
  }

  try {
    const result = await input.gateway.waitForReadiness({
      requests: input.requests,
      timeoutMs: input.timeoutMs,
      metadata: input.metadata,
    });
    if (result === "notified") {
      return;
    }
    return;
  } catch {
    input.onError();
  }

  await delay(input.timeoutMs);
}

async function findPendingProjectionFreshness(
  input: Readonly<{
    projectionGroups: readonly ReadConsistencyProjectionGroup[];
    targetContextNames: readonly string[];
    receipt: FreshWriteReceipt;
    dependencies?: readonly ResolvedReadConsistencyDependency[];
    reactionOutputs: Map<ReadConsistencySubscriptionRunner, readonly string[]>;
    destinationTargets: Map<ReadConsistencySubscriptionRunner, string | null>;
    /** By context: where its events ended once the reactions that write to it had finished. */
    unlistedOutputEnds: Map<string, string | null>;
    handledEventRequirements: ReadonlyMap<ReadConsistencySubscriptionRunner, HandledEventRequirement>;
  }>,
) {
  const targetContextNameSet = new Set(input.targetContextNames);
  const dependencies = input.dependencies ? normalizeResolvedDependencies(input.dependencies) : null;
  const pending: ReturnType<typeof describePending>[] = [];
  const failed: typeof pending = [];
  const candidates: (HandledEventCandidate &
    Readonly<{ runner: ReadConsistencySubscriptionRunner; item: (typeof pending)[number] }>)[] = [];
  const selectedGroups = input.projectionGroups.filter(
    (group) =>
      targetContextNameSet.has(group.targetContextName) &&
      (!dependencies ||
        dependencies.some(
          (dependency) =>
            dependency.targetContextName === group.targetContextName &&
            dependency.projectionName === group.projectionName,
        )),
  );
  const outputPositionsByContext = new Map<string, Set<string>>();
  const unlistedOutputContexts = new Set<string>();
  let reactionsPending = false;
  // What a reaction appends comes after the receipt, which therefore cannot say what its readers need.
  const followsReaction = dependencies !== null && selectedGroups.some((group) => group.handlerKind === "reaction");

  if (dependencies) {
    for (const group of selectedGroups.filter((candidate) => candidate.handlerKind === "reaction")) {
      for (const runner of group.subscriptionRunners) {
        const source = input.receipt.sources.find(
          (candidate) => candidate.sourceContextName === runner.sourceContextName,
        );
        if (!source) continue;
        const status = await runner.refreshStatus({ sourceHead: false });
        const item = describePending(group, runner, status, source.maxGlobalPosition);
        if (source.eventIds.length === 0) {
          // A write too large to list its events cannot name the reaction's outputs either.
          if (BigInt(status.lastGlobalPosition) < BigInt(source.maxGlobalPosition)) {
            pending.push(item);
            reactionsPending = true;
          } else {
            unlistedOutputContexts.add(group.targetContextName);
          }
          continue;
        }
        let outputs = input.reactionOutputs.get(runner);
        const application = await runner.readReceiptApplicationOutputs?.(source.eventIds);
        if (application?.state === "failed") {
          failed.push(item);
          continue;
        }
        if (BigInt(status.lastGlobalPosition) < BigInt(source.maxGlobalPosition) || application?.state !== "applied") {
          pending.push(item);
          reactionsPending = true;
          continue;
        }
        if (!outputs) {
          outputs = application.outputPositions;
          input.reactionOutputs.set(runner, outputs);
        }
        const positions = outputPositionsByContext.get(group.targetContextName) ?? new Set<string>();
        for (const position of outputs) positions.add(position);
        outputPositionsByContext.set(group.targetContextName, positions);
      }
    }
  }

  for (const group of selectedGroups) {
    if (dependencies && group.handlerKind === "reaction") continue;

    for (const source of input.receipt.sources) {
      for (const runner of group.subscriptionRunners.filter(
        (candidate) => candidate.sourceContextName === source.sourceContextName,
      )) {
        const status = await runner.refreshStatus({ sourceHead: false });
        const requiredGlobalPosition = requiredPositionFor(
          input.handledEventRequirements.get(runner),
          source.maxGlobalPosition,
          status.lastGlobalPosition,
        );
        if (BigInt(status.lastGlobalPosition) >= BigInt(requiredGlobalPosition)) {
          continue;
        }

        if (
          source.eventIds.length > 0 &&
          runner.inlineApply === true &&
          runner.errorPolicy !== "global-strict" &&
          group.handlerKind !== "reaction" &&
          group.sideEffectOnly !== true &&
          runner.areReceiptEventsApplied
        ) {
          try {
            if (await runner.areReceiptEventsApplied(source.eventIds)) {
              continue;
            }
          } catch {
            // The application ledger is an optimization over the durable
            // checkpoint predicate. Query failures retain checkpoint-only
            // behavior so read consistency always fails closed.
          }
        }

        const item = describePending(group, runner, status, requiredGlobalPosition);
        pending.push(item);
        if (!followsReaction && group.handlerKind !== "reaction") {
          candidates.push({
            runner,
            item,
            checkpointKey: runner.checkpointKey,
            targetContextName: group.targetContextName,
            projectionName: group.projectionName,
            projectionRevision: group.projectionRevision,
            eventTypes: runner.eventTypes,
            streamPrefixes: runner.streamPrefixes,
            targetPool: group.targetPool,
            sourcePool: runner.getSourcePool?.(),
            receiptPosition: source.maxGlobalPosition,
          });
        }
      }
    }
  }

  if (dependencies && !reactionsPending && failed.length === 0) {
    for (const group of selectedGroups.filter((candidate) => candidate.handlerKind !== "reaction")) {
      for (const runner of group.subscriptionRunners) {
        if (unlistedOutputContexts.has(runner.sourceContextName)) {
          // The reactions have finished and committed all they wrote, so it is at or below the last
          // committed position now, whatever else is still in flight below that. A checkpoint moves
          // only over positions that are settled, so one that gets there has passed all of it.
          let required = input.unlistedOutputEnds.get(runner.sourceContextName);
          if (required === undefined) {
            required = await readLastCommitted(runner.sourceContextName, input.projectionGroups);
            input.unlistedOutputEnds.set(runner.sourceContextName, required);
          }
          input.destinationTargets.set(runner, required);
          const status = await runner.refreshStatus({ sourceHead: false });
          if (required === null || BigInt(status.lastGlobalPosition) < BigInt(required)) {
            pending.push(describePending(group, runner, status, required ?? status.lastGlobalPosition));
          }
          continue;
        }
        const positions = [...(outputPositionsByContext.get(runner.sourceContextName) ?? [])];
        if (positions.length === 0) continue;
        const application = await runner.readOutputApplicationStatus?.(positions);
        // A real runner always exposes this port. An unknown adapter cannot establish freshness.
        const required = input.destinationTargets.has(runner)
          ? input.destinationTargets.get(runner)!
          : application?.requiredGlobalPosition;
        if (required !== undefined) input.destinationTargets.set(runner, required);
        if (required === null) continue;
        const status = await runner.refreshStatus({ sourceHead: false });
        const item = describePending(
          group,
          runner,
          status,
          required ??
            positions.reduce((highest, position) => (BigInt(position) > BigInt(highest) ? position : highest)),
        );
        if (required === undefined || BigInt(status.lastGlobalPosition) < BigInt(required)) pending.push(item);
        else if (application?.failed) failed.push(item);
      }
    }
  }

  return { pending, failed, candidates };
}

/** One subscription the read waits for. Its lag is measured from what the read needs, not from the source head. */
function describePending(
  group: ReadConsistencyProjectionGroup,
  runner: ReadConsistencySubscriptionRunner,
  status: Awaited<ReturnType<ReadConsistencySubscriptionRunner["refreshStatus"]>>,
  requiredGlobalPosition: string,
) {
  const reached = BigInt(status.lastGlobalPosition) >= BigInt(requiredGlobalPosition);
  return {
    targetContextName: group.targetContextName,
    projectionName: group.projectionName,
    sourceContextName: runner.sourceContextName,
    checkpointKey: runner.checkpointKey ?? null,
    requiredGlobalPosition,
    lastGlobalPosition: status.lastGlobalPosition,
    state:
      status.state === "behind" || status.state === "caught-up" ? (reached ? "caught-up" : "behind") : status.state,
    lastError: status.lastError ?? null,
  };
}

export function attachReadConsistencyMiddleware(
  app: Readonly<{
    use(path: string, middleware: (context: unknown, next: () => Promise<void>) => Promise<unknown>): unknown;
  }>,
  mounts: readonly Pick<ResolvedApiMount, "contextName" | "mountPath" | "readFreshnessRoutes">[],
  projectionGroups: readonly ReadConsistencyProjectionGroup[],
  options: ReadConsistencyMiddlewareOptions = {},
): void {
  const contextsByMountPath = new Map<string, string[]>();
  const routeDependenciesByMountPath = new Map<string, ReturnType<typeof createRouteDependencyMatcher>[]>();
  const routeTuningByMountPath = new Map<string, ReturnType<typeof createRouteTuningMatcher>[]>();
  const nowMs = options.nowMs ?? Date.now;
  const sourceContextNames = new Set(
    projectionGroups.flatMap((group) => group.subscriptionRunners.map((runner) => runner.sourceContextName)),
  );
  // A caller writes the receipt, so a context that no projection here reads is not repeated by name.
  const auditedSourceContextNames = (receipt: Readonly<{ sources: readonly SourceCommitPosition[] }>) => [
    ...new Set(
      receipt.sources.map(({ sourceContextName }) =>
        sourceContextNames.has(sourceContextName) ? sourceContextName : "other",
      ),
    ),
  ];
  for (const mount of mounts) {
    contextsByMountPath.set(mount.mountPath, [...(contextsByMountPath.get(mount.mountPath) ?? []), mount.contextName]);
    for (const route of mount.readFreshnessRoutes ?? []) {
      routeDependenciesByMountPath.set(mount.mountPath, [
        ...(routeDependenciesByMountPath.get(mount.mountPath) ?? []),
        createRouteDependencyMatcher(mount.contextName, mount.mountPath, route, projectionGroups),
      ]);
    }
  }
  for (const [index, tuning] of (options.routeTuning ?? []).entries()) {
    routeTuningByMountPath.set(tuning.mountPath, [
      ...(routeTuningByMountPath.get(tuning.mountPath) ?? []),
      createRouteTuningMatcher(tuning, index),
    ]);
  }

  for (const [mountPath, contextNames] of contextsByMountPath) {
    const routeDependencyMatchers = routeDependenciesByMountPath.get(mountPath) ?? [];
    const routeTuningMatchers = routeTuningByMountPath.get(mountPath) ?? [];
    const longerMountPaths = [...contextsByMountPath.keys()].filter((candidate) => candidate.length > mountPath.length);

    app.use(normalizeMountWildcard(mountPath), async (context: unknown, next) => {
      const req = (
        context as {
          req?: {
            method?: string;
            header?: (name: string) => string | undefined;
            path?: string;
            url?: string;
          };
        }
      ).req;
      const startedAt = nowMs();
      const method = req?.method?.toUpperCase() ?? "GET";
      if (method !== "GET" && method !== "HEAD") {
        await next();
        return;
      }

      const requestPath = req?.path ?? (req?.url ? new URL(req.url).pathname : mountPath);
      if (longerMountPaths.some((candidate) => requestPath === candidate || requestPath.startsWith(`${candidate}/`))) {
        await next();
        return;
      }

      const readAfterWriteHeader = req?.header?.(CHASE_SETS_READ_AFTER_WRITE_HEADER);
      const receipt = decodeFreshWriteReceipt(readAfterWriteHeader);
      const requestedTargetContextHeader = req?.header?.(CHASE_SETS_READ_TARGET_CONTEXT_HEADER);
      const requestedTargetContextName =
        requestedTargetContextHeader && contextNames.includes(requestedTargetContextHeader)
          ? requestedTargetContextHeader
          : null;
      const routeFreshness = resolveRouteFreshnessForRequest({
        method,
        mountPath,
        path: req?.path,
        url: req?.url,
        requestedTargetContextName,
        matchers: routeDependencyMatchers,
      });
      const effectiveTargetContextName = routeFreshness.servingContextName ?? requestedTargetContextName;
      const targetContextNames = effectiveTargetContextName ? [effectiveTargetContextName] : contextNames;
      const routeTuning = resolveRouteTuningForRequest({
        method,
        mountPath,
        path: req?.path,
        url: req?.url,
        requestedTargetContextName: effectiveTargetContextName,
        matchers: routeTuningMatchers,
      });
      const effectiveExactDependencyMode = routeTuning?.exactDependencyMode ?? options.exactDependencyMode ?? "enabled";
      const exactDependencies = effectiveExactDependencyMode === "enabled" ? routeFreshness.dependencies : null;
      const waitTargetContextNames = exactDependencies
        ? [...new Set(exactDependencies.map((dependency) => dependency.targetContextName))]
        : targetContextNames;
      const waitMode: ReadConsistencyWaitMode = exactDependencies ? "exact-dependency" : "target-context";
      const timeoutMs = routeTuning?.timeoutMs ?? options.timeoutMs;
      const pollIntervalMs = routeTuning?.pollIntervalMs ?? options.pollIntervalMs;

      if (!receipt || receipt.sources.length === 0) {
        if (routeFreshness.routePaths.length > 0) {
          recordReadConsistencyAudit(options.recordReadConsistencyAudit, {
            type: "read-after-write.freshness",
            outcome: "missing-receipt",
            method,
            mountPath,
            routePaths: routeFreshness.routePaths,
            readAfterWriteHeaderPresent: Boolean(readAfterWriteHeader),
            readTargetContextHeaderPresent: Boolean(requestedTargetContextHeader),
            readTargetContextHeaderValid: Boolean(requestedTargetContextName),
            requestedTargetContextName,
            targetContextNames,
            waitMode,
            durationMs: nowMs() - startedAt,
            receiptSourceContextNames: [],
            receiptSourceCount: 0,
            receiptEventCount: 0,
            dependencies: exactDependencies ?? [],
            wakeRequestCount: 0,
            workSignalError: null,
            handledEventsOnly: options.handledEventsOnly ?? false,
            pending: [],
          });
        }
        await next();
        return;
      }

      let waitOutcome: ReadConsistencyWaitOutcome = { wakeRequestCount: 0, workSignalErrorPresent: false };
      try {
        waitOutcome = await waitForProjectionFreshness({
          projectionGroups,
          targetContextNames: waitTargetContextNames,
          receipt,
          dependencies: exactDependencies ?? undefined,
          timeoutMs,
          pollIntervalMs,
          handledEventsOnly: options.handledEventsOnly,
          workSignalGateway: options.workSignalGateway,
          workSignalMetadata: {
            mountPath,
            routePaths: routeFreshness.routePaths,
          },
          nowMs,
        });
      } catch (error) {
        if (error instanceof ProjectionFreshnessTimeoutError || error instanceof ProjectionFreshnessFailedError) {
          const applicationFailed = error instanceof ProjectionFreshnessFailedError;
          recordReadConsistencyAudit(options.recordReadConsistencyAudit, {
            type: "read-after-write.freshness",
            outcome: applicationFailed ? "failed" : "timeout",
            method,
            mountPath,
            routePaths: routeFreshness.routePaths,
            readAfterWriteHeaderPresent: Boolean(readAfterWriteHeader),
            readTargetContextHeaderPresent: Boolean(requestedTargetContextHeader),
            readTargetContextHeaderValid: Boolean(requestedTargetContextName),
            requestedTargetContextName,
            targetContextNames: error.details.targetContextNames,
            waitMode: error.details.waitMode,
            durationMs: nowMs() - startedAt,
            receiptSourceContextNames: auditedSourceContextNames(receipt),
            receiptSourceCount: receipt.sources.length,
            receiptEventCount: receipt.sources.reduce((count, source) => count + source.eventIds.length, 0),
            dependencies: error.details.dependencies,
            wakeRequestCount: error.details.wakeRequestCount,
            workSignalError: error.details.workSignalErrorPresent ? "present" : null,
            handledEventsOnly: options.handledEventsOnly ?? false,
            ...(error.details.handledEventWaits ? { handledEventWaits: error.details.handledEventWaits } : {}),
            pending: error.details.pending.map((pending) => ({
              ...pending,
              globalPositionLag: globalPositionLag(pending.requiredGlobalPosition, pending.lastGlobalPosition),
              lastError: pending.lastError ? "present" : null,
            })),
          });
          const json = (context as { json?: (body: unknown, status?: number) => unknown }).json;
          if (json) {
            return json(
              {
                error: {
                  code: applicationFailed ? "internal_error" : "projection_freshness_timeout",
                  message: error.message,
                  // Public body: redact raw projection error text and internal
                  // checkpoint topology; the audit record keeps the detail.
                  pending: error.details.pending.map((pending) => ({
                    targetContextName: pending.targetContextName,
                    projectionName: pending.projectionName,
                    sourceContextName: pending.sourceContextName,
                    requiredGlobalPosition: pending.requiredGlobalPosition,
                    lastGlobalPosition: pending.lastGlobalPosition,
                    state: pending.state,
                    lastError: pending.lastError ? "present" : null,
                  })),
                  waitMode: error.details.waitMode,
                  dependencies: error.details.dependencies,
                },
              },
              applicationFailed ? 500 : 503,
            );
          }
        }

        throw error;
      }

      recordReadConsistencyAudit(options.recordReadConsistencyAudit, {
        type: "read-after-write.freshness",
        outcome: "fresh",
        method,
        mountPath,
        routePaths: routeFreshness.routePaths,
        readAfterWriteHeaderPresent: Boolean(readAfterWriteHeader),
        readTargetContextHeaderPresent: Boolean(requestedTargetContextHeader),
        readTargetContextHeaderValid: Boolean(requestedTargetContextName),
        requestedTargetContextName,
        targetContextNames: waitTargetContextNames,
        waitMode,
        durationMs: nowMs() - startedAt,
        receiptSourceContextNames: auditedSourceContextNames(receipt),
        receiptSourceCount: receipt.sources.length,
        receiptEventCount: receipt.sources.reduce((count, source) => count + source.eventIds.length, 0),
        dependencies: exactDependencies ?? [],
        wakeRequestCount: waitOutcome.wakeRequestCount,
        workSignalError: waitOutcome.workSignalErrorPresent ? "present" : null,
        handledEventsOnly: options.handledEventsOnly ?? false,
        ...(waitOutcome.handledEventWaits ? { handledEventWaits: waitOutcome.handledEventWaits } : {}),
        pending: [],
      });
      await next();
    });
  }
}

function recordReadConsistencyAudit(
  recorder: ((record: ReadConsistencyAuditRecord) => void) | undefined,
  record: ReadConsistencyAuditRecord,
): void {
  try {
    recorder?.(record);
  } catch {
    // Audit logging must never disrupt request handling.
  }
}

function normalizeResolvedDependencies(
  dependencies: readonly ResolvedReadConsistencyDependency[],
): readonly ResolvedReadConsistencyDependency[] {
  const seen = new Set<string>();
  const normalized: ResolvedReadConsistencyDependency[] = [];

  for (const dependency of dependencies) {
    const key = `${dependency.targetContextName}:${dependency.projectionName}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    normalized.push(dependency);
  }

  return normalized;
}

function createRouteDependencyMatcher(
  contextName: string,
  mountPath: string,
  route: ReadConsistencyRouteDependency,
  projectionGroups: readonly ReadConsistencyProjectionGroup[],
) {
  const methods = new Set((route.methods ?? ["GET", "HEAD"]).map((method) => method.toUpperCase()));
  const routePath = normalizeRoutePath(route.routePath);
  if (route.useServingContext && /[:*]/u.test(routePath)) {
    throw new Error(`Serving-context freshness requires a literal route: ${mountPath}${routePath}`);
  }
  const routePattern = compileMountRelativeRoutePattern(route.routePath);
  const dependencies = route.dependencies.flatMap((dependency) =>
    resolveReadConsistencyDependency(contextName, dependency, projectionGroups),
  );

  return {
    contextName,
    mountPath,
    routePath,
    useServingContext: route.useServingContext,
    methods,
    routePattern,
    dependencies,
  };
}

function createRouteTuningMatcher(tuning: ReadConsistencyRouteTuning, index: number) {
  const methods = new Set((tuning.methods ?? ["GET", "HEAD"]).map((method) => method.toUpperCase()));
  const routePath = normalizeRoutePath(tuning.routePath);

  return {
    ...tuning,
    routePath,
    index,
    methods,
    routePattern: compileMountRelativeRoutePattern(routePath),
  };
}

export function resolveReadConsistencyDependency(
  contextName: string,
  dependency: ReadConsistencyDependencyDeclaration,
  projectionGroups: readonly ReadConsistencyProjectionGroup[],
): readonly ResolvedReadConsistencyDependency[] {
  const targetContextName = dependency.targetContextName ?? contextName;

  if ("projectionName" in dependency && dependency.projectionName) {
    const group = projectionGroups.find(
      (candidate) =>
        candidate.targetContextName === targetContextName && candidate.projectionName === dependency.projectionName,
    );
    if (!group) {
      throw new Error(
        `Read freshness dependency '${targetContextName}.${dependency.projectionName}' does not match a mounted projection group.`,
      );
    }

    return [{ targetContextName, projectionName: dependency.projectionName }];
  }

  const tableName = dependency.readModelTable;
  if (!tableName) {
    throw new Error("Read freshness dependency must declare projectionName or readModelTable.");
  }
  const owners = projectionGroups.filter(
    (candidate) => candidate.targetContextName === targetContextName && candidate.ownedTables?.includes(tableName),
  );
  if (owners.length === 0) {
    throw new Error(
      `Read freshness dependency table '${targetContextName}.${tableName}' does not match a mounted projection group owned table.`,
    );
  }
  if (owners.length > 1) {
    throw new Error(
      `Read freshness dependency table '${targetContextName}.${tableName}' is owned by multiple mounted projection groups: ${owners
        .map((owner) => owner.projectionName)
        .join(", ")}.`,
    );
  }

  return [{ targetContextName, projectionName: owners[0].projectionName }];
}

function resolveRouteTuningForRequest(
  input: Readonly<{
    method: string;
    mountPath: string;
    path?: string;
    url?: string;
    requestedTargetContextName: string | null;
    matchers: readonly ReturnType<typeof createRouteTuningMatcher>[];
  }>,
): ReadConsistencyRouteTuning | null {
  const relativePath = normalizeRequestRelativePath(input.mountPath, input.path, input.url);
  const matches = input.matchers.filter(
    (matcher) =>
      matcher.methods.has(input.method) &&
      matcher.routePattern.test(relativePath) &&
      (!matcher.targetContextName || matcher.targetContextName === input.requestedTargetContextName),
  );
  if (matches.length === 0) {
    return null;
  }

  const [selected] = [...matches].sort((left, right) => {
    const targetContextScore = Number(Boolean(right.targetContextName)) - Number(Boolean(left.targetContextName));
    if (targetContextScore !== 0) {
      return targetContextScore;
    }

    const routeSpecificityScore = right.routePath.length - left.routePath.length;
    if (routeSpecificityScore !== 0) {
      return routeSpecificityScore;
    }

    return left.index - right.index;
  });

  return {
    mountPath: selected.mountPath,
    routePath: selected.routePath,
    ...(selected.targetContextName ? { targetContextName: selected.targetContextName } : {}),
    ...(selected.timeoutMs ? { timeoutMs: selected.timeoutMs } : {}),
    ...(selected.pollIntervalMs ? { pollIntervalMs: selected.pollIntervalMs } : {}),
    ...(selected.exactDependencyMode ? { exactDependencyMode: selected.exactDependencyMode } : {}),
  };
}

function resolveRouteFreshnessForRequest(
  input: Readonly<{
    method: string;
    mountPath: string;
    path?: string;
    url?: string;
    requestedTargetContextName: string | null;
    matchers: readonly ReturnType<typeof createRouteDependencyMatcher>[];
  }>,
): Readonly<{
  routePaths: readonly string[];
  dependencies: readonly ResolvedReadConsistencyDependency[] | null;
  servingContextName?: string;
}> {
  const relativePath = normalizeRequestRelativePath(input.mountPath, input.path, input.url);
  const matches = input.matchers.filter(
    (matcher) => matcher.methods.has(input.method) && matcher.routePattern.test(relativePath),
  );
  const servingContexts = new Set(
    matches.filter((matcher) => matcher.useServingContext).map((matcher) => matcher.contextName),
  );
  if (servingContexts.size > 1) {
    throw new Error(`Conflicting serving contexts for freshness at ${input.mountPath}${relativePath}`);
  }
  const [servingContextName] = servingContexts;
  const targetContextName = servingContextName ?? input.requestedTargetContextName;
  const targetMatches = targetContextName
    ? matches.filter((matcher) => matcher.contextName === targetContextName)
    : matches;
  const dependencies = normalizeResolvedDependencies(targetMatches.flatMap((matcher) => matcher.dependencies));

  return {
    routePaths: [...new Set(targetMatches.map((matcher) => matcher.routePath))],
    dependencies: dependencies.length > 0 ? dependencies : null,
    ...(servingContextName ? { servingContextName } : {}),
  };
}

function globalPositionLag(requiredGlobalPosition: string, lastGlobalPosition: string): string {
  const lag = BigInt(requiredGlobalPosition) - BigInt(lastGlobalPosition);
  return lag > 0n ? lag.toString() : "0";
}

function normalizeRequestRelativePath(mountPath: string, path?: string, url?: string): string {
  const requestPath = path ?? (url ? new URL(url).pathname : mountPath);
  const withoutMount = requestPath.startsWith(mountPath) ? requestPath.slice(mountPath.length) : requestPath;
  const normalized = withoutMount.startsWith("/") ? withoutMount : `/${withoutMount}`;
  return normalized === "/" ? "/" : normalized.replace(/\/+$/, "");
}

function compileMountRelativeRoutePattern(routePath: string): RegExp {
  const normalized = normalizeRoutePath(routePath);
  const parts = normalized.split("/").filter(Boolean);
  const source = parts
    .map((part) => {
      if (part === "*") {
        return ".+";
      }
      if (part.startsWith(":")) {
        return "[^/]+";
      }
      return escapeRegex(part);
    })
    .join("/");

  return new RegExp(`^/${source}$`);
}

function normalizeRoutePath(routePath: string): string {
  const trimmed = routePath.trim();
  if (!trimmed || trimmed === "/") {
    return "/";
  }
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeadingSlash.replace(/\/+$/, "");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function mountApiRouters(
  app: Readonly<{
    route(path: string, router: unknown): unknown;
  }>,
  mounts: readonly ResolvedApiMount[],
): void {
  for (const mount of mounts) {
    app.route(mount.mountPath, mount.router);
  }
}

export type ApiRouteAcceptedPathProjection = Readonly<{
  acceptedPath: string;
  collisionPath: string;
}>;

export type ApiRouteCollisionProjection = Readonly<{
  combinedPath: string;
  acceptedPathProjections: readonly ApiRouteAcceptedPathProjection[];
  collisionShape: readonly string[];
}>;

export type ApiRouteCollisionRecord = Readonly<{
  context: string;
  contextMountOrdinal: number;
  routerOrdinal: number;
  routeOrdinal: number;
  method: string;
  rawPath: string;
  combinedPath: string;
  acceptedPathProjections: readonly ApiRouteAcceptedPathProjection[];
  collisionShape: readonly string[];
  handlerIdentity: Readonly<{
    name: string;
    arity: number;
    sourceSha256: string;
  }>;
}>;

export type ApiRouteCollisionGroup = Readonly<{
  method: string;
  collisionShape: readonly string[];
  records: readonly ApiRouteCollisionRecord[];
}>;

export type ApiRouteTableCensusReport = Readonly<{
  scanned: number;
  total: number;
  routeCount: number;
  duplicateGroups: readonly ApiRouteCollisionGroup[];
}>;

export type ApiRouteTableCensusErrorCode =
  | "E_ROUTE_SHAPE"
  | "E_ROUTE_PATTERN"
  | "E_ROUTE_COLLISION"
  | "E_ROUTE_SCAN_INCOMPLETE";

export class ApiRouteTableCensusError extends Error {
  public readonly code: ApiRouteTableCensusErrorCode;
  public readonly report: ApiRouteTableCensusReport;

  public constructor(code: ApiRouteTableCensusErrorCode, message: string, report: ApiRouteTableCensusReport) {
    super(`${code}: ${message} scanned=${report.scanned}/${report.total}.`);
    this.name = "ApiRouteTableCensusError";
    this.code = code;
    this.report = report;
  }
}

function routePatternError(message: string): never {
  throw new ApiRouteTableCensusError("E_ROUTE_PATTERN", message, {
    scanned: 0,
    total: 0,
    routeCount: 0,
    duplicateGroups: [],
  });
}

function collisionPathForAcceptedPath(acceptedPath: string): string {
  const segments = splitRoutingPath(acceptedPath);
  if (!Array.isArray(segments) || segments.some((segment) => typeof segment !== "string")) {
    return routePatternError(`Target splitRoutingPath returned an invalid result for '${acceptedPath}'.`);
  }

  let parameterPosition = 0;
  const collisionSegments = segments.map((segment, index) => {
    if (segment === "*" || !segment.startsWith(":")) {
      return segment;
    }

    const pattern = getPattern(segment, segments[index + 1]);
    if (pattern === null || pattern === "*") {
      return routePatternError(`Target getPattern rejected '${segment}' in '${acceptedPath}'.`);
    }

    parameterPosition += 1;
    const braceStart = segment.indexOf("{");
    const exactPattern = braceStart === -1 ? "" : segment.slice(braceStart);
    return `:p${parameterPosition}${exactPattern}`;
  });

  return `/${collisionSegments.join("/")}`;
}

export function deriveApiRouteCollisionProjection(mountPath: string, rawPath: string): ApiRouteCollisionProjection {
  const combinedPath = mergePath(mountPath, rawPath);
  if (typeof combinedPath !== "string") {
    return routePatternError("Target mergePath returned a non-string result.");
  }

  const expanded = checkOptionalParameter(combinedPath);
  if (expanded !== null && (!Array.isArray(expanded) || expanded.some((value) => typeof value !== "string"))) {
    return routePatternError(`Target checkOptionalParameter returned an invalid result for '${combinedPath}'.`);
  }
  const acceptedPaths = expanded === null ? [combinedPath] : expanded;
  if (acceptedPaths.length === 0) {
    return routePatternError(`Target checkOptionalParameter returned an empty expansion for '${combinedPath}'.`);
  }

  const acceptedPathProjections = acceptedPaths.map((acceptedPath) => ({
    acceptedPath,
    collisionPath: collisionPathForAcceptedPath(acceptedPath),
  }));

  return {
    combinedPath,
    acceptedPathProjections,
    collisionShape: acceptedPathProjections.map(({ collisionPath }) => collisionPath),
  };
}

function readRouterRoutes(router: unknown): readonly unknown[] | null {
  if ((typeof router !== "object" && typeof router !== "function") || router === null || !("routes" in router)) {
    return null;
  }
  return Array.isArray(router.routes) ? router.routes : null;
}

function handlerIdentity(handler: Function): ApiRouteCollisionRecord["handlerIdentity"] {
  let source: string;
  try {
    source = Function.prototype.toString.call(handler);
  } catch {
    routePatternError("Route handler source is unreadable.");
  }

  return {
    name: handler.name || "(anonymous)",
    arity: handler.length,
    sourceSha256: createHash("sha256").update(source).digest("hex"),
  };
}

function collisionRecord(
  mount: ResolvedApiMount,
  route: unknown,
  routeOrdinal: number,
): ApiRouteCollisionRecord | null {
  if (
    typeof route !== "object" ||
    route === null ||
    !("method" in route) ||
    typeof route.method !== "string" ||
    !("path" in route) ||
    typeof route.path !== "string" ||
    !("handler" in route) ||
    typeof route.handler !== "function"
  ) {
    return null;
  }

  const projection = deriveApiRouteCollisionProjection(mount.mountPath, route.path);
  return {
    context: mount.contextName,
    contextMountOrdinal: mount.contextMountOrdinal,
    routerOrdinal: mount.contextMountOrdinal,
    routeOrdinal,
    method: route.method,
    rawPath: route.path,
    ...projection,
    handlerIdentity: handlerIdentity(route.handler),
  };
}

function describeCollisionRecord(record: ApiRouteCollisionRecord): string {
  return JSON.stringify(record);
}

export function assertApiRouteTableHasNoCollisions(mounts: readonly ResolvedApiMount[]): ApiRouteTableCensusReport {
  const records: ApiRouteCollisionRecord[] = [];
  let scanned = 0;

  for (const mount of mounts) {
    const routes = readRouterRoutes(mount.router);
    if (!routes) {
      throw new ApiRouteTableCensusError(
        "E_ROUTE_SHAPE",
        `Context '${mount.contextName}' API entry ${mount.contextMountOrdinal} has no readable route table`,
        { scanned, total: mounts.length, routeCount: records.length, duplicateGroups: [] },
      );
    }

    for (let index = 0; index < routes.length; index += 1) {
      let record: ApiRouteCollisionRecord | null;
      try {
        record = collisionRecord(mount, routes[index], index + 1);
      } catch (error) {
        if (error instanceof ApiRouteTableCensusError) {
          throw new ApiRouteTableCensusError(
            error.code,
            `Context '${mount.contextName}' API entry ${mount.contextMountOrdinal} route ${index + 1} is invalid: ${error.message}`,
            { scanned, total: mounts.length, routeCount: records.length, duplicateGroups: [] },
          );
        }
        throw error;
      }
      if (!record) {
        throw new ApiRouteTableCensusError(
          "E_ROUTE_SHAPE",
          `Context '${mount.contextName}' API entry ${mount.contextMountOrdinal} route ${index + 1} has an unreadable public shape`,
          { scanned, total: mounts.length, routeCount: records.length, duplicateGroups: [] },
        );
      }
      records.push(record);
    }
    scanned += 1;
  }

  if (scanned < mounts.length) {
    throw new ApiRouteTableCensusError("E_ROUTE_SCAN_INCOMPLETE", "API route-table census was incomplete", {
      scanned,
      total: mounts.length,
      routeCount: records.length,
      duplicateGroups: [],
    });
  }

  const recordsByCollision = new Map<string, ApiRouteCollisionRecord[]>();
  for (const record of records) {
    const key = JSON.stringify([record.method, record.collisionShape]);
    const group = recordsByCollision.get(key);
    if (group) {
      group.push(record);
    } else {
      recordsByCollision.set(key, [record]);
    }
  }
  const duplicateGroups = [...recordsByCollision.values()]
    .filter((group) => group.length > 1)
    .map((group) => ({
      method: group[0].method,
      collisionShape: group[0].collisionShape,
      records: group,
    }));
  const report = { scanned, total: mounts.length, routeCount: records.length, duplicateGroups };

  if (duplicateGroups.length > 0) {
    const members = duplicateGroups.flatMap((group) => group.records.map(describeCollisionRecord)).join("; ");
    throw new ApiRouteTableCensusError("E_ROUTE_COLLISION", `API route-table collision detected: ${members}`, report);
  }

  return report;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
