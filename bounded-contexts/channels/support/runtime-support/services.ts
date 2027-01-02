import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EbayConnectionServices } from "../../features/ebay-connection/api/runtime";
import type { EbaySellerSetupServices } from "../../features/ebay-connection/api/setup-runtime";
import type { EbayOrderServices } from "../../features/ebay-orders/api/runtime";
import type { EbayNewListingServices } from "../../features/ebay-publication/api/new-listings";
import type { EbayListingLabelServices } from "../../features/ebay-listing-labels/api/runtime";
import type { EbayListingStockServices } from "../../features/ebay-listing-stock/api/runtime";
import type { EbayListingPhotoServices } from "../../features/ebay-listing-photos/api/runtime";
import type { EbayOutsideChangeServices } from "../../features/ebay-publication/api/outside-changes";
import type { ChannelListingRecheckServices } from "../../features/listing-composition/api/listing-recheck";
import type { EbayPublicationServices } from "../../features/ebay-publication/api/runtime";
import type { ChannelProviderRegistry } from "../../features/publication-port/domain/contracts";
import type { createEbaySellerSetupReconciliation } from "../../features/ebay-connection/api/setup-reconciliation";
import type { EbayAccountDeletionOptions } from "../../features/ebay-account-deletion/api/route";
import type { EbayAccountDeletionServices } from "../../features/ebay-account-deletion/api/runtime";
import type { createEbayReceiptExpiryStore } from "../../features/ebay-account-deletion/read-model/expiry";
import type { EbayAccountDeletionConsumer } from "../../features/ebay-account-deletion/api/consumer";
import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { readPolicyConsoleWritePort, type PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import type {
  ChannelConnectionServices,
  ChannelStorageLocationAuthorityResolver,
  VersionedConnectionAuthority,
} from "../../features/connections/domain/contracts";
import type { ConnectionHealthServices } from "../../features/connection-health/domain/contracts";
import type { ChannelListingCompositionServices } from "../../features/listing-composition/api/runtime";
import type { OutboundSyncServices } from "../../features/outbound-sync/domain/contracts";
import type { ChannelReconciliationServices } from "../../features/reconciliation/domain/contracts";
import type { TcgplayerCsvServices } from "../../features/tcgplayer-csv/api/runtime";
import type { ManualSyncServices } from "../../features/manual-sync/api/runtime";
import type { ConnectionAttentionServices } from "../../features/connection-attention/domain/contracts";
import type { EbayCardOriginServices } from "../../features/ebay-card-origins/api/runtime";
import type { ConnectorFeedServices } from "../../features/connector-feed/api/runtime";
import type { ConnectorTransportServices } from "../../features/connector-feed/api/transport";
import type { createStagedImportDispatchPolicyReader } from "../../features/connector-feed/api/staged-import-dispatch-policy";
import type { ConnectorLivenessServices } from "../../features/connector-feed/read-model/liveness";
import type { ChannelCredentialServices } from "../../features/credentials/api/runtime";
import type { TcgplayerOrderServices } from "../../features/tcgplayer-orders/api/runtime";
import type { SaleEarningsServices } from "../../features/sale-earnings/api/runtime";
import type { LiveExportListingLinkServices } from "../../features/live-export-snapshot/api/listing-links";
import type { TcgplayerLiveExportSnapshotServices } from "../../features/live-export-snapshot/api/runtime";
import type { FulfillmentObservationServices } from "../../features/order-fulfillment-observations/api/runtime";

export type ChannelsServices = Readonly<{
  ebayConnection?: EbayConnectionServices;
  ebaySellerSetup?: EbaySellerSetupServices;
  ebayOrders: EbayOrderServices;
  ebayPublication: EbayPublicationServices;
  ebayNewListings: EbayNewListingServices;
  ebayListingLabels: EbayListingLabelServices;
  ebayListingStock: EbayListingStockServices;
  ebayListingPhotos: EbayListingPhotoServices;
  ebayCardOrigins: EbayCardOriginServices;
  ebayOutsideChanges: EbayOutsideChangeServices;
  channelListingRecheck: ChannelListingRecheckServices;
  /** The channels this deployment can publish to. */
  providerRegistry: ChannelProviderRegistry;
  ebaySellerSetupReconciliation: Pick<
    ReturnType<typeof createEbaySellerSetupReconciliation>,
    "sweep" | "readEligibility"
  >;
  ebayAccountDeletion: EbayAccountDeletionOptions;
  ebayAccountDeletionReceipts: EbayAccountDeletionServices;
  ebayReceiptExpiry: ReturnType<typeof createEbayReceiptExpiryStore>;
  ebayAccountDeletionConsumer: EbayAccountDeletionConsumer;
  closeAccountConnections: (accountId: string, closedAt: Date) => Promise<void>;
  credentials: ChannelCredentialServices;
  connections: ChannelConnectionServices;
  connectionAuthority: VersionedConnectionAuthority;
  storageLocationAuthority: ChannelStorageLocationAuthorityResolver;
  connectionHealth: ConnectionHealthServices;
  connectionAttention: ConnectionAttentionServices;
  listingComposition: ChannelListingCompositionServices;
  outboundSync: OutboundSyncServices;
  reconciliation: ChannelReconciliationServices;
  tcgplayerCsv: TcgplayerCsvServices;
  tcgplayerOrders: TcgplayerOrderServices;
  saleEarnings: SaleEarningsServices;
  liveExportSnapshots: TcgplayerLiveExportSnapshotServices & LiveExportListingLinkServices;
  fulfillmentObservations: FulfillmentObservationServices;
  manualSync: ManualSyncServices;
  connectorFeed: ConnectorFeedServices &
    ConnectorTransportServices &
    ConnectorLivenessServices &
    Readonly<{ readStagedImportDispatchPolicy: ReturnType<typeof createStagedImportDispatchPolicyReader> }>;
  /** The runtime the Policy Console writes Channels' policies through. */
  policies: PolicyRuntime;
  projectors: readonly ProjectionHandlerSet[];
  db: PgTransactionalPool;
}>;

export function readChannelConnectionAuthority(services: unknown): ChannelsServices["connectionAuthority"] | undefined {
  if (!isObject(services) || !("connectionAuthority" in services)) return undefined;
  const authority = services.connectionAuthority;
  return isConnectionAuthority(authority) ? authority : undefined;
}

function isConnectionAuthority(value: unknown): value is ChannelsServices["connectionAuthority"] {
  return (
    isObject(value) &&
    typeof Reflect.get(value, "capture") === "function" &&
    typeof Reflect.get(value, "registerConsumer") === "function"
  );
}

export const channelsServicesMembers = defineChannelsServicesMembers([
  "ebayConnection",
  "ebaySellerSetup",
  "ebayOrders",
  "ebayPublication",
  "ebayNewListings",
  "ebayListingLabels",
  "ebayListingStock",
  "ebayListingPhotos",
  "ebayCardOrigins",
  "ebayOutsideChanges",
  "channelListingRecheck",
  "providerRegistry",
  "ebaySellerSetupReconciliation",
  "ebayAccountDeletion",
  "ebayAccountDeletionReceipts",
  "ebayReceiptExpiry",
  "ebayAccountDeletionConsumer",
  "closeAccountConnections",
  "credentials",
  "connections",
  "connectionAuthority",
  "storageLocationAuthority",
  "connectionHealth",
  "connectionAttention",
  "listingComposition",
  "outboundSync",
  "reconciliation",
  "tcgplayerCsv",
  "tcgplayerOrders",
  "saleEarnings",
  "liveExportSnapshots",
  "fulfillmentObservations",
  "manualSync",
  "connectorFeed",
  "policies",
  "projectors",
  "db",
] as const);

export function isChannelsServices(value: unknown): value is ChannelsServices {
  if (!isObject(value) || !channelsServicesMembers.every((member) => Object.hasOwn(value, member))) return false;

  const connections = Reflect.get(value, "connections");
  const connectionAuthority = Reflect.get(value, "connectionAuthority");
  const storageLocationAuthority = Reflect.get(value, "storageLocationAuthority");
  const credentials = Reflect.get(value, "credentials");
  const ebayAccountDeletionReceipts = Reflect.get(value, "ebayAccountDeletionReceipts");
  const ebayReceiptExpiry = Reflect.get(value, "ebayReceiptExpiry");
  const ebaySellerSetupReconciliation = Reflect.get(value, "ebaySellerSetupReconciliation");
  const connectionHealth = Reflect.get(value, "connectionHealth");
  const connectionAttention = Reflect.get(value, "connectionAttention");
  const listingComposition = Reflect.get(value, "listingComposition");
  const outboundSync = Reflect.get(value, "outboundSync");
  const reconciliation = Reflect.get(value, "reconciliation");
  const tcgplayerCsv = Reflect.get(value, "tcgplayerCsv");
  const liveExportSnapshots = Reflect.get(value, "liveExportSnapshots");
  const manualSync = Reflect.get(value, "manualSync");
  const connectorFeed = Reflect.get(value, "connectorFeed");
  const projectors = Reflect.get(value, "projectors");
  const db = Reflect.get(value, "db");

  return (
    isObject(Reflect.get(value, "ebayConnection")) &&
    typeof Reflect.get(Reflect.get(value, "ebayConnection"), "callback") === "function" &&
    isObject(Reflect.get(value, "ebaySellerSetup")) &&
    typeof Reflect.get(Reflect.get(value, "ebaySellerSetup"), "load") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebaySellerSetup"), "select") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebaySellerSetup"), "listingMatches") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebaySellerSetup"), "processListingCheck") === "function" &&
    isObject(Reflect.get(value, "ebayOrders")) &&
    typeof Reflect.get(Reflect.get(value, "ebayOrders"), "readDueOrders") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebayOrders"), "sendDueShipments") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebayOrders"), "shippingAddresses") === "function" &&
    isObject(Reflect.get(value, "ebayPublication")) &&
    typeof Reflect.get(Reflect.get(value, "ebayPublication"), "resumeListings") === "function" &&
    isObject(Reflect.get(value, "ebayNewListings")) &&
    typeof Reflect.get(Reflect.get(value, "ebayNewListings"), "newListings") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebayNewListings"), "processNewListings") === "function" &&
    isObject(Reflect.get(value, "ebayListingLabels")) &&
    typeof Reflect.get(Reflect.get(value, "ebayListingLabels"), "listingLabels") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebayListingLabels"), "processListingLabels") === "function" &&
    isObject(Reflect.get(value, "ebayListingStock")) &&
    typeof Reflect.get(Reflect.get(value, "ebayListingStock"), "listingStock") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebayListingStock"), "processStockLists") === "function" &&
    isObject(Reflect.get(value, "ebayListingPhotos")) &&
    typeof Reflect.get(Reflect.get(value, "ebayListingPhotos"), "listingPhotos") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebayListingPhotos"), "processListingPhotos") === "function" &&
    isObject(Reflect.get(value, "ebayCardOrigins")) &&
    typeof Reflect.get(Reflect.get(value, "ebayCardOrigins"), "missingCards") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebayCardOrigins"), "processCardOrigins") === "function" &&
    isObject(Reflect.get(value, "ebayOutsideChanges")) &&
    typeof Reflect.get(Reflect.get(value, "ebayOutsideChanges"), "compareListings") === "function" &&
    isObject(Reflect.get(value, "channelListingRecheck")) &&
    typeof Reflect.get(Reflect.get(value, "channelListingRecheck"), "recheckNext") === "function" &&
    isObject(Reflect.get(value, "providerRegistry")) &&
    typeof Reflect.get(Reflect.get(value, "providerRegistry"), "get") === "function" &&
    isObject(ebaySellerSetupReconciliation) &&
    typeof Reflect.get(ebaySellerSetupReconciliation, "sweep") === "function" &&
    typeof Reflect.get(ebaySellerSetupReconciliation, "readEligibility") === "function" &&
    isObject(Reflect.get(value, "ebayAccountDeletion")) &&
    isObject(ebayAccountDeletionReceipts) &&
    typeof Reflect.get(ebayAccountDeletionReceipts, "recordEbayAccountDeletionReceipt") === "function" &&
    typeof Reflect.get(ebayAccountDeletionReceipts, "lookup") === "function" &&
    typeof Reflect.get(ebayAccountDeletionReceipts, "countSubjectData") === "function" &&
    isObject(ebayReceiptExpiry) &&
    typeof Reflect.get(ebayReceiptExpiry, "cutoff") === "function" &&
    typeof Reflect.get(ebayReceiptExpiry, "batch") === "function" &&
    typeof Reflect.get(value, "closeAccountConnections") === "function" &&
    isObject(Reflect.get(value, "ebayAccountDeletionConsumer")) &&
    typeof Reflect.get(Reflect.get(value, "ebayAccountDeletionConsumer"), "consume") === "function" &&
    typeof Reflect.get(Reflect.get(value, "ebayAccountDeletionConsumer"), "batch") === "function" &&
    isObject(credentials) &&
    typeof Reflect.get(credentials, "resolve") === "function" &&
    typeof Reflect.get(credentials, "create") === "function" &&
    typeof Reflect.get(credentials, "replace") === "function" &&
    typeof Reflect.get(credentials, "rewrap") === "function" &&
    isObject(connections) &&
    typeof Reflect.get(connections, "getConnection") === "function" &&
    isConnectionAuthority(connectionAuthority) &&
    isObject(storageLocationAuthority) &&
    typeof Reflect.get(storageLocationAuthority, "resolve") === "function" &&
    isObject(connectionHealth) &&
    typeof Reflect.get(connectionHealth, "submitObservation") === "function" &&
    typeof Reflect.get(connectionHealth, "readConnectionHealth") === "function" &&
    typeof Reflect.get(connectionHealth, "listOpenReasonGenerations") === "function" &&
    typeof Reflect.get(connectionHealth, "sweepConnectorLiveness") === "function" &&
    isObject(connectionAttention) &&
    typeof Reflect.get(connectionAttention, "listOpenAttention") === "function" &&
    typeof Reflect.get(connectionAttention, "resolveAttention") === "function" &&
    isObject(listingComposition) &&
    isObject(outboundSync) &&
    typeof Reflect.get(outboundSync, "recoverExpiredClaimedOperations") === "function" &&
    typeof Reflect.get(outboundSync, "processNextInlineOperation") === "function" &&
    typeof Reflect.get(outboundSync, "scheduleDueOrderPulls") === "function" &&
    typeof Reflect.get(outboundSync, "scheduleDueLiveExports") === "function" &&
    typeof Reflect.get(outboundSync, "resumeUnconfirmedListings") === "function" &&
    isObject(reconciliation) &&
    typeof Reflect.get(reconciliation, "reconcileDueConnections") === "function" &&
    typeof Reflect.get(reconciliation, "readChannelDriftDetail") === "function" &&
    typeof Reflect.get(reconciliation, "readChannelDriftDecision") === "function" &&
    typeof Reflect.get(reconciliation, "acceptChannelDrift") === "function" &&
    typeof Reflect.get(reconciliation, "repushChannelListing") === "function" &&
    typeof Reflect.get(reconciliation, "readListingDifferences") === "function" &&
    typeof Reflect.get(reconciliation, "settleListingDifferences") === "function" &&
    typeof Reflect.get(reconciliation, "deliverHealthObservations") === "function" &&
    isObject(tcgplayerCsv) &&
    isObject(Reflect.get(value, "tcgplayerOrders")) &&
    isObject(Reflect.get(value, "saleEarnings")) &&
    typeof Reflect.get(Reflect.get(value, "saleEarnings"), "read") === "function" &&
    typeof Reflect.get(Reflect.get(value, "saleEarnings"), "saveStampCost") === "function" &&
    isObject(liveExportSnapshots) &&
    typeof Reflect.get(liveExportSnapshots, "consumeConnection") === "function" &&
    typeof Reflect.get(liveExportSnapshots, "consumeDueConnections") === "function" &&
    typeof Reflect.get(liveExportSnapshots, "linkDueListings") === "function" &&
    isObject(Reflect.get(value, "fulfillmentObservations")) &&
    typeof Reflect.get(Reflect.get(value, "fulfillmentObservations"), "shippingAddresses") === "function" &&
    isObject(manualSync) &&
    typeof Reflect.get(manualSync, "resumeEndedRuns") === "function" &&
    isObject(connectorFeed) &&
    typeof Reflect.get(connectorFeed, "readConnectorLivenessAuthority") === "function" &&
    typeof Reflect.get(connectorFeed, "readConnectorLivenessAuthorityInTransaction") === "function" &&
    typeof Reflect.get(connectorFeed, "listConnectorLivenessCandidates") === "function" &&
    typeof Reflect.get(connectorFeed, "readAuthority") === "function" &&
    typeof Reflect.get(connectorFeed, "withAuthority") === "function" &&
    typeof Reflect.get(connectorFeed, "withGrantAuthority") === "function" &&
    typeof Reflect.get(connectorFeed, "readStagedImportDispatchPolicy") === "function" &&
    typeof Reflect.get(connectorFeed, "verifyCredential") === "function" &&
    typeof Reflect.get(connectorFeed, "claim") === "function" &&
    typeof Reflect.get(connectorFeed, "report") === "function" &&
    typeof Reflect.get(connectorFeed, "ingest") === "function" &&
    typeof Reflect.get(connectorFeed, "readAdmittedConnectorInboundEvents") === "function" &&
    readPolicyConsoleWritePort(value) !== undefined &&
    Array.isArray(projectors) &&
    isObject(db)
  );
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function defineChannelsServicesMembers<const Members extends readonly (keyof ChannelsServices)[]>(
  members: Members & (Exclude<keyof ChannelsServices, Members[number]> extends never ? unknown : never),
): Members {
  return members;
}
