import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildMinimalProcessEnvironment } from "./lib/process.mjs";
import { isValidTimingRecord, timingRecordLine } from "./provider-browser-install-timing.mjs";

export const INSTALLER_TIMEOUT_SECONDS = 600;
const INSTALLER_TIMEOUT_GRACE_MS = 5_000;
const INSTALLER_STEP = "Install provider browser boundary";
const supervisorArgument = "--installer-process-group";

// Root signalling reaches noninteractive sudo descendants of this owned group.
function signalGroup(pid, signal) {
  const result = spawnSync("sudo", ["-n", "/bin/kill", `-${signal}`, "--", `-${pid}`], {
    stdio: "ignore",
    timeout: 1_000,
  });
  if (result.status === 0) return;
  try {
    process.kill(-pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return;
  }
  throw new Error("provider-browser-install group signalling refused");
}

export function runInstaller({
  identity,
  env = process.env,
  timeoutSeconds = INSTALLER_TIMEOUT_SECONDS,
  installerCommand,
  installerArgs,
  installerEnv = {},
  cancelSignal,
  now = () => new Date(),
  spawnImpl = spawn,
  signalGroupImpl = signalGroup,
  write = (line) => console.log(line),
} = {}) {
  const startedAt = now().toISOString();
  const base = {
    ...identity,
    step: INSTALLER_STEP,
    startedAt,
    endedAt: startedAt,
    elapsedMs: 0,
    phase: "runner-identity",
    source: "provider-download",
    cache: "not-applicable",
    retryCount: 0,
    terminalOutcome: "refused",
  };
  if (
    !isValidTimingRecord(base) ||
    env.INSTALLER_TIMEOUT_SECONDS !== "600" ||
    !Number.isSafeInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > INSTALLER_TIMEOUT_SECONDS
  ) {
    throw new Error("provider-browser-install authority or 600-second bound refused");
  }
  const childEnv = buildMinimalProcessEnvironment(env, { GITHUB_ACTIONS: env.GITHUB_ACTIONS, ...installerEnv });
  let cache = base.cache;
  let failure;
  let stopping = false;
  let settled = false;
  let deadline;
  let child;
  let released = false;
  let abortListener;
  let spawned = false;
  let startRefused = false;

  return new Promise((resolve) => {
    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (abortListener && cancelSignal) cancelSignal.removeEventListener("abort", abortListener);
      const endedAt = now().toISOString();
      const record = {
        ...base,
        endedAt,
        elapsedMs: Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)),
        phase: failure ? base.phase : "terminal",
        cache,
        terminalOutcome: failure ?? "success",
      };
      write(timingRecordLine(record));
      resolve({
        status: failure ? 1 : status,
        record,
        ...(startRefused ? { startRefused } : {}),
      });
    };
    const stop = (outcome) => {
      if (stopping || settled) return;
      stopping = true;
      failure = outcome;
      clearTimeout(deadline);
      try {
        signalGroupImpl(child.pid, "TERM");
      } catch {
        failure = "cleanup-failure";
      }
      // A shell exit must not cancel the grace timer: descendants can ignore
      // TERM and close inherited streams while remaining in the owned group.
      setTimeout(() => {
        try {
          signalGroupImpl(child.pid, "KILL");
        } catch {
          failure = "cleanup-failure";
        }
        finish(1);
      }, INSTALLER_TIMEOUT_GRACE_MS);
    };
    try {
      const installerSpec = Buffer.from(
        JSON.stringify({ command: installerCommand, args: installerArgs }),
        "utf8",
      ).toString("base64url");
      child = spawnImpl(process.execPath, [fileURLToPath(import.meta.url), supervisorArgument, installerSpec], {
        detached: true,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        windowsHide: true,
      });
    } catch {
      startRefused = true;
      failure = "refused";
      finish(1);
      return;
    }
    if (!Number.isSafeInteger(child.pid) || child.pid < 1) {
      startRefused = true;
      failure = "refused";
      child.once("error", () => {});
      finish(1);
      return;
    }

    const consume = (stream) => {
      let pending = "";
      stream.on("data", (chunk) => {
        if (settled || stopping) return;
        // Only fixed classifications survive; raw provider output is neither
        // relayed nor accumulated without a bound.
        const text = pending + String(chunk);
        pending = text.slice(text.lastIndexOf("\n") + 1).slice(-4096);
        if (/checksum.*(fail|mismatch)|sha256.*mismatch/i.test(text)) failure = "checksum-failure";
        if (/cache.*restore.*fail/i.test(text)) failure = "cache-restore-failure";
        if (/partial.download|incomplete.download|download.*fail/i.test(text)) failure ??= "partial-download";
        if (/fallback.browser|executablePath.*\/usr\/bin/i.test(text)) failure = "refused";
        if (/Downloading (Chromium|Chrome|FFmpeg)/.test(text)) cache = "miss";
        if (failure) stop(failure);
      });
    };
    consume(child.stdout);
    consume(child.stderr);
    deadline = setTimeout(() => stop("timeout"), timeoutSeconds * 1000);
    if (cancelSignal) {
      abortListener = () => stop("cancelled");
      if (cancelSignal.aborted) abortListener();
      else cancelSignal.addEventListener("abort", abortListener, { once: true });
    }
    child.once("message", (message) => {
      if (stopping || settled) return;
      if (message?.installerStatus !== 0) {
        stop("refused");
        return;
      }
      released = true;
      child.send("release");
    });
    child.once("spawn", () => {
      spawned = true;
    });
    child.on("error", () => {
      if (stopping || settled) return;
      if (spawned) {
        stop("refused");
        return;
      }
      startRefused = true;
      failure = "refused";
      finish(1);
    });
    child.once("close", (status) => {
      if (stopping || settled) return;
      if (status !== 0 || !released) {
        stop("refused");
        return;
      }
      finish(0);
    });
  });
}

export function superviseInstaller({
  runtime = process,
  spawnImpl = spawn,
  signalGroupImpl = signalGroup,
  installerCommand,
  installerArgs,
} = {}) {
  // This detached group leader survives TERM and installer exit until the
  // owner releases it or kills the group, reserving its group id during grace.
  runtime.on("SIGTERM", () => {});
  const installer = spawnImpl(installerCommand, installerArgs, {
    stdio: ["ignore", "inherit", "inherit"],
  });
  installer.once("error", () => runtime.send({ installerStatus: 1 }));
  installer.once("close", (status) => runtime.send({ installerStatus: status ?? 1 }));
  runtime.once("message", (message) => {
    if (message === "release") runtime.exit(0);
  });
  runtime.once("disconnect", () => {
    try {
      signalGroupImpl(runtime.pid, "TERM");
    } catch {
      /* The KILL deadline remains mandatory. */
    }
    setTimeout(() => signalGroupImpl(runtime.pid, "KILL"), INSTALLER_TIMEOUT_GRACE_MS);
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href &&
  process.argv[2] === supervisorArgument
) {
  let installerSpec;
  try {
    installerSpec = JSON.parse(Buffer.from(process.argv[3], "base64url").toString("utf8"));
  } catch {
    process.exitCode = 1;
  }
  if (process.exitCode !== 1) {
    superviseInstaller({
      installerCommand: installerSpec.command,
      installerArgs: installerSpec.args,
    });
  }
}
