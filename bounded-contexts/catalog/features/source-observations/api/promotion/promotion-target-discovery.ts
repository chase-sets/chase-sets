import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStore } from "@chase-sets/event-core/event-store";
import {
  compareGlobalPosition,
  EVENT_STORE_READ_PAGE_SIZE_MAX,
  type StoredEvent,
} from "@chase-sets/event-core/storage";
import type { JsonValue } from "@chase-sets/primitives/json";
import {
  evolveSourceObservation,
  evolveSourceObservationWithoutSourcePayload,
  initialSourceObservationState,
  isSameSourceObservationRevision,
  SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
  sourceObservationLinkExternalKey,
  type SourceObservationEvent,
  type SourceObservationState,
} from "../../domain/domain";
import {
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemEvent,
  type CatalogItemState,
} from "../../../catalog-items/domain/domain";
import {
  promotionTargetBindingStream,
  promotionTargetKeyIdentity,
  promotionTargetKeySchema,
  canonicalPromotionTargetKey,
  retainedPromotionTargetBindingStream,
  sourceObservationTargetId,
  sourceObservationTargetKeys,
  type PromotionReferenceKey,
  type PromotionTargetKey,
} from "./promotion-target-identity";
import { canonicalPromotionReferenceText } from "./promotion-reference-canonicalization";
import { describesDifferentCards } from "./catalog-merge-candidate-matcher";

const sourceStreamPrefix = "catalog.source-observation-";

export const promotionTargetBindingSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    key: promotionTargetKeySchema,
    targetId: z.string().min(1).max(2048),
    operationId: z.string().min(1).max(2048),
    generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    execution: z
      .object({
        planFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        baselineVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        batches: z
          .array(
            z
              .array(
                z.object({ eventType: z.string().min(1).max(256), payload: z.record(z.string(), z.json()) }).strict(),
              )
              .max(100),
          )
          .max(1000),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PromotionTargetBinding = z.infer<typeof promotionTargetBindingSchema>;
export const promotionTargetReleaseSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    key: promotionTargetKeySchema,
    previousTargetId: z.string().min(1).max(2048),
    operationId: z.string().min(1).max(2048),
    generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    reason: z.string().min(1).max(512),
  })
  .strict();
export type PromotionTargetRelease = z.infer<typeof promotionTargetReleaseSchema>;
/** `sourcePayload` is always null here. `readPromotionTargetSourcePayload` loads the one a caller needs. */
export type PromotionTargetSource = Readonly<{
  state: SourceObservationState;
  revisions: readonly SourceObservationState[];
  /** The stream version that completed the revision at the same index. */
  revisionVersions: readonly number[];
}>;
/**
 * An item id that one provider gives to different cards. It identifies neither of them, so it
 * never finds or claims an Item.
 */
export type SharedPromotionReference = Readonly<{
  key: PromotionReferenceKey;
  /** The Item that claimed the id before a second card carried it. */
  binding: PromotionTargetBinding | null;
  /** The Items linked to the id now, whether or not they claimed it. */
  holders: ReadonlySet<string>;
  /** False once the provider's latest records no longer give the id to different cards. */
  current: boolean;
}>;
export type PromotionTargetDiscovery = Readonly<{
  /** The keys that identify the target. A shared reference is never one of them. */
  keys: ReadonlyMap<string, PromotionTargetKey>;
  shared: ReadonlyMap<string, SharedPromotionReference>;
  histories: ReadonlyMap<string, readonly StoredEvent[]>;
  sources: ReadonlyMap<string, PromotionTargetSource>;
  items: ReadonlyMap<string, CatalogItemState>;
  bindings: ReadonlyMap<string, PromotionTargetBinding | null>;
}>;

/**
 * Whether the key's most recent binding event that involves one of these
 * targets is a release. A later binding to an unrelated target (for example a
 * candidate's own allocated target left by an attempt that failed after it
 * acquired) does not restore the released source's claim; a later binding back
 * to one of its targets does.
 */
