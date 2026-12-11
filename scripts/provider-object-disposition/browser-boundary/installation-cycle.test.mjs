import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
const { execute, admit } = vi.hoisted(() => ({ execute: vi.fn(), admit: vi.fn() }));
vi.mock("node:child_process", () => ({
  execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: execute }),
  spawn: vi.fn(),
}));
vi.mock("../test-window-browser.mjs", () => ({ assertBrowserAdmission: admit }));
import { installationCycle, withInstallationCycle } from "./installation-cycle.mjs";

afterEach(() => vi.restoreAllMocks());

const timingRecords = [
  "copy-inputs:1796515200.100000",
  "resolve-dependencies:1796515200.280001",
  "build-inventory:1796515200.900000",
  "load-profile:1796515202.050000",
  "complete:1796515205.400002",
];

function stubSetupTiming(records, exactEnd = true) {
  execute
    .mockResolvedValueOnce({
      stdout: Buffer.from("provider-boundary-cleanup-stage:complete\n"),
      stderr: Buffer.alloc(0),
    })
    .mockResolvedValueOnce({
      stdout: Buffer.from(
        records.map((record) => `provider-boundary-installer-timing:${record}\n`).join("") +
          "SYNTHETIC_PRIVATE_OUTPUT\n" +
          (exactEnd ? "provider-boundary-setup-stage:complete\n" : ""),
      ),
      stderr: Buffer.alloc(0),
    });
}

it("prints only fixed duration fields after the existing successful setup and readmission", async () => {
  admit.mockClear();
  stubSetupTiming(timingRecords);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  await installationCycle("SYNTHETIC");
  expect(admit).toHaveBeenCalledOnce();
  expect(output.mock.calls).toEqual([
    ["installed-boundary per-case SYNTHETIC cleanup: complete; status=0; exact-end=true"],
    ["installed-boundary per-case SYNTHETIC setup: complete; status=0; exact-end=true"],
    [
      'installed-boundary per-case SYNTHETIC setup-timing: {"copyInputsUs":180001,"resolveDependenciesUs":619999,"buildInventoryUs":1150000,"profileAndControlsUs":3350002}',
    ],
  ]);
  expect(output.mock.invocationCallOrder[2]).toBeGreaterThan(admit.mock.invocationCallOrder[0]);
});

it.each([
  ["missing", timingRecords.slice(1)],
  ["duplicate", [...timingRecords, timingRecords[4]]],
  ["reordered", [timingRecords[1], timingRecords[0], ...timingRecords.slice(2)]],
  ["backwards", [...timingRecords.slice(0, 4), "complete:1796515201.400002"]],
  ["outside setup budget", [...timingRecords.slice(0, 4), "complete:1796515335.400002"]],
  ["unrecognized or private values", [...timingRecords.slice(0, 4), "complete:SYNTHETIC_PRIVATE"]],
])("omits %s timings without changing successful readmission", async (_, records) => {
  admit.mockClear();
  stubSetupTiming(records);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  await installationCycle("SYNTHETIC");
  expect(admit).toHaveBeenCalledOnce();
  expect(output.mock.calls).toHaveLength(2);
  expect(JSON.stringify(output.mock.calls)).not.toContain("SYNTHETIC_PRIVATE");
});

it("valid timing does not replace the setup completion marker", async () => {
  admit.mockClear();
  stubSetupTiming(timingRecords, false);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(installationCycle("SYNTHETIC")).rejects.toThrow("per-case-installation-incomplete");
  expect(admit).not.toHaveBeenCalled();
  expect(output.mock.calls).toHaveLength(1);
  expect(JSON.stringify(errors.mock.calls)).not.toContain("SYNTHETIC_PRIVATE");
});

it("does not emit setup timing when readmission refuses", async () => {
  stubSetupTiming(timingRecords);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const refusal = new Error("synthetic refusal");
  admit.mockRejectedValueOnce(refusal);
  await expect(installationCycle("SYNTHETIC")).rejects.toBe(refusal);
  expect(output.mock.calls).toHaveLength(2);
});

it("each completed case removes exact names before reinstalling and readmitting", async () => {
  execute
    .mockResolvedValueOnce({
      stdout: Buffer.from("provider-boundary-cleanup-stage:complete\n"),
      stderr: Buffer.alloc(0),
    })
    .mockResolvedValueOnce({
      stdout: Buffer.from("provider-boundary-setup-stage:complete\n"),
      stderr: Buffer.alloc(0),
    });
  vi.spyOn(console, "log").mockImplementation(() => {});
  await installationCycle("SYNTHETIC");
  expect(execute.mock.calls[0][1][0]).toMatch(/ci-cleanup\.sh$/);
  expect(execute.mock.calls[1][1][0]).toMatch(/ci-setup\.sh$/);
  expect(execute.mock.calls[1][1][1]).toBe("reinstall");
  expect(admit).toHaveBeenCalled();
});

it("a cleanup error never replaces the original case error or prints private diagnostics", async () => {
  const primary = new Error("original-case-error");
  primary.recovered = true;
  execute.mockRejectedValueOnce({
    code: 1,
    stdout: Buffer.from("SYNTHETIC_PRIVATE"),
    stderr: Buffer.from("SYNTHETIC_PRIVATE"),
  });
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(
    withInstallationCycle("SYNTHETIC", async () => {
      throw primary;
    }),
  ).rejects.toBe(primary);
  expect(JSON.stringify(output.mock.calls)).not.toContain("SYNTHETIC_PRIVATE");
  expect(primary.recovered).toBe(false);
});

