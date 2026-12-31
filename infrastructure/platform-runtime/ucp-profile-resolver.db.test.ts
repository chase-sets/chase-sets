import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { platformUcpRuntimeSchemaSql, UCP_VERSION } from "./ucp";
import { createUcpProfileResolver } from "./ucp-profile-resolver";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
const profile = { ucp: { version: UCP_VERSION, services: {}, payment_handlers: {}, capabilities: {} } };
const request = (address: string) =>
  new Request("https://marketplace.example/ucp/v1/catalog/search", { headers: { "X-Forwarded-For": address } });

describe("kept UCP platform profiles", () => {
  let pools: Readonly<Record<"control", PgTransactionalPool>>;

  beforeAll(async () => {
    if (!adminDatabaseUrl) throw new Error("TEST_DATABASE_URL is required for UCP profile DB tests.");
    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, ["control"], "ucp_profiles");
    await ensureMultiContextTestDatabases(adminDatabaseUrl, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.control.query(platformUcpRuntimeSchemaSql);
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  /** Row 1 expires first. A negative offset is in the past. */
  const keep = (prefix: string, rows: number, offset: string) =>
    pools.control.query(
      `INSERT INTO platform_ucp_agent_profiles (profile_url, profile, fetched_at, expires_at)
       SELECT 'https://platform.example/' || $1::text || '-' || value, $2::jsonb, now(),
              now() + $4::interval + value * interval '1 millisecond'
       FROM generate_series(1, $3::integer) AS fixture(value)`,
      [prefix, JSON.stringify(profile), rows, offset],
    );
  const kept = async (prefix: string) =>
    (
      await pools.control.query<{ profile_url: string }>(
        "SELECT profile_url FROM platform_ucp_agent_profiles WHERE profile_url LIKE $1 ORDER BY expires_at",
        [`https://platform.example/${prefix}%`],
      )
    ).rows.map((row) => row.profile_url.slice("https://platform.example/".length));
  const resolver = () =>
    createUcpProfileResolver({
      db: pools.control,
      lookup: async () => [{ address: "8.8.8.8", family: 4 }],
      fetch: async () => Response.json(profile),
    });

  it("removes the longest expired profiles in bounded steps when it keeps a new one", async () => {
    await keep("old", 150, "-1 hour");
    await keep("live", 3, "4 minutes");
    const resolve = resolver();
    expect(await resolve("https://platform.example/new", request("203.0.113.1"))).toMatchObject({ ok: true });
    expect(await kept("old")).toEqual(Array.from({ length: 50 }, (_, index) => `old-${index + 101}`));
    expect(await resolve("https://platform.example/newer", request("203.0.113.1"))).toMatchObject({ ok: true });
    expect(await kept("old")).toEqual([]);
    expect(await kept("live")).toHaveLength(3);
    expect(await kept("new")).toEqual(["new", "newer"]);
  });

  it("answers without keeping the profile while 1,000 others are in use, and removes none of them", async () => {
    await keep("live", 1_000, "4 minutes");
    const resolve = resolver();
    expect(await resolve("https://platform.example/new", request("203.0.113.1"))).toMatchObject({ ok: true });
    expect(await kept("live")).toHaveLength(1_000);
    expect(await kept("new")).toEqual([]);
  });

  it("makes room from expired profiles at the limit and renews one of them in place", async () => {
    await keep("live", 998, "4 minutes");
    await keep("old", 2, "-1 hour");
    const resolve = resolver();
    expect(await resolve("https://platform.example/old-2", request("203.0.113.1"))).toMatchObject({ ok: true });
    expect(await kept("old")).toEqual(["old-2"]);
    expect(await resolve("https://platform.example/new", request("203.0.113.1"))).toMatchObject({ ok: true });
    expect(await kept("")).toHaveLength(1_000);
    expect(await kept("new")).toEqual(["new"]);
  });
});
