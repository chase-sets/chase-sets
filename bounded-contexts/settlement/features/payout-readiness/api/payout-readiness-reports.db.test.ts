import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ProviderPayoutReadiness } from "@chase-sets/money-movement";
import { createFakeMoneyMovementGateway } from "@chase-sets/money-movement/test-support";
import { ProviderAdapterError } from "@chase-sets/http/provider-errors";
import { module as settlementModule } from "../../../index";
import { createSettlementServices } from "../../../support/runtime-support/services";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const context = {
  tenantId: "tnt_identity" as const,
  audit: { performedByUserId: "usr_seller" as const, forAccountId: "acc_seller" as const },
};
const seller = "acc_seller" as const;
const reference = "acct_seller";

const ready: ProviderPayoutReadiness = {
  providerReference: reference,
  ownerAccountId: seller,
  contactEmail: "seller@example.test",
  onboardingStatus: "complete",
  transferCapabilityStatus: "active",
  payoutCapabilityStatus: "active",
  payoutDestinationStatus: "ready",
  payoutDestinationFingerprint: "ba_first",
  payoutAccountDashboard: "none",
  lossesCollector: "application",
  feesCollector: "application",
  requirementsCollector: "application",
  blockingRequirements: [],
  advisoryRequirements: [],
  disabledReason: null,
  requirementsDeadline: null,
};
const restricted: ProviderPayoutReadiness = {
  ...ready,
  payoutCapabilityStatus: "inactive",
  blockingRequirements: ["individual.verification.document"],
};

/** Holds whoever waits on it until it is opened, and says when somebody does. */
function gate() {
  let open = () => {};
  let arrive = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  return {
    open,
    arrived,
    wait: () => {
      arrive();
      return opened;
    },
  };
}

