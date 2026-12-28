import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BulkRepriceRowUpsert } from "../read-model/queries";
import {
  createBulkRepriceIngestionRuntime,
  type BulkRepriceJob,
  type BulkRepriceJobResult,
  type BulkRepriceMarketplaceListingGateway,
} from "./runtime";
import { BULK_REPRICE_UNCONFIRMED_ROW } from "./wave-outcomes";

// The real coordinator over in-memory ports. The stored rows, counts and SQL are covered by
// ../tests/bulk-reprice-ingestion.db.test.ts.
const memory = vi.hoisted(() => ({
  rows: new Map<number, BulkRepriceRowUpsert>(),
  store: {} as Record<string, unknown>,
  storeOptions: {} as { onClaimExhausted?: (db: unknown, job: unknown, reason: string) => Promise<void> },
}));

vi.mock("@chase-sets/platform-runtime/durable-job-store", async (importActual) => ({
  ...(await importActual<object>()),
  createPostgresDurableJobStore: (_db: unknown, _tables: unknown, options: object) => {
    memory.storeOptions = options;
    return memory.store;
  },
}));
vi.mock("@chase-sets/platform-policy/resolver", () => ({
  createPolicyResolver: () => ({ resolvePolicy: async () => ({ value: { chunkSize: 2, yieldIntervalMs: 0 } }) }),
}));
vi.mock("../read-model/queries", () => ({
  upsertBulkRepriceRows: async (_db: unknown, { rows }: { rows: readonly BulkRepriceRowUpsert[] }) => {
    for (const row of rows) {
      const stored = memory.rows.get(row.rowNumber)?.outcome;
      const settles = row.outcome === "applied" || row.outcome === "unchanged";
      if (!stored || stored === "unconfirmed" || (stored === "failed" && settles)) memory.rows.set(row.rowNumber, row);
    }
  },
  listSettledBulkRepriceRowNumbers: async () =>
    new Set([...memory.rows.values()].filter((row) => row.outcome !== "unconfirmed").map((row) => row.rowNumber)),
  loadEarlierBulkRepriceRows: async () => ({
    settled: new Set(
      [...memory.rows.values()].filter((row) => row.outcome !== "unconfirmed").map((row) => row.rowNumber),
    ),
    sent: new Map(
      [...memory.rows.values()]
        .filter((row) => row.outcome === "unconfirmed" && row.resolvedListingId)
        .map((row) => [row.rowNumber, row]),
    ),
  }),
  summarizeBulkRepriceRowOutcomes: async () => {
    const count = (outcome: string) => [...memory.rows.values()].filter((row) => row.outcome === outcome).length;
    const [applied, unchanged, failed] = [count("applied"), count("unchanged"), count("failed")];
    return { applied, unchanged, failed, settled: applied + unchanged + failed };
  },
}));

type Apply = BulkRepriceMarketplaceListingGateway["applyBulkListingPriceUpdates"];
const applyAll: Apply = async ({ updates }) => ({
  items: updates.map(({ listingId }) => ({ listingId, outcome: "applied" as const })),
});

