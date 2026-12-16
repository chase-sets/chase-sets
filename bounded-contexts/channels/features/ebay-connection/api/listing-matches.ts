import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PostgresEventStore, PgQueryable } from "@chase-sets/event-core-postgres";
import { channelListingEventCodec } from "../../listing-composition/domain/codecs";
import type { ChannelStockAllocationBufferPolicyValue } from "../../listing-composition/domain/allocation";
import { matchEbayListings, parseMatchCommand, type Assignment } from "../domain/listing-matches";
import { EbaySetupError } from "../domain/setup-material";
import { lockEbayConnectionBinding } from "../read-model/binding";
import { matchingStock, linkVersion, readScanHead } from "../read-model/listing-matches";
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
  resolveBuffer?: (db: PgQueryable) => Promise<ChannelStockAllocationBufferPolicyValue>;
}) {
  return async (target: SetupTarget, command?: { value: unknown; context: EventStoreContext }) => {
    const action = command ? parseMatchCommand(command.value) : null;
    if (command && command.context.audit.forAccountId !== target.accountId)
      throw new EbaySetupError("invalid-selection");
    const prepare = async (db: PgQueryable, rowId: string, generation: number) => {
      const binding = await lockEbayConnectionBinding(db, target.connectionId);
      if (
        !binding ||
        binding.current_connection_id !== target.connectionId ||
        binding.account_id !== target.accountId ||
        binding.environment !== "sandbox" ||
        binding.credential_reference !== rowId ||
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
        generation,
        setupGeneration: current.selected,
        writable: binding.capabilities.includes("inventoryPublication"),
      };
      const streamId = "channels.ebay-listing-scan-" + binding.binding_id;
      const head = await readScanHead(db, streamId, target.accountId);
      const fence = JSON.stringify([scope, rowId, current.version, head?.stream_version]);
      return { scope, setup, streamId, head, fence };
    };
    const before = await deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope, material) => {
      const state = await prepare(db, envelope.rowId, envelope.tokenGeneration);
      return { ...state, token: material.accessToken };
    });
    // A page load never starts discovery. Return only the committed summary,
    // not raw provider data or a stale form authorizing a previous observation.
    if (!command || !action) {
      const prior = before.head?.payload;
      const current =
        prior?.connectionId === target.connectionId && prior.setupGeneration === before.scope.setupGeneration;
      return {
        summary: true,
        linked: current ? prior.assigned.length : 0,
        needsAccess: !before.scope.writable,
        held:
          !current ||
          prior.unidentified ||
          prior.heldItems.length > 0 ||
          prior.heldProducts.length > 0 ||
          prior.assigned.some((link) => !link.managed),
      };
    }
    if (!before.scope.writable && action.intent !== "scan") throw new EbaySetupError("read-only");
    let offers;
    try {
      offers = await discoverEbayOffers(deps.read ?? readEbaySetupJson, before.token, AbortSignal.timeout(60000));
    } catch {
      throw new EbaySetupError("incomplete");
    }
    return deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope) => {
      const { scope, setup, streamId, head, fence } = await prepare(db, envelope.rowId, envelope.tokenGeneration);
      if (fence !== before.fence) throw new EbaySetupError("generation-conflict");
      const stock = await matchingStock(db, target.accountId, setup, offers, await deps.resolveBuffer?.(db));
      const { approved, ended, screen, scan } = matchEbayListings(scope, offers, stock, head?.payload ?? null, action);
      if (!scope.writable) return screen;
      const record = async (data: Omit<Assignment, "managed">, ending: boolean) => {
        const id = "channels.channel-listing-" + data.channelListingId;
        await deps.eventStore.appendToStreamInTransaction(db, {
          streamId: id,
          expectedVersion: await linkVersion(db, id, ending),
          context: command.context,
          wakeSourceContextName: "channels",
          events: [
            channelListingEventCodec.encode({
              type: ending ? "channels.channel-listing.existing-ended" : "channels.channel-listing.existing-managed",
              data,
            }),
          ],
        });
      };
      for (const { managed: _, ...link } of ended) await record(link, true);
      for (const link of approved) await record(link, false);
      if (head?.payload.proof !== scan.proof)
        await deps.eventStore.appendToStreamInTransaction(db, {
          streamId,
          expectedVersion: head ? Number(head.stream_version) : "no_stream",
          context: command.context,
          wakeSourceContextName: "channels",
          events: [{ eventType: "channels.ebay-listing-scan.completed", payload: scan }],
        });
      return screen;
    });
  };
}
