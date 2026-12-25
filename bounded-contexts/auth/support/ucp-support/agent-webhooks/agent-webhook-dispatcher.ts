import type { LookupAddress } from "node:dns";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { ProjectorRunResult } from "@chase-sets/event-core/projector";
import {
  acceptsOutboundUrl,
  pinnedRequestOptions,
  resolveOutboundDestination,
  type OutboundDestinationLookup,
} from "@chase-sets/platform-runtime/outbound-destination";
import type { AgentWebhookOutbox, ClaimedAgentWebhookDelivery } from "./agent-webhook-outbox";
import { agentWebhookDestinationPolicy, type AgentWebhookCallbackPolicy } from "./agent-webhook-registration";
import type { AgentGrantRevocations } from "@chase-sets/identity/server";
import {
  AGENT_WEBHOOK_EVENT_TYPE_HEADER,
  AGENT_WEBHOOK_ID_HEADER,
  AGENT_WEBHOOK_SIGNATURE_HEADER,
  signAgentWebhookPayload,
} from "./webhook-signing";

const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_CLAIM_TTL_MS = 60_000;
const DEFAULT_SEND_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_BASE_MS = 30_000;
const DEFAULT_RETRY_CAP_MS = 6 * 60 * 60_000;

export type AgentWebhookSendRequest = Readonly<{
  url: string;
  headers: Readonly<Record<string, string>>;
  body: string;
}>;

/** Stored as the delivery's `last_error` when its callback URL is not a destination the platform sends to. */
export const AGENT_WEBHOOK_DESTINATION_REFUSED = "callback_destination_refused";

/**
 * Either the callback's HTTP status, or a refusal: nothing was sent because the
 * callback URL is not an accepted destination, or its host gave no address the
 * platform sends to. `retry` is false when the URL itself can never be accepted
 * and true when the host had no usable address this time. A host that does not
 * resolve, one whose lookup fails or times out, and one that resolves to a
 * refused address all give the same refusal, so the recorded result does not
 * depend on which of those happened.
 */
export type AgentWebhookSendResult =
  | Readonly<{ status: number }>
  | Readonly<{ refused: "destination"; retry: boolean }>;

export type AgentWebhookSender = (request: AgentWebhookSendRequest) => Promise<AgentWebhookSendResult>;

export type AgentWebhookDispatcher = Readonly<{ runOnce: () => Promise<ProjectorRunResult> }>;

export type AgentWebhookDispatcherOptions = Readonly<{
  withActiveGrants?: AgentGrantRevocations["withActiveGrants"];
  outbox: AgentWebhookOutbox;
  /** Plaintext signing secret for a client (never logged). */
  resolveSigningSecret: (clientId: string) => Promise<string | null>;
  send: AgentWebhookSender;
  claimOwnerId: string;
  batchSize?: number;
  claimTtlMs?: number;
  retryDelayMs?: (attemptCount: number) => number;
  now?: () => Date;
}>;

/** Exponential backoff (base·2^(n-1)) capped, ceilinged at six hours. */
export function defaultAgentWebhookRetryDelayMs(attemptCount: number): number {
  const exponent = Math.max(0, attemptCount - 1);
  return Math.min(DEFAULT_RETRY_CAP_MS, DEFAULT_RETRY_BASE_MS * 2 ** exponent);
}

