import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPgPool, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  endOfflinePool,
  installOfflinePgClients,
  takeSamePoolReentryViolations,
} from "@chase-sets/event-core-postgres/same-pool-reentry-test-support";
import {
  createProjectionAwarePool,
  runInProjectionDbContext,
  withProjectionTransaction,
} from "./projection-transactions";

const url = "postgresql://guard:guard@127.0.0.1:5432/guard";
let restore: () => void;
const pools: PgTransactionalPool[] = [];

function pool(): PgTransactionalPool {
  const created = createPgPool(url, { max: 3 });
  pools.push(created);
  return created;
}

describe("same-pool reentry guard in projection transactions", () => {
  beforeAll(() => {
    restore = installOfflinePgClients();
  });
  afterAll(async () => {
    await Promise.all(pools.map(endOfflinePool));
    restore();
  });
  afterEach(() => {
    takeSamePoolReentryViolations();
  });

  it("records a projection that checks out its own pool, as an owner-predicate escape would", async () => {
    const raw = pool();
    const projectionAware = createProjectionAwarePool(raw);

    await withProjectionTransaction(raw, undefined, (client) =>
      runInProjectionDbContext(client, async () => {
        await projectionAware.independentConnectionPool!.query("SELECT 1");
      }),
    );

    expect(takeSamePoolReentryViolations()).toHaveLength(1);
  });

  it("does not record projection-aware queries and nested transactions, which stay on the projection client", async () => {
    const raw = pool();
    const projectionAware = createProjectionAwarePool(raw);

    await withProjectionTransaction(projectionAware, undefined, (client) =>
      runInProjectionDbContext(client, async () => {
        await projectionAware.query("SELECT 1");
        await withPgTransaction(projectionAware, (nested) => nested.query("SELECT 1"));
      }),
    );

    expect(takeSamePoolReentryViolations()).toEqual([]);
  });

  it("does not mark a raw fixture as projection-aware or silence its nested transactions", async () => {
    const raw = pool();
    await withProjectionTransaction(raw, undefined, async () => {
      await raw.query("SELECT 1");
      await withPgTransaction(raw, async () => {
        await raw.query("SELECT 1");
      });
    });
    expect(takeSamePoolReentryViolations()).toHaveLength(1);
  });

  it("records a checkout from an enclosing transaction's pool", async () => {
    const outer = pool();
    const projection = pool();

    await withPgTransaction(outer, () =>
      withProjectionTransaction(projection, undefined, async () => {
        await outer.query("SELECT 1");
      }),
    );

    expect(takeSamePoolReentryViolations()).toHaveLength(1);
  });

  it("records a second checkout inside an unrelated transaction nested in a projection", async () => {
    const projection = pool();
    const other = pool();

    await withProjectionTransaction(projection, undefined, () =>
      withPgTransaction(other, async () => {
        await other.query("SELECT 1");
      }),
    );

    expect(takeSamePoolReentryViolations()).toHaveLength(1);
  });
});
