import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as authModule } from "../../../index";
import { createAuthRateLimitPair } from "../api/rate-limits";
import { attemptCountKey, countAttempts, uncountAttempts } from "./attempt-counts";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const WINDOW = 5 * 60 * 1000;
const person = { surface: "auth.test.person", key: "email:buyer@example.test", windowMs: WINDOW };
const address = { surface: "auth.test.address", key: "203.0.113.7", windowMs: 2 * WINDOW };

describeDb("Auth attempts counted in the shared database", () => {
  // Two pools stand for two API processes: neither can see what the other holds in memory.
  let first: PgTransactionalPool;
  let second: PgTransactionalPool;
  const opened: Readonly<Record<"auth", PgTransactionalPool>>[] = [];

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["auth"], "auth_attempt_counts");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    opened.push(createMultiContextTestPools(urls), createMultiContextTestPools(urls));
    [first, second] = opened.map((pools) => pools.auth) as [PgTransactionalPool, PgTransactionalPool];
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ auth: first });
    await bootstrapContextDatabase(authModule, first);
  });
  afterAll(async () => {
    for (const pools of opened) await closeMultiContextTestPools(pools);
  });

  async function stored() {
    const { rows } = await first.query<{ limit_key: string; attempts: number }>(
      "SELECT limit_key, attempts FROM auth_attempt_counts ORDER BY limit_key",
    );
    return rows;
  }

  function endWindow(key: Readonly<{ surface: string; key: string }>) {
    return first.query("UPDATE auth_attempt_counts SET resets_at = now() - interval '1 second' WHERE limit_key = $1", [
      attemptCountKey(key),
    ]);
  }

  it("counts every attempt made at the same moment from two processes, in either key order", async () => {
    const counts = await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        index % 2 === 0 ? countAttempts(first, [person, address]) : countAttempts(second, [address, person]),
      ),
    );

    const seen = (at: (index: number) => number) =>
      counts.map((pair, index) => pair[at(index)]!.attempts).sort((left, right) => left - right);
    const eachOnce = Array.from({ length: 40 }, (_, index) => index + 1);
    expect(seen((index) => index % 2)).toEqual(eachOnce);
    expect(seen((index) => 1 - (index % 2))).toEqual(eachOnce);
  });

  it("loses no count when attempts are taken back while others are counted", async () => {
    for (let attempt = 0; attempt < 20; attempt++) await countAttempts(first, [person, address]);
    const taken = [address, person].map((key) => ({ ...key, max: 1000 }));
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        index % 2 === 0 ? countAttempts(first, [person, address]) : uncountAttempts(second, taken),
      ),
    );
    expect((await stored()).map((row) => row.attempts)).toEqual([20, 20]);
  });

  it("lets through no more guesses than the limit when they arrive together at two processes", async () => {
    const limits = createAuthRateLimitPair({
      identifier: { surface: "auth.test.guesses", rule: { max: 5, windowMs: WINDOW } },
      ip: { surface: "auth.test.guesses-ip", rule: { max: 100, windowMs: WINDOW } },
    });
    const request = new Request("https://marketplace.test", { headers: { "x-forwarded-for": "203.0.113.8" } });

    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, index) => limits.check(index % 2 ? first : second, request, "email:a@b.test")),
    );

    expect(answers.filter((answer) => answer === null)).toHaveLength(5);
    const refused = answers.find((answer) => answer !== null)!;
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(WINDOW / 1000 - 60);
  });

  it("starts again when the window ends, without moving the end while it runs", async () => {
    await countAttempts(first, [person]);
    await first.query("UPDATE auth_attempt_counts SET resets_at = now() + interval '30 seconds'");
    const [running] = await countAttempts(first, [person]);
    expect(running!.attempts).toBe(2);
    expect(running!.retryAfterSeconds).toBeLessThanOrEqual(30);

    await endWindow(person);
    const [restarted] = await countAttempts(second, [person]);
    expect(restarted!.attempts).toBe(1);
    expect(restarted!.retryAfterSeconds).toBeGreaterThan(30);
  });

  it("takes back one attempt that was let through, and none of those that were refused", async () => {
    for (let attempt = 0; attempt < 7; attempt++) await countAttempts(first, [person, address]);

    await uncountAttempts(second, [
      { ...person, max: 5 },
      { ...address, max: 10 },
    ]);

    const [personCount, addressCount] = await countAttempts(first, [person, address]);
    expect(personCount!.attempts).toBe(5);
    expect(addressCount!.attempts).toBe(7);
    await uncountAttempts(first, [{ surface: "auth.test.never-counted", key: "x", max: 5 }]);
  });

  it("stores no readable email or address, and clears windows that ended as new ones start", async () => {
    await countAttempts(first, [person, address]);
    expect(JSON.stringify(await stored())).not.toMatch(/buyer|203\.0/);

    await endWindow(person);
    await countAttempts(first, [{ ...person, key: "email:someone-else@example.test" }]);

    const keys = (await stored()).map((row) => row.limit_key);
    expect(keys).toHaveLength(2);
    expect(keys).not.toContain(attemptCountKey(person));
    expect(keys).toContain(attemptCountKey(address));
  });
});
