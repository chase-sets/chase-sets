import { describe, expect, it, vi } from "vitest";
import { channelProviderRegistry } from "../features/publication-port/api/registry";
import {
  channelsServicesMembers,
  isChannelsServices,
  type ChannelsServices,
} from "../support/runtime-support/services";

describe("channels-services-guard-negative", () => {
  it.each([
    "readChannelDriftDetail",
    "readChannelDriftDecision",
    "acceptChannelDrift",
    "repushChannelListing",
    "readListingDifferences",
    "settleListingDifferences",
  ] as const)("rejects missing detail consumer method %s", (method) => {
    const candidate = validCandidate();
    const reconciliation = Object.fromEntries(
      Object.entries(candidate.reconciliation).filter(([key]) => key !== method),
    );
    expect(isChannelsServices({ ...candidate, reconciliation })).toBe(false);
  });
  it("accepts the complete aggregate candidate", () => {
    expect(isChannelsServices(validCandidate())).toBe(true);
  });
  it.each(["capture", "registerConsumer"])("rejects a missing Connection authority %s", (method) => {
    const candidate = validCandidate();
    expect(
      isChannelsServices({
        ...candidate,
        connectionAuthority: Object.fromEntries(
          Object.entries(candidate.connectionAuthority).filter(([key]) => key !== method),
        ),
      }),
    ).toBe(false);
  });
  it.each(["scheduleDueOrderPulls", "scheduleDueLiveExports", "resumeUnconfirmedListings"] as const)(
    "rejects missing %s worker step",
    (method) => {
      const candidate = validCandidate();
      const outboundSync = Object.fromEntries(Object.entries(candidate.outboundSync).filter(([key]) => key !== method));
      expect(isChannelsServices({ ...candidate, outboundSync })).toBe(false);
    },
  );
  it.each(["consumeConnection", "consumeDueConnections", "linkDueListings"] as const)(
    "rejects an omitted live-export %s",
    (method) => {
      const candidate = validCandidate();
      expect(
        isChannelsServices({
          ...candidate,
          liveExportSnapshots: Object.fromEntries(
            Object.entries(candidate.liveExportSnapshots).filter(([key]) => key !== method),
          ),
        }),
      ).toBe(false);
    },
  );

  it.each([null, undefined, false, 0, "channels", []])("rejects non-aggregate input %s", (candidate) => {
    expect(isChannelsServices(candidate)).toBe(false);
  });

  it.each(channelsServicesMembers)("rejects missing or invalid %s", (member) => {
    const candidate = validCandidate();
    expect(isChannelsServices(candidate)).toBe(true);
    const missing = Object.fromEntries(Object.entries(candidate).filter(([key]) => key !== member));
    expect(isChannelsServices(missing)).toBe(false);
    expect(isChannelsServices({ ...candidate, [member]: null })).toBe(false);
    expect(isChannelsServices({ ...candidate, [member]: "invalid" })).toBe(false);
  });

  it("rejects partial aggregate candidates", () => {
    expect(
      isChannelsServices({
        outboundSync: {
          recoverExpiredClaimedOperations: async () => 0,
          processNextInlineOperation: async () => 0,
        },
      }),
    ).toBe(false);
    expect(isChannelsServices({ connections: { getConnection: async () => null } })).toBe(false);
  });

  it("rejects every omitted consumer method", () => {
    const candidate = validCandidate();
    expect(isChannelsServices(candidate)).toBe(true);
    expect(isChannelsServices({ ...candidate, connections: {} })).toBe(false);
    expect(isChannelsServices({ ...candidate, storageLocationAuthority: {} })).toBe(false);
    expect(isChannelsServices({ ...candidate, reconciliation: {} })).toBe(false);
    expect(isChannelsServices({ ...candidate, reconciliation: { reconcileDueConnections: vi.fn() } })).toBe(false);
    expect(
      isChannelsServices({
        ...candidate,
        outboundSync: { processNextInlineOperation: async () => 0 },
      }),
    ).toBe(false);
    expect(
      isChannelsServices({
        ...candidate,
        outboundSync: { recoverExpiredClaimedOperations: async () => 0 },
      }),
    ).toBe(false);
    expect(
      isChannelsServices({
        ...candidate,
        outboundSync: { recoverExpiredClaimedOperations: async () => 0, processNextInlineOperation: async () => 0 },
      }),
    ).toBe(false);
  });

  it.each([
    "submitObservation",
    "readConnectionHealth",
    "listOpenReasonGenerations",
    "sweepConnectorLiveness",
  ] as const)("rejects an omitted or invalid health %s without losing manual sync", (member) => {
    const candidate = validCandidate();
    expect(isChannelsServices(candidate)).toBe(true);
    const missing = Object.fromEntries(Object.entries(candidate.connectionHealth).filter(([key]) => key !== member));
    expect(isChannelsServices({ ...candidate, connectionHealth: missing })).toBe(false);
    expect(
      isChannelsServices({ ...candidate, connectionHealth: { ...candidate.connectionHealth, [member]: null } }),
    ).toBe(false);
  });
});

