import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { pruneExpiredRealtimePatchesWithAdvisoryLock } from "@chase-sets/platform-runtime/realtime";
import { NATIVE_JOBS, nativeJobStandsAlone, type NativeJobName } from "../src/native-jobs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const host = read("../native/src/projections/realtime_outbox.rs");
const squeezed = (sql: string) =>
  sql
    .replace(/\s+/gu, " ")
    .replaceAll(/(?<=\() | (?=\))/gu, "")
    .trim();
const statement = squeezed(/const PRUNE: &str = "([^"]+)";/u.exec(host)![1]!);
const jobs = (Object.keys(NATIVE_JOBS) as NativeJobName[]).filter(nativeJobStandsAlone);
const SUFFIX = ".realtime-outbox-cleanup";

describe("native realtime outbox cleanup", () => {
  it("takes the lock of the platform API's own cleanup and moves the same watermark", async () => {
    const sent: { sql: string; values: readonly unknown[] }[] = [];
    const query = async (sql: string, values: readonly unknown[] = []) => {
      sent.push({ sql: squeezed(sql), values });
      return { rows: [], rowCount: 0 };
    };
    await pruneExpiredRealtimePatchesWithAdvisoryLock({ query } as unknown as PgQueryable);
    expect(sent).toHaveLength(1);
    const [{ sql, values }] = sent as [(typeof sent)[number]];
    const lock = /const TURN: i64 = ([\d_]+);/u.exec(host)![1]!.replaceAll("_", "");
    expect(values).toEqual([lock]);
    expect(sql).toContain("SELECT pg_try_advisory_xact_lock($1::bigint)");
    expect(statement).toContain("SELECT pg_try_advisory_xact_lock($1)");

    const watermark = (text: string) => text.slice(text.indexOf("watermark AS"), text.indexOf("SELECT COUNT(*)"));
    expect(watermark(sql)).toContain("INSERT INTO realtime_projection_outbox_retention");
    expect(watermark(statement)).toBe(watermark(sql));
    for (const shared of ["DELETE FROM realtime_projection_outbox ", "WHERE expires_at <= now()"]) {
      expect(sql).toContain(shared);
      expect(statement).toContain(shared);
    }
  });

  it("has a job for every context with an outbox, as often as the platform API cleans up", () => {
    const contexts = new URL("../../../bounded-contexts/", import.meta.url);
    const owners = readdirSync(contexts, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .filter(({ name }) => /^ {2}realtime: \{/mu.test(read(`../../../bounded-contexts/${name}/index.ts`)))
      .map(({ name }) => name)
      .sort();
    expect(owners).toContain("pricing");
    expect(jobs).toEqual(owners.map((context) => context + SUFFIX));

    const every = /"REALTIME_RETENTION_PRUNE_INTERVAL_MS", ([\d_]+)\)/u.exec(read("../../platform-api/src/config.ts"));
    const intervalMs = Number(every![1]!.replaceAll("_", ""));
    for (const name of jobs)
      expect(NATIVE_JOBS[name]).toEqual({
        targetContextName: name.slice(0, -SUFFIX.length),
        intervalMs,
        long: true,
        standalone: true,
      });
  });
});
