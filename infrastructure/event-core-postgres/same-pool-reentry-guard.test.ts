import { afterEach, describe, expect, it } from "vitest";
import {
  SAME_POOL_REENTRY_VIOLATIONS_KEY,
  adoptSamePoolClient,
  guardSamePoolReentry,
  runInGuardedTransaction,
  runOutsideSamePoolGuard,
  samePoolReentryGuardEnabled,
} from "./same-pool-reentry-guard";

type Recorded = typeof globalThis & { [SAME_POOL_REENTRY_VIOLATIONS_KEY]?: string[] };

function takeViolations(): string[] {
  const store = globalThis as Recorded;
  const violations = store[SAME_POOL_REENTRY_VIOLATIONS_KEY] ?? [];
  store[SAME_POOL_REENTRY_VIOLATIONS_KEY] = [];
  return violations;
}

function fakePool() {
  const pool = {
    connect: (callback?: (error: Error | undefined, client?: object) => void): Promise<object> | void => {
      const client = { release: () => undefined };
      if (!callback) return Promise.resolve(client);
      callback(undefined, client);
    },
  };
  guardSamePoolReentry(pool);
  return pool;
}

describe("same-pool reentry guard", () => {
  afterEach(() => {
    takeViolations();
  });

  it("is enabled for the shared test configuration", () => {
    expect(samePoolReentryGuardEnabled()).toBe(true);
    expect(samePoolReentryGuardEnabled({})).toBe(false);
  });

  it("records a checkout from the pool whose transaction is open", async () => {
    const pool = fakePool();
    const client = (await pool.connect()) as object;

    await runInGuardedTransaction(client, async () => {
      await pool.connect();
      void pool.connect(() => undefined);
    });

    const violations = takeViolations();
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain("same-pool-reentry-guard.test.ts");
  });

  it("ignores other pools, closed transactions and untracked clients", async () => {
    const pool = fakePool();
    const other = fakePool();
    const client = (await pool.connect()) as object;
    let later: Promise<unknown> = Promise.resolve();
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });

    await runInGuardedTransaction(client, async () => {
      await other.connect();
      later = released.then(async () => {
        await pool.connect();
      });
    });
    release();
    await later;
    await runInGuardedTransaction({}, async () => {
      await pool.connect();
    });

    expect(takeViolations()).toEqual([]);
  });

  it("leaves projection transaction work unguarded", async () => {
    const pool = fakePool();
    const client = (await pool.connect()) as object;

    await runOutsideSamePoolGuard(() =>
      runInGuardedTransaction(client, async () => {
        await pool.connect();
      }),
    );

    expect(takeViolations()).toEqual([]);
  });

  it("follows an adapter that wraps a checked-out client", async () => {
    const pool = fakePool();
    const client = (await pool.connect()) as object;
    const adapter = {};
    adoptSamePoolClient(adapter, client);

    await runInGuardedTransaction(adapter, async () => {
      await pool.connect();
    });

    expect(takeViolations()).toHaveLength(1);
  });
});
