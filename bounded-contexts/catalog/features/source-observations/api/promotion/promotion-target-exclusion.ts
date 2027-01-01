import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import {
  decideCatalogItem,
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemCommand,
  type CatalogItemEvent,
  type CatalogItemState,
} from "../../../catalog-items/domain/domain";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import {
  discoverPromotionTargets,
  findSharedPromotionReferences,
  foldPromotionTargetBinding,
  locatedPromotionSourceTargets,
  type PromotionTargetDiscovery,
  type PromotionTargetBinding,
} from "./promotion-target-discovery";
import {
  promotionTargetBindingStream,
  promotionTargetKeyIdentity,
  canonicalPromotionTargetKey,
  promotionTargetKeySchema,
  type PromotionReferenceKey,
  type PromotionTargetKey,
} from "./promotion-target-identity";
import { locatePromotionReferenceStreams, requirePromotionTargetIndexes } from "./promotion-reference-locator";
import {
  buildPromotionMaterialGuards,
  promotionMaterialCategory,
  promotionProfileAuthorityLock,
} from "./promotion-material-guards";
import { promotionTargetBindingSchema } from "./promotion-target-discovery";

export type PromotionTargetAuthority = (client: PgQueryable) => Promise<void>;
export type DetachPromotionTargetReference = Readonly<{
  level: "item" | "product";
  providerKey: string;
  externalKey: string;
}>;
export type DetachPromotionTargetReferencesInput = Readonly<{
  itemId: string;
  references: readonly DetachPromotionTargetReference[];
  context: EventStoreContext;
  validateAuthority?: PromotionTargetAuthority;
}>;
export type DetachPromotionTargetReferencesResult = Readonly<{
  itemId: string;
  detached: readonly DetachPromotionTargetReference[];
  unlinked: readonly DetachPromotionTargetReference[];
}>;
export type DetachPromotionTargetReferencesCommand = Readonly<{
  type: "DetachPromotionTargetReferences";
  itemId: string;
  references: readonly DetachPromotionTargetReference[];
}>;

/** Pure Catalog decision for the Item side of a promotion-target detach. */
export function decidePromotionTargetReferenceDetachment(
  state: CatalogItemState,
  command: DetachPromotionTargetReferencesCommand,
): readonly CatalogItemCommand[] {
  if (state.id !== command.itemId) throw new Error("promotion-target-detach-item-not-found");
  return command.references.flatMap((reference) => {
    const holds =
      reference.level === "item"
        ? state.externalCatalogItemReferences.some(
            (existing) =>
              existing.providerKey === reference.providerKey && existing.externalKey === reference.externalKey,
          )
        : state.externalProductReferences.some(
            (existing) =>
              existing.providerKey === reference.providerKey && existing.externalKey === reference.externalKey,
          );
    if (!holds) return [];
    return [
      reference.level === "item"
        ? {
            type: "UnlinkExternalCatalogItemReference" as const,
            providerKey: reference.providerKey,
            externalKey: reference.externalKey,
          }
        : {
            type: "UnlinkExternalProductReference" as const,
            providerKey: reference.providerKey,
            externalKey: reference.externalKey,
          },
    ];
  });
}
/** The executable part of a promotion plan; Source Observation and candidate plans both bind through it. */
export type PromotionTargetPlan = Readonly<{
  catalogItemId: string;
  mode: "create" | "refresh" | "link-existing";
  commands: readonly CatalogItemCommand[];
  planFingerprint: string;
}>;
export type PromotionTargetSession = Readonly<{
  targetId: string;
  evidence: PromotionTargetDiscovery;
  /** Appends to the Item, and binds the identities that are not bound yet with it. */
  append: (input: AppendToStreamInput) => Promise<readonly StoredEvent[]>;
  /** Appends what the commands decide in one transaction: every event in order, or none. */
  applyCommands: (commands: readonly CatalogItemCommand[], context: EventStoreContext) => Promise<CatalogItemState>;
  preparePlan: (plan: PromotionTargetPlan) => Promise<number>;
  /**
   * Appends what the commands of a plan made from this session's evidence still have to change, and binds the
   * identities that are not bound yet, in one transaction with the events of the stream that keeps the plan, if one
   * does. If a stream the plan rests on has changed, nothing is stored, so the caller can plan again. A binding stored
   * before its Item would name an Item history that another writer can still change, and then no later plan for the
   * same identities is admitted.
   */
  applyPlan: (plan: PromotionTargetPlan, context: EventStoreContext, keeper?: AppendToStreamInput) => Promise<void>;
  guard: (streamId: string, version: number) => void;
}>;
export type PromotionTargetExclusion = Readonly<{
  acquire(
    input: Readonly<{
      keys: readonly PromotionTargetKey[];
      additionalTargetIds: readonly string[];
      /** The Source Observation that is promoted on its own. The Item events of its plans name it. */
      observationId?: string;
      context: EventStoreContext;
      validateAuthority: PromotionTargetAuthority;
      selectTarget: (evidence: PromotionTargetDiscovery, guard: PromotionTargetSession["guard"]) => Promise<string>;
    }>,
  ): Promise<PromotionTargetSession>;
  detach(input: DetachPromotionTargetReferencesInput): Promise<DetachPromotionTargetReferencesResult>;
  /** The identities of the item references that one provider gives to different cards. */
  sharedReferences(references: readonly PromotionReferenceKey[]): Promise<ReadonlySet<string>>;
}>;

