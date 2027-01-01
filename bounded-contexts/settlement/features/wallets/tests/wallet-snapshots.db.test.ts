import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresAggregateSnapshotStore,
  createPostgresEventStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AccountId, LedgerEntryId } from "@chase-sets/primitives/typed-ids";
import { module as settlementModule } from "../../../index";
import { createWalletRuntime, WALLET_SNAPSHOT_SCHEMA_VERSION } from "../api/runtime";
import { evolveWallet, initialWalletState, type WalletEvent, type WalletState } from "../domain/domain";
import { noPrepaidSpendWait } from "./prepaid-spend-wait.test-data";
import { COMPLETE_WALLET_HISTORY, EARLY_WALLET_HISTORY, IRREGULAR_WALLET_HISTORY } from "./wallet-history.test-data";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const context = {
  tenantId: "tnt_wallet_snapshots" as const,
  audit: { performedByUserId: "usr_wallet_snapshots" as const, forAccountId: "acc_wallet_snapshots" as const },
};

function fold(events: readonly WalletEvent[]): WalletState {
  return events.reduce(evolveWallet, initialWalletState);
}

/** An open wallet holding one dollar per entry; `events` counts the opening event too. */
function dollarHistory(accountId: string, events: number): readonly WalletEvent[] {
  return Array.from({ length: events }, (_, index) =>
    index === 0
      ? {
          type: "settlement.wallet.opened",
          data: { accountId, currencyCode: "usd", openedAt: "2026-04-01T00:00:00.000Z" },
        }
      : {
          type: "settlement.wallet.ledger-entry-posted",
          data: {
            accountId,
            ledgerEntryId: `led_dollar_${index}`,
            kind: "adjustment",
            direction: "credit",
            amount: "1.00",
            currencyCode: "usd",
            fundsStatus: "available",
            orderId: null,
            paymentId: null,
            payoutId: null,
            description: null,
            postedAt: "2026-04-01T00:00:00.000Z",
          },
        },
  ) as unknown as readonly WalletEvent[];
}

/** What an image from before card money saved: the same wallet without the members that hold it. */
function versionOneState(state: WalletState): WalletState {
  const {
    prepaidBalanceAmount: _balance,
    prepaidLots: _lots,
    prepaidRefundReservations: _reservations,
    prepaidDisputes: _disputes,
    prepaidRefundExceptions: _exceptions,
    ...versionOne
  } = state;
  return versionOne as WalletState;
}

function cardMoneyAdded(accountId: string, fundingId: string): readonly WalletEvent[] {
  return [
    {
      type: "settlement.wallet.prepaid-funded.v1",
      data: {
        accountId,
        fundingId,
        ledgerEntryId: `led_wallet_funding_${fundingId}`,
        requestedAmount: "10.00",
        feeAmount: "0.59",
        grossAmount: "10.59",
        currencyCode: "usd",
        capturedAt: "2026-04-01T12:00:00.000Z",
      },
    },
  ] as unknown as readonly WalletEvent[];
}

