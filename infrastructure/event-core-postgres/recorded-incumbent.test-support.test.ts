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
const pool = (answer: (sql: string) => unknown[], changed: (sql: string) => number = () => 1): PgTransactionalPool =>
  ({
    connect: async () => {
      throw new Error("not in this test");
    },
    query: async (sql: string) => {
      const rows = answer(sql);
      return { rows, rowCount: /^\s*select/iu.test(sql) ? rows.length : changed(sql) };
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
    gone = false,
  } = {},
) {
  let pages: Page[] = [];
  const nativePages: Page[] = [];
  const ran: string[] = [];
  let left = 2;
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
    native: pool((sql) => {
      if (!sql.startsWith("SELECT")) throw new Error("the record changes nothing natively");
      return [...nativePages];
    }),
    ...(gone
      ? {}
      : {
          incumbent: pool(
            (sql) => (sql.startsWith("SELECT") ? pages : []),
            (sql) => (sql.startsWith("DELETE") ? left-- : 1),
          ),
        }),
  });
  const seen: unknown[] = [];
  for (const step of steps) {
    nativePages.push({ ...made, id: step });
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
  for (let again = 0; again < 2; again++)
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

  it("keeps what several statements in one text changed, and refuses their rows", async () => {
    const both = async (mode: string, major: number, rows: unknown[] = []) => {
      const kept = await openRecordedIncumbent({
        spec: pathToFileURL(join(folder, "pages-native-runner-parity.db.test.ts")).href,
        major,
        mode,
        source: pool((sql) => (sql.includes("timezone") ? [{ utc: true }] : [{ type: "a", events: "1", digest: "x" }])),
        native: pool(() => []),
        incumbent: {
          ...pool(() => []),
          query: async () => [
            { rows: [], rowCount: 2 },
            { rows, rowCount: 1 },
          ],
        } as unknown as PgTransactionalPool,
      });
      const { rowCount } = await kept.pool.query("INSERT INTO pages VALUES (1); INSERT INTO notes VALUES (1)");
      await kept.finish(["a"]);
      return rowCount;
    };
    for (const [mode, major] of [
      ["write", 16],
      ["write", 18],
      ["alone", 18],
    ] as const)
      expect(await both(mode, major)).toBe(3);
    await expect(both("", 16, [{ id: 1 }])).rejects.toThrow("returns rows by itself");
  });

  it("writes each row once, in lines that can be read", async () => {
    await spec("write", 16);
    await spec("write", 18);
    const row = (id: string) =>
      `  {"id":"${id}","at":{"$":"date","is":"1970-01-01T00:00:00.000Z"},"raw":{"$":"bytes","is":"78"},"count":{"$":"bigint","is":"1"},"none":null}`;
    expect(readFileSync(file(), "utf8").replace(/ [0-9a-f]{8}$/gmu, " #")).toBe(
      [
        "# What pages-native-runner-parity.db.test.ts has to leave behind. Written by that spec.",
        "from TypeScript on PostgreSQL 16 18",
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
        "delete pages #",
        "  changed 1",
        "",
        "## refused, after 1 events one",
        '  threw "no such page"',
        "",
        "## end, after 1 events one",
        "  null",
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
    // A whole record gives way to a new one, which is half until the other server has met it.
    await spec("write", 18, { made: { id: "a", at: 1 } });
    await expect(spec("alone", 18)).rejects.toThrow("recorded on PostgreSQL 18 only");
    await expect(spec("write", 16)).rejects.toThrow("PostgreSQL 18 wrote it");
    await spec("write", 16, { made: { id: "a", at: 1 } });
    await spec("alone", 16);
  });

  it("is recorded from the native side once TypeScript is gone", async () => {
    await spec("write", 16);
    await spec("write", 18);
    const old = readFileSync(file(), "utf8");
    // It always runs alone then, and what has not changed stays TypeScript's.
    const before = await spec("", 18, { gone: true });
    expect(before.ran).toEqual([]);
    await spec("write", 18, { gone: true });
    expect(readFileSync(file(), "utf8")).toBe(old);

    const change = { gone: true, made: { id: "a", at: 1 } as Page, fixture: "two", steps: ["a", "b", "c"] };
    await expect(spec("", 18, change)).rejects.toThrow("read the diff");
    await spec("write", 16, change);
    await expect(spec("", 18, change)).rejects.toThrow("recorded on PostgreSQL 16 only");
    await spec("write", 18, change);
    const after = await spec("", 16, change);
    expect(readFileSync(file(), "utf8")).toContain("from the native side on PostgreSQL 16 18\n");
    // Results of earlier runs are kept, and a new run has none.
    expect([0, 2, 4].map((at) => after.seen[at])).toEqual([before.seen[0], before.seen[2], null]);
    expect(after.seen[5]).toEqual(["a", "b", "c"].map((id) => ({ id, at: 1 })));
    expect(after.seen.slice(6)).toEqual([2, 1, "no such page"]);
  });

  it("takes the result of a new run that was put into the file before", async () => {
    await spec("write", 16);
    // Half a record is made whole by the native side, which then vouches for it.
    await spec("write", 18, { gone: true });
    const half = readFileSync(file(), "utf8");
    expect(half).toContain("from the native side on PostgreSQL 16 18\n");
    writeFileSync(file(), half.replace("## end", '## c\n  {"processed":3}\n\n## end'));
    const change = { gone: true, steps: ["a", "b", "c"] };
    for (const major of [16, 18]) expect((await spec("write", major, change)).seen[4]).toEqual({ processed: 3 });
    expect(readFileSync(file(), "utf8")).toContain('## c, after 1 events one\n  {"processed":3}\n');
    expect((await spec("", 18, change)).seen[4]).toEqual({ processed: 3 });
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
    await expect(spec("write", 18, { steps: ["end"] })).rejects.toThrow('"end" cannot name another run');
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