/** One job over rows `lst_1`, `lst_2`, ... in waves of two; row 2 of the file can be made invalid. */
function setup(options: { rows: number; attempt?: number; invalidRow?: number }) {
  const inputRows = Array.from({ length: options.rows }, (_, index) => ({
    rowNumber: index + 1,
    sellerSku: null,
    listingId: `lst_${index + 1}`,
    newPriceAmount: "12.00",
    validationErrors: options.invalidRow === index + 1 ? ["Row is missing a new price."] : [],
  }));
  const attempt = options.attempt ?? 1;
  let job = {
    jobId: "job_1",
    status: "queued",
    payload: { accountId: "acc_1", inputId: "bri_1", rowCount: options.rows },
    progress: { phase: "queued", completed: 0, total: options.rows, message: null },
    result: null,
    errorMessage: null,
    eventContext: {},
    claimOwnerId: null,
    attemptCount: attempt - 1,
    startedAt: attempt > 1 ? "2026-12-01T00:00:00.000Z" : null,
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as unknown as BulkRepriceJob;
  const owns = (input: { claimOwnerId: string }) => job.status === "running" && job.claimOwnerId === input.claimOwnerId;
  const whenOwned = (change: (input: never) => Partial<BulkRepriceJob>) => async (input: { claimOwnerId: string }) => {
    if (!owns(input)) return false;
    job = { ...job, ...change(input as never) };
    return true;
  };
  const claim = (claimOwnerId: string) => {
    const now = `2026-12-02T00:00:0${job.attemptCount}.000Z`;
    job = {
      ...job,
      status: "running",
      claimOwnerId,
      attemptCount: job.attemptCount + 1,
      startedAt: job.startedAt ?? now,
      updatedAt: now,
    };
    return job;
  };
  memory.store = {
    claimNext: async ({ claimOwnerId }: { claimOwnerId: string }) => claim(claimOwnerId),
    get: async () => job,
    renewClaim: async (input: { claimOwnerId: string }) => owns(input),
    updateProgress: whenOwned(({ progress, result }: Pick<BulkRepriceJob, "progress" | "result">) => ({
      progress,
      result: result ?? job.result,
    })),
    complete: whenOwned(({ progress, result }: Pick<BulkRepriceJob, "progress" | "result">) => ({
      status: "completed",
      progress,
      result,
    })),
    fail: whenOwned(({ progress, errorMessage }: Pick<BulkRepriceJob, "progress" | "errorMessage">) => ({
      status: "failed",
      progress,
      errorMessage,
    })),
    cancel: async ({ progress, errorMessage }: Pick<BulkRepriceJob, "progress" | "errorMessage">) => {
      if (job.status !== "queued" && job.status !== "running") return null;
      job = { ...job, status: "failed", progress, errorMessage, claimOwnerId: null };
      return job;
    },
  };
  const db = {
    query: async (sql: string, values: readonly unknown[]) => {
      if (sql.includes("pricing_bulk_reprice_job_inputs")) return { rows: [{ rows: inputRows }] };
      if (sql.includes("pricing_market_listing_inputs")) {
        const ids = values[1] as string[];
        return {
          rows: ids.map((id) => ({
            listing_id: id,
            inventory_item_id: null,
            price_amount: "10.00",
            price_currency_code: "USD",
            status: "active",
          })),
        };
      }
      if (sql.includes("FOR UPDATE")) {
        return { rows: job.status === "queued" || job.status === "running" ? [{ job_id: job.jobId }] : [] };
      }
      if (sql.includes("SET result = $2::jsonb")) {
        job = { ...job, result: JSON.parse(values[1] as string) };
        return { rows: [] };
      }
      if (sql.includes("UPDATE pricing_bulk_reprice_jobs")) {
        job = {
          ...job,
          progress: JSON.parse(values[1] as string),
          result: JSON.parse(values[2] as string),
          errorMessage: values[3] as string,
        };
        return { rows: [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  const transaction = {
    query: async (sql: string, values: readonly unknown[]) =>
      /^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) ? { rows: [], command: sql } : db.query(sql, values),
    release: () => undefined,
  };
  const pool = { ...db, connect: async () => transaction };
  const runtime = createBulkRepriceIngestionRuntime({ db: pool as never });
  const onJobFailed = vi.fn();
  return {
    runtime,
    onJobFailed,
    claim,
    job: () => job,
    run: (apply: Apply, claimOwnerId = "worker_1") =>
      runtime.processNextBulkRepriceJob({
        claimOwnerId,
        claimTtlMs: 30_000,
        marketplaceListingGatewayForAccount: () => ({ applyBulkListingPriceUpdates: apply }),
        inventorySkuGatewayForAccount: () => ({ resolveSellerSkusToInventoryItems: async () => [] }),
        onJobFailed,
      }),
  };
}

const outcomes = () =>
  [...memory.rows.values()].sort((a, b) => a.rowNumber - b.rowNumber).map(({ outcome }) => outcome);
const messages = () => [...memory.rows.values()].map(({ errorMessage }) => errorMessage).join("\n");
const sum = (result: BulkRepriceJobResult | null | undefined) =>
  result ? result.applied + result.unchanged + result.failed + result.unconfirmed : null;

describe("bulk reprice rows without a known result", () => {
  beforeEach(() => memory.rows.clear());

  it("a lost connection leaves the sent rows unconfirmed and says the later rows were not sent", async () => {
    const { run, runtime, onJobFailed } = setup({ rows: 6, invalidRow: 3 });
    const lost = new Error("connect ECONNRESET 10.0.0.4:5432");
    expect(
      await run(async (body) => {
        if (body.updates.some(({ listingId }) => listingId === "lst_4")) throw lost;
        return applyAll(body);
      }),
    ).toBe(1);

    expect(outcomes()).toEqual(["applied", "applied", "failed", "unconfirmed", "failed", "failed"]);
    expect(memory.rows.get(3)?.errorMessage).toBe("Row is missing a new price.");
    expect(memory.rows.get(4)).toMatchObject({
      errorMessage: "We couldn't confirm this price. Check the listing before you upload it again.",
      resolvedListingId: "lst_4",
      previousPriceAmount: "10.00",
      requestedPriceAmount: "12.00",
    });
    expect(memory.rows.get(5)?.errorMessage).toBe(
      "We stopped before this row and didn't change its price. You can upload it again.",
    );
    const job = await runtime.getJob("job_1");
    expect(job).toMatchObject({
      status: "failed",
      progress: { phase: "failed", completed: 5, total: 6 },
      result: { applied: 2, unchanged: 0, failed: 3, unconfirmed: 1, total: 6 },
      errorMessage:
        "We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again.",
    });
    // The error's own text is only logged.
    expect(onJobFailed).toHaveBeenCalledExactlyOnceWith(lost, { jobId: "job_1" });
    expect(`${messages()}${JSON.stringify(job)}`).not.toContain("ECONNRESET");
  });

  it("a call that fails after Marketplace received it leaves its rows unconfirmed, not failed", async () => {
    const { run, runtime } = setup({ rows: 2 });
    const received: string[] = [];
    await run(async ({ updates }) => {
      received.push(...updates.map(({ listingId }) => listingId));
      throw new Error("Response lost after commit.");
    });
    expect(received).toEqual(["lst_1", "lst_2"]);
    expect(outcomes()).toEqual(["unconfirmed", "unconfirmed"]);
    expect((await runtime.getJob("job_1"))?.result).toEqual({
      applied: 0,
      unchanged: 0,
      failed: 0,
      unconfirmed: 2,
      total: 2,
    });
  });

  it("tries every wave and then ends the job as failed when one result stays unknown", async () => {
    const { run, runtime, onJobFailed } = setup({ rows: 4 });
    const apply = vi.fn<Apply>(async ({ updates }) => ({
      items: updates.map(({ listingId }) => ({ listingId, outcome: listingId === "lst_2" ? "unknown" : "applied" })),
    }));
    expect(await run(apply)).toBe(1);
    expect(apply).toHaveBeenCalledTimes(3);
    expect(outcomes()).toEqual(["applied", "unconfirmed", "applied", "applied"]);
    expect(await runtime.getJob("job_1")).toMatchObject({
      status: "failed",
      progress: { completed: 3, total: 4 },
      result: { applied: 3, unconfirmed: 1, total: 4 },
      errorMessage: "We couldn't confirm every price. Download the results to see which listings to check.",
    });
    expect(onJobFailed).not.toHaveBeenCalled();
  });

  it("a job taken over by another worker is left to that worker, whose results stand", async () => {
    const { run, runtime, claim, job, onJobFailed } = setup({ rows: 4 });
    expect(
      await run(async () => {
        claim("worker_2");
        throw new Error("Connection closed.");
      }),
    ).toBe(0);
    // It leaves behind only which listings it sent prices to.
    expect(outcomes()).toEqual(["unconfirmed", "unconfirmed"]);
    expect(memory.rows.get(1)?.resolvedListingId).toBe("lst_1");
    expect(job().status).toBe("running");
    expect(onJobFailed).not.toHaveBeenCalled();

    // The second claim cannot tell which rows the first worker sent, so a stop leaves all of them unconfirmed.
    expect(
      await run(async (body) => {
        if (body.updates.some(({ listingId }) => listingId === "lst_1")) return applyAll(body);
        throw new Error("Connection closed.");
      }),
    ).toBe(1);
    expect(outcomes()).toEqual(["applied", "applied", "unconfirmed", "unconfirmed"]);
    expect((await runtime.getJob("job_1"))?.result).toMatchObject({ applied: 2, unconfirmed: 2, total: 4 });
  });

  it("does not call a row unsent when an earlier worker may have reached it", async () => {
    const { run } = setup({ rows: 4, attempt: 2 });
    await run(async () => {
      throw new Error("Connection closed.");
    });
    expect(outcomes()).toEqual(["unconfirmed", "unconfirmed", "unconfirmed", "unconfirmed"]);
  });

  it("does not call a row unsent when another worker had the job before it was cancelled", async () => {
    const { run, runtime, claim } = setup({ rows: 4 });
    await run(async () => {
      claim("worker_2");
      await runtime.cancelJob("job_1", "acc_1");
      throw new Error("Connection closed.");
    });
    expect(outcomes()).toEqual(["unconfirmed", "unconfirmed", "unconfirmed", "unconfirmed"]);
  });

  it("a cancelled job shows sent rows as unconfirmed until the running wave reports them", async () => {
    const { run, runtime } = setup({ rows: 6 });
    let seen: BulkRepriceJob | undefined;
    expect(
      await run(async (body) => {
        if (body.updates[0]?.listingId === "lst_3") {
          seen = await runtime.cancelJob("job_1", "acc_1");
          expect(outcomes()).toEqual([
            "applied",
            "applied",
            "unconfirmed",
            "unconfirmed",
            "unconfirmed",
            "unconfirmed",
          ]);
        }
        return applyAll(body);
      }),
    ).toBe(0);
    expect(seen?.result).toEqual({ applied: 2, unchanged: 0, failed: 0, unconfirmed: 4, total: 6 });

    expect(outcomes()).toEqual(["applied", "applied", "applied", "applied", "failed", "failed"]);
    expect(memory.rows.get(5)?.errorMessage).toBe("Row was not processed because the bulk reprice job was cancelled.");
    const job = await runtime.getJob("job_1");
    expect(job?.result).toEqual({ applied: 4, unchanged: 0, failed: 2, unconfirmed: 0, total: 6 });
    // Cancelling again never takes a settled row back.
    expect((await runtime.cancelJob("job_1", "acc_1")).result).toEqual(job?.result);
  });

  it("keeps a row unconfirmed when the cancelled wave never learns its result", async () => {
    const { run, runtime } = setup({ rows: 2 });
    await run(async () => {
      await runtime.cancelJob("job_1", "acc_1");
      throw new Error("Response lost.");
    });
    expect(outcomes()).toEqual(["unconfirmed", "unconfirmed"]);
    expect(memory.rows.get(1)).toMatchObject({
      resolvedListingId: "lst_1",
      errorMessage: BULK_REPRICE_UNCONFIRMED_ROW,
    });
    expect(sum((await runtime.getJob("job_1"))?.result)).toBe(2);
  });

  it("a job cancelled before it started has no unconfirmed row", async () => {
    const { runtime } = setup({ rows: 2 });
    const job = await runtime.cancelJob("job_1", "acc_1");
    expect(outcomes()).toEqual(["failed", "failed"]);
    expect(job.result).toEqual({ applied: 0, unchanged: 0, failed: 2, unconfirmed: 0, total: 2 });
  });

  it("counts a result that arrives after the job ended", async () => {
    const { run, runtime } = setup({ rows: 1 });
    await run(async () => {
      throw new Error("Response lost.");
    });
    memory.rows.set(1, { ...memory.rows.get(1)!, outcome: "applied", errorMessage: null });
    expect(await runtime.getJob("job_1")).toMatchObject({
      progress: { completed: 1, total: 1 },
      result: { applied: 1, unconfirmed: 0, total: 1 },
    });
  });

  const settle = (rowNumber: number, outcome: "applied" | "failed") =>
    memory.rows.set(rowNumber, { ...memory.rows.get(rowNumber)!, outcome, errorMessage: null });
  const settledMessage = "Every price now has a result. Download the results to see what changed.";

  it("stops saying that prices are not confirmed once the last one has a result", async () => {
    const { run, runtime, job } = setup({ rows: 2 });
    await run(async ({ updates }) => ({
      items: updates.map(({ listingId }) => ({ listingId, outcome: "unknown" as const })),
    }));
    const unconfirmed = "We couldn't confirm every price. Download the results to see which listings to check.";
    settle(1, "applied");
    expect(await runtime.getJob("job_1")).toMatchObject({
      progress: { message: unconfirmed },
      errorMessage: unconfirmed,
    });
    settle(2, "failed");
    expect(await runtime.getJob("job_1")).toMatchObject({
      status: "failed",
      progress: { message: settledMessage },
      errorMessage: settledMessage,
    });
    // Only the read changes.
    expect(job().errorMessage).toBe(unconfirmed);
  });

  it.each([
    {
      end: "could not confirm its prices",
      apply: async ({ updates }) => ({
        items: updates.map(({ listingId }) => ({ listingId, outcome: "unknown" as const })),
      }),
      stored: /^We couldn't confirm every price\./,
    },
    {
      end: "stopped",
      apply: async () => {
        throw new Error("Response lost.");
      },
      stored: /^We couldn't finish updating these prices\./,
    },
  ] satisfies { end: string; apply: Apply; stored: RegExp }[])(
    "drops the failure text when a worker whose claim expired settles the job of one that $end",
    async ({ apply, stored }) => {
      const { run, runtime } = setup({ rows: 2 });
      let failed: BulkRepriceJob | null = null;
      const late = await run(async (body) => {
        // This worker's claim expires while Marketplace works; another one takes the job over and ends it.
        expect(await run(apply, "worker_2")).toBe(1);
        failed = await runtime.getJob("job_1");
        return applyAll(body);
      });
      expect(late).toBe(0);
      expect(failed).toMatchObject({
        status: "failed",
        progress: { message: expect.stringMatching(stored) },
        result: { unconfirmed: 2 },
        errorMessage: expect.stringMatching(stored),
      });
      expect(await runtime.getJob("job_1")).toMatchObject({
        status: "failed",
        progress: { completed: 2, total: 2, message: settledMessage },
        result: { applied: 2, failed: 0, unconfirmed: 0, total: 2 },
        errorMessage: settledMessage,
      });
    },
  );

  it("asks for the rest again after a stop only while a price was not changed", async () => {
    const { run, runtime } = setup({ rows: 2 });
    await run(async () => {
      throw new Error("Response lost.");
    });
    settle(1, "applied");
    settle(2, "failed");
    const stopped = expect.stringMatching(/^We couldn't finish updating these prices\./);
    expect(await runtime.getJob("job_1")).toMatchObject({ progress: { message: stopped }, errorMessage: stopped });
    settle(2, "applied");
    expect(await runtime.getJob("job_1")).toMatchObject({
      progress: { message: settledMessage },
      errorMessage: settledMessage,
    });
  });

  it("keeps saying that a job was cancelled when all its prices have a result", async () => {
    const { run, runtime } = setup({ rows: 2 });
    await run(async (body) => {
      await runtime.cancelJob("job_1", "acc_1");
      return applyAll(body);
    });
    expect(await runtime.getJob("job_1")).toMatchObject({
      progress: { message: "Cancelled by account." },
      result: { applied: 2, unconfirmed: 0 },
      errorMessage: "Bulk reprice job was cancelled by the seller.",
    });
  });
});
