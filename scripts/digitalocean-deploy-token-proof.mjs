import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseDigitalOceanDriftDigestArgs, runDigitalOceanDriftDigest } from "./digitalocean-drift-digest.mjs";
import { CANDIDATE_NAME, PROOF_WORKFLOW, REPOSITORY } from "./digitalocean-rotation-github.mjs";

const INFRA = fileURLToPath(new URL("../infrastructure/digitalocean/", import.meta.url));
const PLAN_ROOTS = { platform: "landing", "environment-dns": "environment-dns" };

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

function quietCommand(command, args, { env, cwd, timeout, capture, input }, spawnImpl = spawn) {
  return new Promise((resolveCommand) => {
    let stdout = "";
    let overflow = false;
    const failed = () => resolveCommand({ code: 1, stdout: "" });
    try {
      const child = spawnImpl(command, args, {
        env,
        cwd,
        stdio: [input === undefined ? "ignore" : "pipe", capture ? "pipe" : "ignore", "ignore"],
        signal: AbortSignal.timeout(timeout),
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        if (stdout.length + chunk.length > 24_000_000) {
          overflow = true;
          child.kill();
        } else if (!overflow) stdout += chunk;
      });
      child.stdin?.on("error", failed);
      child.stdin?.end(input);
      child.on("error", failed);
      child.on("close", (code) => resolveCommand(overflow ? { code: 1, stdout: "" } : { code: code ?? 1, stdout }));
    } catch {
      failed();
    }
  });
}

const present = (value) => typeof value === "string" && value.trim().length > 0;

function hasPostgresUriPassword(value) {
  if (!present(value)) return false;
  try {
    const uri = new URL(value);
    return ["postgres:", "postgresql:"].includes(uri.protocol) && uri.password.length > 0;
  } catch {
    return false;
  }
}

function validateKubeconfig(config) {
  const context = config.contexts?.find(({ name }) => name === config["current-context"])?.context;
  const cluster = config.clusters?.find(({ name }) => name === context?.cluster)?.cluster;
  const auth = config.users?.find(({ name }) => name === context?.user)?.user;
  return (
    present(context?.cluster) &&
    present(context?.user) &&
    present(cluster?.server) &&
    (present(auth?.token) ||
      present(auth?.exec?.command) ||
      (present(auth?.["client-certificate-data"]) && present(auth?.["client-key-data"])))
  );
}

function refreshedDatabase(plan) {
  // The prior state in a saved normal plan is the state after its live refresh.
  const resources = plan.prior_state?.values?.root_module?.resources ?? [];
  const ofType = (type, name) => resources.filter((r) => r.mode === "managed" && r.type === type && r.name === name);
  const clusters = ofType("digitalocean_database_cluster", "postgres");
  const users = ofType("digitalocean_database_user", "contexts");
  const listeners = ofType("digitalocean_database_user", "wake_listeners");
  const pools = ofType("digitalocean_database_connection_pool", "contexts");
  if (
    clusters.length !== 1 ||
    ![users, listeners, pools].every((group) => group.length > 0) ||
    clusters.some(({ values }) => !present(values?.password) || !hasPostgresUriPassword(values?.uri)) ||
    [...users, ...listeners].some(({ values }) => !present(values?.password)) ||
    pools.some(
      ({ index, values }) =>
        !present(values?.password) &&
        !users.some(
          (user) => user.index === index && values?.user === user.values?.name && present(user.values?.password),
        ),
    )
  ) {
    throw new Error("Terraform refreshed credential check failed");
  }
  return { cluster: clusters[0].values, users, listeners, pools };
}

export function provesRefreshedCredentials(plan) {
  const { cluster: _, users, listeners, pools } = refreshedDatabase(plan);
  return { clusters: 1, users: users.length, listeners: listeners.length, pools: pools.length };
}

