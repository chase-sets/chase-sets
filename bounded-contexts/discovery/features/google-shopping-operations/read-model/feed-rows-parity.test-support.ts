import { createHash } from "node:crypto";
import { spawn, type ChildProcessByStdio, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";

// Exact bytes from the reviewed Rust plans (without and with a search bind).
// Do not derive these from the worker at runtime: changing the emitted SQL must refuse.
const summaryDigest = "112ce8bf1f89c3a92c203c5b83f38fc1cbb20171223b74c7550018e63d09487f";
const diagnosticsDigest = "cc2a3b0cef83d447f8dd34b3095a0afee00be1ae60d545a238fb4b29ddb92e7d";
const cleanupDigest = "d499bead66cfc76d9cb73843458c64a2dabc9f618d03355f7a2f19cfffe4c872";
const refreshDigest = "cd06a1a9cce50d8ab8f7fd7851456b39f4c3e22c73f1a8a684c3fde588d2010c";
const jobStatusDigest = "022481bfcd71e01a895845cb095c014ce8a2c8d7458eea9a6bff97d30b191835";
const pageDigests = {
  all: [
    "da3213933fda38de5bae28891d93ff49aeac7d74c0d027e1a1d5b172aa69dea6",
    "ca643d2671777e5735caae9b6e5d58564c81a66f8ed76a3fa9e788a48910a33f",
  ],
  eligible: [
    "58ec61c4449a7d8ec80b6aec9e898fdd7fbbce2e11bb463a76aab5f1b9460615",
    "c47eb8e3d582fa946232bca1a44e526370cfefc32eaeb061bf6a8801903cb230",
  ],
  excluded: [
    "d5800ede1ef1aab44234f56351938b40e75a4b725013221904cbee52f5070d11",
    "09a79838e539fa94bbaf5db1119ee46bc4607d358970042cb552a7d77a24e014",
  ],
  failed: [
    "407ad6888357a865f8186ae305bdd1f8b1aec5abb9d95626cf041fbd1e16535f",
    "756683e10b3eb01ed2728d594669cf51c1bd61bdd9359c55e2bd82dea0955c03",
  ],
  disapproved: [
    "a6d40450260c557d4a2b11a285d9bc54852dca631f078b7753858485aaec7cee",
    "ca9d77d58680b061811aeabb17a4912d3094eab8754a4e3290ed2548da658e98",
  ],
  "pending-delete": [
    "8e1b78cd531093bbafb86950d937fba8f0d01c3495742672d8206c083b1c29b4",
    "5b7f6df2357a1f241b58f67d541cb75569ce111c4af458af28ec0046146fd48a",
  ],
  "nearing-refresh": [
    "e4172c09a838b193154187110b6a9187f3b68e1932d521349df0b33aa30f227d",
    "aac8cee33def5c13564943c44cf2fed909c023bcf3557a79f8e14d37bed8f63e",
  ],
  stale: [
    "b01e2ca5a6bb5e32367236e5b2815f1e1ced62dc10fd72bca6f73b5f318858ec",
    "afd1c8515904d5aa29554d8ec979a150f73df13fb175e12459c3fd70dfa7ab2e",
  ],
  "pending-diagnostics": [
    "94b61769219746da184705ecbb09dd321ae9ad79f919120ae4b17e51a0f3fcd0",
    "ba626ce183c520418db3604dd7b94c603c0ce25e38f712c08d1f4d675ddbbe8e",
  ],
} as const;

type FixtureExpectation = Readonly<{
  filter: keyof typeof pageDigests;
  refreshCutoff: string;
  searchPattern?: string;
  limit: number;
}>;

type PgRow = Readonly<Record<string, unknown>>;
type ReadFixture = (sql: string, params: (string | number)[]) => Promise<readonly PgRow[]>;

type WorkerRequest = Readonly<{
  filter: FixtureExpectation["filter"];
  search: string;
  limit?: number;
  refreshWindowDays?: number;
  nowMs: number;
}>;

type WorkerOptions = SpawnOptionsWithStdioTuple<"pipe", "pipe", "ignore">;
type LaunchWorker = (executable: string, options: WorkerOptions) => ChildProcessByStdio<Writable, Readable, null>;
type WorkerRunOptions = { launch?: LaunchWorker; deadlineMs?: number };

type ReadStage = Readonly<{
  statement: string;
  digest: string;
  bindings: readonly (string | number)[];
  maxRows: number;
  minRows?: number;
  map?: (row: PgRow) => PgRow;
}>;

const maxRequestBytes = 16 * 1024;
const maxRowFrameBytes = 8 * 1024 * 1024;
const maxWorkerBytes = 8 * 1024 * 1024;

const pageDates = [
  "last_submitted_at",
  "last_accepted_at",
  "last_sync_attempted_at",
  "last_diagnostic_at",
  "delete_submitted_at",
  "updated_at",
] as const;

function refuse(): never {
  throw new Error("Refused unexpected Discovery feed-row parity frame.");
}

function pageRow(row: PgRow): PgRow {
  const frame = { ...row };
  for (const name of pageDates) {
    const value = row[name];
    if (value === null && name !== "updated_at") continue;
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) refuse();
    frame[name] = value.getTime();
  }
  return frame;
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/** The eventual parent supplies only its already-bound disposable fixture reader. */
export function feedRowsParityExchange(expectation: FixtureExpectation, read: ReadFixture) {
  const { filter, limit, refreshCutoff, searchPattern } = expectation;
  if (!Object.hasOwn(pageDigests, filter) || !Number.isInteger(limit) || limit < 1 || limit > 500) refuse();
  return fixedParityExchange(
    [
      { statement: "summary", digest: summaryDigest, bindings: [refreshCutoff], maxRows: 1 },
      {
        statement: "page",
        digest: pageDigests[filter][searchPattern === undefined ? 0 : 1],
        bindings: [
          ...(filter === "nearing-refresh" ? [refreshCutoff] : []),
          ...(searchPattern === undefined ? [] : [searchPattern]),
          limit,
        ],
        maxRows: limit,
        map: pageRow,
      },
    ],
    read,
  );
}

function diagnosticsRow(row: PgRow): PgRow {
  const timestamp = row.last_diagnostic_at;
  if (timestamp === null || typeof timestamp === "string") return row;
  if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) refuse();
  return { ...row, last_diagnostic_at: timestamp.getTime() };
}

