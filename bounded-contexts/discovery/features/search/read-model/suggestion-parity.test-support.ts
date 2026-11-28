import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

// Execute the statement emitted by Rust, not a TS substitute. Only these two
// reviewed fixed SELECTs, with their exact typed bindings, can cross this test boundary.
const setCodesStatement = "c98cccd065cba714bcc6d29cd5fd73133cb7fa5feebdaca8d7610429ccd817ac";
const suggestionsStatement = "6c5ea38f3fcc3524abb48130b0401fb775fd75a93f3a2d014fba59b25374192f";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkedQuery(message: Record<string, unknown>) {
  const { operation, sql, params } = message;
  if (message.kind !== "query" || typeof sql !== "string" || !Array.isArray(params)) {
    throw new Error("Expected a typed Discovery parity query.");
  }
  const digest = createHash("sha256").update(sql).digest("hex");
  const candidates: unknown = params[0];
  const limit: unknown = params[3];
  if (
    operation === "set_codes" &&
    digest === setCodesStatement &&
    params.length === 1 &&
    Array.isArray(candidates) &&
    candidates.length > 0 &&
    candidates.every((candidate: unknown) => typeof candidate === "string")
  ) {
    return { sql, params };
  }
  if (
    operation === "suggestions" &&
    digest === suggestionsStatement &&
    params.length === 4 &&
    params[0] === "active" &&
    typeof params[1] === "string" &&
    typeof params[2] === "string" &&
    typeof limit === "number" &&
    Number.isInteger(limit) &&
    limit >= 1 &&
    limit <= 8
  ) {
    return { sql, params };
  }
  throw new Error("Refused unexpected Discovery parity SQL or bindings.");
}

export async function readRustSuggestions(
  executable: string,
  read: PgQueryable,
  uri: string,
  vocabulary: Readonly<Record<string, string>>,
): Promise<unknown> {
  if (!isAbsolute(executable)) throw new Error("Expected an absolute Discovery parity executable path.");
  const child = spawn(executable, { env: {}, stdio: ["pipe", "pipe", "inherit"], timeout: 10_000 });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    child.once("error", () => resolve(null));
  });
  child.stdin.on("error", () => {
    // The exit and final-response checks below report a worker that closed the pipe early.
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    child.stdin.write(JSON.stringify({ uri, vocabulary }) + "\n");
    let result: { value: unknown } | undefined;
    for await (const line of lines) {
      const message: unknown = JSON.parse(line);
      if (result || !isRecord(message)) throw new Error("Unexpected Discovery parity output.");
      if (message.kind === "result" && "value" in message) {
        result = { value: message.value };
        child.stdin.end();
      } else {
        const { sql, params } = checkedQuery(message);
        const { rows } = await read.query(sql, params);
        child.stdin.write(JSON.stringify(rows) + "\n");
      }
    }
    if ((await closed) !== 0 || !result) throw new Error("The Discovery parity worker did not return an answer.");
    return result.value;
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await closed;
  }
}
