import { createHash } from "node:crypto";
import { spawn, type ChildProcessByStdio, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";

// Exact bytes from the reviewed Rust plans (without and with a search bind).
// Do not derive these from the worker at runtime: changing the emitted SQL must refuse.
const summaryDigest = "112ce8bf1f89c3a92c203c5b83f38fc1cbb20171223b74c7550018e63d09487f";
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
    "10b5e119562223c1dd6526ed8195fbd693c90a52d3fd5abcd0b32ae6686a022a",
    "5792a7881b3cdf3a042298a1dbc512ccac54034d2205b1fb7c06226a1594502a",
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
  const bindings = [
    [refreshCutoff],
    [
      ...(filter === "nearing-refresh" ? [refreshCutoff] : []),
      ...(searchPattern === undefined ? [] : [searchPattern]),
      limit,
    ],
  ];
  const digests = [summaryDigest, pageDigests[filter][searchPattern === undefined ? 0 : 1]];
  const statements = ["summary", "page"];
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
        if (next === statements.length) {
          if (frame.kind !== "matched" || !hasOnlyKeys(frame, ["kind"])) refuse();
          matched = true;
          return undefined;
        }

        const { kind, statement, sql } = frame;
        const params: unknown = frame.params;
        const expected = bindings[next];
        if (
          kind !== "query" ||
          !hasOnlyKeys(frame, ["kind", "statement", "sql", "params"]) ||
          statement !== statements[next] ||
          typeof sql !== "string" ||
          createHash("sha256").update(sql).digest("hex") !== digests[next] ||
          !expected ||
          !Array.isArray(params) ||
          params.length !== expected.length ||
          !expected.every((value, index) => params[index] === value)
        )
          refuse();

        // Execute the actual worker bytes; never substitute an incumbent query.
        const rows = await read(sql, params as (string | number)[]);
        if (failed || rows.length > (next === 0 ? 1 : limit)) refuse();
        return next++ === 0 ? rows : rows.map(pageRow);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        busy = false;
      }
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
  { launch = spawn, deadlineMs = 10_000 }: { launch?: LaunchWorker; deadlineMs?: number } = {},
) {
  if (
    !isAbsolute(executable) ||
    request.filter !== expectation.filter ||
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > 10_000
  )
    throw workerRefused();
  const initial = encodeFrame(request, maxRequestBytes);
  const exchange = feedRowsParityExchange(expectation, read);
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
        if ((frame as { statement: string }).statement === "page") {
          await sendFrame(child.stdin, encodeFrame(expectation.expectedBody, maxRowFrameBytes));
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