function maintenanceRow(row: PgRow): PgRow {
  const frame = { ...row };
  for (const key of ["last_submitted_at", "last_accepted_at", "delete_submitted_at"]) {
    const value = row[key];
    if (value === null) continue;
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) refuse();
    frame[key] = value.getTime();
  }
  return frame;
}

const jobStatusDateKeys = ["created_at", "started_at", "completed_at", "updated_at"] as const;
const jobStatusRowKeys = ["job_id", "job_kind", "status", "progress", "result", "error_message", ...jobStatusDateKeys];

function jobStatusRow(row: PgRow): PgRow {
  if (!hasOnlyKeys(row, jobStatusRowKeys)) refuse();
  const frame = { ...row };
  for (const key of jobStatusDateKeys) {
    const value = row[key];
    if (value === null && (key === "started_at" || key === "completed_at")) continue;
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) refuse();
    frame[key] = value.toISOString();
  }
  return frame;
}

function fixedParityExchange(stages: readonly ReadStage[], read: ReadFixture) {
  let next = 0;
  let failed = false;
  let busy = false;
  let matched = false;

  return {
    async receive(message: unknown) {
      if (failed || busy || matched) {
        failed = true;
        refuse();
      }
      busy = true;
      try {
        if (message === null || typeof message !== "object" || Array.isArray(message)) refuse();
        const frame = message as Record<string, unknown>;
        if (next === stages.length) {
          if (frame.kind !== "matched" || !hasOnlyKeys(frame, ["kind"])) refuse();
          matched = true;
          return undefined;
        }

        const { kind, statement, sql } = frame;
        const params: unknown = frame.params;
        const stage = stages[next];
        if (
          kind !== "query" ||
          !hasOnlyKeys(frame, ["kind", "statement", "sql", "params"]) ||
          !stage ||
          statement !== stage.statement ||
          typeof sql !== "string" ||
          createHash("sha256").update(sql).digest("hex") !== stage.digest ||
          !Array.isArray(params) ||
          params.length !== stage.bindings.length ||
          !stage.bindings.every((value, index) => params[index] === value)
        )
          refuse();

        // Execute the actual worker bytes; never substitute an incumbent query.
        const rows = await read(sql, params as (string | number)[]);
        if (failed || rows.length > stage.maxRows || rows.length < (stage.minRows ?? 0)) refuse();
        next += 1;
        return stage.map ? rows.map(stage.map) : rows;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        busy = false;
      }
    },
    allReadsComplete() {
      return !failed && next === stages.length;
    },
    // Call only after the transport has verified EOF and a clean worker exit.
    finish() {
      if (failed || busy || !matched) refuse();
      return "matched" as const;
    },
  };
}

function workerRefused(): Error {
  return new Error("Discovery feed-row parity worker did not complete a bounded exchange.");
}

function encodeFrame(value: unknown, maxBytes: number): string {
  const frame = JSON.stringify(value) + "\n";
  if (Buffer.byteLength(frame) > maxBytes) throw workerRefused();
  return frame;
}

async function* workerFrames(output: Readable): AsyncGenerator<unknown> {
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const parts: Buffer[] = [];
  let received = 0;
  for await (const chunk of output as AsyncIterable<unknown>) {
    if (!Buffer.isBuffer(chunk)) throw workerRefused();
    received += chunk.length;
    if (received > maxWorkerBytes) throw workerRefused();
    for (let start = 0; start < chunk.length; ) {
      const newline = chunk.indexOf(10, start);
      if (newline < 0) {
        parts.push(chunk.subarray(start));
        break;
      }
      parts.push(chunk.subarray(start, newline));
      const value: unknown = JSON.parse(utf8.decode(Buffer.concat(parts)));
      parts.length = 0;
      yield value;
      start = newline + 1;
    }
  }
  if (parts.length !== 0) throw workerRefused();
}

