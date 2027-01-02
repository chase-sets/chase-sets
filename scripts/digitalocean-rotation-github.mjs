import { spawn } from "node:child_process";
import { bundleName, parseState, ROTATION_ENVIRONMENT, stateName } from "./digitalocean-token-refresh.mjs";

export const REPOSITORY = "chase-sets/chase-sets";
export const CLIENT_NAME = "DIGITALOCEAN_OAUTH_CLIENT";
const GITHUB_HOST = "github.com";
const HOSTED_REPO = `${GITHUB_HOST}/${REPOSITORY}`;
const CLIENT_FINGERPRINT = "DIGITALOCEAN_OAUTH_CLIENT_FINGERPRINT";
const SEED_PROOF = "DIGITALOCEAN_OAUTH_SEED_PROOF";
export const CANDIDATE_NAME = "DIGITALOCEAN_ACCESS_TOKEN_CANDIDATE";
export const PROOF_WORKFLOW = "platform-digitalocean-deploy-token-proof.yml";
export const REFRESH_WORKFLOW = "platform-digitalocean-token-refresh.yml";
const RELEASE = "platform-production.yml";
const HOUR = 3_600_000;
const GH_CHILD_ENV = [
  "PATH",
  "Path",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "SystemRoot",
  "TEMP",
  "TMP",
  "GH_TOKEN",
  "GH_CONFIG_DIR",
  "XDG_CONFIG_HOME",
];

export function runGh(args, input = null, env = process.env, spawnImpl = spawn) {
  const childEnv = Object.fromEntries(
    GH_CHILD_ENV.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]),
  );
  return new Promise((resolve, reject) => {
    let output = "";
    try {
      const child = spawnImpl("gh", args, {
        env: { ...childEnv, GH_HOST: GITHUB_HOST, GH_PROMPT_DISABLED: "1" },
        stdio: [input === null ? "ignore" : "pipe", "pipe", "ignore"],
        windowsHide: true,
        signal: AbortSignal.timeout(45_000),
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (output.length < 4_000_000) output += chunk;
        else child.kill();
      });
      child.on("error", () => reject(new Error("GitHub CLI request failed")));
      child.on("close", (code) => (code === 0 ? resolve(output) : reject(new Error("GitHub CLI request failed"))));
      if (input !== null) {
        child.stdin.on("error", () => reject(new Error("GitHub CLI input failed")));
        child.stdin.end(input);
      }
    } catch {
      reject(new Error("GitHub CLI request failed"));
    }
  });
}

export function provesDnsSecretApply(jobs, retiredAt) {
  const evidence = [
    ["Deploy Staging", "Converge staging preview DNS-01 token and renewal"],
    ["Deploy Production", "Install production DOKS ingress and certificate add-ons"],
  ];
  return evidence.every(([jobName, stepName]) =>
    jobs.some(
      (j) =>
        j.name === jobName &&
        j.conclusion === "success" &&
        Date.parse(j.started_at) >= retiredAt + 6 * HOUR &&
        j.steps?.some(
          (s) =>
            s.name === stepName && s.conclusion === "success" && Date.parse(s.started_at) >= Date.parse(j.started_at),
        ),
    ),
  );
}

export function provesDeployCandidate(run, jobs, candidate) {
  return (
    run.path === `.github/workflows/${PROOF_WORKFLOW}` &&
    run.repository?.full_name === REPOSITORY &&
    run.head_repository?.full_name === REPOSITORY &&
    run.head_branch === "main" &&
    run.run_attempt === 1 &&
    run.event === "workflow_dispatch" &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    run.display_title === `DigitalOcean DEPLOY proof ${candidate.id}` &&
    Date.parse(run.created_at) >= candidate.issuedAt &&
    ["staging", "production"].every((env) =>
      jobs.some(
        (j) =>
          j.name === `Proof ${env}` &&
          j.conclusion === "success" &&
          j.steps?.some((s) => s.name === "Prove candidate read access" && s.conclusion === "success") &&
          (env !== "production" ||
            j.steps?.some((s) => s.name === "Verify production drift reads" && s.conclusion === "success")),
      ),
    )
  );
}