describeDb("wallet snapshots on real Postgres", () => {
  let pools: Readonly<Record<"settlement", PgTransactionalPool>> | undefined;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["settlement"], "wallet_snapshots");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.settlement;
    await resetMultiContextTestSchemas({ settlement: pool });
    await bootstrapContextDatabase(settlementModule, pool);
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  /** One wallet with its own stream, and a runtime whose reads and appends can be watched. */
  function openWallet(name: string) {
    const accountId = `acc_snapshot_${name}` as AccountId;
    const streamId = `settlement.wallet-${accountId}`;
    const eventStore = createPostgresEventStore({ pool });
    const readStream = vi.fn<EventStore["readStream"]>((input) => eventStore.readStream(input));
    const appendToStream = vi.fn<EventStore["appendToStream"]>((input) => eventStore.appendToStream(input));
    const wallets = createWalletRuntime({
      eventStore: { ...eventStore, readStream, appendToStream },
      checkpointStore: {} as never,
      db: pool,
      prepaidSpendWait: noPrepaidSpendWait,
    });
    const history = async () =>
      (await readCompleteStream(eventStore, { streamId })).map(
        (event) => ({ type: event.eventType, data: event.payload }) as unknown as WalletEvent,
      );
    return {
      accountId,
      streamId,
      wallets,
      appendToStream,
      snapshots: createPostgresAggregateSnapshotStore<WalletState>({ db: pool }),
      history,
      /** Appends the way the native runners and an image without snapshots do: no snapshot is saved. */
      append: async (events: readonly WalletEvent[]) => {
        const version = (await history()).length;
        await eventStore.appendToStream({
          streamId,
          expectedVersion: version === 0 ? "no_stream" : version,
          context,
          events: events.map((event) => ({ eventType: event.type, payload: event.data as never })),
        });
      },
      /** Loads the wallet and reports the first version it had to read. */
      load: async () => {
        readStream.mockClear();
        const state = await wallets.loadWalletState(accountId);
        return { state, readFrom: readStream.mock.calls[0]?.[0].fromVersion ?? 1 };
      },
      credit: (ledgerEntryId: string) =>
        wallets.postEntry(
          {
            accountId,
            ledgerEntryId: ledgerEntryId as LedgerEntryId,
            kind: "adjustment",
            direction: "credit",
            amount: "1.00",
            postedAt: "2026-04-02T00:00:00.000Z",
          },
          context,
        ),
    };
  }
  type Wallet = ReturnType<typeof openWallet>;

  /** A committed command saves its snapshot without waiting for it, so the row can appear a moment later. */
  async function savedSnapshot(wallet: Wallet, streamVersion: number) {
    return vi.waitFor(
      async () => {
        const snapshot = await wallet.snapshots.loadLatest(wallet.streamId);
        expect(snapshot?.streamVersion).toBe(streamVersion);
        return snapshot!;
      },
      { timeout: 30_000 },
    );
  }

  it.each([
    ["with every event type", "complete", COMPLETE_WALLET_HISTORY],
    ["from before negative balance events", "early", EARLY_WALLET_HISTORY],
  ])("continues a history %s from any snapshot to the full replay's state", async (_title, name, events) => {
    const wallet = openWallet(name);
    await wallet.append(events);
    const replayed = fold(events);
    expect(await wallet.load()).toStrictEqual({ state: replayed, readFrom: 1 });

    for (let cut = 1; cut <= events.length; cut += 1) {
      await wallet.snapshots.save({
        streamId: wallet.streamId,
        streamVersion: cut,
        schemaVersion: WALLET_SNAPSHOT_SCHEMA_VERSION,
        state: fold(events.slice(0, cut)),
      });
      expect(await wallet.load(), `snapshot after event ${cut}`).toStrictEqual({ state: replayed, readFrom: cut + 1 });
    }
  });

  it("continues an irregular history from any snapshot to the full replay's state", async () => {
    const wallet = openWallet("irregular");
    await wallet.append(IRREGULAR_WALLET_HISTORY);
    // A replay leaves a missing optional field undefined and a stored snapshot omits it. Nothing reads the two
    // differently, so both are compared as they would be stored; null and missing still differ.
    const stored = (state: WalletState) => JSON.parse(JSON.stringify(state)) as WalletState;
    const replayed = stored(fold(IRREGULAR_WALLET_HISTORY));

    for (let cut = 1; cut <= IRREGULAR_WALLET_HISTORY.length; cut += 1) {
      await wallet.snapshots.save({
        streamId: wallet.streamId,
        streamVersion: cut,
        schemaVersion: WALLET_SNAPSHOT_SCHEMA_VERSION,
        state: fold(IRREGULAR_WALLET_HISTORY.slice(0, cut)),
      });
      const { state, readFrom } = await wallet.load();
      expect(readFrom).toBe(cut + 1);
      expect(stored(state), `snapshot after event ${cut}`).toStrictEqual(replayed);
    }
  });

  it("saves a snapshot at the hundredth event and reads only later events afterwards", async () => {
    const wallet = openWallet("crossing");
    await wallet.append(dollarHistory(wallet.accountId, 98));

    await wallet.credit("led_ninety_nine");
    expect(await wallet.load()).toMatchObject({ readFrom: 1 });
    await wallet.credit("led_hundred");

    expect(await savedSnapshot(wallet, 100)).toMatchObject({
      schemaVersion: WALLET_SNAPSHOT_SCHEMA_VERSION,
      state: fold(await wallet.history()),
    });
    expect(await wallet.load()).toStrictEqual({ state: fold(await wallet.history()), readFrom: 101 });
    // The snapshot still knows the entries it replaced, so none of them can be posted twice.
    await expect(wallet.credit("led_dollar_1")).rejects.toThrow("Ledger entry has already been posted.");
    expect(await wallet.history()).toHaveLength(100);
  });

  it("includes events that were appended without saving a snapshot", async () => {
    const wallet = openWallet("other_writers");
    const events = dollarHistory(wallet.accountId, 260);
    await wallet.append(events.slice(0, 99));
    await wallet.credit("led_hundred");
    await savedSnapshot(wallet, 100);

    await wallet.append(events.slice(99));

    const loaded = await wallet.load();
    expect(loaded).toStrictEqual({ state: fold(await wallet.history()), readFrom: 101 });
    expect(loaded.state.availableBalanceAmount).toBe("260.00");
  });

  it("replays in full, and later replaces, a snapshot saved by an image with another version", async () => {
    const wallet = openWallet("other_version");
    const events = dollarHistory(wallet.accountId, 98);
    await wallet.append(events);
    await wallet.snapshots.save({
      streamId: wallet.streamId,
      streamVersion: 98,
      schemaVersion: WALLET_SNAPSHOT_SCHEMA_VERSION + 1,
      state: { ...fold(events), availableBalanceAmount: "999999.00" },
    });

    expect(await wallet.load()).toStrictEqual({ state: fold(events), readFrom: 1 });
    const hold = await wallet.wallets.placeSpendHold(
      { accountId: wallet.accountId, holdId: "hold_other_version", amount: "500.00" },
      context,
    );
    expect(hold.heldAmount).toBe("97.00");

    await wallet.credit("led_hundred");
    expect(await savedSnapshot(wallet, 100)).toMatchObject({ schemaVersion: WALLET_SNAPSHOT_SCHEMA_VERSION });
    expect(await wallet.load()).toStrictEqual({ state: fold(await wallet.history()), readFrom: 101 });
  });

  it("never reads a version 1 snapshot as today's: replays in full, then replaces it", async () => {
    expect(WALLET_SNAPSHOT_SCHEMA_VERSION).toBeGreaterThan(1);
    const wallet = openWallet("version_one");
    const events = dollarHistory(wallet.accountId, 97);
    await wallet.append(events);
    await wallet.snapshots.save({
      streamId: wallet.streamId,
      streamVersion: 97,
      schemaVersion: 1,
      state: { ...versionOneState(fold(events)), availableBalanceAmount: "999999.00" },
    });
    await wallet.append(cardMoneyAdded(wallet.accountId, "wfp_version_one"));

    const loaded = await wallet.load();
    expect(loaded).toStrictEqual({ state: fold(await wallet.history()), readFrom: 1 });
    expect(loaded.state).toMatchObject({ availableBalanceAmount: "96.00", prepaidBalanceAmount: "10.00" });

    await wallet.credit("led_ninety_nine");
    await wallet.credit("led_hundred");
    const snapshot = await savedSnapshot(wallet, 100);
    expect(snapshot).toMatchObject({
      schemaVersion: WALLET_SNAPSHOT_SCHEMA_VERSION,
      state: fold(await wallet.history()),
    });
    expect(snapshot.state.prepaidLots.map((lot) => lot.fundingId)).toEqual(["wfp_version_one"]);
    expect(await wallet.load()).toStrictEqual({ state: fold(await wallet.history()), readFrom: 101 });
  });

  it("replays in full when an older image saved a version 1 snapshot over a newer one", async () => {
    const wallet = openWallet("older_image_later");
    const events = dollarHistory(wallet.accountId, 200);
    await wallet.append(events.slice(0, 99));
    await wallet.credit("led_hundred");
    await savedSnapshot(wallet, 100);

    // An older image goes on posting and saves its own snapshot at the next hundred.
    await wallet.append(events.slice(100));
    await wallet.snapshots.save({
      streamId: wallet.streamId,
      streamVersion: 200,
      schemaVersion: 1,
      state: { ...versionOneState(fold(await wallet.history())), availableBalanceAmount: "999999.00" },
    });
    expect(await wallet.snapshots.loadLatest(wallet.streamId)).toMatchObject({ schemaVersion: 1, streamVersion: 200 });
    await wallet.append(cardMoneyAdded(wallet.accountId, "wfp_older_image"));

    const loaded = await wallet.load();
    expect(loaded).toStrictEqual({ state: fold(await wallet.history()), readFrom: 1 });
    expect(loaded.state).toMatchObject({ availableBalanceAmount: "199.00", prepaidBalanceAmount: "10.00" });
  });

  it("keeps the newer snapshot when an older image saves one at the same or an earlier event", async () => {
    const wallet = openWallet("older_image_earlier");
    await wallet.append(dollarHistory(wallet.accountId, 98));
    await wallet.append(cardMoneyAdded(wallet.accountId, "wfp_newer_snapshot"));
    await wallet.credit("led_hundred");
    await savedSnapshot(wallet, 100);
    const versionOne = { ...versionOneState(fold(await wallet.history())), availableBalanceAmount: "999999.00" };

    for (const streamVersion of [100, 50]) {
      await wallet.snapshots.save({ streamId: wallet.streamId, streamVersion, schemaVersion: 1, state: versionOne });
    }

    expect(await wallet.snapshots.loadLatest(wallet.streamId)).toMatchObject({
      schemaVersion: WALLET_SNAPSHOT_SCHEMA_VERSION,
      streamVersion: 100,
    });
    const loaded = await wallet.load();
    expect(loaded).toStrictEqual({ state: fold(await wallet.history()), readFrom: 101 });
    expect(loaded.state).toMatchObject({ availableBalanceAmount: "98.00", prepaidBalanceAmount: "10.00" });
  });

  it("still refuses a stale append, and caps the retry to what the winner left", async () => {
    const wallet = openWallet("conflict");
    await wallet.append(dollarHistory(wallet.accountId, 99));
    await wallet.credit("led_hundred");
    await savedSnapshot(wallet, 100);
    wallet.appendToStream.mockClear();
    const append = wallet.appendToStream.getMockImplementation()!;
    wallet.appendToStream.mockImplementationOnce(async (input) => {
      // Another checkout reserves 30.00 after this one has read the wallet and before it commits.
      await wallet.append([
        {
          type: "settlement.wallet.spend-hold-placed",
          data: {
            accountId: wallet.accountId,
            holdId: "hold_winner",
            paymentId: null,
            amount: "30.00",
            currencyCode: "usd",
            placedAt: "2026-04-03T00:00:00.000Z",
            expiresAt: null,
          },
        },
      ]);
      return append(input);
    });

    const hold = await wallet.wallets.placeSpendHold(
      { accountId: wallet.accountId, holdId: "hold_loser", amount: "99.00" },
      context,
    );

    expect(wallet.appendToStream.mock.calls.map(([input]) => input.expectedVersion)).toEqual([100, 101]);
    expect(hold.heldAmount).toBe("69.00");
    const { state } = await wallet.load();
    expect(state).toMatchObject({ availableBalanceAmount: "99.00", heldBalanceAmount: "99.00" });
  });
});
