import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { samePoolReentrySetupPath } from "../../vitest.shared.mjs";
import { createPgPool } from "./pool";
import { withConfigurationEpochTransaction } from "./configuration-epoch";
import { SAME_POOL_REENTRY_GUARD_ENV } from "./same-pool-reentry-guard";
import {
  endOfflinePool,
  installOfflinePgClients,
  takeSamePoolReentryViolations,
} from "./same-pool-reentry-test-support";
import { withPgTransaction } from "./types";

// The Vitest setup module that every suite loads; its hook is what fails a test with a recorded reentry.
const setup = (await import(pathToFileURL(samePoolReentrySetupPath).href)) as {
  assertNoSamePoolReentry: () => void;
};
const url = "postgresql://guard:guard@127.0.0.1:5432/guard";
let restore: () => void;

describe("same-pool reentry guard through the real pool and transaction helpers", () => {
  beforeAll(() => {
    restore = installOfflinePgClients();
  });
  afterAll(() => restore());
  afterEach(() => {
    takeSamePoolReentryViolations();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("fails the Vitest hook for pool.query inside withPgTransaction on the same pool", async () => {
    const pool = createPgPool(url, { max: 2 });
    const other = createPgPool(url, { max: 2 });
    try {
      await withPgTransaction(pool, async () => {
        await other.query("SELECT 1");
        await pool.query("SELECT 1");
      });
      await pool.query("SELECT 1");

      expect(() => setup.assertNoSamePoolReentry()).toThrow(/^1 same-pool checkout\(s\) while a transaction/);
      expect(() => setup.assertNoSamePoolReentry()).not.toThrow();
    } finally {
      await endOfflinePool(pool);
      await endOfflinePool(other);
    }
  });

  it("follows a configuration epoch adapter through to the real pool", async () => {
    const pool = createPgPool(url, { max: 2 });
    try {
      await withConfigurationEpochTransaction(pool, async () => {
        await pool.query("SELECT 1");
      });
      expect(takeSamePoolReentryViolations()).toHaveLength(1);
    } finally {
      await endOfflinePool(pool);
    }
  });

  it("leaves pools and transactions uninstrumented when the variable is unset", async () => {
    vi.stubEnv(SAME_POOL_REENTRY_GUARD_ENV, "");
    vi.resetModules();
    const guard = await import("./same-pool-reentry-guard");
    const { createPgPool: createUnguardedPool } = await import("./pool");
    const { withPgTransaction: withUnguardedTransaction } = await import("./types");
    const pool = createUnguardedPool(url, { max: 2 });
    try {
      expect(guard.samePoolReentryGuardActive).toBe(false);
      expect(Object.hasOwn(pool, "connect")).toBe(false);
      await withUnguardedTransaction(pool, async () => {
        await pool.query("SELECT 1");
      });

      expect(takeSamePoolReentryViolations()).toEqual([]);
    } finally {
      await endOfflinePool(pool);
    }
  });
});
