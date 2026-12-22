import { channelExecutionModes, type ChannelProviderRegistry } from "../../publication-port/domain/contracts";
import {
  OutboundSyncError,
  additionalOutboundHoldSources,
  type AdditionalOutboundHold,
  type ConnectionExecutionAdmission,
  type OutboundConnection,
} from "./contracts";

export function resolveConnectionExecutionAdmission(
  registry: ChannelProviderRegistry,
  connection: OutboundConnection,
): ConnectionExecutionAdmission {
  const resolved = registry.get({ providerKey: connection.providerKey, environment: connection.environment });
  if (resolved === null) return { kind: "blocked", reason: "provider-descriptor-unregistered" };
  if (resolved.publication === null) return { kind: "blocked", reason: "provider-publication-unregistered" };

  const publication = resolved.publication;
  const execution: unknown = publication.execution;
  if (!channelExecutionModes.includes(execution as never)) return { kind: "indeterminate" };
  if (execution === "claimed") return { kind: "claimed", providerIdentity: resolved.identity };
  if (execution === "inline" && publication.execution === "inline") {
    return { kind: "inline", providerIdentity: resolved.identity, publication };
  }
  return { kind: "indeterminate" };
}

/**
 * The reads a held connection may still make. A failing or cutover connection recovers only on newer Live
 * evidence, so holding the Live export would hold the connection forever; its orders keep arriving while
 * its health is failing. Every write stays held, and an operator stop holds the reads too.
 */
export function readsAdmittedUnderHold(
  hold: AdditionalOutboundHold,
): Readonly<{ liveExport: boolean; orderPull: boolean }> {
  return {
    liveExport: hold.sources.every((source) => source === "health" || source === "cutover"),
    orderPull: hold.sources.every((source) => source === "health"),
  };
}

export function assertAdditionalOutboundHold(value: unknown): asserts value is AdditionalOutboundHold {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OutboundSyncError("invalid-input");
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => key !== "held" && key !== "sources") ||
    typeof record.held !== "boolean" ||
    !Array.isArray(record.sources) ||
    record.sources.some((source) => !additionalOutboundHoldSources.includes(source)) ||
    new Set(record.sources).size !== record.sources.length ||
    record.held !== record.sources.length > 0
  ) {
    throw new OutboundSyncError("invalid-input", "Additional outbound hold result is invalid.");
  }
}
