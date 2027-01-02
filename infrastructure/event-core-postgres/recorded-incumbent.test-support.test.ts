import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixedEventIdentity, openRecordedIncumbent } from "./recorded-incumbent.test-support";
import type { PgTransactionalPool } from "./types";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "recorded-incumbent-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const file = () => join(folder, "pages-native-runner-parity.db.recorded.txt");
const pool = (answer: (sql: string, values: readonly unknown[]) => unknown[]): PgTransactionalPool =>
  ({
    connect: async () => {
      throw new Error("not in this test");
    },
    query: async (sql: string, values: readonly unknown[] = []) => {
      const rows = answer(sql, values);
      return { rows, rowCount: /^\s*select/iu.test(sql) ? rows.length : 2 };
    },
  }) as unknown as PgTransactionalPool;

type Page = Record<string, unknown>;
/** A spec of two passes over a page table. */
async function spec(
  mode: string,
  major: number,
  {
    made = { id: "a", at: new Date(0), raw: Buffer.from("x"), count: 1n, none: null } as Page,
    fixture = "one",
    types = ["page.made"],
    steps = ["a", "b"],
    utc = true,
  } = {},
) {
  let pages: Page[] = [];
  const ran: string[] = [];
  const kept = await openRecordedIncumbent({
    spec: pathToFileURL(join(folder, "pages-native-runner-parity.db.test.ts")).href,
    major,
    mode,
    source: pool((sql) =>
      sql.includes("timezone")
        ? [{ utc }]
        : sql.includes("md5")
          ? [{ events: "1", digest: fixture }]
          : [{ type: "page.made", events: "1" }],
    ),
    incumbent: pool((sql) => (sql.startsWith("SELECT") ? pages : [])),
  });
  const seen: unknown[] = [];
  for (const step of steps) {
    seen.push(
      await kept.ran(step, async () => {
        ran.push(step);
        // Inside a run the runner's own statements are not the spec's.
        await kept.pool.query("UPDATE pages SET count=1");
        pages = [...pages, { ...made, id: step }];
        return { processed: pages.length, note: undefined };
      }),
    );
    seen.push((await kept.pool.query("SELECT * FROM pages ORDER BY id")).rows);
  }
  seen.push((await kept.pool.query("DELETE FROM pages WHERE id=$1", ["a"])).rowCount);
  await kept
    .ran("refused", () => Promise.reject(new Error("no such page")))
    .catch((error: Error) => seen.push(error.message));
  await kept.finish(types);
  return { seen, ran };
}

describe("a recorded incumbent", () => {
  it("answers a native run with what both servers wrote", async () => {
    const two = await spec("", 18);
    expect(existsSync(file())).toBe(false);
    await spec("write", 16);
    await expect(spec("alone", 16)).rejects.toThrow("recorded on PostgreSQL 16 only");
    await spec("write", 18);
    // Another checkout's line ends are no difference.
    writeFileSync(file(), readFileSync(file(), "utf8").replaceAll("\n", "\r\n"));
    for (const major of [16, 18]) {
      const one = await spec("alone", major);
      expect(one.ran).toEqual([]);
      expect(one.seen).toEqual(two.seen);
    }
    expect(two.ran).toEqual(["a", "b"]);
  });

  it("writes each row once, in lines that can be read", async () => {
    await spec("write", 16);
    await spec("write", 18);
    const row = (id: string) =>
      `  {"id":"${id}","at":{"$":"date","is":"1970-01-01T00:00:00.000Z"},"raw":{"$":"bytes","is":"78"},"count":{"$":"bigint","is":"1"},"none":null}`;
    expect(readFileSync(file(), "utf8").replace(/ [0-9a-f]{8}$/gmu, " #")).toBe(
      [
        "# What TypeScript did in pages-native-runner-parity.db.test.ts. Written by that spec, not by hand.",
        "postgres 16 18",
        "event page.made 1",
        "",
        "## a, after 1 events one",
        '  {"processed":1,"note":{"$":"undefined"}}',
        "select pages #",
        row("a"),
        "",
        "## b, after 1 events one",
        '  {"processed":2,"note":{"$":"undefined"}}',
        "select pages #",
        "  = 1-1",
        row("b"),
        "delete pages #",
        "  changed 2",
        "",
        "## refused, after 1 events one",
        '  threw "no such page"',
        "",
      ].join("\n"),
    );
  });

  it("refuses a file that is not what TypeScript does now", async () => {
    await spec("write", 16);
    await expect(spec("write", 18, { made: { id: "a", at: 1 } })).rejects.toThrow(/has, in a, after 1 events one:/u);
    await spec("write", 18);
    await expect(spec("", 18, { made: { id: "a", at: 1 } })).rejects.toThrow("record it again");
    await spec("", 18);
  });

  it("tells a changed fixture as one", async () => {
    await spec("write", 16);
    await spec("write", 18);
    await expect(spec("alone", 18, { fixture: "two" })).rejects.toThrow(
      'where the spec has "## a, after 1 events two"',
    );
    await expect(spec("alone", 18, { steps: ["a", "b", "c"] })).rejects.toThrow('where the spec has "## c');
    await expect(spec("alone", 18, { steps: ["a"] })).rejects.toThrow('The record has "## b');
  });

  it("holds every event type, in UTC and under one name for each run", async () => {
    await expect(spec("write", 18, { types: ["page.made", "page.gone"] })).rejects.toThrow("no event of page.gone");
    await expect(spec("write", 18, { utc: false })).rejects.toThrow("UTC");
    await expect(spec("write", 18, { steps: ["a", "a"] })).rejects.toThrow('"a" cannot name another run');
    await expect(spec("both", 18)).rejects.toThrow("write, alone or not set");
    await expect(spec("alone", 18)).rejects.toThrow("nothing was recorded");
    expect(existsSync(file())).toBe(false);
  });

  it("gives events the same ids and times on every run", () => {
    const { createEventId, now } = fixedEventIdentity();
    expect([createEventId(), createEventId(), now(), now()]).toEqual([
      "evt_00000000000000000000000001",
      "evt_00000000000000000000000002",
      "2026-07-01T00:00:00.000Z",
      "2026-07-01T00:00:01.000Z",
    ]);
  });
});