export function createPostgresPromotionTargetExclusion(input: {
  pool: PgTransactionalPool;
  eventStore: PostgresEventStore;
  writerProtocol?: string;
}): PromotionTargetExclusion {
  return createPromotionTargetExclusion({
    eventStore: input.eventStore,
    ready: async () => {
      if (input.writerProtocol !== undefined && input.writerProtocol !== "promotion-target/v2")
        throw new Error("promotion-target-writer-protocol-incompatible");
      if (typeof input.eventStore.appendToStreamsInTransaction !== "function")
        throw new Error("promotion-target-transaction-append-unavailable");
      await requirePromotionTargetIndexes(input.pool);
    },
    locate: (key) => locatePromotionReferenceStreams(input.pool, key),
    append: (inputs, validateAuthority) => {
      const transaction =
        input.eventStore.withOwnerPredicateWrite ??
        ((work) => withPgTransaction(input.pool, work, { isolationLevel: "read committed" }));
      return transaction(async (client: PgQueryable) => {
        await client.query(promotionProfileAuthorityLock);
        await validateAuthority(client);
        return input.eventStore.appendToStreamsInTransaction(client, inputs);
      });
    },
  });
}

// The algorithm is shared with deterministic test stores. Production always
// composes the Postgres adapter above, never an in-memory authority fallback.
export function createPromotionTargetExclusion(ports: {
  eventStore: EventStore;
  ready: () => Promise<void>;
  locate: Parameters<typeof discoverPromotionTargets>[0]["locate"];
  append: (
    inputs: readonly AppendToStreamInput[],
    validateAuthority: PromotionTargetAuthority,
  ) => ReturnType<PostgresEventStore["appendToStreamsInTransaction"]>;
}): PromotionTargetExclusion {
  const detach = async (
    input: DetachPromotionTargetReferencesInput,
  ): Promise<DetachPromotionTargetReferencesResult> => {
    await ports.ready();
    if (input.references.length > 50) throw new Error("promotion-target-detach-reference-limit");
    const references = input.references.map((reference) => {
      const key = promotionTargetKeySchema.parse(canonicalPromotionTargetKey(reference));
      if (key.level === "member") throw new Error("promotion-target-detach-invalid-level");
      return key;
    });
    const unique = [
      ...new Map(references.map((reference) => [promotionTargetKeyIdentity(reference), reference])).values(),
    ];
    const evidence = await discoverPromotionTargets({
      eventStore: ports.eventStore,
      keys: unique,
      additionalTargetIds: [input.itemId],
      locate: ports.locate,
    });
    const itemHistory = evidence.histories.get(`catalog.item-${input.itemId}`) ?? [];
    const item = evidence.items.get(input.itemId);
    if (!item?.id) throw new Error("promotion-target-detach-item-not-found");
    const versions = new Map(
      [...evidence.histories].map(([streamId, history]) => [streamId, history.at(-1)?.streamVersion ?? 0]),
    );
    const itemCodec = createPassthroughDomainEventCodec<CatalogItemEvent>();
    let itemState = itemHistory.map(itemCodec.decode).reduce(evolveCatalogItem, initialCatalogItemState);
    const itemEvents: ReturnType<typeof itemCodec.encode>[] = [];
    const bindingInputs: AppendToStreamInput[] = [];
    const detached: DetachPromotionTargetReference[] = [];
    const unlinked: DetachPromotionTargetReference[] = [];
    const operationId = randomUUID();
    const unlinkCommands = decidePromotionTargetReferenceDetachment(item, {
      type: "DetachPromotionTargetReferences",
      itemId: input.itemId,
      references: unique,
    });
    for (const key of unique) {
      const identity = promotionTargetKeyIdentity(key);
      const binding = evidence.bindings.get(identity) ?? evidence.shared.get(identity)?.binding ?? null;
      if (binding && binding.targetId !== input.itemId) throw new Error("promotion-target-detach-bound-elsewhere");
      if (binding) {
        assertPromotionTargetExecutionComplete(binding, itemHistory);
        const streamId = promotionTargetBindingStream(key);
        const history = evidence.histories.get(streamId) ?? [];
        // A release must follow a claim on its own stream, and an older claim can be on another one.
        const claim = foldPromotionTargetBinding(streamId, history)
          ? []
          : [
              {
                eventType: "catalog.promotion-target.bound",
                payload: { version: 2, key, targetId: input.itemId, operationId, generation: history.length + 1 },
              },
            ];
        bindingInputs.push({
          streamId,
          expectedVersion: versions.get(streamId) ?? 0,
          context: input.context,
          events: [
            ...claim,
            {
              eventType: "catalog.promotion-target.released",
              payload: {
                version: 2,
                key,
                previousTargetId: input.itemId,
                operationId,
                generation: history.length + claim.length + 1,
                reason: "operator-detach-promotion-target-reference",
              },
            },
          ],
        });
        detached.push(key);
      }
      const command = unlinkCommands.find(
        (candidate) =>
          ((candidate.type === "UnlinkExternalCatalogItemReference" && key.level === "item") ||
            (candidate.type === "UnlinkExternalProductReference" && key.level === "product")) &&
          candidate.providerKey === key.providerKey &&
          candidate.externalKey === key.externalKey,
      );
      if (command) {
        const events = decideCatalogItem(itemState, command);
        itemEvents.push(...events.map(itemCodec.encode));
        itemState = events.reduce(evolveCatalogItem, itemState);
        unlinked.push(key);
      }
    }
    if (itemEvents.length === 0 && bindingInputs.length === 0)
      return { itemId: input.itemId, detached: [], unlinked: [] };
    const inputs: AppendToStreamInput[] = [
      ...(itemEvents.length > 0
        ? [
            {
              streamId: `catalog.item-${input.itemId}`,
              expectedVersion: itemHistory.at(-1)?.streamVersion ?? itemHistory.length,
              context: input.context,
              events: itemEvents,
            },
          ]
        : []),
      ...bindingInputs,
    ];
    const results = await ports.append(inputs, input.validateAuthority ?? (async () => undefined));
    if (results.length !== inputs.length) throw new Error("promotion-target-detach-incomplete-append");
    // The caller's receipt: without it a page reads the Item before the unlink has reached it.
    recordCommittedEvents(results.flatMap((result) => result.storedEvents));
    return { itemId: input.itemId, detached, unlinked };
  };

  const sharedReferences: PromotionTargetExclusion["sharedReferences"] = async (references) => {
    await ports.ready();
    return findSharedPromotionReferences({ eventStore: ports.eventStore, references, locate: ports.locate });
  };

  const boundary: PromotionTargetExclusion = {
    detach,
    sharedReferences,
    async acquire(input) {
      await ports.ready();
      const evidence = await discoverPromotionTargets({
        eventStore: ports.eventStore,
        keys: input.keys,
        additionalTargetIds: input.additionalTargetIds,
        locate: ports.locate,
      });
      const versions = new Map(
        [...evidence.histories].map(([streamId, history]) => [streamId, history.at(-1)?.streamVersion ?? 0]),
      );
      function guard(streamId: string, version: number) {
        promotionMaterialCategory(streamId);
        if (!Number.isSafeInteger(version) || version < 0) throw new Error("promotion-target-invalid-guard");
        const existing = versions.get(streamId);
        if (existing !== undefined && existing !== version)
          throw new Error("promotion-target-material-version-changed");
        versions.set(streamId, version);
      }
      const targetId = await input.selectTarget(evidence, guard);
      if (!evidence.items.has(targetId)) throw new Error("promotion-target-undiscovered-target");
      const selected = evidence.items.get(targetId)!;
      if (selected.id && selected.status !== "draft" && selected.status !== "active")
        throw new Error("promotion-target-inactive");
      // Every consumer must honor located applications, even when it supplies
      // its own duplicate policy and legacy histories predate all bindings.
      for (const [id, item] of evidence.items) {
        const ownsIdentity = [
          ...item.externalCatalogItemReferences.map((reference) => ({
            level: "item" as const,
            providerKey: reference.providerKey,
            externalKey: reference.externalKey,
          })),
          ...item.externalProductReferences.map((reference) => ({
            level: "product" as const,
            providerKey: reference.providerKey,
            externalKey: reference.externalKey,
          })),
        ].some((key) => evidence.keys.has(promotionTargetKeyIdentity(key)));
        if (ownsIdentity && id !== targetId) throw new Error("promotion-target-bound-elsewhere");
      }
      for (const source of evidence.sources.values()) {
        for (const revision of source.revisions) {
          const recorded = revision.promotedCatalogItemId;
          if (recorded && !evidence.items.get(recorded)?.id)
            throw new Error("promotion-target-missing-recorded-target");
        }
        for (const located of locatedPromotionSourceTargets(evidence, source)) {
          if (evidence.items.get(located)?.id && located !== targetId)
            throw new Error("promotion-target-bound-elsewhere");
        }
      }
      for (const identity of evidence.keys.keys()) {
        const previous = evidence.bindings.get(identity);
        if (previous && previous.targetId !== targetId) throw new Error("promotion-target-bound-elsewhere");
      }
      const operationId = randomUUID();
      const bound = new Map(evidence.bindings);
      /**
       * The events that bind the identities that are not bound yet, to store in the append that writes the Item. Nothing
       * is reserved before it, so an attempt that fails leaves no identity bound to an Item that was never written.
       */
      function bindKeys(
        execution?: ReturnType<typeof bindPlan>["execution"],
        bindsAgain: (binding: PromotionTargetBinding) => boolean = () => false,
      ): AppendToStreamInput[] {
        return [...evidence.keys].flatMap(([identity, key]) => {
          const streamId = promotionTargetBindingStream(key);
          const version = versions.get(streamId)!;
          const previous = bound.get(identity);
          // An earlier release could bind another spelling of the identity, on that spelling's stream.
          if (previous && version > 0 && !bindsAgain(previous)) return [];
          const planned = execution ?? previous?.execution;
          const payload = promotionTargetBindingSchema.parse({
            version: 2,
            key,
            targetId,
            operationId,
            generation: version + 1,
            ...(planned ? { execution: planned } : {}),
          });
          return [
            {
              streamId,
              expectedVersion: version,
              context: input.context,
              events: [{ eventType: "catalog.promotion-target.bound", payload }],
            },
          ];
        });
      }
      async function append(inputs: readonly AppendToStreamInput[], keeper?: AppendToStreamInput) {
        const combined = new Map<string, AppendToStreamInput>(
          buildPromotionMaterialGuards(versions, input.context).map((entry) => [entry.streamId, entry]),
        );
        for (const entry of inputs) {
          const version = versions.get(entry.streamId);
          if (
            version === undefined ||
            (entry.expectedVersion !== version && !(entry.expectedVersion === "no_stream" && version === 0))
          )
            throw new Error("promotion-target-unfenced-write");
          combined.set(entry.streamId, entry);
        }
        if (keeper) combined.set(keeper.streamId, keeper);
        const results = await ports.append(
          [...combined.values()].sort((a, b) => (a.streamId < b.streamId ? -1 : a.streamId > b.streamId ? 1 : 0)),
          input.validateAuthority,
        );
        for (const result of results) {
          if (result.streamId === keeper?.streamId) continue;
          versions.set(result.streamId, result.storedEvents.at(-1)?.streamVersion ?? versions.get(result.streamId)!);
          for (const { eventType, payload } of result.storedEvents) {
            if (eventType !== "catalog.promotion-target.bound") continue;
            const binding = promotionTargetBindingSchema.parse(payload);
            bound.set(promotionTargetKeyIdentity(binding.key), binding);
          }
        }
        return results;
      }
      let planPrepared = false;
      /** What all of the plan's commands write, how many of them the Item holds already, and whether it was begun before. */
      function bindPlan(plan: PromotionTargetPlan, history: readonly StoredEvent[]) {
        if (planPrepared || plan.catalogItemId !== targetId) throw new Error("promotion-target-plan-conflict");
        const actual = history.map((event) => ({ eventType: event.eventType, payload: event.payload }));
        let baselineVersion = plan.mode === "create" ? 0 : history.length;
        let begun = false;
        const previousExecutions = [...evidence.bindings.values()].flatMap((binding) =>
          binding?.execution ? [binding.execution] : [],
        );
        for (const previous of previousExecutions) {
          if (previous.baselineVersion > history.length) throw new Error("promotion-target-invalid-execution-baseline");
          const expected = previous.batches.flat();
          const suffix = actual.slice(previous.baselineVersion);
          const complete =
            suffix.length >= expected.length && isDeepStrictEqual(suffix.slice(0, expected.length), expected);
          if (complete && plan.mode === "create" && previous.planFingerprint === plan.planFingerprint) {
            baselineVersion = previous.baselineVersion;
            continue;
          }
          if (!complete || (previous.planFingerprint === plan.planFingerprint && suffix.length === expected.length)) {
            if (
              previous.planFingerprint !== plan.planFingerprint ||
              !isDeepStrictEqual(suffix, expected.slice(0, suffix.length))
            )
              throw new Error("promotion-target-resume-conflict");
            baselineVersion = previous.baselineVersion;
            begun = true;
          }
        }
        const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
        let state = history
          .slice(0, baselineVersion)
          .map(codec.decode)
          .reduce(evolveCatalogItem, initialCatalogItemState);
        const batches = plan.commands.map((command) => {
          const events = decideCatalogItem(state, command);
          state = events.reduce(evolveCatalogItem, state);
          return events.map((event) => ({ eventType: event.type, payload: event.data }));
        });
        const suffix = actual.slice(baselineVersion);
        let completed = suffix.length === 0 ? 0 : -1;
        const expected = [] as { eventType: string; payload: CatalogItemEvent["data"] }[];
        for (const [index, batch] of batches.entries()) {
          expected.push(...batch);
          if (isDeepStrictEqual(suffix, expected)) completed = index + 1;
        }
        if (plan.mode === "create" && isDeepStrictEqual(suffix.slice(0, expected.length), expected))
          completed = batches.length;
        if (completed < 0) throw new Error("promotion-target-partial-command-or-unrelated-suffix");
        const execution = { planFingerprint: plan.planFingerprint, baselineVersion, batches };
        for (const previous of previousExecutions) {
          if (
            previous.planFingerprint === plan.planFingerprint &&
            previous.baselineVersion === baselineVersion &&
            !isDeepStrictEqual(previous.batches, batches)
          )
            throw new Error("promotion-target-poisoned-plan");
        }
        return { completed, batches, execution, begun };
      }
      return {
        targetId,
        evidence,
        guard,
        async append(entry) {
          if (entry.streamId !== `catalog.item-${targetId}`) throw new Error("promotion-target-wrong-target");
          const results = await append([...bindKeys(), entry]);
          return results.find((result) => result.streamId === entry.streamId)!.storedEvents;
        },
        async applyCommands(commands, context) {
          if (!planPrepared) throw new Error("promotion-target-plan-not-bound");
          const streamId = `catalog.item-${targetId}`;
          const history = await readCompleteStream(ports.eventStore, { streamId });
          const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
          let state = history.map(codec.decode).reduce(evolveCatalogItem, initialCatalogItemState);
          const events = commands.flatMap((command) => {
            const decided = decideCatalogItem(state, command);
            state = decided.reduce(evolveCatalogItem, state);
            return decided;
          });
          await append([
            {
              streamId,
              expectedVersion: history.at(-1)?.streamVersion ?? 0,
              events: events.map(codec.encode),
              context,
            },
          ]);
          return state;
        },
        async preparePlan(plan) {
          const history = await readCompleteStream(ports.eventStore, { streamId: `catalog.item-${targetId}` });
          const { completed, execution } = bindPlan(plan, history);
          await append(bindKeys(execution, () => true));
          planPrepared = true;
          return completed;
        },
        async applyPlan(plan, context, keeper) {
          const streamId = `catalog.item-${targetId}`;
          const history = evidence.histories.get(streamId)!;
          const { completed, batches, execution, begun } = bindPlan(plan, history);
          const remaining = batches.slice(completed).flat();
          // Later repairs compare the Item with a kept plan, and a resume with a bound one, so those are written whole.
          const { observationId } = input;
          const whole = observationId === undefined || keeper !== undefined || begun || plan.mode === "create";
          const planned = whole
            ? remaining
            : changesOf(evidence.items.get(targetId)!, history, remaining, observationId);
          const events = observationId
            ? planned.map((event) => ({ ...event, metadata: { [promotedFromMetadataKey]: observationId } }))
            : planned;
          // A promotion on its own marks its record after this append, so a retry still has to read from a binding what
          // created the Item. A kept plan and a refresh are complete in the append that binds them.
          const bindings =
            plan.mode === "create" && !keeper ? bindKeys(execution, (binding) => !binding.execution) : bindKeys();
          const item = { streamId, expectedVersion: versions.get(streamId)!, context, events };
          await append([...bindings, item], keeper);
          planPrepared = true;
        },
      };
    },
  };
  return boundary;
}