function isReleasedFromTargets(
  key: PromotionTargetKey,
  targetIds: ReadonlySet<string>,
  histories: ReadonlyMap<string, readonly StoredEvent[]>,
): boolean {
  const history = histories.get(promotionTargetBindingStream(key)) ?? [];
  const identity = promotionTargetKeyIdentity(key);
  for (let index = history.length - 1; index >= 0; index--) {
    const event = history[index]!;
    if (event.eventType === "catalog.promotion-target.released") {
      const release = promotionTargetReleaseSchema.parse(event.payload);
      if (promotionTargetKeyIdentity(release.key) !== identity) return false;
      if (targetIds.has(release.previousTargetId)) return true;
    } else if (event.eventType === "catalog.promotion-target.bound") {
      const binding = promotionTargetBindingSchema.parse(event.payload);
      if (promotionTargetKeyIdentity(binding.key) !== identity) return false;
      if (targetIds.has(binding.targetId)) return false;
    } else return false;
  }
  return false;
}

function validatePromotionTargetEvent(
  event: StoredEvent,
  streamId: string,
  current: PromotionTargetBinding | null,
  previousGeneration: number,
): PromotionTargetBinding | null {
  if (event.eventType === "catalog.promotion-target.bound") {
    const next = promotionTargetBindingSchema.parse(event.payload);
    if (
      (next.version === 1 ? retainedPromotionTargetBindingStream(next.key) : promotionTargetBindingStream(next.key)) !==
        streamId ||
      (next.version === 2 && !isDeepStrictEqual(next.key, canonicalPromotionTargetKey(next.key))) ||
      next.generation !== previousGeneration + 1 ||
      (current && next.targetId !== current.targetId)
    ) {
      throw new Error("promotion-target-conflicting-binding");
    }
    return next;
  }
  if (event.eventType === "catalog.promotion-target.released") {
    const next = promotionTargetReleaseSchema.parse(event.payload);
    if (
      (next.version === 1 ? retainedPromotionTargetBindingStream(next.key) : promotionTargetBindingStream(next.key)) !==
        streamId ||
      (next.version === 2 && !isDeepStrictEqual(next.key, canonicalPromotionTargetKey(next.key))) ||
      !current ||
      current.targetId !== next.previousTargetId ||
      next.generation !== previousGeneration + 1
    ) {
      throw new Error("promotion-target-conflicting-binding");
    }
    return null;
  }
  throw new Error("promotion-target-invalid-binding");
}

export function foldPromotionTargetBinding(
  streamId: string,
  history: readonly StoredEvent[],
): PromotionTargetBinding | null {
  let binding: PromotionTargetBinding | null = null;
  let generation = 0;
  for (const event of history) {
    binding = validatePromotionTargetEvent(event, streamId, binding, generation);
    generation = (event.payload as { generation: number }).generation;
  }
  return binding;
}

export function locatedPromotionSourceTargets(
  evidence: PromotionTargetDiscovery,
  source: PromotionTargetSource,
): ReadonlySet<string> {
  const targets = new Set<string>();
  for (const revision of source.revisions) {
    targets.add(sourceObservationTargetId(revision.id!));
    if (revision.promotedCatalogItemId) targets.add(revision.promotedCatalogItemId);
    const externalKey = sourceObservationLinkExternalKey(revision.languageCode, revision.externalKey);
    for (const [id, item] of evidence.items) {
      if (
        item.externalProductReferences.some(
          (reference) =>
            canonicalPromotionReferenceText(reference.providerKey) ===
              canonicalPromotionReferenceText(revision.providerKey) &&
            canonicalPromotionReferenceText(reference.externalKey) === canonicalPromotionReferenceText(externalKey),
        )
      )
        targets.add(id);
    }
  }
  return targets;
}

/**
 * Whether the Item was created in full by a plan that was bound before this record changed. That promotion stopped
 * before it marked the record, so what the record says now is a refresh of the Item and can never complete that plan.
 */
