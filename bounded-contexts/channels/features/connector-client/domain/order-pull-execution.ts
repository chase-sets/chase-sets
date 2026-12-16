import type { ChannelOrderFulfillmentObservation } from "../../order-fulfillment-observations/domain/contracts";
import { canonicalJson } from "../../listing-composition/domain/canonical-json";
import {
  ORDER_PULL_LEASE_MARGIN_MS,
  orderPullProviderReady,
  type OrderPullUnknownReason,
} from "../../outbound-sync/domain/order-pull-codec";
import {
  assertSalePostIdentity,
  orderPullReportOutcome,
  parseOrderPullHandoff,
  reconstructFulfillmentPost,
  type OrderPullHandoff,
  type OrderPullPost,
} from "./order-pull-handoff";
import { OperationProtocolError, refuse, type OperationAttempt, type ExecutorResult } from "./operation-protocol";

type PullAttempt = Extract<OperationAttempt, { operationKind: "tcgplayer-order-pull" }>;
export type OrderPullExecution = ReturnType<typeof createOrderPullExecution>;
export class RecoveryBudgetExpired extends OperationProtocolError {}
const isCanaryReplay = (member: PullAttempt) => Boolean(member.payload.canary) && member.state === "outcome-unknown";
type Ports = Readonly<{
  current(): PullAttempt;
  save(handoff: OrderPullHandoff): Promise<void>;
  fence(): Promise<boolean>;
  recoverRead<T>(endpoint: "session" | "search" | "detail", read: () => Promise<T>): Promise<T>;
  provider<T>(
    endpoint: "session" | "search" | "detail",
    read: () => Promise<T>,
    guard: () => Promise<void>,
  ): Promise<T>;
  recoveryReservedAt?: string;
  now(): number;
  signal: AbortSignal;
  postCanary?(bytes: string, signal: AbortSignal): Promise<Response>;
}>;