function sendFrame(input: Writable, frame: string): Promise<void> {
  return new Promise((resolve, reject) => {
    input.write(frame, (error) => {
      if (error) reject(workerRefused());
      else resolve();
    });
  });
}

/** Test transport only; the caller must fence the disposable reader independently. */
export async function readRustFeedRows(
  executable: string,
  request: WorkerRequest,
  expectation: FixtureExpectation & { expectedBody: unknown },
  read: ReadFixture,
  options?: WorkerRunOptions,
) {
  if (request.filter !== expectation.filter) throw workerRefused();
  return runWorker(executable, request, feedRowsParityExchange(expectation, read), expectation.expectedBody, options);
}

export async function readRustDiagnosticsSnapshot(
  executable: string,
  request: Readonly<{ limit?: number; nowMs: number }>,
  expectedLimit: number,
  expectedBody: unknown,
  read: ReadFixture,
  options?: WorkerRunOptions,
) {
  if (!Number.isInteger(expectedLimit) || expectedLimit < 1 || expectedLimit > 500) refuse();
  const exchange = fixedParityExchange(
    [
      {
        statement: "diagnostics",
        digest: diagnosticsDigest,
        bindings: [expectedLimit],
        maxRows: expectedLimit,
        map: diagnosticsRow,
      },
    ],
    read,
  );
  return runWorker(executable, request, exchange, expectedBody, options);
}

export async function readRustMaintenancePreview(
  executable: string,
  request: Readonly<{ mode?: string; limit?: number; refreshWindowDays?: number; nowMs: number }>,
  expectation: Readonly<{ limit: number; cleanupCount: number; refreshCutoff: string; expectedBody: unknown }>,
  read: ReadFixture,
  options?: WorkerRunOptions,
) {
  const { limit, cleanupCount, refreshCutoff } = expectation;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 500 ||
    !Number.isInteger(cleanupCount) ||
    cleanupCount < 0 ||
    cleanupCount > limit
  )
    refuse();
  const remaining = limit - cleanupCount;
  const stages: ReadStage[] = [
    {
      statement: "cleanup",
      digest: cleanupDigest,
      bindings: [limit],
      minRows: cleanupCount,
      maxRows: cleanupCount,
      map: maintenanceRow,
    },
  ];
  if (remaining > 0)
    stages.push({
      statement: "refresh",
      digest: refreshDigest,
      bindings: [refreshCutoff, remaining],
      maxRows: remaining,
      map: maintenanceRow,
    });
  return runWorker(executable, request, fixedParityExchange(stages, read), expectation.expectedBody, options);
}

export async function readRustShoppingJobStatus(
  executable: string,
  jobId: string,
  expectedBody: unknown,
  read: ReadFixture,
  options?: WorkerRunOptions,
) {
  const exchange = fixedParityExchange(
    [{ statement: "job-status", digest: jobStatusDigest, bindings: [jobId], maxRows: 1, map: jobStatusRow }],
    read,
  );
  return runWorker(executable, { jobId }, exchange, expectedBody, options);
}

async function runWorker(
  executable: string,
  request: unknown,
  exchange: ReturnType<typeof fixedParityExchange>,
  expectedBody: unknown,
  { launch = spawn, deadlineMs = 10_000 }: WorkerRunOptions = {},
) {
  if (!isAbsolute(executable) || !Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 10_000)
    throw workerRefused();
  const initial = encodeFrame(request, maxRequestBytes);
  let child: ReturnType<LaunchWorker>;
  try {
    child = launch(executable, {
      cwd: dirname(executable),
      env: {},
      shell: false,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
  } catch {
    throw workerRefused();
  }
  let launchFailed = false;
  child.on("error", () => {
    launchFailed = true;
  });
  child.stdin.on("error", () => {
    launchFailed = true;
  });
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(workerRefused());
    }, deadlineMs);
  });

  async function receiveBody() {
    await sendFrame(child.stdin, initial);
    for await (const frame of workerFrames(child.stdout)) {
      if (expired || launchFailed) throw workerRefused();
      const rows = await exchange.receive(frame);
      if (expired || launchFailed) throw workerRefused();
      if (rows === undefined) child.stdin.end();
      else {
        await sendFrame(child.stdin, encodeFrame(rows, maxRowFrameBytes));
        if (exchange.allReadsComplete()) {
          await sendFrame(child.stdin, encodeFrame(expectedBody, maxRowFrameBytes));
        }
      }
    }
    if ((await closed) !== 0 || expired || launchFailed) throw workerRefused();
    return exchange.finish();
  }
  try {
    return await Promise.race([receiveBody(), deadline]);
  } catch {
    // Never surface child bytes, executable paths or database errors from a failed proof.
    throw workerRefused();
  } finally {
    clearTimeout(timer);
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}