describeDb("what the provider reports about payout setup, on Postgres", () => {
  let pools: Readonly<Record<"settlement", PgTransactionalPool>> | undefined;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["settlement"], "payout_readiness_reports");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.settlement;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ settlement: pool });
    await pool.query(settlementModule.schemaSql);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  /**
   * One seller whose payout account is `ready` and on record. `provider.now` is what the provider would answer at this
   * moment; an answer that is `held` was given before the hold and arrives after it.
   */
  async function setup() {
    const provider = { now: ready };
    const held: { webhook?: ReturnType<typeof gate>; read?: ReturnType<typeof gate> } = {};
    const answer = async (kind: keyof typeof held) => {
      const given = provider.now;
      const hold = held[kind];
      delete held[kind];
      await hold?.wait();
      return given;
    };
    let unreadable = false;
    const { payoutReadiness, payouts, wallets, projectors } = createSettlementServices(pool, {
      moneyMovementGateway: {
        ...createFakeMoneyMovementGateway(),
        ensurePayoutAccount: async () => provider.now,
        refreshPayoutReadiness: async () => {
          if (unreadable) throw new ProviderAdapterError("provider_unavailable", "No answer.");
          return answer("read");
        },
        parseMoneyMovementWebhook: async ({ rawBody }) => {
          const { id, occurredAt } = JSON.parse(rawBody) as { id: string; occurredAt: string };
          return {
            kind: "payout-readiness-updated",
            providerEventId: id,
            providerReference: reference,
            readiness: await answer("webhook"),
            occurredAt,
          };
        },
      },
    });
    const refresh = () => payoutReadiness.refreshProviderReadiness({ accountId: seller }, context);
    const webhook = (id: string, occurredAt = new Date().toISOString()) =>
      payouts.processMoneyMovementWebhook(
        { rawBody: JSON.stringify({ id, occurredAt }), signatureHeader: null },
        context,
      );
    await refresh();
    /** Money to pay out, on a page that has caught up with everything recorded so far. */
    const fund = async () => {
      await wallets.postEntry(
        {
          accountId: seller,
          ledgerEntryId: "led_sale" as const,
          kind: "sale",
          direction: "credit",
          amount: "40.00",
          currencyCode: "usd",
          fundsStatus: "available",
          description: "Sale",
          postedAt: "2026-04-01T00:00:00.000Z",
        },
        context,
      );
      const events = await pool.query<{ event_type: string; payload: never }>(
        "SELECT event_type, payload FROM event_store_events ORDER BY global_position",
      );
      for (const { event_type, payload } of events.rows) {
        for (const { handlers } of projectors) {
          await handlers[event_type]?.(buildTransportEvent(event_type, payload), { db: pool });
        }
      }
    };
    const request = (idempotencyKey: string) =>
      payouts.requestPayout({ accountId: seller, amount: "12.50", idempotencyKey }, context);
    return {
      provider,
      held,
      refresh,
      webhook,
      fund,
      request,
      readable: (can: boolean) => {
        unreadable = !can;
      },
    };
  }

  const recorded = async () =>
    (
      await pool.query<{ payload: Record<string, unknown> }>(
        "SELECT payload FROM event_store_events WHERE event_type='settlement.payout-readiness.recorded' ORDER BY stream_version",
      )
    ).rows.map(({ payload }) => payload);
  const latest = async () => (await recorded()).at(-1);
  const notices = async () =>
    (await pool.query<{ channel: string }>("SELECT channel FROM notification_outbox ORDER BY channel")).rows.map(
      ({ channel }) => channel,
    );

  /** What a payout request leaves behind when it goes ahead or is refused. */
  const started = async () =>
    (
      await pool.query<{ payouts: number; debits: number; keys: number }>(
        `SELECT
           (SELECT COUNT(*)::int FROM event_store_events WHERE event_type = 'settlement.payout.requested') AS payouts,
           (SELECT COUNT(*)::int FROM event_store_events
             WHERE event_type = 'settlement.wallet.ledger-entry-posted' AND payload->>'direction' = 'debit') AS debits,
           (SELECT COUNT(*)::int FROM settlement_payout_request_idempotency) AS keys`,
      )
    ).rows[0];
  const nothing = { payouts: 0, debits: 0, keys: 0 };
  const waiting = "Your payout destination changed recently.";

  it("refuses a payout request when the destination changed just before it, and tells the seller", async () => {
    const { provider, fund, request, webhook } = await setup();
    await fund();
    provider.now = { ...ready, payoutDestinationFingerprint: "ba_second" };
    const before = Date.now();

    await expect(request("key-1")).rejects.toThrow(waiting);
    expect(await started()).toEqual(nothing);
    const change = await latest();
    expect(change).toMatchObject({ payoutDestinationFingerprint: "ba_second" });
    expect(Date.parse(String(change?.payoutDestinationChangedAt))).toBeGreaterThanOrEqual(before);

    // The page has not caught up, so only the record says that this destination is new.
    await expect(request("key-1")).rejects.toThrow(waiting);
    await webhook("evt_changed");
    expect((await latest())?.payoutDestinationChangedAt).toBe(change?.payoutDestinationChangedAt);
    expect(await notices()).toEqual(["email", "web"]);
  });

  it("starts nothing while the destination can't be read, and the same request goes through afterwards", async () => {
    const { fund, request, readable } = await setup();
    await fund();
    readable(false);
    await expect(request("key-1")).rejects.toMatchObject({ code: "payout_destination_unavailable" });
    expect(await started()).toEqual(nothing);

    readable(true);
    const { payout } = await request("key-1");
    expect(payout.status).toBe("in-transit");
    expect(await started()).toMatchObject({ payouts: 1, keys: 1 });
    expect(await notices()).toEqual([]);
  });

  it("answers a repeated request from its payout, even while the destination can't be read", async () => {
    const { fund, request, readable } = await setup();
    await fund();
    const first = await request("key-1");
    readable(false);
    await expect(request("key-1")).resolves.toMatchObject({ payoutId: first.payoutId });
    expect(await started()).toMatchObject({ payouts: 1, keys: 1 });
  });

  it("refuses two payout requests at once after a change, and tells the seller once", async () => {
    const { provider, held, fund, request } = await setup();
    await fund();
    provider.now = { ...ready, payoutDestinationFingerprint: "ba_second" };
    const hold = (held.read = gate());
    const slower = request("key-1");
    await hold.arrived;
    await expect(request("key-2")).rejects.toThrow(waiting);
    hold.open();
    await expect(slower).rejects.toThrow(waiting);

    expect(await started()).toEqual(nothing);
    expect(await notices()).toEqual(["email", "web"]);
  });

  it("holds no database connection while the provider is asked for the destination", async () => {
    const { held, fund, request } = await setup();
    await fund();
    const hold = (held.read = gate());
    const requesting = request("key-1");
    await hold.arrived;
    const open = await pool.query<{ open: number }>(
      `SELECT COUNT(*)::int AS open FROM pg_stat_activity
        WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
    );
    hold.open();
    await requesting;
    expect(open.rows[0]?.open).toBe(0);
  });

  it("keeps the newer state when the older of two webhooks is recorded last", async () => {
    const { provider, held, webhook } = await setup();
    provider.now = restricted;
    const hold = (held.webhook = gate());
    const older = webhook("evt_older");
    await hold.arrived;
    provider.now = ready;
    await webhook("evt_newer");
    hold.open();
    await older;

    expect(await latest()).toMatchObject({ status: "ready", missingRequirements: [] });
  });

  it("asks again when another report was recorded while the seller's own refresh was being answered", async () => {
    const { provider, held, refresh, webhook } = await setup();
    const hold = (held.read = gate());
    const refreshing = refresh();
    await hold.arrived;
    provider.now = restricted;
    await webhook("evt_restricted");
    hold.open();

    await expect(refreshing).resolves.toMatchObject({ status: "restricted" });
    expect(await latest()).toMatchObject({ status: "restricted" });
  });

  it("counts a changed destination from when it was seen, not from a report that was held up for days", async () => {
    const { provider, webhook } = await setup();
    const before = Date.now();
    provider.now = { ...ready, payoutDestinationFingerprint: "ba_second" };
    await webhook("evt_held_up", new Date(before - 3 * 86_400_000).toISOString());

    const changedAt = (await latest())?.payoutDestinationChangedAt;
    expect(Date.parse(String(changedAt))).toBeGreaterThanOrEqual(before);
  });

  it("stores a changed destination and the seller's notice together or not at all", async () => {
    const { provider, webhook } = await setup();
    provider.now = { ...ready, payoutDestinationFingerprint: "ba_second" };
    await pool.query("ALTER TABLE notification_outbox RENAME TO notification_outbox_away");
    await expect(webhook("evt_changed")).rejects.toThrow();
    await pool.query("ALTER TABLE notification_outbox_away RENAME TO notification_outbox");
    expect(await latest()).toMatchObject({ payoutDestinationFingerprint: "ba_first" });

    await webhook("evt_changed");
    expect(await latest()).toMatchObject({ payoutDestinationFingerprint: "ba_second" });
    expect(await notices()).toEqual(["email", "web"]);
  });

  it("tells the seller of a changed destination that their own refresh sees first", async () => {
    const { provider, refresh, webhook } = await setup();
    provider.now = { ...ready, payoutDestinationFingerprint: "ba_second" };
    await refresh();
    await webhook("evt_changed");

    expect(await notices()).toEqual(["email", "web"]);
  });

  it("tells the seller once when two webhooks report the same change at the same time", async () => {
    const { provider, held, webhook } = await setup();
    provider.now = { ...ready, payoutDestinationFingerprint: "ba_second" };
    const hold = (held.webhook = gate());
    const first = webhook("evt_one", "2026-06-01T10:00:00.000Z");
    await hold.arrived;
    await webhook("evt_two", "2026-06-01T10:00:01.000Z");
    hold.open();
    await first;

    expect(await notices()).toEqual(["email", "web"]);
  });
});
