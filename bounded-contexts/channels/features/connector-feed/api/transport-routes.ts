import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelsApiEnv } from "../../../api";
import { ChannelConnectionError } from "../../connections/domain/contracts";
import { OutboundSyncError } from "../../outbound-sync/domain/contracts";
import { ConnectorOAuthError } from "../../../support/request-support/connector-oauth";
import {
  ConnectorPairingError,
  connectorOperations,
  type ConnectorAuditReason,
  type ConnectorIdentity,
  type ConnectorOperation,
} from "../domain/contracts";
import { ConnectorTransportError } from "../domain/transport";
import { parseSellerSignIn, sellerSignInHeader } from "../domain/seller-sign-in-observation";
import { connectorReportMaxBytes } from "../domain/policy";
import { recordConnectorAudit } from "../read-model/audit";
import type { ConnectorFeedServices } from "./runtime";
import type { ConnectorTransportServices } from "./transport";

export type ConnectorTransportRouteServices = ConnectorTransportServices &
  Pick<ConnectorFeedServices, "verifyCredential">;

export function createConnectorTransportRoutes(services: ConnectorTransportRouteServices, db: PgQueryable) {
  const app = new Hono<ChannelsApiEnv>();
  for (const operation of connectorOperations) {
    app.post(`/connections/:connectionId/${operation}`, async (c) => {
      let identity: ConnectorIdentity | null = null;
      let reason: ConnectorAuditReason = "unavailable";
      let accepted = false;
      let response: Response;
      c.set("connectorOutcome", "refused");
      try {
        const authorization = c.req.header("authorization");
        if (!authorization || !/^Bearer [A-Za-z0-9._~-]+$/.test(authorization))
          throw new ConnectorPairingError("invalid-credential");
        const input = { token: authorization.slice(7), connectionId: c.req.param("connectionId") };
        // An upload can be tens of megabytes: read it only for a connector this connection knows.
        if (operation !== "claim") await services.verifyCredential(input);
        // Report results are bounded by the producer's closed result grammar, not the inbound payload limit.
        const maxBytes =
          operation === "claim"
            ? 1024
            : operation === "ingest"
              ? (await services.resolveTransportPolicy()).maxIngestBytes
              : connectorReportMaxBytes(await services.resolveTransportPolicy());
        const value = await readBody(c.req.raw, maxBytes);
        const identify = (verified: ConnectorIdentity) => {
          identity = verified;
          c.set("connectorIdentity", verified);
        };
        if (operation === "claim")
          response = claimResponse(
            await services.claim(
              input,
              value,
              identify,
              c.req.header("X-Channel-Dispatch-Protocol") === "1",
              signIn(c.req.header(sellerSignInHeader)),
            ),
          );
        else {
          await services[operation](input, value, identify);
          response = new Response("{}", {
            status: operation === "ingest" ? 202 : 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        accepted = true;
        reason = "accepted";
        c.set("connectorOutcome", "accepted");
      } catch (error) {
        const failure = safeTransportFailure(error, operation);
        response = failure.response;
        reason = failure.reason;
        if (reason === "unavailable") logUnavailable(operation, identity, error);
      }
      c.set("connectorReason", reason);
      try {
        await recordConnectorAudit(db, {
          requestId: randomUUID(),
          identity,
          route: operation,
          outcome: accepted ? "accepted" : "refused",
          reason,
        });
      } catch (error) {
        logUnavailable(operation, identity, error);
        // Never acknowledge a request whose required audit could not be persisted.
        response = Response.json({ code: "unavailable" }, { status: 503 });
      }
      response.headers.set("Cache-Control", "no-store");
      if (
        response.ok &&
        (operation === "claim" || (operation === "report" && c.req.header("X-Channel-Server-Time") === "requested"))
      )
        response.headers.set("X-Channel-Server-Time", new Date().toISOString());
      return response;
    });
  }
  return app;
}

function signIn(value: string | undefined) {
  const observation = parseSellerSignIn(value, Date.now());
  if (observation === "invalid") throw new ConnectorTransportError("invalid-input");
  return observation;
}

async function readBody(request: Request, maxBytes: number): Promise<unknown> {
  if (!request.body) throw new ConnectorTransportError("invalid-input");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of request.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new ConnectorTransportError("invalid-input");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ConnectorTransportError("invalid-input");
  }
}

function safeTransportFailure(
  error: unknown,
  operation: ConnectorOperation,
): Readonly<{ reason: ConnectorAuditReason; response: Response }> {
  if (error instanceof OutboundSyncError) {
    const reportReasons = [
      "invalid-input",
      "reservation-membership-mismatch",
      "reservation-expired",
      "stale-fence",
      "run-settlement-unavailable",
    ];
    if (operation === "report" && reportReasons.includes(error.code))
      return {
        reason: error.code === "invalid-input" ? "invalid-request" : "conflict",
        response: Response.json(
          { code: "report-refused", reason: error.code },
          { status: error.code === "invalid-input" ? 400 : 409 },
        ),
      };
    if (error.code === "connection-not-active")
      return {
        reason: "authorization-refused",
        response: Response.json({ code: "authorization-refused" }, { status: 403 }),
      };
  }
  if (
    error instanceof ChannelConnectionError ||
    (error instanceof ConnectorTransportError && error.code === "invalid-input")
  )
    return {
      reason: "invalid-request",
      response: Response.json(
        operation === "report" ? { code: "report-refused", reason: "invalid-input" } : { code: "invalid-input" },
        { status: 400 },
      ),
    };
  if (error instanceof ConnectorPairingError || error instanceof ConnectorOAuthError) {
    if (operation === "claim" && (error.code === "invalid-credential" || error.code === "connection-not-found"))
      return {
        reason: "authorization-refused",
        response: Response.json(
          { code: "invalid-credential" },
          { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
        ),
      };
    const invalid = error.code === "invalid-request";
    const unavailable = error.code === "unavailable";
    return {
      reason: invalid ? "invalid-request" : unavailable ? "unavailable" : "authorization-refused",
      response: Response.json(
        { code: invalid ? "invalid-input" : unavailable ? "unavailable" : "authorization-refused" },
        { status: invalid ? 400 : unavailable ? 503 : 403 },
      ),
    };
  }
  return { reason: "unavailable", response: Response.json({ code: "unavailable" }, { status: 503 }) };
}

/** The answer says only "unavailable". The log says which error it was, never its text, which can hold stored data. */
function logUnavailable(route: ConnectorOperation, identity: ConnectorIdentity | null, error: unknown): void {
  console.warn("[channels] a connector request was answered as unavailable", {
    route,
    connectionId: identity?.connectionId ?? null,
    error: errorCode(error) ?? (error instanceof Error ? errorCode(error.cause) : undefined) ?? "unexpected",
    kind: error instanceof Error ? error.constructor.name : typeof error,
  });
}

function errorCode(error: unknown): string | undefined {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : undefined;
}

function claimResponse(result: Awaited<ReturnType<ConnectorTransportServices["claim"]>>): Response {
  const { reservation, pollWindowSeconds } = result;
  if (!reservation) {
    const response = Response.json({ reservation: null, pollWindowSeconds });
    if ("history" in result && result.history === "permission")
      response.headers.set("X-Channel-History-Access", "required");
    else if ("history" in result && result.history)
      response.headers.set("X-Channel-History", JSON.stringify(result.history));
    if ("skuReads" in result && result.skuReads === "permission")
      response.headers.set("X-Channel-Sku-Reads-Access", "required");
    else if ("skuReads" in result && result.skuReads)
      response.headers.set("X-Channel-Sku-Reads", JSON.stringify(result.skuReads));
    if ("marketEvidence" in result && result.marketEvidence === "permission")
      response.headers.set("X-Channel-Market-Evidence-Access", "required");
    else if ("marketEvidence" in result && result.marketEvidence) {
      const { listingsOnly = {}, ...work } = result.marketEvidence;
      response.headers.set("X-Channel-Market-Evidence", JSON.stringify(work));
      if (Object.keys(listingsOnly).length > 0)
        response.headers.set("X-Channel-Market-Evidence-Listings", JSON.stringify(listingsOnly));
    }
    if ("buyerMessages" in result && result.buyerMessages === "permission")
      response.headers.set("X-Channel-Buyer-Messages-Access", "required");
    if ("inventoryHold" in result && result.inventoryHold)
      response.headers.set("X-Channel-Inventory-Hold", result.inventoryHold);
    if ("providerWindow" in result && result.providerWindow)
      response.headers.set("X-Channel-Provider-Window", result.providerWindow);
    if (result.requiredLeaseMs !== undefined)
      response.headers.set("X-Channel-Required-Lease-Ms", String(result.requiredLeaseMs));
    if ("connectionState" in result && result.connectionState)
      response.headers.set("X-Channel-Connection-State", result.connectionState);
    return response;
  }
  // Serialize each bounded producer member once. A million-member policy must not hit a smaller whole-response/string cap.
  const { operations, ...identity } = reservation;
  const encoder = new TextEncoder();
  let index = -1;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index === -1) {
          controller.enqueue(
            encoder.encode(
              `{"pollWindowSeconds":${pollWindowSeconds},"reservation":${JSON.stringify(identity).slice(0, -1)},"operations":[`,
            ),
          );
          index = 0;
        } else if (index < operations.length) {
          controller.enqueue(encoder.encode((index === 0 ? "" : ",") + JSON.stringify(operations[index])));
          index += 1;
        } else {
          controller.enqueue(encoder.encode("]}}"));
          controller.close();
        }
      },
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}
