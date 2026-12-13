import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { JobReadFixture, Statement } from "./overview-job-reads-native.test-support";

export const fixtureDatabase = "catalog_overview_job_reads_parity";
const loopback = new RegExp(
  `^postgres(?:ql)?://${fixtureDatabase}:[a-f0-9]{64}@127\\.0\\.0\\.1:([1-9][0-9]{0,4})/${fixtureDatabase}$`,
  "u",
);

export function jobReadParityConfig(raw?: string, nonce?: string, binary?: string) {
  if (raw === undefined && nonce === undefined) return undefined;
  const port = raw && raw.trim() === raw ? Number(loopback.exec(raw)?.[1]) : NaN;
  if (
    !raw ||
    !Number.isInteger(port) ||
    port === 5432 ||
    port > 65_535 ||
    !nonce ||
    !/^[a-f0-9]{64}$/u.test(nonce) ||
    !binary ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  ) {
    throw new Error("Expected complete disposable Catalog overview job-read parity opt-in.");
  }
  return { url: raw, marker: `catalog-overview-job-reads-parity:${nonce}`, binary };
}

function canonicalSql(statement: string) {
  // Only presentation whitespace is allowed to differ, never bindings or
  // tokens. The parent executes its own incumbent SELECT, not child input.
  return statement.replace(/[ \t\r\n]+/gu, " ").trim();
}

export async function executeMatchedJobRead<Row>(
  observed: unknown,
  expected: Statement,
  execute: (statement: Statement) => Promise<Row[]>,
) {
  if (
    typeof observed !== "object" ||
    observed === null ||
    Object.keys(observed).length !== 2 ||
    !("sql" in observed) ||
    typeof observed.sql !== "string" ||
    canonicalSql(observed.sql) !== canonicalSql(expected.sql) ||
    !("values" in observed) ||
    !isDeepStrictEqual(observed.values, expected.values)
  ) {
    throw new Error("Catalog overview job-read parity refused different SQL or bindings.");
  }
  return execute(expected);
}

export function nativeJobRead(
  binary: string,
  input: Omit<JobReadFixture, "rows"> & { rows: readonly Record<string, unknown>[]; jobId?: string },
) {
  try {
    const responses = JSON.parse(
      execFileSync(binary, [], {
        input: JSON.stringify([input]),
        env: {},
        encoding: "utf8",
        timeout: 4_000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      }),
    ) as { statement: unknown; body: unknown }[];
    if (Array.isArray(responses) && responses.length === 1 && responses[0] && "body" in responses[0]) {
      return responses[0];
    }
  } catch {
    // A child failure must not attach stdout, stderr or its environment.
  }
  throw new Error("Catalog overview job-read parity probe refused.");
}