export function createAgentWebhookDispatcher(options: AgentWebhookDispatcherOptions): AgentWebhookDispatcher {
  const now = options.now ?? (() => new Date());
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const claimTtlMs = Math.max(1, options.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS);
  const retryDelayMs = options.retryDelayMs ?? defaultAgentWebhookRetryDelayMs;

  return {
    async runOnce() {
      const deliveries = await options.outbox.claimPendingDeliveries({
        limit: batchSize,
        claimOwnerId: options.claimOwnerId,
        claimTtlMs,
        now: now().toISOString(),
      });

      let persistenceFailed = false;
      for (const claimedDelivery of deliveries) {
        let delivery = claimedDelivery;
        let settlement: Promise<void> | undefined;
        try {
          // The attempt is counted here, as the send starts. A delivery another worker has taken
          // since the claim is skipped, and nothing is counted or stored for it.
          const attemptCount = await options.outbox.beginAttempt({
            deliveryId: delivery.deliveryId,
            claimOwnerId: options.claimOwnerId,
            claimTtlMs,
            now: now().toISOString(),
          });
          if (attemptCount === null) continue;
          delivery = { ...claimedDelivery, attemptCount };
          const attempt = delivery;
          const signingSecret = await options.resolveSigningSecret(delivery.clientId);
          const allowed =
            options.withActiveGrants &&
            (await options.withActiveGrants(
              delivery.accountId,
              delivery.clientId,
              delivery.grantIds ?? [],
              async () => {
                settlement = attemptDelivery(options, attempt, retryDelayMs, now, signingSecret);
                return true;
              },
            ));
          if (!allowed)
            await options.outbox.markFailed({
              deliveryId: delivery.deliveryId,
              claimOwnerId: options.claimOwnerId,
              error: "agent_grant_revoked",
              retryAt: null,
              now: now().toISOString(),
            });
        } catch {
          if (!settlement) {
            await failDelivery(options, delivery, retryDelayMs, now, "delivery_admission_unavailable", null).catch(
              () => {
                persistenceFailed = true;
              },
            );
          }
        } finally {
          // A failed settlement stays claimed until lease recovery; it never
          // prevents the rest of this claimed batch from being processed.
          if (settlement)
            await settlement.catch(() => {
              persistenceFailed = true;
            });
        }
      }

      if (persistenceFailed) throw new Error("agent_webhook_delivery_recovery_pending");
      return { processed: deliveries.length, lastGlobalPosition: ZERO_GLOBAL_POSITION };
    },
  };
}

async function attemptDelivery(
  options: AgentWebhookDispatcherOptions,
  delivery: ClaimedAgentWebhookDelivery,
  retryDelayMs: (attemptCount: number) => number,
  now: () => Date,
  signingSecret: string | null,
): Promise<void> {
  if (!signingSecret) {
    // The client withdrew (or never held) a webhook secret — retrying cannot
    // succeed, so dead-letter immediately for ops visibility.
    await options.outbox.markFailed({
      deliveryId: delivery.deliveryId,
      claimOwnerId: options.claimOwnerId,
      error: "signing secret unavailable for client",
      retryAt: null,
      now: now().toISOString(),
    });
    return;
  }

  const timestampSeconds = Math.floor(now().getTime() / 1000);
  const signature = signAgentWebhookPayload({
    signingSecret,
    body: delivery.payloadJson,
    timestampSeconds,
  });

  let result: AgentWebhookSendResult;
  try {
    result = await options.send({
      url: delivery.callbackUrl,
      headers: {
        "content-type": "application/json",
        [AGENT_WEBHOOK_SIGNATURE_HEADER]: signature.header,
        [AGENT_WEBHOOK_ID_HEADER]: delivery.deliveryId,
        [AGENT_WEBHOOK_EVENT_TYPE_HEADER]: delivery.eventType,
      },
      body: delivery.payloadJson,
    });
  } catch {
    const active = await options.withActiveGrants?.(
      delivery.accountId,
      delivery.clientId,
      delivery.grantIds ?? [],
      async () => true,
    );
    if (active && delivery.attemptCount < delivery.maxAttempts) {
      await failDelivery(options, delivery, retryDelayMs, now, "delivery_transport_unavailable", null);
    } else {
      await options.outbox.markFailed({
        deliveryId: delivery.deliveryId,
        claimOwnerId: options.claimOwnerId,
        error: "delivery_outcome_unknown",
        retryAt: null,
        now: now().toISOString(),
      });
    }
    return;
  }

  // Storing the answer is not part of the send. If it cannot be stored, the delivery stays claimed
  // and claim recovery sends it again under the same delivery id, so no failure is recorded for an
  // answer the receiver gave. A result for a claim another worker now holds is dropped by the outbox.
  if ("refused" in result) {
    if (result.retry) {
      await failDelivery(options, delivery, retryDelayMs, now, AGENT_WEBHOOK_DESTINATION_REFUSED, null);
    } else {
      await options.outbox.markFailed({
        deliveryId: delivery.deliveryId,
        claimOwnerId: options.claimOwnerId,
        error: AGENT_WEBHOOK_DESTINATION_REFUSED,
        retryAt: null,
        now: now().toISOString(),
      });
    }
    return;
  }

  if (result.status >= 200 && result.status < 300) {
    await options.outbox.markDelivered({
      deliveryId: delivery.deliveryId,
      claimOwnerId: options.claimOwnerId,
      responseStatus: result.status,
      now: now().toISOString(),
    });
    return;
  }

  await failDelivery(options, delivery, retryDelayMs, now, `callback responded ${result.status}`, result.status);
}

