import { afterEach, describe, expect, it, vi } from "vitest";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { ProviderAdapterError } from "@chase-sets/http/provider-errors";
import type { ProviderPayoutReadiness } from "@chase-sets/money-movement";
import { createPayoutReadinessRuntime } from "./runtime";

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
};
const seller = "acc_seller" as never;
const first = "ba_1:bank_account:US:usd:4242";
const second = "ba_2:bank_account:US:usd:6789";

afterEach(() => vi.useRealTimers());

/**
 * One seller whose events are the only record, because the page never catches up. `start` is a refresh by the seller
 * and `sees` a provider update; each shows this payout destination, or fails where the provider can't say.
 */
function setup() {
  const events: Record<string, unknown>[] = [];
  const notices: unknown[] = [];
  let destination: string | null | "unreadable" = null;
  const readiness = (): ProviderPayoutReadiness => {
    if (destination === "unreadable") throw new ProviderAdapterError("provider_unavailable", "No answer.");
    return {
      providerReference: "acct_1",
      ownerAccountId: "acc_seller",
      contactEmail: "seller@example.test",
      onboardingStatus: "complete",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "active",
      payoutDestinationStatus: "ready",
      payoutDestinationFingerprint: destination,
      payoutAccountDashboard: "none",
      lossesCollector: "application",
      feesCollector: "application",
      requirementsCollector: "application",
      blockingRequirements: [],
      advisoryRequirements: [],
      disabledReason: null,
      requirementsDeadline: null,
    };
  };
  const append = async (input: { streamId: string; events: { eventType: string; payload: unknown }[] }) => {
    const stored = input.events.map((event, index) => ({
      eventId: `evt_${events.length + index + 1}`,
      streamId: input.streamId,
      streamVersion: events.length + index + 1,
      globalPosition: String(events.length + index + 1),
      tenantId: "tnt_test",
      eventType: event.eventType,
      payload: event.payload,
      metadata: {},
      occurredAt: "2026-05-01T00:00:00.000Z",
      recordedAt: "2026-05-01T00:00:00.000Z",
      performedByUserId: "usr_test",
      forAccountId: "acc_seller",
    }));
    events.push(...stored);
    return stored;
  };
  const services = createPayoutReadinessRuntime({
    commit: async (input, notice) => {
      const stored = await append(input as never);
      if (notice) notices.push(notice);
      return stored as never;
    },
    eventStore: {
      readStream: async () => [...events],
      readAll: async () => [...events],
    } as never,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    db: { query: async () => ({ rows: [] }) } as never,
    moneyMovementGateway: {
      providerName: "stripe",
      ensurePayoutAccount: async () => readiness(),
      refreshPayoutReadiness: async () => readiness(),
    } as never,
  });
  const recorded = () => {
    const payload = events.at(-1)?.payload as Record<string, unknown>;
    return { destination: payload.payoutDestinationFingerprint, changedAt: payload.payoutDestinationChangedAt };
  };
  return {
    notices,
    recorded,
    async start(stored: string | null, seenAt?: string) {
      destination = stored;
      if (seenAt) vi.useFakeTimers({ now: new Date(seenAt), toFake: ["Date"] });
      await services.refreshProviderReadiness({ accountId: seller }, context);
      return recorded();
    },
    async sees(next: string | null, seenAt: string) {
      destination = next;
      vi.useFakeTimers({ now: new Date(seenAt), toFake: ["Date"] });
      await services.recordProviderReadinessFromWebhook(
        { providerReference: "acct_1", ownerAccountId: "acc_seller" },
        context,
      );
      return recorded();
    },
  };
}

describe("a seller's payout destination", () => {
  it("starts no wait for the first destination", async () => {
    const { start, sees, notices } = setup();
    expect(await start(null)).toEqual({ destination: null, changedAt: null });
    expect(await sees(`${first}:new`, "2026-05-02T00:00:00.000Z")).toEqual({
      destination: `${first}:new`,
      changedAt: null,
    });
    expect(notices).toEqual([]);
  });

  it.each(["unknown", "new", "validated", "verified", "verification_failed", "errored"])(
    "starts no wait and tells nobody when the provider moves the recorded status on from %s",
    async (status) => {
      const { start, sees, notices } = setup();
      await start(`${first}:${status}`);
      // The recorded form stays complete, so a release that compares all of it finds the same text.
      expect(await sees(`${first}:tokenized_account_number_deactivated`, "2026-05-02T00:00:00.000Z")).toEqual({
        destination: `${first}:tokenized_account_number_deactivated`,
        changedAt: null,
      });
      expect(notices).toEqual([]);
    },
  );

  it("starts the wait for another destination and again for the change back, but not for a status in between", async () => {
    const { start, sees, notices } = setup();
    await start(`${first}:new`);
    const changed = "2026-05-02T00:00:00.000Z";
    const changedBack = "2026-05-04T00:00:00.000Z";

    expect((await sees(`${second}:new`, changed)).changedAt).toBe(changed);
    expect(notices).toHaveLength(1);
    expect((await sees(`${second}:verified`, "2026-05-03T00:00:00.000Z")).changedAt).toBe(changed);
    expect(notices).toHaveLength(1);
    expect((await sees(`${first}:new`, changedBack)).changedAt).toBe(changedBack);
    expect(notices).toHaveLength(2);
  });

  it("starts the wait when the recorded destination has a form it doesn't know", async () => {
    const { start, sees, notices } = setup();
    await start("ba_1");
    const changed = "2026-05-02T00:00:00.000Z";
    expect(await sees(`${first}:new`, changed)).toEqual({ destination: `${first}:new`, changedAt: changed });
    expect(notices).toHaveLength(1);
  });

  it("counts one change, with one notice, when the seller's refresh sees it before the provider's report", async () => {
    const { start, sees, notices } = setup();
    await start(`${first}:new`);
    const changed = "2026-05-02T00:00:00.000Z";
    expect((await start(`${second}:new`, changed)).changedAt).toBe(changed);
    expect((await sees(`${second}:new`, "2026-05-02T00:05:00.000Z")).changedAt).toBe(changed);
    expect(notices).toHaveLength(1);
  });

  it("records nothing while the provider can't say, and compares with the last known one when it can", async () => {
    const { start, sees, notices, recorded } = setup();
    await start(`${first}:new`);
    const before = recorded();

    await expect(sees("unreadable", "2026-05-02T00:00:00.000Z")).rejects.toThrow();
    await expect(start("unreadable")).rejects.toThrow();
    expect(recorded()).toEqual(before);
    expect(notices).toEqual([]);

    const seen = "2026-05-03T00:00:00.000Z";
    expect(await sees(`${second}:new`, seen)).toEqual({ destination: `${second}:new`, changedAt: seen });
    expect(notices).toHaveLength(1);
  });
});