export function createdByEarlierRevision(
  evidence: PromotionTargetDiscovery,
  observationId: string,
  targetId: string,
): boolean {
  const source = evidence.sources.get(observationId);
  const item = (evidence.histories.get(`catalog.item-${targetId}`) ?? []).map(({ eventType, payload }) => ({
    eventType,
    payload,
  }));
  if (!source || item.length === 0) return false;
  const recordedAt = new Map(
    evidence.histories
      .get(`${sourceStreamPrefix}${observationId}`)
      ?.map((event) => [event.streamVersion, event.globalPosition]),
  );
  const changedSince = (bound: StoredEvent) => {
    const later = source.revisionVersions.findIndex(
      (version) => compareGlobalPosition(recordedAt.get(version)!, bound.globalPosition) > 0,
    );
    const planned = source.revisions[later - 1];
    return (
      planned !== undefined &&
      source.revisions.slice(later).some((revision) => !isSameSourceObservationRevision(planned, revision))
    );
  };
  // Later attempts bind an older execution again, so each of a key's events may be the one that first made it.
  return [...evidence.keys.values()].some((key) =>
    (evidence.histories.get(promotionTargetBindingStream(key)) ?? []).some((event) => {
      if (event.eventType !== "catalog.promotion-target.bound") return false;
      const { targetId: bound, execution } = promotionTargetBindingSchema.parse(event.payload);
      const created = execution?.batches.flat() ?? [];
      return (
        bound === targetId &&
        execution?.baselineVersion === 0 &&
        created.length > 0 &&
        isDeepStrictEqual(item.slice(0, created.length), created) &&
        changedSince(event)
      );
    }),
  );
}

function referencePair({ providerKey, externalKey }: Readonly<{ providerKey: string; externalKey: string }>) {
  return { providerKey, externalKey };
}

/** Whether one provider gives this item id to different cards, now or in earlier revisions. */
function promotionReferenceSharing(
  key: PromotionReferenceKey,
  sources: readonly PromotionTargetSource[],
): Readonly<{ current: boolean }> | null {
  const identity = promotionTargetKeyIdentity(key);
  const byProvider = new Map<string, { retained: SourceObservationState[]; current: SourceObservationState[] }>();
  for (const { revisions } of sources) {
    const index = revisions
      .map((revision) =>
        sourceObservationTargetKeys(revision).some((carried) => promotionTargetKeyIdentity(carried) === identity),
      )
      .lastIndexOf(true);
    const revision = revisions[index];
    if (!revision) continue;
    const provider = canonicalPromotionReferenceText(revision.providerKey);
    const carriers = byProvider.get(provider) ?? { retained: [], current: [] };
    carriers.retained.push(revision);
    if (index === revisions.length - 1) carriers.current.push(revision);
    byProvider.set(provider, carriers);
  }
  const differ = (carriers: readonly SourceObservationState[]) =>
    describesDifferentCards(carriers.map(({ normalized }) => normalized!));
  const providers = [...byProvider.values()];
  return providers.some(({ retained }) => differ(retained))
    ? { current: providers.some(({ current }) => differ(current)) }
    : null;
}

/** The identities of the item references that one provider gives to different cards. */
export async function findSharedPromotionReferences(input: {
  eventStore: EventStore;
  references: readonly PromotionReferenceKey[];
  locate: (key: PromotionReferenceKey) => Promise<readonly string[]>;
}): Promise<ReadonlySet<string>> {
  const shared = new Set<string>();
  const sources = new Map<string, PromotionTargetSource>();
  for (const reference of input.references) {
    const key = canonicalPromotionTargetKey(reference);
    if (key.level !== "item") continue;
    const located: PromotionTargetSource[] = [];
    for (const streamId of await input.locate(key)) {
      if (!streamId.startsWith(sourceStreamPrefix)) continue;
      const source =
        sources.get(streamId) ??
        foldPromotionTargetSource(
          streamId.slice(sourceStreamPrefix.length),
          await readCompleteStream(input.eventStore, {
            streamId,
            maxEvents: 100000,
            omitPayloadOf: SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
          }),
        );
      sources.set(streamId, source);
      located.push(source);
    }
    if (promotionReferenceSharing(key, located)) shared.add(promotionTargetKeyIdentity(key));
  }
  return shared;
}

