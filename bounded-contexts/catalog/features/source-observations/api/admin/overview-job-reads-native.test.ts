import { execFileSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
  executeMatchedJobRead,
  fixtureDatabase,
  jobReadParityConfig,
} from "./overview-job-reads-db-parity.test-support";
import { canonicalJobRead, jobReadCases, readIncumbent } from "./overview-job-reads-native.test-support";

const binary = process.env.CATALOG_OVERVIEW_JOB_READS_PARITY_BINARY;

it("fails closed on incomplete, remote, ordinary-port and aliased database opt-ins", () => {
  const secret = "a".repeat(64);
  const nonce = "b".repeat(64);
  const executable = resolve("synthetic-rust-fixture");
  const url = `postgresql://${fixtureDatabase}:${secret}@127.0.0.1:49817/${fixtureDatabase}`;
  const refusal = "Expected complete disposable Catalog overview job-read parity opt-in.";
  expect(jobReadParityConfig(undefined, undefined, executable)).toBeUndefined();
  expect(jobReadParityConfig(url, nonce, executable)).toEqual({
    url,
    marker: `catalog-overview-job-reads-parity:${nonce}`,
    binary: executable,
  });
  for (const unsafe of [
    url.replace("127.0.0.1", "localhost"),
    url.replace("127.0.0.1", "[::1]"),
    url.replace("127.0.0.1", "example.test"),
    url.replace("49817", "5432"),
    url.replace("49817", "65536"),
    url.replace(`/${fixtureDatabase}`, "/wrong"),
    url.replace(`//${fixtureDatabase}:`, "//postgres:"),
    `${url}?sslmode=disable`,
  ]) {
    expect(() => jobReadParityConfig(unsafe, nonce, executable)).toThrow(refusal);
  }
  expect(() => jobReadParityConfig(url, undefined, executable)).toThrow(refusal);
  expect(() => jobReadParityConfig(undefined, nonce, executable)).toThrow(refusal);
  expect(() => jobReadParityConfig(url, nonce, "relative")).toThrow(refusal);
});

it("only executes the incumbent SELECT after the entire Rust statement and typed bindings match", async () => {
  const { statement } = await readIncumbent(jobReadCases[1]);
  const execute = vi.fn(async () => ["disposable rows"]);
  for (const mismatch of [
    { ...statement, sql: statement.sql.replace("LIMIT $5", "LIMIT ($5 + 1)") },
    { ...statement, sql: `${statement.sql}; SELECT 1` },
    { ...statement, values: [...statement.values.slice(0, 4), "51"] },
    { ...statement, values: [statement.values[0], statement.values[1], "wrong-account", "usr_fixture", 51] },
    { ...statement, extra: "not part of a statement" },
  ]) {
    await expect(executeMatchedJobRead(mismatch, statement, execute)).rejects.toThrow("different SQL or bindings");
  }
  expect(execute).not.toHaveBeenCalled();
  const observed = { ...statement, sql: statement.sql.replace(/\s+/g, " ") };
  await expect(executeMatchedJobRead(observed, statement, execute)).resolves.toEqual(["disposable rows"]);
  expect(execute).toHaveBeenCalledExactlyOnceWith(statement);
});

it("uses the incumbent Catalog job store and serializer for active and recent reads", async () => {
  const [recent, active, complete, empty] = await Promise.all(jobReadCases.map(readIncumbent));
  expect(recent?.statement.values).toEqual([
    ["import", "reapply", "extension-set-names", "extension-sealed-products"],
    "tnt_fixture",
    "acc_fixture",
    "usr_fixture",
    50,
  ]);
  expect(recent?.body).toMatchObject([
    { jobId: "latest", operatorStatus: "running" },
    { jobId: "stale", operatorStatus: "stale" },
    { jobId: "cancelled", operatorStatus: "cancelled" },
    { jobId: "partial", operatorStatus: "partial" },
    { jobId: "legacy-json", reapplyProfileMode: "current-active-profile" },
    { jobId: "extension", operatorStatus: "running", scope: { setName: "  Keep exactly  " } },
  ]);
  expect(active?.statement.values).toEqual([["import", "reapply"], "tnt_fixture", "acc_fixture", "usr_fixture", 51]);
  expect(active?.body).toMatchObject({ completeness: "incomplete" });
  const activeBody = active?.body;
  expect(activeBody && "items" in activeBody ? activeBody.items : []).toHaveLength(49);
  expect(complete?.body).toMatchObject({ completeness: "complete", items: [{ jobId: "only" }] });
  expect(empty?.body).toEqual([]);
  expect(JSON.stringify(recent?.body)).not.toMatch(/foreign-|missing-owner|hidden-worker/);
});

it.skipIf(binary === undefined)("matches Rust scoped SELECTs, typed bindings and normalized public jobs", async () => {
  if (!binary || !isAbsolute(binary))
    throw new Error("Expected an absolute Catalog overview job reads parity binary path.");
  const result = JSON.parse(
    execFileSync(binary, [], {
      input: JSON.stringify(jobReadCases),
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 512 * 1024,
    }),
  ) as Parameters<typeof canonicalJobRead>[0][];
  const expected = await Promise.all(jobReadCases.map(readIncumbent));
  expect(result.map(canonicalJobRead)).toStrictEqual(expected.map(canonicalJobRead));
});
