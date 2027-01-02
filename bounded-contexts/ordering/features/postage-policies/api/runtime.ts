import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  buildPackagePlan,
  defaultPostagePolicy,
  type PackagePlan,
  type PostagePolicy,
  type ProductMeasureSnapshot,
} from "@chase-sets/product-measures";
import { createId } from "@chase-sets/primitives/typed-ids";
import { isStoreConflict } from "@chase-sets/platform-runtime/commit-outcome";
import {
  decidePostagePolicy,
  evolvePostagePolicy,
  initialPostagePolicyState,
  type PostagePolicyCommand,
  type PostagePolicyEvent,
  type PostagePolicyState,
} from "../domain/domain";
import { buildPostagePolicyProjectionHandlers } from "../read-model/projection";
import {
  getActivePostagePolicy,
  getPostagePolicy,
  listPostagePolicies,
  listUnretiredPostagePolicyIds,
} from "../read-model/queries";
import type { PostagePolicyPreviewRequest } from "./contracts";

type PostagePolicyRuntimeDeps = Readonly<{
  eventStore: EventStore;
  checkpointStore: ProjectionCheckpointStore;
  db: PgQueryable;
}>;

export type PostagePolicyServices = Readonly<{
  commandHandler: CommandHandler<PostagePolicyCommand, PostagePolicyState, PostagePolicyEvent>;
  createPolicy: (
    params: Omit<Extract<PostagePolicyCommand, { type: "CreatePostagePolicy" }>, "type" | "policyId">,
    context: EventStoreContext,
  ) => Promise<{ policyId: string; version: number }>;
  revisePolicy: (
    policyId: string,
    params: Omit<Extract<PostagePolicyCommand, { type: "RevisePostagePolicy" }>, "type">,
    context: EventStoreContext,
  ) => Promise<{ policyId: string; version: number }>;
  activatePolicy: (
    policyId: string,
    params: Omit<Extract<PostagePolicyCommand, { type: "ActivatePostagePolicy" }>, "type">,
    context: EventStoreContext,
  ) => Promise<{ policyId: string; version: number }>;
  retirePolicy: (
    policyId: string,
    params: Omit<Extract<PostagePolicyCommand, { type: "RetirePostagePolicy" }>, "type">,
    context: EventStoreContext,
  ) => Promise<{ policyId: string; version: number }>;
  clonePolicy: (
    policyId: string,
    params: Readonly<{
      label: string;
      effectiveFrom: string;
      effectiveUntil: string | null;
      createdByUserId: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ policyId: string; version: number }>;
  previewPolicy: (params: PostagePolicyPreviewRequest) => PackagePlan;
  listPolicies: (params: Readonly<{ limit?: number; offset?: number }>) => ReturnType<typeof listPostagePolicies>;
  getPolicy: (policyId: string) => ReturnType<typeof getPostagePolicy>;
  getActivePolicy: (effectiveAt?: string) => Promise<PostagePolicy>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export async function getActivePolicy(db: PgQueryable, effectiveAt?: string) {
  return (await getActivePostagePolicy(db, effectiveAt))?.payload ?? defaultPostagePolicy;
}

function postagePolicyStreamId(policyId: string) {
  return `ordering.postage-policy-${policyId}`;
}

function inForce(policy: PostagePolicyState, now: number) {
  return (
    policy.status === "active" &&
    policy.effectiveFrom !== null &&
    Date.parse(policy.effectiveFrom) <= now &&
    (policy.effectiveUntil === null || Date.parse(policy.effectiveUntil) > now)
  );
}

export function createPostagePolicyRuntime(deps: PostagePolicyRuntimeDeps): PostagePolicyServices {
  const codec = createPassthroughDomainEventCodec<PostagePolicyEvent>();
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec,
    initialState: () => initialPostagePolicyState,
    evolve: evolvePostagePolicy,
    decide: decidePostagePolicy,
  });

  /**
   * Activates a policy and retires the ones in force in one append. What is in force is read from the policies' own
   * events, because the table can still lag behind an activation. Every other policy that is not retired must still
   * be at the version read here, so of two activations at once the later one sees and retires the earlier.
   */
  async function activateOnce(
    policyId: string,
    params: Parameters<PostagePolicyServices["activatePolicy"]>[1],
    context: EventStoreContext,
  ) {
    const appendToStreams = deps.eventStore.appendToStreams;
    if (!appendToStreams) throw new Error("Atomic postage policy writes are unavailable.");
    const now = Date.now();
    const load = async (id: string) => ({ id, ...(await repository.load(postagePolicyStreamId(id))) });
    const others = (await listUnretiredPostagePolicyIds(deps.db)).filter((id) => id !== policyId);
    const [target, ...rest] = await Promise.all([policyId, ...others].map(load));
    const input = (
      policy: Awaited<ReturnType<typeof load>>,
      command: PostagePolicyCommand | null,
    ): AppendToStreamInput => ({
      streamId: postagePolicyStreamId(policy.id),
      expectedVersion: policy.version,
      context,
      events: command ? decidePostagePolicy(policy.state, command).map(codec.encode) : [],
    });
    const inputs = [
      input(target!, { type: "ActivatePostagePolicy", ...params }),
      ...rest.map((policy) =>
        input(
          policy,
          inForce(policy.state, now)
            ? {
                type: "RetirePostagePolicy",
                retiredByUserId: params.activatedByUserId,
                retirementReason: `Replaced by postage policy ${policyId}.`,
              }
            : null,
        ),
      ),
    ].sort((left, right) => (left.streamId < right.streamId ? -1 : 1));
    const results = await appendToStreams(inputs);
    recordCommittedEvents(results.flatMap((result) => result.storedEvents));
    return { policyId, version: target!.version + 1 };
  }

  return {
    commandHandler,
    async createPolicy(params, context) {
      const policyId = createId("opp");
      const result = await commandHandler({
        streamId: `ordering.postage-policy-${policyId}`,
        command: {
          type: "CreatePostagePolicy",
          policyId,
          ...params,
        },
        context,
      });
      return { policyId, version: result.version };
    },
    async revisePolicy(policyId, params, context) {
      const result = await commandHandler({
        streamId: `ordering.postage-policy-${policyId}`,
        command: {
          type: "RevisePostagePolicy",
          ...params,
        },
        context,
      });
      return { policyId, version: result.version };
    },
    async activatePolicy(policyId, params, context) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await activateOnce(policyId, params, context);
        } catch (error) {
          // An activation that may be stored is not sent again: it would be stored twice.
          if (!isStoreConflict(error) || attempt === 5) throw error;
        }
      }
    },
    async retirePolicy(policyId, params, context) {
      const result = await commandHandler({
        streamId: `ordering.postage-policy-${policyId}`,
        command: {
          type: "RetirePostagePolicy",
          ...params,
        },
        context,
      });
      return { policyId, version: result.version };
    },
    async clonePolicy(policyId, params, context) {
      const existing = await getPostagePolicy(deps.db, policyId);
      if (!existing) {
        throw new Error("Postage policy not found.");
      }
      const clonedPolicyId = createId("opp");
      const result = await commandHandler({
        streamId: `ordering.postage-policy-${clonedPolicyId}`,
        command: {
          type: "CreatePostagePolicy",
          policyId: clonedPolicyId,
          label: params.label,
          payload: existing.payload,
          effectiveFrom: params.effectiveFrom,
          effectiveUntil: params.effectiveUntil,
          createdByUserId: params.createdByUserId,
        },
        context,
      });
      return { policyId: clonedPolicyId, version: result.version };
    },
    previewPolicy(params) {
      const measure: ProductMeasureSnapshot = {
        catalogItemId: "preview-catalog-item",
        productId: "preview-product",
        selectedOptions: [],
        measureVersion: "preview",
        unitLengthInches: params.unitLengthInches,
        unitWidthInches: params.unitWidthInches,
        unitHeightInches: params.unitHeightInches,
        unitWeightOunces: params.unitWeightOunces,
        physicalFlags: params.physicalFlags,
        stackBehavior: "stackable-thickness",
        source: "product-override",
        confidence: "measured",
      };

      return buildPackagePlan({
        shippingOption: params.shippingOption,
        itemSubtotalAmount: params.itemSubtotalAmount,
        postagePolicy: params.policy,
        lines: [
          {
            productId: "preview-product",
            quantity: params.quantity,
            measure,
          },
        ],
      });
    },
    listPolicies: (params) => listPostagePolicies(deps.db, params),
    getPolicy: (policyId) => getPostagePolicy(deps.db, policyId),
    getActivePolicy: (effectiveAt) => getActivePolicy(deps.db, effectiveAt),
    projectors: [
      createProjectionHandlerSet({
        projectionName: "ordering-postage-policy-projection",
        handlers: buildPostagePolicyProjectionHandlers(deps.db),
      }),
    ],
  };
}