export async function discoverPromotionTargets(input: {
  eventStore: EventStore;
  keys: readonly PromotionTargetKey[];
  additionalTargetIds: readonly string[];
  locate: (key: PromotionReferenceKey) => Promise<readonly string[]>;
}): Promise<PromotionTargetDiscovery> {
  const keys = new Map<string, PromotionTargetKey>();
  const shared = new Map<string, SharedPromotionReference>();
  const histories = new Map<string, readonly StoredEvent[]>();
  const sources = new Map<string, PromotionTargetSource>();
  const items = new Map<string, CatalogItemState>();
  const bindings = new Map<string, PromotionTargetBinding | null>();
  const retainedBindings: PromotionTargetBinding[] = [];
  const excludedSources = new Map<
    string,
    { id: string; source: PromotionTargetSource; targets: ReadonlySet<string> }
  >();
  const candidateTargets = new Set(input.additionalTargetIds);
  const expandedItems = new Set<string>();
  const sourceLocatedBy = new Map<string, Set<string>>();
  const foldedSources = new Map<string, PromotionTargetSource>();
  const retainedStreamKeys = new Map<string, string>();
  const settledStreams = new Set<string>();
  const readHistory = async (streamId: string) => {
    const known = histories.get(streamId);
    if (known) return known;
    if (histories.size > 10000) throw new Error("promotion-target-discovery-budget-exceeded");
    const history = await readCompleteStream(input.eventStore, {
      streamId,
      maxEvents: 100000,
      omitPayloadOf: SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
    });
    histories.set(streamId, history);
    return history;
  };
  const readSource = async (streamId: string) => {
    const known = foldedSources.get(streamId);
    if (known) return known;
    const history = await readHistory(streamId);
    if (history.length === 0) throw new Error(`promotion-target-missing-source:${streamId}`);
    const source = foldPromotionTargetSource(streamId.slice(sourceStreamPrefix.length), history);
    foldedSources.set(streamId, source);
    return source;
  };
  const recordSourceLocator = (streamId: string, key: PromotionTargetKey) => {
    if (!streamId.startsWith(sourceStreamPrefix)) return;
    const locatedBy = sourceLocatedBy.get(streamId) ?? new Set<string>();
    locatedBy.add(promotionTargetKeyIdentity(key));
    sourceLocatedBy.set(streamId, locatedBy);
  };
  const admitSource = (streamId: string, id: string, source: PromotionTargetSource) => {
    sources.set(id, source);
    candidateTargets.add(sourceObservationTargetId(id));
    pendingStreams.add(`catalog.item-${sourceObservationTargetId(id)}`);
    for (const revision of source.revisions) {
      sourceObservationTargetKeys(revision).forEach(addKey);
      if (revision.promotedCatalogItemId) {
        candidateTargets.add(revision.promotedCatalogItemId);
        pendingStreams.add(`catalog.item-${revision.promotedCatalogItemId}`);
      }
    }
    excludedSources.delete(streamId);
  };
  const pendingStreams = new Set(input.additionalTargetIds.map((id) => `catalog.item-${id}`));
  const addKey = (key: PromotionTargetKey) => {
    const retainedStream = retainedPromotionTargetBindingStream(key);
    const identity = promotionTargetKeyIdentity(key);
    if (retainedStream !== promotionTargetBindingStream(key)) {
      pendingStreams.add(retainedStream);
      retainedStreamKeys.set(retainedStream, identity);
    }
    if (shared.has(identity)) return;
    keys.set(identity, canonicalPromotionTargetKey(key));
    if (keys.size > 10000) throw new Error("promotion-target-discovery-budget-exceeded");
  };
  input.keys.forEach(addKey);
  for (;;) {
    // Read identity versions BEFORE looking for any evidence they fence. New
    // closure keys restart this phase rather than inheriting an earlier scan.
    for (const [identity, key] of keys) {
      if (bindings.has(identity)) continue;
      const stream = promotionTargetBindingStream(key);
      const history = await readCompleteStream(input.eventStore, { streamId: stream, maxEvents: 100000 });
      histories.set(stream, history);
      const binding = foldPromotionTargetBinding(stream, history);
      const locatedStreams = key.level === "member" ? [] : await input.locate(key);
      if (key.level === "item") {
        const carriers: PromotionTargetSource[] = [];
        for (const located of locatedStreams)
          if (located.startsWith(sourceStreamPrefix)) carriers.push(await readSource(located));
        const sharing = promotionReferenceSharing(key, carriers);
        if (sharing) {
          // The carriers' histories stay guarded evidence, but nominate no owner.
          const holders = new Set<string>();
          for (const located of locatedStreams) {
            if (!located.startsWith("catalog.item-")) continue;
            const id = located.slice("catalog.item-".length);
            const item = foldPromotionTargetItem(id, await readHistory(located));
            if (
              item.externalCatalogItemReferences.some(
                (reference) => promotionTargetKeyIdentity({ level: "item", ...referencePair(reference) }) === identity,
              )
            )
              holders.add(id);
          }
          shared.set(identity, { key, binding, holders, ...sharing });
          keys.delete(identity);
          // An older binding is under the spelling its carrier recorded.
          for (const { revisions } of carriers)
            for (const carried of revisions.flatMap(sourceObservationTargetKeys))
              if (promotionTargetKeyIdentity(carried) === identity) addKey(carried);
          continue;
        }
      }
      bindings.set(identity, binding);
      if (binding) {
        candidateTargets.add(binding.targetId);
        pendingStreams.add(`catalog.item-${binding.targetId}`);
      }
      if (key.level === "member") {
        const sourceStream = `${sourceStreamPrefix}${key.observationId}`;
        pendingStreams.add(sourceStream);
        recordSourceLocator(sourceStream, key);
      } else {
        for (const located of locatedStreams) {
          pendingStreams.add(located);
          recordSourceLocator(located, key);
        }
      }
    }
    for (const streamId of pendingStreams) {
      if (settledStreams.has(streamId)) continue;
      const retainedKey = retainedStreamKeys.get(streamId);
      // The next pass decides whether a new key is shared; only then can its retained binding nominate.
      if (retainedKey && !bindings.has(retainedKey) && !shared.has(retainedKey)) continue;
      settledStreams.add(streamId);
      const history = await readHistory(streamId);
      if (streamId.startsWith("catalog.promotion-target-")) {
        if (history.length === 0) continue;
        const binding = foldPromotionTargetBinding(streamId, history);
        if (!binding) continue;
        if (retainedKey && shared.has(retainedKey)) {
          retainedBindings.push(binding);
          continue;
        }
        addKey(binding.key);
        const identity = promotionTargetKeyIdentity(binding.key);
        const current = bindings.get(identity);
        if (current && current.targetId !== binding.targetId) throw new Error("promotion-target-conflicting-binding");
        retainedBindings.push(binding);
        candidateTargets.add(binding.targetId);
        pendingStreams.add(`catalog.item-${binding.targetId}`);
      } else if (streamId.startsWith(sourceStreamPrefix)) {
        const id = streamId.slice(sourceStreamPrefix.length);
        const source = await readSource(streamId);
        const targets = new Set<string>([sourceObservationTargetId(id)]);
        for (const revision of source.revisions) {
          if (revision.promotedCatalogItemId) targets.add(revision.promotedCatalogItemId);
        }
        const locatedBy = sourceLocatedBy.get(streamId) ?? new Set<string>();
        // A source remains guarded evidence, but a source reached only through
        // references released from all of its known targets, and not bound back
        // to any of them since, is no longer an ownership candidate.
        const excluded =
          locatedBy.size > 0 &&
          [...locatedBy].every((identity) => {
            const key = keys.get(identity);
            return key !== undefined && isReleasedFromTargets(key, targets, histories);
          });
        if (excluded) {
          excludedSources.set(streamId, { id, source, targets });
          continue;
        }
        admitSource(streamId, id, source);
      } else if (streamId.startsWith("catalog.item-")) {
        const id = streamId.slice("catalog.item-".length);
        const state = foldPromotionTargetItem(id, history);
        items.set(id, state);
      } else throw new Error(`promotion-target-invalid-locator:${streamId}`);
    }
    // Released histories remain guarded negative evidence, but only ownership
    // candidates expand the identity set. Revisit deferred items as it grows.
    for (const [id, item] of items) {
      if (expandedItems.has(id)) continue;
      const ownsKey = [
        ...item.externalCatalogItemReferences.map(({ providerKey, externalKey }) => ({
          level: "item" as const,
          providerKey,
          externalKey,
        })),
        ...item.externalProductReferences.map(({ providerKey, externalKey }) => ({
          level: "product" as const,
          providerKey,
          externalKey,
        })),
      ].some((key) => keys.has(promotionTargetKeyIdentity(key)));
      if (candidateTargets.has(id) || ownsKey) {
        expandedItems.add(id);
        for (const event of histories.get(`catalog.item-${id}`)!) {
          const level = event.eventType.includes(".external-catalog-item-reference-")
            ? "item"
            : event.eventType.includes(".external-product-reference-")
              ? "product"
              : null;
          if (level)
            addKey(
              promotionTargetKeySchema.parse({
                level,
                providerKey: event.payload.providerKey,
                externalKey: event.payload.externalKey,
              }),
            );
        }
      }
    }
    let reAdmittedSource = false;
    for (const [streamId, excluded] of excludedSources) {
      const locatedBy = sourceLocatedBy.get(streamId) ?? new Set<string>();
      const stillExcluded =
        locatedBy.size > 0 &&
        [...locatedBy].every((identity) => {
          const key = keys.get(identity);
          return key !== undefined && isReleasedFromTargets(key, excluded.targets, histories);
        });
      if (!stillExcluded) {
        admitSource(streamId, excluded.id, excluded.source);
        reAdmittedSource = true;
      }
    }
    if (
      !reAdmittedSource &&
      [...keys.keys()].every((key) => bindings.has(key)) &&
      [...pendingStreams].every((stream) => settledStreams.has(stream))
    )
      break;
  }
  for (const binding of retainedBindings) {
    const identity = promotionTargetKeyIdentity(binding.key);
    const sharedReference = shared.get(identity);
    if (sharedReference) {
      if (!sharedReference.binding && !isReleasedFromTargets(binding.key, new Set([binding.targetId]), histories))
        shared.set(identity, { ...sharedReference, binding });
      continue;
    }
    const current = bindings.get(identity);
    if (current && current.targetId !== binding.targetId) throw new Error("promotion-target-conflicting-binding");
    if (!current) {
      // A canonical release supersedes an old raw-key stream. Do not let the
      // retained v1 history resurrect ownership after an operator detach.
      if (isReleasedFromTargets(binding.key, new Set([binding.targetId]), histories)) continue;
      bindings.set(identity, binding);
      continue;
    }
    if (!binding.execution || isDeepStrictEqual(binding.execution, current?.execution)) continue;
    const expected = binding.execution.batches.flat();
    const actual = histories
      .get(`catalog.item-${binding.targetId}`)
      ?.slice(binding.execution.baselineVersion, binding.execution.baselineVersion + expected.length)
      .map(({ eventType, payload }) => ({ eventType, payload }));
    if (!isDeepStrictEqual(actual, expected)) throw new Error("promotion-target-conflicting-binding-execution");
  }
  return { keys, shared, histories, sources, items, bindings };
}

