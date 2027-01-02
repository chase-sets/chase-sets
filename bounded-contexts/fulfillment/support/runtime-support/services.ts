import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { NotificationOutbox } from "@chase-sets/outbound-messaging";
import { createPostgresNotificationOutbox } from "@chase-sets/notification-outbox";
import type { PostageLabelProvider, PostageProviderWebhookGateway } from "@chase-sets/postage-labels";
import { createFulfillmentShipmentRuntime } from "../../features/shipments/api/runtime";
import { createFulfillmentReturnShipmentRuntime } from "../../features/return-shipments/api/runtime";
import { createUnidentifiedPackageEventStore } from "../../features/return-shipments/api/unidentified-package-event-store";
import type { ReturnFacilityDirectory } from "../../features/return-shipments/domain/facility-directory";
import type {
  ReturnIntakeEvidenceCanonicalizer,
  ReturnIntakeEvidenceSecurityScanner,
  ReturnIntakeEvidenceStorage,
} from "../../features/return-shipments/api/evidence";
import type { OperatorAuthority } from "@chase-sets/auth-context";
import { createSellerShippingSetupServices } from "../../features/seller-checkout-readiness/api/runtime";
import { createChannelFulfillmentRuntime } from "../../features/channel-fulfillment/api/runtime";
import type { ChannelPackagePlanPorts } from "../../features/channel-fulfillment/api/package-plan-ports";
import type { ChannelPickPorts } from "../../features/channel-fulfillment/api/pick-contract";
import type { ChannelAddressPort, ChannelLabelFunding } from "../../features/channel-fulfillment/api/postage-contract";

export type FulfillmentServices = Readonly<{
  channelFulfillment: ReturnType<typeof createChannelFulfillmentRuntime>;
  shipments: ReturnType<typeof createFulfillmentShipmentRuntime>;
  returnShipments: ReturnType<typeof createFulfillmentReturnShipmentRuntime>;
  sellerShippingSetup: ReturnType<typeof createSellerShippingSetupServices>;
  projectors: readonly ProjectionHandlerSet[];
  pool: PgTransactionalPool;
  db: PgQueryable;
}>;

type ShipmentGroupAdmissionAuthority = FulfillmentServices["shipments"]["shipmentGroupAdmissionAuthority"];

export function createFulfillmentShipmentGroupAdmissionAuthority(
  getFulfillmentServices: () => unknown,
): ShipmentGroupAdmissionAuthority {
  const admissionAuthority = () => {
    const services = getFulfillmentServices() as FulfillmentServices | undefined;
    if (!services) throw new Error("Shipment Group admission authority is unavailable.");
    return services.shipments.shipmentGroupAdmissionAuthority;
  };

  return {
    reserve: (input, context) => admissionAuthority().reserve(input, context),
    commit: (input, context) => admissionAuthority().commit(input, context),
    abort: (input, context) => admissionAuthority().abort(input, context),
  };
}

export type FulfillmentHostPorts = Partial<ChannelPackagePlanPorts & ChannelPickPorts & ChannelAddressPort> &
  Readonly<{
    operatorAuthority?: OperatorAuthority;
    postageLabelProvider?: PostageLabelProvider;
    channelLabelFunding?: ChannelLabelFunding;
    postageWebhookGateway?: PostageProviderWebhookGateway;
    notificationOutbox?: NotificationOutbox;
    returnFacilityDirectory?: ReturnFacilityDirectory;
    returnIntakeEvidenceStorage?: ReturnIntakeEvidenceStorage;
    returnIntakeEvidenceCanonicalizer?: ReturnIntakeEvidenceCanonicalizer;
    returnIntakeEvidenceSecurityScanner?: ReturnIntakeEvidenceSecurityScanner;
  }>;

export function createFulfillmentServices(
  pool: PgTransactionalPool,
  ports?: FulfillmentHostPorts,
): FulfillmentServices {
  const eventStore = createPostgresEventStore({
    pool,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "fulfillment" }),
  });
  const checkpointStore = createPostgresProjectionStore({ db: pool });
  const db = pool as PgQueryable;
  const channelFulfillment = createChannelFulfillmentRuntime(pool, eventStore, ports);
  const notificationOutbox = ports?.notificationOutbox ?? createPostgresNotificationOutbox({ db });
  const returnShipments = createFulfillmentReturnShipmentRuntime({
    eventStore,
    unidentifiedPackageEventStore: createUnidentifiedPackageEventStore(pool, eventStore),
    db,
    postageLabelProvider: ports?.postageLabelProvider,
    facilityDirectory: ports?.returnFacilityDirectory,
    evidenceStorage: ports?.returnIntakeEvidenceStorage,
    evidenceCanonicalizer: ports?.returnIntakeEvidenceCanonicalizer,
    evidenceSecurityScanner: ports?.returnIntakeEvidenceSecurityScanner,
  });
  const shipments = createFulfillmentShipmentRuntime({
    eventStore,
    checkpointStore,
    db,
    postageLabelProvider: ports?.postageLabelProvider,
    postageWebhookGateway: ports?.postageWebhookGateway,
    notificationOutbox,
    returnTrackingFallback: async (event, context) => {
      const result = await returnShipments.processTrackingEvent(event, context);
      return { returnShipmentId: result.returnShipmentId, processingResult: result.processingResult };
    },
  });

  return {
    channelFulfillment,
    shipments,
    returnShipments,
    sellerShippingSetup: createSellerShippingSetupServices({
      pool,
      eventStore,
      operatorAuthority: ports?.operatorAuthority,
    }),
    projectors: [...shipments.projectors, ...returnShipments.projectors, channelFulfillment.projector],
    pool,
    db,
  };
}