export function provesSeedRun(run) {
  return (
    run.path === `.github/workflows/${REFRESH_WORKFLOW}` &&
    run.repository?.full_name === REPOSITORY &&
    run.head_repository?.full_name === REPOSITORY &&
    run.head_branch === "main" &&
    run.run_attempt === 1 &&
    run.event === "workflow_dispatch" &&
    run.status === "completed" &&
    run.conclusion === "success" &&
    run.display_title === "DigitalOcean OAuth prove ALL"
  );
}

export function rotationGithub(gh = runGh) {
  const path = `repos/${REPOSITORY}`;
  const api = async (endpoint, ...flags) =>
    JSON.parse(await gh(["api", "--hostname", GITHUB_HOST, `${path}/${endpoint}`, ...flags]));
  const secret = (target, name, value) => gh(["secret", "set", name, "--repo", HOSTED_REPO, "--env", target], value);
  const setVar = (name, body) =>
    gh(["variable", "set", name, "--repo", HOSTED_REPO, "--env", ROTATION_ENVIRONMENT], body);
  const secrets = async (target) =>
    new Set(
      (await api(`environments/${target}/secrets?per_page=100`, "--paginate", "--slurp")).flatMap((page) =>
        page.secrets.map(({ name }) => name),
      ),
    );
  let variables;
  async function getVar(name) {
    variables ??= (
      await api(`environments/${ROTATION_ENVIRONMENT}/variables?per_page=100`, "--paginate", "--slurp")
    ).flatMap((page) => page.variables);
    return variables.find((item) => item.name === name)?.value;
  }
  return {
    readState: async (set, chains) => parseState(await getVar(stateName(set)), chains),
    saveState: (set, value) => setVar(stateName(set), JSON.stringify(value)),
    readClientFingerprint: () => getVar(CLIENT_FINGERPRINT),
    saveClientFingerprint: (value) => setVar(CLIENT_FINGERPRINT, value),
    saveSeedProof: (runId, sets) => setVar(SEED_PROOF, JSON.stringify({ runId, sets })),
    async verifySeedProof(set, chains, seedProof) {
      const proof = JSON.parse((await getVar(SEED_PROOF)) ?? "null");
      return (
        !!seedProof &&
        /^[1-9][0-9]{5,17}$/.test(proof?.runId ?? "") &&
        chains.every((chain) => proof.sets?.[set]?.[chain] === seedProof[chain]) &&
        provesSeedRun(await api(`actions/runs/${proof.runId}`))
      );
    },
    saveBundle: (set, chain, value) => secret(ROTATION_ENVIRONMENT, bundleName(set, chain), JSON.stringify(value)),
    saveClient: (client) => secret(ROTATION_ENVIRONMENT, CLIENT_NAME, JSON.stringify(client)),
    saveDeployCandidate: ({ id, accessToken }) =>
      Promise.all(
        ["staging", "production"].map((target) => secret(target, CANDIDATE_NAME, JSON.stringify({ id, accessToken }))),
      ),
    async cleanupDeployCandidate() {
      for (const target of ["staging", "production"]) {
        if ((await secrets(target)).has(CANDIDATE_NAME)) {
          await gh(["secret", "delete", CANDIDATE_NAME, "--repo", HOSTED_REPO, "--env", target]);
        }
      }
    },
    writeTarget: secret,
    configuredSecrets: () => secrets(ROTATION_ENVIRONMENT),
    async verifyDeployProof(runId, candidate) {
      if (!/^[1-9][0-9]{5,17}$/.test(runId ?? "") || !candidate) return false;
      const run = await api(`actions/runs/${runId}`);
      const { jobs } = await api(`actions/runs/${runId}/attempts/1/jobs?per_page=100`);
      return provesDeployCandidate(run, jobs, candidate);
    },
    async isRetiredSafe(retiredAt) {
      const created = new Date(retiredAt).toISOString();
      const { workflow_runs: runs } = await api(
        `actions/workflows/${RELEASE}/runs?branch=main&status=success&created=${encodeURIComponent(`>=${created}`)}&per_page=5`,
      );
      for (const run of runs) {
        if (run.head_branch !== "main" || run.conclusion !== "success" || Date.parse(run.created_at) < retiredAt)
          continue;
        const { jobs } = await api(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
        if (provesDnsSecretApply(jobs, retiredAt)) return true;
      }
      return false;
    },
  };
}
