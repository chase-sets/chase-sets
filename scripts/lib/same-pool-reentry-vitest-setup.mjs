import { afterAll, afterEach } from "vitest";

// Fails the test that checked out a second client from a pool while a transaction on that pool was open
// (infrastructure/event-core-postgres/same-pool-reentry-guard.ts). The guard records instead of throwing so
// callers that swallow connection errors cannot hide a reentry.
const violationsKey = Symbol.for("chase-sets.same-pool-reentry-violations");

export function assertNoSamePoolReentry() {
  const violations = globalThis[violationsKey];
  if (!violations?.length) return;
  globalThis[violationsKey] = [];
  throw new Error(
    `${violations.length} same-pool checkout(s) while a transaction on that pool was open. On a size-1 ` +
      "transaction pool this waits on the backend the transaction holds. Keep the work on the transaction's " +
      "client, or move it outside the transaction. See https://github.com/chase-sets/chase-sets/issues/12536.\n\n" +
      violations.join("\n\n"),
  );
}

afterEach(assertNoSamePoolReentry);
afterAll(assertNoSamePoolReentry);
