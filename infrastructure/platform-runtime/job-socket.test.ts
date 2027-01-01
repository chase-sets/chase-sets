import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createScheduledRunnerDueProbe } from "./control-plane";
import {
  createJobSocket,
  jobHostFingerprint,
  ProjectionReplyRefusedError,
  ProjectionRequestNotRunError,
} from "./worker";

const JOB = "marketplace.seller-availability-restore-sweep";
const named = (name: string) => ({
  database: name + "_db",
  schema: name,
  role: name + "_role",
  server: "localhost:5433",
});
const databases = {
  discovery: named("discovery"),
  control: named("control"),
  marketplace: named("marketplace"),
};
const input = { build: "build-1", job: JOB, targetContextName: "marketplace", intervalMs: 60_000, databases };
// Byte for byte the line the native host attests for these bindings (its job fingerprint test).
const LINE =
  "fingerprint v1 build=build-1 job=marketplace.seller-availability-restore-sweep " +
  "target=marketplace lease=job:marketplace.seller-availability-restore-sweep " +
  "interval=60000 marketplace=marketplace_db.marketplace.marketplace_role@localhost:5433 " +
  "control=control_db.control.control_role@localhost:5433\n";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function host(reply: (line: string) => string | undefined) {
  const root = await mkdtemp(join(tmpdir(), "job-socket-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const path =
    process.platform === "win32" ? `\\\\.\\pipe\\chase-sets-test-${process.pid}-${Date.now()}` : join(root, "job.sock");
  const lines: string[] = [];
  const open = new Set<net.Socket>();
  const hangUps = vi.fn();
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let line = "";
    open.add(socket);
    socket.on("error", () => {});
    socket.on("end", hangUps);
    socket.on("data", (chunk) => {
      line += chunk.toString("latin1");
      if (!line.endsWith("\n")) return;
      lines.push(line);
      const answer = reply(line);
      if (answer !== undefined) socket.end(answer);
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  cleanups.push(() => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const socket of open) socket.destroy();
    return closed;
  });
  return { path, lines, hangUps };
}

describe("scheduled job sockets", () => {
  it("attests a job's build, context, lease, interval and databases as the native host does", () => {
    expect(jobHostFingerprint(input)).toBe(LINE);
    expect(jobHostFingerprint({ ...input, intervalMs: 1 })).toBe(LINE.replace("interval=60000", "interval=1"));
    // Each further context's database follows the job's own.
    expect(jobHostFingerprint({ ...input, furtherContextNames: ["discovery"] })).toBe(
      LINE.replace(" control=", " discovery=discovery_db.discovery.discovery_role@localhost:5433 control="),
    );
    // A lane of durable work has its TypeScript runner's name, and so its lease.
    const lane = "job:marketplace.example-jobs.lane-1";
    expect(jobHostFingerprint({ ...input, job: lane })).toBe(LINE.replaceAll(JOB, lane));
    for (const bad of [
      { build: "not a build" },
      { job: "" },
      { job: "Marketplace.sweep" },
      { job: "marketplace sweep" },
      { job: "job:" },
      { job: "job:job:marketplace.example-jobs.lane-1" },
      { targetContextName: "control" },
      { targetContextName: "ordering" },
      { targetContextName: "toString" },
      { furtherContextNames: ["ordering"] },
      { furtherContextNames: ["control"] },
      { furtherContextNames: ["marketplace"] },
      { furtherContextNames: ["discovery", "discovery"] },
      { intervalMs: 0 },
      { intervalMs: 1.5 },
      { intervalMs: 2 ** 31 },
      { databases: { ...databases, marketplace: { ...named("marketplace"), role: "pg_monitor" } } },
      { databases: { ...databases, control: { ...named("control"), server: "localhost" } } },
    ])
      expect(() => jobHostFingerprint({ ...input, ...bad }), JSON.stringify(bad)).toThrow("unavailable");
  });

  it("asks for a fingerprint and for a run against exactly that fingerprint", async () => {
    const { path, lines } = await host((line) => (line === "fingerprint\n" ? LINE : "ran 3 2 1\n"));
    const socket = createJobSocket(() => path, JOB);
    const signal = new AbortController().signal;
    await expect(socket.attest(signal)).resolves.toBe(LINE);
    await expect(socket.run(LINE, signal)).resolves.toEqual({ kind: "ran", due: 3, ran: 2, acted: 1 });
    expect(lines).toEqual(["fingerprint\n", `${JOB}.run ${LINE}`]);
    await expect(socket.run("fingerprint v2 x\n", signal)).rejects.toThrow("unavailable");
    expect(lines).toHaveLength(2);
    expect(() => createJobSocket(path, "not a job")).toThrow("unavailable");
  });

  it("accepts only a reply the host can give", async () => {
    let reply = "";
    const { path } = await host(() => reply);
    const socket = createJobSocket(path, JOB);
    const run = (text: string) => {
      reply = text;
      return socket.run(LINE, new AbortController().signal);
    };
    for (const kind of ["not-due", "contended", "failed"]) await expect(run(kind + "\n")).resolves.toEqual({ kind });
    await expect(run("ran 0 0 0\n")).resolves.toEqual({ kind: "ran", due: 0, ran: 0, acted: 0 });
    await expect(run("ran 5 3 1 auth.expired-sessions=57014 pricing.captures=-\n")).resolves.toEqual({
      kind: "ran",
      due: 5,
      ran: 3,
      acted: 1,
      failed: [
        { item: "auth.expired-sessions", code: "57014" },
        { item: "pricing.captures", code: null },
      ],
    });
    await expect(run("ran 2 1 1 a.b=- providerAvailableAmount:248.99 driftAmount:-1.01\n")).resolves.toEqual({
      kind: "ran",
      due: 2,
      ran: 1,
      acted: 1,
      failed: [{ item: "a.b", code: null }],
      amounts: { providerAvailableAmount: "248.99", driftAmount: "-1.01" },
    });
    // A job's own words for a failure, and an item named as a message type may be.
    await expect(
      run("ran 3 0 0 Order_paid.v2=ses-refused-429-TooManyRequestsException message=unrenderable a.b=no-recipient\n"),
    ).resolves.toMatchObject({
      failed: [
        { item: "Order_paid.v2", code: "ses-refused-429-TooManyRequestsException" },
        { item: "message", code: "unrenderable" },
        { item: "a.b", code: "no-recipient" },
      ],
    });
    const eight = Array.from({ length: 8 }, (_, i) => ` ${"a".repeat(95)}${i}=57014`).join("");
    await expect(run(`ran 9 0 0${eight}\n`)).resolves.toMatchObject({ kind: "ran", due: 9, ran: 0 });
    const four = ["a", "b", "c", "d"].map((name) => ` ${name.repeat(26)}Amount:-999999999999.99`).join("");
    await expect(run(`ran 9 0 0${eight}${four}\n`)).resolves.toMatchObject({ kind: "ran", due: 9 });
    // The longest reply the pattern admits fits the limit.
    const words = ["a", "b", "c", "d"].map((word) => word.repeat(20)).join("-");
    const longest = ` ${"a".repeat(96)}=${words}-429-${"b".repeat(64)}`.repeat(8);
    await expect(run(`ran 999999999 999999991 999999991${longest}${four}\n`)).resolves.toMatchObject({
      kind: "ran",
      due: 999_999_999,
    });
    for (const bad of [
      "",
      "ran 1 1 1",
      "ran 1 2 0\n",
      "ran 2 1 2\n",
      "ran 01 1 1\n",
      "ran 1 1\n",
      // More failures than items that did not run, or one that is not an item and a code.
      "ran 1 1 0 auth.expired-sessions=57014\n",
      "ran 1 0 0 auth.expired-sessions\n",
      "ran 1 0 0 auth.expired-sessions=5701\n",
      "ran 1 0 0 auth.expired-sessions=secret\n",
      "ran 1 0 0 auth.expired-sessions=no-recipient-usr_1\n",
      "ran 1 0 0 auth.expired-sessions=ses-refused-42\n",
      "ran 1 0 0 auth/expired=57014\n",
      "ran 1 0 0 auth.expired-sessions=57014 \n",
      `ran 9 0 0${eight} b=-\n`,
      // An amount that is not one, is not called one, or stands before a failure.
      "ran 1 1 1 driftAmount:1\n",
      "ran 1 1 1 driftAmount:1.005\n",
      "ran 1 1 1 driftAmount:secret\n",
      "ran 1 1 1 type:1.00\n",
      "ran 2 1 1 driftAmount:1.00 a.b=-\n",
      `ran 1 1 1${four} eAmount:1.00\n`,
      "ran -1 0 0\n",
      "applied native-job 1 1 1\n",
      "contended\nfailed\n",
      "x".repeat(200) + "\n",
    ])
      await expect(run(bad), JSON.stringify(bad)).rejects.toThrow("unavailable");
  });

  it("stops waiting for a run when its signal aborts", async () => {
    const { path, lines, hangUps } = await host(() => undefined);
    const socket = createJobSocket(path, JOB);
    const abort = new AbortController();
    const running = socket.run(LINE, abort.signal);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    // One request at a time on a job's socket.
    await expect(socket.run(LINE, new AbortController().signal)).rejects.toThrow("unavailable");
    abort.abort();
    await expect(running).rejects.toThrow("unavailable");
    await vi.waitFor(() => expect(hangUps).toHaveBeenCalledOnce());
  });

  it("tells a pass that ended with a reply it refuses from one that may still be running", async () => {
    const failure = async (reply: string) =>
      createJobSocket((await host(() => reply)).path, JOB)
        .run(LINE, new AbortController().signal)
        .catch((error: unknown) => error);
    const refused = expect.any(ProjectionReplyRefusedError);
    // More acted than ran, and a word that is none.
    for (const reply of ["ran 1 0 2\n", "done\n"]) expect(await failure(reply), reply).toEqual(refused);
    // Cut short, or none.
    for (const reply of ["ran 1 1 1", ""]) expect(await failure(reply), JSON.stringify(reply)).not.toEqual(refused);
  });

  it("tells a request the host did not run from one it may still be running", async () => {
    const live = () => new AbortController().signal;
    const failure = (path: string) =>
      createJobSocket(path, JOB)
        .run(LINE, live())
        .catch((error: unknown) => error);
    const notRun = expect.any(ProjectionRequestNotRunError);
    // The host answers so to a line it does not serve, and to one that did not arrive in time.
    expect(await failure((await host(() => "refused\n")).path)).toEqual(notRun);
    // Nothing listens there.
    const gone =
      process.platform === "win32" ? "\\\\.\\pipe\\chase-sets-test-none" : join(tmpdir(), "no-such-job.sock");
    expect(await failure(gone)).toEqual(notRun);
    // An answer that is not one, or none, leaves open whether the job ran.
    for (const reply of ["", "refused", "refused\nrefused\n"])
      expect(await failure((await host(() => reply)).path), JSON.stringify(reply)).not.toEqual(notRun);
    // An aborted signal sends nothing; one that aborts after the line was sent leaves it open.
    const { path, lines } = await host(() => undefined);
    const socket = createJobSocket(path, JOB);
    await expect(socket.run(LINE, AbortSignal.abort())).rejects.toEqual(notRun);
    expect(lines).toEqual([]);
    const abort = new AbortController();
    const running = socket.run(LINE, abort.signal).catch((error: unknown) => error);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    abort.abort();
    expect(await running).not.toEqual(notRun);
  });

  // The host gives a line 2 s to arrive. A worker short of CPU can connect and then stall for longer, so the
  // host has hung up before the line is written. This one hangs up without its answer, so only the failed
  // write can tell.
  it.skipIf(process.platform === "win32")("knows a line it wrote after the host hung up did not run", async () => {
    const root = await mkdtemp(join(tmpdir(), "job-socket-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "job.sock");
    const impatient = new Worker(
      `const { parentPort, workerData } = require("node:worker_threads");
      require("node:net")
        .createServer({ allowHalfOpen: true }, (socket) => {
          let read = 0;
          socket.on("error", () => {});
          socket.on("data", (chunk) => (read += chunk.length));
          setTimeout(() => {
            parentPort.postMessage(read);
            socket.destroy();
          }, 50);
        })
        .listen(workerData, () => parentPort.postMessage("listening"));`,
      { eval: true, workerData: path },
    );
    cleanups.push(async () => void (await impatient.terminate()));
    const messages: unknown[] = [];
    impatient.on("message", (message) => messages.push(message));
    await vi.waitFor(() => expect(messages).toEqual(["listening"]));
    const running = createJobSocket(path, JOB)
      .run(LINE, new AbortController().signal)
      .catch((error: unknown) => error);
    for (const until = Date.now() + 400; Date.now() < until; );
    expect(await running).toBeInstanceOf(ProjectionRequestNotRunError);
    await vi.waitFor(() => expect(messages).toEqual(["listening", 0]));
  });

  it("treats a runner as due unless its next run is still ahead by the database clock", async () => {
    const query = vi.fn(async () => ({ rows: [] as unknown[] }));
    const due = createScheduledRunnerDueProbe({ query } as never);
    // Never enrolled, or its time has come.
    await expect(due(JOB)).resolves.toBe(true);
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/FROM platform_scheduled_runners\s+WHERE runner_name = \$1 AND next_run_at > now\(\)/u),
      [JOB],
    );
    query.mockResolvedValueOnce({ rows: [{ "?column?": 1 }] });
    await expect(due(JOB)).resolves.toBe(false);
  });
});
