import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { expect, it, vi } from "vitest";
import diagnosticsWire from "../api/diagnostics-snapshot-fixture.json";
import maintenanceWire from "../api/maintenance-preview-fixture.json";
import wire from "./feed-rows-backend/tests/feed-rows-wire-fixture.json";
import {
  feedRowsParityExchange,
  readRustDiagnosticsSnapshot,
  readRustFeedRows,
  readRustMaintenancePreview,
  readRustShoppingJobStatus,
} from "./feed-rows-parity.test-support";

const sql = (name: string) => readFileSync(new URL("./feed-rows-backend/src/" + name, import.meta.url), "utf8");
const summary = sql("summary.sql");
const columns = [
  "row_id",
  "listing_id",
  "account_id",
  "catalog_catalog_item_id",
  "product_id",
  "merchant_offer_id",
  "external_seller_id",
];
const search = columns.map((column) => "lower(" + column + ") LIKE $2 ESCAPE '\\'").join(" OR ");
const page = sql("page.sql")
  .replace(
    "{predicate}",
    "WHERE eligibility_status = 'eligible' AND tombstone_status = 'live' AND last_submitted_payload_hash IS NOT NULL AND COALESCE(last_accepted_at, last_submitted_at) <= $1::timestamptz AND (" +
      search +
      ")",
  )
  .replaceAll("{order}", "updated_at ASC, row_id ASC")
  .replace("{limit}", "3");
const cutoff = "2026-06-01T12:00:00.000Z";
const pattern = "%lst\\_\\%%";
const expectation = {
  filter: "nearing-refresh",
  refreshCutoff: cutoff,
  searchPattern: pattern,
  limit: 1,
  expectedBody: { rows: [] },
} as const;
const countFrame = { kind: "query", statement: "summary", sql: summary, params: [cutoff] };
const pageFrame = { kind: "query", statement: "page", sql: page, params: [cutoff, pattern, 1] };
const result = { kind: "matched" };

it("admits only the two selected read frames and encodes Pg Dates without modifying projection JSON", async () => {
  const counts = [{ total_rows: 1 }];
  const updated = new Date("2026-06-05T00:00:00Z");
  const diagnostics = [{ resolvedAt: "kept verbatim" }];
  const row = {
    last_accepted_at: null,
    last_submitted_at: updated,
    last_sync_attempted_at: null,
    last_diagnostic_at: null,
    delete_submitted_at: null,
    updated_at: updated,
    diagnostic_issues: diagnostics,
  };
  const read = vi.fn().mockResolvedValueOnce(counts).mockResolvedValueOnce([row]);
  const session = feedRowsParityExchange(expectation, read);
  expect(await session.receive(countFrame)).toEqual(counts);
  expect(await session.receive(pageFrame)).toEqual([
    { ...row, last_submitted_at: updated.getTime(), updated_at: updated.getTime() },
  ]);
  expect(row.updated_at).toBe(updated);
  expect(await session.receive(result)).toBeUndefined();
  expect(session.finish()).toBe("matched");
  expect(read.mock.calls).toEqual([
    [summary, [cutoff]],
    [page, [cutoff, pattern, 1]],
  ]);
});

it.each([
  ["page before summary", pageFrame],
  ["premature result", result],
  ["extra command", { ...countFrame, connection: "not part of the protocol" }],
  ["different SQL", { ...countFrame, sql: summary + " " }],
  ["different cutoff", { ...countFrame, params: ["2026-06-02T12:00:00.000Z"] }],
])("rejects %s without invoking a read", async (_name, frame) => {
  const read = vi.fn();
  const session = feedRowsParityExchange(expectation, read);
  await expect(session.receive(frame)).rejects.toThrow("Refused");
  await expect(session.receive(countFrame)).rejects.toThrow("Refused");
  expect(() => session.finish()).toThrow("Refused");
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ["repeated summary", countFrame],
  ["edited limit expression", { ...pageFrame, sql: page.replace("LIMIT $3", "LIMIT ($3 + 1)") }],
  ["other search", { ...pageFrame, params: [cutoff, "%other%", 1] }],
  ["different bind type", { ...pageFrame, params: [cutoff, pattern, "1"] }],
  ["additional parameter", { ...pageFrame, params: [cutoff, pattern, 1, "unexpected"] }],
])("rejects %s before a second read", async (_name, frame) => {
  const read = vi.fn().mockResolvedValue([]);
  const session = feedRowsParityExchange(expectation, read);
  await session.receive(countFrame);
  await expect(session.receive(frame)).rejects.toThrow("Refused");
  expect(() => session.finish()).toThrow("Refused");
  expect(read).toHaveBeenCalledTimes(1);
});