function validCandidate() {
  return {
    ebayConnection: { callback: vi.fn() },
    ebaySellerSetup: { load: vi.fn(), select: vi.fn(), listingMatches: vi.fn(), processListingCheck: vi.fn() },
    ebayOrders: {
      sendDueShipments: vi.fn(),
      readDueOrders: vi.fn(),
      salesStatus: vi.fn(),
      answerOrder: vi.fn(),
      shippingAddresses: vi.fn(),
    },
    ebayPublication: { descriptors: [], resumeListings: vi.fn() },
    ebayNewListings: { newListings: vi.fn(), processNewListings: vi.fn() },
    ebayListingLabels: { listingLabels: vi.fn(), processListingLabels: vi.fn() },
    ebayListingStock: { listingStock: vi.fn(), processStockLists: vi.fn() },
    ebayListingPhotos: { enabled: false, listingPhotos: vi.fn(), processListingPhotos: vi.fn() },
    ebayCardOrigins: { missingCards: vi.fn(), confirmStillHere: vi.fn(), processCardOrigins: vi.fn() },
    ebayOutsideChanges: { enabled: false, compareListings: vi.fn() },
    channelListingRecheck: { enabled: false, recheckNext: vi.fn() },
    providerRegistry: channelProviderRegistry,
    ebaySellerSetupReconciliation: { sweep: vi.fn(), readEligibility: vi.fn() },
    ebayAccountDeletion: { config: null },
    ebayAccountDeletionReceipts: {
      recordEbayAccountDeletionReceipt:
        vi.fn<ChannelsServices["ebayAccountDeletionReceipts"]["recordEbayAccountDeletionReceipt"]>(),
      lookup: vi.fn<ChannelsServices["ebayAccountDeletionReceipts"]["lookup"]>(),
      countSubjectData: vi.fn<ChannelsServices["ebayAccountDeletionReceipts"]["countSubjectData"]>(),
      assertKeyringContinuity: vi.fn<ChannelsServices["ebayAccountDeletionReceipts"]["assertKeyringContinuity"]>(),
    } satisfies ChannelsServices["ebayAccountDeletionReceipts"],
    ebayReceiptExpiry: {
      cutoff: vi.fn<ChannelsServices["ebayReceiptExpiry"]["cutoff"]>(),
      batch: vi.fn<ChannelsServices["ebayReceiptExpiry"]["batch"]>(),
    } satisfies ChannelsServices["ebayReceiptExpiry"],
    ebayAccountDeletionConsumer: {
      batch: vi.fn<ChannelsServices["ebayAccountDeletionConsumer"]["batch"]>(),
      consume: vi.fn<ChannelsServices["ebayAccountDeletionConsumer"]["consume"]>(),
    } satisfies ChannelsServices["ebayAccountDeletionConsumer"],
    closeAccountConnections: vi.fn<ChannelsServices["closeAccountConnections"]>(),
    credentials: { create: vi.fn(), replace: vi.fn(), rewrap: vi.fn(), resolve: vi.fn() },
    connections: { getConnection: async () => null },
    storageLocationAuthority: { resolve: async () => null },
    connectionHealth: {
      submitObservation: vi.fn(),
      readConnectionHealth: vi.fn(),
      listOpenReasonGenerations: vi.fn(),
      sweepConnectorLiveness: vi.fn<ChannelsServices["connectionHealth"]["sweepConnectorLiveness"]>(),
    } satisfies ChannelsServices["connectionHealth"],
    connectionAttention: { listOpenAttention: vi.fn(), resolveAttention: vi.fn() },
    listingComposition: {},
    outboundSync: {
      recoverExpiredClaimedOperations: async () => 0,
      processNextInlineOperation: async () => 0,
      scheduleDueOrderPulls: async () => 0,
      scheduleDueLiveExports: async () => 0,
      resumeUnconfirmedListings: async () => 0,
    },
    reconciliation: {
      reconcileDueConnections: async () => [],
      deliverHealthObservations: vi.fn(),
      readChannelDriftDetail: vi.fn(),
      readChannelDriftDecision: vi.fn(),
      acceptChannelDrift: vi.fn(),
      repushChannelListing: vi.fn(),
      readListingDifferences: vi.fn(),
      settleListingDifferences: vi.fn(),
    },
    tcgplayerCsv: {},
    tcgplayerOrders: { interpretConnection: vi.fn(), interpretDueConnections: vi.fn() },
    saleEarnings: { read: vi.fn(), saveStampCost: vi.fn() },
    liveExportSnapshots: {
      consumeConnection: vi.fn<ChannelsServices["liveExportSnapshots"]["consumeConnection"]>(),
      consumeDueConnections: vi.fn<ChannelsServices["liveExportSnapshots"]["consumeDueConnections"]>(),
      linkDueListings: vi.fn<ChannelsServices["liveExportSnapshots"]["linkDueListings"]>(),
    } satisfies ChannelsServices["liveExportSnapshots"],
    fulfillmentObservations: {
      interpretConnection: vi.fn(),
      interpretDueConnections: vi.fn(),
      shippingAddresses: vi.fn(),
    },
    manualSync: { resumeEndedRuns: vi.fn() },
    connectorFeed: {
      readAuthority: vi.fn(),
      withAuthority: vi.fn(),
      withGrantAuthority: vi.fn(),
      verifyCredential: vi.fn(),
      readStagedImportDispatchPolicy: vi.fn(),
      claim: vi.fn(),
      report: vi.fn(),
      ingest: vi.fn(),
      readAdmittedConnectorInboundEvents: vi.fn(),
      readConnectorLivenessAuthority: vi.fn<ChannelsServices["connectorFeed"]["readConnectorLivenessAuthority"]>(),
      readConnectorLivenessAuthorityInTransaction:
        vi.fn<ChannelsServices["connectorFeed"]["readConnectorLivenessAuthorityInTransaction"]>(),
      listConnectorLivenessCandidates: vi.fn<ChannelsServices["connectorFeed"]["listConnectorLivenessCandidates"]>(),
    },
    connectionAuthority: {
      capture: vi.fn<ChannelsServices["connectionAuthority"]["capture"]>(),
      registerConsumer: vi.fn<ChannelsServices["connectionAuthority"]["registerConsumer"]>(),
    },
    policies: {
      createPolicyDocument: vi.fn(),
      replacePolicyDocument: vi.fn(),
      revisePolicyDocument: vi.fn(),
      resolvePolicy: vi.fn(),
    },
    projectors: [],
    db: {},
  } satisfies Record<keyof ChannelsServices, unknown>;
}
