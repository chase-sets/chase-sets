import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

const maxFrameBytes = 2 * 1024 * 1024;
const source = new URL("./item-page-backend/src/", import.meta.url);
const fixedSelects = [
  ["item_page.sql", "ad4152ecb1a01334e45be3651255a5a8dd51c47a689ae4bc7a2ba925db35ffc8"],
  ["sql/market_summary.sql", "95fff72cb27869a908877d9f75c51f23ad231e05a806cebfb4d170be29afb059"],
  ["sql/listing_window.sql", "4c4a5039c0c90d5c45a579653dcbed3d8462222cebc3ce9e766e949039c6c9eb"],
  ["sql/offer_window.sql", "b6b678038dc3b87460706c986823aaba3495ebb59b489c9e73ee8527e7bfd006"],
  ["sql/product_listings.sql", "7be29f05410f979c1081e3ecd9352c8ba5f4c3c539403507330adb5a9c9a15c7"],
  ["sql/product_offers.sql", "aadab94a309bf462ac045a706ee63ebfcaefc66bb2d06d351995d1b5522548f7"],
  ["sql/contents.sql", "0a6df27196eb59f6f4bbe3d02cf89976daed06332278f52f5aeba5f67d9a0fe7"],
  ["sql/included_in.sql", "2f38a34ad9109fb802e89e62cbae1e5ee00e3b165961e827fd274a96a1473f6a"],
] as const;

type Scope = Readonly<{ itemReference: string; catalogItemId: string | null }>;

export function itemPageFixturePlan({ itemReference, catalogItemId }: Scope) {
  return fixedSelects.slice(0, catalogItemId === null ? 1 : fixedSelects.length).map(([path, digest], index) => {
    const sql = readFileSync(new URL(path, source), "utf8").replaceAll("\r\n", "\n");
    if (createHash("sha256").update(sql).digest("hex") !== digest) {
      throw new Error("Reviewed item-page fixture statement changed.");
    }
    return {
      sql,
      params: [index === 0 ? itemReference : catalogItemId!],
      rankEpoch: path === "sql/listing_window.sql" || path === "sql/offer_window.sql",
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function checkItemPageFixtureSelect(
  expected: ReturnType<typeof itemPageFixturePlan>[number] | undefined,
  frame: unknown,
) {
  if (
    !expected ||
    !isRecord(frame) ||
    Object.keys(frame).length !== 3 ||
    frame.kind !== "query" ||
    typeof frame.sql !== "string" ||
    frame.sql.replaceAll("\r\n", "\n") !== expected.sql ||
    !Array.isArray(frame.params) ||
    frame.params.length !== 1 ||
    frame.params[0] !== expected.params[0]
  ) {
    throw new Error("Refused unexpected item-page fixture statement or bindings.");
  }
  // Execute the independently pinned source bytes and expected binding, not the child's frame.
  return expected;
}

export function decodeItemPageRankEpoch(row: Record<string, unknown>) {
  const text = row.rank_created_at_ms;
  // node-postgres returns bigint as text; the fixture only adapts the private rank column.
  if (typeof text !== "string" || !/^-?[0-9]+$/.test(text)) {
    throw new Error("Invalid item-page fixture rank epoch.");
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || Math.abs(value) > 8_640_000_000_000_000) {
    throw new Error("Invalid item-page fixture rank epoch.");
  }
  // The incumbent sorts the original PostgreSQL text via Date, not an epoch.
  // Refuse divergence rather than letting a fixture credit accidentally equal output.
  if (typeof row.created_at !== "string" || new Date(row.created_at).getTime() !== value) {
    throw new Error("Item-page fixture rank epoch differs from the incumbent.");
  }
  return { ...row, rank_created_at_ms: value };
}

export async function* itemPageFixtureFrames(stream: AsyncIterable<Buffer>) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset);
      const segment = chunk.subarray(offset, end === -1 ? undefined : end);
      size += segment.length;
      if (size >= maxFrameBytes) throw new Error("Oversized item-page fixture frame.");
      if (segment.length !== 0) parts.push(segment);
      if (end === -1) break;
      let parsed: unknown;
      try {
        parsed = JSON.parse(decoder.decode(Buffer.concat(parts, size))) as unknown;
      } catch {
        throw new Error("Invalid item-page fixture frame.");
      }
      parts = [];
      size = 0;
      yield parsed;
      offset = end + 1;
    }
  }
  if (size !== 0) throw new Error("Unterminated item-page fixture frame.");
}

type FixtureChannel = Readonly<{
  output: AsyncIterable<Buffer>;
  write: (record: string) => void;
  end: () => void;
  exit: Promise<number | null>;
}>;

export async function exchangeItemPageFixture(channel: FixtureChannel, read: PgQueryable, scope: Scope) {
  const plan = itemPageFixturePlan(scope);
  const expectedStatus = scope.catalogItemId === null ? 404 : 200;
  let step = 0;
  let result: { status: 200 | 404; body: Record<string, unknown>; selects: number } | undefined;
  channel.write(JSON.stringify({ itemReference: scope.itemReference }) + "\n");
  for await (const frame of itemPageFixtureFrames(channel.output)) {
    if (result || !isRecord(frame)) throw new Error("Unexpected item-page fixture output.");
    if (frame.kind === "result") {
      if (
        step !== plan.length ||
        Object.keys(frame).length !== 3 ||
        frame.status !== expectedStatus ||
        !isRecord(frame.body)
      ) {
        throw new Error("Incomplete item-page parity transcript.");
      }
      result = { status: expectedStatus, body: frame.body, selects: step };
      channel.end();
      continue;
    }
    const query = checkItemPageFixtureSelect(plan[step], frame);
    step += 1;
    const { rows } = await read.query(query.sql, query.params);
    const reply = JSON.stringify(query.rankEpoch ? rows.map(decodeItemPageRankEpoch) : rows);
    if (Buffer.byteLength(reply) >= maxFrameBytes) throw new Error("Oversized item-page fixture rows.");
    channel.write(reply + "\n");
  }
  if ((await channel.exit) !== 0 || !result) throw new Error("Item-page parity worker did not complete.");
  return result;
}

export async function readRustItemPageFixture(executable: string, read: PgQueryable, scope: Scope) {
  if (!isAbsolute(executable)) throw new Error("Expected an absolute item-page parity binary path.");
  const child = spawn(executable, { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise<number | null>((resolve) => {
    // close also follows an error, and guarantees process and stdio closure.
    child.on("error", () => {
      // An unsuccessful spawn produces a nonzero close code.
    });
    child.once("close", resolve);
  });
  child.stdin.on("error", () => {
    // The complete transcript and exit checks reject early closure.
  });
  try {
    return await exchangeItemPageFixture(
      {
        output: child.stdout,
        write: (record) => {
          child.stdin.write(record);
        },
        end: () => {
          child.stdin.end();
        },
        exit: closed,
      },
      read,
      scope,
    );
  } finally {
    child.stdin.destroy();
    child.kill();
    await closed;
  }
}
