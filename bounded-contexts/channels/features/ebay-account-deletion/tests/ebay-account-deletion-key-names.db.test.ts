import { beforeAll, describe, expect, it } from "vitest";
import { withPgTransaction } from "@chase-sets/event-core-postgres";
import { createEbayAccountDeletionRuntime } from "../api/runtime";
import { createEbayDeletionKeyAuthority } from "../api/signature";
import { createEbayNotificationKeyNames, ebayNotificationKeyNameMigrations } from "../read-model/key-names";
import { receiptDatabase } from "./db-support";
import { keyring } from "./fixtures";
import { config, keyFetcher, payload, post, signedApp, signedHeader } from "./signed-fixtures";

describe("ebay-account-deletion-key-names", () => {
  const db = receiptDatabase("key_names");
  beforeAll(async () => {
    for (const { statements } of [...ebayNotificationKeyNameMigrations, ...ebayNotificationKeyNameMigrations])
      for (const statement of statements) await db().query(statement);
  });

  it("keeps the eight newest names of each environment", async () => {
    const production = createEbayNotificationKeyNames(db(), "production");
    const sandbox = createEbayNotificationKeyNames(db(), "sandbox");
    await sandbox.keep("sandbox-key");
    expect(await production.read()).toEqual([]);
    for (let i = 1; i <= 8; i++) await production.keep(`key-${i}`);
    await production.keep("key-1");
    await production.keep("key-9");
    expect(await production.read()).toEqual(["key-9", "key-1", "key-8", "key-7", "key-6", "key-5", "key-4", "key-3"]);
    expect(await sandbox.read()).toEqual(["sandbox-key"]);
    const { rows } = await db().query("SELECT count(*)::int AS count FROM channels_ebay_notification_key_names");
    expect(rows).toEqual([{ count: 9 }]);
  });

  it("doesn't drop an old name that another process stores again at the same moment", async () => {
    await db().query("DELETE FROM channels_ebay_notification_key_names");
    const names = createEbayNotificationKeyNames(db(), "production");
    for (let i = 1; i <= 8; i++) await names.keep(`key-${i}`);
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let other: Promise<void> | undefined;
    await new Promise<void>((updated, failed) => {
      other = withPgTransaction(db(), async (tx) => {
        await createEbayNotificationKeyNames(tx, "production").keep("key-1");
        updated();
        await released;
      });
      other.catch(failed);
    });
    const keeping = names.keep("key-9");
    try {
      await expect
        .poll(async () => {
          const { rows } = await db().query(
            "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
          );
          return rows.length;
        })
        .toBe(1);
    } finally {
      release();
      await Promise.all([other, keeping]);
    }
    const kept = await names.read();
    expect(kept.slice(0, 2).sort()).toEqual(["key-1", "key-9"]);
    expect(kept).toHaveLength(8);
  });

  it("lets the next process know the key of a stored notice", async () => {
    await db().query("DELETE FROM channels_ebay_notification_key_names");
    const receipts = createEbayAccountDeletionRuntime(db(), keyring());
    const start = () =>
      signedApp({
        keyAuthority: createEbayDeletionKeyAuthority(
          config.applicationAuthority,
          keyFetcher(),
          Date.now,
          createEbayNotificationKeyNames(db(), "sandbox"),
        ),
        recordReceipt: (notice) =>
          withPgTransaction(db(), (tx) => receipts.recordEbayAccountDeletionReceipt(tx, notice)),
      });
    expect((await post(start().app)).status).toBe(200);
    const stored = await db().query("SELECT environment, key_name FROM channels_ebay_notification_key_names");
    expect(stored.rows).toEqual([{ environment: "sandbox", key_name: "synthetic-kid" }]);

    const next = start();
    // Signed with another key, so none of these notices is stored.
    for (let i = 0; i < 10; i++) await post(next.app, payload, signedHeader(payload, 2, `other-${i}`));
    expect(next.record.mock.lastCall?.[0]).toMatchObject({ statusCode: 503, keyFetch: "limited" });
    expect((await post(next.app)).status).toBe(200);
  });
});
