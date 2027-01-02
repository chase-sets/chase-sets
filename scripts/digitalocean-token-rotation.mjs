import { pathToFileURL } from "node:url";
import { clientFingerprint, createDigitalOceanOauth, rotationData, setConfig } from "./digitalocean-oauth.mjs";
import { CLIENT_NAME, REFRESH_WORKFLOW, REPOSITORY, rotationGithub } from "./digitalocean-rotation-github.mjs";
import { bundleName, parseBundle, rotateSet } from "./digitalocean-token-refresh.mjs";

export const WORKFLOW = REFRESH_WORKFLOW;

export async function runRotation(env, dependencies = {}) {
  const github = dependencies.github ?? rotationGithub();
  const write = dependencies.write ?? console.log;
  const now = dependencies.now ?? Date.now;
  if (
    env.GITHUB_REPOSITORY !== REPOSITORY ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_WORKFLOW_REF !== `${REPOSITORY}/.github/workflows/${WORKFLOW}@refs/heads/main`
  ) {
    write("Rotation runs only in the protected main workflow.");
    return 1;
  }
  const mode = env.DO_ROTATION_MODE || "rotate";
  const selected = env.DO_ROTATION_SET || "ALL";
  if (
    !["rotate", "prove", "activate"].includes(mode) ||
    (selected !== "ALL" && !Object.hasOwn(rotationData.sets, selected)) ||
    (mode !== "rotate" && env.GITHUB_EVENT_NAME !== "workflow_dispatch") ||
    (mode === "prove" &&
      (selected !== "ALL" || env.GITHUB_RUN_ATTEMPT !== "1" || !/^[1-9][0-9]{5,17}$/.test(env.GITHUB_RUN_ID ?? ""))) ||
    (mode === "activate" && selected === "ALL")
  ) {
    write("Invalid rotation mode or scope set.");
    return 1;
  }
  const sets =
    selected === "ALL" ? Object.keys(rotationData.sets).filter((set) => rotationData.sets[set].enabled) : [selected];
  let status = 0;
  const proofs = {};
  for (const set of sets) {
    try {
      const config = setConfig(set);
      const state = await github.readState(set, config.chains);
      if (!state.active && !state.pending && mode === "rotate") {
        write(`${set}: not activated`);
        continue;
      }
      if ((mode === "prove" && state.active) || (mode === "activate" && state.active && !state.pending)) {
        write(`${set}: already activated`);
        continue;
      }
      let client;
      try {
        client = JSON.parse(env[CLIENT_NAME] ?? "");
      } catch {
        throw new Error("OAuth client secret is missing or invalid");
      }
      if (!client || (await github.readClientFingerprint()) !== clientFingerprint(client)) {
        throw new Error("OAuth client secret does not match the registered fingerprint");
      }
      const oauth = (dependencies.createOauth ?? createDigitalOceanOauth)(client ?? {});
      const bundles = Object.fromEntries(
        config.chains.map((chain) => {
          try {
            return [chain, parseBundle(env[bundleName(set, chain)])];
          } catch {
            return [chain, null];
          }
        }),
      );
      if (mode === "activate" && state.pending && state.pending.mode !== "activate") {
        write(`${set}: finish the journaled operation before activation`);
        status = 1;
        continue;
      }
      const activate = mode === "activate" && !state.active ? config.chains[0] : null;
      if (activate && !state.pending && !(await github.verifySeedProof(set, config.chains, state.seedProof))) {
        write(`${set}: refusing activation without a successful whole-set proof of these bundles`);
        status = 1;
        continue;
      }
      if (
        activate &&
        !state.pending &&
        config.protectDnsHandoff &&
        !(await github.verifyDeployProof(env.DO_ROTATION_PROOF_RUN, bundles[activate]))
      ) {
        write(`${set}: refusing activation without successful main proof of this candidate`);
        status = 1;
        continue;
      }
      const result = await rotateSet(
        { config, state, bundles, activate, prove: mode === "prove" },
        {
          now,
          saveState: async (value) => {
            await github.saveState(set, value);
            proofs[set] = value.seedProof;
          },
          saveBundle: (chain, b) => github.saveBundle(set, chain, b),
          writeTarget: (target, value) => github.writeTarget(target, config.targetSecret, value),
          validate: async (b) => (await oauth.validate(b, Object.keys(config.scopes))).ok,
          refresh: oauth.refresh,
          isRetiredSafe: config.protectDnsHandoff ? github.isRetiredSafe : () => true,
        },
      );
      if (mode === "prove") proofs[set] ??= state.seedProof;
      if (config.protectDnsHandoff && (state.active || result.action === "activated")) {
        await github.cleanupDeployCandidate();
      }
      if (result.overdue || result.degraded || result.action.startsWith("swap blocked")) status = 1;
      write(
        `${set}: ${result.action}${result.overdue ? "; swap overdue" : ""}${result.degraded ? "; restore or service idle chain" : ""}`,
      );
    } catch (error) {
      // Some failures contain secret-bearing input or provider responses. The set and operation are enough to alert.
      write(
        error?.message === "Active grant failed during repair"
          ? `${set}: active grant failed during repair; recover the live credential before continuing`
          : `${set}: rotation failed; check client, journal and chain health before intervening`,
      );
      status = 1;
    }
  }
  if (mode === "prove" && status === 0) await github.saveSeedProof(env.GITHUB_RUN_ID, proofs);
  return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runRotation(process.env);
}
