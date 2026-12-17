import {
  createProjectionAwarePool,
  createSubscriptionRunner,
  type ContextSubscriptionRunner,
} from "@chase-sets/bounded-context-runtime";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { buildDiscoveryCategoryProjectionHandlers } from "../../features/categories/read-model/projection";

// The incumbent TypeScript handlers of groups only the native Discovery host applies. They are
// the parity tests' reference and let TypeScript-only harnesses stand in for the host; no
// runtime registers them.
const referenceHandlers: Readonly<Record<string, (db: PgTransactionalPool) => object>> = {
  "discovery-category-projection": (db) => buildDiscoveryCategoryProjectionHandlers(db),
};

/**
 * The runner as the incumbent applied it, for a harness with no native host: the same
 * checkpoint, events and order, applied by the reference handlers. The handlers query through the
 * target's projection-aware facade, as the incumbent runtime's services did, so they run on the
 * projection transaction. Other runners are returned as is.
 */
export function nativeHostReferenceRunner(
  runner: ContextSubscriptionRunner,
  pools: Readonly<{ target: PgTransactionalPool; source: PgTransactionalPool }>,
): ContextSubscriptionRunner {
  if (runner.nativeHost !== true) return runner;
  const handlers = referenceHandlers[runner.projectionName];
  if (!handlers) throw new Error(`No reference handlers for native host projection '${runner.projectionName}'.`);
  const reference = createSubscriptionRunner(runner.targetContextName, pools.target, pools.source, {
    subscriptionName: runner.subscriptionName,
    handlerKind: "projection",
    sourceContextName: runner.sourceContextName,
    projectionName: runner.projectionName,
    subscriptionVersion: runner.subscriptionVersion,
    eventTypes: runner.eventTypes,
    streamPrefixes: runner.streamPrefixes,
    errorPolicy: runner.errorPolicy,
    checkpointBatchSize: runner.checkpointBatchSize,
    projectionCascadeChunkSize: runner.projectionCascadeChunkSize,
    projectionTransactionTimeoutMs: runner.projectionTransactionTimeoutMs,
    projectionStatementTimeoutMs: runner.projectionStatementTimeoutMs,
    order: runner.order,
    handlers: handlers(createProjectionAwarePool(pools.target)) as never,
  });
  if (reference.checkpointKey !== runner.checkpointKey)
    throw new Error(`Reference runner for '${runner.checkpointKey}' would write another checkpoint.`);
  return reference;
}
