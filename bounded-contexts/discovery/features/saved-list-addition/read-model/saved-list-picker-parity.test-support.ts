import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

const pickerStatement = "b6a801c882959815159475861a9678d7bcaebd52f1f6617de2c2aac217b6ba27";

export function assertSavedListPickerParityFixture(
  executable: string,
  databaseUrl: string | undefined,
  nonce: string | undefined,
): void {
  const port = Number(
    databaseUrl?.match(
      /^postgresql:\/\/discovery_picker_parity:[0-9a-f]{64}@127\.0\.0\.1:([1-9]\d{0,4})\/discovery_picker_parity$/u,
    )?.[1],
  );
  if (
    !isAbsolute(executable) ||
    /^[/\\]{2}/u.test(executable) ||
    databaseUrl?.trim() !== databaseUrl ||
    !Number.isInteger(port) ||
    port === 5432 ||
    port > 65535 ||
    !nonce ||
    nonce.length !== 64 ||
    !/^[0-9a-f]{64}$/u.test(nonce)
  ) {
    throw new Error("Expected a direct disposable loopback Saved List parity database.");
  }
}

function rust(executable: string, mode: "--query" | "--decode", input: unknown): unknown {
  const result = spawnSync(executable, [mode], {
    env: {},
    input: JSON.stringify(input),
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout: 10_000,
  });
  if (result.status !== 0 || result.error) throw new Error("The Saved List parity worker did not return an answer.");
  return JSON.parse(result.stdout) as unknown;
}

function checkedQuery(value: unknown, account: string) {
  if (!value || typeof value !== "object" || !("sql" in value) || !("params" in value)) {
    throw new Error("Expected a typed Saved List parity query.");
  }
  const { sql, params } = value;
  if (
    typeof sql !== "string" ||
    createHash("sha256").update(sql).digest("hex") !== pickerStatement ||
    !Array.isArray(params) ||
    params.length !== 2
  ) {
    throw new Error("Refused unexpected Saved List parity SQL or bindings.");
  }
  const [owner, limit]: unknown[] = params;
  if (owner !== "actor-account" || limit !== 8)
    throw new Error("Refused unexpected Saved List parity SQL or bindings.");
  return { sql, params: [account, limit] as const };
}

export async function readRustSavedListPicker(
  executable: string,
  read: PgQueryable,
  account: string,
): Promise<unknown> {
  if (!isAbsolute(executable)) throw new Error("Expected an absolute Saved List parity executable path.");
  const { sql, params } = checkedQuery(rust(executable, "--query", account), account);
  const { rows } = await read.query<{ changed_at: Date | string }>(sql, params);
  const wireRows = rows.map(({ changed_at, ...row }) => {
    // The incumbent pg adapter already decodes Date to milliseconds. Native
    // timestamptz decoding and fractional cases are not covered by this bridge.
    const unixMs = (changed_at instanceof Date ? changed_at : new Date(changed_at)).getTime();
    if (!Number.isFinite(unixMs)) throw new Error("Expected a finite Saved List fixture timestamp.");
    return { ...row, changed_at_pg_micros: ((BigInt(unixMs) - 946_684_800_000n) * 1_000n).toString() };
  });
  return rust(executable, "--decode", wireRows);
}
