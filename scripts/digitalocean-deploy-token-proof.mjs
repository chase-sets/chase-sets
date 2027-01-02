import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseDigitalOceanDriftDigestArgs, runDigitalOceanDriftDigest } from "./digitalocean-drift-digest.mjs";
import { CANDIDATE_NAME, PROOF_WORKFLOW, REPOSITORY } from "./digitalocean-rotation-github.mjs";

const PLATFORM = fileURLToPath(new URL("../infrastructure/digitalocean/platform/", import.meta.url));

function assertWorkflow(env) {
  if (
    env.GITHUB_REPOSITORY !== REPOSITORY ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_WORKFLOW_REF !== `${REPOSITORY}/.github/workflows/${PROOF_WORKFLOW}@refs/heads/main` ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch"
  ) {
    throw new Error("Candidate proof requires the protected main workflow");
  }
}

function quietCommand(command, args, { env, cwd, timeout }, spawnImpl = spawn) {
  return new Promise((resolveCommand) => {
    try {
      const child = spawnImpl(command, args, { env, cwd, stdio: "ignore", signal: AbortSignal.timeout(timeout) });
      child.on("error", () => resolveCommand(1));
      child.on("close", (code) => resolveCommand(code ?? 1));
    } catch {
      resolveCommand(1);
    }
  });
}

export async function proveCandidate(env, { execute = quietCommand, write = console.log } = {}) {
  assertWorkflow(env);
  const target = env.TARGET_ENVIRONMENT;
  if (!["staging", "production"].includes(target)) throw new Error("Candidate proof needs one platform environment");
  let candidate;
  try {
    candidate = JSON.parse(env[CANDIDATE_NAME]);
  } catch {
    throw new Error("Candidate credential is missing or invalid");
  }
  if (
    !/^[a-f0-9-]{36}$/.test(env.CANDIDATE_ID ?? "") ||
    candidate?.id !== env.CANDIDATE_ID ||
    typeof candidate.accessToken !== "string" ||
    !/^doo_v1_[A-Za-z0-9_-]+$/.test(candidate.accessToken)
  ) {
    throw new Error("Candidate nonce or access-token shape does not match");
  }
  if (!env.RUNNER_TEMP || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY)
    throw new Error("Proof backend credentials are unavailable");
  const home = Object.fromEntries(
    ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP"]
      .map((key) => [key, env[key]])
      .filter(([, value]) => value),
  );
  const run = async (label, command, args, childEnv, timeout, allowDrift = false) => {
    const code = await execute(command, args, { env: childEnv, cwd: PLATFORM, timeout });
    if (code !== 0 && !(allowDrift && code === 2)) {
      throw new Error(`${label} failed; provider diagnostics were suppressed`);
    }
    write(`${label} passed${code === 2 ? " (Terraform reported drift; nothing applied)" : ""}`);
  };
  const doctl = { ...home, DIGITALOCEAN_ACCESS_TOKEN: candidate.accessToken };
  await run(
    "DOKS kubeconfig read",
    "doctl",
    ["kubernetes", "cluster", "kubeconfig", "show", `chase-sets-${target}-doks`],
    doctl,
    60_000,
  );
  await run("Registry read", "doctl", ["registry", "get"], doctl, 60_000);
  const dir = await mkdtemp(join(resolve(env.RUNNER_TEMP), "do-deploy-proof-"));
  try {
    const terraform = {
      ...home,
      TF_DATA_DIR: dir,
      TF_INPUT: "false",
      TF_IN_AUTOMATION: "true",
      TF_WORKSPACE: "default",
      AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
      TF_VAR_spaces_access_id: env.AWS_ACCESS_KEY_ID,
      TF_VAR_spaces_secret_key: env.AWS_SECRET_ACCESS_KEY,
      TF_VAR_digitalocean_token: candidate.accessToken,
      TF_VAR_environment: target,
      TF_VAR_doks_ingress_target: env.DOKS_INGRESS_TARGET ?? "",
    };
    await run(
      "Terraform backend and provider initialization",
      "terraform",
      [
        "init",
        "-input=false",
        "-lock=false",
        "-lockfile=readonly",
        "-backend-config=../spaces.s3.tfbackend",
        `-backend-config=key=landing/${target}.tfstate`,
      ],
      terraform,
      180_000,
    );
    await run(
      "Terraform state contains the platform database",
      "terraform",
      ["state", "show", "-no-color", "digitalocean_database_cluster.postgres"],
      terraform,
      90_000,
    );
    await run(
      "Live read-only Terraform refresh plan",
      "terraform",
      ["plan", "-refresh-only", "-input=false", "-lock=false", "-detailed-exitcode"],
      terraform,
      300_000,
      true,
    );
  } finally {
    // `mkdtemp` created this exact directory under RUNNER_TEMP.
    await rm(dir, { recursive: true, force: true });
  }
}

export async function proveProductionDrift(env, execute = promisify(execFile)) {
  assertWorkflow(env);
  if (!env.DIGITALOCEAN_ACCESS_TOKEN || env.TARGET_ENVIRONMENT !== "production") {
    throw new Error("Production read-only proof token is unavailable");
  }
  let failed = false;
  const proof = await runDigitalOceanDriftDigest(parseDigitalOceanDriftDigestArgs([], {}), {
    execFile: async (command, args, options) => {
      try {
        return await execute(command, args, { ...options, timeout: 30_000, env });
      } catch {
        failed = true;
        throw new Error("DigitalOcean read failed");
      }
    },
  });
  if (
    failed ||
    !proof.passesDigestGate ||
    Object.values(proof.record.collections).some((c) => c.status !== "success")
  ) {
    throw new Error("Production read-only drift proof failed");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "--drift") {
      await proveProductionDrift(process.env);
      console.log("Production drift reads passed");
    } else {
      await proveCandidate(process.env);
    }
  } catch (error) {
    const message = error?.message ?? "";
    console.error(
      /^(?:Candidate |Proof backend |DOKS kubeconfig read |Registry read |Terraform (?:backend|state) |Live read-only Terraform |Production read-only )/.test(
        message,
      )
        ? message
        : "Candidate proof failed",
    );
    process.exitCode = 1;
  }
}