it("rejects overflow or malformed rows instead of handing them to Rust", async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ updated_at: "not a Pg Date" }]);
  const session = feedRowsParityExchange(expectation, read);
  await session.receive(countFrame);
  await expect(session.receive(pageFrame)).rejects.toThrow("Refused");
  expect(() => session.finish()).toThrow("Refused");

  const overflow = feedRowsParityExchange(expectation, vi.fn().mockResolvedValue([{}, {}]));
  await expect(overflow.receive(countFrame)).rejects.toThrow("Refused");
  expect(() => overflow.finish()).toThrow("Refused");
});

it("requires a complete transcript and poisons it on any trailing frame", async () => {
  const session = feedRowsParityExchange(expectation, vi.fn().mockResolvedValue([]));
  await session.receive(countFrame);
  await session.receive(pageFrame);
  expect(() => session.finish()).toThrow("Refused");
  await session.receive(result);
  await expect(session.receive(result)).rejects.toThrow("Refused");
  expect(() => session.finish()).toThrow("Refused");
});

const request = { filter: expectation.filter, search: "LST_%", limit: 1, nowMs: 1782436800000 } as const;
const workerPreamble = [
  'import { createInterface } from "node:readline";',
  'import assert from "node:assert/strict";',
  "const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();",
  "const receive = async () => JSON.parse((await lines.next()).value);",
  'const emit = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");',
  "await receive();",
].join("\n");
const validWorker = [
  workerPreamble,
  "emit(" + JSON.stringify(countFrame) + ");",
  "assert.deepEqual(await receive(), [{ total_rows: 1 }]);",
  "emit(" + JSON.stringify(pageFrame) + ");",
  "assert.deepEqual(await receive(), []);",
  "assert.deepEqual(await receive(), { rows: [] });",
  "emit(" + JSON.stringify(result) + ");",
].join("\n");

type Launch = NonNullable<NonNullable<Parameters<typeof readRustFeedRows>[4]>["launch"]>;
function nodeWorker(script: string) {
  const launch = vi.fn<Launch>((file, options) => spawn(file, ["--input-type=module", "-e", script], options));
  return launch;
}

const jobStatusId = "job_fixture+queued";
const jobStatusSql = readFileSync(new URL("./sync-job-status-backend/src/status.sql", import.meta.url), "utf8");
const jobStatusQuery = { kind: "query", statement: "job-status", sql: jobStatusSql, params: [jobStatusId] };
const jobStatusBody = { jobId: jobStatusId };
const jobStatusPgRow = {
  job_id: jobStatusId,
  job_kind: "full-sync",
  status: "queued",
  progress: { phase: "queued" },
  result: null,
  error_message: null,
  created_at: new Date("2026-06-03T12:00:00.123Z"),
  started_at: null,
  completed_at: null,
  updated_at: new Date("2026-06-03T12:00:00.123Z"),
};

it("admits the exact status read and supplies only its projected row with UTC millisecond dates", async () => {
  const launch = nodeWorker(
    [
      workerPreamble,
      "emit(" + JSON.stringify(jobStatusQuery) + ");",
      "assert.deepEqual(await receive(), " + JSON.stringify([jobStatusPgRow]) + ");",
      "assert.deepEqual(await receive(), " + JSON.stringify(jobStatusBody) + ");",
      "emit(" + JSON.stringify(result) + ");",
    ].join("\n"),
  );
  const read = vi.fn().mockResolvedValue([jobStatusPgRow]);
  expect(await readRustShoppingJobStatus(process.execPath, jobStatusId, jobStatusBody, read, { launch })).toBe(
    "matched",
  );
  expect(read.mock.calls).toEqual([[jobStatusSql, [jobStatusId]]]);
});

