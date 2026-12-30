import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const STATE_BUCKET = "chase-sets-terraform-state";
export const SPACES_ENDPOINT = "https://nyc3.digitaloceanspaces.com";
// All attempts together must fit the five minutes GitHub gives a cancelled job to finish.
export const STORE_ATTEMPTS = 3;
export const RETRY_DELAY_MS = 5_000;
export const COMMAND_TIMEOUT_MS = 30_000;

function defaultCommandOutput(command, args) {
  return new Promise((resolvePromise, reject) => {
    execFile(
      command,
      args,
      {
        env: { ...process.env, AWS_DEFAULT_REGION: "us-east-1", AWS_EC2_METADATA_DISABLED: "true" },
        maxBuffer: 1024 * 1024,
        timeout: COMMAND_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) return resolvePromise(stdout);
        // Report only the provider's error code, never its response or the command output.
        const code = /\(([A-Za-z0-9]{1,40})\)/.exec(stderr)?.[1];
        reject(new Error(code ? `storage error ${code}` : `storage command failed (exit ${error.code ?? "unknown"})`));
      },
    );
  });
}

export function recoveryStateKey({ environment, runId, runAttempt }) {
  if (!["staging", "production"].includes(environment)) throw new Error("--environment must be staging or production.");
  for (const value of [runId, runAttempt]) {
    if (!/^[1-9][0-9]*$/.test(value ?? "")) throw new Error("GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must be set.");
  }
  return `recovery/${environment}/${runId}-${runAttempt}.tfstate`;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Stores Terraform's errored state beside the remote state and proves the copy by reading it back.
export async function storeErroredState(options, dependencies = {}) {
  const key = recoveryStateKey(options);
  if (!existsSync(options.statePath)) return { status: "absent", key };

  const commandOutput = dependencies.commandOutput ?? defaultCommandOutput;
  const wait = dependencies.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const object = ["--bucket", STATE_BUCKET, "--key", key, "--endpoint-url", SPACES_ENDPOINT];
  const expected = sha256(await readFile(options.statePath));
  const scratch = await mkdtemp(join(options.tempDirectory ?? tmpdir(), "terraform-errored-state-"));
  const readBack = join(scratch, "read-back");
  let reason;
  try {
    for (let attempt = 1; attempt <= STORE_ATTEMPTS; attempt += 1) {
      if (attempt > 1) await wait(RETRY_DELAY_MS);
      try {
        await rm(readBack, { force: true });
        await commandOutput("aws", [
          "s3api",
          "put-object",
          ...object,
          "--acl",
          "private",
          "--content-type",
          "application/json",
          "--body",
          options.statePath,
        ]);
        await commandOutput("aws", ["s3api", "get-object", ...object, readBack]);
        if (sha256(await readFile(readBack)) !== expected) throw new Error("the stored copy did not match");
        return { status: "stored", key };
      } catch (error) {
        reason = error.message;
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return { status: "failed", key, reason };
}

export function erroredStateSummary({ status, key, reason }, environment) {
  const heading = `### ${environment === "production" ? "Production" : "Staging"} Terraform errored state`;
  const detail = {
    absent: "Terraform left no `errored.tfstate`. Check whether apply completed before the job stopped.",
    stored:
      `Stored and verified as \`${key}\` in the private Terraform state bucket. ` +
      "Follow Terraform Errored State Recovery in the platform deployment runbook.",
    failed:
      `**Not stored.** Writing or verifying \`${key}\` failed (${reason}). ` +
      "Treat any object at that key as unverified and follow Terraform Errored State Recovery in the platform deployment runbook before any retry.",
  }[status];
  return `${heading}\n${detail}\n`;
}

function readOption(argv, name) {
  return argv.find((argument) => argument.startsWith(`${name}=`))?.slice(name.length + 1);
}

async function main(argv, env) {
  const environment = readOption(argv, "--environment");
  const statePath = readOption(argv, "--state-path");
  if (!statePath) throw new Error("--state-path is required.");
  const result = await storeErroredState({
    environment,
    statePath,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    tempDirectory: env.RUNNER_TEMP || undefined,
  });
  const summary = erroredStateSummary(result, environment);
  console.log(summary);
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, summary);
  return result.status === "failed" ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    async (error) => {
      process.exitCode = 1;
      const summary = `### Terraform errored state\n**Not stored.** ${error.message}\n`;
      console.error(summary);
      if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
    },
  );
}
