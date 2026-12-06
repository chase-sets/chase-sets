import { spawnSync } from "node:child_process";
import { isAbsolute, join } from "node:path";

const namespace = "chase-sets-platform";
const key = "DISCOVERY_SUGGESTION_DATABASE_URL";
const revision = /^discovery-suggestion-reader-[a-f0-9]{16}$/u;
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

// Only callable by the protected workflow after binding the kubeconfig to DOKS state.
export function createBoundDiscoveryReaderSecretPort(expectedId, name, env, run = spawnSync) {
  if (
    typeof expectedId !== "string" ||
    !id.test(expectedId) ||
    typeof name !== "string" ||
    !revision.test(name) ||
    env?.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== "chase-sets/chase-sets" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_REF_PROTECTED !== "true" ||
    env.GITHUB_RUN_ATTEMPT !== "1" ||
    env.DEPLOYMENT_ENVIRONMENT !== "staging" ||
    env.BOUND_DISCOVERY_STAGING_DOKS_ID !== expectedId ||
    typeof env.RUNNER_TEMP !== "string" ||
    !isAbsolute(env.RUNNER_TEMP) ||
    env.KUBECONFIG !== join(env.RUNNER_TEMP, "discovery-owner-staging.kubeconfig")
  ) {
    throw new Error("discovery-reader-secret-binding-refused");
  }

  const kubeconfig = env.KUBECONFIG;
  const childEnv = { PATH: env.PATH, HOME: env.HOME };
  let submitted = false;
  return function createImmutableSecret(manifest) {
    const value = manifest?.stringData?.[key];
    if (
      submitted ||
      manifest?.apiVersion !== "v1" ||
      manifest.kind !== "Secret" ||
      manifest.type !== "Opaque" ||
      manifest.immutable !== true ||
      manifest.metadata?.namespace !== namespace ||
      manifest.metadata.name !== name ||
      typeof value !== "string" ||
      value.length === 0 ||
      value.length > 1024 ||
      Object.keys(manifest.stringData).length !== 1
    ) {
      throw new Error("discovery-reader-secret-create-refused");
    }

    submitted = true;
    try {
      const result = run(
        "kubectl",
        [
          "--kubeconfig",
          kubeconfig,
          "--request-timeout=15s",
          "create",
          "--raw",
          `/api/v1/namespaces/${namespace}/secrets`,
          "-f",
          "-",
        ],
        {
          // Build the exact object rather than forwarding extra properties supplied by the caller.
          input: JSON.stringify({
            apiVersion: "v1",
            kind: "Secret",
            metadata: { namespace, name },
            type: "Opaque",
            immutable: true,
            stringData: { [key]: value },
          }),
          env: childEnv,
          timeout: 20_000,
          maxBuffer: 32 * 1024,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      if (result?.status !== 0 || result.error || typeof result.stdout !== "string") throw new Error();
      const created = JSON.parse(result.stdout);
      const metadata = created?.metadata;
      if (
        created?.apiVersion !== "v1" ||
        created.kind !== "Secret" ||
        created.type !== "Opaque" ||
        created.immutable !== true ||
        metadata?.namespace !== namespace ||
        metadata.name !== name ||
        typeof metadata.uid !== "string" ||
        !id.test(metadata.uid) ||
        typeof metadata.resourceVersion !== "string" ||
        !/^[1-9][0-9]{0,31}$/.test(metadata.resourceVersion) ||
        !created.data ||
        Object.keys(created.data).length !== 1 ||
        created.data[key] !== Buffer.from(value, "utf8").toString("base64")
      ) {
        throw new Error();
      }
      return Object.freeze({
        namespace,
        name,
        immutable: true,
        matchesRequest: true,
        uid: metadata.uid,
        resourceVersion: metadata.resourceVersion,
      });
    } catch {
      // No fetch or second create after an uncertain result; stderr and the response can contain credentials.
      throw new Error("discovery-reader-secret-create-unconfirmed");
    }
  };
}