it.each([
  ["edited SQL", { ...jobStatusQuery, sql: jobStatusSql + " " }],
  ["other ID", { ...jobStatusQuery, params: ["job_other"] }],
])("refuses job status %s before calling the fixture reader", async (_name, query) => {
  const launch = nodeWorker(workerPreamble + "\nemit(" + JSON.stringify(query) + ");");
  const read = vi.fn();
  await expect(
    readRustShoppingJobStatus(process.execPath, jobStatusId, jobStatusBody, read, { launch }),
  ).rejects.toThrow("bounded exchange");
  expect(read).not.toHaveBeenCalled();
});

it("refuses a private queue field rather than forwarding it to the status worker", async () => {
  const launch = nodeWorker(
    [
      workerPreamble,
      "emit(" + JSON.stringify(jobStatusQuery) + ");",
      "await receive();",
      "emit(" + JSON.stringify(result) + ");",
    ].join("\n"),
  );
  const read = vi.fn().mockResolvedValue([{ ...jobStatusPgRow, claim_owner_id: "must-not-cross" }]);
  await expect(
    readRustShoppingJobStatus(process.execPath, jobStatusId, jobStatusBody, read, { launch }),
  ).rejects.toThrow("bounded exchange");
  expect(read).toHaveBeenCalledTimes(1);
});