const pictureEventTypes: readonly string[] = [
  "catalog.catalog-item.image-urls-set",
  "catalog.catalog-item.product-asset-sets-set",
] satisfies readonly CatalogItemEvent["type"][];

/** Names the Source Observation whose own promotion wrote an Item event. */
const promotedFromMetadataKey = "promotedFromObservationId";

/**
 * The events that change the Item, or that say again what another writer said last. A candidate may only correct a
 * value it wrote last, so this record has to take over the values it repeats. The address and the sizes of a picture
 * stay together, because an address without its sizes counts as an operator's (`operatorRemovedAddress`).
 */
function changesOf<T extends Readonly<{ eventType: string; payload: CatalogItemEvent["data"] }>>(
  item: CatalogItemState,
  history: readonly StoredEvent[],
  events: readonly T[],
  observationId: string,
): readonly T[] {
  const lastWriters = new Map(history.map((event) => [writtenPart(event), event.metadata[promotedFromMetadataKey]]));
  let state = item;
  const needed = new Set(
    events.filter((event) => {
      const before = state;
      state = evolveCatalogItem(before, { type: event.eventType, data: event.payload } as CatalogItemEvent);
      const part = writtenPart(event);
      const saidByOther = lastWriters.has(part) && lastWriters.get(part) !== observationId;
      return saidByOther || !isDeepStrictEqual(before, state);
    }),
  );
  const writesPicture = [...needed].some(({ eventType }) => pictureEventTypes.includes(eventType));
  return events.filter((event) => needed.has(event) || (writesPicture && pictureEventTypes.includes(event.eventType)));
}

/** What an event writes: one field, category or reference, or the only value of its type. */
function writtenPart({ eventType, payload }: Readonly<{ eventType: string; payload: unknown }>): string {
  const { fieldId, categoryId, providerKey, externalKey } = payload as Readonly<Record<string, unknown>>;
  // An Item is created with the texts that a revision replaces.
  const part = eventType === "catalog.catalog-item.created" ? "catalog.catalog-item.metadata-revised" : eventType;
  return JSON.stringify([part, fieldId, categoryId, providerKey, externalKey]);
}

function assertPromotionTargetExecutionComplete(binding: PromotionTargetBinding, itemHistory: readonly StoredEvent[]) {
  if (!binding.execution) return;
  const expected = binding.execution.batches.flat();
  const actual = itemHistory
    .slice(binding.execution.baselineVersion, binding.execution.baselineVersion + expected.length)
    .map(({ eventType, payload }) => ({ eventType, payload }));
  if (actual.length < expected.length || !isDeepStrictEqual(actual, expected))
    throw new Error("promotion-target-detach-execution-incomplete");
}
