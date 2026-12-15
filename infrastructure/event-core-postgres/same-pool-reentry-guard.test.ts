import { afterEach, describe, expect, it } from "vitest";
import {
  SAME_POOL_REENTRY_GUARD_ENV,
  SAME_POOL_REENTRY_VIOLATIONS_KEY,
  adoptSamePoolClient,
  guardSamePoolReentry,
  runInGuardedTransaction,
  samePoolReentryAllowed,
  samePoolReentryAllowances,
  samePoolReentryGuardActive,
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
    expect(samePoolReentryGuardActive).toBe(true);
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

  it("records a reentry from a nested transaction on another pool", async () => {
    const pool = fakePool();
    const other = fakePool();
    const client = (await pool.connect()) as object;
    const otherClient = (await other.connect()) as object;

    await runInGuardedTransaction(client, () =>
      runInGuardedTransaction(otherClient, async () => {
        await other.connect();
        await pool.connect();
      }),
    );

    expect(takeViolations()).toHaveLength(2);
  });

  it("requires an explicit opt-in", () => {
    expect(samePoolReentryGuardEnabled({ [SAME_POOL_REENTRY_GUARD_ENV]: "1" })).toBe(true);
    expect(samePoolReentryGuardEnabled({ [SAME_POOL_REENTRY_GUARD_ENV]: "0" })).toBe(false);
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

  it("limits Identity's accepted contention to the projection horizon checkout", () => {
    const path = "/repo/bounded-contexts/identity/features/account-management/api/fences.ts";
    const stack = ["connectBounded", "readIdentityHorizon", "Object.projectionPredicate"]
      .map((name) => `    at ${name} (${path}:1:1)`)
      .join("\n");
    expect(samePoolReentryAllowed(stack)).toBe(true);
    expect(samePoolReentryAllowed(stack.replace("readIdentityHorizon", "otherRead"))).toBe(false);
  });

  it("rejects draft reentry and limits the review exception to the intentional race", () => {
    const drafts = "bounded-contexts/marketplace/features/listings/api";
    const reviews = "bounded-contexts/marketplace/features/reviews";
    const draft = [
      `    at /repo/${drafts}/inventory-draft-consumer.ts:282:5`,
      `    at async Object.createBatchDraftListingFromInventorySnapshot (/repo/${drafts}/runtime.ts:2326:7)`,
    ].join("\n");
    expect(samePoolReentryAllowed(draft)).toBe(false);
    expect(
      samePoolReentryAllowed(`${draft}\n    at discoverInventoryListingIds (/repo/${drafts}/runtime.ts:1036:7)`),
    ).toBe(false);
    expect(
      samePoolReentryAllowed(
        `${draft}\n    at evaluate (/repo/bounded-contexts/marketplace/features/listing-evidence-policy/api/runtime.ts:623:7)`,
      ),
    ).toBe(false);
    const review = `    at Object.run (/repo/${reviews}/integrations/opportunity-publication/publication.ts:97:5)`;
    const race = `    at async racePublicationWithHeldRefresh (/repo/${reviews}/tests/review-opportunity-publication.db.test.ts:384:7)`;
    expect(samePoolReentryAllowed(`${review}\n${race}`)).toBe(true);
    expect(samePoolReentryAllowed(`${review}\n${race.replace("racePublicationWithHeldRefresh", "anotherTest")}`)).toBe(
      false,
    );
  });

  it("rejects nested Catalog browser fanout checkouts", () => {
    const fanout =
      "    at fanout (/repo/bounded-contexts/catalog/features/source-observations/api/source-observation-catalog-sync-run-runtime.ts:640:7)";
    const enqueue = "    at Object.enqueue (/repo/infrastructure/platform-runtime/durable-job-store.ts:330:7)";
    expect(samePoolReentryAllowed(`${fanout}\n${enqueue}`)).toBe(false);
  });

  it("only permits the Checkout inner-commit mutant behind the reset alias", () => {
    const stack = [
      "    at Object.commitResetIndependently [as reset] (/repo/bounded-contexts/checkout/features/cart/read-model/seller-options-readiness.db.test.ts:2443:29)",
      "    at reset (/repo/infrastructure/bounded-context-runtime/projection-groups.ts:1206:17)",
    ].join("\n");
    expect(samePoolReentryAllowed(stack)).toBe(true);
    expect(samePoolReentryAllowed(stack.replace("commitResetIndependently", "otherReset"))).toBe(false);
  });

  it("names every allowance with sites, a reason and the tracking issue", () => {
    for (const allowance of samePoolReentryAllowances) {
      expect(allowance.sites.length).toBeGreaterThan(0);
      expect(allowance.reason).not.toBe("");
      expect(allowance.issue).toMatch(/^https:\/\/github\.com\/chase-sets\/chase-sets\/issues\/\d+$/);
    }
  });
});
