import { afterEach, describe, expect, it } from "vitest";
import {
  SAME_POOL_REENTRY_VIOLATIONS_KEY,
  adoptSamePoolClient,
  guardSamePoolReentry,
  runInGuardedTransaction,
  runOutsideSamePoolGuard,
  samePoolReentryAllowed,
  samePoolReentryAllowances,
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
  it("allows a stack only when it contains every site of one allowance", () => {
    const allowances = [
      {
        sites: [
          { path: "bounded-contexts/a/runtime.ts", function: "load" },
          { path: "bounded-contexts/a/transaction.ts" },
        ],
        reason: "test",
        issue: "test",
      },
    ];
    const stack = (loadFrame: string) =>
      [
        "Error: Same-pool checkout while a transaction on that pool is open",
        `    at ${loadFrame}`,
        "    at /repo/bounded-contexts/a/transaction.ts:9:3",
      ].join("\n");

    expect(samePoolReentryAllowed(stack("Object.load (/repo/bounded-contexts/a/runtime.ts:4:1)"), allowances)).toBe(
      true,
    );
    expect(samePoolReentryAllowed(stack("async load (/repo/bounded-contexts/a/runtime.ts:4:1)"), allowances)).toBe(
      true,
    );
    expect(samePoolReentryAllowed(stack("loadMore (/repo/bounded-contexts/a/runtime.ts:4:1)"), allowances)).toBe(false);
    expect(samePoolReentryAllowed(stack("load (/repo/bounded-contexts/b/runtime.ts:4:1)"), allowances)).toBe(false);
    expect(samePoolReentryAllowed("    at Object.load (/repo/bounded-contexts/a/runtime.ts:4:1)", allowances)).toBe(
      false,
    );
  });

  it("names every allowance with sites, a reason and the tracking issue", () => {
    for (const allowance of samePoolReentryAllowances) {
      expect(allowance.sites.length).toBeGreaterThan(0);
      expect(allowance.reason).not.toBe("");
      expect(allowance.issue).toMatch(/^https:\/\/github\.com\/chase-sets\/chase-sets\/issues\/\d+$/);
    }
  });
});
