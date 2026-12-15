import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PostgresEventStore } from "@chase-sets/event-core-postgres";
import { channelListingEventCodec } from "../../listing-composition/domain/codecs";
import { matchEbayListings, parseChoices } from "../domain/listing-matches";
import { EbaySetupError } from "../domain/setup-material";
import { lockEbayConnectionBinding } from "../read-model/binding";
import { matchingStock, linkVersion, readCommittedLinks, readScanHead } from "../read-model/listing-matches";
import { lockCurrentSetup } from "../read-model/setup-reconciliation-schedule";
import { readSetupSelection } from "../read-model/setup-selection";
import type { SetupTarget } from "../read-model/setup-reconciliation-connection";
import type { EbayConnectionServices } from "./runtime";
import { discoverEbayOffers } from "./listing-discovery";
import { readEbaySetupJson, type SetupRead } from "./setup-listing";

export function createEbayListingMatches(deps: {
  eventStore: PostgresEventStore;
  ebayConnection: Pick<EbayConnectionServices, "withSellerSetupCredential">;
  read?: SetupRead;
}) {
  return async (target: SetupTarget, command?: { value: unknown; context: EventStoreContext }) => {
    const choices = command ? parseChoices(command.value) : [];
    if (command && command.context.audit.forAccountId !== target.accountId)
      throw new EbaySetupError("invalid-selection");
    return deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope, material) => {
      const binding = await lockEbayConnectionBinding(db, target.connectionId);
      if (
        !binding ||
        binding.current_connection_id !== target.connectionId ||
        binding.account_id !== target.accountId ||
        binding.environment !== "sandbox" ||
        binding.credential_reference !== envelope.rowId ||
        !binding.subject_fingerprint
      )
        throw new EbaySetupError("credential-not-current");
      const current = await lockCurrentSetup(db, target);
      const setup = await readSetupSelection(db, target.accountId, target.connectionId);
      if (
        !current ||
        current.lifecycleEvent === "channels.connection.paused" ||
        !setup ||
        setup.setupGeneration !== current.selected ||
        setup.connectionId !== target.connectionId
      )
        throw new EbaySetupError("invalid-selection");
      const scope = {
        connectionId: target.connectionId,
        bindingId: binding.binding_id,
        generation: envelope.tokenGeneration,
        setupGeneration: current.selected,
        writable: binding.capabilities.includes("inventoryPublication"),
      };
      const offers = await discoverEbayOffers(
        deps.read ?? readEbaySetupJson,
        material.accessToken,
        AbortSignal.timeout(15000),
      );
      const stock = await matchingStock(
        db,
        target.accountId,
        setup,
        offers.flatMap((row) => (row.product ? [row.product] : [])),
      );
      const existing = await readCommittedLinks(db, target.accountId, binding.binding_id);
      const { links, screen, scan } = matchEbayListings(scope, offers, stock, existing, choices, Boolean(command));
      if (command) {
        for (const data of links) {
          const streamId = "channels.channel-listing-" + data.channelListingId;
          await deps.eventStore.appendToStreamInTransaction(db, {
            streamId,
            expectedVersion: await linkVersion(db, streamId),
            context: command.context,
            wakeSourceContextName: "channels",
            events: [channelListingEventCodec.encode({ type: "channels.channel-listing.existing-linked", data })],
          });
        }
        const streamId = "channels.ebay-listing-scan-" + target.connectionId;
        const head = await readScanHead(db, streamId, scan);
        if (!head?.unchanged)
          await deps.eventStore.appendToStreamInTransaction(db, {
            streamId,
            expectedVersion: head ? Number(head.stream_version) : "no_stream",
            context: command.context,
            wakeSourceContextName: "channels",
            events: [{ eventType: "channels.ebay-listing-scan.completed", payload: scan }],
          });
      }
      return screen;
    });
  };
}