/** Accepts a history read without its provider payloads, which can be megabytes for every old revision. */
export function foldPromotionTargetSource(id: string, history: readonly StoredEvent[]): PromotionTargetSource {
  const codec = createPassthroughDomainEventCodec<SourceObservationEvent>();
  let state = initialSourceObservationState;
  let recordedTarget: string | null = null;
  const revisions: SourceObservationState[] = [];
  const revisionVersions: number[] = [];
  for (const [index, stored] of history.entries()) {
    if (index === 0 && stored.eventType !== "catalog.source-observation.recorded")
      throw new Error("promotion-target-invalid-source-history");
    if (
      (state.pendingSourcePayloadChunks || state.pendingNormalizedEvidenceChunks) &&
      stored.eventType !== "catalog.source-observation.source-payload-chunk-recorded" &&
      stored.eventType !== "catalog.source-observation.normalized-evidence-chunk-recorded"
    )
      throw new Error("promotion-target-incomplete-source");
    const previous = state;
    state = evolveSourceObservationWithoutSourcePayload(state, codec.decode(stored));
    if (state.promotedCatalogItemId) {
      if (recordedTarget && recordedTarget !== state.promotedCatalogItemId)
        throw new Error("promotion-target-conflicting-source-terminal");
      recordedTarget = state.promotedCatalogItemId;
    }
    if (
      state.id !== id ||
      (previous.id && (previous.providerKey !== state.providerKey || previous.externalKey !== state.externalKey))
    )
      throw new Error("promotion-target-conflicting-source-identity");
    if (!state.pendingSourcePayloadChunks && !state.pendingNormalizedEvidenceChunks) {
      sourceObservationTargetKeys(state);
      revisions.push(state);
      revisionVersions.push(stored.streamVersion);
    }
  }
  if (!state.id || !state.normalized || state.pendingSourcePayloadChunks || state.pendingNormalizedEvidenceChunks)
    throw new Error("promotion-target-incomplete-source");
  return { state, revisions, revisionVersions };
}