async function failDelivery(
  options: AgentWebhookDispatcherOptions,
  delivery: ClaimedAgentWebhookDelivery,
  retryDelayMs: (attemptCount: number) => number,
  now: () => Date,
  error: string,
  responseStatus: number | null,
): Promise<void> {
  const canRetry = delivery.attemptCount < delivery.maxAttempts;
  await options.outbox.markFailed({
    deliveryId: delivery.deliveryId,
    claimOwnerId: options.claimOwnerId,
    error,
    responseStatus,
    retryAt: canRetry ? new Date(now().getTime() + retryDelayMs(delivery.attemptCount)).toISOString() : null,
    now: now().toISOString(),
  });
}

/** The transport seam: `node:http` or `node:https` `request`, called with the callback URL and pinned options. */
export type AgentWebhookRequest = (
  url: URL,
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;

export type AgentWebhookSenderOptions = Readonly<
  AgentWebhookCallbackPolicy & {
    timeoutMs?: number;
    /** Test seams for DNS and the transport. Never wire these in a deployable. */
    lookup?: OutboundDestinationLookup;
    request?: AgentWebhookRequest;
  }
>;

/**
 * Default HTTP sender. It checks the callback URL with the registration rule,
 * resolves the host once, requires every resolved address to be public, and
 * connects to the address it checked. One POST is made per call: a redirect or
 * any other non-2xx answer is returned as its status and never followed or
 * repeated here. DNS and the request share one bounded timeout. Anything that
 * goes wrong before an address is chosen is answered as the same refusal.
 */
export function createPinnedAgentWebhookSender(options: AgentWebhookSenderOptions = {}): AgentWebhookSender {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  const policy = agentWebhookDestinationPolicy(options);

  return async (request) => {
    const url = URL.parse(request.url);
    if (!url || !acceptsOutboundUrl(url, policy)) return { refused: "destination", retry: false };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const address = await Promise.race([
        resolveOutboundDestination(url, { lookup: options.lookup, allowLoopback: policy.allowLoopback }),
        rejectOnAbort(controller.signal),
      ]).catch(() => null);
      if (!address) return { refused: "destination", retry: true };
      const transport = options.request ?? (url.protocol === "http:" ? httpRequest : httpsRequest);
      return { status: await postPinned(url, address, request, controller.signal, transport) };
    } finally {
      clearTimeout(timer);
    }
  };
}

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(new Error("agent_webhook_send_timeout"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

function postPinned(
  url: URL,
  address: LookupAddress,
  request: AgentWebhookSendRequest,
  signal: AbortSignal,
  transport: AgentWebhookRequest,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(request.body, "utf8");
    const client = transport(
      url,
      {
        ...pinnedRequestOptions(url, address),
        method: "POST",
        signal,
        headers: { ...request.headers, "content-length": String(body.byteLength) },
      },
      (response) => {
        // Only the status decides the outcome; the response body is not read.
        response.destroy();
        if (response.statusCode === undefined) reject(new Error("agent_webhook_response_without_status"));
        else resolve(response.statusCode);
      },
    );
    client.on("error", reject);
    client.end(body);
  });
}
