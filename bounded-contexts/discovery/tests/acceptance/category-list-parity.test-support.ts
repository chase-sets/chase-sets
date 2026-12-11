import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

type Filters = Readonly<{ status: string | null; parentCategoryId: string | null }>;

// Pin the two fixed SELECTs; the disposable fixture executes the emitted SQL,
// never a parallel TS implementation or a statement supplied by the request.
const byStatus = "242139b0fe092d2e8cb609353dc3f32d185f40dd7cd097eb01c8ef5c1fa22d4c";
const byStatusAndParent = "bf2e5100e28cda97c6452f8b00923d50bf4d053f394c8db535310a19c9d2dba3";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function checkedCategoryListQuery(message: unknown, filters: Filters) {
  if (!isRecord(message) || message.kind !== "query" || typeof message.sql !== "string") {
    throw new Error("Expected a typed category list parity query.");
  }
  const params: unknown = message.params;
  const expected = [filters.status || "active"];
  if (filters.parentCategoryId) expected.push(filters.parentCategoryId);
  const digest = createHash("sha256").update(message.sql).digest("hex");
  if (
    digest !== (expected.length === 1 ? byStatus : byStatusAndParent) ||
    !Array.isArray(params) ||
    params.length !== expected.length ||
    expected.some((value, index) => params[index] !== value)
  ) {
    throw new Error("Refused unexpected category list parity SQL or bindings.");
  }
  return { sql: message.sql, params: expected };
}

export async function readRustCategoryList(executable: string, read: PgQueryable, filters: Filters): Promise<unknown> {
  if (!isAbsolute(executable)) throw new Error("Expected an absolute category list parity executable path.");
  const child = spawn(executable, { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    child.once("error", () => resolve(null));
  });
  child.stdin.on("error", () => {
    // The exit and result checks below report a worker that closed the pipe early.
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    child.stdin.write(JSON.stringify(filters) + "\n");
    let queried = false;
    let result: { value: unknown } | undefined;
    for await (const line of lines) {
      const message: unknown = JSON.parse(line);
      if (result || !isRecord(message)) throw new Error("Unexpected category list parity output.");
      if (!queried) {
        const { sql, params } = checkedCategoryListQuery(message, filters);
        const { rows } = await read.query(sql, params);
        queried = true;
        child.stdin.end(JSON.stringify(rows) + "\n");
      } else if (message.kind === "result" && "value" in message) {
        result = { value: message.value };
      } else {
        throw new Error("Expected one category list parity result after the fixed read.");
      }
    }
    if ((await closed) !== 0 || !result) throw new Error("The category list parity worker did not return an answer.");
    return result.value;
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await closed;
  }
}
