import type { readAuthSessionAuthority } from "@chase-sets/auth/server";
import type { readIdentityListingActivationAuthority } from "@chase-sets/identity/server";
import type { readChannelConnectionAuthority } from "@chase-sets/channels/server";
import { createInventoryStockAuthorityForPool } from "@chase-sets/inventory/server";
import {
  createMarketplaceListingConsumer,
  ListingTargetCommandError,
  type ListingTargetAuthority,
  type ListingAuthorizationEvidence,
} from "@chase-sets/marketplace/server";
import {
  createPostgresOwnerStreamReservationStore,
  findRequestTerminalInTransaction,
  openRequestTerminalInTransaction,
  releaseSettledReservations,
  withConfigurationEpochTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import {
  reservationIdentity,
  sameRequestTerminalBinding,
  type RequestTerminalBinding,
  type ReserveOwnerStreamInput,
} from "@chase-sets/event-core/owner-stream-reservation";
import { ListingRequestConflictError } from "@chase-sets/marketplace/server";
import type { readListingPricingAuthority } from "@chase-sets/pricing/server";

const activationPurpose = "listing-channel-activation";

export function createPlatformListingTargetAuthority(
  input: Readonly<{
    marketplace: PgTransactionalPool;
    inventory: PgTransactionalPool;
    auth: () => ReturnType<typeof readAuthSessionAuthority>;
    identity: () => ReturnType<typeof readIdentityListingActivationAuthority>;
    channels: () => ReturnType<typeof readChannelConnectionAuthority>;
    pricing?: () => ReturnType<typeof readListingPricingAuthority>;
  }>,
) {
  const consumer = createMarketplaceListingConsumer(input.marketplace);
  const stock = createInventoryStockAuthorityForPool(input.inventory, input.marketplace);
  const terminals = createPostgresOwnerStreamReservationStore({
    ownerPool: input.inventory,
    consumerPool: input.marketplace,
    applyInvalidation: async () => {
      throw new Error("Only Inventory writers apply stock changes.");
    },
    applyInboundEvidence: async () => {
      throw new Error("Only Inventory records inbound sales.");
    },
  });
  const authority: ListingTargetAuthority = {
    ...(input.pricing
      ? {
          pricing: {
            async prepare(
              { input: command, principal, listing, createdAt, basePriceRevision, requestId, commandFingerprint },
              context,
            ) {
              const pricing = input.pricing?.();
              if (
                !pricing ||
                !listing.productId ||
                !listing.catalogItemId ||
                !listing.inventoryItemId ||
                !listing.priceAmount ||
                !listing.priceCurrencyCode ||
                listing.status === "withdrawn" ||
                listing.publicationScope !== "channel-only"
              )
                throw new Error("Pricing decision authority is unavailable.");
              return pricing.prepare(
                {
                  requestId,
                  commandFingerprint,
                  consumer: await consumer.initialize(),
                  tenantId: context.tenantId,
                  accountId: command.accountId,
                  principal: {
                    userId: principal.userId,
                    membershipId: principal.membershipId,
                    sessionId: principal.sessionId,
                  },
                  listingId: command.listingId,
                  listingVersion: command.expectedListingVersion,
                  catalogItemId: listing.catalogItemId,
                  productId: listing.productId,
                  target: command.target,
                  decision: command.decision,
                  priceAmount: command.priceAmount,
                  priceCurrencyCode: command.priceCurrencyCode,
                },
                {
                  inventoryItemId: listing.inventoryItemId,
                  priceAmount: listing.priceAmount,
                  priceCurrencyCode: listing.priceCurrencyCode,
                  quantityCap: listing.quantityCap,
                  createdAt,
                  basePriceRevision,
                  grading: listing.gradedCard ? "graded" : "raw",
                  selectedOptions: listing.selectedOptions,
                },
                context,
              );
            },
            async settle({ requestId, commandFingerprint }, abort) {
              await input.pricing?.()?.settle(requestId, commandFingerprint, abort);
            },
          },
        }
      : {}),
    async recoverRequest(request) {
      const identity = await consumer.initialize();
      // Inventory stores both at once. Read in this order, the first is only missing when neither was there yet.
      const item = await terminals.getReservation(`${request.requestId}:item`);
      if (!item) return;
      const values = [await terminals.getReservation(`${request.requestId}:allocation`), item];
      if (values.some((value) => !value || value.commandFingerprint !== request.commandFingerprint))
        throw new ListingRequestConflictError();
      const reservations = values.flatMap((value) =>
        value
          ? [
              {
                reservationId: value.reservationId,
                operationId: value.operationId,
                ownerStreamId: value.ownerStreamId,
                purpose: value.purpose,
                resourceKey: value.resourceKey,
                consumer: value.consumer,
                seal: value.seal,
                target: value.target,
                commandFingerprint: value.commandFingerprint,
              },
            ]
          : [],
      );
      const prior = await withConfigurationEpochTransaction(input.marketplace, (db: PgQueryable) =>
        db.query<{ binding: RequestTerminalBinding; status: string }>(
          "SELECT binding, status FROM event_request_terminals WHERE consumer_store_id = $1 AND request_id = $2",
          [identity.storeId, request.requestId],
        ),
      );
      const binding: RequestTerminalBinding = prior.rows[0]?.binding ?? {
        consumerStoreId: identity.storeId,
        consumerIncarnation: identity.incarnation,
        requestId: request.requestId,
        commandFingerprint: request.commandFingerprint,
        target: reservations[0].target,
        reservations,
        preparationDeadline: new Date(Date.now() + 60000).toISOString(),
      };
      if (
        binding.commandFingerprint !== request.commandFingerprint ||
        reservationIdentity(binding.reservations) !== reservationIdentity(reservations)
      )
        throw new ListingRequestConflictError();
      // Another send of this request may be on its way. This one goes on under the same terminal, which only one of
      // them can commit, and never ends it for the other.
      if (prior.rows[0]?.status === "OPEN") return;
      await terminals.abortRequestTerminal(binding);
      throw new Error(
        "Prior Listing preparation was settled through its original terminal; use a new command identity.",
      );
    },
    async authorizeManage({ accountId, principal }, context) {
      const identity = await consumer.initialize();
      const sessionAuthority = input.auth();
      if (!sessionAuthority) throw new Error("Auth Session authority is unavailable.");
      const sessionInput = { ...principal, tenantId: context.tenantId, consumer: identity };
      await sessionAuthority.registerConsumer(sessionInput);
      const session = await sessionAuthority.capture(sessionInput);
      if (session.kind !== "granted") throw new Error("Session authority is unavailable.");
      const identityAuthority = input.identity();
      if (!identityAuthority) throw new Error("Identity Listing activation authority is unavailable.");
      const identityInput = {
        tenantId: context.tenantId,
        accountId,
        userId: principal.userId,
        membershipId: principal.membershipId,
        consumer: identity,
      };
      await identityAuthority.registerConsumer(identityInput);
      const result = await identityAuthority.capture(identityInput);
      if (result.kind !== "granted") throw new Error("Current listings.manage capability is required.");
      const evidence: ListingAuthorizationEvidence[] = [
        {
          owner: "auth",
          key: `session/${principal.sessionId}`,
          storeIncarnation: session.seal.storeIncarnation,
          sealVersion: session.sessionRevision,
          epoch: session.grant.epoch,
        },
        {
          owner: "auth",
          key: `session-token/${principal.sessionId}`,
          storeIncarnation: session.seal.storeIncarnation,
          sealVersion: Number(session.tokenRevision),
          epoch: session.grant.epoch,
        },
        ...result.grants.map((grant, index) => ({
          owner: "identity",
          key: grant.key,
          storeIncarnation: grant.sourceIncarnation,
          sealVersion: [result.account.seal.version, result.user.seal.version, result.membership.seal.version][index],
          epoch: grant.epoch,
        })),
      ];
      return { grants: [session.grant, ...result.grants], evidence };
    },
    async resolveConnection({ accountId, connectionId }) {
      const identity = await consumer.initialize();
      const source = input.channels();
      if (!source) throw new Error("Connection authority is unavailable.");
      await source.registerConsumer({ connectionId, consumer: identity });
      const result = await source.capture({ accountId, connectionId, consumer: identity });
      if (result.kind !== "granted") {
        if (result.reason === "connection-not-found") throw new ListingTargetCommandError("connection-not-found");
        throw new Error("Connection authority is unavailable.");
      }
      return {
        grants: [result.grant],
        evidence: [
          {
            owner: "channels",
            key: result.grant.key,
            storeIncarnation: result.seal.storeIncarnation,
            sealVersion: result.version,
            epoch: result.grant.epoch,
          },
        ],
        connection: {
          connectionId,
          providerKey: result.providerKey,
          environment: result.environment,
          identityRevision: result.version,
        },
      };
    },
    async prepareAllocation(request, context) {
      const identity = await consumer.initialize();
      const target = {
        listingId: request.listingId,
        accountId: request.accountId,
        inventoryItemId: request.inventoryItemId,
        channelConnectionId: request.connectionId,
        catalogItemId: request.catalogItemId,
        productId: request.productId,
        selectedOptions: request.selectedOptions,
      };
      const captured = await stock.capture(target, context);
      if (captured.allocation.revision !== request.allocationRevision)
        throw new Error("Inventory allocation revision changed.");
      const reservation = {
        reservationId: request.requestId,
        operationId: request.requestId,
        purpose: activationPurpose,
        consumer: { ...identity, requestId: request.requestId },
        target,
        commandFingerprint: request.commandFingerprint,
      };
      const manifest: ReserveOwnerStreamInput[] = [
        {
          ...reservation,
          reservationId: `${request.requestId}:allocation`,
          ownerStreamId: `inventory.channel-stock-allocation-${request.inventoryItemId}`,
          resourceKey: `stock/${request.accountId}/${request.inventoryItemId}`,
          seal: { version: captured.allocation.revision, storeIncarnation: captured.incarnation },
        },
        {
          ...reservation,
          reservationId: `${request.requestId}:item`,
          ownerStreamId: `inventory.item-${request.inventoryItemId}`,
          resourceKey: `stock/${request.accountId}/${request.inventoryItemId}`,
          seal: { version: captured.itemVersion, storeIncarnation: captured.incarnation },
        },
      ];
      // The request takes its terminal before Inventory reserves anything. A reservation whose terminal is bound
      // to something else could never be ended, and would hold up every later change of the item's stock.
      const terminal = await withConfigurationEpochTransaction(input.marketplace, async (db: PgQueryable) => {
        const prior = await findRequestTerminalInTransaction(db, identity.storeId, request.requestId);
        const binding: RequestTerminalBinding = {
          consumerStoreId: identity.storeId,
          consumerIncarnation: identity.incarnation,
          requestId: request.requestId,
          commandFingerprint: request.commandFingerprint,
          target,
          reservations: manifest,
          preparationDeadline: prior?.preparationDeadline ?? new Date(Date.now() + 60000).toISOString(),
        };
        if (prior && (prior.status !== "OPEN" || !sameRequestTerminalBinding(prior, binding)))
          throw new ListingRequestConflictError();
        await openRequestTerminalInTransaction(db, binding);
        return binding;
      });
      // What finished activations of this item reserved ends here: Inventory and Marketplace share no transaction, so
      // the next activation settles it from their terminals. When that fails, Inventory's own bound still holds.
      await releaseSettledReservations(
        { ownerPool: input.inventory, consumerPool: input.marketplace },
        {
          resourceKey: manifest[0]!.resourceKey,
          purpose: activationPurpose,
          consumerStoreId: identity.storeId,
          exceptRequestId: request.requestId,
        },
      ).catch(() => undefined);
      // A failure leaves the terminal open: another send of this request may still commit it. A change of the stock
      // ends it, and so does the item's next activation once its preparation deadline has passed.
      const reservations: readonly ReserveOwnerStreamInput[] = await stock.prepare(captured, reservation, context);
      if (reservationIdentity(reservations) !== reservationIdentity(manifest))
        throw new Error("Inventory preparation differs from the declared manifest.");
      const opened = await terminals.openRequestTerminal(terminal);
      if (opened.status !== "OPEN") throw new Error("Listing request is already terminal.");
      return {
        terminal,
        reservations,
        evidence: reservations.map((value) => ({
          owner: "inventory",
          key: value.ownerStreamId,
          storeIncarnation: value.seal.storeIncarnation,
          sealVersion: value.seal.version,
          promiseId: value.reservationId,
        })),
      };
    },
  };
  return { authority, consumer };
}
