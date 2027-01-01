import {
  aggregateSellerAttentionQueue,
  type SellerAttentionContext,
  type SellerAttentionQueue,
  type SellerAttentionSource,
  type SellerAttentionSourceId,
} from "@chase-sets/seller-attention-queue";

/** Sources the caller may not read. */
export type WithheldSellerAttentionSources = ReadonlySet<SellerAttentionSourceId>;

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
        sources.map((source) => (withheld?.has(source.id) ? withhold(source) : source)),
        context,
        (source, error) => {
          if (withheld?.has(source)) return;
          console.warn("[marketplace] a source of the seller attention queue could not be read", {
            source,
            accountId: context.accountId,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      ),
  };
}

function withhold({ id }: SellerAttentionSource): SellerAttentionSource {
  return { id, load: () => Promise.reject(new Error("withheld")) };
}
