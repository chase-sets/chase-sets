import {
  createCheckpointKey,
  loadSubscriptionCheckpoint,
  waitForProjectionFreshness,
  type ReadConsistencyWorkSignalGateway,
} from "@chase-sets/bounded-context-runtime";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { FreshWriteReceipt } from "@chase-sets/http/responses";

const AUTH_CONTEXT_NAME = "auth";
const IDENTITY_SOURCE_CONTEXT = "identity";
// Matches the subscriptionVersion declared for each of Auth's Identity projections in
// bounded-contexts/auth/context.json; bumping one there must update its checkpoint identity here.
const IDENTITY_SUBSCRIPTION_VERSION = 1;

/**
 * Whether Auth's projections of Identity reached a write: `fresh` when they did, `behind` when
 * the bounded wait ended first or a checkpoint could not be read.
 */
export type IdentityProjectionFreshness = "fresh" | "behind";

export type IdentityProjectionFreshnessWaiter = (receipt: FreshWriteReceipt) => Promise<IdentityProjectionFreshness>;

function identityCheckpointKey(projectionName: string) {
  return createCheckpointKey({
    projectionName,
    sourceContextName: IDENTITY_SOURCE_CONTEXT,
    subscriptionVersion: IDENTITY_SUBSCRIPTION_VERSION,
  });
}

/** Reads the last Identity position one of Auth's projections applied, from Auth's own database. */
export async function readIdentityProjectionPosition(db: PgQueryable, projectionName: string): Promise<string> {
  return String((await loadSubscriptionCheckpoint(db, identityCheckpointKey(projectionName))) ?? ZERO_GLOBAL_POSITION);
}

/**
 * Builds a strictly bounded waiter that lets the named projections catch up to an Identity
 * write. Reuses the shared `waitForProjectionFreshness` mechanism, and with the host's
 * work-signal gateway it wakes them rather than only polling. It never throws: a timeout or a
 * failed checkpoint read answers `behind`, and the caller decides what that means.
 */
export function createIdentityProjectionFreshnessWaiter(
  input: Readonly<{
    projectionNames: readonly string[];
    routePath: string;
    readProjectionPosition: (projectionName: string) => Promise<string>;
    workSignalGateway?: ReadConsistencyWorkSignalGateway;
    timeoutMs?: number;
    pollIntervalMs?: number;
    nowMs?: () => number;
  }>,
): IdentityProjectionFreshnessWaiter {
  const projectionGroups = input.projectionNames.map((projectionName) => ({
    targetContextName: AUTH_CONTEXT_NAME,
    projectionName,
    subscriptionRunners: [
      {
        sourceContextName: IDENTITY_SOURCE_CONTEXT,
        checkpointKey: identityCheckpointKey(projectionName),
        refreshStatus: async () => ({
          lastGlobalPosition: await input.readProjectionPosition(projectionName),
          state: "unknown",
          lastError: null,
        }),
      },
    ],
  }));

  return async (receipt) => {
    try {
      await waitForProjectionFreshness({
        projectionGroups,
        targetContextNames: [AUTH_CONTEXT_NAME],
        dependencies: input.projectionNames.map((projectionName) => ({
          targetContextName: AUTH_CONTEXT_NAME,
          projectionName,
        })),
        receipt,
        timeoutMs: input.timeoutMs,
        pollIntervalMs: input.pollIntervalMs,
        workSignalGateway: input.workSignalGateway,
        workSignalMetadata: { routePaths: [input.routePath] },
        nowMs: input.nowMs,
      });
      return "fresh";
    } catch {
      return "behind";
    }
  };
}
