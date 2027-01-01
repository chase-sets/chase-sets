import {
  loadProjectionGroupGeneration,
  readLastCommittedGlobalPosition,
  type ContextProjectionGroup,
} from "@chase-sets/bounded-context-runtime";

export type ProjectionReaderLag = Readonly<{
  targetContextName: string;
  projectionName: string;
  /** Source positions the stored checkpoint is behind the source; null when this process does not mount the reader. */
  eventsBehind: bigint | null;
  /** The stored checkpoint, by which a caller sees whether the reader moves. */
  checkpoint: string | null;
  /** Its read model is being rebuilt, or has to be, so what it is behind says nothing about new events. */
  rebuilding: boolean;
}>;

type ReaderGroup = Pick<ContextProjectionGroup, "targetContextName" | "projectionName" | "targetPool"> &
  Readonly<{
    subscriptionRunners: readonly Pick<
      ContextProjectionGroup["subscriptionRunners"][number],
      "sourceContextName" | "refreshStatus" | "getSourcePool"
    >[];
  }>;

/**
 * How far readers of one source context are behind it, by position: each reader's stored
 * checkpoint against the last event committed in the source. The reads are small and take no part
 * in a projection pass: three on each reader's database, then one of the source, which takes no
 * append fence. The source is read last, so a reader is never shown further along than it is.
 */
export function createProjectionReaderLagReader(
  runtime: Readonly<{ projectionGroups: readonly ReaderGroup[] }>,
  sourceContextName: string,
  readers: readonly Readonly<{ targetContextName: string; projectionName: string }>[],
): () => Promise<readonly ProjectionReaderLag[]> {
  return async () => {
    const read: (Readonly<{ targetContextName: string; projectionName: string }> &
      Readonly<{ checkpoint: string | null; rebuilding: boolean }>)[] = [];
    let sourcePool: ReturnType<NonNullable<ReaderGroup["subscriptionRunners"][number]["getSourcePool"]>> | undefined;
    // One after another, so the check never holds more than one pooled connection.
    for (const reader of readers) {
      const group = runtime.projectionGroups.find(
        (candidate) =>
          candidate.targetContextName === reader.targetContextName &&
          candidate.projectionName === reader.projectionName,
      );
      const runner = group?.subscriptionRunners.find((candidate) => candidate.sourceContextName === sourceContextName);
      const pool = runner?.getSourcePool?.();
      if (!group || !runner || !pool) {
        read.push({ ...reader, checkpoint: null, rebuilding: false });
        continue;
      }
      sourcePool = pool;
      const status = await runner.refreshStatus({ sourceHead: false });
      const generation = group.targetPool ? await loadProjectionGroupGeneration(group.targetPool, reader) : null;
      read.push({
        ...reader,
        checkpoint: status.lastGlobalPosition,
        rebuilding: status.recoveryRequired === true || (generation !== null && generation.state !== "active"),
      });
    }
    const head = sourcePool ? BigInt(await readLastCommittedGlobalPosition(sourcePool)) : 0n;
    return read.map((reader) => {
      if (reader.checkpoint === null) return { ...reader, eventsBehind: null };
      const behind = head - BigInt(reader.checkpoint);
      return { ...reader, eventsBehind: behind > 0n ? behind : 0n };
    });
  };
}
