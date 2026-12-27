import {
  aggregateSellerAttentionQueue,
  type SellerAttentionContext,
  type SellerAttentionQueue,
  type SellerAttentionSource,
  type SellerAttentionSourceId,
} from "@chase-sets/seller-attention-queue";

/** Sources the caller may not read, each with the reason the queue gives for leaving it out. */
export type WithheldSellerAttentionSources = ReadonlyMap<SellerAttentionSourceId, string>;

export type SellerAttentionQueuePort = Readonly<{
  /** Withheld sources are never loaded: the queue reports them as unavailable. */
  loadQueue: (
    context: SellerAttentionContext,
    withheld?: WithheldSellerAttentionSources,
  ) => Promise<SellerAttentionQueue>;
}>;

export function createSellerAttentionQueueRuntime(sources: readonly SellerAttentionSource[]): SellerAttentionQueuePort {
  return {
    loadQueue: (context, withheld) =>
      aggregateSellerAttentionQueue(
        sources.map((source) => withholdSource(source, withheld?.get(source.id))),
        context,
      ),
  };
}

function withholdSource(source: SellerAttentionSource, reason: string | undefined): SellerAttentionSource {
  return reason === undefined ? source : { id: source.id, load: () => Promise.reject(new Error(reason)) };
}