it("runs a bounded exchange with a real subprocess and no inherited environment or shell", async () => {
  // Split the receipt between writes, then wait for the parent's stdin EOF.
  const launch = nodeWorker(
    validWorker.replace(
      "emit(" + JSON.stringify(result) + ");",
      'const bytes = Buffer.from(JSON.stringify({ kind: "matched" }) + "\\n");' +
        "const split = 5;" +
        "process.stdout.write(bytes.subarray(0, split));" +
        "await new Promise((resolve) => setTimeout(resolve, 20));" +
        "process.stdout.write(bytes.subarray(split));",
    ) + "\nassert.equal((await lines.next()).done, true);",
  );
  const read = vi
    .fn()
    .mockResolvedValueOnce([{ total_rows: 1 }])
    .mockResolvedValueOnce([]);
  expect(await readRustFeedRows(process.execPath, request, expectation, read, { launch })).toBe("matched");
  expect(launch.mock.calls).toEqual([
    [
      process.execPath,
      {
        cwd: dirname(process.execPath),
        env: {},
        shell: false,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    ],
  ]);
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([
  ["nonzero exit", "process.exitCode = 7;"],
  ["trailing frame", 'emit({ kind: "unexpected" });'],
  ["unterminated tail", 'process.stdout.write("{}");'],
])("refuses a complete-looking result followed by %s", async (_name, tail) => {
  const launch = nodeWorker(validWorker + "\n" + tail);
  const read = vi
    .fn()
    .mockResolvedValueOnce([{ total_rows: 1 }])
    .mockResolvedValueOnce([]);
  await expect(readRustFeedRows(process.execPath, request, expectation, read, { launch })).rejects.toThrow(
    "bounded exchange",
  );
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([
  ["oversized output", 'process.stdout.write("x".repeat(8 * 1024 * 1024 + 1));'],
  ["malformed UTF-8", "process.stdout.write(Buffer.from([34, 255, 34, 10]));"],
  ["malformed JSON", 'process.stdout.write("worker detail not for logs\\n");'],
  ["premature EOF", "process.stdin.destroy();"],
])("refuses %s before invoking the fixture reader", async (_name, output) => {
  const launch = nodeWorker(workerPreamble + "\n" + output + "\nprocess.stdin.destroy();");
  const read = vi.fn();
  await expect(readRustFeedRows(process.execPath, request, expectation, read, { launch })).rejects.toThrow(
    "bounded exchange",
  );
  expect(read).not.toHaveBeenCalled();
});

it("kills and reaps a stalled real subprocess", async () => {
  const launch = nodeWorker(workerPreamble + "\nsetInterval(() => {}, 10);");
  const read = vi.fn();
  await expect(
    readRustFeedRows(process.execPath, request, expectation, read, { launch, deadlineMs: 800 }),
  ).rejects.toThrow("bounded exchange");
  expect(launch.mock.results[0]?.value.signalCode).toBe("SIGKILL");
  expect(read).not.toHaveBeenCalled();
});

it("refuses a relative executable, oversized request or mismatched case before spawn", async () => {
  const launch = nodeWorker("");
  const read = vi.fn();
  for (const [executable, input] of [
    ["feed_rows_parity", request],
    [process.execPath, { ...request, search: "x".repeat(16 * 1024) }],
    [process.execPath, { ...request, filter: "all" }],
  ] as const) {
    await expect(readRustFeedRows(executable, input, expectation, read, { launch })).rejects.toThrow(
      "bounded exchange",
    );
  }
  expect(launch).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it("sanitizes synchronous and asynchronous launch failures without invoking the reader", async () => {
  const read = vi.fn();
  const missing = process.execPath + ".missing-feed-row-parity-fixture";
  for (const executable of [missing, process.execPath + "\0"]) {
    await expect(readRustFeedRows(executable, request, expectation, read)).rejects.toThrow(
      /^Discovery feed-row parity worker did not complete a bounded exchange\.$/,
    );
  }
  expect(read).not.toHaveBeenCalled();
});

const workerBinary = process.env.DISCOVERY_FEED_ROWS_PARITY_BINARY;
const allShapes = [
  "all",
  "eligible",
  "excluded",
  "failed",
  "disapproved",
  "pending-delete",
  "nearing-refresh",
  "stale",
  "pending-diagnostics",
] as const;

it.skipIf(workerBinary === undefined).each(
  allShapes.flatMap((filter) => [
    { filter, query: "", variant: "without search" },
    { filter, query: "LST_%", variant: "with search" },
  ]),
)("admits the compiled worker's $filter plan $variant", async ({ filter, query }) => {
  if (workerBinary === undefined) throw new Error("Compiled feed-row worker was not configured.");
  const read = vi.fn().mockResolvedValue([]);
  const native = await readRustFeedRows(
    workerBinary,
    { filter, search: query, limit: 0.5, refreshWindowDays: 2, nowMs: Date.parse("2026-06-03T12:00:00.000Z") },
    {
      filter,
      limit: 1,
      refreshCutoff: cutoff,
      searchPattern: query === "" ? undefined : pattern,
      expectedBody: {
        ...wire.expected,
        filter,
        search: query,
        rows: [],
        summary: Object.fromEntries(Object.keys(wire.expected.summary).map((key) => [key, 0])),
      },
    },
    read,
  );
  expect(native).toBe("matched");
  expect(read).toHaveBeenCalledTimes(2);
});

it.skipIf(workerBinary === undefined)("returns the exact incumbent fixture from the compiled worker", async () => {
  if (workerBinary === undefined) throw new Error("Compiled feed-row worker was not configured.");
  const request = {
    filter: "failed",
    search: "  LST_%  ",
    limit: 0.5,
    refreshWindowDays: 2,
    nowMs: 1780488000000,
  } as const;
  const row = {
    ...wire.row,
    last_submitted_at: new Date(wire.row.last_submitted_at),
    last_sync_attempted_at: new Date(wire.row.last_sync_attempted_at),
    last_diagnostic_at: new Date(wire.row.last_diagnostic_at),
    updated_at: new Date(wire.row.updated_at),
  };
  const read = vi.fn().mockResolvedValueOnce([wire.summary]).mockResolvedValueOnce([row]);
  const actual = await readRustFeedRows(
    workerBinary,
    request,
    { filter: request.filter, limit: 1, refreshCutoff: cutoff, searchPattern: pattern, expectedBody: wire.expected },
    read,
  );
  expect(read).toHaveBeenCalledTimes(2);
  expect(actual).toBe("matched");
});

const diagnosticsRequest = { limit: 50.9, nowMs: Date.parse(diagnosticsWire.now) };
const diagnosticsFrame = {
  kind: "query",
  statement: "diagnostics",
  sql: sql("diagnostics_snapshot.sql"),
  params: [50],
};
const diagnosticsReadRows = diagnosticsWire.rows.map((row) => ({
  ...row,
  last_diagnostic_at: row.last_diagnostic_at === null ? null : new Date(row.last_diagnostic_at),
}));

it("passes one pinned diagnostics query and only encodes the Pg timestamp", async () => {
  const encoded = diagnosticsReadRows.map((row) => ({
    ...row,
    last_diagnostic_at: row.last_diagnostic_at?.getTime() ?? null,
  }));
  const launch = nodeWorker(
    [
      workerPreamble,
      "emit(" + JSON.stringify(diagnosticsFrame) + ");",
      "assert.deepEqual(await receive(), " + JSON.stringify(encoded) + ");",
      "assert.deepEqual(await receive(), " + JSON.stringify(diagnosticsWire.expected) + ");",
      'emit({kind:"matched"});',
      "assert.equal((await lines.next()).done, true);",
    ].join("\n"),
  );
  const read = vi.fn().mockResolvedValue(diagnosticsReadRows);
  expect(
    await readRustDiagnosticsSnapshot(process.execPath, diagnosticsRequest, 50, diagnosticsWire.expected, read, {
      launch,
    }),
  ).toBe("matched");
  expect(read.mock.calls).toEqual([[diagnosticsFrame.sql, [50]]]);
});

it.each([
  ["a feed-row summary on the diagnostics lane", countFrame],
  [
    "a different diagnostics SQL",
    { ...diagnosticsFrame, sql: diagnosticsFrame.sql.replace("LIMIT $1", "LIMIT ($1 + 1)") },
  ],
  ["a different limit", { ...diagnosticsFrame, params: [51] }],
])("diagnostics refuses %s before a read", async (_name, frame) => {
  const launch = nodeWorker(workerPreamble + "\nemit(" + JSON.stringify(frame) + ");\nawait receive();");
  const read = vi.fn();
  await expect(
    readRustDiagnosticsSnapshot(process.execPath, diagnosticsRequest, 50, diagnosticsWire.expected, read, { launch }),
  ).rejects.toThrow("bounded exchange");
  expect(read).not.toHaveBeenCalled();
});

it("diagnostics refuses a repeated admitted statement without a second read", async () => {
  const launch = nodeWorker(
    [
      workerPreamble,
      "emit(" + JSON.stringify(diagnosticsFrame) + ");",
      "await receive();",
      "emit(" + JSON.stringify(diagnosticsFrame) + ");",
      "await receive();",
    ].join("\n"),
  );
  const read = vi.fn().mockResolvedValue([]);
  await expect(
    readRustDiagnosticsSnapshot(process.execPath, diagnosticsRequest, 50, diagnosticsWire.expected, read, { launch }),
  ).rejects.toThrow("bounded exchange");
  expect(read).toHaveBeenCalledTimes(1);
});

const diagnosticsBinary = process.env.DISCOVERY_DIAGNOSTICS_SNAPSHOT_PARITY_BINARY;
it.skipIf(diagnosticsBinary === undefined)(
  "confirms the exact diagnostics fixture from the compiled worker",
  async () => {
    if (diagnosticsBinary === undefined) throw new Error("Compiled diagnostics worker was not configured.");
    const read = vi.fn().mockResolvedValue(diagnosticsReadRows);
    expect(
      await readRustDiagnosticsSnapshot(diagnosticsBinary, diagnosticsRequest, 50, diagnosticsWire.expected, read),
    ).toBe("matched");
    expect(read.mock.calls).toEqual([[diagnosticsFrame.sql, [50]]]);
  },
);

const cleanupSql = sql("maintenance_cleanup.sql");
const refreshSql = sql("maintenance_refresh.sql");
const mixed = maintenanceWire.cases[0]!;
const maintenanceRequest = { ...mixed.request, nowMs: maintenanceWire.nowMs };
const maintenanceExpectation = {
  limit: mixed.expected.limit,
  cleanupCount: mixed.expected.cleanup.length,
  refreshCutoff: mixed.expected.refreshCutoff,
  expectedBody: mixed.expected,
};
const cleanupFrame = { kind: "query", statement: "cleanup", sql: cleanupSql, params: [maintenanceExpectation.limit] };
const refreshFrame = {
  kind: "query",
  statement: "refresh",
  sql: refreshSql,
  params: [maintenanceExpectation.refreshCutoff, 1],
};
const maintenancePgRows = maintenanceWire.rows.map((row) => ({
  ...row,
  last_accepted_at: row.last_accepted_at === null ? null : new Date(row.last_accepted_at),
}));

it("allows only the pinned cleanup and remaining-budget refresh, then accepts the match receipt", async () => {
  const launch = nodeWorker(
    [
      workerPreamble,
      "emit(" + JSON.stringify(cleanupFrame) + ");",
      "assert.deepEqual(await receive(), " + JSON.stringify([maintenanceWire.rows[0]]) + ");",
      "emit(" + JSON.stringify(refreshFrame) + ");",
      "assert.deepEqual(await receive(), " + JSON.stringify([maintenanceWire.rows[1]]) + ");",
      "assert.deepEqual(await receive(), " + JSON.stringify(mixed.expected) + ");",
      'emit({kind:"matched"});',
      "assert.equal((await lines.next()).done, true);",
    ].join("\n"),
  );
  const read = vi.fn().mockResolvedValueOnce([maintenancePgRows[0]]).mockResolvedValueOnce([maintenancePgRows[1]]);
  expect(
    await readRustMaintenancePreview(process.execPath, maintenanceRequest, maintenanceExpectation, read, { launch }),
  ).toBe("matched");
  expect(read.mock.calls).toEqual([
    [cleanupSql, cleanupFrame.params],
    [refreshSql, refreshFrame.params],
  ]);
});

it.each([
  ["refresh before cleanup", refreshFrame],
  ["different cleanup SQL", { ...cleanupFrame, sql: cleanupSql.replace("LIMIT $1", "LIMIT ($1 + 1)") }],
  ["different cleanup budget", { ...cleanupFrame, params: [1] }],
])("refuses maintenance %s before a read", async (_name, frame) => {
  const launch = nodeWorker(workerPreamble + "\nemit(" + JSON.stringify(frame) + ");\nawait receive();");
  const read = vi.fn();
  await expect(
    readRustMaintenancePreview(process.execPath, maintenanceRequest, maintenanceExpectation, read, { launch }),
  ).rejects.toThrow("bounded exchange");
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ["refresh above the remainder", { ...refreshFrame, params: [maintenanceExpectation.refreshCutoff, 2] }, 2, [0]],
  ["refresh with a different cutoff", { ...refreshFrame, params: ["2026-05-10T12:00:00.000Z", 1] }, 2, [0]],
  ["changed refresh SQL", { ...refreshFrame, sql: refreshSql.replace("LIMIT $2", "LIMIT ($2 + 1)") }, 2, [0]],
  ["refresh after cleanup filled the budget", refreshFrame, 1, [0]],
  ["a cleanup count that differs from the independently expected count", refreshFrame, 2, []],
] as const)("refuses %s without a second read", async (_name, second, limit, indices) => {
  const launch = nodeWorker(
    [
      workerPreamble,
      "emit(" + JSON.stringify({ ...cleanupFrame, params: [limit] }) + ");",
      "await receive();",
      "emit(" + JSON.stringify(second) + ");",
      "await receive();",
    ].join("\n"),
  );
  const read = vi.fn().mockResolvedValue(indices.map((index) => maintenancePgRows[index]));
  await expect(
    readRustMaintenancePreview(process.execPath, maintenanceRequest, { ...maintenanceExpectation, limit }, read, {
      launch,
    }),
  ).rejects.toThrow("bounded exchange");
  expect(read).toHaveBeenCalledTimes(1);
});

const maintenanceBinary = process.env.DISCOVERY_MAINTENANCE_PREVIEW_PARITY_BINARY;
it.skipIf(maintenanceBinary === undefined).each(maintenanceWire.cases)(
  "matches the exact $name response inside the compiled maintenance worker",
  async (fixture) => {
    if (maintenanceBinary === undefined) throw new Error("Compiled maintenance worker was not configured.");
    const read = vi.fn().mockResolvedValueOnce([maintenancePgRows[0]]).mockResolvedValueOnce([maintenancePgRows[1]]);
    const receipt = await readRustMaintenancePreview(
      maintenanceBinary,
      { ...fixture.request, nowMs: maintenanceWire.nowMs },
      {
        limit: fixture.expected.limit,
        cleanupCount: fixture.expected.cleanup.length,
        refreshCutoff: fixture.expected.refreshCutoff,
        expectedBody: fixture.expected,
      },
      read,
    );
    expect(receipt).toBe("matched");
    expect(read.mock.calls.map(([, binds]) => binds)).toStrictEqual(fixture.binds);
  },
);
