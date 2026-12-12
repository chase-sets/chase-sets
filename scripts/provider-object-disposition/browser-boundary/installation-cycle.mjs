import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertBrowserAdmission } from "../test-window-browser.mjs";
import { refusalStage } from "./ownership-controls.mjs";
import { removalWitness } from "./protocol.mjs";

const execute = promisify(execFile);
const setupTimeoutMs = 120_000;
const timingPrefix = "provider-boundary-installer-timing:";
const timingStages = ["copy-inputs", "resolve-dependencies", "build-inventory", "load-profile", "complete"];

function setupTimings(stdout) {
  const records = stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => line.startsWith(timingPrefix));
  if (records.length !== timingStages.length) return null;

  const clock = [];
  for (const [index, record] of records.entries()) {
    const match = /^([a-z-]+):([0-9]{10})\.([0-9]{6})$/.exec(record.slice(timingPrefix.length));
    if (!match || match[1] !== timingStages[index]) return null;
    const sample = BigInt(match[2] + match[3]);
    if (index > 0 && sample < clock[index - 1]) return null;
    clock.push(sample);
  }
  if (clock.at(-1) - clock[0] > BigInt(setupTimeoutMs) * 1_000n) return null;

  return {
    copyInputsUs: Number(clock[1] - clock[0]),
    resolveDependenciesUs: Number(clock[2] - clock[1]),
    buildInventoryUs: Number(clock[3] - clock[2]),
    profileAndControlsUs: Number(clock[4] - clock[3]),
  };
}

export async function withInstallationCycle(id, test) {
  let primary;
  let recovered = false;
  try {
    await test();
  } catch (error) {
    primary = error;
  }
  try {
    await installationCycle(id);
    recovered = true;
  } catch (error) {
    primary ??= error;
  }
  if (primary) {
    primary.recovered = recovered && !primary.cleanupUnknown;
    throw primary;
  }
}

export async function installationCycle(id) {
  let measuredSetup = null;
  for (const [name, args, timeout, prefix] of [
    ["ci-cleanup.sh", [], 5000, "cleanup"],
    ["ci-setup.sh", ["reinstall"], setupTimeoutMs, "setup"],
  ]) {
    const env = Object.fromEntries(
      [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "PNPM_HOME",
        "GITHUB_ACTIONS",
        "RUNNER_ENVIRONMENT",
        "ImageOS",
        "ImageVersion",
        "BOUNDARY_HEAD_SHA",
      ]
        .filter((key) => process.env[key] !== undefined)
        .map((key) => [key, process.env[key]]),
    );
    try {
      const { stdout, stderr } = await execute("/bin/bash", [fileURLToPath(new URL(name, import.meta.url)), ...args], {
        env,
        timeout,
        maxBuffer: 1048576,
        encoding: "buffer",
      });
      assert.equal(stderr.length, 0);
      assert.ok(
        stdout
          .subarray(-`provider-boundary-${prefix}-stage:complete\n`.length)
          .equals(Buffer.from(`provider-boundary-${prefix}-stage:complete\n`)),
      );
      if (prefix === "setup") measuredSetup = setupTimings(stdout);
      console.log(`installed-boundary per-case ${id} ${prefix}: complete; status=0; exact-end=true`);
    } catch (error) {
      // removalRefusal validates the whole cleanup envelope; only its closed
      // stage and witness line are forwarded, never the raw output.
      const removal = prefix === "cleanup" ? refusalStage(error) : null;
      console.error(
        `installed-boundary per-case ${id} ${prefix}: FAIL; ${JSON.stringify({
          status: Number.isInteger(error.code) ? error.code : null,
          signal: ["SIGTERM", "SIGKILL"].includes(error.signal) ? error.signal : null,
          stdoutBytes: error.stdout?.length ?? null,
          stderrBytes: error.stderr?.length ?? null,
          removalStage: removal,
          removalWitness:
            removal === "remove-ambiguous-owner" ? removalWitness(`${String(error.stderr).split("\n", 1)[0]}\n`) : null,
          redacted: true,
          truncated: error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        })}`,
      );
      throw new Error("per-case-installation-incomplete");
    }
  }
  await assertBrowserAdmission();
  if (measuredSetup) console.log(`installed-boundary per-case ${id} setup-timing: ${JSON.stringify(measuredSetup)}`);
}