/** Admission custody only. Provider traversal and the detail mapper remain injected by the executor owner. */
export function createOrderPullExecution(ports: Ports) {
  let busy = false;
  const attempted = new Set<string>();
  let unknown: OrderPullUnknownReason | undefined;
  const check = async (budgetMs: number) => {
    const member = ports.current();
    const replay = isCanaryReplay(member);
    const started = ports.now();
    const fenced = !ports.signal.aborted && (await ports.fence());
    const now = replay ? ports.now() : started;
    const exhausted =
      !replay &&
      member.dispatchedAt &&
      (now + budgetMs + ORDER_PULL_LEASE_MARGIN_MS >= Date.parse(member.leaseExpiresAt) ||
        now + budgetMs > Date.parse(ports.recoveryReservedAt ?? member.dispatchedAt) + member.payload.bounds.budgetMs);
    if (fenced && member.state === "outcome-unknown" && exhausted) throw new RecoveryBudgetExpired("stale-fence");
    if (
      !fenced ||
      !["dispatched", "outcome-unknown"].includes(member.state) ||
      !member.dispatchedAt ||
      (replay ? ports.signal.aborted || now >= Date.parse(member.leaseExpiresAt) : exhausted) ||
      !orderPullProviderReady(member.payload, new Date(now).toISOString())
    )
      throw new OperationProtocolError("stale-fence");
    return member;
  };
  const serial = async <T>(action: () => Promise<T>) => {
    if (busy) throw new OperationProtocolError("stale-fence");
    busy = true;
    try {
      return await action();
    } finally {
      busy = false;
    }
  };
  const save = async (handoff: OrderPullHandoff) => {
    const member = await check(handoff.authority.reportTimeoutMs);
    parseOrderPullHandoff(handoff, member.payload);
    await ports.save(handoff);
  };
  const consume = async (kind: "providerCalls" | "posts") => {
    const member = ports.current();
    const { handoff } = member;
    if (!handoff) refuse();
    if (
      (kind === "providerCalls" && ports.now() < Date.parse(handoff.usage.providerNotBefore)) ||
      (kind === "posts" && isCanaryReplay(member) && handoff.usage.posts >= member.payload.bounds.maxObservationPosts)
    )
      throw new OperationProtocolError("stale-fence");
    await save({
      ...handoff,
      usage: {
        ...handoff.usage,
        [kind]: handoff.usage[kind] + 1,
        ...(kind === "providerCalls"
          ? {
              providerNotBefore: new Date(
                ports.now() + Math.max(10_000, handoff.authority.providerCadenceMs),
              ).toISOString(),
            }
          : {}),
      },
    });
  };
  const selected = (reference: string | null, index: number) => {
    const handoff = ports.current().handoff;
    if (!handoff) refuse();
    const post =
      reference === null
        ? handoff.summary
        : handoff.bundles.find((bundle) => bundle.reference === reference)?.posts?.[index];
    if (!post) refuse();
    return { handoff, post };
  };
  const capture = async (reference: string | null, index: number, state: OrderPullPost["state"]) => {
    const { handoff, post } = selected(reference, index);
    let next: OrderPullHandoff;
    if (reference === null) {
      if (post.kind !== "sale") refuse();
      next = { ...handoff, summary: { ...post, state } };
    } else {
      const bundles = handoff.bundles.map((bundle) =>
        bundle.reference !== reference
          ? bundle
          : {
              ...bundle,
              posts: bundle.posts!.map((value, i) => (i === index ? { ...value, state } : value)),
            },
      );
      next = {
        ...handoff,
        bundles,
        progress: {
          ...handoff.progress,
          postedReferences: bundles
            .filter(
              (bundle) => bundle.source === "intake" && bundle.posts?.every((value) => value.state === "captured202"),
            )
            .map((bundle) => bundle.reference),
        },
      };
    }
    await save(next);
  };
  const claimAttempt = (reference: string | null, index: number) => {
    const identity = JSON.stringify([reference, index]);
    if (attempted.has(identity)) throw new OperationProtocolError("stale-fence");
    attempted.add(identity);
  };
  const postBytes = async (
    reference: string | null,
    index: number,
    bytes: string,
    post: (bytes: string, signal: AbortSignal) => Promise<Response>,
  ) => {
    const { handoff } = selected(reference, index);
    await check(handoff.authority.postTimeoutMs + handoff.authority.reportTimeoutMs);
    await consume("posts");
    await capture(reference, index, "dispatched");
    const member = await check(handoff.authority.postTimeoutMs + handoff.authority.reportTimeoutMs);
    const timeout = isCanaryReplay(member)
      ? Math.min(handoff.authority.postTimeoutMs, Date.parse(member.leaseExpiresAt) - ports.now())
      : handoff.authority.postTimeoutMs;
    if (timeout <= 0) throw new OperationProtocolError("stale-fence");
    const signal = AbortSignal.any([ports.signal, AbortSignal.timeout(timeout)]);
    const response = await post(bytes, signal);
    if (signal.aborted || response.status !== 202 || (await response.text()) !== "{}") {
      if (ports.current().payload.canary) throw new OperationProtocolError("incomplete-authority");
      unknown = "admission-ambiguous";
      return;
    }
    if (isCanaryReplay(member) && signal.aborted) throw new OperationProtocolError("stale-fence");
    await capture(reference, index, "captured202");
  };
  return {
    save: (handoff: OrderPullHandoff) =>
      serial(async () => {
        const previous = ports.current().handoff;
        if (
          previous &&
          (canonicalJson(previous.usage) !== canonicalJson(handoff.usage) ||
            previous.bundles.some((bundle) =>
              bundle.posts?.some(
                (post, j) =>
                  post.state !==
                  handoff.bundles.find((candidate) => candidate.reference === bundle.reference)?.posts?.[j]?.state,
              ),
            ) ||
            (previous.summary && previous.summary.state !== handoff.summary?.state))
        )
          refuse();
        await save(handoff);
      }),
    read: <T>(endpoint: "session" | "search" | "detail", read: (signal: AbortSignal) => Promise<T>) =>
      serial(async () => {
        const member = ports.current();
        if (member.payload.canary) refuse();
        const handoff = member.handoff;
        if (!handoff) refuse();
        await check(handoff.authority.providerCallTimeoutMs + handoff.authority.reportTimeoutMs);
        let signal: AbortSignal;
        const providerRead = () =>
          ports.provider(
            endpoint,
            () => read(signal),
            async () => {
              await check(handoff.authority.providerCallTimeoutMs + handoff.authority.reportTimeoutMs);
              await consume("providerCalls");
              signal = AbortSignal.any([ports.signal, AbortSignal.timeout(handoff.authority.providerCallTimeoutMs)]);
            },
          );
        const result =
          member.state === "outcome-unknown" ? await ports.recoverRead(endpoint, providerRead) : await providerRead();
        if (signal!.aborted) throw new OperationProtocolError("stale-fence");
        await check(handoff.authority.reportTimeoutMs);
        return result;
      }),
    sale: (reference: string | null, index: number, post?: (bytes: string, signal: AbortSignal) => Promise<Response>) =>
      serial(async () => {
        if (ports.current().payload.canary ? post !== undefined : post === undefined) refuse();
        const send = post ?? ports.postCanary;
        if (!send) refuse();
        const selectedPost = selected(reference, index).post;
        if (selectedPost.state === "captured202") return;
        if (selectedPost.kind !== "sale") refuse();
        claimAttempt(reference, index);
        await assertSalePostIdentity(selectedPost);
        await postBytes(reference, index, selectedPost.bytes, send);
      }),
    fulfillment: (
      reference: string,
      index: number,
      observationOrReread:
        | ChannelOrderFulfillmentObservation
        | ((signal: AbortSignal) => Promise<ChannelOrderFulfillmentObservation>),
      post: (bytes: string, signal: AbortSignal) => Promise<Response>,
    ) =>
      serial(async () => {
        const { handoff, post: selectedPost } = selected(reference, index);
        if (selectedPost.state === "captured202") return;
        if (selectedPost.kind !== "fulfillment") refuse();
        const recovery = selectedPost.state === "dispatched";
        if (recovery !== (typeof observationOrReread === "function")) refuse();
        claimAttempt(reference, index);
        await check(
          (recovery ? handoff.authority.providerCallTimeoutMs : 0) +
            handoff.authority.postTimeoutMs +
            handoff.authority.reportTimeoutMs,
        );
        let signal = ports.signal;
        let bytes: string | null;
        try {
          const observation =
            typeof observationOrReread === "function"
              ? await ports.recoverRead("detail", () =>
                  ports.provider(
                    "detail",
                    () => observationOrReread(signal),
                    async () => {
                      await check(
                        handoff.authority.providerCallTimeoutMs +
                          handoff.authority.postTimeoutMs +
                          handoff.authority.reportTimeoutMs,
                      );
                      await consume("providerCalls");
                      signal = AbortSignal.any([
                        ports.signal,
                        AbortSignal.timeout(handoff.authority.providerCallTimeoutMs),
                      ]);
                    },
                  ),
                )
              : observationOrReread;
          bytes = await reconstructFulfillmentPost(reference, selectedPost, observation);
        } catch (error) {
          if (error instanceof OperationProtocolError) throw error;
          bytes = null;
        }
        if (!bytes || signal.aborted) {
          unknown = "recovery-content-changed";
          return;
        }
        await postBytes(reference, index, bytes, post);
      }),
    result: (reason?: OrderPullUnknownReason): ExecutorResult => {
      const member = ports.current();
      const refusal = reason ?? unknown;
      const outcome = refusal
        ? { kind: "order-pull-unknown" as const, reason: refusal }
        : member.handoff
          ? orderPullReportOutcome(member.payload, member.handoff)
          : refuse();
      return {
        outcomes: [
          {
            operationKind: member.operationKind,
            operationId: member.operationId,
            attemptId: member.attemptId,
            claimGeneration: member.claimGeneration,
            pullId: member.payload.pullId,
            payloadDigest: member.payloadDigest,
            outcome,
          },
        ],
      };
    },
    snapshot: () => structuredClone(ports.current().handoff),
  };
}
