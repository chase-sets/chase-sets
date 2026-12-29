import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createQueryEmbeddingBudget,
  QUERY_EMBEDDING_MAX_CONCURRENT,
  QUERY_EMBEDDING_MAX_PER_MINUTE,
} from "./query-embedding-budget";
import {
  createQueryEmbeddingCache,
  DEFAULT_QUERY_EMBEDDING_CACHE_MAX_ENTRIES,
  DEFAULT_QUERY_EMBEDDING_CACHE_TTL_MS,
  type QueryEmbeddingWaitObservation,
} from "./query-embedding-cache";

const pending = () => new Promise<readonly number[]>(() => {});

function budgeted(env: Readonly<Record<string, string>> = {}, timeoutMs?: number) {
  let time = 0;
  const cache = createQueryEmbeddingCache({
    timeoutMs,
    budget: createQueryEmbeddingBudget({ env, now: () => time }),
  });
  const load = vi.fn(async (_query: string) => [1] as readonly number[]);
  const outcomes: QueryEmbeddingWaitObservation["outcome"][] = [];
  return {
    cache,
    load,
    outcomes,
    passTime: (milliseconds: number) => {
      time += milliseconds;
    },
    ask: (query: string, loader: (query: string) => Promise<readonly number[]> = load) =>
      cache.getOrLoad({ model: "m", query, onWait: ({ outcome }) => outcomes.push(outcome) }, loader),
  };
}

describe("Discovery query embedding budget", () => {
  afterEach(() => vi.useRealTimers());

  it("asks for no more embeddings a minute than its limit, however many different searches arrive", async () => {
    const { ask, load, outcomes, passTime } = budgeted();
    for (let i = 0; i < QUERY_EMBEDDING_MAX_PER_MINUTE; i++) await ask(`search ${i}`);
    for (let i = 0; i < 200; i++) await expect(ask(`another ${i}`)).rejects.toThrow("limit");
    expect(load).toHaveBeenCalledTimes(QUERY_EMBEDDING_MAX_PER_MINUTE);
    expect(outcomes.filter((outcome) => outcome === "over-limit")).toHaveLength(200);

    passTime(60_000);
    await expect(ask("another 0")).resolves.toEqual([1]);
    expect(load).toHaveBeenCalledTimes(QUERY_EMBEDDING_MAX_PER_MINUTE + 1);
  });

  it("answers a repeated search from the cache after the limit is reached", async () => {
    const { ask, load, outcomes } = budgeted({
      CHASE_SETS_RATE_LIMIT_DISCOVERY_SEARCH_QUERY_EMBEDDING_MAX: "1",
    });
    await ask("one");
    await expect(ask("two")).rejects.toThrow("limit");
    await expect(ask(" ONE ")).resolves.toEqual([1]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(outcomes).toEqual(["loaded", "over-limit", "cache-hit"]);
  });

  it("asks for a few at once, lets the same search join, and does not count a refused one", async () => {
    const { ask, load, outcomes } = budgeted({
      CHASE_SETS_RATE_LIMIT_DISCOVERY_SEARCH_QUERY_EMBEDDING_MAX: String(QUERY_EMBEDDING_MAX_CONCURRENT + 1),
    });
    const finish: ((value: readonly number[]) => void)[] = [];
    const slow = vi.fn(() => new Promise<readonly number[]>((resolve) => finish.push(resolve)));
    const running = Array.from({ length: QUERY_EMBEDDING_MAX_CONCURRENT }, (_, i) => ask(`slow ${i}`, slow));
    await vi.waitFor(() => expect(slow).toHaveBeenCalledTimes(QUERY_EMBEDDING_MAX_CONCURRENT));
    for (let i = 0; i < 10; i++) await expect(ask(`refused ${i}`)).rejects.toThrow("limit");
    const joined = ask("slow 0", slow);
    for (const resolve of finish) resolve([2]);
    await expect(Promise.all([...running, joined])).resolves.toHaveLength(QUERY_EMBEDDING_MAX_CONCURRENT + 1);
    expect(outcomes).toContain("joined");

    // The ten refused while others ran took nothing from the minute: its last request is still there.
    await expect(ask("refused 0")).resolves.toEqual([1]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each(["error", "timeout"] as const)("gives its place back after a provider %s", async (kind) => {
    vi.useFakeTimers();
    const { ask } = budgeted({}, 250);
    const failing = () => (kind === "error" ? Promise.reject(new Error("provider")) : pending());
    for (let round = 0; round < 3; round++) {
      const settled = Promise.allSettled(
        Array.from({ length: QUERY_EMBEDDING_MAX_CONCURRENT }, (_, i) => ask(`failing ${round} ${i}`, failing)),
      );
      await vi.advanceTimersByTimeAsync(250);
      for (const result of await settled) {
        expect(result.status === "rejected" && String(result.reason)).not.toContain("limit");
      }
    }
    await expect(ask("after")).resolves.toEqual([1]);
  });

  it("cannot fill the cache before its entries expire", () => {
    const loadsPerLifetime = QUERY_EMBEDDING_MAX_PER_MINUTE * (DEFAULT_QUERY_EMBEDDING_CACHE_TTL_MS / 60_000);
    expect(loadsPerLifetime).toBeLessThan(DEFAULT_QUERY_EMBEDDING_CACHE_MAX_ENTRIES);
  });
});
