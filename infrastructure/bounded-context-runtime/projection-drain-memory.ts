import { compareGlobalPosition, type GlobalPosition } from "@chase-sets/event-core/storage";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ContextProjectionGroup } from "./projection-groups";
import { loadSubscriptionCheckpointRecoveryStates, readSourceHeadGlobalPosition } from "./subscription-store";

type SettledSubscription = Readonly<{
  /** Every event up to here was read and left nothing to apply. */
  through: GlobalPosition;
  /** The checkpoint stored at that moment; a lower or missing one means the group was reset since. */
  checkpoint: GlobalPosition;
}>;

/**
 * What a sequence of runtime-wide drains already proved, so a later drain can pass over a group that has
 * nothing to apply. A seed drains the whole runtime after every context it seeds, and most groups read
 * sources that did not change in between.
 */
export type ProjectionDrainMemory = Readonly<{
  /** The groups, read from the database now, that still have applied everything their sources hold. */
  readSettledGroups: (groups: readonly ContextProjectionGroup[]) => Promise<ReadonlySet<ContextProjectionGroup>>;
  /** Records a group whose drain just ended without applying anything. Call it while its lease is held. */
  recordSettled: (group: ContextProjectionGroup) => Promise<void>;
}>;

export function createProjectionDrainMemory(
  mountedContexts: readonly Readonly<{ contextName: string; pool: PgTransactionalPool }>[],
): ProjectionDrainMemory {
  const pools = new Map(mountedContexts.map((entry) => [entry.contextName, entry.pool]));
  const settled = new Map<ContextProjectionGroup, ReadonlyMap<string, SettledSubscription>>();

  return {
    readSettledGroups: async (groups) => {
      const candidates = groups.filter((group) => settled.has(group));
      const heads = new Map<string, GlobalPosition>();
      const checkpointKeysByTarget = new Map<string, string[]>();
      for (const group of candidates) {
        const keys = checkpointKeysByTarget.get(group.targetContextName) ?? [];
        checkpointKeysByTarget.set(group.targetContextName, keys);
        for (const runner of group.subscriptionRunners) {
          keys.push(runner.checkpointKey);
          if (!heads.has(runner.sourceContextName)) {
            heads.set(
              runner.sourceContextName,
              await readSourceHeadGlobalPosition(pools.get(runner.sourceContextName)!),
            );
          }
        }
      }
      const checkpoints = new Map<string, Awaited<ReturnType<typeof loadSubscriptionCheckpointRecoveryStates>>>();
      for (const [contextName, keys] of checkpointKeysByTarget) {
        checkpoints.set(contextName, await loadSubscriptionCheckpointRecoveryStates(pools.get(contextName)!, keys));
      }

      return new Set(
        candidates.filter((group) =>
          group.subscriptionRunners.every((runner) => {
            const proof = settled.get(group)!.get(runner.checkpointKey);
            const stored = checkpoints.get(group.targetContextName)!.get(runner.checkpointKey);
            return (
              proof !== undefined &&
              stored?.checkpoint != null &&
              !stored.recoveryRequired &&
              compareGlobalPosition(stored.checkpoint, proof.checkpoint) >= 0 &&
              compareGlobalPosition(heads.get(runner.sourceContextName)!, proof.through) <= 0
            );
          }),
        ),
      );
    },
    recordSettled: async (group) => {
      settled.delete(group);
      const { subscriptionRunners, targetContextName } = group;
      if (
        ![targetContextName, ...subscriptionRunners.map((runner) => runner.sourceContextName)].every((name) =>
          pools.has(name),
        )
      )
        return;
      const through = new Map(
        subscriptionRunners.map((runner) => [runner.checkpointKey, runner.getStatus().lastGlobalPosition]),
      );
      const stored = await loadSubscriptionCheckpointRecoveryStates(pools.get(targetContextName)!, [...through.keys()]);
      const proofs = new Map<string, SettledSubscription>();
      for (const [checkpointKey, position] of through) {
        const state = stored.get(checkpointKey);
        if (state?.checkpoint == null || state.recoveryRequired) return;
        proofs.set(checkpointKey, { through: position, checkpoint: state.checkpoint });
      }
      settled.set(group, proofs);
    },
  };
}
