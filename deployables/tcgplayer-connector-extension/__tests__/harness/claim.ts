import { createHash } from "node:crypto";
import type { ConnectorTransportServices } from "@chase-sets/channels/server";
import { syntheticExportHeader } from "./origins";

export type Claim = NonNullable<Awaited<ReturnType<ConnectorTransportServices["claim"]>>["reservation"]>;

export function syntheticClaim(now = Date.now()): Claim {
  // Sorted fixture keys make these bytes the producer's canonical JSON, without another codec.
  const payload = {
    draft: {
      attributes: [],
      categoryKey: "card",
      channelListingId: "synthetic-link",
      conditionKey: "new",
      description: "",
      listingRevision: 1,
      price: { amountMinor: 100, currency: "USD" },
      quantity: 1,
      title: "SYNTHETIC_7940",
    },
    kind: "draft",
  } as const;
  const at = new Date(now).toISOString();
  return {
    reservationId: "synthetic-reservation",
    connectionId: "connection_synthetic",
    providerIdentity: { providerKey: "tcgplayer", environment: "sandbox" },
    claimant: { claimantKind: "connector", claimantId: "synthetic-pairing" },
    reservedAt: at,
    leaseExpiresAt: new Date(now + 1800000).toISOString(),
    operations: [
      {
        operationId: "synthetic-operation",
        attemptId: "synthetic-attempt",
        claimGeneration: 1,
        connectionId: "connection_synthetic",
        providerIdentity: { providerKey: "tcgplayer", environment: "sandbox" },
        channelListingId: "synthetic-link",
        listingId: "synthetic-listing",
        operationKind: "publish",
        listingRevision: 1,
        desiredStateSequence: 1,
        payload,
        payloadDigest: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        sourceOccurredAt: at,
        enqueuedAt: at,
      },
    ],
  };
}

/**
 * A labelled synthetic reservation that no shipped executor selects: an order pull without a canary grant.
 * The shipped connector abandons it and pauses. Sorted keys make JSON.stringify the producer's canonical JSON.
 */
export function syntheticUnsupportedClaim(now = Date.now()): Claim {
  const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const pullId = `copl_${createHash("sha1").update("synthetic-12625-unsupported-pull").digest("hex")}`;
  const selector = {
    identity: "synthetic-selector",
    pageSize: 10,
    traversal: "snapshot-cursor",
    version: 1,
  } as const;
  const checkpoint = {
    burstId: pullId,
    drained: false,
    followUpTail: false,
    gapCount: 0,
    policyRevision: 1,
    selector,
    traversal: null,
  } as const;
  const at = new Date(now).toISOString();
  const payload = {
    bounds: {
      budgetMs: 600000,
      fMax: 5,
      maxObservationPosts: 32,
      nIntakeReadMax: 8,
      nListReadMax: 2,
      plan: { followUpReads: 0, intakeReads: 8, listReads: 2 },
      providerCadenceMs: 10000,
      providerCalls: 11,
    },
    checkpoint,
    checkpointDigest: sha256(checkpoint),
    connectionId: "connection_synthetic",
    followUpReferences: [],
    kind: "order-pull",
    lawVersion: "ready-to-ship-intake/v2",
    policyRevision: 1,
    predecessor: null,
    providerNotBefore: at,
    pullId,
    selector,
    version: 2,
    work: { acceptedReferences: [], chunkId: null, postedReferences: [], references: [] },
  } as const;
  return {
    reservationId: "synthetic-unsupported-reservation",
    connectionId: "connection_synthetic",
    providerIdentity: { providerKey: "tcgplayer", environment: "sandbox" },
    claimant: { claimantKind: "connector", claimantId: "synthetic-pairing" },
    reservedAt: at,
    leaseExpiresAt: new Date(now + 1800000).toISOString(),
    operations: [
      {
        operationId: "synthetic-unsupported-operation",
        attemptId: "synthetic-unsupported-attempt",
        claimGeneration: 1,
        connectionId: "connection_synthetic",
        providerIdentity: { providerKey: "tcgplayer", environment: "sandbox" },
        subject: { kind: "connection", connectionId: "connection_synthetic" },
        operationKind: "tcgplayer-order-pull",
        pullId,
        scheduleGeneration: 1,
        payload,
        payloadDigest: sha256(payload),
        enqueuedAt: at,
      },
    ],
  };
}

/** A labelled synthetic live-export claim; sorted keys make JSON.stringify the producer's canonical JSON. */
export function syntheticLiveExportClaim(
  now = Date.now(),
  identity: Readonly<{
    attemptId?: string;
    claimGeneration?: number;
    reservationId?: string;
    scheduleGeneration?: number;
  }> = {},
): Claim {
  const header = createHash("sha256").update(syntheticExportHeader.join("\n")).digest("hex");
  const scheduleGeneration = identity.scheduleGeneration ?? 1;
  const exportId = `cxpl_${createHash("sha1").update(`synthetic-9288-export-${scheduleGeneration}`).digest("hex")}`;
  const payload = {
    bounds: { budgetMs: 110000, fetchTimeoutMs: 60000, postTimeoutMs: 10000, reportTimeoutMs: 10000 },
    connectionId: "connection_synthetic",
    exportId,
    kind: "live-export",
    limits: { maxBytes: 1048576, maxRecords: 1000 },
    parserProfile: { headerSha256: header, id: "tcgplayer-live-export/v1" },
    scheduleGeneration,
    version: 1,
  } as const;
  const at = new Date(now).toISOString();
  return {
    reservationId: identity.reservationId ?? `synthetic-live-export-reservation-${scheduleGeneration}`,
    connectionId: "connection_synthetic",
    providerIdentity: { providerKey: "tcgplayer", environment: "sandbox" },
    claimant: { claimantKind: "connector", claimantId: "synthetic-pairing" },
    reservedAt: at,
    leaseExpiresAt: new Date(now + 1800000).toISOString(),
    operations: [
      {
        operationId: `synthetic-live-export-operation-${scheduleGeneration}`,
        attemptId: identity.attemptId ?? "synthetic-live-export-attempt",
        claimGeneration: identity.claimGeneration ?? 1,
        connectionId: "connection_synthetic",
        providerIdentity: { providerKey: "tcgplayer", environment: "sandbox" },
        subject: { kind: "connection", connectionId: "connection_synthetic" },
        operationKind: "tcgplayer-live-export",
        exportId,
        scheduleGeneration,
        payload,
        payloadDigest: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        enqueuedAt: at,
      },
    ],
  };
}
