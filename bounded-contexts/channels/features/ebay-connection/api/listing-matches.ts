import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  withPgTransaction,
  type PostgresEventStore,
  type PgTransactionalPool,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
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
import { claimCheck, finishCheck, interruptCheck, listingCheck, saveProgress } from "../read-model/listing-checks";
import { discoverEbayOffers } from "./listing-discovery";
import { readEbaySetupJson, type SetupRead } from "./setup-listing";

export function createEbayListingMatches(deps: {
  db: PgTransactionalPool;
  eventStore: PostgresEventStore;
  ebayConnection: Pick<EbayConnectionServices, "withSellerSetupCredential">;
  read?: SetupRead;
  resolveBuffer?: (db: PgQueryable) => Promise<ChannelStockAllocationBufferPolicyValue>;
}) {
  const prepare = async (target: SetupTarget, db: PgQueryable, rowId: string, generation: number) => {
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
    const versionFence = (version?: string) => JSON.stringify([scope, rowId, current.version, version]);
    return { scope, setup, streamId, head, fence: versionFence(head?.stream_version), versionFence };
  };
  async function listingMatches(target: SetupTarget, command?: { value: unknown; context: EventStoreContext }) {
    const action = command ? parseMatchCommand(command.value) : null;
    if (command && command.context.audit.forAccountId !== target.accountId)
      throw new EbaySetupError("invalid-selection");
    return deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope) => {
      const before = await prepare(target, db, envelope.rowId, envelope.tokenGeneration);
      if (action && !before.scope.writable && action.intent !== "scan") throw new EbaySetupError("read-only");
      if (action && action.intent !== "scan" && action.proof !== before.head?.payload.proof)
        throw new EbaySetupError("generation-conflict");
      const receipt = await listingCheck(
        db,
        target,
        before.scope.bindingId,
        before.fence,
        command && action
          ? { action, context: { tenantId: command.context.tenantId, audit: command.context.audit } }
          : undefined,
      );
      if (receipt) return receipt;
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
    });
  }

  async function processListingCheck() {
    const job = await claimCheck(deps.db);
    if (!job) return 0;
    const target = { connectionId: job.connectionId, accountId: job.accountId };
    const { action, context } = job.request;
    // A publication may have been composed while the connection was held.
    // Even when the scan head is unchanged, wake the connection after commit.
    const reconcile = (db: PgQueryable) =>
      deps.eventStore.appendToStreamInTransaction(db, {
        streamId: "channels.ebay-listing-check-" + job.lease,
        expectedVersion: "no_stream",
        context,
        wakeSourceContextName: "channels",
        events: [{ eventType: "channels.ebay-listing-check.finished", payload: { connectionId: target.connectionId } }],
      });
    try {
      if (job.restarts >= 3) throw new EbaySetupError("inventory-changing");
      if (job.remainingMs <= 0) throw new EbaySetupError("check-timeout");
      if (job.attempts > 3) throw new EbaySetupError("incomplete");
      const before = await deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope, material) => {
        const state = await prepare(target, db, envelope.rowId, envelope.tokenGeneration);
        if (
          state.fence !== job.fence ||
          state.scope.bindingId !== job.bindingId ||
          context.audit.forAccountId !== target.accountId
        )
          throw new EbaySetupError("generation-conflict");
        return { ...state, token: material.accessToken };
      });
      const skus: Record<string, string> = {};
      const offers = await discoverEbayOffers(
        deps.read ?? readEbaySetupJson,
        before.token,
        AbortSignal.timeout(Math.min(60000, job.remainingMs)),
        {
          resume: job.checkpoint ? JSON.parse(job.checkpoint) : undefined,
          save: (checkpoint) => saveProgress(deps.db, job, checkpoint),
          prior: before.head?.payload.assigned ?? [],
          previousSkus: job.skus,
          skus,
        },
      );
      await deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope) => {
        const { scope, setup, streamId, head, fence, versionFence } = await prepare(
          target,
          db,
          envelope.rowId,
          envelope.tokenGeneration,
        );
        if (fence !== job.fence) throw new EbaySetupError("generation-conflict");
        const stock = await matchingStock(db, target.accountId, setup, offers, await deps.resolveBuffer?.(db));
        const { approved, ended, screen, scan } = matchEbayListings(
          scope,
          offers,
          stock,
          head?.payload ?? null,
          action,
        );
        if (!scope.writable) {
          await finishCheck(db, job, fence, screen, null);
          await reconcile(db);
          return;
        }
        const record = async (data: Omit<Assignment, "managed">, ending: boolean) => {
          const id = "channels.channel-listing-" + data.channelListingId;
          await deps.eventStore.appendToStreamInTransaction(db, {
            streamId: id,
            expectedVersion: await linkVersion(db, id, ending),
            context,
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
        const changed = head?.payload.proof !== scan.proof;
        if (changed)
          await deps.eventStore.appendToStreamInTransaction(db, {
            streamId,
            expectedVersion: head ? Number(head.stream_version) : "no_stream",
            context,
            wakeSourceContextName: "channels",
            events: [{ eventType: "channels.ebay-listing-scan.completed", payload: scan }],
          });
        const savedSkus = Object.fromEntries(
          scan.assigned.map((link) => [link.variation, skus[link.variation] ?? job.skus[link.variation]]),
        );
        await finishCheck(
          db,
          job,
          changed ? versionFence(String(Number(head?.stream_version ?? 0) + 1)) : fence,
          screen,
          savedSkus,
        );
        if (!changed) await reconcile(db);
      });
    } catch (error) {
      await withPgTransaction(deps.db, async (db) => {
        const finished = await interruptCheck(db, job, error instanceof EbaySetupError ? error.code : "incomplete");
        if (finished) await reconcile(db);
      });
    }
    return 1;
  }
  return { listingMatches, processListingCheck };
}