it("verified restoration permits remaining cases without changing the original failure to PASS", async () => {
  const primary = new Error("original-case-error");
  execute
    .mockResolvedValueOnce({
      stdout: Buffer.from("provider-boundary-cleanup-stage:complete\n"),
      stderr: Buffer.alloc(0),
    })
    .mockResolvedValueOnce({
      stdout: Buffer.from("provider-boundary-setup-stage:complete\n"),
      stderr: Buffer.alloc(0),
    });
  vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(
    withInstallationCycle("SYNTHETIC", async () => {
      throw primary;
    }),
  ).rejects.toBe(primary);
  expect(primary.recovered).toBe(true);
});

it("each transition terminal stimulus owns its installation cycle", () => {
  const source = readFileSync(new URL("native-controls.mjs", import.meta.url), "utf8");
  const signals = source.indexOf('for (const signal of ["SIGKILL", "SIGTERM", "deadline"])');
  const cycle = source.indexOf("await runCase(", signals);
  const concurrent = source.indexOf("await withConcurrentBrowser(", signals);
  expect(signals).toBeGreaterThan(0);
  expect(cycle).toBeGreaterThan(signals);
  expect(concurrent).toBeGreaterThan(cycle);
  expect(source.slice(signals, source.indexOf('stage("15-peer-holder")'))).toContain("`${name}-${signal}`");
});

it("a removal census refusal reproduces ready-outer cleanup failure without reinstall or readmission", async () => {
  execute.mockClear();
  admit.mockClear();
  // Synthetic bytes from the two shell emitters, not recovered historical output.
  const stdout = Buffer.from(
    "provider-boundary-cleanup-stage:remove-installation\n" +
      "provider-boundary-installer-stage:source-location\n" +
      "provider-boundary-installer-stage:remove-ownership\n" +
      "provider-boundary-cleanup-installer-status:1\n",
  );
  const stderr = Buffer.from(
    "provider-boundary-installer-refused:remove-ownership-census\n" +
      "provider-boundary-cleanup-refused:remove-installation\n",
  );
  expect([stdout.length, stderr.length]).toEqual([198, 114]);
  execute.mockRejectedValueOnce({ code: 1, stdout, stderr });
  const output = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(installationCycle("ready-outer")).rejects.toThrow("per-case-installation-incomplete");
  expect(execute).toHaveBeenCalledTimes(1);
  expect(admit).not.toHaveBeenCalled();
  expect(output).toHaveBeenCalledWith(
    'installed-boundary per-case ready-outer cleanup: FAIL; {"status":1,"signal":null,"stdoutBytes":198,"stderrBytes":114,"removalStage":"remove-ownership-census","removalWitness":null,"redacted":true,"truncated":false}',
  );
});

it("a per-case cleanup failure forwards only the validated removal witness and keeps the original case error", async () => {
  // Synthetic candidate start drift (#10023 S10), not recovered historical output.
  const witness =
    "provider-boundary-removal-witness:v1;predicate=identity-drift;records=10,1,100,1,2,initial,admitted,launcher|10,1,101,1,2,initial,admitted,launcher;start-drift=1;image-drift=0;repeated-pid=0;chain-length=0\n";
  const stdout = Buffer.from(
    "provider-boundary-cleanup-stage:remove-installation\n" +
      "provider-boundary-installer-stage:source-location\n" +
      "provider-boundary-installer-stage:remove-ownership\n" +
      "provider-boundary-cleanup-installer-status:1\n",
  );
  const refused =
    "provider-boundary-installer-refused:remove-ambiguous-owner\n" +
    "provider-boundary-cleanup-refused:remove-installation\n";
  for (const [detail, removalStage, forwarded] of [
    [witness, "remove-ambiguous-owner", witness],
    [witness.replace("start-drift=1", "start-drift=0"), "unknown", null],
    [witness.replace(";chain-length=0\n", ";chain-length=0;SYNTHETIC_PRIVATE\n"), "unknown", null],
    [witness + "SYNTHETIC_PRIVATE\n", "unknown", null],
  ]) {
    execute.mockClear();
    admit.mockClear();
    const primary = new Error("original-case-error");
    execute.mockRejectedValueOnce({ code: 1, stdout, stderr: Buffer.from(detail + refused) });
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      withInstallationCycle("SYNTHETIC", async () => {
        throw primary;
      }),
    ).rejects.toBe(primary);
    expect(primary.recovered).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(admit).not.toHaveBeenCalled();
    expect(output).toHaveBeenCalledTimes(1);
    const [line] = output.mock.calls[0];
    const prefix = "installed-boundary per-case SYNTHETIC cleanup: FAIL; ";
    expect(line.startsWith(prefix)).toBe(true);
    expect(JSON.parse(line.slice(prefix.length))).toEqual({
      status: 1,
      signal: null,
      stdoutBytes: stdout.length,
      stderrBytes: Buffer.byteLength(detail + refused),
      removalStage,
      removalWitness: forwarded,
      redacted: true,
      truncated: false,
    });
    expect(line).not.toContain("SYNTHETIC_PRIVATE");
    if (!forwarded) expect(line).not.toContain("records=");
    output.mockRestore();
  }
});