async function proveDatabaseApi(plan, token, fetchImpl) {
  const { cluster, users, listeners, pools } = refreshedDatabase(plan);
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(cluster.id)) {
    throw new Error("Terraform refreshed credential check failed: missing cluster ID");
  }
  const base = `https://api.digitalocean.com/v2/databases/${cluster.id}`;
  const get = async (suffix) => {
    const response = await fetchImpl(`${base}${suffix}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error("Database credential response refused");
    return response.json();
  };
  let database, rawUsers, rawPools;
  try {
    [{ database }, { users: rawUsers }, { pools: rawPools }] = await Promise.all([
      get(""),
      get("/users?per_page=200"),
      get("/pools?per_page=200"),
    ]);
  } catch {
    throw new Error("Terraform refreshed credential check failed: API read refused");
  }
  const passwords = new Map(Array.isArray(rawUsers) ? rawUsers.map((u) => [u?.name, u?.password]) : []);
  const apiPools = new Map(Array.isArray(rawPools) ? rawPools.map((p) => [p?.name, p]) : []);
  if (
    database?.id !== cluster.id ||
    !present(database.connection?.user) ||
    !present(database.connection?.password) ||
    !hasPostgresUriPassword(database.connection?.uri) ||
    [...users, ...listeners].some(({ values }) => !present(values?.name) || !present(passwords.get(values.name))) ||
    pools.some(({ values }) => {
      const pool = apiPools.get(values?.name);
      return (
        !pool || pool.user !== values.user || !(present(pool.connection?.password) || present(passwords.get(pool.user)))
      );
    })
  ) {
    throw new Error("Terraform refreshed credential check failed: API omitted a credential");
  }
}

export async function proveCandidate(env, { execute = quietCommand, write = console.log, fetchImpl = fetch } = {}) {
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
  if (
    !env.RUNNER_TEMP ||
    !env.AWS_ACCESS_KEY_ID ||
    !env.AWS_SECRET_ACCESS_KEY ||
    !present(env.DIGITALOCEAN_ACCESS_TOKEN)
  )
    throw new Error("Proof backend credentials are unavailable");
  const home = Object.fromEntries(
    ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP"]
      .map((key) => [key, env[key]])
      .filter(([, value]) => value),
  );
  const run = async (label, command, args, options) => {
    const { code, stdout } = await execute(command, args, options);
    if (code !== 0)
      throw new Error(
        `${label} failed${code === 2 ? " (plan not a no-op)" : ""}; provider diagnostics were suppressed`,
      );
    return stdout;
  };
  const json = (raw, label) => {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`${label} failed; provider diagnostics were suppressed`);
    }
  };
  const doctl = { ...home, DIGITALOCEAN_ACCESS_TOKEN: candidate.accessToken };
  const kubeconfig = await run(
    "DOKS kubeconfig read",
    "doctl",
    ["kubernetes", "cluster", "kubeconfig", "show", `chase-sets-${target}-doks`],
    { env: doctl, cwd: INFRA, timeout: 60_000, capture: true },
  );
  const config = json(
    await run(
      "DOKS kubeconfig read",
      "ruby",
      ["-rjson", "-ryaml", "-e", "STDOUT.write(JSON.generate(YAML.safe_load(STDIN.read, aliases: false)))"],
      { env: home, cwd: INFRA, timeout: 30_000, input: kubeconfig, capture: true },
    ),
    "DOKS kubeconfig read",
  );
  if (!validateKubeconfig(config)) throw new Error("DOKS kubeconfig read failed: missing cluster, context, or auth");
  write("DOKS kubeconfig: cluster, context and auth present");
  await run("Registry read", "doctl", ["registry", "get"], { env: doctl, cwd: INFRA, timeout: 60_000 });
  write("Registry read passed");
  const dir = await mkdtemp(join(resolve(env.RUNNER_TEMP), "do-deploy-proof-"));
  try {
    for (const [root, backend] of Object.entries(PLAN_ROOTS)) {
      const cwd = join(INFRA, root);
      const terraform = {
        ...home,
        ...Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("TF_VAR_"))),
        TF_DATA_DIR: join(dir, root),
        TF_INPUT: "false",
        TF_IN_AUTOMATION: "true",
        TF_WORKSPACE: "default",
        AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
        AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
        TF_VAR_spaces_access_id: env.AWS_ACCESS_KEY_ID,
        TF_VAR_spaces_secret_key: env.AWS_SECRET_ACCESS_KEY,
        TF_VAR_environment: target,
      };
      const invoke = (label, args, timeout, token, capture = false) =>
        run(label, "terraform", args, {
          env: { ...terraform, TF_VAR_digitalocean_token: token },
          cwd,
          timeout,
          capture,
        });
      await invoke(
        "Terraform backend and provider initialization",
        [
          "init",
          "-input=false",
          "-lock=false",
          "-lockfile=readonly",
          "-backend-config=../spaces.s3.tfbackend",
          `-backend-config=key=${backend}/${target}.tfstate`,
        ],
        180_000,
        candidate.accessToken,
      );
      const planArgs = ["plan", "-input=false", "-lock=false", "-detailed-exitcode"];
      const planFile = join(dir, `${root}.tfplan`);
      await invoke(`Terraform ${root} live-token plan`, planArgs, 300_000, env.DIGITALOCEAN_ACCESS_TOKEN);
      await invoke(
        `Terraform ${root} candidate plan`,
        [...planArgs, `-out=${planFile}`],
        300_000,
        candidate.accessToken,
      );
      if (root === "platform") {
        const refreshed = json(
          await invoke(
            "Terraform refreshed credential check",
            ["show", "-json", planFile],
            90_000,
            candidate.accessToken,
            true,
          ),
          "Terraform refreshed credential check",
        );
        const { clusters, users, listeners, pools } = provesRefreshedCredentials(refreshed);
        // The provider retains an old password if a scoped API response omits it.
        await proveDatabaseApi(refreshed, candidate.accessToken, fetchImpl);
        write(
          `Refreshed database credentials present: clusters=${clusters}, users=${users}, wake listeners=${listeners}, pools=${pools}`,
        );
      }
      write(`Terraform ${root}: both plans are no-ops`);
    }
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
      /^(?:Candidate |Proof backend |DOKS kubeconfig read |Registry read |Terraform (?:backend|platform|environment-dns|refreshed) |Production read-only )/.test(
        message,
      )
        ? message
        : "Candidate proof failed",
    );
    process.exitCode = 1;
  }
}