const sourceRecordEventTypes: readonly string[] = [
  "catalog.source-observation.recorded",
  "catalog.source-observation.changed",
  "catalog.source-observation.refreshed",
] satisfies readonly SourceObservationEvent["type"][];

/** The provider payload that the revision completed at `revisionVersion` was recorded with. */
export async function readPromotionTargetSourcePayload(
  eventStore: EventStore,
  history: readonly StoredEvent[],
  revisionVersion: number,
): Promise<JsonValue> {
  const header = [...history]
    .reverse()
    .find((event) => event.streamVersion <= revisionVersion && sourceRecordEventTypes.includes(event.eventType));
  if (!header) throw new Error("promotion-target-invalid-source-history");
  const { sourcePayloadChunkCount = 0, normalizedEvidenceChunkCount = 0 } = header.payload as {
    sourcePayloadChunkCount?: number;
    normalizedEvidenceChunkCount?: number;
  };
  const codec = createPassthroughDomainEventCodec<SourceObservationEvent>();
  let state = evolveSourceObservation(initialSourceObservationState, codec.decode(header));
  let fromVersion = header.streamVersion + 1;
  const lastVersion = header.streamVersion + sourcePayloadChunkCount + normalizedEvidenceChunkCount;
  while (state.pendingSourcePayloadChunks && fromVersion <= lastVersion) {
    const page = await eventStore.readStream({
      streamId: header.streamId,
      fromVersion,
      limit: Math.min(lastVersion - fromVersion + 1, EVENT_STORE_READ_PAGE_SIZE_MAX),
    });
    if (page.length === 0) break;
    state = page.map(codec.decode).reduce(evolveSourceObservation, state);
    fromVersion += page.length;
  }
  if (state.pendingSourcePayloadChunks) throw new Error("promotion-target-incomplete-source");
  return state.sourcePayload;
}

export function foldPromotionTargetItem(id: string, history: readonly StoredEvent[]): CatalogItemState {
  const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
  let state = initialCatalogItemState;
  for (const [index, stored] of history.entries()) {
    if ((index === 0) !== (stored.eventType === "catalog.catalog-item.created"))
      throw new Error("promotion-target-invalid-item-history");
    if (["archived", "removed", "retired"].includes(state.status))
      throw new Error("promotion-target-conflicting-item-terminal");
    state = evolveCatalogItem(state, codec.decode(stored));
    if (state.id !== id) throw new Error("promotion-target-conflicting-item-identity");
  }
  return state;
}
